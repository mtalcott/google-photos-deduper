import CloseIcon from "@mui/icons-material/Close"
import Alert from "@mui/material/Alert"
import AppBar from "@mui/material/AppBar"
import Box from "@mui/material/Box"
import Button from "@mui/material/Button"
import CircularProgress from "@mui/material/CircularProgress"
import LinearProgress from "@mui/material/LinearProgress"
import CssBaseline from "@mui/material/CssBaseline"
import Dialog from "@mui/material/Dialog"
import DialogActions from "@mui/material/DialogActions"
import DialogContent from "@mui/material/DialogContent"
import DialogContentText from "@mui/material/DialogContentText"
import DialogTitle from "@mui/material/DialogTitle"
import IconButton from "@mui/material/IconButton"
import Snackbar from "@mui/material/Snackbar"
import { ThemeProvider } from "@mui/material/styles"
import Toolbar from "@mui/material/Toolbar"
import Typography from "@mui/material/Typography"
import confetti from "canvas-confetti"
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"

import { ActionBar } from "../components/ActionBar"
import { DuplicateGroups } from "../components/DuplicateGroups"
import { ScanConfig } from "../components/ScanConfig"
import { ScanProgress } from "../components/ScanProgress"
import { appReducer } from "../lib/app-reducer"
import type { AppAction, AppState } from "../lib/app-reducer"
import { debug } from "../lib/debug"
import {
  fullDetectDuplicates,
  smartDetectDuplicates
} from "../lib/duplicate-detector"
import type { DetectionProgress } from "../lib/duplicate-detector"
import { selectDefaultKeep } from "../lib/duplicate-detector"
import { ScanLogger } from "../lib/scan-log"
import theme from "../lib/theme"
import { APP_ID, DEFAULT_SETTINGS } from "../lib/types"
import {
  countFullyTrashedGroups,
  toggleWholeGroupTrashed
} from "../lib/kept-overrides"
import type {
  AppMessage,
  DuplicateGroup,
  GpdMediaItem,
  GptkProgressMessage,
  GptkResultChunkMessage,
  GptkResultMessage,
  HealthCheckResultMessage,
  ScanSettings,
  StoredState
} from "../lib/types"

// ============================================================
// Helpers
// ============================================================

// Initial healthCheck retries. The first probe often fails on a freshly
// opened app tab because the bridge content script on photos.google.com has
// not finished loading yet, or because the MV3 service worker is still
// spinning up from idle. Backoff: 400ms, 800ms, 1600ms, 3200ms (5 attempts).
const HEALTH_CHECK_MAX_ATTEMPTS = 5

// How long the fetch phase may go without any sign of life before the app
// gives up. The page script times each pagination request out after 60s, so
// silence well past that means the result was lost in transit rather than
// merely slow — most often a message that never arrived (#147). Without this
// the app waits forever and the scan looks frozen mid-count.
const FETCH_WATCHDOG_MS = 150_000

function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function sendToServiceWorker(message: AppMessage): void {
  chrome.runtime.sendMessage(message)
}

// ============================================================
// App component
// ============================================================

