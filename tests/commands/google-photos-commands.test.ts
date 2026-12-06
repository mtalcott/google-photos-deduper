/**
 * Tests for scripts/google-photos-commands.js
 *
 * The commands script runs in a MAIN world context — it registers a
 * window "message" listener on import and uses window.postMessage to
 * communicate results back to the bridge. Tests drive it by dispatching
 * MessageEvents and inspecting postMessage calls.
 *
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest"

// ============================================================
// Globals the script expects at runtime
// ============================================================

const mockMoveItemsToTrash = vi.fn()
const mockRestoreFromTrash = vi.fn()

const mockApi = {
  moveItemsToTrash: mockMoveItemsToTrash,
  restoreFromTrash: mockRestoreFromTrash,
}

// Set up window globals BEFORE importing the module so the script
// sees them when it first executes.
Object.defineProperty(window, "gptkApiUtils", {
  value: { api: mockApi },
  writable: true,
  configurable: true,
})

// ============================================================
// Import the commands script (registers listener on window)
// ============================================================

beforeAll(async () => {
  // google-photos-commands.js is a side-effect-only MAIN world script (no exports).
  // We import it here purely to register its window "message" listener.
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  await import("../../scripts/google-photos-commands.js")
})

// ============================================================
// Helpers
// ============================================================

/** Dispatch a gptkCommand message the same way the bridge does. */
function sendCommand(command: string, requestId: string, args: unknown) {
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window,
      data: { app: "GPD", action: "gptkCommand", command, requestId, args },
    })
  )
}

/** Collect window.postMessage calls during an async operation. */
function collectMessages(): { messages: unknown[]; restore: () => void } {
  const messages: unknown[] = []
  const original = window.postMessage.bind(window)
  const spy = vi.spyOn(window, "postMessage").mockImplementation((msg) => {
    messages.push(msg)
  })
  return { messages, restore: () => spy.mockRestore() }
}

/**
 * Reassemble a chunked getAllMediaItems result.
 *
 * getAllMediaItems streams its items as gptkResultChunk messages so large
 * libraries stay under Chrome's 64MiB per-message limit. Returns a
 * gptkResult-shaped object so assertions read the same as before, or
 * undefined when no chunks were emitted.
 */
function findMediaItemsResult(
  messages: unknown[]
): { success: boolean; data: any[] } | undefined {
  const chunks = messages.filter(
    (m: any) =>
      m.action === "gptkResultChunk" && m.command === "getAllMediaItems"
  ) as any[]
  if (chunks.length === 0) return undefined
  const ordered = new Array(chunks[0].totalChunks)
  for (const c of chunks) ordered[c.chunkIndex] = c.data
  return { success: true, data: ordered.flat() }
}

/** Wait for all queued microtasks / promise continuations to settle. */
async function flush() {
  await new Promise((r) => setTimeout(r, 0))
}

// ============================================================
// Reset between tests
// ============================================================

