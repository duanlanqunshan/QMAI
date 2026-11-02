/**
 * 本地 ONNX Embedding —— 桌面端内置 transformers.js（ONNX Runtime Web），
 * 直接加载磁盘上的 transformers.js 兼容模型目录并离线推理。
 *
 * 支持的目录形态（加载前自动探测）：
 *   1. HuggingFace hub 缓存根：  D:\...\hub                     （含 models--org--name/*）
 *   2. hub 模型目录：             D:\...\models--org--name       （含 snapshots/<hash>/）
 *   3. hub snapshot 目录：        D:\...\snapshots\<hash>        （含 onnx/ + tokenizer.json）
 *   4. 普通模型目录：             任意含 onnx/*.onnx + tokenizer.json 的目录
 *
 * 文件访问走 Tauri asset protocol（convertFileSrc）：把模型根目录编码为
 * `http://asset.localhost/<encoded>` URL 后直接作为模型 ID 传给 pipeline，
 * transformers.js 会在其后追加 `/config.json`、`/tokenizer.json`、
 * `/onnx/model_quantized.onnx` 等路径 fetch——asset protocol 解码后正好映射
 * 回磁盘文件。external-data 权重（model_quantized.onnx + 308MB .onnx_data）
 * 通过 pipeline 选项 use_external_data_format 声明，transformers.js 会把
 * 数据块读成内存传给 ORT，无需 ORT 自己按相对 URL 拉取。
 */
import { listDirectory, writeFile } from "@/commands/fs"
import type { EmbeddingConfig } from "@/stores/wiki-store"
import type { ProgressInfo } from "@huggingface/transformers"
import { normalizePath } from "@/lib/path-utils"
import { getHttpFetch } from "@/lib/tauri-fetch"

// ── 常量 ─────────────────────────────────────────────────────────────────

/** transformers.js / embeddinggemma 要求的核心文件（相对模型根目录）。 */
export const REQUIRED_MODEL_FILES = ["config.json", "tokenizer.json", "tokenizer_config.json"] as const

/** 可选但建议存在的文件；缺失时能加载则加载，仅在探测结果中提示。 */
export const OPTIONAL_MODEL_FILES = ["special_tokens_map.json"] as const

/**
 * 输入截断上限（字符）。embeddinggemma 上下文 2048 token，中文约 1 字/token，
 * 加上任务前缀后 6000 字符留有充分余量；chunker 默认 maxChunkChars=1500，
 * 正常不会触及，仅为防用户调大分块后单条过长把 ORT 压崩。
 */
const LOCAL_INPUT_MAX_CHARS = 6000

// ── 纯函数（可单测）─────────────────────────────────────────────────────

/**
 * embeddinggemma 官方要求按用途加任务前缀，检索质量依赖它：
 *   query    → "task: search result | query: {text}"
 *   passage  → "title: none | text: {text}"
 * 其他模型此前缀无害（token 化后近似普通文本），统一加，保持行为一致。
 */
export function buildEmbeddingGemmaInput(
  text: string,
  inputType: "query" | "passage",
  maxChars = LOCAL_INPUT_MAX_CHARS,
): string {
  const trimmed = text.trim()
  const safe = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed
  return inputType === "query"
    ? `task: search result | query: ${safe}`
    : `title: none | text: ${safe}`
}

/** `models--onnx-community--embeddinggemma-300m-ONNX` → repo id `onnx-community/embeddinggemma-300m-ONNX`。 */
export function parseHubModelDirName(dirName: string): string | null {
  if (!dirName.startsWith("models--")) return null
  const rest = dirName.slice("models--".length)
  const idx = rest.indexOf("--")
  if (idx <= 0 || idx >= rest.length - 2) return null
  const org = rest.slice(0, idx)
  const name = rest.slice(idx + 2)
  if (!org.trim() || !name.trim()) return null
  return `${org}/${name}`
}

/** transformers.js 的 ONNX dtype 字面量（与 @huggingface/transformers 的 pipeline 选项对齐）。 */
export type LocalOnnxDtype =
  | "fp32"
  | "fp16"
  | "int8"
  | "uint8"
  | "q8"
  | "q4"
  | "q4f16"
  | "q2"
  | "q1"

