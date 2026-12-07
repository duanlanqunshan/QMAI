import { useMemo, useState, useCallback, useEffect } from "react"
import { useTranslation } from "react-i18next"
import { Inbox, FileUp, FolderUp, Loader2, Settings2, ChevronDown, ChevronRight, Info, FlaskConical, Sparkles, Save, Trash2, X, Eye } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useWikiStore } from "@/stores/wiki-store"
import { isTauri } from "@/lib/platform"
import { importAnalyzedMaterials, importRawMaterials, collectRawMaterialFiles } from "@/lib/novel/material-import"
import type { MaterialImportResult, MaterialTargetType } from "@/lib/novel/material-import"
import { analyzeMaterials, consolidateAnalyzedItems } from "@/lib/novel/material-analyze"
import type { MaterialAnalysisError, MaterialAnalysisItem, MaterialImportMode } from "@/lib/novel/material-analyze"
import { normalizePath } from "@/lib/path-utils"
import { getNovelTaskLlmConfig } from "@/lib/novel/model-resolver"
import { saveNovelConfig } from "@/lib/project-store"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { ModelSelectInput } from "@/components/settings/model-select-input"
import { SecretInput } from "@/components/settings/secret-input"
import { testNovelModel } from "@/lib/novel/novel-model-test"
import { readFile as tauriReadFile, listDirectory } from "@/commands/fs"
import type { LlmConfig, NovelConfig, NovelTaskLlmConfig, CustomApiMode } from "@/stores/wiki-store"

const TARGET_TYPE_LABELS: Record<MaterialTargetType, string> = {
  chapter_outline: "章节细纲",
  character_profile: "人物小传",
  character_soul: "角色灵魂",
  organization: "组织势力设定",
  power_system: "金手指与能力体系",
  foreshadowing: "伏笔计划",
  location: "地点设定",
  story_outline: "总大纲",
  volume_outline: "分卷大纲",
  act_outline: "幕级大纲",
  writing_method: "创作方法",
  project_soul: "项目灵魂",
  unknown: "未分类导入",
  custom: "自定义类目",
}

const OUTLINE_FOLDER_LABELS: Record<string, string> = {
  "章节细纲": "章节细纲",
  "人物小传": "人物小传",
  "组织势力设定": "组织势力设定",
  "金手指与能力体系": "金手指与能力体系",
  "伏笔计划": "伏笔计划",
  "地点设定": "地点设定",
  "总大纲": "总大纲",
  "分卷大纲": "分卷大纲",
  "幕级大纲": "幕级大纲",
  "创作方法": "创作方法",
  "项目灵魂": "项目灵魂",
  "角色灵魂": "角色灵魂",
  "未分类导入": "未分类导入",
}

const FOLDER_PRIORITY = [
  "项目灵魂",
  "角色灵魂",
  "总大纲",
  "分卷大纲",
  "幕级大纲",
  "章节细纲",
  "人物小传",
  "组织势力设定",
  "金手指与能力体系",
  "地点设定",
  "伏笔计划",
  "创作方法",
  "未分类导入",
]

const PROVIDER_OPTIONS: Array<{ value: LlmConfig["provider"]; label: string }> = [
  { value: "openai", label: "OpenAI" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google" },
  { value: "azure", label: "Azure OpenAI" },
  { value: "ollama", label: "Ollama" },
  { value: "custom", label: "自定义 OpenAI 兼容" },
  { value: "minimax", label: "MiniMax" },
  { value: "claude-code", label: "Claude Code CLI" },
  { value: "codex-cli", label: "Codex CLI" },
]

const PROVIDER_LABEL_MAP: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  azure: "Azure OpenAI",
  ollama: "Ollama",
  custom: "Custom",
  minimax: "MiniMax",
  "claude-code": "Claude Code",
  "codex-cli": "Codex CLI",
}

