export interface ChatEditTarget {
  chapterNumbers: number[]
  mode: "single" | "batch"
}

export interface ParsedChapterEditFile {
  chapterNumber: number
  content: string
}

export function isChatEditRequest(userRequest: string): boolean {
  const compact = userRequest.replace(/\s+/g, "")
  return /修改|润色|重写|改写|优化/.test(compact)
}

export function resolveChatEditTarget(input: {
  userRequest: string
  selectedChapterNumber: number | null
}): { ok: true; target: ChatEditTarget } | { ok: false; message: string } {
  const compact = input.userRequest.replace(/\s+/g, "")
  const selected = input.selectedChapterNumber

  const explicitChapterMatch = compact.match(/第(\d+)章/)
  if (explicitChapterMatch?.[1]) {
    const chapterNumber = Number.parseInt(explicitChapterMatch[1], 10)
    return {
      ok: true,
      target: {
        chapterNumbers: [chapterNumber],
        mode: "single",
      },
    }
  }

  if (/第?一章/.test(compact)) {
    return {
      ok: true,
      target: {
        chapterNumbers: [1],
        mode: "single",
      },
    }
  }

  if (/前10章|前十章/.test(compact)) {
    if (!selected) {
      return { ok: false, message: "请先选择要修改的章节。" }
    }
    const start = Math.max(1, selected - 9)
    return {
      ok: true,
      target: {
        chapterNumbers: Array.from({ length: selected - start + 1 }, (_, index) => start + index),
        mode: "batch",
      },
    }
  }

  if (/这章|这一章|当前章节|修改/.test(compact)) {
    if (!selected) {
      return { ok: false, message: "请先选择要修改的章节。" }
    }
    return {
      ok: true,
      target: {
        chapterNumbers: [selected],
        mode: "single",
      },
    }
  }

  if (!selected) {
    return { ok: false, message: "请先选择要修改的章节。" }
  }

  return {
    ok: true,
    target: {
      chapterNumbers: [selected],
      mode: "single",
    },
  }
}

export function parseStructuredChapterEdits(content: string): Map<number, string> {
  const normalized = content.replace(/\r\n?/g, "\n").trim()
  const sections = normalized.split(/(?=【第\d+章】)/g).map((section) => section.trim()).filter(Boolean)
  const result = new Map<number, string>()

  for (const section of sections) {
    const match = section.match(/^【第(\d+)章】\n?([\s\S]*)$/)
    if (!match?.[1]) continue
    const chapterNumber = Number.parseInt(match[1], 10)
    const body = (match[2] ?? "").trim()
    if (!body) continue
    result.set(chapterNumber, body)
  }

  return result
}

export function validateStructuredChapterEditResult(input: {
  content: string
  targetChapterNumbers: number[]
}): { ok: true; files: ParsedChapterEditFile[] } | { ok: false; message: string } {
  const parsed = parseStructuredChapterEdits(input.content)
  if (parsed.size !== input.targetChapterNumbers.length) {
    return {
      ok: false,
      message: "修改结果章节数量与目标章节数量不一致，已停止写回。",
    }
  }

  const files: ParsedChapterEditFile[] = []
  for (const chapterNumber of input.targetChapterNumbers) {
    const content = parsed.get(chapterNumber)?.trim()
    if (!content) {
      return {
        ok: false,
        message: `第${chapterNumber}章缺少修改结果，已停止写回。`,
      }
    }
    files.push({ chapterNumber, content })
  }

  return { ok: true, files }
}

// ── 改章节时的检索关键词抽取（A2）──────────────────────────────────────
// 用途：让 deep-edit / standard-edit 检索时不只靠用户原话，
// 把指令里显式提及的"实体名"（书名号/引号包裹物）和"明显的关键名词"
// 一并塞到 searchWiki 的 query 里，提升资料页召回相关性。
// 纯函数、确定式、零额外模型调用。