/** 从 onnx 权重文件名反推 transformers.js dtype（决定 pipeline 加载哪个文件）。 */
export function inferDtypeFromOnnxFile(fileName: string): LocalOnnxDtype | null {
  // 优先级：quantized > q8 生态常见命名，避免误判
  if (fileName === "model_quantized.onnx") return "q8"
  if (fileName === "model.onnx") return "fp32"
  if (fileName === "model_fp16.onnx") return "fp16"
  if (fileName === "model_int8.onnx") return "int8"
  if (fileName === "model_uint8.onnx") return "uint8"
  if (fileName === "model_q4.onnx") return "q4"
  if (fileName === "model_q4f16.onnx") return "q4f16"
  if (fileName === "model_q2.onnx") return "q2"
  if (fileName === "model_q1.onnx") return "q1"
  return null
}

export interface LocalModelProbe {
  /** `ready` 可直接加载；`missing_files` 缺必需文件（补齐后可用）；`invalid` 目录结构不认识。 */
  status: "ready" | "missing_files" | "invalid"
  /** 解析出的模型根目录（含 onnx/ 与 tokenizer），绝对路径、正斜杠。 */
  modelRoot: string | null
  /** HuggingFace repo id（org/name），从 models-- 目录名推导；用于缺文件一键补齐。 */
  repoId: string | null
  /** 缺失的必需文件（相对模型根），如 ["config.json", "tokenizer_config.json"]。 */
  missing: string[]
  /** 建议补齐的可选文件。 */
  optionalMissing: string[]
  /** 发现的 onnx 权重文件名（如 "model_quantized.onnx"）；null = 没有任何权重。 */
  onnxFile: string | null
  /** 推断的 transformers.js dtype；null = 无法从文件名推断。 */
  dtype: LocalOnnxDtype | null
  /** 权重是否为 external-data 格式（同目录存在 `<onnxFile>_data`）。 */
  externalData: boolean
}

/**
 * 逐层解析用户给的目录，找到真正的"模型根"。
 * 返回 null 表示该层不认识；调用方会尝试下一层。
 */
async function descendToModelRoot(
  dir: string,
  listDir: (p: string) => Promise<Array<{ name: string; is_dir: boolean }>>,
  depth: number,
): Promise<{ modelRoot: string; repoId: string | null } | null> {
  if (depth > 4) return null
  let entries: Array<{ name: string; is_dir: boolean }>
  try {
    entries = await listDir(dir)
  } catch {
    return null
  }
  if (!entries || entries.length === 0) return null

  const hasTokenizer = entries.some((e) => !e.is_dir && e.name === "tokenizer.json")
  const hasOnnxDir = entries.some((e) => e.is_dir && e.name === "onnx")
  if (hasTokenizer && hasOnnxDir) {
    return { modelRoot: dir, repoId: null }
  }
  // 普通布局但 tokenizer 在根、onnx 也在根（单文件权重）
  const hasOnnxFile = entries.some((e) => !e.is_dir && e.name.endsWith(".onnx"))
  if (hasTokenizer && hasOnnxFile) {
    return { modelRoot: dir, repoId: null }
  }

  const repoId = parseHubModelDirName(dir.split("/").pop() ?? "")
  // hub 模型目录 → snapshots/<hash>
  const snapshots = entries.find((e) => e.is_dir && e.name === "snapshots")
  if (snapshots) {
    try {
      const inner = await listDir(`${dir}/snapshots`)
      const hash = inner?.find((e) => e.is_dir)
      if (hash) {
        const resolved = await descendToModelRoot(`${dir}/snapshots/${hash.name}`, listDir, depth + 1)
        if (resolved) return { modelRoot: resolved.modelRoot, repoId: resolved.repoId ?? repoId }
      }
    } catch { /* snapshots 不可读，继续 */ }
  }
  // hub 缓存根 → models--org--name/*
  const modelDir = entries.find((e) => e.is_dir && e.name.startsWith("models--"))
  if (modelDir) {
    const resolved = await descendToModelRoot(`${dir}/${modelDir.name}`, listDir, depth + 1)
    if (resolved) return resolved
  }
  return null
}

/**
 * 探测本地模型目录。listDir 可注入（纯逻辑测试用 mock）。
 */
