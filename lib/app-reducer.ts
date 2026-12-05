// App state machine for Google Photos Deduper.
// Extracted from tabs/app.tsx so it can be unit-tested independently.

import type {
  GpdMediaItem,
  DuplicateGroup,
  HealthCheckResultMessage,
  GptkProgressMessage,
  ScanPhase,
} from "./types"
import { areScanResultsValid } from "./scan-results"

// ============================================================
// Types
// ============================================================

export type AppState =
  | { status: "connecting" }
  | { status: "connected"; hasGptk: boolean; accountEmail?: string }
  | { status: "disconnected"; error: string }
  | {
      status: "scanning"
      phase: ScanPhase
      itemsProcessed: number
      totalEstimate: number
      message: string
      requestId: string
      hasGptk: boolean
      // How far back the fetch has reached, by taken date. Undefined until the
      // first page.
      oldestTakenAt?: number
      accountEmail?: string
    }
  | {
      status: "results"
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
      // How many timestamp buckets were split to bound comparison cost.
      // > 0 means some duplicates spanning a split may not have been found.
      // Optional: results persisted before this existed won't carry it.
      bucketsSplit?: number
      accountEmail?: string
    }
  | {
      status: "trashing"
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
      totalToTrash: number
      trashedSoFar: number
      bucketsSplit?: number
      accountEmail?: string
    }

export type AppAction =
  | { type: "HEALTH_CHECK_RESULT"; payload: HealthCheckResultMessage }
  | { type: "SCAN_STARTED"; requestId: string; hasGptk: boolean; accountEmail?: string }
  | { type: "SCAN_PROGRESS"; payload: GptkProgressMessage; phase?: ScanPhase; totalItems?: number }
  | { type: "SCAN_MEDIA_FETCHED"; mediaItems: GpdMediaItem[] }
  | {
      type: "SCAN_COMPLETE"
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      bucketsSplit?: number
    }
  | { type: "SCAN_ERROR"; error: string }
  | { type: "SCAN_CANCELLED" }
  | {
      type: "TRASH_STARTED"
      totalToTrash: number
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
    }
  | { type: "TRASH_PROGRESS"; trashedSoFar: number }
  | { type: "TRASH_COMPLETE"; trashedKeys: string[] }
  // trashedKeys is set when a batch failed partway, listing what was already
  // trashed.
  | { type: "TRASH_ERROR"; error: string; trashedKeys?: string[] }
  | {
      type: "LOAD_SAVED_RESULTS"
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
      bucketsSplit?: number
      accountEmail?: string
    }
  | {
      type: "RESTORE_SNAPSHOT"
      mediaItems: Record<string, GpdMediaItem>
      groups: DuplicateGroup[]
      totalItems: number
    }
  | { type: "GP_TAB_CLOSED" }
  | { type: "RESET" }

// ============================================================
// Reducer
// ============================================================

