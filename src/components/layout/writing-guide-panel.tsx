import { useState, useCallback, useEffect, useRef } from "react"
import { FileText, Plus } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { OutlineChatPanel } from "@/components/sources/outline-chat-panel"
import { useWikiStore } from "@/stores/wiki-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { streamChat, type ChatMessage } from "@/lib/llm-client"
import { readSelectedChapterNumberForFile } from "@/lib/novel/chapter-utils"
import { listDirectory, readFile } from "@/commands/fs"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { buildContextPack, contextPackToPrompt, readChapterOutlineContent } from "@/lib/novel/context-engine"
import { normalizePath } from "@/lib/path-utils"

type OutlineNode = {
  name: string
  path: string
  is_dir: boolean
  children?: OutlineNode[]
}

function flattenMarkdownFiles(nodes: OutlineNode[]): Array<{ name: string; path: string }> {
  const files: Array<{ name: string; path: string }> = []
  for (const node of nodes) {
    if (node.is_dir) {
      if (node.children) files.push(...flattenMarkdownFiles(node.children))
      continue
    }
    if (node.name.toLowerCase().endsWith(".md")) {
      files.push({ name: node.name, path: node.path })
    }
  }
  return files
}

async function readOutlineFolderContent(projectPath: string, folderNames: string[], limit = 2): Promise<string> {
  const pp = normalizePath(projectPath)
  for (const folderName of folderNames) {
    try {
      const tree = await listDirectory(`${pp}/wiki/outlines/${folderName}`)
      const files = flattenMarkdownFiles(tree).slice(0, limit)
      if (files.length === 0) continue
      const contents = await Promise.all(
        files.map(async (file) => {
          const content = await readFile(file.path).catch(() => "")
          if (!content.trim()) return ""
          return `【${folderName} / ${file.name.replace(/\.md$/i, "")}】\n${content.slice(0, 1800).trim()}`
        }),
      )
      const merged = contents.filter(Boolean).join("\n\n---\n\n")
      if (merged.trim()) return merged
    } catch {
      // ignore missing outline folder
    }
  }
  return ""
}



