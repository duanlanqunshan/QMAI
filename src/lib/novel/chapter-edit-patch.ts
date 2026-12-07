export interface ChapterEditPatch {
  chapterNumber: number
  search: string
  replacement: string
}

/**
 * parseChapterEditPatches 的容错解析结果。
 *
 * - patches：所有**已完整闭合**的 SEARCH/REPLACE 块。
 *   截断残块（最后一块只有 `<<<<<<< SEARCH` 或写到 `=======` 但未到 `>>>>>>> REPLACE`）
 *   会被安全地忽略，前面的有效块照常应用——避免模型在 token 用尽时整次写回被吞掉。
 *
 * - truncated：true 表示模型输出末尾存在未闭合的 SEARCH/REPLACE 块，
 *   通常是 max_tokens 截断或流式中断所致。调用方据此可透出告警/UI 提示，
 *   但**不应**因此丢弃已生成的有效补丁。
 *
 * 该函数**永不抛出** 格式不完整 错误。解析遇到结构异常一律降级为
 * 「能提多少提多少、剩下标记为 truncated」。
 */
export interface ParsedChapterEditPatches {
  patches: ChapterEditPatch[]
  truncated: boolean
  /** true 表示标准格式没解析出补丁、靠宽松容错拿到——调用方据此走「合成全文供确认」而非自动写回。 */
  loose: boolean
}

/**
 * 容错解析畸形 SEARCH/REPLACE 块。按「【第N章】」切块，逐块识别：
 *  - SEARCH 标记（允许同行内容或标记后空行）
 *  - 可选的 ======= 分隔符（前后空行/全角空格缩进）
 *  - REPLACE 闭合（裸 REPLACE 或 >>>>>>> REPLACE 均可）
 * 只在标准解析拿不到任何补丁时调用；例子见上方注释。
 */
function parseLooseEditPatches(normalized: string): ChapterEditPatch[] {
  const patches: ChapterEditPatch[] = []
  const chapterRe = /【第(\d+)章】/g
  const chapters = [...normalized.matchAll(chapterRe)]
  for (let i = 0; i < chapters.length; i += 1) {
    const current = chapters[i]!
    const start = (current.index ?? 0) + current[0].length
    const end = i + 1 < chapters.length ? chapters[i + 1]!.index ?? normalized.length : normalized.length
    const chunk = normalized.slice(start, end)

    const searchMark = /<<<<<<<[ \t]*SEARCH[ \t]*/i.exec(chunk)
    if (!searchMark) continue
    // 先去掉末尾闭合标记（裸 REPLACE 或 >>>>>>> REPLACE，允许前有空行/缩进）
    const body = chunk
      .slice((searchMark.index ?? 0) + searchMark[0].length)
      .replace(/[\s]*(?:>>>>>>>[\t ]*)?REPLACE[\s]*$/, "")

    let searchPart = body
    let replacementPart = ""
    const sepPos = body.search(/\n[ \t]*=======[ \t]*\n/)
    if (sepPos >= 0) {
      // 有 ======= 分隔符：前后依次为 search / replacement
      searchPart = body.slice(0, sepPos)
      replacementPart = body.slice(sepPos).replace(/^\n[ \t]*=======[ \t]*\n/, "")
    } else {
      // 无分隔符：按换行切行，第一行 search、其余为 replacement
      const parts = body.split("\n").map((part) => part.trim()).filter(Boolean)
      if (parts.length < 2) continue
      searchPart = parts[0]!
      replacementPart = parts.slice(1).join("\n")
    }

    const search = searchPart.trim()
    const replacement = replacementPart.trim()
    if (!search || !replacement || /(?:<<<<<<<|=======|>>>>>>>)/.test(replacement)) continue
    patches.push({ chapterNumber: Number.parseInt(current[1]!, 10), search, replacement })
  }
  return patches
}

export function parseChapterEditPatches(content: string): ParsedChapterEditPatches {
  const normalized = content.replace(/\r\n?/g, "\n")
  const blockPattern = /【第(\d+)章】\s*\n<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g
  const patches: ChapterEditPatch[] = []
  let match: RegExpExecArray | null

  while ((match = blockPattern.exec(normalized)) !== null) {
    patches.push({
      chapterNumber: Number.parseInt(match[1], 10),
      search: match[2],
      replacement: match[3],
    })
  }

  const blockStartCount = (normalized.match(/<<<<<<< SEARCH/g) ?? []).length
  const blockEndCount = (normalized.match(/>>>>>>> REPLACE/g) ?? []).length

  // 兜底：模型输出格式不完整时按章标记切块容错解析，只在标准格式一个补丁都解析不出时启用。
  // 用户实测畸形格式（两种都覆盖）：
  //   A) <<<<<<< SEARCH“原文”他说…\n“改文”她说…\nREPLACE      （无分隔符，同行+对照行）
  //   B) <<<<<<< SEARCH\n\n　　原文\n\n=======\n\n　　改文\n\nREPLACE  （标记后空行+全角缩进+裸闭合）
  // 必须同时具备章标记、SEARCH 标记、改文与 REPLACE 闭合，避免把普通正文误判成补丁。
  if (patches.length === 0) {
    const loosePatches = parseLooseEditPatches(normalized)
    if (loosePatches.length > 0) {
      const starts = (normalized.match(/<<<<<<</g) ?? []).length
      return { patches: loosePatches, truncated: loosePatches.length !== starts, loose: true }
    }
  }

  // 开/闭标记计数不一致 = 至少有一个块未闭合 = 末尾被截断或结构异常。
  // 保留已闭合的有效块（前置的、解析器抓到的），残块忽略——不再整次否定。
  const truncated = blockStartCount !== blockEndCount || patches.length !== blockStartCount

  return { patches, truncated, loose: false }
}

