import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { StreamingMessage } from "./chat-message"
import { getDeepChapterToggleButtonClass } from "./chat-panel"

function tenThinkingLines(): string {
  return Array.from({ length: 10 }, (_value, index) => `stage line ${index + 1}`).join("\n")
}

describe("chat thinking display", () => {
  it("keeps completed thinking collapsed by default while preserving the toggle affordance", () => {
    const thinking = tenThinkingLines()
    const html = renderToStaticMarkup(
      <StreamingMessage content={`<think>\n${thinking}\n</think>\n\nfinal answer`} />,
    )

    expect(html).toContain("思考过程")
    expect(html).toContain("lucide-chevron-right")
    expect(html).not.toContain("stage line 1")
    expect(html).not.toContain("stage line 10")
    expect(html).not.toContain("Thought for")
  })

  it("keeps streaming thinking content in a fixed scrollable panel", () => {
    const thinking = tenThinkingLines()
    const html = renderToStaticMarkup(<StreamingMessage content={`<think>\n${thinking}`} />)

    expect(html).toContain("stage line 1")
    expect(html).toContain("stage line 10")
    expect(html).not.toContain("h-[5lh]")
    expect(html).toContain("max-h-")
    expect(html).toContain("overflow-y-auto")
  })
})

describe("deep chapter thinking toggle style", () => {
  it("uses a clear dark selected state when deep chapter generation is enabled", () => {
    const activeClassName = getDeepChapterToggleButtonClass(true)
    const inactiveClassName = getDeepChapterToggleButtonClass(false)

    expect(activeClassName).toContain("bg-primary")
    expect(activeClassName).toContain("text-primary-foreground")
    expect(activeClassName).toContain("border-primary")
    expect(inactiveClassName).not.toContain("bg-primary")
  })
})

describe("chapter save preview sync regression", () => {
  it("routes AI chapter saves to overwrite the selected chapter whenever one is selected, else creates next chapter", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toContain('if (strategy.action === "direct_explicit_target_new")')
    expect(source).toContain('else if (strategy.action === "direct_overwrite_selected")')
    expect(source).toContain("const nextNum = await getNextChapterNumber(pp)")
    expect(source).toContain("setChapterSaveStatus(`已保存为第${nextNum}章草稿`)")
    expect(source).toContain("setChapterSaveStatus(`已更新第${strategy.targetChapterNumber}章内容`)")
    // 新设计：不再用 body 长度 gate 章节回写——只要选中了一个有效章节就回写。
    // 检测「当前选中章节是否已有正文」的 body 长度判断必须从 chat-panel.tsx 里消失，
    // 否则会重新出现「占位章节被判无正文 → 走 next_chapter 新建下一章」的回归。
    expect(source).not.toContain("body.length > 20")
  })

  it("no longer uses the pending chapter save dialog flow", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).not.toContain("pendingChapterSaveDialog")
    expect(source).not.toContain("applyPendingChapterSave")
    expect(source).not.toContain("保存到章节后面")
  })
})

describe("deep chapter unfinished continuation action", () => {
  it("shows a continuation button and explanation for failed deep chapter thinking", () => {
    const source = readFileSync(resolve(__dirname, "chat-message.tsx"), "utf8")

    expect(source).toContain("onContinueUnfinished")
    expect(source).toContain("继续未完成")
    expect(source).toContain("节省 token")
    expect(source).toContain("canContinueUnfinishedDeepChapter")
  })

  it("wires the continuation action through chat panel without rerunning regenerate", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toContain("handleContinueUnfinished")
    expect(source).toContain("buildContinueUnfinishedDeepChapterPrompt")
    expect(source).toContain("appendContinueUnfinishedDeepChapterContext")
    expect(source).toContain("extractContinueUnfinishedDeepChapterContext")
    expect(source).toContain("contextPackToPrompt")
    expect(source).toContain('addMessage("user", "继续未完成")')
    expect(source).toContain("resolveNovelModel")
    expect(source).toContain("onContinueUnfinished={isLastAssistant ? () => handleContinueUnfinished(msg) : undefined}")
  })

  it("keeps the ai chat footer labels as readable Chinese text", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toContain("写章节")
    expect(source).toContain("改章节")
    expect(source).toContain("标准")
    expect(source).toContain("深度")
    expect(source).toContain("使用章纲")
    expect(source).toContain("AI会话模型")
    expect(source).toContain("跟随当前主模型")
  })

  it("auto-loads chapter outline content via readChapterOutlineContent when 章纲写作 composer opens", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    // 改为通过 readChapterOutlineContent(project.path, chapterNumber) 而不是 readFile(selectedFile)
    expect(source).toContain("readChapterOutlineContent")
    // 打开弹窗和章号变化时都会自动重载细纲
    expect(source).toMatch(/handleOpenChapterComposer[\s\S]*readChapterOutlineContent\(project\.path, detectedChapterNumber\)/)
    expect(source).toMatch(/composerChapterNumber[\s\S]*readChapterOutlineContent\(project\.path, parsedChapterNumber\)/)
  })
})