export function WritingGuidePanel() {
  const project = useWikiStore((s) => s.project)
  const selectedFile = useWikiStore((s) => s.selectedFile)
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const outlineActiveConversationId = useOutlineChatStore((s) => s.activeConversationId)
  const outlineCreateConversation = useOutlineChatStore((s) => s.createConversation)
  const outlineSetActiveConversation = useOutlineChatStore((s) => s.setActiveConversation)
  const outlineAddMessage = useOutlineChatStore((s) => s.addMessage)
  const outlineReplaceLastAssistant = useOutlineChatStore((s) => s.replaceLastAssistant)
  const outlineRemoveLastMessage = useOutlineChatStore((s) => s.removeLastMessage)
  const outlineSetStreamingContent = useOutlineChatStore((s) => s.setStreamingContent)
  const outlineSetIsStreaming = useOutlineChatStore((s) => s.setIsStreaming)

  const [showChapterComposer, setShowChapterComposer] = useState(false)
  const [composerChapterNumber, setComposerChapterNumber] = useState("")
  const [composerChapterTitle, setComposerChapterTitle] = useState("")
  const [composerStoryGoal, setComposerStoryGoal] = useState("")
  const [composerPerspectiveChar, setComposerPerspectiveChar] = useState("")
  const [composerIncludeElements, setComposerIncludeElements] = useState("")
  const [composerExcludeElements, setComposerExcludeElements] = useState("")
  const [composerStyleReq, setComposerStyleReq] = useState("")
  const [composerOutline, setComposerOutline] = useState("")
  const [composerModificationReq, setComposerModificationReq] = useState("")
  const [composerAutoLoaded, setComposerAutoLoaded] = useState("")
  const [composerCharacterSetting, setComposerCharacterSetting] = useState("")
  const [composerOrgSetting, setComposerOrgSetting] = useState("")
  const [composerPowerSetting, setComposerPowerSetting] = useState("")
  const [composerForeshadowSetting, setComposerForeshadowSetting] = useState("")
  const [composerLocationSetting, setComposerLocationSetting] = useState("")
  const [composerProgress, setComposerProgress] = useState<string[]>([])
  const [composerContextPreview, setComposerContextPreview] = useState<string[]>([])
  const [composerPromptPreview, setComposerPromptPreview] = useState("")
  const [composerSending, setComposerSending] = useState(false)
  const lastAutoLoadedChapterRef = useRef<number | null>(null)

  const loadChapterOutlineIntoComposer = useCallback(async (chapterNumber?: number) => {
    if (!project || !chapterNumber || chapterNumber <= 0) {
      setComposerOutline("")
      lastAutoLoadedChapterRef.current = null
      return
    }
    try {
      const chapterOutline = await readChapterOutlineContent(project.path, chapterNumber)
      setComposerOutline(chapterOutline.trim())
      lastAutoLoadedChapterRef.current = chapterNumber
    } catch {
      setComposerOutline("")
      lastAutoLoadedChapterRef.current = null
    }
  }, [project])

  const handleOpenChapterComposer = useCallback(async () => {
    let detectedChapterNumber: number | undefined
    setComposerChapterNumber("")
    setComposerChapterTitle("")
    setComposerStoryGoal("")
    setComposerPerspectiveChar("")
    setComposerIncludeElements("")
    setComposerExcludeElements("")
    setComposerStyleReq("")
    setComposerOutline("")
    setComposerModificationReq("")
    setComposerAutoLoaded("")
    setComposerCharacterSetting("")
    setComposerOrgSetting("")
    setComposerPowerSetting("")
    setComposerForeshadowSetting("")
    setComposerLocationSetting("")
    setComposerProgress([])
    setComposerContextPreview([])
    setComposerPromptPreview("")
    setComposerSending(false)
    if (selectedFile) {
      try {
        const outNum = await readSelectedChapterNumberForFile(selectedFile)
        if (outNum) {
          detectedChapterNumber = outNum
          setComposerChapterNumber(String(outNum))
        }
      } catch {}
      try {
        const content = await readFile(selectedFile)
        if (content) {
          const titleMatch = content.match(/^title:\s*["']?(.+?)["']?\s*$/m) ?? content.match(/^#\s+(.+)$/m)
          if (titleMatch?.[1]) setComposerChapterTitle(titleMatch[1].trim())
        }
      } catch {}
    }
    if (project) {
      try {
        const chapterOutline = detectedChapterNumber
          ? await readChapterOutlineContent(project.path, detectedChapterNumber)
          : ""
        if (chapterOutline.trim()) {
          setComposerOutline(chapterOutline)
          lastAutoLoadedChapterRef.current = detectedChapterNumber ?? null
        }

        // Load each setting category independently and fill into separate fields
        const loadedLabels: string[] = []
        const charContent = await readOutlineFolderContent(project.path, ["人物小传"])
        if (charContent.trim()) {
          setComposerCharacterSetting(charContent)
          loadedLabels.push("人物设定")
        }
        const orgContent = await readOutlineFolderContent(project.path, ["组织势力设定", "势力设定"])
        if (orgContent.trim()) {
          setComposerOrgSetting(orgContent)
          loadedLabels.push("势力设定")
        }
        const powerContent = await readOutlineFolderContent(project.path, ["金手指与能力体系", "能力体系"])
        if (powerContent.trim()) {
          setComposerPowerSetting(powerContent)
          loadedLabels.push("能力体系")
        }
        const foreshadowContent = await readOutlineFolderContent(project.path, ["伏笔计划"])
        if (foreshadowContent.trim()) {
          setComposerForeshadowSetting(foreshadowContent)
          loadedLabels.push("伏笔")
        }
        const locationContent = await readOutlineFolderContent(project.path, ["地点设定"])
        if (locationContent.trim()) {
          setComposerLocationSetting(locationContent)
          loadedLabels.push("地点设定")
        }
        if (chapterOutline.trim()) loadedLabels.unshift("章节细纲")
        if (loadedLabels.length > 0) {
          setComposerAutoLoaded(`已自动载入：${loadedLabels.join("、")}。你可以继续手动修改。`)
        }
      } catch {}
    }
    setShowChapterComposer(true)
  }, [project, selectedFile])

  useEffect(() => {
    if (!showChapterComposer) return
    const parsedChapterNumber = Number.parseInt(composerChapterNumber.trim(), 10)
    if (!Number.isFinite(parsedChapterNumber) || parsedChapterNumber <= 0) {
      if (lastAutoLoadedChapterRef.current !== null) {
        setComposerOutline("")
        lastAutoLoadedChapterRef.current = null
      }
      return
    }
    if (lastAutoLoadedChapterRef.current === parsedChapterNumber) return
    void loadChapterOutlineIntoComposer(parsedChapterNumber)
  }, [composerChapterNumber, loadChapterOutlineIntoComposer, showChapterComposer])

  const handleChapterComposerSend = useCallback(async () => {
    if (!hasUsableLlm(llmConfig)) {
      window.alert("无法发起 AI 写作：请先在设置中配置 LLM（填写 API Key 和模型名称），或使用本地模型（Ollama）。")
      return
    }
    setShowChapterComposer(false)
    setComposerSending(true)
    setComposerProgress(["开始整理章纲写作请求..."])
    setComposerContextPreview([])

    const parts: string[] = []
    if (composerChapterNumber.trim()) parts.push(`章节号：第${composerChapterNumber.trim()}章`)
    if (composerChapterTitle.trim()) parts.push(`章节标题：${composerChapterTitle.trim()}`)
    if (composerStoryGoal.trim()) parts.push(`故事目标：${composerStoryGoal.trim()}`)
    if (composerPerspectiveChar.trim()) parts.push(`视角人物：${composerPerspectiveChar.trim()}`)
    // Merge auto-loaded settings + user-edited include elements into the prompt
    const settingBlocks: string[] = []
    if (composerCharacterSetting.trim()) settingBlocks.push(composerCharacterSetting.trim())
    if (composerOrgSetting.trim()) settingBlocks.push(composerOrgSetting.trim())
    if (composerPowerSetting.trim()) settingBlocks.push(composerPowerSetting.trim())
    if (composerForeshadowSetting.trim()) settingBlocks.push(composerForeshadowSetting.trim())
    if (composerLocationSetting.trim()) settingBlocks.push(composerLocationSetting.trim())
    if (settingBlocks.length > 0) parts.push(`世界观与设定参考：\n${settingBlocks.join("\n\n---\n\n")}`)
    if (composerIncludeElements.trim()) parts.push(`需要包含的元素：${composerIncludeElements.trim()}`)
    if (composerExcludeElements.trim()) parts.push(`禁止出现/偏离：${composerExcludeElements.trim()}`)
    if (composerStyleReq.trim()) parts.push(`风格要求：${composerStyleReq.trim()}`)
    if (composerModificationReq.trim()) parts.push(`修改需求/附加指令：${composerModificationReq.trim()}`)
    if (composerOutline.trim()) parts.push(`章节大纲参考：\n${composerOutline.trim()}`)
    if (parts.length === 0) {
      setComposerSending(false)
      window.alert("请至少填写一项内容（章节号、标题、大纲等）再发起写作。")
      return
    }

    const prompt = "请根据以下章纲要求写作本章内容：\n\n" + parts.join("\n\n")
    setComposerPromptPreview(prompt)
    const contextPreviewLines: string[] = []
    if (composerChapterNumber.trim()) contextPreviewLines.push(`章节号：第${composerChapterNumber.trim()}章`)
    if (composerChapterTitle.trim()) contextPreviewLines.push(`章节标题：${composerChapterTitle.trim()}`)
    if (composerOutline.trim()) contextPreviewLines.push(`章节细纲：已载入 ${composerOutline.trim().slice(0, 80)}${composerOutline.trim().length > 80 ? "..." : ""}`)
    if (composerCharacterSetting.trim()) contextPreviewLines.push(`人物设定：已载入 ${composerCharacterSetting.trim().slice(0, 60)}${composerCharacterSetting.trim().length > 60 ? "..." : ""}`)
    if (composerOrgSetting.trim()) contextPreviewLines.push(`势力设定：已载入 ${composerOrgSetting.trim().slice(0, 60)}${composerOrgSetting.trim().length > 60 ? "..." : ""}`)
    if (composerPowerSetting.trim()) contextPreviewLines.push(`能力体系：已载入 ${composerPowerSetting.trim().slice(0, 60)}${composerPowerSetting.trim().length > 60 ? "..." : ""}`)
    if (composerForeshadowSetting.trim()) contextPreviewLines.push(`伏笔计划：已载入 ${composerForeshadowSetting.trim().slice(0, 60)}${composerForeshadowSetting.trim().length > 60 ? "..." : ""}`)
    if (composerLocationSetting.trim()) contextPreviewLines.push(`地点设定：已载入 ${composerLocationSetting.trim().slice(0, 60)}${composerLocationSetting.trim().length > 60 ? "..." : ""}`)
    setComposerContextPreview(contextPreviewLines)

    let convId = outlineActiveConversationId
    if (!convId) {
      convId = outlineCreateConversation()
      setComposerProgress((prev) => [...prev, "已创建“章纲与要求”对话会话。"])
    }
    outlineSetActiveConversation(convId)

    const userMessage = { id: crypto.randomUUID(), role: "user" as const, content: prompt, sources: contextPreviewLines }
    outlineAddMessage(convId, userMessage)
    outlineAddMessage(convId, { id: crypto.randomUUID(), role: "assistant" as const, content: "", sources: contextPreviewLines })
    outlineSetIsStreaming(true)
    outlineSetStreamingContent("")
    setComposerProgress((prev) => [...prev, "已将请求写入“章纲与要求”窗口。", "正在构建章节上下文包..."])

    const historyMessages: ChatMessage[] = (useOutlineChatStore.getState().conversations.find((c) => c.id === convId)?.messages ?? [])
      .filter((message) => (message.role === "user" || message.role === "assistant") && message.content.trim())
      .map((message) => ({ role: message.role, content: message.content }))
    let result = ""
    try {
      const llmMessages = [...historyMessages]
      if (project) {
        const chapterNumber = Number.parseInt(composerChapterNumber.trim(), 10)
        const contextPack = await buildContextPack(
          project.path,
          prompt,
          Number.isFinite(chapterNumber) && chapterNumber > 0 ? chapterNumber : undefined,
        )
        const novelConfig = useWikiStore.getState().novelConfig
        const budget = novelConfig.contextTokenBudget > 0 ? novelConfig.contextTokenBudget : 128000
        setComposerProgress((prev) => [...prev, "上下文包构建完成，正在请求模型生成正文..."])
        llmMessages.unshift({
          role: "system",
          content: [
            "你是一个专业的小说写作助手。请根据提供的小说上下文包和章节内容，协助用户进行小说创作。",
            "",
            "## 小说章节输出规则",
            "- 如果用户要求生成、续写或改写章节，只输出可直接放入章节库的小说正文。",
            "- 不要输出资料说明、创作说明、免责声明、后续建议、引用列表或隐藏 cited 注释。",
            "- 不要在小说正文里写 [[资料名]]、[1]、[2] 这类资料引用标记。",
            "- 资料只作为内部参考，不能把资料库缺失、基于现有资料等元信息写进章节。",
            "",
            contextPackToPrompt(contextPack, budget),
          ].join("\n"),
        })
      }

      await streamChat(llmConfig, llmMessages, {
        onToken: (token) => {
          result += token
          outlineSetStreamingContent(result)
        },
        onDone: () => {
          outlineReplaceLastAssistant(convId!, result, contextPreviewLines)
          outlineSetStreamingContent("")
          outlineSetIsStreaming(false)
          setComposerProgress((prev) => [...prev, "生成完成，结果已显示在下方“章纲与要求”对话区。"])
          setComposerSending(false)
        },
        onError: (error) => {
          console.error("章纲写作失败:", error)
          outlineReplaceLastAssistant(convId!, result || `错误: ${error.message}`, contextPreviewLines)
          outlineSetStreamingContent("")
          outlineSetIsStreaming(false)
          setComposerProgress((prev) => [...prev, `生成失败：${error.message}`])
          setComposerSending(false)
        },
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      outlineReplaceLastAssistant(convId!, `错误: ${message}`, contextPreviewLines)
      outlineSetStreamingContent("")
      outlineSetIsStreaming(false)
      outlineRemoveLastMessage(convId!)
      outlineAddMessage(convId!, { id: crypto.randomUUID(), role: "assistant", content: `错误: ${message}`, sources: contextPreviewLines })
      setComposerProgress((prev) => [...prev, `发送异常：${message}`])
      setComposerSending(false)
    }
  }, [llmConfig, outlineActiveConversationId, outlineCreateConversation, outlineSetActiveConversation, outlineAddMessage, outlineReplaceLastAssistant, outlineRemoveLastMessage, outlineSetStreamingContent, outlineSetIsStreaming, project, composerChapterNumber, composerChapterTitle, composerStoryGoal, composerPerspectiveChar, composerIncludeElements, composerExcludeElements, composerStyleReq, composerModificationReq, composerOutline, composerCharacterSetting, composerOrgSetting, composerPowerSetting, composerForeshadowSetting, composerLocationSetting])

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <div className="flex items-center gap-1.5">
          <FileText className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">章纲与要求</span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>
                <Button variant="outline" size="sm" onClick={handleOpenChapterComposer} className="h-7 text-xs gap-1">
                  <Plus className="h-3.5 w-3.5" />
                  章纲写作
                </Button>
              </TooltipTrigger>
              <TooltipContent>填写章纲要求，AI 基于此生成写作</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
      <div className="flex-1 overflow-hidden">
        <OutlineChatPanel />
      </div>

      <Dialog open={showChapterComposer} onOpenChange={setShowChapterComposer}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>章纲写作</DialogTitle>
            <DialogDescription>
              填写以下字段来指导AI写作本章内容。留空的字段将不会被注入提示词。
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 overflow-y-auto max-h-[75vh] pr-2 pb-2">
            {composerAutoLoaded ? (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300">
                {composerAutoLoaded}
              </div>
            ) : null}
            {(composerProgress.length > 0 || composerContextPreview.length > 0 || composerPromptPreview.trim()) ? (
              <div className="space-y-3 rounded-md border border-sky-200 bg-sky-50/70 p-3 text-xs text-sky-800 dark:border-sky-900 dark:bg-sky-950/20 dark:text-sky-200">
                <div>
                  <div className="font-medium">发送进度</div>
                  <div className="mt-1 space-y-1">
                    {composerProgress.map((item, index) => (
                      <div key={`${item}-${index}`}>- {item}</div>
                    ))}
                  </div>
                </div>
                {composerContextPreview.length > 0 ? (
                  <div>
                    <div className="font-medium">本次调取内容</div>
                    <div className="mt-1 space-y-1">
                      {composerContextPreview.map((item, index) => (
                        <div key={`${item}-${index}`}>- {item}</div>
                      ))}
                    </div>
                  </div>
                ) : null}
                {composerPromptPreview.trim() ? (
                  <div>
                    <div className="font-medium">本次发送提示词预览</div>
                    <div className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap rounded border border-sky-200 bg-background/70 p-2 text-[11px] dark:border-sky-900">
                      {composerPromptPreview}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="wg-chap-num">章节号</Label>
                <Input
                  id="wg-chap-num"
                  placeholder="如：12"
                  value={composerChapterNumber}
                  onChange={(e) => setComposerChapterNumber(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wg-chap-title">章节标题</Label>
                <Input
                  id="wg-chap-title"
                  placeholder="如：暗流涌动"
                  value={composerChapterTitle}
                  onChange={(e) => setComposerChapterTitle(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-story-goal">故事目标</Label>
              <Input
                id="wg-story-goal"
                placeholder="本章需要达成的叙事目标，如：揭示B角色的真实身份"
                value={composerStoryGoal}
                onChange={(e) => setComposerStoryGoal(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-perspective-char">视角人物</Label>
              <Input
                id="wg-perspective-char"
                placeholder="本章以谁的视角展开叙事"
                value={composerPerspectiveChar}
                onChange={(e) => setComposerPerspectiveChar(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-include-elements">需要包含的元素（写作约束）</Label>
              <Textarea
                id="wg-include-elements"
                placeholder="本章必须包含的情节元素或写作要求，每行一个"
                rows={2}
                value={composerIncludeElements}
                onChange={(e) => setComposerIncludeElements(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-exclude-elements">禁止出现 / 禁止偏离（写作警戒线）</Label>
              <Textarea
                id="wg-exclude-elements"
                placeholder="本章不得出现的内容或不得偏离的方向，每行一个"
                rows={2}
                value={composerExcludeElements}
                onChange={(e) => setComposerExcludeElements(e.target.value)}
              />
            </div>
            {(composerCharacterSetting || composerOrgSetting || composerPowerSetting || composerForeshadowSetting || composerLocationSetting) ? (
              <div className="space-y-3 rounded-md border border-emerald-500/20 bg-emerald-500/5 p-3">
                <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">以下设定资料已自动载入（可手动编辑）：</p>
                {composerCharacterSetting ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="wg-char-setting" className="text-xs">人物设定</Label>
                    <Textarea
                      id="wg-char-setting"
                      rows={3}
                      className="text-xs"
                      value={composerCharacterSetting}
                      onChange={(e) => setComposerCharacterSetting(e.target.value)}
                    />
                  </div>
                ) : null}
                {composerOrgSetting ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="wg-org-setting" className="text-xs">组织势力设定</Label>
                    <Textarea
                      id="wg-org-setting"
                      rows={3}
                      className="text-xs"
                      value={composerOrgSetting}
                      onChange={(e) => setComposerOrgSetting(e.target.value)}
                    />
                  </div>
                ) : null}
                {composerPowerSetting ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="wg-power-setting" className="text-xs">金手指与能力体系</Label>
                    <Textarea
                      id="wg-power-setting"
                      rows={3}
                      className="text-xs"
                      value={composerPowerSetting}
                      onChange={(e) => setComposerPowerSetting(e.target.value)}
                    />
                  </div>
                ) : null}
                {composerForeshadowSetting ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="wg-foreshadow-setting" className="text-xs">伏笔计划</Label>
                    <Textarea
                      id="wg-foreshadow-setting"
                      rows={3}
                      className="text-xs"
                      value={composerForeshadowSetting}
                      onChange={(e) => setComposerForeshadowSetting(e.target.value)}
                    />
                  </div>
                ) : null}
                {composerLocationSetting ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="wg-location-setting" className="text-xs">地点设定</Label>
                    <Textarea
                      id="wg-location-setting"
                      rows={3}
                      className="text-xs"
                      value={composerLocationSetting}
                      onChange={(e) => setComposerLocationSetting(e.target.value)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="wg-style-req">风格要求</Label>
              <Input
                id="wg-style-req"
                placeholder="如：对白要简洁有力，环境描写需渲染紧张氛围"
                value={composerStyleReq}
                onChange={(e) => setComposerStyleReq(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-mod-req">修改需求/附加指令</Label>
              <Textarea
                id="wg-mod-req"
                placeholder="针对本章的特殊修改要求或附加写作需求"
                rows={2}
                value={composerModificationReq}
                onChange={(e) => setComposerModificationReq(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wg-composer-outline">章节大纲（文本参考）</Label>
              <Textarea
                id="wg-composer-outline"
                placeholder="直接粘贴或编写本章的大纲内容"
                rows={6}
                value={composerOutline}
                onChange={(e) => setComposerOutline(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="ghost" size="sm" onClick={() => setShowChapterComposer(false)}>
              取消
            </Button>
            <TooltipProvider delay={200}>
              <Tooltip>
                <TooltipTrigger>
                  <Button onClick={handleChapterComposerSend} disabled={!composerChapterNumber.trim() && !composerChapterTitle.trim() && !composerOutline.trim()}>
                    {composerSending ? "正在发送..." : "发起AI写作"}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>将以上要求组织为提示词，发送到当前AI会话</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