beforeEach(() => {
  mockMoveItemsToTrash.mockReset()
  mockRestoreFromTrash.mockReset()
  mockMoveItemsToTrash.mockResolvedValue(undefined)
  mockRestoreFromTrash.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ============================================================
// Unit tests: getAllMediaItems
// ============================================================

describe("getAllMediaItems — field mapping", () => {
  function setupGptkApi(items: unknown[], nextPageId: string | null = null) {
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi.fn().mockResolvedValue({ items, nextPageId }),
    }
  }

  afterEach(() => {
    delete (window as any).gptkApi
    window.history.pushState({}, "", "/")
  })

  it("passes isOriginalQuality=true through to output item", async () => {
    setupGptkApi([
      {
        mediaKey: "mk1",
        dedupKey: "dk1",
        thumb: "https://thumb/1",
        timestamp: 1000,
        creationTimestamp: 2000,
        isOriginalQuality: true,
      },
    ])

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-oq-1", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.success).toBe(true)
    expect(result?.data[0].isOriginalQuality).toBe(true)
    restore()
  })

  it("passes isOriginalQuality=false (storage saver) through to output item", async () => {
    setupGptkApi([
      {
        mediaKey: "mk2",
        dedupKey: "dk2",
        thumb: "https://thumb/2",
        timestamp: 1000,
        creationTimestamp: 2000,
        isOriginalQuality: false,
      },
    ])

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-oq-2", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.data[0].isOriginalQuality).toBe(false)
    restore()
  })

  it("maps undefined isOriginalQuality to null", async () => {
    setupGptkApi([
      {
        mediaKey: "mk3",
        dedupKey: "dk3",
        thumb: "https://thumb/3",
        timestamp: 1000,
        creationTimestamp: 2000,
        // isOriginalQuality intentionally absent
      },
    ])

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-oq-3", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.data[0].isOriginalQuality).toBeNull()
    restore()
  })

  it("constructs productUrl using root prefix for standard single account", async () => {
    window.history.pushState({}, "", "/")
    setupGptkApi([
      {
        mediaKey: "mk-single",
        dedupKey: "dk",
        thumb: "https://thumb",
        timestamp: 1000,
        creationTimestamp: 2000,
      },
    ])

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-url-1", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.data[0].productUrl).toBe("https://photos.google.com/photo/mk-single")
    restore()
  })

  it("constructs productUrl using /u/X/ prefix for multiple accounts", async () => {
    window.history.pushState({}, "", "/u/2/search/")
    setupGptkApi([
      {
        mediaKey: "mk-multi",
        dedupKey: "dk",
        thumb: "https://thumb",
        timestamp: 1000,
        creationTimestamp: 2000,
      },
    ])

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-url-2", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.data[0].productUrl).toBe("https://photos.google.com/u/2/photo/mk-multi")
    restore()
  })
})

// ============================================================
// Unit tests: getAllMediaItems result chunking
// ============================================================

describe("getAllMediaItems — result chunking", () => {
  const CHUNK_SIZE = 10000

  /** Serve `total` synthetic items across pages of `pageSize`. */
  function setupLibrary(total: number, pageSize = 5000) {
    let served = 0
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi.fn().mockImplementation(async () => {
        const n = Math.min(pageSize, total - served)
        const items = Array.from({ length: n }, (_, i) => ({
          mediaKey: `mk${served + i}`,
          dedupKey: `dk${served + i}`,
          thumb: "https://thumb",
          timestamp: 1000,
          creationTimestamp: 2000,
        }))
        served += n
        return { items, nextPageId: served < total ? `page-${served}` : null }
      }),
    }
  }

  afterEach(() => {
    delete (window as any).gptkApi
  })

  function chunksFrom(messages: unknown[]) {
    return messages.filter(
      (m: any) =>
        m.action === "gptkResultChunk" && m.command === "getAllMediaItems"
    ) as any[]
  }

  it("sends a single chunk for a library under the chunk size", async () => {
    setupLibrary(3, 3)
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-chunk-small", {})
    await flush()

    const chunks = chunksFrom(messages)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].totalChunks).toBe(1)
    expect(chunks[0].chunkIndex).toBe(0)
    expect(chunks[0].data).toHaveLength(3)
    restore()
  })

  it("still sends one chunk for an empty library so the scan completes", async () => {
    setupLibrary(0, 0)
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-chunk-empty", {})
    await flush()

    const chunks = chunksFrom(messages)
    expect(chunks).toHaveLength(1)
    expect(chunks[0].totalChunks).toBe(1)
    expect(chunks[0].data).toEqual([])
    restore()
  })

  it("splits a large library into chunks that reassemble losslessly", async () => {
    const TOTAL = CHUNK_SIZE * 2 + 137
    setupLibrary(TOTAL)
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-chunk-large", {})
    await flush()

    const chunks = chunksFrom(messages)
    expect(chunks).toHaveLength(3)
    expect(chunks.map((c) => c.chunkIndex)).toEqual([0, 1, 2])
    expect(chunks.every((c) => c.totalChunks === 3)).toBe(true)

    // No chunk may approach Chrome's 64MiB per-message ceiling.
    for (const c of chunks) {
      expect(c.data.length).toBeLessThanOrEqual(CHUNK_SIZE)
    }

    const reassembled = findMediaItemsResult(messages)!
    expect(reassembled.data).toHaveLength(TOTAL)
    // Order is preserved end to end
    expect(reassembled.data[0].mediaKey).toBe("mk0")
    expect(reassembled.data[TOTAL - 1].mediaKey).toBe(`mk${TOTAL - 1}`)
    expect(new Set(reassembled.data.map((i: any) => i.mediaKey)).size).toBe(TOTAL)
    restore()
  })

  it("tags every chunk with the originating requestId", async () => {
    setupLibrary(CHUNK_SIZE + 1)
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-chunk-id", {})
    await flush()

    const chunks = chunksFrom(messages)
    expect(chunks).toHaveLength(2)
    expect(chunks.every((c) => c.requestId === "req-chunk-id")).toBe(true)
    restore()
  })
})

