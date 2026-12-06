// MAIN world command handler for Google Photos pages.
// This script runs in the page's JS context (injected via <script> tag)
// and has access to GPTK globals: window.gptkApi, window.gptkCore, window.gptkApiUtils.
//
// Communication with the extension happens via window.postMessage.
// The bridge content script (google-photos-bridge.ts) relays these to chrome.runtime.

const GPD_APP_ID = "GPD"

// Number of items per API request for batch operations (trash, restore).
// Matches GPTK's default operationSize. Large single requests cause HTTP 504.
const BATCH_SIZE = 250

function postResult(command, requestId, data) {
  window.postMessage({
    app: GPD_APP_ID,
    action: "gptkResult",
    command,
    requestId,
    success: true,
    data
  })
}

function postError(command, requestId, error) {
  window.postMessage({
    app: GPD_APP_ID,
    action: "gptkResult",
    command,
    requestId,
    success: false,
    error: String(error)
  })
}

// Number of media items per result chunk.
//
// Chrome caps a single extension message at 64MiB. Real-world media items
// serialize to ~460 bytes each, so a 190k-item library produces ~84MB — the
// oversize chrome.runtime.sendMessage in the bridge throws synchronously, the
// result never reaches the app, and the scan hangs on "Fetching media items"
// forever. 10k items is ~4.6MB, leaving room for items far larger than average.
const RESULT_CHUNK_SIZE = 10000

// Sends an array result as a sequence of gptkResultChunk messages.
// Always sends at least one chunk so an empty result still completes.
function postResultChunked(command, requestId, items) {
  const totalChunks = Math.max(1, Math.ceil(items.length / RESULT_CHUNK_SIZE))
  for (let i = 0; i < totalChunks; i++) {
    window.postMessage({
      app: GPD_APP_ID,
      action: "gptkResultChunk",
      command,
      requestId,
      chunkIndex: i,
      totalChunks,
      data: items.slice(i * RESULT_CHUNK_SIZE, (i + 1) * RESULT_CHUNK_SIZE)
    })
  }
  console.log(
    `[GPD] sent ${items.length} items for ${command} in ${totalChunks} chunk(s)`
  )
}

// command is optional; when provided, the app can route progress to the right handler.
// extra carries optional fields such as the fetch position dates.
function postProgress(requestId, itemsProcessed, message, command, extra) {
  window.postMessage({
    app: GPD_APP_ID,
    action: "gptkProgress",
    requestId,
    itemsProcessed,
    message,
    ...(command !== undefined ? { command } : {}),
    ...(extra || {})
  })
}

function chunkArray(arr, size) {
  const chunks = []
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size))
  }
  return chunks
}

// ============================================================
// Command: getAllMediaItems
// Fetches media items from the library via GPTK pagination,
// optionally bounded by args.dateRange ({ from, to } ISO dates).
// ============================================================

/**
 * Parses an ISO date string (YYYY-MM-DD or full ISO timestamp) into an epoch
 * millisecond bound in local time.
 *
 * @param {string | undefined} value
 * @param {"start" | "end"} boundary
 * @returns {number | null}
 */
function parseDateBound(value, boundary) {
  if (!value || typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const date =
      boundary === "start"
        ? new Date(year, month - 1, day, 0, 0, 0, 0)
        : new Date(year, month - 1, day, 23, 59, 59, 999)
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) {
      return null
    }
    return date.getTime()
  }

  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

