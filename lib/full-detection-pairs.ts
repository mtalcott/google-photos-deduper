export interface RowRange {
  startRow: number
  endRow: number
}

export function partitionRowRanges(n: number, numWorkers: number): RowRange[] {
  if (n <= 0 || numWorkers <= 0) return []
  const count = Math.min(numWorkers, n)
  const totalPairs = (n * (n - 1)) / 2
  if (totalPairs === 0) return [{ startRow: 0, endRow: n }]

  const targetPerWorker = totalPairs / count
  const ranges: RowRange[] = []
  let startRow = 0
  let cumulativePairs = 0
  let nextThreshold = targetPerWorker

  for (let i = 0; i < n; i++) {
    cumulativePairs += n - 1 - i
    if (
      ranges.length < count - 1 &&
      cumulativePairs >= nextThreshold &&
      i + 1 < n
    ) {
      ranges.push({ startRow, endRow: i + 1 })
      startRow = i + 1
      nextThreshold = targetPerWorker * (ranges.length + 1)
    }
  }

  if (startRow < n) {
    ranges.push({ startRow, endRow: n })
  }

  return ranges
}

export function findUpperTrianglePairs(
  embeddings: Float32Array[],
  startRow: number,
  endRow: number,
  threshold: number
): number[] {
  const n = embeddings.length
  if (n < 2) return []
  const dim = embeddings[0].length
  const pairs: number[] = []
  const clampedEnd = Math.min(endRow, n)

  for (let i = Math.max(0, startRow); i < clampedEnd; i++) {
    const aRow = embeddings[i]
    for (let j = i + 1; j < n; j++) {
      const bRow = embeddings[j]
      let dot = 0
      for (let k = 0; k < dim; k++) {
        dot += aRow[k] * bRow[k]
      }
      if (dot >= threshold) {
        pairs.push(i, j)
      }
    }
  }

  return pairs
}

export function buildCommunitiesFromPairs(
  n: number,
  pairs: number[],
  minCommunitySize = 2
): number[][] {
  if (n < minCommunitySize || pairs.length === 0) return []

  const neighbors: number[][] = Array.from({ length: n }, (_, i) => [i])
  for (let p = 0; p < pairs.length; p += 2) {
    const i = pairs[p]
    const j = pairs[p + 1]
    neighbors[i].push(j)
    neighbors[j].push(i)
  }

  const extractedCommunities: number[][] = []
  for (let i = 0; i < n; i++) {
    if (neighbors[i].length >= minCommunitySize) {
      extractedCommunities.push(neighbors[i])
    }
  }

  extractedCommunities.sort((a, b) => b.length - a.length)

  const uniqueCommunities: number[][] = []
  const assignedIds = new Set<number>()

  for (const community of extractedCommunities) {
    const nonOverlapping = community
      .slice()
      .sort((a, b) => a - b)
      .filter((idx) => !assignedIds.has(idx))

    if (nonOverlapping.length >= minCommunitySize) {
      uniqueCommunities.push(nonOverlapping)
      for (const idx of nonOverlapping) assignedIds.add(idx)
    }
  }

  uniqueCommunities.sort((a, b) => b.length - a.length)
  return uniqueCommunities
}
