/**
 * 把 onnxruntime-web 的 WASM 运行库同步到 public/ort/，
 * 供"本地 ONNX Embedding"在离线环境（无 CDN）加载使用。
 *
 * 由 `npm run dev` / `npm run build` 前置调用；public/ort/ 被 .gitignore
 * 排除（27MB 二进制不入版本库），任何环境装好依赖后首次运行即自动生成。
 */
import { copyFileSync, mkdirSync, existsSync, statSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const sourceDir = resolve(root, "node_modules", "onnxruntime-web", "dist")
const targetDir = resolve(root, "public", "ort")

// transformers.js v4 默认使用 jsep 构建（支持 webgpu，wasm 后备兼容）
const FILES = [
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
]

if (!existsSync(sourceDir)) {
  console.error("[sync-ort-assets] 缺少 onnxruntime-web，请先 npm ci / npm install")
  process.exit(1)
}

mkdirSync(targetDir, { recursive: true })

const sha1 = (filePath) =>
  createHash("sha1").update(readFileSync(filePath)).digest("hex")

let copied = 0
for (const file of FILES) {
  const src = resolve(sourceDir, file)
  const dest = resolve(targetDir, file)
  if (!existsSync(src)) {
    console.error(`[sync-ort-assets] 源文件缺失：${src}`)
    process.exit(1)
  }
  if (existsSync(dest) && statSync(dest).size === statSync(src).size && sha1(dest) === sha1(src)) {
    continue
  }
  copyFileSync(src, dest)
  copied += 1
  console.log(`[sync-ort-assets] ${file} → public/ort/ (${(statSync(src).size / 1024 / 1024).toFixed(1)} MB)`)
}

console.log(copied === 0 ? "[sync-ort-assets] 已是最新，无需复制" : `[sync-ort-assets] 完成，共复制 ${copied} 个文件`)