export async function probeLocalModelDir(
  dir: string,
  listDir: (p: string) => Promise<Array<{ name: string; is_dir: boolean }>> = listDirectory,
): Promise<LocalModelProbe> {
  const invalid: LocalModelProbe = {
    status: "invalid",
    modelRoot: null,
    repoId: null,
    missing: [],
    optionalMissing: [],
    onnxFile: null,
    dtype: null,
    externalData: false,
  }
  const normalized = normalizePath(dir.trim())
  if (!normalized) return invalid

  const resolved = await descendToModelRoot(normalized, listDir, 0)
  if (!resolved?.modelRoot) return invalid

  const root = resolved.modelRoot
  let rootEntries: Array<{ name: string; is_dir: boolean }>
  let onnxEntries: Array<{ name: string; is_dir: boolean }> = []
  try {
    rootEntries = await listDir(root)
    onnxEntries = await listDir(`${root}/onnx`).catch(() => [])
  } catch {
    return invalid
  }

  const names = new Set(rootEntries.filter((e) => !e.is_dir).map((e) => e.name))
  const onnxNames = onnxEntries.filter((e) => !e.is_dir).map((e) => e.name)

  const missing = REQUIRED_MODEL_FILES.filter((f) => !names.has(f))
  const optionalMissing = OPTIONAL_MODEL_FILES.filter((f) => !names.has(f))

  // 权重：onnx/ 子目录优先，根目录 .onnx 兜底
  let onnxFile: string | null = null
  for (const candidate of ["model_quantized.onnx", "model.onnx", "model_fp16.onnx"]) {
    if (onnxNames.includes(candidate)) {
      onnxFile = candidate
      break
    }
  }
  let onnxSubfolder = true
  if (!onnxFile) {
    const rootOnnx = rootEntries.map((e) => e.name).find((n) => n.endsWith(".onnx"))
    if (rootOnnx) {
      onnxFile = rootOnnx
      onnxSubfolder = false
    }
  }
  if (onnxFile && onnxSubfolder) {
    const externalName = `${onnxFile}_data`
    const externalData = onnxNames.includes(externalName)
    if (externalData) {
      return {
        status: missing.length > 0 ? "missing_files" : "ready",
        modelRoot: root,
        repoId: resolved.repoId,
        missing,
        optionalMissing,
        onnxFile,
        dtype: inferDtypeFromOnnxFile(onnxFile),
        externalData,
      }
    }
  }

  if (!onnxFile) {
    // 没有权重文件：结构认识但无法推理 → 按缺文件处理并说明
    return {
      status: "missing_files",
      modelRoot: root,
      repoId: resolved.repoId,
      missing,
      optionalMissing,
      onnxFile: null,
      dtype: null,
      externalData: false,
    }
  }

  return {
    status: missing.length > 0 ? "missing_files" : "ready",
    modelRoot: root,
    repoId: resolved.repoId,
    missing,
    optionalMissing,
    onnxFile,
    dtype: inferDtypeFromOnnxFile(onnxFile),
    externalData: false,
  }
}

/**
 * 从 HuggingFace 下载缺失的必需/可选文件（config.json 等都是小文本 JSON）
 * 写入模型根目录。需要联网，仅补齐，绝不覆盖已有文件。
 * 返回实际下载的文件列表。
 */
export async function downloadMissingModelFiles(
  probe: LocalModelProbe,
  files: string[],
  onFileDone?: (file: string) => void,
): Promise<string[]> {
  if (!probe.modelRoot || !probe.repoId) {
    throw new Error("无法确定模型根目录或 HuggingFace 仓库名，请手动补齐缺失文件。")
  }
  const httpFetch = await getHttpFetch()
  const downloaded: string[] = []
  for (const file of files) {
    const target = `${probe.modelRoot}/${file}`
    try {
      // 已有文件不覆盖（probe 阶段可能刚好被别的进程补齐）
      const existing = await import("@/commands/fs").then((m) => m.readFile(target)).catch(() => null)
      if (existing != null && existing.trim()) {
        continue
      }
      const url = `https://huggingface.co/${probe.repoId}/resolve/main/${file}`
      const resp = await httpFetch(url, { method: "GET" })
      if (!resp.ok) {
        throw new Error(`下载 ${file} 失败：HTTP ${resp.status}`)
      }
      const text = await resp.text()
      if (!text.trim()) throw new Error(`下载 ${file} 失败：响应为空`)
      await writeFile(target, text)
      downloaded.push(file)
      onFileDone?.(file)
    } catch (err) {
      throw new Error(
        `补齐 ${file} 失败：${err instanceof Error ? err.message : String(err)}。` +
          `也可手动从 https://huggingface.co/${probe.repoId}/tree/main 下载该文件，放到 ${probe.modelRoot}\\ 下。`,
      )
    }
  }
  return downloaded
}

