import { parseAgentResponse } from "@/lib/novel/agent-parser"
import { cleanGeneratedChapterContentForSave } from "@/lib/novel/chapter-content-cleanup"

function stripHiddenAssistantBlocks(content: string): string {
  return content
    .replace(/<!--.*?-->/gs, "")
    .replace(/<think(?:ing)?>\s*[\s\S]*?<\/think(?:ing)?>\s*/gi, "")
    .replace(/<think(?:ing)?>\s*[\s\S]*$/gi, "")
    .trim()
}

function isChapterEditPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()
  return normalized.startsWith("wiki/chapters/") && normalized.endsWith(".md")
}

export function getCopyableAssistantContent(content: string): string {
  const parsed = parseAgentResponse(content)
  const chapterEditReplacements = parsed.edits
    .filter((edit) => isChapterEditPath(edit.filePath) && edit.replace.trim())
    .map((edit) => cleanGeneratedChapterContentForSave(edit.replace).trim())
    .filter(Boolean)

  if (chapterEditReplacements.length > 0) {
    return chapterEditReplacements.join("\n\n").trim()
  }

  return stripHiddenAssistantBlocks(parsed.textContent || content)
}

/**
 * 整章重写降级路径专用：从聊天消息中截取 `# 第N章 标题` 开头的纯章节正文。
 *
 * 触发场景：chat-panel 的 rewriteMode 分支把 `AI 判定需要整章重写...写入：\n\n# 第N章 标题\n\n正文`
 * 整体写入 message.content。用户点"保存为章节"时回调只能拿到 message.content，
 * 需要**在保存前**剥掉引导语，保留以 `# 第N章` 开头的完整章节正文（含细纲标题）。
 *
 * 识别规则：在原始文本中找到第一个匹配 `^#{1,6}\s*第\s*\d+\s*章` 的行，
 * 截取从该行起的所有内容；找不到则返回 null（让调用方回退到 legacy 路径）。
 */
export function extractChapterRewriteContent(content: string): string | null {
  // 必须先剥掉 <think>…</think> 思考块与 HTML 注释：深度生成的消息里，写作任务书 /
  // 各阶段思考内容都包在 <think> 块中，且其中常含 "# 第N章" 之类的章节标题行。
  // 若直接在原始文本上找首行 "# 第N章"，会把截取起点落在 <think> 块内部，
  // 导致思考块残片（含写作任务书）被当作正文保存（回归问题）。
  // 这里先剥离隐藏块，只在真实正文里定位章节标题。
  const stripped = stripHiddenAssistantBlocks(content)
  const lines = stripped.replace(/\r\n?/g, "\n").split("\n")
  const titleLineIndex = lines.findIndex((line) =>
    /^#{1,6}\s*第\s*\d+\s*章/.test(line.trim()),
  )
  if (titleLineIndex < 0) return null
  return lines.slice(titleLineIndex).join("\n").trim()
}

/**
 * 从 AI 生成的章节文本里提取「章节名称」（不含章号）。
 *
 * 只认第一个 `# 第N章 名称` 标题行，取章号之后的文本作为名称；
 * 若标题行只有章号（如 `# 第3章`）或整段无标题，返回 null。
 *
 * 安全约束（避免回归）：必须先剥掉 `<think>` / HTML 注释等隐藏思考块，
 * 否则深度生成消息里「写作任务书 / 章节人物书」等思考内容若含 `# 第N章`
 * 字样，会被误当成标题起点。本函数只读取真实正文里的标题行，且只返回该行
 * 章号之后的文本，**绝不会把思考过程带进章节名称**。
 */
export function extractChapterTitle(content: string): string | null {
  const stripped = stripHiddenAssistantBlocks(content)
  const lines = stripped.replace(/\r\n?/g, "\n").split("\n")
  const titleLineIndex = lines.findIndex((line) =>
    /^#{1,6}\s*第\s*\d+\s*章/.test(line.trim()),
  )
  if (titleLineIndex < 0) return null
  const title = lines[titleLineIndex]
    .trim()
    .replace(/^#{1,6}\s*第\s*\d+\s*章\s*/, "")
    .replace(/^[\s：:、-]+/, "")
    .trim()
  return title.length > 0 ? title : null
}

/**
 * 把 AI 回复拆成「正文」与末尾的「创作依据说明」段。
 *
 * 写作类任务里模型常在正文结尾追加一段 `创作依据说明：本章依据…写作，并遵循…`
 * 的元说明（模型自发行为，非应用拼接）。产品要求（2026-11-02）：说明可以展示，
 * 但要与正文视觉区分；保存进章节库时必须剥离，不能混进正文。
 *
 * 识别规则：取**最后一行**以「创作依据说明」开头的行（说明一定在结尾；取最后一
 * 个匹配可避免正文对白里偶现同词导致误截），从该行起到消息结束整段视为说明；
 * 紧邻其前的 `---` 分隔线与空行归入说明侧，正文尾部保持干净。
 */
export function splitCreativeBasisNote(content: string): { prose: string; note: string | null } {
  const normalized = content.replace(/\r\n?/g, "\n")
  let marker = -1
  for (const match of normalized.matchAll(/^创作依据说明\s*[：:]/gm)) {
    marker = match.index
  }
  if (marker < 0) return { prose: normalized.trim(), note: null }
  const prose = normalized.slice(0, marker).replace(/\n+---\s*$/, "").replace(/\n+$/, "").trim()
  const note = normalized.slice(marker).trim()
  return { prose, note: note || null }
}