describe("chat edit mode write-back safety", () => {
  it("asks for user confirmation before writing AI chapter edits back to disk", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    // 确认弹窗的 Promise resolver 模式（参照 requestSoulDialog）
    expect(source).toContain("requestChapterEditConfirm")
    // 取消写回路径必须存在，且不调用 writeFile
    expect(source).toContain("已取消写回")
    // 写回前必须先确认
    expect(source).toMatch(/requestChapterEditConfirm[\s\S]*writeFile/)
  })

  it("standard-edit runs as a conversational reply with context pack, retrieval refs and without touching the original file", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    // 改章节 + 标准：模型只输出要求修改的片段，不整章重写、不写回原文件
    expect(source).toContain("请基于用户指定的修改内容、参考资料和参考原文，只输出用户要求修改的那部分修改后的文字")
    // 抑制思考型模型 CoT 失控：明令不要在大脑里逐字比对整章
    expect(source).toContain("不要在大脑里逐字比对整章原文，不要输出推理过程")
    // 章节原文按 PAGE_BUDGET 50% 预算做尾部截断
    expect(source).toMatch(/chapterBudget = Math\.max\(2048, Math\.floor\(PAGE_BUDGET \* 0\.5\)\)/)
    expect(source).toContain('【第${item.chapterNumber}章原文·已截断】')
    // 走完整上下文增强（buildContextPack + contextPackToPromptWithReport）。
    // 2026-10 材料报告改造后改用带报告的版本，本断言同步更新（行为已核实：
    // chat-panel.tsx 中 contextPackPrompt 确实进入改章节 prompt）。
    expect(source).toMatch(/buildContextPack\(pp, text, primaryChapNum\)[\s\S]*contextPackToPromptWithReport\(contextPack\)/)
    // 材料报告条目必须来自 contextResult.items（而非凭空编造）
    expect(source).toMatch(/contextPackToPromptWithReport\(contextPack\)[\s\S]{0,600}contextResult\.items\.map/)
    // 复用写章节检索流程（Phase 1/2/3）收集参考资料页面清单作为 editRefs
    expect(source).toMatch(/editRefs: \{ title: string; path: string \}\[\][\s\S]*?searchWiki\(pp, text[\s\S]*?getRelatedNodes\([\s\S]*?editRefs\.push\(\{ title, path: getRelativePath\(filePath, pp\) \}\)/)
    // 累加模型输出并通过 finalizeStream 把命中资料页存到消息 references
    // 断言一：(accumulated || "未生成修改内容。") 必须在源码中存在
    expect(source).toContain(`(accumulated || "未生成修改内容。")`)
    // 断言二：standard-edit 分支的 finalizeStream 把 editRefs 作为第二个参数传（与 "未生成修改内容。" 同一调用）
    expect(source).toMatch(/\(accumulated \|\| "未生成修改内容。"\)[\s\S]{0,200}?,\s*editRefs,?\s*\)/)
    // standard-edit 分支提前 return，不进入 validateChapterEdit / 写盘
    expect(source).toMatch(/accumulated \|\| "未生成修改内容。"[\s\S]*?return/)
  })

  it("cancels a pending chapter confirmation when generation is stopped", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toMatch(/const handleStop[\s\S]*closeChapterEditConfirm\(false\)/)
  })

  it("rechecks each chapter from disk before backup and write-back", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toMatch(/readFile\(item\.chapterPath\)[\s\S]*validateChapterWriteBaseline[\s\S]*backupChapterFile[\s\S]*writeFile/)
  })

  it("allows deep multi-chapter editing to write only chapters that received patches", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toContain("const chaptersToPlan = chapterWorkflow === \"deep-edit\"")
    expect(source).toContain("validatedEdits.files.some((edit) => edit.chapterNumber === chapter.chapterNumber)")
  })

  it("never opens the chapter confirmation dialog with an empty write plan", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toMatch(/plannedWrites\.length === 0[\s\S]*?return[\s\S]*?requestChapterEditConfirm/)
  })
})

describe("deep chapter mode persists per project", () => {
  it("deepChapterEnabled reads from wiki-store novelConfig rather than local useState", () => {
    const source = readFileSync(resolve(__dirname, "chat-panel.tsx"), "utf8")

    expect(source).toContain("s.novelConfig.deepChapterEnabled")
    expect(source).not.toMatch(/const \[deepChapterEnabled[\s\S]*?= useState/)
  })

  it("wiki-store NovelConfig exposes deepChapterEnabled with default true", () => {
    const source = readFileSync(resolve(__dirname, "../../stores/wiki-store.ts"), "utf8")

    expect(source).toMatch(/deepChapterEnabled:\s*boolean/)
    expect(source).toMatch(/deepChapterEnabled:\s*true/)
  })

  it("project-store normalizeNovelConfig fills deepChapterEnabled for legacy projects", () => {
    const source = readFileSync(resolve(__dirname, "../../lib/project-store.ts"), "utf8")

    expect(source).toMatch(/deepChapterEnabled:\s*config\.deepChapterEnabled \?\? DEFAULT_NOVEL_CONFIG\.deepChapterEnabled/)
  })

  it("chapter confirm dialog footer centers buttons to avoid overlap with resize handle", () => {
    const source = readFileSync(resolve(__dirname, "chapter-edit-confirm-dialog.tsx"), "utf8")

    expect(source).toMatch(/DialogFooter[^>]*sm:justify-center/)
  })
})
