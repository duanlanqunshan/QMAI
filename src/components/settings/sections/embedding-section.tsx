import { useCallback, useEffect, useState } from "react"
import { ChevronDown, ChevronRight, FolderOpen, Loader2 } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useWikiStore } from "@/stores/wiki-store"
import {
  dropLegacyVectorTable,
  embedAllPages,
  getEmbeddingCount,
  getLastEmbeddingError,
  legacyVectorRowCount,
} from "@/lib/embedding"
import { detectWebgpuAvailable, downloadMissingModelFiles, probeLocalModelDir, type LocalModelProbe } from "@/lib/embedding/local-onnx"
import { isTauri, pickDirectory } from "@/lib/platform"
import { fetchEmbeddingModelList } from "@/lib/settings-model-list"
import { testSettingsEmbeddingModel } from "@/lib/settings-model-test"
import { ModelSelectInput } from "../model-select-input"
import { ResourceLink } from "../resource-link"
import { SecretInput } from "../secret-input"
import type { SettingsDraft, DraftSetter } from "../settings-types"

const SILICONFLOW_RESOURCE_URL = "https://cloud.siliconflow.cn/i/1lKTd7hi"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

type ReindexState =
  | { kind: "idle" }
  | { kind: "running"; done: number; total: number }
  | { kind: "done"; count: number }

function parsePositiveInteger(value: string): number | undefined {
  const trimmed = value.trim()
  if (trimmed === "") return undefined
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.floor(n)
}