// ============================================================
// Unit tests: trashItems
// ============================================================

describe("trashItems — chunking", () => {
  it("sends a single API call when items fit in one batch (≤ 250)", async () => {
    const { messages, restore } = collectMessages()
    const dedupKeys = Array.from({ length: 200 }, (_, i) => `dk-${i}`)

    sendCommand("trashItems", "req-1", { dedupKeys, mediaKeysToTrash: [] })
    await flush()

    expect(mockMoveItemsToTrash).toHaveBeenCalledTimes(1)
    expect(mockMoveItemsToTrash).toHaveBeenCalledWith(dedupKeys)

    const result = messages.find(
      (m: any) => m.action === "gptkResult" && m.command === "trashItems"
    ) as any
    expect(result?.success).toBe(true)
    expect(result?.data?.trashedCount).toBe(200)
    restore()
  })

  it("splits 550 items into 3 chunks: 250 + 250 + 50", async () => {
    const { restore } = collectMessages()
    const dedupKeys = Array.from({ length: 550 }, (_, i) => `dk-${i}`)

    sendCommand("trashItems", "req-2", { dedupKeys, mediaKeysToTrash: [] })
    await flush()

    expect(mockMoveItemsToTrash).toHaveBeenCalledTimes(3)
    expect(mockMoveItemsToTrash.mock.calls[0][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[1][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[2][0]).toHaveLength(50)
    restore()
  })

  it("posts a progress message after each chunk", async () => {
    const { messages, restore } = collectMessages()
    const dedupKeys = Array.from({ length: 500 }, (_, i) => `dk-${i}`)

    sendCommand("trashItems", "req-3", { dedupKeys, mediaKeysToTrash: [] })
    await flush()

    const progressMsgs = messages.filter(
      (m: any) => m.action === "gptkProgress" && m.command === "trashItems"
    ) as any[]

    // One progress message per chunk (2 chunks for 500 items)
    expect(progressMsgs).toHaveLength(2)
    expect(progressMsgs[0].itemsProcessed).toBe(250)
    expect(progressMsgs[1].itemsProcessed).toBe(500)
    restore()
  })

  it("reports error and stops on first API failure", async () => {
    mockMoveItemsToTrash.mockRejectedValueOnce(new Error("HTTP 504"))

    const { messages, restore } = collectMessages()
    const dedupKeys = Array.from({ length: 400 }, (_, i) => `dk-${i}`)

    sendCommand("trashItems", "req-4", { dedupKeys, mediaKeysToTrash: [] })
    await flush()

    // Only called once — stops after the first failure
    expect(mockMoveItemsToTrash).toHaveBeenCalledTimes(1)

    const result = messages.find(
      (m: any) => m.action === "gptkResult" && m.command === "trashItems"
    ) as any
    expect(result?.success).toBe(false)
    expect(result?.error).toContain("HTTP 504")
    restore()
  })
})

// ============================================================
// Unit tests: restoreItems
// ============================================================

describe("restoreItems — chunking", () => {
  it("sends a single API call for ≤ 250 items", async () => {
    const { restore } = collectMessages()
    const dedupKeys = Array.from({ length: 100 }, (_, i) => `dk-${i}`)

    sendCommand("restoreItems", "req-5", { dedupKeys })
    await flush()

    expect(mockRestoreFromTrash).toHaveBeenCalledTimes(1)
    expect(mockRestoreFromTrash).toHaveBeenCalledWith(dedupKeys)
    restore()
  })

  it("splits 750 items into 3 chunks: 250 + 250 + 250", async () => {
    const { restore } = collectMessages()
    const dedupKeys = Array.from({ length: 750 }, (_, i) => `dk-${i}`)

    sendCommand("restoreItems", "req-6", { dedupKeys })
    await flush()

    expect(mockRestoreFromTrash).toHaveBeenCalledTimes(3)
    for (const call of mockRestoreFromTrash.mock.calls) {
      expect(call[0]).toHaveLength(250)
    }
    restore()
  })

  it("posts a progress message after each chunk", async () => {
    const { messages, restore } = collectMessages()
    const dedupKeys = Array.from({ length: 500 }, (_, i) => `dk-${i}`)

    sendCommand("restoreItems", "req-7", { dedupKeys })
    await flush()

    const progressMsgs = messages.filter(
      (m: any) => m.action === "gptkProgress" && m.command === "restoreItems"
    ) as any[]

    expect(progressMsgs).toHaveLength(2)
    expect(progressMsgs[0].itemsProcessed).toBe(250)
    expect(progressMsgs[1].itemsProcessed).toBe(500)
    restore()
  })
})

// ============================================================
// Integration test: full trash flow with a realistic large batch
// ============================================================

describe("integration: trashItems full flow", () => {
  it("chunks 1100 items into 5 batches, reports progress, and returns correct result", async () => {
    const { messages, restore } = collectMessages()

    const total = 1100
    const dedupKeys = Array.from({ length: total }, (_, i) => `dedup-${i}`)
    const mediaKeysToTrash = Array.from({ length: total }, (_, i) => `media-${i}`)

    sendCommand("trashItems", "req-int-1", { dedupKeys, mediaKeysToTrash })
    await flush()

    // 1100 / 250 = 4 full chunks + 1 remainder of 100 → 5 calls
    expect(mockMoveItemsToTrash).toHaveBeenCalledTimes(5)
    expect(mockMoveItemsToTrash.mock.calls[0][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[1][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[2][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[3][0]).toHaveLength(250)
    expect(mockMoveItemsToTrash.mock.calls[4][0]).toHaveLength(100)

    // Keys are passed in order and cover the full set
    const allSentKeys = mockMoveItemsToTrash.mock.calls.flatMap((c) => c[0])
    expect(allSentKeys).toEqual(dedupKeys)

    // 5 progress messages, monotonically increasing
    const progressMsgs = messages.filter(
      (m: any) => m.action === "gptkProgress" && m.command === "trashItems"
    ) as any[]
    expect(progressMsgs).toHaveLength(5)
    expect(progressMsgs.map((p: any) => p.itemsProcessed)).toEqual([
      250, 500, 750, 1000, 1100,
    ])

    // Final result message
    const result = messages.find(
      (m: any) => m.action === "gptkResult" && m.command === "trashItems"
    ) as any
    expect(result?.success).toBe(true)
    expect(result?.data?.trashedCount).toBe(total)
    expect(result?.data?.trashedKeys).toEqual(mediaKeysToTrash)

    restore()
  })
})

// ============================================================
// getAllMediaItems — per-page timeout (PR #122)
//
// Google's pagination endpoint occasionally hangs without ever rejecting
// fetch(), which used to lock the UI on "Fetching media items" forever.
// withTimeout() races each page against a 60s timer so a stall surfaces as a
// real error instead of an indefinite hang.
// ============================================================

describe("getAllMediaItems — page timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (window as any).gptkApi
  })

  it("surfaces a timeout error when a page fetch never resolves", async () => {
    ;(window as any).gptkApi = {
      // Never resolves — simulates Google's pagination endpoint hanging.
      getItemsByTakenDate: vi.fn(() => new Promise(() => {})),
    }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-timeout-1", {})

    // Advance past the 60s per-page timeout to trip the withTimeout race.
    await vi.advanceTimersByTimeAsync(60_000)

    const result = messages.find(
      (m: any) => m.action === "gptkResult" && m.command === "getAllMediaItems"
    ) as any
    expect(result?.success).toBe(false)
    expect(result?.error).toMatch(/timed out/i)
    restore()
  })

  it("does not error when the page resolves before the timeout fires", async () => {
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi
        .fn()
        .mockResolvedValue({ items: [], nextPageId: null }),
    }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-timeout-2", {})

    // Flush microtasks (no real delay needed — the page resolves immediately).
    await vi.advanceTimersByTimeAsync(0)

    const result = findMediaItemsResult(messages)
    expect(result?.success).toBe(true)
    restore()
  })
})

// ============================================================
// getAllMediaItems — fetch position reporting
//
// Progress messages carry the oldest item seen so far so the UI can show how
// far back through the library the fetch has walked.
// ============================================================

describe("getAllMediaItems — fetch position", () => {
  function setupGptkApi(items: unknown[], nextPageId: string | null = null) {
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi.fn().mockResolvedValue({ items, nextPageId }),
    }
  }

  afterEach(() => {
    delete (window as any).gptkApi
    window.history.pushState({}, "", "/")
  })

  const item = (mediaKey: string, timestamp: number, creationTimestamp: number) => ({
    mediaKey,
    dedupKey: `dk-${mediaKey}`,
    thumb: `https://thumb/${mediaKey}`,
    timestamp,
    creationTimestamp,
  })

  async function progressFor(items: unknown[]) {
    setupGptkApi(items)
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", `req-pos-${Math.random()}`, {})
    await flush()
    const progress = messages.filter((m: any) => m.action === "gptkProgress")
    restore()
    return progress[progress.length - 1] as any
  }

  it("reports the oldest item's taken date and no upload date", async () => {
    const p = await progressFor([
      item("mk1", 1000, 5000),
      item("mk2", 900, 4000), // last item = oldest, since pages are newest-first
    ])
    expect(p.oldestTakenAt).toBe(900)
    expect(p.oldestUploadedAt).toBeUndefined()
  })

  // Real libraries contain items with no usable date; these must not be sent,
  // or the UI would render them as 1 Jan 1970.
  it("omits a zero taken date", async () => {
    const p = await progressFor([item("mk1", 1000, 5000), item("mk2", 0, 4000)])
    expect(p.oldestTakenAt).toBeUndefined()
  })

  it("omits a missing taken date", async () => {
    const p = await progressFor([
      item("mk1", 1000, 5000),
      { ...item("mk2", 0, 4000), timestamp: undefined },
    ])
    expect(p.oldestTakenAt).toBeUndefined()
  })

  it("still reports the item count when no dates are usable", async () => {
    const p = await progressFor([item("mk1", 0, 0)])
    expect(p.itemsProcessed).toBe(1)
    expect(p.oldestTakenAt).toBeUndefined()
  })
})

