/**
 * 清理 vite 从 onnxruntime-web 依赖链卷进 dist/assets 的冗余 ORT wasm。
 *
 * 本地 ONNX Embedding 的运行库走应用内置的 public/ort/（scripts/sync-ort-assets.mjs
 * 同步，构建后位于 dist/ort/，文件名固定），运行时由 env.backends.onnx.wasm.wasmPaths
 * 显式指向。vite 资产管线在打包 @huggingface/transformers 时会顺带把 node_modules
 * 里的 ORT 变体 wasm（如 ort-wasm-simd-threaded.asyncify-*.wasm，约 26MB）作为
 * hash 资产复制进 dist/assets——运行时永远引用不到，却拖慢构建并让嵌入 exe 的
 * 前端资产虚胖。此脚本在 vite build 之后删除这些冗余文件。
 *
 * 只删 dist/assets 下的 ort-wasm-*.wasm；dist/ort/（public 复制的运行库）不动。
 */
import { readdirSync, rmSync, existsSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const assetsDir = resolve(root, "dist", "assets")

if (!existsSync(assetsDir)) {
  console.log("[clean-ort-bundle] dist/assets 不存在，跳过")
  process.exit(0)
}

const redundant = readdirSync(assetsDir).filter(
  (name) => /^ort-wasm-.*\.wasm$/.test(name),
)

for (const name of redundant) {
  rmSync(resolve(assetsDir, name))
  console.log(`[clean-ort-bundle] 已删除冗余 ORT wasm：dist/assets/${name}`)
}

console.log(
  redundant.length === 0
    ? "[clean-ort-bundle] 没有冗余 ORT wasm，无需清理"
    : `[clean-ort-bundle] 完成，共删除 ${redundant.length} 个冗余文件`,
)
