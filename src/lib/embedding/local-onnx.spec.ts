import { describe, expect, it, vi } from "vitest"
import {
  REQUIRED_MODEL_FILES,
  buildEmbeddingGemmaInput,
  downloadMissingModelFiles,
  inferDtypeFromOnnxFile,
  parseHubModelDirName,
  probeLocalModelDir,
  resolveDeviceAttempts,
} from "./local-onnx"

vi.mock("@/commands/fs", () => ({
  listDirectory: vi.fn(async () => []),
  writeFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => {
    throw new Error("not used in these tests")
  }),
}))

type Entry = { name: string; is_dir: boolean }

/** 模拟 HuggingFace hub 缓存目录结构的内存文件系统。 */
function makeListDir(fsMap: Record<string, Entry[]>): (p: string) => Promise<Entry[]> {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "")
  return async (p: string) => {
    const entries = fsMap[norm(p)]
    if (!entries) throw new Error(`ENOENT: ${p}`)
    return entries
  }
}

const snapshotDir = "D:/mempalace/hub/models--onnx-community--embeddinggemma-300m-ONNX/snapshots/5090578d9565bb06545b4552f76e6bc2c93e4a66"

const fullHubFs = {
  "D:/mempalace/hub": [{ name: "models--onnx-community--embeddinggemma-300m-ONNX", is_dir: true }],
  "D:/mempalace/hub/models--onnx-community--embeddinggemma-300m-ONNX": [
    { name: "refs", is_dir: true },
    { name: "snapshots", is_dir: true },
  ],
  "D:/mempalace/hub/models--onnx-community--embeddinggemma-300m-ONNX/snapshots": [
    { name: "5090578d9565bb06545b4552f76e6bc2c93e4a66", is_dir: true },
  ],
  [snapshotDir]: [
    { name: "tokenizer.json", is_dir: false },
    { name: "config.json", is_dir: false },
    { name: "tokenizer_config.json", is_dir: false },
    { name: "special_tokens_map.json", is_dir: false },
    { name: "onnx", is_dir: true },
  ],
  [`${snapshotDir}/onnx`]: [
    { name: "model_quantized.onnx", is_dir: false },
    { name: "model_quantized.onnx_data", is_dir: false },
  ],
}

describe("buildEmbeddingGemmaInput", () => {
  it("query 使用检索任务前缀", () => {
    expect(buildEmbeddingGemmaInput("风起", "query")).toBe("task: search result | query: 风起")
  })

  it("passage 使用文档前缀", () => {
    expect(buildEmbeddingGemmaInput("正文内容", "passage")).toBe("title: none | text: 正文内容")
  })

  it("空白输入不崩溃，前后缀仍完整", () => {
    expect(buildEmbeddingGemmaInput("   ", "query")).toBe("task: search result | query: ")
  })

  it("超长输入截断到上限并加省略号", () => {
    const long = "长".repeat(6001)
    const out = buildEmbeddingGemmaInput(long, "passage")
    expect(out).toContain("title: none | text: ")
    expect(out.length).toBeLessThan("title: none | text: ".length + 6002)
    expect(out.endsWith("…")).toBe(true)
  })
})

describe("parseHubModelDirName", () => {
  it("解析标准 models--org--name 目录名", () => {
    expect(parseHubModelDirName("models--onnx-community--embeddinggemma-300m-ONNX")).toBe(
      "onnx-community/embeddinggemma-300m-ONNX",
    )
  })

  it("非 models-- 前缀返回 null", () => {
    expect(parseHubModelDirName("embeddinggemma")).toBeNull()
  })

  it("缺 org 或 name 返回 null", () => {
    expect(parseHubModelDirName("models--onlyone")).toBeNull()
    expect(parseHubModelDirName("models--a--")).toBeNull()
  })
})

describe("inferDtypeFromOnnxFile", () => {
  it("quantized 权重映射为 q8", () => {
    expect(inferDtypeFromOnnxFile("model_quantized.onnx")).toBe("q8")
  })

  it("fp32/fp16 权重", () => {
    expect(inferDtypeFromOnnxFile("model.onnx")).toBe("fp32")
    expect(inferDtypeFromOnnxFile("model_fp16.onnx")).toBe("fp16")
  })

  it("未知命名返回 null", () => {
    expect(inferDtypeFromOnnxFile("weights.onnx")).toBeNull()
  })
})