async function getAllMediaItems(requestId, args) {
  const gptkApi = window.gptkApi
  if (!gptkApi) {
    postError(
      "getAllMediaItems",
      requestId,
      "GPTK API not available. Reload the Google Photos page."
    )
    return
  }

  // Per-page timeout. Google's pagination endpoint occasionally hangs without
  // ever rejecting fetch(), which used to lock the UI on "Fetching media
  // items" indefinitely. A timeout lets us surface a real error to the user.
  const PAGE_TIMEOUT_MS = 60_000

  function withTimeout(promise, ms, label) {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `${label} timed out after ${Math.round(ms / 1000)}s. Google's API likely stalled — please re-scan.`
            )
          ),
        ms
      )
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  try {
    const fromMs = parseDateBound(args?.dateRange?.from, "start")
    const toMs = parseDateBound(args?.dateRange?.to, "end")

    // Inverted range cannot match any items; skip API calls altogether.
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      postResultChunked("getAllMediaItems", requestId, [])
      return
    }

    let nextPageId = null
    let isFirstPage = true
    let reachedLowerBound = false
    const mediaItems = []

    // Accounts after the first are addressed via a /u/{index}/ path prefix;
    // computed once since it's invariant for the whole scan.
    const accountUrlPrefix =
      window.location.pathname.match(/^\/u\/\d+\//)?.[0] || "/"

    // Page through the taken-date timeline (lcxiM). The upload-date listing
    // (EzkLib) is rejected by Google for some accounts with an empty error
    // envelope (#152). When dateRange.to is set, pass it on the first page so
    // pagination starts directly at that upper bound; when dateRange.from is
    // set, stop paging once taken dates fall before it.
    do {
      const page = await withTimeout(
        gptkApi.getItemsByTakenDate(
          isFirstPage ? toMs : null,
          null,
          nextPageId
        ),
        PAGE_TIMEOUT_MS,
        "Fetching page from Google Photos"
      )
      isFirstPage = false
      if (!page) {
        console.warn("GPD: Empty page response, stopping pagination")
        break
      }
      if (page.items && page.items.length > 0) {
        for (const item of page.items) {
          const hasValidTs =
            Number.isFinite(item.timestamp) && item.timestamp > 0

          if (toMs !== null && (!hasValidTs || item.timestamp > toMs)) {
            continue
          }
          if (fromMs !== null) {
            if (!hasValidTs) continue
            if (item.timestamp < fromMs) {
              reachedLowerBound = true
              continue
            }
          }

          mediaItems.push({
            mediaKey: item.mediaKey,
            dedupKey: item.dedupKey,
            thumb: item.thumb,
            timestamp: item.timestamp,
            creationTimestamp: item.creationTimestamp,
            resWidth: item.resWidth,
            resHeight: item.resHeight,
            duration: item.duration,
            isOwned: item.isOwned,
            isOriginalQuality: item.isOriginalQuality ?? null,
            // GPTK omits this rather than sending false; normalise to a boolean
            // so downstream keep-selection can test it plainly.
            isFavorite: item.isFavorite === true,
            fileName: item.descriptionShort || null,
            productUrl: "https://photos.google.com" + accountUrlPrefix + "photo/" + item.mediaKey
          })
        }
      }
      nextPageId = page.nextPageId || null

      // Report how far back the fetch has reached. Items arrive newest-first by
      // taken date, so the last item of the page is the oldest seen so far.
      // Only finite, non-zero values are sent — some items carry no usable date
      // and would otherwise render as 1 Jan 1970.
      const oldest = page.items?.length
        ? page.items[page.items.length - 1]
        : mediaItems[mediaItems.length - 1]
      const position = {}
      if (oldest && Number.isFinite(oldest.timestamp) && oldest.timestamp > 0)
        position.oldestTakenAt = oldest.timestamp

      postProgress(
        requestId,
        mediaItems.length,
        `Fetched ${mediaItems.length} items`,
        undefined,
        position
      )
    } while (nextPageId && !reachedLowerBound)

    postResultChunked("getAllMediaItems", requestId, mediaItems)
  } catch (error) {
    postError("getAllMediaItems", requestId, error)
  }
}

// ============================================================
// Command: trashItems
// Moves items to trash via GPTK's batch API (no DOM clicking).
// ============================================================

