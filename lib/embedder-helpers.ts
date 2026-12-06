export type EmbedderDelegate = "GPU" | "CPU"

export interface EmbedderVisionConfig {
  wasmLoaderPath: string
  wasmBinaryPath: string
}

export interface EmbedderCreateOptions {
  baseOptions: {
    modelAssetBuffer: Uint8Array
    delegate: EmbedderDelegate
  }
  quantize: boolean
  l2Normalize: boolean
  runningMode: "IMAGE"
}

export async function createImageEmbedderWithFallback<T>(
  createFn: (vision: EmbedderVisionConfig, options: EmbedderCreateOptions) => Promise<T>,
  vision: EmbedderVisionConfig,
  modelBuffer: ArrayBuffer
): Promise<{ embedder: T; delegate: EmbedderDelegate }> {
  try {
    const embedder = await createFn(vision, {
      baseOptions: {
        modelAssetBuffer: new Uint8Array(modelBuffer),
        delegate: "GPU"
      },
      quantize: false,
      l2Normalize: true,
      runningMode: "IMAGE"
    })
    return { embedder, delegate: "GPU" }
  } catch {
    const embedder = await createFn(vision, {
      baseOptions: {
        modelAssetBuffer: new Uint8Array(modelBuffer),
        delegate: "CPU"
      },
      quantize: false,
      l2Normalize: true,
      runningMode: "IMAGE"
    })
    return { embedder, delegate: "CPU" }
  }
}
