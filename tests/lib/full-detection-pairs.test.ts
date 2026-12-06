import { describe, expect, it } from "vitest"
import {
  buildCommunitiesFromPairs,
  findUpperTrianglePairs,
  partitionRowRanges
} from "../../lib/full-detection-pairs"

function unitVector(dim: number, axis: number): Float32Array {
  const v = new Float32Array(dim)
  v[axis] = 1
  return v
}

function l2normalize(v: Float32Array): Float32Array {
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm)
  for (let i = 0; i < v.length; i++) v[i] /= norm
  return v
}

describe("partitionRowRanges", () => {
  it("covers [0, n) contiguously without gaps or overlaps", () => {
    const ranges = partitionRowRanges(100, 4)
    expect(ranges.length).toBe(4)
    expect(ranges[0].startRow).toBe(0)
    expect(ranges[ranges.length - 1].endRow).toBe(100)
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i].startRow).toBe(ranges[i - 1].endRow)
    }
  })

  it("balances upper-triangle pair counts across workers", () => {
    const n = 100
    const ranges = partitionRowRanges(n, 4)
    const pairCounts = ranges.map(({ startRow, endRow }) => {
      let sum = 0
      for (let r = startRow; r < endRow; r++) sum += n - 1 - r
      return sum
    })
    const maxPairs = Math.max(...pairCounts)
    const minPairs = Math.min(...pairCounts)
    expect(maxPairs - minPairs).toBeLessThan(150)
  })

  it("returns empty array for non-positive n or numWorkers", () => {
    expect(partitionRowRanges(0, 4)).toEqual([])
    expect(partitionRowRanges(10, 0)).toEqual([])
  })
})

describe("findUpperTrianglePairs", () => {
  it("finds all symmetric pairs >= threshold across partitioned ranges", () => {
    const dim = 4
    const emb = [
      unitVector(dim, 0),
      unitVector(dim, 1),
      l2normalize(new Float32Array([1, 0.05, 0, 0])),
      unitVector(dim, 1)
    ]

    const ranges = partitionRowRanges(emb.length, 2)
    const allPairs = ranges.flatMap((r) =>
      findUpperTrianglePairs(emb, r.startRow, r.endRow, 0.99)
    )

    expect(allPairs).toEqual([0, 2, 1, 3])
  })
})

describe("buildCommunitiesFromPairs", () => {
  it("groups duplicates, resolves overlaps largest-first, and drops singletons", () => {
    // 0's neighborhood [0, 1, 2, 3] (size 4) wins over 3's [3, 0, 4] (size 3),
    // leaving 4 as a singleton which is dropped.
    const pairs = [0, 1, 0, 2, 0, 3, 3, 4, 5, 6]
    const groups = buildCommunitiesFromPairs(7, pairs)
    expect(groups).toEqual([
      [0, 1, 2, 3],
      [5, 6]
    ])
  })

  it("returns empty array when no pairs are provided", () => {
    expect(buildCommunitiesFromPairs(5, [])).toEqual([])
  })
})