async function trashItems(requestId, args) {
  // Call api.moveItemsToTrash directly instead of gptkApiUtils.moveToTrash,
  // because the latter goes through executeWithConcurrency which checks
  // gptkCore.isProcessRunning (always false when called from extension).
  const api = window.gptkApiUtils?.api
  if (!api) {
    postError(
      "trashItems",
      requestId,
      "GPTK API not available. Reload the Google Photos page."
    )
    return
  }

  try {
    const dedupKeys = args.dedupKeys
    const mediaKeysToTrash = args.mediaKeysToTrash || []
    const total = dedupKeys.length
    const chunks = chunkArray(dedupKeys, BATCH_SIZE)
    console.log(
      `[GPD] trash: ${total} items, ${chunks.length} chunk(s) of ${BATCH_SIZE}`
    )

    // Chunk to avoid HTTP 504 Gateway Timeout on large batches (fixes #107).
    let trashed = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      await api.moveItemsToTrash(chunk)
      trashed += chunk.length
      console.log(
        `[GPD] trash chunk ${i + 1}/${chunks.length}: ${trashed}/${total} done`
      )
      postProgress(
        requestId,
        trashed,
        `Moved ${trashed} of ${total} items to trash`,
        "trashItems"
      )
    }

    console.log(`[GPD] trash complete: ${total} items moved`)
    postResult("trashItems", requestId, {
      trashedCount: total,
      trashedKeys: mediaKeysToTrash
    })
  } catch (error) {
    console.error("[GPD] trash error:", error)
    postError("trashItems", requestId, error)
  }
}

// ============================================================
// Command: restoreItems
// Restores items from trash via GPTK's batch API.
// ============================================================

async function restoreItems(requestId, args) {
  // Call api.restoreFromTrash directly (same reason as trashItems —
  // executeWithConcurrency checks isProcessRunning which is always false here).
  const api = window.gptkApiUtils?.api
  if (!api) {
    postError(
      "restoreItems",
      requestId,
      "GPTK API not available. Reload the Google Photos page."
    )
    return
  }

  try {
    const dedupKeys = args.dedupKeys
    const total = dedupKeys.length
    const chunks = chunkArray(dedupKeys, BATCH_SIZE)
    console.log(
      `[GPD] restore: ${total} items, ${chunks.length} chunk(s) of ${BATCH_SIZE}`
    )

    // Chunk to avoid HTTP 504 Gateway Timeout on large batches.
    let restored = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      await api.restoreFromTrash(chunk)
      restored += chunk.length
      console.log(
        `[GPD] restore chunk ${i + 1}/${chunks.length}: ${restored}/${total} done`
      )
      postProgress(
        requestId,
        restored,
        `Restored ${restored} of ${total} items`,
        "restoreItems"
      )
    }

    console.log(`[GPD] restore complete: ${total} items restored`)
    postResult("restoreItems", requestId, { restoredCount: total })
  } catch (error) {
    console.error("[GPD] restore error:", error)
    postError("restoreItems", requestId, error)
  }
}

// ============================================================
// Command: healthCheck
// Verifies GPTK is loaded and WIZ_global_data is available.
// ============================================================

function healthCheck(requestId) {
  const hasGptk = typeof window.gptkApi !== "undefined"
  const hasWizData = typeof window.WIZ_global_data !== "undefined"
  // oPEP7c is the signed-in account email in WIZ_global_data
  const accountEmail = hasWizData ? window.WIZ_global_data.oPEP7c || "" : ""
  postResult("healthCheck", requestId, { hasGptk, hasWizData, accountEmail })
}

// ============================================================
// Message listener
// ============================================================

window.addEventListener("message", async (event) => {
  if (event.source !== window) return
  const msg = event.data
  if (msg?.app !== GPD_APP_ID || msg?.action !== "gptkCommand") return

  const { command, requestId, args } = msg
  console.log("GPD: Received command", command, requestId)

  switch (command) {
    case "getAllMediaItems":
      await getAllMediaItems(requestId, args)
      break
    case "trashItems":
      await trashItems(requestId, args)
      break
    case "restoreItems":
      await restoreItems(requestId, args)
      break
    case "healthCheck":
      healthCheck(requestId)
      break
    default:
      postError(command, requestId, `Unknown command: ${command}`)
  }
})

console.log("GPD: Command handler loaded")