// ── 运行时（懒加载单例）─────────────────────────────────────────────────

interface LocalPipelineState {
  key: string | null
  /** pipeline 实例来自动态 import 的 @huggingface/transformers，统一以 unknown 持有避免类型层耦合。 */
  pipeline: unknown
  loading: Promise<unknown> | null
}

const pipelineState: LocalPipelineState = { key: null, pipeline: null, loading: null }

export function resetLocalPipeline(): void {
  pipelineState.key = null
  pipelineState.pipeline = null
  pipelineState.loading = null
  activeDevice = null
}

// ── 设备选择（GPU 优先，自动回退 CPU）──────────────────────────────────

export type LocalInferenceDevice = "webgpu" | "wasm"

/**
 * 纯函数：按 WebGPU 可用性生成设备尝试顺序。
 * 可用 → 先 GPU 再 CPU 兜底；不可用 → 直接 CPU。
 * 内置的 jsep 运行库本身就是 WebGPU + CPU 二合一构建，两种设备零额外体积。
 */
export function resolveDeviceAttempts(webgpuAvailable: boolean): Array<{ device: LocalInferenceDevice }> {
  return webgpuAvailable
    ? [{ device: "webgpu" }, { device: "wasm" }]
    : [{ device: "wasm" }]
}

/** 运行时探测 WebGPU 是否可用（依赖 WebView2 Runtime 与显卡驱动，老环境可能为 false）。 */
export async function detectWebgpuAvailable(): Promise<boolean> {
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu
    if (!gpu) return false
    const adapter = await gpu.requestAdapter()
    return adapter != null
  } catch {
    return false
  }
}

/** 当前 pipeline 实际使用的推理设备（加载成功后有效；UI 与测试结果显示用）。 */
let activeDevice: LocalInferenceDevice | null = null

export function getLocalPipelineDevice(): LocalInferenceDevice | null {
  return activeDevice
}

function ortAssetBase(): string {
  // vite base 默认 "/"；wasm 资产由 scripts/sync-ort-assets.mjs 同步到 public/ort/
  const base = import.meta.env.BASE_URL || "/"
  return `${base}ort/`
}

export interface LocalPipelineLoadError extends Error {
  probe?: LocalModelProbe
}

/**
 * 加载（或复用）本地 pipeline。cfg.localModelDir 变化会重建。
 * 抛错时 message 已汉化，probe 挂在 error.probe 上供 UI 展示补齐选项。
 */