export function EmbeddingSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const embeddingConfig = useWikiStore((s) => s.embeddingConfig)

  const [expanded, setExpanded] = useState(false)
  const [chunkCount, setChunkCount] = useState<number | null>(null)
  const [legacyCount, setLegacyCount] = useState<number>(0)
  const [lastError, setLastError] = useState<string | null>(null)
  const [reindex, setReindex] = useState<ReindexState>({ kind: "idle" })
  const [legacyDropped, setLegacyDropped] = useState(false)
  const [testState, setTestState] = useState<{
    loading: boolean
    success: boolean
    message: string
  } | null>(null)
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [modelListState, setModelListState] = useState<{
    loading: boolean
    success: boolean
    message: string
  } | null>(null)
  const [localProbe, setLocalProbe] = useState<LocalModelProbe | null>(null)
  const [probeLoading, setProbeLoading] = useState(false)
  const [localProbeError, setLocalProbeError] = useState<string | null>(null)
  const [fixState, setFixState] = useState<{ running: boolean; message: string | null; success: boolean }>({
    running: false,
    message: null,
    success: false,
  })

  // 探测本地模型目录（仅桌面端；目录变化时重新探测）
  useEffect(() => {
    if (!isTauri()) {
      setLocalProbe(null)
      setLocalProbeError(null)
      return
    }
    const dir = draft.embeddingLocalModelDir.trim()
    if (!dir) {
      setLocalProbe(null)
      setLocalProbeError(null)
      return
    }
    let cancelled = false
    setProbeLoading(true)
    setLocalProbeError(null)
    probeLocalModelDir(dir)
      .then((probe) => {
        if (!cancelled) setLocalProbe(probe)
      })
      .catch((err) => {
        // 探测失败必须可见（目录不可读/路径无效等），静默吞错会让"测试无反应"无从排查
        if (!cancelled) {
          setLocalProbe(null)
          setLocalProbeError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!cancelled) setProbeLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [draft.embeddingLocalModelDir])

  // 环境诊断（本地模式排查用）：桌面环境 + WebGPU 可用性；构建时间用于确认运行的版本
  const [diagnostics, setDiagnostics] = useState<{ desktop: boolean; webgpu: boolean | null } | null>(null)
  useEffect(() => {
    const desktop = isTauri()
    if (!desktop) {
      setDiagnostics({ desktop: false, webgpu: null })
      return
    }
    let cancelled = false
    void detectWebgpuAvailable()
      .then((webgpu) => {
        if (!cancelled) setDiagnostics({ desktop, webgpu })
      })
      .catch(() => {
        if (!cancelled) setDiagnostics({ desktop, webgpu: false })
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handlePickLocalModelDir = useCallback(async () => {
    const selected = await pickDirectory()
    if (selected) setDraft("embeddingLocalModelDir", selected)
  }, [setDraft])

  const handleFixMissingFiles = useCallback(async () => {
    if (!localProbe) return
    const files = [...localProbe.missing, ...localProbe.optionalMissing]
    if (files.length === 0) return
    setFixState({ running: true, message: null, success: false })
    try {
      const downloaded = await downloadMissingModelFiles(localProbe, files)
      const reprobe = await probeLocalModelDir(draft.embeddingLocalModelDir.trim())
      setLocalProbe(reprobe)
      setFixState({
        running: false,
        success: true,
        message: downloaded.length > 0
          ? `已补齐：${downloaded.join("、")}。${reprobe.status === "ready" ? "模型已可用。" : ""}`
          : "所有文件均已存在，无需补齐。",
      })
    } catch (error) {
      setFixState({
        running: false,
        success: false,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }, [localProbe, draft.embeddingLocalModelDir])

  const refreshStats = useCallback(async () => {
    if (!project) return
    try {
      const [chunks, legacy] = await Promise.all([
        getEmbeddingCount(project.path),
        legacyVectorRowCount(project.path),
      ])
      setChunkCount(chunks)
      setLegacyCount(legacy)
    } catch {
      setChunkCount(null)
    }
    setLastError(getLastEmbeddingError())
  }, [project])

  useEffect(() => {
    void refreshStats()
  }, [refreshStats])

  useEffect(() => {
    setModelOptions([])
    setModelListState(null)
  }, [draft.embeddingEndpoint, draft.embeddingApiKey])

  const handleReindex = useCallback(async () => {
    if (!project) return
    setReindex({ kind: "running", done: 0, total: 0 })
    const count = await embedAllPages(project.path, embeddingConfig, (done, total) => {
      setReindex({ kind: "running", done, total })
    })
    setReindex({ kind: "done", count })
    await refreshStats()
  }, [project, embeddingConfig, refreshStats])

  const handleDropLegacy = useCallback(async () => {
    if (!project) return
    await dropLegacyVectorTable(project.path)
    setLegacyCount(0)
    setLegacyDropped(true)
  }, [project])

  const showLegacyMigration =
    legacyCount > 0 && (chunkCount === null || chunkCount === 0)
  const hasConfig = Boolean(
    draft.embeddingEndpoint ||
    draft.embeddingModel ||
    (draft.embeddingProvider === "local-onnx" && draft.embeddingLocalModelDir.trim()),
  )

  const handleOpenPanel = useCallback(() => {
    setExpanded((prev) => !prev)
  }, [])

  const handleTestModel = useCallback(async () => {
    // 最外层兜底：任何未预期异常（含同步抛错）都必须给用户可见反馈，
    // 绝不允许"点了没反应"——那会让问题无从排查。
    try {
      const isLocalOnnx = draft.embeddingProvider === "local-onnx"
      const hasModel = isLocalOnnx
        ? draft.embeddingLocalModelDir.trim().length > 0
        : draft.embeddingModel.trim().length > 0

      if (hasModel) {
        setTestState({
          loading: true,
          success: false,
          message: isLocalOnnx
            ? "正在加载本地模型并测试（首次加载权重可能需要十几秒）…"
            : t("settings.sections.shared.testing"),
        })

        try {
          const result = await testSettingsEmbeddingModel({
            enabled: true,
            provider: draft.embeddingProvider,
            localModelDir: draft.embeddingLocalModelDir,
            endpoint: draft.embeddingEndpoint,
            apiKey: draft.embeddingApiKey,
            model: draft.embeddingModel,
            outputDimensionality: draft.embeddingOutputDimensionality,
            maxChunkChars: draft.embeddingMaxChunkChars,
            overlapChunkChars: draft.embeddingOverlapChunkChars,
          })
          setTestState({
            loading: false,
            success: true,
            message: t("settings.sections.embedding.testSuccessWithDimensions", {
              model: result.model,
              dimensions: result.dimensions,
            }) + (result.device
              ? `（${result.device === "webgpu"
                ? t("settings.sections.embedding.deviceWebgpu")
                : t("settings.sections.embedding.deviceWasm")}）`
              : ""),
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          setTestState({
            loading: false,
            success: false,
            message: t("settings.sections.shared.testFailed", {
              message,
            }),
          })
          return
        }
      } else {
        setTestState(null)
      }

    // 本地 ONNX 模式没有远端模型列表可拉，测试通过即完成
    if (draft.embeddingProvider === "local-onnx") return

    setModelListState({
      loading: true,
      success: false,
      message: t("settings.sections.shared.loadingModels"),
    })

    try {
      const modelList = await fetchEmbeddingModelList({
        enabled: true,
        endpoint: draft.embeddingEndpoint,
        apiKey: draft.embeddingApiKey,
        model: draft.embeddingModel,
        outputDimensionality: draft.embeddingOutputDimensionality,
        maxChunkChars: draft.embeddingMaxChunkChars,
        overlapChunkChars: draft.embeddingOverlapChunkChars,
      })
      setModelOptions(modelList.models)
      setModelListState({
        loading: false,
        success: true,
        message: t("settings.sections.shared.modelListSuccess", { count: modelList.models.length }),
      })
    } catch (error) {
      setModelListState({
        loading: false,
        success: false,
        message: t("settings.sections.shared.modelListFailed", {
          message: error instanceof Error ? error.message : String(error),
        }),
      })
    }
    } catch (outerError) {
      console.error("[EmbeddingSection] 测试流程异常:", outerError)
      setTestState({
        loading: false,
        success: false,
        message: `测试异常：${outerError instanceof Error ? outerError.message : String(outerError)}`,
      })
    }
  }, [
    draft.embeddingApiKey,
    draft.embeddingEndpoint,
    draft.embeddingLocalModelDir,
    draft.embeddingMaxChunkChars,
    draft.embeddingModel,
    draft.embeddingOutputDimensionality,
    draft.embeddingOverlapChunkChars,
    draft.embeddingProvider,
    t,
  ])

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold">{t("settings.sections.embedding.title")}</h2>
      </div>

      <div
        className={`rounded-lg border transition-colors ${
          draft.embeddingEnabled ? "border-primary/60 bg-primary/5" : "border-border"
        }`}
      >
        <div className="flex items-center gap-3 px-3 py-2.5">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent"
            title={expanded ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")}
          >
            {expanded ? (
              <ChevronDown className="h-4 w-4" />
            ) : (
              <ChevronRight className="h-4 w-4" />
            )}
          </button>

          <button
            type="button"
            onClick={handleOpenPanel}
            className="min-w-0 flex-1 text-left"
          >
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{t("settings.sections.embedding.enableLabel")}</span>
              {hasConfig && !draft.embeddingEnabled && (
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {t("settings.sections.llm.configuredBadge")}
                </span>
              )}
              {draft.embeddingEnabled && (
                <span className="shrink-0 rounded-full bg-primary/20 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  {t("settings.sections.llm.activeBadge")}
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {t("settings.sections.embedding.enableHint")}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setDraft("embeddingEnabled", !draft.embeddingEnabled)
              if (!draft.embeddingEnabled) setExpanded(true)
            }}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
              draft.embeddingEnabled
                ? "border-primary bg-primary"
                : "border-muted-foreground/30 bg-muted-foreground/20 hover:bg-muted-foreground/30"
            }`}
            title={draft.embeddingEnabled ? t("settings.sections.llm.toggleOff") : t("settings.sections.llm.toggleOn")}
            aria-label={draft.embeddingEnabled ? t("settings.sections.llm.deactivate") : t("settings.sections.llm.activate")}
          >
            <span
              className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm ring-1 ring-black/10 transition-transform ${
                draft.embeddingEnabled ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        {expanded && (
          <div className="space-y-4 border-t bg-background/50 px-4 py-3">
            <div className="space-y-2">
              <Label>{t("settings.sections.embedding.providerLabel")}</Label>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={draft.embeddingProvider !== "local-onnx" ? "default" : "outline"}
                  onClick={() => setDraft("embeddingProvider", "api")}
                >
                  {t("settings.sections.embedding.providerApi")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={draft.embeddingProvider === "local-onnx" ? "default" : "outline"}
                  onClick={() => setDraft("embeddingProvider", "local-onnx")}
                  disabled={!isTauri()}
                  title={!isTauri() ? t("settings.sections.embedding.localDesktopOnly") : undefined}
                >
                  {t("settings.sections.embedding.providerLocal")}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.embedding.providerHint")}
              </p>
            </div>

            {draft.embeddingProvider === "local-onnx" && (
              <div className="space-y-2">
                <Label>{t("settings.sections.embedding.localModelDir")}</Label>
                <div className="flex gap-2">
                  <Input
                    value={draft.embeddingLocalModelDir}
                    onChange={(e) => setDraft("embeddingLocalModelDir", e.target.value)}
                    placeholder="D:\mempalace\hub\models--onnx-community--embeddinggemma-300m-ONNX"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => void handlePickLocalModelDir()}
                  >
                    <FolderOpen className="mr-1 h-4 w-4" />
                    {t("settings.sections.embedding.browseDir")}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.localModelDirHint")}
                </p>

                {probeLoading && (
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {t("settings.sections.embedding.probing")}
                  </p>
                )}

                {!probeLoading && !localProbe && localProbeError && (
                  <div className="space-y-1 rounded-md border border-destructive/40 bg-destructive/5 p-2.5 text-xs">
                    <p className="font-medium text-destructive">探测模型目录失败</p>
                    <p className="text-muted-foreground">{localProbeError}</p>
                    <p className="text-[11px] text-muted-foreground">
                      请确认路径存在且可读，或用"浏览…"重新选择模型目录。
                    </p>
                  </div>
                )}

                {!probeLoading && localProbe && (
                  <div
                    className={`space-y-1.5 rounded-md border p-2.5 text-xs ${
                      localProbe.status === "ready"
                        ? "border-emerald-500/40 bg-emerald-500/5"
                        : localProbe.status === "missing_files"
                          ? "border-amber-500/40 bg-amber-500/5"
                          : "border-destructive/40 bg-destructive/5"
                    }`}
                  >
                    {localProbe.status === "ready" && (
                      <p className="text-emerald-700 dark:text-emerald-400">
                        {t("settings.sections.embedding.probeReady", {
                          file: localProbe.onnxFile ?? "",
                          dtype: localProbe.dtype ?? "",
                        })}
                      </p>
                    )}
                    {localProbe.status === "missing_files" && (
                      <>
                        <p className="font-medium text-amber-700 dark:text-amber-400">
                          {t("settings.sections.embedding.probeMissing")}
                        </p>
                        {localProbe.missing.length > 0 && (
                          <p className="text-muted-foreground">
                            {t("settings.sections.embedding.probeMissingRequired", {
                              files: localProbe.missing.join("、"),
                            })}
                          </p>
                        )}
                        {!localProbe.onnxFile && (
                          <p className="text-muted-foreground">
                            {t("settings.sections.embedding.probeNoWeights")}
                          </p>
                        )}
                        {localProbe.repoId && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={fixState.running}
                            onClick={() => void handleFixMissingFiles()}
                          >
                            {fixState.running
                              ? t("settings.sections.shared.testing")
                              : t("settings.sections.embedding.fixMissing")}
                          </Button>
                        )}
                      </>
                    )}
                    {localProbe.status === "invalid" && (
                      <p className="text-destructive">
                        {t("settings.sections.embedding.probeInvalid")}
                      </p>
                    )}
                    {fixState.message && (
                      <p className={fixState.success ? "text-emerald-600" : "text-destructive"}>
                        {fixState.message}
                      </p>
                    )}
                    <p className="break-all text-[11px] text-muted-foreground">
                      {t("settings.sections.embedding.probeRoot", { dir: localProbe.modelRoot ?? "" })}
                    </p>
                  </div>
                )}

                {diagnostics && (
                  <div className="space-y-0.5 rounded-md border border-dashed p-2 text-[11px] leading-relaxed text-muted-foreground">
                    <div className="font-medium">环境诊断（排查用）</div>
                    <div>
                      构建时间：
                      {typeof __BUILD_TIME__ === "string"
                        ? new Date(__BUILD_TIME__).toLocaleString("zh-CN", { hour12: false })
                        : "未知"}
                    </div>
                    <div>桌面环境：{diagnostics.desktop ? "✓ 是" : "✗ 否（Web 模式不支持本地模型）"}</div>
                    <div>
                      WebGPU：
                      {diagnostics.webgpu === null
                        ? "检测中…"
                        : diagnostics.webgpu
                          ? "✓ 可用（本地推理将使用 GPU 加速）"
                          : "✗ 不可用（本地推理将回退 CPU）"}
                    </div>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.localPerfHint")}
                </p>
              </div>
            )}

            {draft.embeddingProvider !== "local-onnx" && (
            <>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Label>{t("settings.sections.embedding.endpoint")}</Label>
                <ResourceLink
                  href={SILICONFLOW_RESOURCE_URL}
                  title="为什么选择硅基流动：国内访问稳定，提供 BGE 等常用向量模型，适合资料库语义搜索。"
                >
                  硅基流动向量模型
                </ResourceLink>
              </div>
              <Input
                value={draft.embeddingEndpoint}
                onChange={(e) => setDraft("embeddingEndpoint", e.target.value)}
                placeholder="http://127.0.0.1:1234/v1/embeddings"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.embedding.endpointHint")}
              </p>
            </div>

            <div className="space-y-2">
              <Label>{t("settings.sections.embedding.apiKey")}</Label>
              <SecretInput
                value={draft.embeddingApiKey}
                onChange={(e) => setDraft("embeddingApiKey", e.target.value)}
                placeholder={t("settings.sections.embedding.apiKeyPlaceholder")}
              />
            </div>
            </>
            )}

            <div className="space-y-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleTestModel()}
                disabled={testState?.loading || modelListState?.loading}
              >
                {testState?.loading || modelListState?.loading
                  ? t("settings.sections.shared.testing")
                  : t("settings.sections.shared.testModel")}
              </Button>
              {testState?.message ? (
                <p className={`text-xs ${testState.success ? "text-emerald-600" : "text-destructive"}`}>
                  {testState.message}
                </p>
              ) : null}
              {modelListState?.message ? (
                <p className={`text-xs ${modelListState.success ? "text-emerald-600" : "text-destructive"}`}>
                  {modelListState.message}
                </p>
              ) : null}
            </div>

            {draft.embeddingProvider !== "local-onnx" && (
            <>
            <div className="space-y-2">
              <Label>{t("settings.sections.embedding.model")}</Label>
              <ModelSelectInput
                value={draft.embeddingModel}
                options={modelOptions}
                onChange={(value) => setDraft("embeddingModel", value)}
                selectPlaceholder={t("settings.sections.shared.modelSelectPlaceholder")}
                inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
              />
            </div>

            <div className="space-y-2">
              <Label>{t("settings.sections.embedding.outputDimensionality")}</Label>
              <Input
                type="number"
                min={1}
                step={1}
                value={draft.embeddingOutputDimensionality ?? ""}
                onChange={(e) => {
                  setDraft("embeddingOutputDimensionality", parsePositiveInteger(e.target.value))
                }}
                placeholder="768"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.embedding.outputDimensionalityHint")}
              </p>
            </div>
            </>
            )}

            <div className="space-y-3 rounded-md border p-3">
              <div className="text-sm font-medium">
                {t("settings.sections.embedding.chunking")}
              </div>

              <div className="space-y-2">
                <Label>{t("settings.sections.embedding.maxChunkChars")}</Label>
                <Input
                  type="number"
                  min={200}
                  step={100}
                  value={draft.embeddingMaxChunkChars ?? ""}
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    setDraft(
                      "embeddingMaxChunkChars",
                      v === "" ? undefined : Number(v),
                    )
                  }}
                  placeholder="1000"
                />
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.maxChunkCharsHint")}
                </p>
              </div>

              <div className="space-y-2">
                <Label>{t("settings.sections.embedding.overlapChunkChars")}</Label>
                <Input
                  type="number"
                  min={0}
                  step={50}
                  value={draft.embeddingOverlapChunkChars ?? ""}
                  onChange={(e) => {
                    const v = e.target.value.trim()
                    setDraft(
                      "embeddingOverlapChunkChars",
                      v === "" ? undefined : Number(v),
                    )
                  }}
                  placeholder="200"
                />
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.overlapChunkCharsHint")}
                </p>
              </div>
            </div>

            {showLegacyMigration && (
              <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3">
                <div className="text-sm font-medium text-destructive">
                  {t("settings.sections.embedding.legacyPromptTitle")}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.legacyPromptBody", { count: legacyCount })}
                </p>
              </div>
            )}

            <div className="space-y-3 rounded-md border p-3">
              <div className="text-sm font-medium">
                {t("settings.sections.embedding.statsHeading")}
              </div>
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.embedding.chunkCount", { count: chunkCount ?? 0 })}
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleReindex}
                  disabled={reindex.kind === "running" || !project}
                >
                  {reindex.kind === "running"
                    ? t("settings.sections.embedding.reindexing", {
                        done: reindex.done,
                        total: reindex.total,
                      })
                    : t("settings.sections.embedding.reindexAll")}
                </Button>

                {legacyCount > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleDropLegacy}
                    disabled={!project}
                  >
                    {t("settings.sections.embedding.dropLegacy")}
                  </Button>
                )}
              </div>

              {reindex.kind === "done" && (
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.reindexDone", { count: reindex.count })}
                </p>
              )}

              {legacyDropped && (
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.embedding.dropLegacyDone")}
                </p>
              )}

              {lastError && (
                <div className="space-y-1">
                  <div className="text-xs font-medium">
                    {t("settings.sections.embedding.lastErrorHeading")}
                  </div>
                  <pre className="max-h-32 overflow-auto rounded bg-muted/50 p-2 text-[11px] leading-snug text-muted-foreground">
                    {lastError}
                  </pre>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