// ============================================================
// getAllMediaItems — favorite flag
//
// GPTK's libraryItemParse reads isFavorite from the protobuf extras map, where
// it is absent rather than false for non-favorites. The projection normalises
// it so keep-selection can test a plain boolean.
// ============================================================

describe("getAllMediaItems — favorite flag", () => {
  function setupGptkApi(items: unknown[], nextPageId: string | null = null) {
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi.fn().mockResolvedValue({ items, nextPageId }),
    }
  }

  afterEach(() => {
    delete (window as any).gptkApi
    window.history.pushState({}, "", "/")
  })

  async function firstItem(raw: Record<string, unknown>) {
    setupGptkApi([
      {
        mediaKey: "mk1",
        dedupKey: "dk1",
        thumb: "https://thumb/1",
        timestamp: 1,
        creationTimestamp: 2,
        ...raw,
      },
    ])
    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", `req-fav-${Math.random()}`, {})
    await flush()
    const result = findMediaItemsResult(messages)
    restore()
    return result?.data?.[0]
  }

  it("passes isFavorite=true through to the output item", async () => {
    expect((await firstItem({ isFavorite: true })).isFavorite).toBe(true)
  })

  it("normalises an absent isFavorite to false", async () => {
    expect((await firstItem({})).isFavorite).toBe(false)
  })

  it("normalises an explicit false to false", async () => {
    expect((await firstItem({ isFavorite: false })).isFavorite).toBe(false)
  })
})

