import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, ChevronRight, Info } from "lucide-react"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useWikiStore } from "@/stores/wiki-store"
import { saveNovelMode, saveNovelConfig } from "@/lib/project-store"
import { normalizePath } from "@/lib/path-utils"
import { exportProject } from "@/lib/novel/export"
import { testNovelModel, type TestableNovelModelTask } from "@/lib/novel/novel-model-test"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { getNovelTaskLlmConfig } from "@/lib/novel/model-resolver"
import { ModelSelectInput } from "../model-select-input"
import { SecretInput } from "../secret-input"
import type { SettingsDraft, DraftSetter } from "../settings-types"
import type { CustomApiMode, LlmConfig, NovelConfig, NovelTaskLlmConfig } from "@/stores/wiki-store"

interface Props {
  draft: SettingsDraft
  setDraft: DraftSetter
}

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

type TaskItem = {
  task: TestableNovelModelTask
  field: keyof Pick<NovelConfig, "writingModel" | "reviewModel" | "summaryModel" | "extractModel" | "materialImportModel">
  llmField: keyof Pick<NovelConfig, "writingLlm" | "reviewLlm" | "summaryLlm" | "extractLlm" | "materialImportLlm">
  wrapperClassName: string
  labelDefault: string
}

const MODEL_ITEMS: TaskItem[] = [
  { task: "writing", field: "writingModel", llmField: "writingLlm", wrapperClassName: "space-y-2", labelDefault: "写作模型（留空使用默认）" },
  { task: "review", field: "reviewModel", llmField: "reviewLlm", wrapperClassName: "space-y-2", labelDefault: "审稿模型（留空使用默认）" },
  { task: "summary", field: "summaryModel", llmField: "summaryLlm", wrapperClassName: "space-y-2", labelDefault: "摘要模型（留空使用默认）" },
  {
    task: "extract",
    field: "extractModel",
    llmField: "extractLlm",
    wrapperClassName: "space-y-2 rounded-md border border-primary/30 bg-primary/5 p-3",
    labelDefault: "资料提取模型（留空使用默认）",
  },
  {
    task: "materialImport",
    field: "materialImportModel",
    llmField: "materialImportLlm",
    wrapperClassName: "space-y-2 rounded-md border border-sky-500/30 bg-sky-500/5 p-3",
    labelDefault: "原始材料导入模型（留空使用默认）",
  },
]