export function MaterialImportView() {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const setNovelConfig = useWikiStore((s) => s.setNovelConfig)
  const bumpDataVersion = useWikiStore((s) => s.bumpDataVersion)
  const materialImportState = useWikiStore((s) => s.materialImportState)
  const setMaterialImportState = useWikiStore((s) => s.setMaterialImportState)

  const [importing, setImporting] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [analyzingProgress, setAnalyzingProgress] = useState("")
  const [status, setStatus] = useState("")
  const [result, setResult] = useState<MaterialImportResult | null>(null)
  const [useLlmClassification, setUseLlmClassification] = useState(true)
  // 文件处理方式：auto=应用自动判定；force-chapters/force-settings=用户手动指定，
  // 用于在自动判定误判时（如设定总纲被当成章节正文）人工兜底。
  const [importMode, setImportMode] = useState<MaterialImportMode>("auto")
  const [llmExpanded, setLlmExpanded] = useState(false)
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [modelListState, setModelListState] = useState<{ loading: boolean; message: string; success: boolean } | undefined>(undefined)
  const [testState, setTestState] = useState<{ loading: boolean; message: string; success: boolean } | undefined>(undefined)
  const [previewItem, setPreviewItem] = useState<MaterialAnalysisItem | null>(null)
  const [previewMode, setPreviewMode] = useState<"extracted" | "original">("extracted")
  const [previewOriginalContent, setPreviewOriginalContent] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)

  const closePreview = useCallback(() => {
    setPreviewItem(null)
    setPreviewOriginalContent(null)
    setPreviewMode("extracted")
  }, [])

  const openPreview = useCallback((item: MaterialAnalysisItem) => {
    setPreviewItem(item)
    setPreviewOriginalContent(null)
    setPreviewMode("extracted")
    setPreviewLoading(false)
  }, [])

  const switchPreviewMode = useCallback(async (mode: "extracted" | "original") => {
    if (mode === "original" && previewOriginalContent === null && previewItem) {
      setPreviewLoading(true)
      try {
        const text = await tauriReadFile(previewItem.sourcePath)
        setPreviewOriginalContent(text)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        setPreviewOriginalContent(`（无法读取原文件：${msg}）`)
      } finally {
        setPreviewLoading(false)
      }
    }
    setPreviewMode(mode)
  }, [previewItem, previewOriginalContent])

  useEffect(() => () => closePreview(), [closePreview])

  const sourcePaths = materialImportState.sourcePaths
  const analysisResult = materialImportState.analysisResult

  const dedicatedConfig = useMemo(() => getNovelTaskLlmConfig(novelConfig, "materialImport"), [novelConfig])

  const updateConfig = async (patch: Partial<NovelConfig>) => {
    const newConfig = { ...novelConfig, ...patch }
    setNovelConfig(patch)
    await saveNovelConfig(newConfig, project?.id, project?.path)
  }

  const updateDedicated = async (patch: Partial<NovelTaskLlmConfig>) => {
    const current = getNovelTaskLlmConfig(novelConfig, "materialImport")
    await updateConfig({ materialImportLlm: { ...current, ...patch } })
  }

  const mergedModelOptions = useMemo(() => Array.from(new Set([
    llmConfig.model,
    novelConfig.materialImportModel,
    novelConfig.materialImportLlm.model,
    ...modelOptions,
  ].map((m) => m.trim()).filter(Boolean))), [
    llmConfig.model, novelConfig.materialImportModel, novelConfig.materialImportLlm.model, modelOptions,
  ])

  const mainLlmSummary = useMemo(() => {
    const providerLabel = PROVIDER_LABEL_MAP[llmConfig.provider] || llmConfig.provider
    const endpoint = llmConfig.provider === "ollama" ? llmConfig.ollamaUrl : llmConfig.customEndpoint
    const endpointLabel = endpoint?.trim() || "默认接口"
    return `${providerLabel} / ${llmConfig.model || "未设置"} / ${endpointLabel}`
  }, [llmConfig])

  const buildTaskRuntimeConfig = (): LlmConfig => {
    const c = getNovelTaskLlmConfig(novelConfig, "materialImport")
    return {
      provider: c.provider,
      apiKey: c.apiKey,
      model: c.model,
      ollamaUrl: c.ollamaUrl,
      customEndpoint: c.customEndpoint,
      azureApiVersion: c.provider === "azure" ? c.azureApiVersion : undefined,
      azureModelFamily: c.provider === "azure" ? c.azureModelFamily : undefined,
      apiMode: c.provider === "custom" ? c.apiMode : undefined,
      maxContextSize: llmConfig.maxContextSize,
      reasoning: llmConfig.reasoning,
      localCliIsolation: llmConfig.localCliIsolation,
      codexCliTimeoutMinutes: llmConfig.codexCliTimeoutMinutes,
    }
  }

  const handleFetchModels = async () => {
    setModelListState({ loading: true, message: "正在拉取模型列表...", success: false })
    try {
      const res = await fetchLlmModelList(buildTaskRuntimeConfig())
      setModelOptions(res.models)
      setModelListState({ loading: false, message: `已拉取 ${res.models.length} 个模型`, success: true })
    } catch (error) {
      setModelListState({
        loading: false,
        message: error instanceof Error ? error.message : String(error),
        success: false,
      })
    }
  }

  const handleTestModel = async () => {
    setTestState({ loading: true, message: "正在测试模型连通性...", success: false })
    try {
      const testResult = await testNovelModel(llmConfig, novelConfig, "materialImport")
      setTestState({
        loading: false,
        message: `测试成功！模型：${testResult.model}，回复：${testResult.content.slice(0, 80)}${testResult.usedDedicatedLlm ? "（独立配置）" : "（复用主配置）"}`,
        success: true,
      })
    } catch (error) {
      setTestState({
        loading: false,
        message: error instanceof Error ? error.message : String(error),
        success: false,
      })
    }
  }

  const statusLines = useMemo(() => status.split("\n").filter(Boolean), [status])

  const analyzedSourcePathSet = useMemo(() => new Set(
    (analysisResult?.items ?? []).map((item) => item.sourcePath),
  ), [analysisResult])

  const pendingSourcePaths = useMemo(
    () => sourcePaths.filter((path) => !analyzedSourcePathSet.has(path)),
    [sourcePaths, analyzedSourcePathSet],
  )

  const failedSourcePaths = useMemo(
    () => (analysisResult?.errors ?? []).map((error) => error.sourcePath),
    [analysisResult],
  )

  const failedSourcePathSet = useMemo(() => new Set(failedSourcePaths), [failedSourcePaths])

  const pendingWithoutFailedSourcePaths = useMemo(
    () => pendingSourcePaths.filter((path) => !failedSourcePathSet.has(path)),
    [pendingSourcePaths, failedSourcePathSet],
  )

  const buildFilteredAnalysisResult = useCallback((nextSourcePaths: string[]) => {
    if (!materialImportState.analysisResult) return null
    const allowed = new Set(nextSourcePaths)
    return {
      items: materialImportState.analysisResult.items.filter((item) => allowed.has(item.sourcePath)),
      errors: materialImportState.analysisResult.errors.filter((error) => allowed.has(error.sourcePath)),
    }
  }, [materialImportState.analysisResult])

  const mergeAnalysisErrors = useCallback((base: MaterialAnalysisError[], incoming: MaterialAnalysisError[]) => {
    const merged = new Map<string, MaterialAnalysisError>()
    for (const error of base) merged.set(normalizePath(error.sourcePath), error)
    for (const error of incoming) merged.set(normalizePath(error.sourcePath), error)
    return Array.from(merged.values())
  }, [])

  const addSourcePaths = useCallback((paths: string[]) => {
    const existing = new Set(materialImportState.sourcePaths)
    const newPaths = paths.filter((p) => !existing.has(p))
    if (newPaths.length === 0) return
    const nextSourcePaths = [...materialImportState.sourcePaths, ...newPaths]
    setMaterialImportState({
      ...materialImportState,
      sourcePaths: nextSourcePaths,
      analysisResult: buildFilteredAnalysisResult(nextSourcePaths),
    })
  }, [buildFilteredAnalysisResult, materialImportState, setMaterialImportState])

  const removeSourcePath = useCallback((path: string) => {
    const nextSourcePaths = materialImportState.sourcePaths.filter((p) => p !== path)
    setMaterialImportState({
      ...materialImportState,
      sourcePaths: nextSourcePaths,
      analysisResult: buildFilteredAnalysisResult(nextSourcePaths),
    })
  }, [buildFilteredAnalysisResult, materialImportState, setMaterialImportState])

  const clearSourcePaths = useCallback(() => {
    setMaterialImportState({
      sourcePaths: [],
      analysisResult: null,
    })
  }, [setMaterialImportState])

  const handlePickFiles = async () => {
    if (!project?.path || importing || analyzing) return
    if (!isTauri()) {
      window.alert("文件导入功能仅在桌面端可用。")
      return
    }

    const { open } = await import("@tauri-apps/plugin-dialog")
    const selected = await open({
      multiple: true,
      title: "选择原始材料文件",
      filters: [{ name: "文档", extensions: ["md", "mdx", "txt", "pdf", "docx", "json", "html", "csv", "xlsx"] }],
    })
    const paths = Array.isArray(selected) ? selected : selected ? [selected] : []
    if (paths.length === 0) return
    addSourcePaths(paths)
  }

  const handlePickFolder = async () => {
    if (!project?.path || importing || analyzing) return
    if (!isTauri()) {
      window.alert("文件夹导入功能仅在桌面端可用。")
      return
    }

    const { open } = await import("@tauri-apps/plugin-dialog")
    const selected = await open({
      directory: true,
      title: "选择包含原始材料的文件夹",
    })
    if (!selected || typeof selected !== "string") return

    const files = await collectRawMaterialFiles(selected)
    if (files.length === 0) {
      window.alert("所选文件夹中没有找到可导入的文档文件。")
      return
    }
    addSourcePaths(files)
  }

  const handleAnalyze = async (mode: "all" | "pending" | "failed" = "all") => {
    const targetPaths = mode === "failed"
      ? failedSourcePaths
      : mode === "pending"
        ? pendingWithoutFailedSourcePaths
        : sourcePaths
    if (!project?.path || targetPaths.length === 0 || analyzing) return
    setAnalyzing(true)
    setAnalyzingProgress("")

    try {
      const ar = await analyzeMaterials(
        llmConfig,
        novelConfig,
        targetPaths,
        tauriReadFile,
        (current, total, analyzedItems, _accumulatedTotal, statusText) => {
          const base = `正在分析 ${current}/${total}... 本文件提炼出 ${analyzedItems.length} 个条目`
          setAnalyzingProgress(statusText ? `${base} ${statusText}` : base)
        },
        importMode,
      )
      const targetPathSet = new Set(targetPaths.map((path) => normalizePath(path)))
      const mergedRaw = mode !== "all" && materialImportState.analysisResult
        ? {
          items: [
            ...materialImportState.analysisResult.items.filter(
              (item) => !targetPathSet.has(normalizePath(item.sourcePath)),
            ),
            ...ar.items,
          ],
          errors: mergeAnalysisErrors(
            materialImportState.analysisResult.errors.filter((error) => !targetPathSet.has(normalizePath(error.sourcePath))),
            ar.errors,
          ),
        }
        : ar
      const merged = (mergedRaw.items.length > 1)
        ? { ...mergedRaw, items: consolidateAnalyzedItems(mergedRaw.items) }
        : mergedRaw
      setMaterialImportState({
        ...materialImportState,
        analysisResult: merged,
      })
      const mergedItemPathSet = new Set(merged.items.map((item) => normalizePath(item.sourcePath)))
      const mergedErrorPathSet = new Set(merged.errors.map((error) => normalizePath(error.sourcePath)))
      const remainingCount = sourcePaths.filter((path) => !mergedItemPathSet.has(normalizePath(path)) && !mergedErrorPathSet.has(normalizePath(path))).length
      const heuristicCount = merged.items.filter((item) => item.classify_source === "heuristic").length
      // 兜底率显性化：≥30% 提醒用户模型分类大量缺失（可能因计划缺漏走了词表兜底），建议重新导入
      const heuristicRatio = merged.items.length > 0 ? heuristicCount / merged.items.length : 0
      const heuristicHint = heuristicRatio >= 0.3 ? `；⚠ ${Math.round(heuristicRatio * 100)}% 条目未走模型分类，建议重新导入` : ""
      setAnalyzingProgress(`分析完成：成功 ${merged.items.length} 项（模型分类 ${merged.items.length - heuristicCount} · 关键词兜底 ${heuristicCount}），失败 ${merged.errors.length} 项，未完成 ${remainingCount} 个文件${heuristicHint}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setAnalyzingProgress(`分析过程出错：${message}`)
    } finally {
      setAnalyzing(false)
    }
  }

  const handleSave = async () => {
    if (!project?.path || !analysisResult || importing) return
    setImporting(true)
    setStatus("")

    try {
      const importResult = analysisResult
        ? await importAnalyzedMaterials(project.path, analysisResult.items)
        : await importRawMaterials(
          project.path,
          llmConfig,
          novelConfig,
          sourcePaths,
          useLlmClassification,
          importMode,
        )

      setResult(importResult)

      // 自动刷新文件树以使大纲/设定等落盘资料立即呈现在侧边栏
      try {
        const tree = await listDirectory(project.path)
        useWikiStore.getState().setFileTree(tree)
      } catch (err) {
        console.error("[MaterialImport] Failed to refresh fileTree:", err)
      }
      bumpDataVersion()

      const successCount = importResult.items.length
      const errorCount = importResult.errors.length
      const totalCount = sourcePaths.length
      const verifiedCount = importResult.items.filter((item) => item.verified).length
      const soulSaved = importResult.items.some(
        (item) => item.targetType === "project_soul" || item.targetType === "character_soul",
      )
      const uniqueOutputDirs = Array.from(new Set(
        importResult.items.map((item) => normalizePath(item.outputPath).split("/").slice(0, -1).join("/")),
      )).filter(Boolean)
      setStatus(
        `保存完成：成功 ${successCount}，失败 ${errorCount}，总计 ${totalCount} 项${
          soulSaved ? "（项目灵魂 / 角色灵魂已写入对应文件）" : ""
        }\n落盘校验：已确认 ${verifiedCount}/${successCount} 项写入成功。${verifiedCount < successCount ? " 其余条目请查看下方校验失败列表。" : ""}\n写入目录：${uniqueOutputDirs.join("；") || "（无普通大纲目录，可能仅写入 soul.md / 角色灵魂）"}\n💡 提示：您可以在左侧栏切换到「大纲」标签页，展开对应文件夹查看所有已落盘的设定文件。`,
      )

      setMaterialImportState({
        sourcePaths,
        analysisResult,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setStatus(`保存过程出错：${message}`)
    } finally {
      setImporting(false)
    }
  }

  const typeSummary = useMemo(() => {
    if (!result) return null
    const priority = [
      "project_soul",
      "character_soul",
      "story_outline",
      "volume_outline",
      "act_outline",
      "chapter_outline",
      "character_profile",
      "organization",
      "power_system",
      "location",
      "foreshadowing",
      "writing_method",
      "custom",
      "unknown",
    ]
    const groups: Partial<Record<MaterialTargetType, MaterialImportResult["items"]>> = {}
    for (const item of result.items) {
      if (!groups[item.targetType]) groups[item.targetType] = []
      groups[item.targetType]!.push(item)
    }
    const ordered = Object.entries(groups).sort(([a], [b]) => {
      const ai = priority.indexOf(a as MaterialTargetType)
      const bi = priority.indexOf(b as MaterialTargetType)
      if (ai === -1 && bi === -1) return 0
      if (ai === -1) return 1
      if (bi === -1) return -1
      return ai - bi
    })
    return Object.fromEntries(ordered) as Partial<Record<MaterialTargetType, MaterialImportResult["items"]>>
  }, [result])

  const savedFolderSummary = useMemo(() => {
    if (!result) return null
    const groups = new Map<string, MaterialImportResult["items"]>()
    for (const item of result.items) {
      const normalizedOutput = normalizePath(item.outputPath)
      const folder = item.targetType === "project_soul"
        ? "项目灵魂（soul.md）"
        : item.targetType === "character_soul"
          ? "角色灵魂"
          : normalizedOutput.split("/").slice(0, -1).join("/")
      const existing = groups.get(folder) ?? []
      existing.push(item)
      groups.set(folder, existing)
    }
    return Array.from(groups.entries())
  }, [result])

  const verificationFailures = useMemo(() => {
    if (!result) return []
    return result.items.filter((item) => !item.verified)
  }, [result])

  const analysisFolderSummary = useMemo(() => {
    if (!analysisResult) return null
    const dedupMap = new Map<string, MaterialAnalysisItem>()
    const projectSoulItems: MaterialAnalysisItem[] = []
    for (const item of analysisResult.items) {
      if (item.targetType === "project_soul") {
        projectSoulItems.push(item)
      } else {
        const folder = item.outline_folder || "未分类导入"
        const key = `${folder}::${item.title.trim().toLowerCase()}`
        dedupMap.set(key, item)
      }
    }
    const displaySoulItems = projectSoulItems.length <= 1
      ? projectSoulItems
      : [projectSoulItems[0]]
    const dedupedItems = [...displaySoulItems, ...Array.from(dedupMap.values())]
    const groups: Partial<Record<string, MaterialAnalysisItem[]>> = {}
    for (const item of dedupedItems) {
      const folder = item.outline_folder || "未分类导入"
      if (!groups[folder]) groups[folder] = []
      groups[folder]!.push(item)
    }
    return groups
  }, [analysisResult])

  const needsApiKey = dedicatedConfig.provider !== "ollama" && dedicatedConfig.provider !== "claude-code" && dedicatedConfig.provider !== "codex-cli"

  return (
    <div className="flex h-full overflow-y-auto p-6">
      <div className="mx-auto w-full max-w-3xl space-y-6">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-semibold">
            <Inbox className="h-5 w-5 text-sky-500" />
            {t("nav.materialImport", { defaultValue: "原始材料导入" })}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("novel.materialImport.description", {
              defaultValue: "批量导入原始创作材料，自动识别类型并分发到对应位置。流程：上传文件 → AI 分析分类 → 确认结果 → 保存落盘。",
            })}
          </p>
        </div>

        <div className="rounded-lg border p-4 space-y-3">
          <h3 className="text-sm font-semibold">第一步：上传文件</h3>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handlePickFiles()}
              disabled={importing || analyzing || !project}
            >
              <FileUp className="mr-2 h-4 w-4" />
              选择文件
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => void handlePickFolder()}
              disabled={importing || analyzing || !project}
            >
              <FolderUp className="mr-2 h-4 w-4" />
              选择文件夹
            </Button>
            {sourcePaths.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={clearSourcePaths}
                disabled={importing || analyzing}
                className="text-muted-foreground"
              >
                <Trash2 className="mr-1 h-3.5 w-3.5" />
                清空
              </Button>
            )}
          </div>

          {sourcePaths.length > 0 && (
            <div className="rounded-md border bg-muted/30 p-3 space-y-1 max-h-48 overflow-y-auto">
              <p className="text-xs text-muted-foreground mb-2">已选择 {sourcePaths.length} 个文件：</p>
              {sourcePaths.map((path) => (
                <div key={path} className="flex items-center gap-2 text-xs group">
                  <span className="min-w-0 flex-1 truncate text-foreground/80">{normalizePath(path)}</span>
                  <button
                    type="button"
                    onClick={() => removeSourcePath(path)}
                    disabled={importing || analyzing}
                    className="shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground hover:text-destructive"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">
              {t("novel.materialImport.useLlm", { defaultValue: "使用 AI 自动分类" })}
            </span>
            <button
              type="button"
              onClick={() => setUseLlmClassification((prev) => !prev)}
              disabled={importing || analyzing}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                useLlmClassification ? "bg-primary" : "bg-input"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                  useLlmClassification ? "translate-x-5" : "translate-x-0"
                }`}
              />
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            {useLlmClassification
              ? t("novel.materialImport.useLlmHint", {
                defaultValue: "启用后将调用原始材料导入模型进行智能分类和结构化录入。",
              })
              : t("novel.materialImport.noLlmHint", {
              defaultValue: "关闭后将使用关键词规则快速分拣，速度更快但准确度较低。",
            })}
          </p>

          {useLlmClassification && sourcePaths.length > 0 && (
            <div className="space-y-2 pt-2">
              <div className="flex items-center gap-3">
                <Label htmlFor="material-import-mode" className="shrink-0 text-sm">文件处理方式</Label>
                <select
                  id="material-import-mode"
                  value={importMode}
                  onChange={(event) => setImportMode(event.target.value as MaterialImportMode)}
                  disabled={analyzing || importing}
                  className="h-9 rounded-md border border-input bg-background px-3 py-1 text-sm shadow-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <option value="auto">自动判定（默认）</option>
                  <option value="force-chapters">章节正文（按第N章拆分提章纲）</option>
                  <option value="force-settings">设定资料（AI 分类入库，不拆章）</option>
                </select>
              </div>
              <p className="text-xs text-muted-foreground">
                {importMode === "force-chapters"
                  ? "已手动指定：所有文件按小说章节正文处理，逐章提取章纲。仅适用于真正的章节文件。"
                  : importMode === "force-settings"
                    ? "已手动指定：所有文件按设定资料处理，由 AI 分类入库，即使文中出现大量「第N章」「第X幕」字样也不会被拆章。"
                    : "由应用自动判断每个文件是章节正文还是设定资料；若判定有误（如设定总纲被误拆成章纲），可在此手动指定。"}
              </p>
              <Button
                type="button"
                onClick={() => void handleAnalyze("all")}
                disabled={analyzing || importing || !project}
              >
                <Sparkles className="mr-2 h-4 w-4" />
                {analyzing ? "分析中..." : "分析资料"}
              </Button>
              {pendingWithoutFailedSourcePaths.length > 0 && analysisResult && (
                <Button
                  type="button"
                  variant="outline"
                  className="ml-2"
                  onClick={() => void handleAnalyze("pending")}
                  disabled={analyzing || importing || !project}
                >
                  继续分析未完成文件（{pendingWithoutFailedSourcePaths.length}）
                </Button>
              )}
              {failedSourcePaths.length > 0 && analysisResult && (
                <Button
                  type="button"
                  variant="outline"
                  className="ml-2"
                  onClick={() => void handleAnalyze("failed")}
                  disabled={analyzing || importing || !project}
                >
                  重试失败文件（{failedSourcePaths.length}）
                </Button>
              )}
              {analyzing && (
                <span className="ml-3 text-xs text-muted-foreground flex items-center gap-1">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {analyzingProgress}
                </span>
              )}
            </div>
          )}
        </div>

        {useLlmClassification && (
          <div className="rounded-lg border border-sky-500/30 bg-sky-500/5 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Settings2 className="h-4 w-4 text-sky-500" />
                <span className="text-sm font-medium">
                  {t("novel.materialImport.llmConfigTitle", { defaultValue: "分类模型配置" })}
                </span>
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                          aria-label="帮助"
                        />
                      }
                    >
                      <Info className="h-3.5 w-3.5" />
                    </TooltipTrigger>
                    <TooltipContent side="right" align="start" className="max-w-sm leading-5">
                      {t("novel.materialImport.llmConfigHint", {
                        defaultValue: "此模型用于批量导入时的智能分类和结构化录入。可在设置 → 小说模式中做同样配置。",
                      })}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
              <button
                type="button"
                onClick={() => setLlmExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-accent"
              >
                {llmExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {llmExpanded ? "收起" : "展开"}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs text-muted-foreground">
                  {dedicatedConfig.useDedicatedLlm
                    ? t("novel.materialImport.dedicatedHint", {
                      defaultValue: "当前已启用独立配置，使用自定义提供商 / endpoint / API key / 模型。",
                    })
                    : t("novel.materialImport.reuseHint", {
                    defaultValue: "当前复用主 LLM，只单独覆盖模型名。",
                  })}
                </p>
                {!dedicatedConfig.useDedicatedLlm && (
                  <p className="mt-1 text-xs text-muted-foreground opacity-70">
                    主 LLM：{mainLlmSummary}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => void updateDedicated({ useDedicatedLlm: !dedicatedConfig.useDedicatedLlm })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  dedicatedConfig.useDedicatedLlm ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    dedicatedConfig.useDedicatedLlm ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {!dedicatedConfig.useDedicatedLlm ? (
              <div className="space-y-2">
                <Label className="text-xs">
                  {t("novel.materialImport.modelName", { defaultValue: "覆盖模型名" })}
                </Label>
                <ModelSelectInput
                  value={novelConfig.materialImportModel}
                  options={mergedModelOptions}
                  onChange={(value) => void updateConfig({ materialImportModel: value })}
                  selectPlaceholder={t("novel.materialImport.useMainModel", {
                    model: llmConfig.model || "未设置",
                    defaultValue: `使用主模型（${llmConfig.model || "未设置"}）`,
                  })}
                  inputPlaceholder="输入模型名，如 deepseek-chat"
                />
              </div>
            ) : null}

            {dedicatedConfig.useDedicatedLlm && llmExpanded ? (
              <div className="space-y-3 rounded-md border border-dashed p-3">
                <div className="space-y-2">
                  <Label className="text-xs">{t("settings.sections.rerank.provider")}</Label>
                  <select
                    value={dedicatedConfig.provider}
                    onChange={(e) => void updateDedicated({ provider: e.target.value as LlmConfig["provider"] })}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  >
                    {PROVIDER_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>

                {dedicatedConfig.provider === "custom" ? (
                  <div className="space-y-2">
                    <Label className="text-xs">{t("settings.sections.rerank.apiMode")}</Label>
                    <div className="flex flex-wrap gap-2">
                      {([
                        { value: "chat_completions", labelKey: "settings.sections.rerank.wireOpenAi" },
                        { value: "responses", labelKey: "settings.sections.llm.wireResponses" },
                        { value: "anthropic_messages", labelKey: "settings.sections.rerank.wireAnthropic" },
                      ] as const).map((mode) => {
                        const active = (dedicatedConfig.apiMode ?? "chat_completions") === mode.value
                        return (
                          <button
                            key={mode.value}
                            type="button"
                            onClick={() => void updateDedicated({ apiMode: mode.value as CustomApiMode })}
                            className={`rounded-md border px-3 py-1.5 text-sm transition-colors ${
                              active ? "border-primary bg-primary text-primary-foreground" : "border-border hover:bg-accent"
                            }`}
                          >
                            {t(mode.labelKey)}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ) : null}

                {dedicatedConfig.provider === "custom" ? (
                  <div className="space-y-2">
                    <Label className="text-xs">{t("settings.sections.rerank.endpoint")}</Label>
                    <Input
                      value={dedicatedConfig.customEndpoint}
                      onChange={(e) => void updateDedicated({ customEndpoint: e.target.value })}
                      placeholder="https://your-api.example.com/v1"
                      className="text-sm"
                    />
                  </div>
                ) : null}

                {dedicatedConfig.provider === "azure" ? (
                  <div className="space-y-2">
                    <Label className="text-xs">{t("settings.sections.rerank.endpoint")}</Label>
                    <Input
                      value={dedicatedConfig.customEndpoint}
                      onChange={(e) => void updateDedicated({ customEndpoint: e.target.value })}
                      placeholder="https://your-resource.openai.azure.com"
                      className="text-sm"
                    />
                  </div>
                ) : null}

                {dedicatedConfig.provider === "ollama" ? (
                  <div className="space-y-2">
                    <Label className="text-xs">{t("settings.sections.rerank.endpoint")}</Label>
                    <Input
                      value={dedicatedConfig.ollamaUrl}
                      onChange={(e) => void updateDedicated({ ollamaUrl: e.target.value })}
                      placeholder="http://127.0.0.1:11434"
                      className="text-sm"
                    />
                  </div>
                ) : null}

                {dedicatedConfig.provider === "azure" ? (
                  <div className="space-y-2">
                    <Label className="text-xs">Azure API Version</Label>
                    <Input
                      value={dedicatedConfig.azureApiVersion ?? "2024-10-21"}
                      onChange={(e) => void updateDedicated({ azureApiVersion: e.target.value })}
                      placeholder="2024-10-21"
                      className="text-sm"
                    />
                  </div>
                ) : null}

                {needsApiKey ? (
                  <div className="space-y-2">
                    <Label className="text-xs">{t("settings.sections.rerank.apiKey")}</Label>
                    <SecretInput
                      value={dedicatedConfig.apiKey}
                      onChange={(e) => void updateDedicated({ apiKey: e.target.value })}
                      placeholder={t("settings.sections.rerank.apiKeyPlaceholder")}
                    />
                  </div>
                ) : null}

                <div className="space-y-2">
                  <Label className="text-xs">{t("settings.sections.rerank.model")}</Label>
                  <ModelSelectInput
                    value={dedicatedConfig.model}
                    options={mergedModelOptions}
                    onChange={(value) => void updateDedicated({ model: value })}
                    selectPlaceholder={t("settings.sections.shared.modelSelectPlaceholder")}
                    inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={modelListState?.loading}
                    onClick={() => void handleFetchModels()}
                  >
                    {modelListState?.loading ? t("novel.settings.loadingModels") : t("novel.settings.fetchModels")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={testState?.loading}
                    onClick={() => void handleTestModel()}
                  >
                    {testState?.loading ? (
                      <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <FlaskConical className="mr-1 h-3.5 w-3.5" />
                    )}
                    测试模型
                  </Button>
                </div>

                {modelListState?.message ? (
                  <p className={`text-xs ${modelListState.success ? "text-emerald-600" : "text-destructive"}`}>
                    {modelListState.message}
                  </p>
                ) : null}

                {testState?.message ? (
                  <p className={`text-xs ${testState.success ? "text-emerald-600" : "text-destructive"}`}>
                    {testState.message}
                  </p>
                ) : null}
              </div>
            ) : null}

            {dedicatedConfig.useDedicatedLlm && !llmExpanded ? (
              <p className="text-xs text-muted-foreground opacity-70">
                {t("novel.materialImport.dedicatedSummary", {
                  defaultValue: "独立提供商：{{provider}} / 模型：{{model}}",
                  provider: PROVIDER_LABEL_MAP[dedicatedConfig.provider] || dedicatedConfig.provider,
                  model: dedicatedConfig.model || "未设置",
                })}
              </p>
            ) : null}
          </div>
        )}

        {analysisResult && analysisFolderSummary && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
                分析结果（{analysisResult.items.length} 项）
              </h3>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleSave()}
                disabled={importing || !project}
              >
                {importing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                {importing ? "保存中..." : "保存落盘"}
              </Button>
            </div>

            <p className="text-xs text-muted-foreground">
              AI 已完成分类，请确认以下分类结果。点击「保存落盘」将材料写入项目目录。
            </p>

            {Object.entries(analysisFolderSummary).sort(([a], [b]) => {
              const ai = FOLDER_PRIORITY.indexOf(a)
              const bi = FOLDER_PRIORITY.indexOf(b)
              const pA = ai !== -1 ? ai : 999
              const pB = bi !== -1 ? bi : 999
              return pA - pB
            }).map(([folder, items]) => (
              <div key={folder} className="rounded-md border p-3 space-y-2">
                <h4 className="text-sm font-medium">
                  {OUTLINE_FOLDER_LABELS[folder] || folder}
                  <span className="ml-2 text-xs text-muted-foreground">（{items!.length} 项）</span>
                </h4>
                <div className="space-y-1">
                  {items!.map((item, index) => (
                    <div key={`${item.sourcePath}-${index}`} className="flex items-start gap-2 text-xs text-muted-foreground group">
                      <span className="mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                      <span className="min-w-0 flex-1 break-all">
                        <span className="text-foreground/90">{item.title}</span>
                        <span className="ml-2 opacity-60">
                          [{item.outline_type || "未定"} · {item.outline_category || "未定"}]
                          {item.chapter_number != null ? ` · 第${item.chapter_number}章` : ""}
                          {item.targetType === "character_soul" && item.character_name ? ` · 灵魂角色：${item.character_name}` : ""}
                          {item.targetType === "project_soul" ? " · 项目灵魂" : ""}
                          {item.classify_source === "heuristic" ? " · 关键词兜底" : ""}
                        </span>
                        <span className="ml-2 opacity-50 break-all">来源：{normalizePath(item.sourcePath)}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => openPreview(item)}
                        className="shrink-0 inline-flex items-center gap-1 rounded-md border border-border/60 px-2 py-0.5 text-[11px] text-foreground/80 opacity-70 hover:opacity-100 hover:bg-accent"
                        title="预览 AI 提炼结果"
                      >
                        <Eye className="h-3 w-3" />
                        预览
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            {analysisResult.errors.length > 0 && (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3">
                <h4 className="text-sm font-medium text-destructive">
                  分析错误 ({analysisResult.errors.length})
                </h4>
                <div className="mt-2 space-y-1">
                  {analysisResult.errors.map((error, index) => (
                    <div key={`${error.sourcePath}-${index}`} className="text-xs text-destructive/80">
                      <p className="font-medium text-destructive/90">{error.sourceName}</p>
                      <p className="break-all">{normalizePath(error.sourcePath)}</p>
                      <p>{error.message}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {pendingWithoutFailedSourcePaths.length > 0 && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-3">
                <h4 className="text-sm font-medium text-amber-700 dark:text-amber-400">
                  未完成文件 ({pendingWithoutFailedSourcePaths.length})
                </h4>
                <div className="mt-2 space-y-1">
                  {pendingWithoutFailedSourcePaths.map((path) => (
                    <p key={path} className="text-xs text-amber-700/80 dark:text-amber-300/80 break-all">
                      {normalizePath(path)}
                    </p>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {(importing || analyzing) && !analysisResult && (
          <div className="flex items-center gap-2 rounded-lg border p-4 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {importing ? t("novel.import.importing") : analyzingProgress}
          </div>
        )}

        {statusLines.length > 0 && (
          <div className="rounded-lg border p-4 space-y-2">
            <h3 className="text-sm font-semibold">
              {t("novel.import.status")}
            </h3>
            {statusLines.map((line, index) => (
              <p key={index} className="text-xs text-muted-foreground">{line}</p>
            ))}
          </div>
        )}

        {result && typeSummary ? (
          <div className="space-y-4">
            <h3 className="text-sm font-semibold">
              {t("novel.import.result", { defaultValue: "导入结果" })}
            </h3>
            <p className="text-xs text-muted-foreground rounded-md border border-sky-500/20 bg-sky-500/5 px-3 py-2">
              💡 以上文件已保存到项目的 <code className="font-mono bg-muted px-1 rounded">wiki/outlines/</code> 各子目录中。请在左侧栏切换到「大纲」标签页，展开对应文件夹（如 人物小传、组织势力设定 等）即可浏览和编辑。
            </p>

            {savedFolderSummary && savedFolderSummary.length > 0 && (
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
                <h4 className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
                  落盘校验摘要
                </h4>
                <div className="space-y-2 text-xs text-muted-foreground">
                  {savedFolderSummary.map(([folder, items]) => (
                    <div key={folder} className="rounded-md border border-emerald-500/20 bg-background/60 p-2">
                      <p className="font-medium text-foreground/90 break-all">{folder}</p>
                      <p className="mt-1">
                        已写入 {items.length} 项，校验通过 {items.filter((item) => item.verified).length} 项
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {Object.entries(typeSummary).map(([typeKey, items]) => (
              <div key={typeKey} className="rounded-lg border p-4">
                <h4 className="text-sm font-medium">
                  {TARGET_TYPE_LABELS[typeKey as MaterialTargetType] || typeKey}
                  <span className="ml-2 text-xs text-muted-foreground">（{items!.length} 项）</span>
                </h4>
                <div className="mt-2 space-y-1">
                  {items!.map((item, index) => {
                    const isSoulItem = item.targetType === "project_soul" || item.targetType === "character_soul"
                    return (
                      <div key={`${item.targetType}-${index}`} className="flex items-start gap-2 text-xs text-muted-foreground">
                        <span className="mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                        <span className="min-w-0 break-all">
                          <span className="text-foreground/90">{item.title}</span>
                          <span className="ml-2 opacity-60">
                            {isSoulItem ? "→" : "→"} {normalizePath(item.outputPath)}
                          </span>
                          <span className={`ml-2 ${item.verified ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}`}>
                            {item.verified ? "已校验" : `校验失败：${item.verificationMessage || "未知原因"}`}
                          </span>
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}

            {verificationFailures.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4">
                <h4 className="text-sm font-medium text-amber-700 dark:text-amber-400">
                  保存后校验失败 ({verificationFailures.length})
                </h4>
                <div className="mt-2 space-y-1">
                  {verificationFailures.map((item, index) => (
                    <p key={`${item.outputPath}-${index}`} className="text-xs text-amber-800 dark:text-amber-300 break-all">
                      {item.title} {'->'} {normalizePath(item.outputPath)}：{item.verificationMessage || "未知原因"}
                    </p>
                  ))}
                </div>
              </div>
            )}

            {result.errors.length > 0 && (
              <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4">
                <h4 className="text-sm font-medium text-destructive">
                  {t("novel.import.errors", { defaultValue: "导入错误" })} ({result.errors.length})
                </h4>
                <div className="mt-2 space-y-1">
                  {result.errors.map((error, index) => (
                    <p key={index} className="text-xs text-destructive/80">{error}</p>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>
      {previewItem ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6"
          role="dialog"
          aria-modal="true"
          onClick={closePreview}
        >
          <div
            className="flex h-full max-h-[80vh] w-full max-w-4xl flex-col rounded-lg border bg-background shadow-xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-4 py-3">
              <div className="min-w-0 flex-1">
                <h4 className="truncate text-sm font-semibold">{previewItem.title}</h4>
                <p className="truncate text-xs text-muted-foreground">
                  来源：{previewItem.sourceName} · 归类：{TARGET_TYPE_LABELS[previewItem.targetType] || previewItem.targetType} → {previewItem.outline_folder || "未分类导入"}
                  {previewItem.classify_source === "heuristic" ? " · 分类：关键词兜底" : ""}
                </p>
              </div>
              <div className="ml-3 flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => void switchPreviewMode("extracted")}
                  className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                    previewMode === "extracted"
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 font-medium"
                      : "text-muted-foreground hover:bg-accent"
                  }`}
                >
                  AI 提炼结果
                </button>
                <button
                  type="button"
                  onClick={() => void switchPreviewMode("original")}
                  className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                    previewMode === "original"
                      ? "bg-sky-500/15 text-sky-700 dark:text-sky-400 font-medium"
                      : "text-muted-foreground hover:bg-accent"
                  }`}
                >
                  原始文件
                </button>
              </div>
              <button
                type="button"
                onClick={closePreview}
                className="ml-2 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label="关闭预览"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto px-4 py-3">
              {previewLoading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在加载原文件...
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-all text-xs leading-6">
                  {previewMode === "extracted" ? (previewItem.content || "（无提炼内容）") : (previewOriginalContent ?? "")}
                </pre>
              )}
            </div>
            <div className="border-t px-4 py-2 text-xs text-muted-foreground">
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                {previewItem.targetType === "project_soul" ? "保存后将写入 soul.md" : null}
                {previewItem.targetType === "character_soul" ? `保存后将写入 角色灵魂: ${previewItem.character_name || previewItem.title}` : null}
                {previewItem.targetType !== "project_soul" && previewItem.targetType !== "character_soul"
                  ? `保存后将写入 wiki/outlines/${previewItem.outline_folder || "未分类导入"}/ 目录`
                  : null}
              </span>
              <span className="ml-2 opacity-60">
                保存后可在侧边栏「大纲」标签页查看已落盘文件
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