// ============================================================
// getAllMediaItems — listing source
//
// Google rejects the upload-date listing (EzkLib) for some accounts (#152), so
// the scan pages through the taken-date timeline (lcxiM) instead.
// ============================================================

describe("getAllMediaItems — listing source", () => {
  afterEach(() => {
    delete (window as any).gptkApi
  })

  it("pages through getItemsByTakenDate and never calls the upload-date listing", async () => {
    const takenDate = vi
      .fn()
      .mockResolvedValueOnce({
        items: [{ mediaKey: "a", dedupKey: "da", timestamp: 2000, creationTimestamp: 10 }],
        nextPageId: "p2",
      })
      .mockResolvedValueOnce({
        items: [{ mediaKey: "b", dedupKey: "db", timestamp: 1000, creationTimestamp: 5 }],
        nextPageId: null,
      })
    const uploaded = vi.fn()
    ;(window as any).gptkApi = {
      getItemsByTakenDate: takenDate,
      getItemsByUploadedDate: uploaded,
    }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-src-1", {})
    await flush()

    const result = findMediaItemsResult(messages)
    expect(result?.success).toBe(true)
    expect(result?.data.map((i: any) => i.mediaKey)).toEqual(["a", "b"])
    expect(takenDate).toHaveBeenNthCalledWith(1, null, null, null)
    expect(takenDate).toHaveBeenNthCalledWith(2, null, null, "p2")
    expect(uploaded).not.toHaveBeenCalled()
    restore()
  })

  // The old upload-date path stopped at a cache watermark. A full fetch must
  // return every item, or items absent from the result would look deleted.
  it("ignores a stale sinceTimestamp and returns the whole library", async () => {
    ;(window as any).gptkApi = {
      getItemsByTakenDate: vi.fn().mockResolvedValue({
        items: [{ mediaKey: "old", dedupKey: "do", timestamp: 1, creationTimestamp: 1 }],
        nextPageId: null,
      }),
    }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-src-2", { sinceTimestamp: 999 })
    await flush()

    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual(["old"])
    restore()
  })
})