export function NovelSection({ draft, setDraft }: Props) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const setNovelMode = useWikiStore((s) => s.setNovelMode)
  const setNovelConfigStore = useWikiStore((s) => s.setNovelConfig)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const project = useWikiStore((s) => s.project)
  const [exportStatus, setExportStatus] = useState<string>("")
  const [testStates, setTestStates] = useState<Record<TestableNovelModelTask, {
    loading: boolean
    message: string
    success: boolean
  } | undefined>>({
    writing: undefined,
    review: undefined,
    summary: undefined,
    extract: undefined,
    materialImport: undefined,
  })
  const [taskModelOptions, setTaskModelOptions] = useState<Partial<Record<TestableNovelModelTask, string[]>>>({})
  const [taskModelListStates, setTaskModelListStates] = useState<Partial<Record<TestableNovelModelTask, {
    loading: boolean
    message: string
    success: boolean
  }>>>({})
  const [expandedTasks, setExpandedTasks] = useState<Record<TestableNovelModelTask, boolean>>({
    writing: false,
    review: false,
    summary: false,
    extract: true,
    materialImport: true,
  })

  const handleNovelModeToggle = async () => {
    const newMode = !novelMode
    setNovelMode(newMode)
    await saveNovelMode(newMode, project?.id, project?.path)
  }

  const updateNovelConfig = async (patch: Partial<NovelConfig>) => {
    const newConfig = { ...draft.novelConfig, ...patch }
    setDraft("novelConfig", newConfig)
    setNovelConfigStore(patch)
    await saveNovelConfig(newConfig, project?.id, project?.path)
  }

  const mainLlmSummary = useMemo(() => {
    const providerLabel = PROVIDER_LABEL_MAP[llmConfig.provider] || llmConfig.provider
    const endpoint = llmConfig.provider === "ollama" ? llmConfig.ollamaUrl : llmConfig.customEndpoint
    const endpointLabel = endpoint?.trim()
      ? endpoint.trim()
      : t("novel.settings.mainLlmDefaultEndpoint", {
        defaultValue: "使用该提供商默认接口",
      })

    return t("novel.settings.mainLlmInheritanceSummary", {
      defaultValue: "当前主 LLM：{{provider}} / {{model}} / {{endpoint}}",
      provider: providerLabel,
      model: llmConfig.model || t("novel.settings.noMainModel"),
      endpoint: endpointLabel,
    })
  }, [llmConfig.customEndpoint, llmConfig.model, llmConfig.ollamaUrl, llmConfig.provider, t])

  const mergedGlobalModelOptions = useMemo(() => Array.from(new Set([
    llmConfig.model,
    draft.novelConfig.writingModel,
    draft.novelConfig.reviewModel,
    draft.novelConfig.summaryModel,
    draft.novelConfig.extractModel,
    draft.novelConfig.materialImportModel,
    draft.novelConfig.writingLlm.model,
    draft.novelConfig.reviewLlm.model,
    draft.novelConfig.summaryLlm.model,
    draft.novelConfig.extractLlm.model,
    draft.novelConfig.materialImportLlm.model,
  ].map((model) => model.trim()).filter(Boolean))), [
    draft.novelConfig.extractLlm.model,
    draft.novelConfig.extractModel,
    draft.novelConfig.materialImportLlm.model,
    draft.novelConfig.materialImportModel,
    draft.novelConfig.reviewLlm.model,
    draft.novelConfig.reviewModel,
    draft.novelConfig.summaryLlm.model,
    draft.novelConfig.summaryModel,
    draft.novelConfig.writingLlm.model,
    draft.novelConfig.writingModel,
    llmConfig.model,
  ])

  function getDedicatedConfig(item: TaskItem): NovelTaskLlmConfig {
    return draft.novelConfig[item.llmField]
  }

  function updateTaskConfig(item: TaskItem, patch: Partial<NovelTaskLlmConfig>) {
    const current = getDedicatedConfig(item)
    return updateNovelConfig({
      [item.llmField]: { ...current, ...patch },
    } as Partial<NovelConfig>)
  }

  function buildTaskRuntimeConfig(task: TestableNovelModelTask): LlmConfig {
    const taskLlmConfig = getNovelTaskLlmConfig(draft.novelConfig, task)
    return {
      provider: taskLlmConfig.provider,
      apiKey: taskLlmConfig.apiKey,
      model: taskLlmConfig.model,
      ollamaUrl: taskLlmConfig.ollamaUrl,
      customEndpoint: taskLlmConfig.customEndpoint,
      azureApiVersion: taskLlmConfig.provider === "azure" ? taskLlmConfig.azureApiVersion : undefined,
      azureModelFamily: taskLlmConfig.provider === "azure" ? taskLlmConfig.azureModelFamily : undefined,
      apiMode: taskLlmConfig.provider === "custom" ? taskLlmConfig.apiMode : undefined,
      maxContextSize: llmConfig.maxContextSize,
      reasoning: llmConfig.reasoning,
      localCliIsolation: llmConfig.localCliIsolation,
      codexCliTimeoutMinutes: llmConfig.codexCliTimeoutMinutes,
    }
  }

  const loadTaskModelOptions = async (task: TestableNovelModelTask) => {
    setTaskModelListStates((prev) => ({
      ...prev,
      [task]: {
        loading: true,
        message: t("novel.settings.loadingModels"),
        success: false,
      },
    }))

    try {
      const result = await fetchLlmModelList(buildTaskRuntimeConfig(task))
      setTaskModelOptions((prev) => ({ ...prev, [task]: result.models }))
      setTaskModelListStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: t("novel.settings.modelListSuccess", { count: result.models.length }),
          success: true,
        },
      }))
    } catch (error) {
      setTaskModelListStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: t("novel.settings.modelListFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          success: false,
        },
      }))
    }
  }

  const settingTooltip = (key: string) => (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            aria-label={t("novel.settings.help")}
          />
        }
      >
        <Info className="h-3.5 w-3.5" />
      </TooltipTrigger>
      <TooltipContent side="right" align="start" className="max-w-sm leading-5">
        {t(`novel.settings.${key}`)}
      </TooltipContent>
    </Tooltip>
  )

  const runModelTest = async (task: TestableNovelModelTask) => {
    setTestStates((prev) => ({
      ...prev,
      [task]: {
        loading: true,
        message: t("novel.settings.testingModel"),
        success: false,
      },
    }))

    try {
      const result = await testNovelModel(llmConfig, draft.novelConfig, task)
      const providerLabel = PROVIDER_LABEL_MAP[result.inheritedProvider] || result.inheritedProvider
      const suffix = result.usedDedicatedLlm
        ? t("novel.settings.testUsingDedicatedModel", {
          defaultValue: "使用独立配置模型：{{model}}",
          model: result.model,
        })
        : result.usedFallbackModel
          ? t("novel.settings.testUsingDefaultMainModel", { model: result.model })
          : t("novel.settings.testUsingCurrentModel", { model: result.model })
      const providerText = result.usedDedicatedLlm
        ? t("novel.settings.testDedicatedProvider", {
          defaultValue: "独立配置提供商：{{provider}}",
          provider: providerLabel,
        })
        : t("novel.settings.testInheritedProvider", {
          defaultValue: "继承主 LLM 提供商：{{provider}}",
          provider: providerLabel,
        })
      setTestStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: `${t("novel.settings.testSuccess")} ${suffix} ${providerText}`,
          success: true,
        },
      }))
    } catch (error) {
      setTestStates((prev) => ({
        ...prev,
        [task]: {
          loading: false,
          message: t("novel.settings.testFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          success: false,
        },
      }))
    }
  }

  return (
    <TooltipProvider>
      <div className="space-y-6">
        <div>
          <h2 className="text-xl font-semibold">
            {t("settings.sections.novel.title", { defaultValue: "小说模式" })}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("settings.sections.novel.description", {
              defaultValue:
                "项目级写作模式和小说工作流修改反馈窗口控制。",
            })}
          </p>
        </div>

        <div className="space-y-2">
          <Label>{t("novel.mode.label")}</Label>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleNovelModeToggle}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                novelMode ? "bg-primary" : "bg-input"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                  novelMode ? "translate-x-5" : "translate-x-0"
                }`}
              />
            </button>
            <span className="text-sm">
              {novelMode ? t("novel.mode.enable") : t("novel.mode.disable")}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("novel.mode.description")}
          </p>
        </div>

        <div className="space-y-2">
          <Label>{t("novel.settings.title")}</Label>
          <div className="grid gap-4 rounded-lg border p-4">
            <div className="rounded-md border border-amber-200 bg-amber-50/80 p-3 text-xs leading-5 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-100">
              <p className="font-medium">
                {t("novel.settings.modelInheritanceTitle", {
                  defaultValue: "小说四个任务现在支持独立 LLM 配置",
                })}
              </p>
              <p className="mt-1">
                {t("novel.settings.modelInheritanceHint", {
                  defaultValue:
                    "每个任务都可以继续复用主 LLM 并只覆盖模型名，也可以单独配置 provider、API Key、接口地址和模型。",
                })}
              </p>
              <p className="mt-1 text-amber-800 dark:text-amber-200">{mainLlmSummary}</p>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.recentSummaryWindow")}</Label>
                {settingTooltip("recentSummaryWindowHint")}
              </div>
              <Input
                type="number"
                min={1}
                max={30}
                value={draft.novelConfig.recentSummaryWindow}
                onChange={(e) => updateNovelConfig({
                  recentSummaryWindow: Math.max(1, Math.min(30, Number(e.target.value) || 1)),
                })}
                className="w-24"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.searchTopK")}</Label>
                {settingTooltip("searchTopKHint")}
              </div>
              <Input
                type="number"
                min={1}
                max={20}
                value={draft.novelConfig.searchTopK}
                onChange={(e) => updateNovelConfig({
                  searchTopK: Math.max(1, Math.min(20, Number(e.target.value) || 1)),
                })}
                className="w-24"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.contextTokenBudget")}</Label>
                {settingTooltip("contextTokenBudgetHelp")}
              </div>
              <Input
                type="number"
                min={0}
                max={200000}
                value={draft.novelConfig.contextTokenBudget}
                onChange={(e) => updateNovelConfig({
                  contextTokenBudget: Math.max(0, Math.min(200000, Number(e.target.value) || 0)),
                })}
                className="w-32"
              />
              <p className="text-xs text-muted-foreground">
                {t("novel.settings.contextTokenBudgetHint")}
              </p>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.chapterTargetChars")}</Label>
                {settingTooltip("chapterTargetCharsHint")}
              </div>
              <Input
                type="number"
                min={500}
                max={20000}
                step={100}
                value={draft.novelConfig.chapterTargetChars}
                onChange={(e) => updateNovelConfig({
                  chapterTargetChars: Math.max(500, Math.min(20000, Number(e.target.value) || 3000)),
                })}
                className="w-32"
              />
              <p className="text-xs text-muted-foreground">
                {t("novel.settings.chapterTargetCharsHint")}
              </p>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.deepTwoSegmentMode")}</Label>
                {settingTooltip("deepTwoSegmentModeHint")}
              </div>
              <button
                type="button"
                onClick={() => updateNovelConfig({ deepTwoSegmentMode: !draft.novelConfig.deepTwoSegmentMode })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.novelConfig.deepTwoSegmentMode ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.novelConfig.deepTwoSegmentMode ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.autoIngestOnSave")}</Label>
                {settingTooltip("autoIngestOnSaveHint")}
              </div>
              <button
                type="button"
                onClick={() => updateNovelConfig({ autoIngestOnSave: !draft.novelConfig.autoIngestOnSave })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.novelConfig.autoIngestOnSave ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.novelConfig.autoIngestOnSave ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <Label>{t("novel.settings.reviewBeforeSave")}</Label>
                {settingTooltip("reviewBeforeSaveHint")}
              </div>
              <button
                type="button"
                onClick={() => updateNovelConfig({ reviewBeforeSave: !draft.novelConfig.reviewBeforeSave })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.novelConfig.reviewBeforeSave ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.novelConfig.reviewBeforeSave ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {MODEL_ITEMS.map((item) => {
              const state = testStates[item.task]
              const taskState = taskModelListStates[item.task]
              const dedicatedConfig = getDedicatedConfig(item)
              const dedicatedOptions = Array.from(
                new Set([
                  ...mergedGlobalModelOptions,
                  ...(taskModelOptions[item.task] ?? []),
                  dedicatedConfig.model,
                ].map((model) => model.trim()).filter(Boolean)),
              )
              const providerLabel = PROVIDER_LABEL_MAP[dedicatedConfig.provider] || dedicatedConfig.provider
              const needsApiKey =
                dedicatedConfig.provider !== "ollama"
                && dedicatedConfig.provider !== "claude-code"
                && dedicatedConfig.provider !== "codex-cli"
              return (
                <div key={item.task} className={item.wrapperClassName}>
                  <div className="flex items-center gap-1.5">
                    <Label>{t(`novel.settings.${item.field}`, { defaultValue: item.labelDefault })}</Label>
                    {settingTooltip(`${item.field}Hint`)}
                  </div>

                  <div className="space-y-3 rounded-md border p-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium">
                          {t("novel.settings.taskConfigModeTitle", { defaultValue: "任务模型配置方式" })}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {dedicatedConfig.useDedicatedLlm
                            ? t("novel.settings.taskConfigModeDedicatedHint", {
                              defaultValue: "当前任务使用独立 provider / API key / endpoint / model。",
                            })
                            : t("novel.settings.taskConfigModeReuseHint", {
                              defaultValue: "当前任务复用主 LLM，只单独覆盖模型名。",
                            })}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void updateTaskConfig(item, { useDedicatedLlm: !dedicatedConfig.useDedicatedLlm })}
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
                      <>
                        <ModelSelectInput
                          value={draft.novelConfig[item.field]}
                          options={mergedGlobalModelOptions}
                          onChange={(value) => updateNovelConfig({ [item.field]: value } as Partial<NovelConfig>)}
                          selectPlaceholder={t("novel.settings.useMainModel", { model: llmConfig.model || t("novel.settings.noMainModel") })}
                          inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
                        />
                        <p className="text-xs text-muted-foreground">{mainLlmSummary}</p>
                      </>
                    ) : (
                      <div className="space-y-3 rounded-md border border-dashed p-3">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-xs text-muted-foreground">
                            {t("novel.settings.taskDedicatedSummary", {
                              defaultValue: "当前独立提供商：{{provider}}",
                              provider: providerLabel,
                            })}
                          </p>
                          <button
                            type="button"
                            onClick={() => setExpandedTasks((prev) => ({ ...prev, [item.task]: !prev[item.task] }))}
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-accent"
                          >
                            {expandedTasks[item.task] ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                            {expandedTasks[item.task] ? t("settings.sections.llm.collapse") : t("settings.sections.llm.expand")}
                          </button>
                        </div>

                        {expandedTasks[item.task] ? (
                          <>
                            <div className="space-y-2">
                              <Label>{t("settings.sections.rerank.provider")}</Label>
                              <select
                                value={dedicatedConfig.provider}
                                onChange={(e) => void updateTaskConfig(item, { provider: e.target.value as LlmConfig["provider"] })}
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
                                <Label>{t("settings.sections.rerank.apiMode")}</Label>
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
                                        onClick={() => void updateTaskConfig(item, { apiMode: mode.value as CustomApiMode })}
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
                                <Label>{t("settings.sections.rerank.endpoint")}</Label>
                                <Input
                                  value={dedicatedConfig.customEndpoint}
                                  onChange={(e) => void updateTaskConfig(item, { customEndpoint: e.target.value })}
                                  placeholder="https://your-api.example.com/v1"
                                />
                              </div>
                            ) : null}

                            {dedicatedConfig.provider === "azure" ? (
                              <div className="space-y-2">
                                <Label>{t("settings.sections.rerank.endpoint")}</Label>
                                <Input
                                  value={dedicatedConfig.customEndpoint}
                                  onChange={(e) => void updateTaskConfig(item, { customEndpoint: e.target.value })}
                                  placeholder="https://your-resource.openai.azure.com"
                                />
                              </div>
                            ) : null}

                            {dedicatedConfig.provider === "ollama" ? (
                              <div className="space-y-2">
                                <Label>{t("settings.sections.rerank.endpoint")}</Label>
                                <Input
                                  value={dedicatedConfig.ollamaUrl}
                                  onChange={(e) => void updateTaskConfig(item, { ollamaUrl: e.target.value })}
                                  placeholder="http://127.0.0.1:11434"
                                />
                              </div>
                            ) : null}

                            {dedicatedConfig.provider === "azure" ? (
                              <div className="space-y-2">
                                <Label>Azure API Version</Label>
                                <Input
                                  value={dedicatedConfig.azureApiVersion ?? "2024-10-21"}
                                  onChange={(e) => void updateTaskConfig(item, { azureApiVersion: e.target.value })}
                                  placeholder="2024-10-21"
                                />
                              </div>
                            ) : null}

                            {needsApiKey ? (
                              <div className="space-y-2">
                                <Label>{t("settings.sections.rerank.apiKey")}</Label>
                                <SecretInput
                                  value={dedicatedConfig.apiKey}
                                  onChange={(e) => void updateTaskConfig(item, { apiKey: e.target.value })}
                                  placeholder={t("settings.sections.rerank.apiKeyPlaceholder")}
                                />
                              </div>
                            ) : null}

                            <div className="space-y-2">
                              <Label>{t("settings.sections.rerank.model")}</Label>
                              <ModelSelectInput
                                value={dedicatedConfig.model}
                                options={dedicatedOptions}
                                onChange={(value) => void updateTaskConfig(item, { model: value })}
                                selectPlaceholder={t("settings.sections.shared.modelSelectPlaceholder")}
                                inputPlaceholder={t("settings.sections.shared.modelManualPlaceholder")}
                              />
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={taskState?.loading}
                                onClick={() => void loadTaskModelOptions(item.task)}
                              >
                                {taskState?.loading ? t("novel.settings.loadingModels") : t("novel.settings.fetchModels")}
                              </Button>
                              <span className="text-xs text-muted-foreground">
                                {t("novel.settings.taskDedicatedFetchHint", {
                                  defaultValue: "按当前任务的独立 provider / endpoint / key 拉取模型列表。",
                                })}
                              </span>
                            </div>

                            {taskState?.message ? (
                              <p className={`text-xs ${taskState.success ? "text-emerald-600" : "text-destructive"}`}>
                                {taskState.message}
                              </p>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={state?.loading}
                        onClick={() => runModelTest(item.task)}
                      >
                        {state?.loading ? t("novel.settings.testingModel") : t("novel.settings.testModel")}
                      </Button>
                    </div>
                  </div>

                  {item.task === "extract" ? (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {t("novel.settings.extractModelHint")}
                    </p>
                  ) : null}

                  {item.task === "materialImport" ? (
                    <p className="text-xs leading-5 text-muted-foreground">
                      {t("novel.settings.materialImportModelHint", {
                        defaultValue: "用于批量原始材料导入时的自动分类、归档建议与结构化录入。",
                      })}
                    </p>
                  ) : null}

                  <p className="text-xs text-muted-foreground">
                    {dedicatedConfig.useDedicatedLlm
                      ? t("novel.settings.taskModelDedicatedHint", {
                        defaultValue: "测试与实际运行都会使用当前任务的独立配置。",
                      })
                      : t("novel.settings.taskModelInheritanceHint", {
                        defaultValue: "测试与实际运行都会继承主 LLM 配置，只切换当前这一项的模型名。",
                      })}
                  </p>

                  {state?.message ? (
                    <p className={`text-xs ${state.success ? "text-emerald-600" : "text-destructive"}`}>
                      {state.message}
                    </p>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>

        <div className="space-y-2">
          <Label>
            {t("settings.sections.novel.feedbackWindow.title", {
              defaultValue: "修改反馈窗口",
            })}
          </Label>
          <div className="grid gap-4 rounded-lg border p-4">
            <div className="space-y-2">
              <Label>
                {t("settings.sections.novel.feedbackWindow.lookbackChapterCount", {
                  defaultValue: "回溯章节数量",
                })}
              </Label>
              <input
                type="number"
                min={0}
                value={draft.revisionFeedbackWindowConfig.lookbackChapterCount}
                onChange={(event) => setDraft("revisionFeedbackWindowConfig", {
                  ...draft.revisionFeedbackWindowConfig,
                  lookbackChapterCount: Math.max(0, Number(event.target.value) || 0),
                })}
                className="w-24 rounded-md border bg-background px-3 py-1.5 text-sm"
              />
              <p className="text-xs text-muted-foreground">
                {t("settings.sections.novel.feedbackWindow.lookbackChapterCountHint", {
                  defaultValue:
                    "将多少章前序章节折叠回当前写作上下文。",
                })}
              </p>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <Label>
                  {t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImprove", {
                    defaultValue: "包含当前章节改进建议",
                  })}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.novel.feedbackWindow.currentChapterIncludeShouldImproveHint", {
                    defaultValue:
                      "关闭后，当前章节仅贡献必须修复项和延续指示。",
                  })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDraft("revisionFeedbackWindowConfig", {
                  ...draft.revisionFeedbackWindowConfig,
                  currentChapterIncludeShouldImprove: !draft.revisionFeedbackWindowConfig.currentChapterIncludeShouldImprove,
                })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.revisionFeedbackWindowConfig.currentChapterIncludeShouldImprove ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.revisionFeedbackWindowConfig.currentChapterIncludeShouldImprove ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <Label>
                  {t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabled", {
                    defaultValue: "读取上一章延续事项",
                  })}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.novel.feedbackWindow.previousChapterCarryEnabledHint", {
                    defaultValue:
                      "关闭后，上一章的延续事项不会注入当前上下文。",
                  })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDraft("revisionFeedbackWindowConfig", {
                  ...draft.revisionFeedbackWindowConfig,
                  previousChapterCarryEnabled: !draft.revisionFeedbackWindowConfig.previousChapterCarryEnabled,
                })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.revisionFeedbackWindowConfig.previousChapterCarryEnabled ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.revisionFeedbackWindowConfig.previousChapterCarryEnabled ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            <div className="flex items-center justify-between gap-3">
              <div>
                <Label>
                  {t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnly", {
                    defaultValue: "回溯章节仅保留必须修复项",
                  })}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t("settings.sections.novel.feedbackWindow.lookbackIncludeMustFixOnlyHint", {
                    defaultValue:
                      "关闭后，回溯章节也贡献改进建议。",
                  })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDraft("revisionFeedbackWindowConfig", {
                  ...draft.revisionFeedbackWindowConfig,
                  lookbackIncludeMustFixOnly: !draft.revisionFeedbackWindowConfig.lookbackIncludeMustFixOnly,
                })}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.revisionFeedbackWindowConfig.lookbackIncludeMustFixOnly ? "bg-primary" : "bg-input"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    draft.revisionFeedbackWindowConfig.lookbackIncludeMustFixOnly ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <Label>{t("novel.export.title")}</Label>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={async () => {
                if (!project) return
                setExportStatus(t("novel.export.exporting"))
                const pp = normalizePath(project.path)
                const exportPath = `${pp}/.novel/exports/${new Date().toISOString().slice(0, 10)}`
                const result = await exportProject({ projectPath: pp, exportPath })
                setExportStatus(result.success
                  ? t("novel.export.success", { count: result.chapterCount })
                  : t("novel.export.error", { message: result.message }))
              }}
              disabled={!project}
            >
              {t("novel.export.button")}
            </Button>
            {exportStatus ? (
              <span className="text-xs text-muted-foreground">{exportStatus}</span>
            ) : null}
          </div>
        </div>
      </div>
    </TooltipProvider>
  )
}
