/**
 * Unit tests for batched IndexedDB embedding writes in lib/duplicate-detector.ts.
 *
 * @vitest-environment happy-dom
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { IDBFactory } from "fake-indexeddb"
import { setCachedEmbeddingsBatch } from "../../lib/duplicate-detector"

function openTestDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("gpd-embeddings", 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains("embeddings")) {
        db.createObjectStore("embeddings")
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function readEmbedding(db: IDBDatabase, key: string): Promise<Float32Array | null> {
  return new Promise((resolve, reject) => {
    const req = db
      .transaction("embeddings", "readonly")
      .objectStore("embeddings")
      .get(key)
    req.onsuccess = () =>
      resolve(req.result instanceof ArrayBuffer ? new Float32Array(req.result) : null)
    req.onerror = () => reject(req.error)
  })
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

describe("setCachedEmbeddingsBatch", () => {
  it("does not open a transaction when entries is empty", async () => {
    const db = await openTestDb()
    const txSpy = vi.spyOn(db, "transaction")

    setCachedEmbeddingsBatch(db, [])
    expect(txSpy).not.toHaveBeenCalled()
    db.close()
  })

  it("writes all entries in a single readwrite transaction", async () => {
    const db = await openTestDb()
    const txSpy = vi.spyOn(db, "transaction")

    setCachedEmbeddingsBatch(db, [
      { key: "k1", embedding: new Float32Array([1, 2, 3]) },
      { key: "k2", embedding: new Float32Array([4, 5, 6]) },
      { key: "k3", embedding: new Float32Array([7, 8, 9]) }
    ])

    expect(txSpy).toHaveBeenCalledTimes(1)
    expect(txSpy).toHaveBeenCalledWith("embeddings", "readwrite")

    expect(Array.from((await readEmbedding(db, "k1"))!)).toEqual([1, 2, 3])
    expect(Array.from((await readEmbedding(db, "k2"))!)).toEqual([4, 5, 6])
    expect(Array.from((await readEmbedding(db, "k3"))!)).toEqual([7, 8, 9])
    db.close()
  })
})
