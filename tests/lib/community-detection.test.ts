import { describe, expect, it, vi } from "vitest"
import {
  collectNeighborsAboveThreshold,
  extractNonOverlappingCommunities,
  fullCommunityDetection
} from "../../lib/community-detection"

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

describe("collectNeighborsAboveThreshold", () => {
  it("collects indices with score >= threshold", () => {
    const row = new Float32Array([0.5, 0.99, 0.989, 1.0, 0.0])
    expect(collectNeighborsAboveThreshold(row, 0.99)).toEqual([1, 3])
  })

  it("returns empty array when no score meets threshold", () => {
    const row = new Float32Array([0.1, 0.5, 0.98])
    expect(collectNeighborsAboveThreshold(row, 0.99)).toEqual([])
  })
})

describe("extractNonOverlappingCommunities", () => {
  it("assigns overlapping items to the largest community first and drops singletons", () => {
    const raw = [
      [2, 3],
      [0, 1, 2],
      [4]
    ]
    expect(extractNonOverlappingCommunities(raw, 2)).toEqual([[0, 1, 2]])
  })

  it("sorts resulting communities by descending size and ascending member indices", () => {
    const raw = [
      [5, 4],
      [2, 0, 1]
    ]
    expect(extractNonOverlappingCommunities(raw, 2)).toEqual([
      [0, 1, 2],
      [4, 5]
    ])
  })
})

describe("fullCommunityDetection", () => {
  it("groups duplicate embeddings, excludes singletons, and reports progress", async () => {
    const dim = 8
    const baseA = unitVector(dim, 0)
    const nearA = l2normalize(new Float32Array([1, 0.05, 0, 0, 0, 0, 0, 0]))
    const baseB = unitVector(dim, 1)
    const baseB2 = unitVector(dim, 1)
    const unique = unitVector(dim, 2)

    const onProgress = vi.fn()
    const groups = await fullCommunityDetection(
      [baseA, unique, baseB, nearA, baseB2],
      0.99,
      onProgress
    )

    expect(groups).toHaveLength(2)
    expect(groups).toContainEqual([0, 3])
    expect(groups).toContainEqual([2, 4])
    expect(onProgress).toHaveBeenCalledWith(5, 5)
  })

  it("returns empty array for fewer than 2 embeddings", async () => {
    expect(await fullCommunityDetection([], 0.99)).toEqual([])
    expect(await fullCommunityDetection([unitVector(4, 0)], 0.99)).toEqual([])
  })
})