export function applyChapterEditPatches(
  originalContent: string,
  patches: ChapterEditPatch[],
  chapterNumber: number,
): { ok: true; content: string } | { ok: false; message: string } {
  const lineEnding = originalContent.includes("\r\n") ? "\r\n" : "\n"
  let content = originalContent.replace(/\r\n?/g, "\n")
  const chapterPatches = patches.filter((patch) => patch.chapterNumber === chapterNumber)

  for (const [index, patch] of chapterPatches.entries()) {
    const search = patch.search.replace(/\r\n?/g, "\n")
    const replacement = patch.replacement.replace(/\r\n?/g, "\n")

    // 1) 严格逐字匹配 —— 模型若如实复刻原文就走这里
    let firstMatch = content.indexOf(search)

    // 2) 严格失败 → 容差匹配：空白折叠 + CJK 引号类折叠
    //    模型常不能逐字复刻：全/半角引号、空白/换行数量差异，一字之差即 indexOf < 0。
    //    把 search 翻译成 regex（空白 → \s+，双引号类 → 字符类），
    //    在原 content 上跑一次全局匹配。命中且唯一即在原文区间整段替换。
    if (firstMatch < 0) {
      const tolerant = findTolerantMatch(content, search)
      if (tolerant.length === 1) {
        firstMatch = tolerant[0].index
        const tolerantEnd = firstMatch + tolerant[0].length
        const before = content.slice(0, firstMatch)
        const after = content.slice(tolerantEnd)
        content = `${before}${replacement}${after}`
        continue
      }
      if (tolerant.length > 1) {
        return {
          ok: false,
          message: `第${chapterNumber}章第${index + 1}处修改匹配到多处原文，已停止写回。`,
        }
      }
      // 既不严格也不容差命中：打印诊断 + 报错
      const preview = content.slice(0, 200)
      const searchPreview = search.slice(0, 200)
      console.warn(
        `[chapter-edit-patch] 第${chapterNumber}章第${index + 1}处修改无法定位原文。` +
          `SEARCH(前200字)=${JSON.stringify(searchPreview)}；` +
          `章节内容(前200字)=${JSON.stringify(preview)}`,
      )
      return {
        ok: false,
        message: `第${chapterNumber}章第${index + 1}处修改无法定位原文，已停止写回。`,
      }
    }

    // 严格命中：保留原有「匹配到多处」护栏
    if (content.indexOf(search, firstMatch + search.length) >= 0) {
      return {
        ok: false,
        message: `第${chapterNumber}章第${index + 1}处修改匹配到多处原文，已停止写回。`,
      }
    }
    content = `${content.slice(0, firstMatch)}${replacement}${content.slice(firstMatch + search.length)}`
  }

  return { ok: true, content: content.replace(/\n/g, lineEnding) }
}

// ── 容差匹配 helper ──────────────────────────────────────────────────
// 把 search 翻译成一个「宽松」正则：
//   - 连续空白（含 \n \r \t 全角空格 U+3000 等）→ \s+（一段）
//   - 双/单引号类字符（" " ' ' 「 」 『 』 " '）→ 同一字符类
//   - 其余字符按字面意义（转义 regex 特殊字符）
// 返回 content 中所有非重叠匹配的 `{ index, length }`。
// 注意：长度是命中区间在「原 content」中的长度（regex 的 match.index + match[0].length），
// 严格命中区间的语义就是「原文这一段被整段替换」。
function findTolerantMatch(content: string, search: string): { index: number; length: number }[] {
  let pattern = ""
  let i = 0
  const chars = Array.from(search)
  while (i < chars.length) {
    const ch = chars[i]
    if (/\s/.test(ch)) {
      // 连续空白合并为 \s*（允许 0 个或多个）：
      // - 模型多打/少打空白都能匹中
      // - CJK 文本相邻非空白之间也允许 0 空白
      // multi-hit 护栏兜底误匹
      pattern += "\\s*"
      while (i < chars.length && /\s/.test(chars[i])) i++
    } else if (isQuoteChar(ch)) {
      pattern += "[\"“”‘’「」『』'']"
      i++
    } else {
      pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      i++
    }
  }
  if (!pattern) return []
  let re: RegExp
  try {
    re = new RegExp(pattern, "g")
  } catch {
    return []
  }
  const results: { index: number; length: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++
      continue
    }
    results.push({ index: m.index, length: m[0].length })
    if (results.length > 5) break // 保险：超过 5 个就不再算，反正都要报「多处」
  }
  return results
}

function isQuoteChar(ch: string): boolean {
  return "\"“”‘’「」『』'".includes(ch)
}