function resultsWithoutTrashed(
  state: Extract<AppState, { status: "trashing" }>,
  trashedKeys: string[]
): AppState {
  const trashedSet = new Set(trashedKeys)
  const newGroups = state.groups
    .map((g) => ({
      ...g,
      mediaKeys: g.mediaKeys.filter((k) => !trashedSet.has(k)),
    }))
    .filter((g) => g.mediaKeys.length >= 2)

  const newMediaItems = { ...state.mediaItems }
  for (const key of trashedKeys) {
    delete newMediaItems[key]
  }

  return {
    status: "results",
    mediaItems: newMediaItems,
    groups: newGroups,
    totalItems: state.totalItems,
    bucketsSplit: state.bucketsSplit,
    accountEmail: state.accountEmail,
  }
}

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "HEALTH_CHECK_RESULT":
      if (action.payload.success) {
        // Don't downgrade from results — just confirm GP is still available
        if (state.status === "results") {
          // Clear stale results when a different account is detected
          if (!areScanResultsValid({ accountEmail: state.accountEmail }, { accountEmail: action.payload.accountEmail })) {
            return { status: "connected", hasGptk: action.payload.hasGptk, accountEmail: action.payload.accountEmail }
          }
          const email = action.payload.accountEmail ?? state.accountEmail
          if (email === state.accountEmail) return state
          return { ...state, accountEmail: email }
        }
        return { status: "connected", hasGptk: action.payload.hasGptk, accountEmail: action.payload.accountEmail }
      }
      // Don't disconnect if already showing results — user can still view them
      // and GP tab will be required again only when they start a new scan/trash
      if (state.status === "results") return state
      return {
        status: "disconnected",
        error:
          "Cannot connect to Google Photos. Please open photos.google.com in another tab.",
      }

    case "SCAN_STARTED":
      return {
        status: "scanning",
        phase: "fetching",
        itemsProcessed: 0,
        totalEstimate: 0,
        message: "Starting scan...",
        requestId: action.requestId,
        hasGptk: action.hasGptk,
        accountEmail: action.accountEmail,
      }

    case "SCAN_PROGRESS":
      if (state.status !== "scanning") return state
      // action.phase === undefined means this came from a GPTK gptkProgress message.
      // GPTK sends batched fetch counts asynchronously and can arrive after gptkResult
      // has already triggered the downloading/computing phases. Drop those stale counts
      // to prevent the bar from jumping backwards.
      if (action.phase === undefined && state.phase !== "fetching") return state
      return {
        ...state,
        ...(action.phase !== undefined ? { phase: action.phase } : {}),
        itemsProcessed: action.payload.itemsProcessed,
        ...(action.totalItems !== undefined ? { totalEstimate: action.totalItems } : {}),
        message: action.payload.message || state.message,
        // Spread only when present so a later message without dates does not
        // blank out a position already on screen.
        ...(action.payload.oldestTakenAt !== undefined
          ? { oldestTakenAt: action.payload.oldestTakenAt }
          : {}),
      }

    case "SCAN_MEDIA_FETCHED":
      if (state.status !== "scanning") return state
      return {
        ...state,
        phase: "downloading_thumbnails",
        itemsProcessed: 0,
        totalEstimate: action.mediaItems.length,
        message: `Fetched ${action.mediaItems.length} items. Downloading thumbnails...`,
      }

    case "SCAN_COMPLETE":
      return {
        status: "results",
        mediaItems: action.mediaItems,
        groups: action.groups,
        totalItems: Object.keys(action.mediaItems).length,
        bucketsSplit: action.bucketsSplit ?? 0,
        accountEmail: "accountEmail" in state ? state.accountEmail : undefined,
      }

    case "SCAN_ERROR":
      return { status: "disconnected", error: action.error }

    case "SCAN_CANCELLED":
      if (state.status !== "scanning") return state
      return { status: "connected", hasGptk: state.hasGptk, accountEmail: state.accountEmail }

    case "TRASH_STARTED":
      return {
        status: "trashing",
        mediaItems: action.mediaItems,
        groups: action.groups,
        totalItems: action.totalItems,
        totalToTrash: action.totalToTrash,
        trashedSoFar: 0,
        bucketsSplit: "bucketsSplit" in state ? state.bucketsSplit : 0,
        accountEmail: "accountEmail" in state ? state.accountEmail : undefined,
      }

    case "TRASH_PROGRESS":
      if (state.status !== "trashing") return state
      return { ...state, trashedSoFar: action.trashedSoFar }

    case "TRASH_COMPLETE":
      if (state.status !== "trashing") return state
      return resultsWithoutTrashed(state, action.trashedKeys)

    case "TRASH_ERROR":
      // Keep the results after a partial failure so the user can retry the
      // items that weren't trashed (#133).
      if (state.status === "trashing" && action.trashedKeys) {
        return resultsWithoutTrashed(state, action.trashedKeys)
      }
      return { status: "disconnected", error: action.error }

    case "LOAD_SAVED_RESULTS":
      return {
        status: "results",
        mediaItems: action.mediaItems,
        groups: action.groups,
        totalItems: action.totalItems,
        bucketsSplit: action.bucketsSplit ?? 0,
        accountEmail: action.accountEmail,
      }

    case "RESTORE_SNAPSHOT":
      return {
        status: "results",
        mediaItems: action.mediaItems,
        groups: action.groups,
        totalItems: action.totalItems,
        bucketsSplit: "bucketsSplit" in state ? state.bucketsSplit : 0,
        accountEmail: "accountEmail" in state ? state.accountEmail : undefined,
      }

    case "GP_TAB_CLOSED":
      return {
        status: "disconnected",
        error: "Google Photos tab was closed. Please reopen photos.google.com and retry.",
      }

    case "RESET":
      return { status: "connecting" }

    default:
      return state
  }
}
