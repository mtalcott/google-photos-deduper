import { describe, expect, it, vi } from "vitest"
import { createImageEmbedderWithFallback } from "../../lib/embedder-helpers"

describe("createImageEmbedderWithFallback", () => {
  const vision = {
    wasmLoaderPath: "",
    wasmBinaryPath: "scripts/vision_wasm_internal.wasm"
  }
  const modelBuffer = new ArrayBuffer(16)

  it("uses GPU delegate when initialization succeeds", async () => {
    const fakeEmbedder = { id: "gpu-embedder" }
    const createFn = vi.fn().mockResolvedValueOnce(fakeEmbedder)

    const result = await createImageEmbedderWithFallback(
      createFn,
      vision,
      modelBuffer
    )

    expect(createFn).toHaveBeenCalledTimes(1)
    expect(createFn.mock.calls[0][1].baseOptions.delegate).toBe("GPU")
    expect(result).toEqual({ embedder: fakeEmbedder, delegate: "GPU" })
  })

  it("falls back to CPU delegate when GPU initialization fails", async () => {
    const fakeCpuEmbedder = { id: "cpu-embedder" }
    const createFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("WebGL unsupported in worker"))
      .mockResolvedValueOnce(fakeCpuEmbedder)

    const result = await createImageEmbedderWithFallback(
      createFn,
      vision,
      modelBuffer
    )

    expect(createFn).toHaveBeenCalledTimes(2)
    expect(createFn.mock.calls[0][1].baseOptions.delegate).toBe("GPU")
    expect(createFn.mock.calls[1][1].baseOptions.delegate).toBe("CPU")
    expect(result).toEqual({ embedder: fakeCpuEmbedder, delegate: "CPU" })
  })

  it("propagates the error if both GPU and CPU initialization fail", async () => {
    const createFn = vi
      .fn()
      .mockRejectedValueOnce(new Error("GPU failed"))
      .mockRejectedValueOnce(new Error("CPU failed"))

    await expect(
      createImageEmbedderWithFallback(createFn, vision, modelBuffer)
    ).rejects.toThrow("CPU failed")
  })
})