describe("probeLocalModelDir", () => {
  it("从 hub 缓存根逐层解析到 snapshot，识别 quantized 权重与 external data", async () => {
    const probe = await probeLocalModelDir("D:/mempalace/hub", makeListDir(fullHubFs))
    expect(probe.status).toBe("ready")
    expect(probe.modelRoot).toBe(snapshotDir)
    expect(probe.repoId).toBe("onnx-community/embeddinggemma-300m-ONNX")
    expect(probe.onnxFile).toBe("model_quantized.onnx")
    expect(probe.dtype).toBe("q8")
    expect(probe.externalData).toBe(true)
    expect(probe.missing).toEqual([])
  })

  it("直接传 snapshot 目录同样解析", async () => {
    const probe = await probeLocalModelDir(snapshotDir, makeListDir(fullHubFs))
    expect(probe.status).toBe("ready")
    expect(probe.modelRoot).toBe(snapshotDir)
  })

  it("缺 config.json / tokenizer_config.json 时报告 missing_files 并给出补齐 repoId", async () => {
    const fsWithoutConfig = {
      ...fullHubFs,
      [snapshotDir]: (fullHubFs[snapshotDir] as Entry[]).filter(
        (e) => e.name !== "config.json" && e.name !== "tokenizer_config.json",
      ),
    }
    const probe = await probeLocalModelDir("D:/mempalace/hub", makeListDir(fsWithoutConfig))
    expect(probe.status).toBe("missing_files")
    expect(probe.missing).toContain("config.json")
    expect(probe.missing).toContain("tokenizer_config.json")
    expect(probe.repoId).toBe("onnx-community/embeddinggemma-300m-ONNX")
  })

  it("普通模型目录（onnx/ + tokenizer.json）", async () => {
    const plainFs = {
      "E:/models/bge": [
        { name: "tokenizer.json", is_dir: false },
        { name: "config.json", is_dir: false },
        { name: "tokenizer_config.json", is_dir: false },
        { name: "onnx", is_dir: true },
      ],
      "E:/models/bge/onnx": [{ name: "model.onnx", is_dir: false }],
    }
    const probe = await probeLocalModelDir("E:/models/bge", makeListDir(plainFs))
    expect(probe.status).toBe("ready")
    expect(probe.modelRoot).toBe("E:/models/bge")
    expect(probe.onnxFile).toBe("model.onnx")
    expect(probe.dtype).toBe("fp32")
    expect(probe.externalData).toBe(false)
  })

  it("目录里没有任何模型结构时返回 invalid", async () => {
    const probe = await probeLocalModelDir("D:/empty", makeListDir({ "D:/empty": [{ name: "readme.txt", is_dir: false }] }))
    expect(probe.status).toBe("invalid")
    expect(probe.modelRoot).toBeNull()
  })

  it("有权重但无 tokenizer 时不算 ready（结构不认识）", async () => {
    const onlyWeights = {
      "D:/weights": [{ name: "model_quantized.onnx", is_dir: false }],
    }
    const probe = await probeLocalModelDir("D:/weights", makeListDir(onlyWeights))
    expect(probe.status).toBe("invalid")
  })

  it("空输入返回 invalid", async () => {
    const probe = await probeLocalModelDir("   ", makeListDir({}))
    expect(probe.status).toBe("invalid")
  })
})

describe("REQUIRED_MODEL_FILES", () => {
  it("包含 transformers.js 加载的核心文件", () => {
    expect(REQUIRED_MODEL_FILES).toContain("config.json")
    expect(REQUIRED_MODEL_FILES).toContain("tokenizer.json")
    expect(REQUIRED_MODEL_FILES).toContain("tokenizer_config.json")
  })
})

describe("resolveDeviceAttempts", () => {
  it("WebGPU 可用时先 GPU 后 CPU 兜底", () => {
    expect(resolveDeviceAttempts(true)).toEqual([{ device: "webgpu" }, { device: "wasm" }])
  })

  it("WebGPU 不可用时直接 CPU", () => {
    expect(resolveDeviceAttempts(false)).toEqual([{ device: "wasm" }])
  })

  it("顺序保证 CPU 永远是最后一档", () => {
    const attempts = resolveDeviceAttempts(true)
    expect(attempts[attempts.length - 1].device).toBe("wasm")
  })
})

describe("downloadMissingModelFiles", () => {
  it("缺少 repoId 或 modelRoot 时给出可读错误", async () => {
    await expect(
      downloadMissingModelFiles(
        {
          status: "missing_files",
          modelRoot: null,
          repoId: null,
          missing: ["config.json"],
          optionalMissing: [],
          onnxFile: null,
          dtype: null,
          externalData: false,
        },
        ["config.json"],
      ),
    ).rejects.toThrow("无法确定模型根目录")
  })
})
