import { cpSync, existsSync, mkdirSync, statSync, writeFileSync, renameSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))

const releaseExe = resolve(root, "src-tauri/target/release/qmai.exe")
const portableDevExe = resolve(root, "src-tauri/target/portable-dev/qmai.exe")
const sourceExe = existsSync(releaseExe) ? releaseExe : portableDevExe
const releasePdfium = resolve(root, "src-tauri/target/release/pdfium/pdfium.dll")
const portableDevPdfium = resolve(root, "src-tauri/target/portable-dev/pdfium/pdfium.dll")
const sourcePdfium = sourceExe === releaseExe ? releasePdfium : portableDevPdfium
const outDir = resolve(root, "release-portable")
const outExe = resolve(outDir, "QMaiWrite.exe")
const outPdfium = resolve(outDir, "pdfium/pdfium.dll")
const outSkillDir = resolve(outDir, "NvwaSKILL")
const manifest = resolve(outDir, "version-info.json")
const backupDir = resolve("D:/opencode_default/备份/QMAI", `${new Date().toISOString().replace(/[:.]/g, "-")}_portable`)

if (!existsSync(sourceExe)) {
  throw new Error(`未找到最新 EXE，请先运行 npm run tauri build：${sourceExe}`)
}

// 只备份，不删除旧版本或用户放入的文件。
if (existsSync(outDir)) cpSync(outDir, backupDir, { recursive: true, errorOnExist: true, force: false })

mkdirSync(outDir, { recursive: true })

// 复制 exe，处理被占用的情况
try {
  if (existsSync(outExe)) {
    const backupExe = resolve(outDir, `QMaiWrite-old-${Date.now()}.exe`)
    renameSync(outExe, backupExe)
  }
  cpSync(sourceExe, outExe)
} catch (e) {
  throw new Error("无法替换 EXE，请关闭正在运行的应用后重试。", { cause: e })
}

if (existsSync(sourcePdfium)) {
  mkdirSync(dirname(outPdfium), { recursive: true })
  try {
    cpSync(sourcePdfium, outPdfium)
  } catch {}
}

// 复制 NvwaSKILL 文件夹到便携版目录
const sourceSkillDir = resolve(root, "NvwaSKILL")
if (existsSync(sourceSkillDir)) {
  mkdirSync(outSkillDir, { recursive: true })
  cpSync(sourceSkillDir, outSkillDir, { recursive: true })
}

const exeStat = statSync(outExe)
writeFileSync(manifest, JSON.stringify({
  productName: "墨客AI写作",
  version: pkg.version,
  builtAt: new Date().toISOString(),
  sourceExe,
  portableExe: outExe,
  exeBytes: exeStat.size,
  includesPdfium: existsSync(outPdfium),
  includesNvwaSkill: existsSync(outSkillDir),
}, null, 2), "utf8")

console.log(`便携版已生成：${outExe}`)
console.log(`版本信息：${manifest}`)