export async function ensureLocalPipeline(
  cfg: EmbeddingConfig,
  onProgress?: (info: { file: string; loaded: number; total: number }) => void,
): Promise<unknown> {
  const dir = cfg.localModelDir?.trim()
  if (!dir) {
    throw new Error("未设置本地模型目录。请先在设置 → Embedding 中选择模型目录。")
  }

  const probe = await probeLocalModelDir(dir)
  if (probe.status === "invalid" || !probe.modelRoot) {
    throw new Error(
      `目录中未找到可用的模型文件（需要 tokenizer.json 与 onnx 权重）。` +
        `支持 HuggingFace hub 缓存目录（models--org--name/snapshots/...）或直接选择模型根目录。当前目录：${dir}`,
    )
  }
  if (!probe.onnxFile || !probe.dtype) {
    throw new Error(`未在模型目录中找到可识别的 onnx 权重文件（如 model_quantized.onnx）。`)
  }
  if (probe.missing.length > 0) {
    const err = new Error(
      `模型目录缺少必需文件：${probe.missing.join("、")}。` +
        (probe.repoId
          ? `可点击"从 HuggingFace 补齐"自动下载，或手动从 https://huggingface.co/${probe.repoId}/tree/main 下载放入模型目录。`
          : "请从模型来源仓库下载对应文件放入模型目录。"),
    ) as LocalPipelineLoadError
    err.probe = probe
    throw err
  }

  const { convertFileSrc } = await import("@tauri-apps/api/core")
  const { env, pipeline } = await import("@huggingface/transformers")

  const key = `${probe.modelRoot}::${probe.dtype}`
  if (pipelineState.key === key && pipelineState.pipeline) {
    return pipelineState.pipeline
  }
  if (pipelineState.loading && pipelineState.key === key) {
    return pipelineState.loading
  }

  // ORT wasm 运行库走应用内置静态资产（离线，不走 CDN）。
  const wasmEnv = env.backends.onnx?.wasm
  if (wasmEnv) {
    wasmEnv.wasmPaths = {
      wasm: `${ortAssetBase()}ort-wasm-simd-threaded.jsep.wasm`,
      mjs: `${ortAssetBase()}ort-wasm-simd-threaded.jsep.mjs`,
    }
  }

  const modelUrl = convertFileSrc(probe.modelRoot)
  // 卫兵已确保非空；提取为 const 让类型收窄跨下方 async 闭包保留（属性收窄不跨闭包）
  const modelDtype = probe.dtype
  // GPU 优先（WebGPU），环境不可用或会话创建失败自动回退 CPU（wasm）。
  // 内置的 jsep 运行库本身是 WebGPU + CPU 二合一构建，两种设备共用同一份 wasm。
  const attempts = resolveDeviceAttempts(await detectWebgpuAvailable())
  const progressCallback = onProgress
    ? (info: ProgressInfo) =>
        onProgress({
          file: "file" in info && typeof info.file === "string" ? info.file : "",
          loaded: "loaded" in info && typeof info.loaded === "number" ? info.loaded : 0,
          total: "total" in info && typeof info.total === "number" ? info.total : 0,
        })
    : undefined

  pipelineState.key = key
  pipelineState.loading = (async () => {
    let lastError: unknown = null
    for (const attempt of attempts) {
      try {
        const instance = await pipeline("feature-extraction", modelUrl, {
          dtype: modelDtype,
          device: attempt.device,
          // external-data 权重（model_quantized.onnx + .onnx_data）：
          // 1 = 单数据块，transformers.js 会 fetch `${modelUrl}/onnx/<onnxFile>_data`
          // 并作为内存 externalData 传给 ORT。
          use_external_data_format: probe.externalData ? 1 : 0,
          progress_callback: progressCallback,
        })
        pipelineState.pipeline = instance
        activeDevice = attempt.device
        return instance
      } catch (err) {
        // GPU 失败继续尝试下一档（CPU）；全部失败才在循环外抛错
        lastError = err
      }
    }
    // 所有设备（含 CPU 兜底）都失败：清空缓存，下次调用重新走探测与加载
    resetLocalPipeline()
    const raw = lastError instanceof Error ? lastError.message : String(lastError)
    throw new Error(`本地模型加载失败：${raw.slice(0, 500)}`)
  })()

  try {
    return await pipelineState.loading
  } finally {
    pipelineState.loading = null
  }
}

/**
 * 用本地模型生成一条 embedding。返回归一化 mean-pooled 向量，
 * 与同模型 API 输出同向量空间。
 */
export async function embedLocalText(
  text: string,
  cfg: EmbeddingConfig,
  inputType: "query" | "passage",
  onProgress?: (info: { file: string; loaded: number; total: number }) => void,
): Promise<number[]> {
  const extractor = (await ensureLocalPipeline(cfg, onProgress)) as {
    (prompt: string, options: { pooling: "mean"; normalize: boolean }): Promise<{
      tolist(): number[][]
      data: Float32Array
      dims: number[]
    }>
  }
  const prompt = buildEmbeddingGemmaInput(text, inputType)
  const output = await extractor(prompt, { pooling: "mean", normalize: true })
  const list = output.tolist()
  if (Array.isArray(list) && Array.isArray(list[0])) return list[0]
  // 某些版本返回一维；兜底取 data
  return Array.from(output.data)
}