const EDIT_STOPWORDS = new Set<string>([
  "这", "那", "他", "她", "它", "们", "的", "了", "是", "在", "和", "与", "或",
  "把", "被", "对", "向", "给", "从", "到", "于", "为", "以", "及", "也", "都",
  "就", "还", "又", "再", "已", "将", "正", "才", "只", "才", "便", "而", "且",
  "但", "若", "如", "因", "故", "所", "之", "其", "此", "彼", "吾", "尔", "汝",
  "一", "二", "三", "一个", "一些", "一下", "一点", "这个", "那个", "这些", "那些",
  "什么", "怎么", "为什么", "哪里", "哪儿", "哪个", "如何", "请", "麻烦", "帮我",
  "请帮我", "帮忙", "一下", "稍微", "稍",
  "修改", "润色", "重写", "改写", "优化", "调整", "整章", "全章", "本章",
  "当前章", "这章", "那章", "里面", "中间", "开头", "结尾",
  "前面", "后面", "刚才", "刚刚", "现在", "以后", "之前", "之后", "里的", "的这",
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "are",
  "was", "were", "be", "been", "do", "does", "did", "this", "that", "these", "those",
])

function uniqKeepOrder(arr: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of arr) {
    const k = s.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

export function extractEditSearchKeywords(userRequest: string): string[] {
  if (!userRequest || !userRequest.trim()) return []
  const keywords: string[] = []

  // 1) 显式实体名：《...》、「...」、"..."、"..."、'...'、'...'
  const entityPatterns = [
    /《([^《》\n]{1,50})》/g,
    /「([^「」\n]{1,50})」/g,
    /『([^『』\n]{1,50})』/g,
    /"([^""\n]{1,50})"/g,
    /"([^""\n]{1,50})"/g,
    /'([^''\n]{1,50})'/g,
    /'([^''\n]{1,50})'/g,
  ]
  for (const re of entityPatterns) {
    for (const m of userRequest.matchAll(re)) {
      const name = m[1].trim()
      if (name.length >= 2 && !EDIT_STOPWORDS.has(name)) keywords.push(name)
    }
  }

  // 2) 中文连续 2~10 字的"词块"（粗粒度，不依赖分词器）
  //    先按停用词集合切分，再保留长度 ≥2 的非停用词段。
  //    避开纯数字、纯标点。
  const stopwordAlt = [...EDIT_STOPWORDS]
    .filter((w) => /^[\u4e00-\u9fff]+$/.test(w) && w.length >= 2)
    .sort((a, b) => b.length - a.length)
  const cjkChunksRaw = userRequest.match(/[\u4e00-\u9fff]{2,30}/g) ?? []
  for (const chunk of cjkChunksRaw) {
    if (/^[，。！？、；：…—（）()【】\[\]{}]+$/.test(chunk)) continue
    if (EDIT_STOPWORDS.has(chunk)) continue
    // 用停用词做内切分：如"请帮我稍微修改一下这章" → 按"请帮我"/"稍微"/"一下"/"这章"切
    let segments: string[] = [chunk]
    for (const sw of stopwordAlt) {
      const next: string[] = []
      for (const seg of segments) {
        if (EDIT_STOPWORDS.has(seg) || seg.length < 2) {
          next.push(seg)
          continue
        }
        const parts = seg.split(sw)
        for (const p of parts) next.push(p)
      }
      segments = next
    }
    const kept = segments
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && !EDIT_STOPWORDS.has(s) && /^[\u4e00-\u9fff]+$/.test(s))
    for (const k of kept) keywords.push(k)
    // 注：若 chunk 完全由停用词构成（如"请帮我稍微修改一下这章"），
    // kept 为空 —— 此时不应回退 push 整个 chunk，否则停用词过滤失效。
    // 仅当 chunk 本身没有被切分（segments.length === 1 且 equals chunk）
    // 且非停用词时才保留整块（这种情况 kept 已包含它）。
  }

  // 3) 长度 ≥3 的英文/数字词
  const latin = userRequest.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? []
  for (const w of latin) {
    if (EDIT_STOPWORDS.has(w.toLowerCase())) continue
    keywords.push(w)
  }

  // 去重并截断（避免 query 过长）
  return uniqKeepOrder(keywords).slice(0, 15)
}

/**
 * 把用户原话 + 抽取的关键词合成一条 searchWiki 用的 query。
 * 形如："用户原话 | 关键词1 关键词2 ..."。
 * 即使抽取为空，也原样返回用户原话，绝不退化到空 query。
 */
export function buildEditSearchQuery(userRequest: string): string {
  const kws = extractEditSearchKeywords(userRequest)
  const base = userRequest.trim()
  if (kws.length === 0) return base
  return `${base} | ${kws.join(" ")}`
}