export default function App() {
  const [state, dispatch] = useReducer(appReducer, { status: "connecting" })
  const [storageChecked, setStorageChecked] = useState(false)
  const [settings, setSettings] = useReducer(
    (prev: ScanSettings, next: Partial<ScanSettings>) => ({ ...prev, ...next }),
    DEFAULT_SETTINGS
  )

  // Selection state: which groups are selected for trash
  const [selectedGroupIds, setSelectedGroupIds] = useState<Set<string>>(
    new Set()
  )

  // Kept overrides: groupId -> Set of mediaKeys the user marked as "Keep"
  const [keptOverrides, setKeptOverrides] = useState<
    Record<string, Set<string>>
  >({})

  // Confirm dialog state
  const [trashConfirm, setTrashConfirm] = useState<{
    dedupKeys: string[]
    mediaKeysToTrash: string[]
    fullyTrashedGroups: number
  } | null>(null)

  // Undo trash state: stored after a successful trash operation
  const [undoData, setUndoData] = useState<{
    dedupKeys: string[]
    count: number
    snapshot: {
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
    }
  } | null>(null)

  // Shown when a trash run stopped partway and left the rest in the results.
  // undo covers the items that did move, if any.
  const [trashFailure, setTrashFailure] = useState<{
    message: string
    undo: typeof undoData
  } | null>(null)

  // Refs to capture pre-trash data for undo
  const preTrashSnapshotRef = useRef<{
    mediaItems: Record<string, GpdMediaItem>
    groups: DuplicateGroup[]
    totalItems: number
  } | null>(null)
  const pendingDedupKeysRef = useRef<string[] | null>(null)

  // AbortController for the current scan (cancelled on user request or new scan)
  const scanAbortRef = useRef<AbortController | null>(null)

  // Persisted scan performance logger — survives page reloads via chrome.storage.local
  const scanLoggerRef = useRef(new ScanLogger())

  // Tracks the requestId of the active scan so stale results from previous
  // scans killed by reload can be dropped (they arrive late from the GP tab)
  const currentScanRequestIdRef = useRef<string | null>(null)

  // Reassembly buffer for chunked getAllMediaItems results, keyed by requestId.
  // Chunks are stored by index because relaying through the service worker does
  // not guarantee arrival order.
  const resultChunksRef = useRef<
    Record<string, { chunks: GpdMediaItem[][]; received: number; total: number }>
  >({})

  // Watchdog for the fetch phase — see FETCH_WATCHDOG_MS.
  const fetchWatchdogRef = useRef<number | null>(null)

  const clearFetchWatchdog = useCallback(() => {
    if (fetchWatchdogRef.current !== null) {
      window.clearTimeout(fetchWatchdogRef.current)
      fetchWatchdogRef.current = null
    }
  }, [])

  // (Re)starts the watchdog. Called on every sign of progress, so the timer
  // measures silence rather than total fetch duration — a slow scan of a huge
  // library keeps running as long as it keeps reporting.
  const armFetchWatchdog = useCallback(() => {
    clearFetchWatchdog()
    fetchWatchdogRef.current = window.setTimeout(() => {
      fetchWatchdogRef.current = null
      if (currentScanRequestIdRef.current === null) return
      console.error("[GPD] fetch watchdog fired — no progress from the Google Photos tab")
      currentScanRequestIdRef.current = null
      resultChunksRef.current = {}
      scanAbortRef.current?.abort()
      dispatch({
        type: "SCAN_ERROR",
        error:
          "Stopped hearing from the Google Photos tab while fetching your library. " +
          "Reload the Google Photos tab and try scanning again."
      })
    }, FETCH_WATCHDOG_MS)
  }, [clearFetchWatchdog])

  // Counts failed healthCheck attempts during initial connect so we can retry
  // silently before showing a disconnected error.
  const healthCheckAttemptsRef = useRef(0)

  // Holds selections loaded from storage; applied once when groups first load
  const pendingSelectionsRef = useRef<{
    selectedGroupIds: Set<string>
    keptOverrides: Record<string, Set<string>>
  } | null>(null)

  // Sync selectedGroupIds when groups change (e.g. after scan or trash)
  const stateGroups =
    state.status === "results" || state.status === "trashing"
      ? state.groups
      : null
  const groups = useMemo(() => stateGroups ?? [], [stateGroups])
  useEffect(() => {
    if (pendingSelectionsRef.current) {
      const saved = pendingSelectionsRef.current
      pendingSelectionsRef.current = null
      const validIds = new Set(groups.map((g) => g.id))
      // Restore saved selection, filtered to groups that still exist
      const next = new Set([...saved.selectedGroupIds].filter((id) => validIds.has(id)))
      setSelectedGroupIds(next)
      // Restore kept overrides, filtered to valid groups
      const filteredKept: Record<string, Set<string>> = {}
      for (const [id, keys] of Object.entries(saved.keptOverrides)) {
        if (validIds.has(id)) filteredKept[id] = keys
      }
      setKeptOverrides(filteredKept)
    } else {
      setSelectedGroupIds(new Set(groups.map((g) => g.id)))
      setKeptOverrides({})
    }
  }, [groups])

  const handleToggleGroup = useCallback((groupId: string) => {
    setSelectedGroupIds((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }, [])

  const handleSelectAll = useCallback(() => {
    setSelectedGroupIds(new Set(groups.map((g) => g.id)))
  }, [groups])

  const handleDeselectAll = useCallback(() => {
    setSelectedGroupIds(new Set())
  }, [])

  // Listen for messages from service worker
  useEffect(() => {
    // Shared tail of a completed getAllMediaItems fetch, however it arrived
    // (chunked, or as a single legacy gptkResult).
    const completeMediaFetch = (fetched: GpdMediaItem[]) => {
      // Fetching is done; detection reports progress through its own path.
      clearFetchWatchdog()
      const items = fetched
      dispatch({
        type: "SCAN_MEDIA_FETCHED",
        mediaItems: items
      })
      runDuplicateDetection(
        items,
        scanAbortRef.current?.signal ?? new AbortController().signal
      )
    }

    const listener = (message: AppMessage, sender: chrome.runtime.MessageSender) => {
      if (message?.app !== APP_ID) return
      // The bridge content script sends GPTK results via chrome.runtime.sendMessage,
      // which broadcasts to ALL extension contexts — so this listener fires twice:
      // once directly from the bridge (sender.tab set) and once via the service
      // worker relay (no sender.tab). Ignore direct bridge deliveries to avoid
      // processing each result twice.
      if (sender.tab) return

      switch (message.action) {
        case "healthCheck.result": {
          const msg = message as HealthCheckResultMessage
          // Swallow early "failed" results and retry — when the app tab opens
          // before the bridge content script has fully loaded on a fresh
          // photos.google.com tab, or when the service worker has just woken
          // up from MV3 idle, the first probe often misses. Without this the
          // user sees a spurious "disconnected" flash and has to manually hit
          // Retry. We give up after a few attempts and let the reducer show
          // the error. When no Google Photos tab is open at all, retrying
          // cannot help, so the error shows at once instead of after ~6s.
          if (
            !msg.success &&
            msg.reason !== "no_tab" &&
            healthCheckAttemptsRef.current < HEALTH_CHECK_MAX_ATTEMPTS - 1
          ) {
            healthCheckAttemptsRef.current++
            const delay = 400 * Math.pow(2, healthCheckAttemptsRef.current - 1)
            window.setTimeout(() => {
              sendToServiceWorker({ app: APP_ID, action: "healthCheck" })
            }, delay)
            return
          }
          if (msg.success) healthCheckAttemptsRef.current = 0
          dispatch({
            type: "HEALTH_CHECK_RESULT",
            payload: msg
          })
          break
        }
        case "gptkResultChunk": {
          const chunk = message as GptkResultChunkMessage
          if (chunk.command !== "getAllMediaItems") break
          // Drop stale chunks from scans that were killed/cancelled
          if (chunk.requestId !== currentScanRequestIdRef.current) {
            console.warn(
              `[GPD] Dropping stale result chunk for requestId ${chunk.requestId} (active: ${currentScanRequestIdRef.current})`
            )
            break
          }
          const buffers = resultChunksRef.current
          let buf = buffers[chunk.requestId]
          if (!buf) {
            buf = {
              chunks: new Array(chunk.totalChunks),
              received: 0,
              total: chunk.totalChunks
            }
            buffers[chunk.requestId] = buf
          }
          armFetchWatchdog()
          // Ignore a duplicate delivery of the same index
          if (buf.chunks[chunk.chunkIndex] !== undefined) break
          buf.chunks[chunk.chunkIndex] = chunk.data as GpdMediaItem[]
          buf.received++
          if (buf.received < buf.total) break

          delete buffers[chunk.requestId]
          const items = buf.chunks.flat()
          console.log(
            `[GPD] reassembled ${items.length} media items from ${buf.total} chunk(s)`
          )
          completeMediaFetch(items)
          break
        }
        case "gptkResult": {
          const result = message as GptkResultMessage
          if (result.command === "getAllMediaItems") {
            // Drop stale results from scans that were killed/cancelled — their
            // GPTK request may have still been in-flight and arrives late
            if (result.requestId !== currentScanRequestIdRef.current) {
              console.warn(
                `[GPD] Dropping stale getAllMediaItems result for requestId ${result.requestId} (active: ${currentScanRequestIdRef.current})`
              )
              break
            }
            if (result.success) {
              completeMediaFetch(result.data as GpdMediaItem[])
            } else {
              clearFetchWatchdog()
              dispatch({
                type: "SCAN_ERROR",
                error: result.error || "Scan failed"
              })
            }
          } else if (result.command === "trashItems") {
            if (result.success) {
              const data = result.data as { trashedKeys: string[] }
              const trashedKeys = data.trashedKeys || []
              dispatch({ type: "TRASH_COMPLETE", trashedKeys })
              // Set undo data from the snapshot captured before trash
              if (preTrashSnapshotRef.current && pendingDedupKeysRef.current) {
                setUndoData({
                  dedupKeys: pendingDedupKeysRef.current,
                  count: pendingDedupKeysRef.current.length,
                  snapshot: preTrashSnapshotRef.current
                })
                preTrashSnapshotRef.current = null
                pendingDedupKeysRef.current = null
              }
            } else {
              const partial = result.data as
                | { trashedCount: number; trashedKeys: string[] }
                | undefined
              console.error("[GPD] trash failed:", result.error)
              dispatch({
                type: "TRASH_ERROR",
                error: result.error || "Trash failed",
                trashedKeys: partial?.trashedKeys
              })
              if (partial) {
                const pending = pendingDedupKeysRef.current ?? []
                const moved = partial.trashedCount
                setTrashFailure({
                  message:
                    moved > 0
                      ? `Moved ${moved.toLocaleString()} of ${pending.length.toLocaleString()} items to trash before Google Photos stopped accepting requests. You can retry the rest.`
                      : "No items were moved to trash because Google Photos stopped accepting requests. You can try again.",
                  undo:
                    moved > 0 && preTrashSnapshotRef.current
                      ? {
                          dedupKeys: pending.slice(0, moved),
                          count: moved,
                          snapshot: preTrashSnapshotRef.current
                        }
                      : null
                })
              }
              preTrashSnapshotRef.current = null
              pendingDedupKeysRef.current = null
            }
          } else if (result.command === "restoreItems") {
            if (!result.success) {
              // Optimistic restore already happened in UI; show a non-blocking alert
              console.error("GPD: Restore failed:", result.error)
            }
          }
          break
        }
        case "gptkLog":
          if ((message as { level?: string }).level === "error") {
            dispatch({ type: "GP_TAB_CLOSED" })
          }
          break
        case "gptkProgress": {
          const progress = message as GptkProgressMessage
          // Any fetch progress means the GP tab is still alive — reset the
          // silence timer.
          if (
            progress.command === undefined &&
            currentScanRequestIdRef.current !== null
          ) {
            armFetchWatchdog()
          }
          if (progress.command === "trashItems") {
            console.log(`[GPD] trash progress: ${progress.itemsProcessed}`)
            dispatch({ type: "TRASH_PROGRESS", trashedSoFar: progress.itemsProcessed })
          } else if (progress.command === "restoreItems") {
            console.log(`[GPD] restore progress: ${progress.itemsProcessed}`)
          } else {
            dispatch({ type: "SCAN_PROGRESS", payload: progress })
          }
          break
        }
      }
    }

    chrome.runtime.onMessage.addListener(listener)
    return () => chrome.runtime.onMessage.removeListener(listener)
  }, [armFetchWatchdog, clearFetchWatchdog])

  // Keep refs so async callbacks always see latest values
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const stateRef = useRef(state)
  stateRef.current = state

  // Run MediaPipe duplicate detection on fetched media items
  const runDuplicateDetection = useCallback(
    async (items: GpdMediaItem[], signal: AbortSignal) => {
      const logger = scanLoggerRef.current
      await logger.start(items.length)
      try {
        const onProgressCallback = (progress: DetectionProgress) => {
          dispatch({
            type: "SCAN_PROGRESS",
            phase: progress.phase,
            totalItems: progress.total,
            payload: {
              app: APP_ID,
              action: "gptkProgress",
              requestId: "",
              itemsProcessed: progress.current,
              message: `${progress.phase}: ${progress.current}/${progress.total}`
            }
          })
        }

        // Smart mode reports how many timestamp buckets it had to split to
        // keep pairwise comparison bounded; full mode never splits.
        const { groups, bucketsSplit } =
          settingsRef.current.scanMode === "smart"
            ? await smartDetectDuplicates(
                items,
                settingsRef.current.similarityThreshold,
                (settingsRef.current.smartWindowSec ?? 1) * 1000,
                onProgressCallback,
                signal,
                logger
              )
            : await (async () => {
                const result = await fullDetectDuplicates(
                  items,
                  settingsRef.current.similarityThreshold,
                  onProgressCallback,
                  signal,
                  logger
                )
                return { groups: result.groups, bucketsSplit: 0 }
              })()

        await logger.finalize("complete", { groupsFound: groups.length })
        currentScanRequestIdRef.current = null

        const mediaItemMap: Record<string, GpdMediaItem> = {}
        for (const item of items) {
          mediaItemMap[item.mediaKey] = item
        }

        dispatch({
          type: "SCAN_COMPLETE",
          mediaItems: mediaItemMap,
          groups,
          bucketsSplit
        })
        // Refresh account email after scan — the email in state may be stale
        // if the user switched accounts since the last health check.
        sendToServiceWorker({ app: APP_ID, action: "healthCheck" })
      } catch (error) {
        currentScanRequestIdRef.current = null
        if (error instanceof DOMException && error.name === "AbortError") {
          await logger.finalize("cancelled")
          dispatch({ type: "SCAN_CANCELLED" })
        } else {
          await logger.finalize("error", { error: String(error) })
          dispatch({
            type: "SCAN_ERROR",
            error: `Duplicate detection failed: ${error}`
          })
        }
      }
    },
    []
  )

  // Stop the fetch watchdog if the app tab goes away mid-scan
  useEffect(() => clearFetchWatchdog, [clearFetchWatchdog])

  // Health check on mount + recover any scan log entry orphaned by a page reload
  useEffect(() => {
    sendToServiceWorker({ app: APP_ID, action: "healthCheck" })
    scanLoggerRef.current.recoverStale()
  }, [])

  // Load saved settings and results on mount
  useEffect(() => {
    chrome.storage.local.get(
      ["settings", "scanResults", "selections"],
      (result: Partial<StoredState>) => {
        if (result.settings) {
          setSettings(result.settings)
        }
        if (result.selections) {
          // Store deserialized selections before dispatching LOAD_SAVED_RESULTS so
          // the groups-change effect can apply them when groups first appear
          pendingSelectionsRef.current = {
            selectedGroupIds: new Set(result.selections.selectedGroupIds),
            keptOverrides: Object.fromEntries(
              Object.entries(result.selections.keptOverrides).map(([k, v]) => [k, new Set(v)])
            ),
          }
        }
        if (result.scanResults?.totalItems && Array.isArray(result.scanResults.groups)) {
          dispatch({
            type: "LOAD_SAVED_RESULTS",
            mediaItems: result.scanResults.mediaItems,
            groups: result.scanResults.groups,
            totalItems: result.scanResults.totalItems,
            bucketsSplit: result.scanResults.bucketsSplit,
            accountEmail: result.scanResults.accountEmail
          })
        }
        setStorageChecked(true)
      }
    )
  }, [])

  // Persist scan results when they change (after scan or trash)
  const mediaItems = state.status === "results" ? state.mediaItems : null

  // Stable default kept sets (one per group, only changes when groups or mediaItems change).
  // Uses smart keep selection: original quality > higher resolution > oldest upload date.
  const defaultKeptSets = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const g of groups) {
      const groupItems = mediaItems
        ? g.mediaKeys.map((k) => mediaItems[k]).filter(Boolean)
        : []
      const defaultKey =
        groupItems.length > 0 ? selectDefaultKeep(groupItems) : g.originalMediaKey
      m.set(g.id, new Set([defaultKey]))
    }
    return m
  }, [groups, mediaItems])

  const getKept = useCallback(
    (group: DuplicateGroup): Set<string> =>
      keptOverrides[group.id] ?? defaultKeptSets.get(group.id) ?? new Set([group.originalMediaKey]),
    [keptOverrides, defaultKeptSets]
  )

  // Per-group kept sets: overridden groups use the live override Set (changes only for
  // the toggled group); unoverridden groups reuse the stable default Set from above so
  // React.memo on DuplicateGroupRow skips re-renders for unaffected rows.
  const keptByGroupId = useMemo(() => {
    const m = new Map<string, Set<string>>()
    for (const g of groups) {
      m.set(g.id, keptOverrides[g.id] ?? defaultKeptSets.get(g.id)!)
    }
    return m
  }, [groups, keptOverrides, defaultKeptSets])

  const handleToggleKept = useCallback(
    (group: DuplicateGroup, mediaKey: string) => {
      setKeptOverrides((prev) => {
        const current = prev[group.id] ?? defaultKeptSets.get(group.id) ?? new Set([group.originalMediaKey])
        // Prevent removing the last kept item
        if (current.has(mediaKey) && current.size === 1) return prev
        const next = new Set(current)
        if (next.has(mediaKey)) {
          next.delete(mediaKey)
        } else {
          next.add(mediaKey)
        }
        return { ...prev, [group.id]: next }
      })
    },
    [defaultKeptSets]
  )

  // Trash an entire group. This is the only path that leaves a group with no
  // survivor — the per-photo toggle above still refuses to remove the last
  // kept item, so a group can only be emptied deliberately.
  const handleTrashWholeGroup = useCallback((group: DuplicateGroup) => {
    setKeptOverrides((prev) => toggleWholeGroupTrashed(prev, group.id))
  }, [])

  const totalItems = state.status === "results" ? state.totalItems : 0
  const accountEmailForStorage = state.status === "results" ? state.accountEmail : undefined
  const bucketsSplit =
    state.status === "results" || state.status === "trashing"
      ? state.bucketsSplit
      : 0
  useEffect(() => {
    if (!mediaItems) return
    if (groups.length > 0) {
      chrome.storage.local.set({
        scanResults: {
          mediaItems,
          groups,
          scanDate: Date.now(),
          totalItems,
          bucketsSplit,
          accountEmail: accountEmailForStorage
        }
      })
    } else {
      // All duplicates removed — clear saved results so next open starts fresh
      chrome.storage.local.remove("scanResults")
    }
  }, [groups, mediaItems, totalItems, bucketsSplit, accountEmailForStorage])

  // Persist selections when they change (only while results are showing)
  useEffect(() => {
    if (state.status !== "results") return
    if (groups.length === 0) {
      chrome.storage.local.remove("selections")
      return
    }
    chrome.storage.local.set({
      selections: {
        selectedGroupIds: [...selectedGroupIds],
        keptOverrides: Object.fromEntries(
          Object.entries(keptOverrides).map(([k, v]) => [k, [...v]])
        ),
      },
    })
  }, [selectedGroupIds, keptOverrides, state.status, groups.length])

  // Save settings on change
  useEffect(() => {
    chrome.storage.local.set({ settings })
  }, [settings])

  const handleStartScan = useCallback(async () => {
    // Cancel any in-progress scan
    scanAbortRef.current?.abort()
    scanAbortRef.current = new AbortController()

    const requestId = generateRequestId()
    currentScanRequestIdRef.current = requestId
    // Drop any partially reassembled result from a previous scan
    resultChunksRef.current = {}
    const currentState = stateRef.current
    const hasGptk = currentState.status === "connected" ? currentState.hasGptk : true
    const accountEmail =
      currentState.status === "connected" || currentState.status === "results"
        ? currentState.accountEmail
        : undefined
    dispatch({ type: "SCAN_STARTED", requestId, hasGptk, accountEmail })

    console.log(
      `[GPD] starting scan: mode=${settings.scanMode}, threshold=${settings.similarityThreshold}`
    )

    armFetchWatchdog()
    sendToServiceWorker({
      app: APP_ID,
      action: "gptkCommand",
      command: "getAllMediaItems",
      requestId,
      args: {
        dateRange: settings.dateRange
      }
    })
  }, [settings, armFetchWatchdog])

  const handleTrash = useCallback(() => {
    if (state.status !== "results") return

    const dedupKeys: string[] = []
    const mediaKeysToTrash: string[] = []
    for (const group of state.groups) {
      if (!selectedGroupIds.has(group.id)) continue
      const keptSet = getKept(group)
      for (const key of group.mediaKeys) {
        if (keptSet.has(key)) continue
        const item = state.mediaItems[key]
        if (item?.dedupKey) {
          dedupKeys.push(item.dedupKey)
          mediaKeysToTrash.push(key)
        }
      }
    }

    if (dedupKeys.length === 0) return
    const fullyTrashedGroups = countFullyTrashedGroups(
      state.groups,
      selectedGroupIds,
      getKept
    )
    setTrashConfirm({ dedupKeys, mediaKeysToTrash, fullyTrashedGroups })
  }, [state, selectedGroupIds, getKept])

  const handleTrashConfirmed = useCallback(() => {
    if (!trashConfirm || state.status !== "results") return
    const { dedupKeys, mediaKeysToTrash } = trashConfirm
    setTrashConfirm(null)
    setTrashFailure(null)

    const requestId = generateRequestId()

    // Capture snapshot for undo
    preTrashSnapshotRef.current = {
      mediaItems: state.mediaItems,
      groups: state.groups,
      totalItems: state.totalItems
    }
    pendingDedupKeysRef.current = dedupKeys

    dispatch({
      type: "TRASH_STARTED",
      totalToTrash: dedupKeys.length,
      mediaItems: state.mediaItems,
      groups: state.groups,
      totalItems: state.totalItems
    })

    sendToServiceWorker({
      app: APP_ID,
      action: "gptkCommand",
      command: "trashItems",
      requestId,
      args: { dedupKeys, mediaKeysToTrash }
    })
  }, [trashConfirm, state])

  const handleCancelScan = useCallback(() => {
    scanAbortRef.current?.abort()
    clearFetchWatchdog()
    currentScanRequestIdRef.current = null
    resultChunksRef.current = {}
    dispatch({ type: "SCAN_CANCELLED" })
  }, [clearFetchWatchdog])

  const handleReset = useCallback(() => {
    clearFetchWatchdog()
    currentScanRequestIdRef.current = null
    resultChunksRef.current = {}
    dispatch({ type: "RESET" })
    setTrashFailure(null)
    healthCheckAttemptsRef.current = 0
    sendToServiceWorker({ app: APP_ID, action: "healthCheck" })
  }, [clearFetchWatchdog])

  const restoreTrashed = useCallback(
    (undo: NonNullable<typeof undoData>) => {
      // Optimistically restore the UI to the pre-trash state
      dispatch({
        type: "RESTORE_SNAPSHOT",
        mediaItems: undo.snapshot.mediaItems,
        groups: undo.snapshot.groups,
        totalItems: undo.snapshot.totalItems
      })
      // Call GPTK to restore from trash
      sendToServiceWorker({
        app: APP_ID,
        action: "gptkCommand",
        command: "restoreItems",
        requestId: generateRequestId(),
        args: { dedupKeys: undo.dedupKeys }
      })
    },
    []
  )

  const handleUndo = useCallback(() => {
    if (!undoData) return
    restoreTrashed(undoData)
    setUndoData(null)
  }, [undoData, restoreTrashed])

  const handleUndoPartialTrash = useCallback(() => {
    if (!trashFailure?.undo) return
    restoreTrashed(trashFailure.undo)
    setTrashFailure(null)
  }, [trashFailure, restoreTrashed])

  const handleUndoClose = useCallback(() => {
    setUndoData(null)
  }, [])

  // Fire confetti when trash completes
  useEffect(() => {
    if (!undoData) return
    confetti({
      particleCount: 200,
      spread: 100,
      origin: { y: 0.7 }
    })
  }, [undoData])

  // Compute duplicate count for ActionBar
  const duplicateCount =
    state.status === "results"
      ? groups.reduce((sum, group) => {
          if (!selectedGroupIds.has(group.id)) return sum
          const keptSet = keptByGroupId.get(group.id)!
          return sum + group.mediaKeys.filter((k) => !keptSet.has(k)).length
        }, 0)
      : 0

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />

      {/* Sticky header */}
      <AppBar position="sticky">
        <Toolbar>
          <Typography variant="h6" fontWeight={600} sx={{ flexGrow: 1 }}>
            Google Photos Deduper
          </Typography>
          {"accountEmail" in state && state.accountEmail && (
            <Typography variant="body2" sx={{ opacity: 0.8 }}>
              Signed in as {state.accountEmail}
            </Typography>
          )}
        </Toolbar>
      </AppBar>

      {/* Main content */}
      <Box
        component="main"
        sx={{ maxWidth: 1200, mx: "auto", px: 3, minHeight: "60vh" }}>
        {state.status === "connecting" && (
          <Box sx={{ display: "flex", justifyContent: "center", pt: 10 }}>
            <CircularProgress disableShrink />
          </Box>
        )}

        {state.status === "disconnected" && (
          <Box
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              pt: 8,
              gap: 2
            }}>
            <Alert severity="error" sx={{ maxWidth: 480, width: "100%" }}>
              {state.error}
            </Alert>
            <Box sx={{ display: "flex", gap: 1 }}>
              <Button
                variant="contained"
                href="https://photos.google.com/login"
                target="_blank"
                rel="noopener noreferrer">
                Open Google Photos
              </Button>
              <Button variant="outlined" onClick={handleReset}>
                Retry Connection
              </Button>
            </Box>
            <Typography variant="caption" color="text.secondary">
              Return here once Google Photos is open and you're signed in.
            </Typography>
          </Box>
        )}

        {state.status === "connected" && (
          <ScanConfig
            settings={settings}
            onSettingsChange={setSettings}
            onStartScan={handleStartScan}
            hasGptk={state.hasGptk}
          />
        )}

        {state.status === "scanning" && (
          <ScanProgress
            phase={state.phase}
            itemsProcessed={state.itemsProcessed}
            totalEstimate={state.totalEstimate}
            message={state.message}
            onCancel={handleCancelScan}
            oldestTakenAt={state.oldestTakenAt}
          />
        )}

        {state.status === "results" && groups.length === 0 && storageChecked && (
          <Box
            sx={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              pt: 8,
              gap: 2
            }}>
            <Typography variant="h6" color="text.secondary">
              No duplicates found in your library.
            </Typography>
            <Button variant="contained" onClick={handleReset}>
              Back to Scan
            </Button>
          </Box>
        )}

        {state.status === "results" && groups.length > 0 && (
          <>
            <ActionBar
              totalItems={state.totalItems}
              groupCount={groups.length}
              duplicateCount={duplicateCount}
              onSelectAll={handleSelectAll}
              onDeselectAll={handleDeselectAll}
              onTrash={handleTrash}
              onRescan={handleReset}
            />
            <DuplicateGroups
              groups={state.groups}
              mediaItems={state.mediaItems}
              selectedGroupIds={selectedGroupIds}
              onToggleGroup={handleToggleGroup}
              keptByGroupId={keptByGroupId}
              onToggleKept={handleToggleKept}
              onTrashWholeGroup={handleTrashWholeGroup}
              bucketsSplit={state.bucketsSplit}
            />
          </>
        )}

        {state.status === "trashing" && (
          <Box sx={{ maxWidth: 480, mx: "auto", p: 4 }}>
            <Typography variant="h5" fontWeight={600} gutterBottom>
              Moving to Trash
            </Typography>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 2 }}>
              <CircularProgress size={14} thickness={5} />
              <Typography variant="body2" color="text.secondary">
                {state.trashedSoFar > 0
                  ? `${state.trashedSoFar.toLocaleString()} of ${state.totalToTrash.toLocaleString()} moved`
                  : "Starting…"}
              </Typography>
            </Box>
            <LinearProgress
              variant={state.trashedSoFar > 0 ? "determinate" : "indeterminate"}
              value={Math.round((state.trashedSoFar / state.totalToTrash) * 100)}
            />
          </Box>
        )}
      </Box>

      {/* Trash confirm dialog */}
      <Dialog open={!!trashConfirm} onClose={() => setTrashConfirm(null)}>
        <DialogTitle>Move to Trash</DialogTitle>
        <DialogContent>
          <DialogContentText>
            Move {trashConfirm?.dedupKeys.length} duplicate
            {trashConfirm?.dedupKeys.length !== 1 ? "s" : ""} to trash? You can
            restore them from the Google Photos trash.
          </DialogContentText>
          {!!trashConfirm?.fullyTrashedGroups && (
            <DialogContentText sx={{ mt: 2 }} color="error">
              {trashConfirm.fullyTrashedGroups} group
              {trashConfirm.fullyTrashedGroups !== 1 ? "s" : ""} will be removed
              entirely — no copy will be kept.
            </DialogContentText>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setTrashConfirm(null)}>Cancel</Button>
          <Button
            onClick={handleTrashConfirmed}
            variant="contained"
            color="error">
            Move to Trash
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        open={!!trashFailure}
        autoHideDuration={null}
        // Ignore click-away so the next click in the results doesn't hide it
        onClose={(_, reason) => {
          if (reason !== "clickaway") setTrashFailure(null)
        }}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}>
        <Alert
          severity="warning"
          action={
            <>
              {trashFailure?.undo && (
                <Button
                  color="inherit"
                  size="small"
                  onClick={handleUndoPartialTrash}>
                  Undo
                </Button>
              )}
              <IconButton
                size="small"
                color="inherit"
                onClick={() => setTrashFailure(null)}>
                <CloseIcon fontSize="small" />
              </IconButton>
            </>
          }>
          {trashFailure?.message}
        </Alert>
      </Snackbar>

      {/* Undo trash snackbar */}
      <Snackbar
        open={!!undoData}
        autoHideDuration={null}
        onClose={handleUndoClose}
        anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
        message={
          undoData
            ? `${undoData.count} item${undoData.count !== 1 ? "s" : ""} moved to trash`
            : ""
        }
        action={
          <>
            <Button color="secondary" size="small" onClick={handleUndo}>
              Undo
            </Button>
            <IconButton size="small" color="inherit" onClick={handleUndoClose}>
              <CloseIcon fontSize="small" />
            </IconButton>
          </>
        }
      />
    </ThemeProvider>
  )
}
