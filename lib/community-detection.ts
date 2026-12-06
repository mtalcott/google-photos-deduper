export function collectNeighborsAboveThreshold(
  row: Float32Array,
  threshold: number
): number[] {
  const cluster: number[] = []
  for (let j = 0; j < row.length; j++) {
    if (row[j] >= threshold) {
      cluster.push(j)
    }
  }
  return cluster
}

export function extractNonOverlappingCommunities(
  rawCommunities: number[][],
  minCommunitySize = 2
): number[][] {
  const sorted = [...rawCommunities].sort((a, b) => b.length - a.length)
  const uniqueCommunities: number[][] = []
  const assignedIds = new Set<number>()

  for (const community of sorted) {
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

function matMulRows(
  A: Float32Array[],
  startA: number,
  endA: number,
  B: Float32Array[],
  startB: number,
  endB: number,
  dim: number
): Float32Array {
  const rowsA = endA - startA
  const rowsB = endB - startB
  const result = new Float32Array(rowsA * rowsB)

  for (let i = 0; i < rowsA; i++) {
    const aRow = A[startA + i]
    for (let j = 0; j < rowsB; j++) {
      const bRow = B[startB + j]
      let dot = 0
      for (let k = 0; k < dim; k++) dot += aRow[k] * bRow[k]
      result[i * rowsB + j] = dot
    }
  }

  return result
}

export async function fullCommunityDetection(
  embeddings: Float32Array[],
  threshold: number,
  onProgress?: (current: number, total: number) => void
): Promise<number[][]> {
  const n = embeddings.length
  if (n < 2) return []
  const dim = embeddings[0].length
  const batchSize = 128
  const minCommunitySize = 2
  const extractedCommunities: number[][] = []

  for (let startIdx = 0; startIdx < n; startIdx += batchSize) {
    const endIdx = Math.min(startIdx + batchSize, n)
    const batchLen = endIdx - startIdx

    const cosScores = matMulRows(embeddings, startIdx, endIdx, embeddings, 0, n, dim)

    for (let i = 0; i < batchLen; i++) {
      const row = cosScores.subarray(i * n, (i + 1) * n)
      const cluster = collectNeighborsAboveThreshold(row, threshold)
      if (cluster.length >= minCommunitySize) {
        extractedCommunities.push(cluster)
      }
    }

    onProgress?.(endIdx, n)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  return extractNonOverlappingCommunities(extractedCommunities, minCommunitySize)
}