// ============================================================
// getAllMediaItems — dateRange filtering
// ============================================================

describe("getAllMediaItems — dateRange filtering", () => {
  afterEach(() => {
    delete (window as any).gptkApi
  })

  const makeItem = (mediaKey: string, timestamp: number | undefined) => ({
    mediaKey,
    dedupKey: `dk-${mediaKey}`,
    thumb: `https://thumb/${mediaKey}`,
    timestamp,
    creationTimestamp: timestamp ?? 0,
  })

  it("passes null upper bound and returns all items when dateRange is omitted", async () => {
    const takenDate = vi.fn().mockResolvedValueOnce({
      items: [makeItem("a", 2000), makeItem("b", 1000)],
      nextPageId: null,
    })
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-none", {})
    await flush()

    expect(takenDate).toHaveBeenCalledWith(null, null, null)
    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual(["a", "b"])
    restore()
  })

  it("starts at local end-of-day for 'to' on page 1, passes null on page 2, and excludes newer items", async () => {
    const toEndMs = new Date(2025, 5, 15, 23, 59, 59, 999).getTime()
    const inRangeTs = new Date(2025, 5, 15, 12, 0, 0, 0).getTime()
    const newerTs = new Date(2025, 5, 16, 0, 0, 0, 0).getTime()
    const olderTs = new Date(2025, 5, 10, 8, 0, 0, 0).getTime()

    const takenDate = vi
      .fn()
      .mockResolvedValueOnce({
        items: [makeItem("newer", newerTs), makeItem("on-to", inRangeTs)],
        nextPageId: "p2",
      })
      .mockResolvedValueOnce({
        items: [makeItem("older", olderTs)],
        nextPageId: null,
      })
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-to", {
      dateRange: { to: "2025-06-15" },
    })
    await flush()

    expect(takenDate).toHaveBeenNthCalledWith(1, toEndMs, null, null)
    expect(takenDate).toHaveBeenNthCalledWith(2, null, null, "p2")
    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual([
      "on-to",
      "older",
    ])
    restore()
  })

  it("excludes items before 'from' and stops pagination early without fetching later pages", async () => {
    const onFromStartMs = new Date(2025, 5, 10, 0, 0, 0, 0).getTime()
    const afterFromMs = new Date(2025, 5, 11, 10, 0, 0, 0).getTime()
    const beforeFromMs = new Date(2025, 5, 9, 23, 59, 59, 999).getTime()

    const takenDate = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          makeItem("after", afterFromMs),
          makeItem("on-from", onFromStartMs),
          makeItem("before", beforeFromMs),
        ],
        nextPageId: "should-not-fetch",
      })
      .mockResolvedValueOnce({
        items: [makeItem("never", 1000)],
        nextPageId: null,
      })
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-from", {
      dateRange: { from: "2025-06-10" },
    })
    await flush()

    expect(takenDate).toHaveBeenCalledTimes(1)
    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual([
      "after",
      "on-from",
    ])
    restore()
  })

  it("supports both 'from' and 'to' together across multiple pages", async () => {
    const toEndMs = new Date(2025, 5, 20, 23, 59, 59, 999).getTime()
    const mid1 = new Date(2025, 5, 18, 12, 0, 0, 0).getTime()
    const mid2 = new Date(2025, 5, 12, 12, 0, 0, 0).getTime()
    const tooOld = new Date(2025, 5, 1, 12, 0, 0, 0).getTime()

    const takenDate = vi
      .fn()
      .mockResolvedValueOnce({
        items: [makeItem("m1", mid1)],
        nextPageId: "p2",
      })
      .mockResolvedValueOnce({
        items: [makeItem("m2", mid2), makeItem("old", tooOld)],
        nextPageId: "p3",
      })
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-both", {
      dateRange: { from: "2025-06-10", to: "2025-06-20" },
    })
    await flush()

    expect(takenDate).toHaveBeenCalledTimes(2)
    expect(takenDate).toHaveBeenNthCalledWith(1, toEndMs, null, null)
    expect(takenDate).toHaveBeenNthCalledWith(2, null, null, "p2")
    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual([
      "m1",
      "m2",
    ])
    restore()
  })

  it("returns an empty result without calling GPTK when 'from' is after 'to'", async () => {
    const takenDate = vi.fn()
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-invalid", {
      dateRange: { from: "2025-06-20", to: "2025-06-10" },
    })
    await flush()

    expect(takenDate).not.toHaveBeenCalled()
    expect(findMediaItemsResult(messages)?.data).toEqual([])
    restore()
  })

  it("skips dateless items when filtering without stopping pagination prematurely", async () => {
    const validTs = new Date(2025, 5, 15, 12, 0, 0, 0).getTime()
    const takenDate = vi
      .fn()
      .mockResolvedValueOnce({
        items: [makeItem("zero", 0), makeItem("missing", undefined)],
        nextPageId: "p2",
      })
      .mockResolvedValueOnce({
        items: [makeItem("valid", validTs)],
        nextPageId: null,
      })
    ;(window as any).gptkApi = { getItemsByTakenDate: takenDate }

    const { messages, restore } = collectMessages()
    sendCommand("getAllMediaItems", "req-dr-dateless", {
      dateRange: { from: "2025-06-01" },
    })
    await flush()

    expect(takenDate).toHaveBeenCalledTimes(2)
    expect(findMediaItemsResult(messages)?.data.map((i: any) => i.mediaKey)).toEqual([
      "valid",
    ])
    restore()
  })
})
