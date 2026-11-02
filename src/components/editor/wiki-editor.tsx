import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect } from "react"
import { Editor, rootCtx, defaultValueCtx } from "@milkdown/kit/core"
import { commonmark } from "@milkdown/kit/preset/commonmark"
import { gfm } from "@milkdown/kit/preset/gfm"
import { history } from "@milkdown/kit/plugin/history"
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener"
import { math } from "@milkdown/plugin-math"
import { nord } from "@milkdown/theme-nord"
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react"
import "@milkdown/theme-nord/style.css"
import "katex/dist/katex.min.css"
import { Pencil, Eye } from "lucide-react"
import { parseFrontmatter } from "@/lib/frontmatter"
import { FrontmatterPanel } from "@/components/editor/frontmatter-panel"
import { WikiReader } from "@/components/editor/wiki-reader"
import {
  splitChapterHeading,
  type ChapterBodySelection,
  type ChapterSelectionAction,
} from "@/lib/chapter-selection"
import type { PendingEditorHighlight } from "@/stores/wiki-store"

interface WikiEditorInnerProps {
  content: string
  onSave: (markdown: string) => void
}

interface WritingTextareaProps {
  content: string
  onSave: (markdown: string) => void
  autoFocus?: boolean
  onSelectionAction?: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  manualSave?: boolean
  onFlushed?: (markdown: string) => void
  registerFlush?: (flush: (() => void) | null) => void
  onDirtyChange?: (dirty: boolean) => void
}

interface FloatingToolbarPosition {
  top: number
  left: number
}

function WritingTextarea({
  content,
  onSave,
  autoFocus = false,
  onSelectionAction,
  highlightRequest,
  onHighlightHandled,
  manualSave = false,
  onFlushed,
  registerFlush,
  onDirtyChange,
}: WritingTextareaProps) {
  const initial = useMemo(() => splitChapterHeading(content), [content])
  const [heading, setHeading] = useState(initial.heading)
  const [value, setValue] = useState(initial.body)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const previousBodyRef = useRef(initial.body)
  const lastSavedBodyRef = useRef(initial.body)
  const [selection, setSelection] = useState<ChapterBodySelection | null>(null)
  const [toolbarPosition, setToolbarPosition] = useState<FloatingToolbarPosition | null>(null)

  const savedScrollTopRef = useRef<number | null>(null)
  const savedScrollLeftRef = useRef<number | null>(null)
  // 记录上一次内容长度,用于判断"整章大幅替换"(如从聊天面板保存远长于旧内容的新章)。
  // 用首屏 body 长度初始化,避免挂载时因 textarea 聚焦导致被动 effect 提前返回、
  // 基线未初始化而漏判替换。
  const prevContentLenRef = useRef(initial.body.length)
  // 标记需要进行"滚动到底部"重置(整章大幅替换时)
  const pendingScrollResetRef = useRef(false)
  // 标记本次挂载是否已执行过首次"聚焦+光标置末"，避免后续 value 变化重复触发
  const initialFocusDoneRef = useRef(false)

  const resize = useMemo(
    () => () => {
      const el = textareaRef.current
      if (!el) return
      // 不把真实编辑框设为 auto/0：临时塌缩会夹紧外层 scrollTop，
      // 高度恢复后 WebView2 又把 caret 滚到视窗底部，造成删句时跳页。
      const style = window.getComputedStyle(el)
      const mirror = document.createElement("textarea")
      const mirroredStyles = [
        "boxSizing", "width", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
        "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontFamily", "fontSize", "fontStyle",
        "fontWeight", "fontStretch", "fontVariant", "fontFeatureSettings", "fontVariationSettings",
        "fontKerning", "fontOpticalSizing", "lineHeight", "letterSpacing", "wordSpacing", "textIndent",
        "textTransform", "textAlign", "direction", "whiteSpace", "wordBreak", "overflowWrap", "tabSize",
      ] as const
      for (const key of mirroredStyles) {
        mirror.style[key] = style[key]
      }
      Object.assign(mirror.style, {
        position: "fixed",
        left: "-9999px",
        top: "0",
        height: "0",
        minHeight: "0",
        maxHeight: "none",
        visibility: "hidden",
        pointerEvents: "none",
        overflow: "hidden",
      })
      mirror.setAttribute("aria-hidden", "true")
      mirror.tabIndex = -1
      mirror.readOnly = true
      mirror.wrap = el.wrap
      mirror.value = el.value
      document.body.appendChild(mirror)
      try {
        const height = `${mirror.scrollHeight}px`
        if (el.style.height !== height) el.style.height = height
      } finally {
        mirror.remove()
      }
      // 不恢复旧滚动位置或选区，保留正常的 caret 跟随和用户主动滚动。
    },
    [],
  )

  const notifyDirty = useCallback((dirty: boolean) => {
    onDirtyChange?.(dirty)
  }, [onDirtyChange])

  const flushNow = useCallback(() => {
    const current = textareaRef.current?.value ?? value
    const h = heading
    const markdown = h ? `# ${h}\n\n${current}` : current
    // 保存后两个 ref 都同步到本地最新值，dirty 清空，允许后续外部 content 正常同步
    previousBodyRef.current = current
    lastSavedBodyRef.current = current
    notifyDirty(false)
    if (manualSave) {
      onFlushed?.(markdown)
    } else {
      onSave(markdown)
    }
  }, [heading, value, manualSave, onFlushed, onSave, notifyDirty])

  useEffect(() => {
    registerFlush?.(flushNow)
    return () => registerFlush?.(null)
  }, [flushNow, registerFlush])

  useEffect(() => {
    // 如果用户当前正在 textarea 中打字，绝对不要用外部 content 覆盖本地状态，
    // 这样可以彻底防止打字时光标跳位或内容被重置。
    if (document.activeElement === textareaRef.current) {
      return
    }

    const { heading: h, body: b } = splitChapterHeading(content)
    const hasUnsavedLocalEdits = manualSave && previousBodyRef.current !== lastSavedBodyRef.current
    if (hasUnsavedLocalEdits) {
      previousBodyRef.current = b
      setHeading(h)
      if (manualSave) return
    }

    const el = textareaRef.current
    // 仅真正接受的外部整章替换才滚到底部。本地手动保存的回写与
    // 编辑框中的正文一致，不能把重置标记留到用户下一次输入时执行。
    const prevLen = prevContentLenRef.current
    const isBigReplacement =
      b !== el?.value &&
      prevLen > 0 &&
      Math.abs(b.length - prevLen) > Math.max(500, (b.length + prevLen) * 0.3)
    prevContentLenRef.current = b.length
    if (isBigReplacement) {
      pendingScrollResetRef.current = true
      savedScrollTopRef.current = null
      savedScrollLeftRef.current = null
    }

    if (el) {
      // 只保留滚动位置，不恢复 caret：外部内容一旦变化，旧的绝对字符索引已失效，
      // 把旧 selectionStart/End 回放到新文本正是"光标跳乱"的直接根因。
      // caret 交给浏览器/用户重新聚焦时自然落定。
      const container = el.closest(".immersive-scroll-container")
      if (container) {
        savedScrollTopRef.current = container.scrollTop
        savedScrollLeftRef.current = container.scrollLeft
      }
    }

    previousBodyRef.current = b
    lastSavedBodyRef.current = b
    notifyDirty(false)
    setHeading(h)
    setValue(b)
    setSelection(null)
    setToolbarPosition(null)
  }, [content, manualSave, notifyDirty])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return

    // 整章大幅替换(由被动 effect 标记):直接滚动到底部,让用户看到刚写入
    // 内容的结尾,新内容尾部不再被遮。小幅同步仍走下方逻辑保留滚动位置。
    if (pendingScrollResetRef.current) {
      pendingScrollResetRef.current = false
      savedScrollTopRef.current = null
      savedScrollLeftRef.current = null
      const container = el.closest(".immersive-scroll-container")
      if (container) {
        // 关键:先 resize() 把 textarea 撑到新内容的最终高度,容器 scrollHeight
        // 才正确,再滚到底部;否则会停在"尚未撑高"时的旧底部,新内容尾部仍被遮
        // (表现为末尾还差两行看不见)。
        resize()
        container.scrollTop = Number.MAX_SAFE_INTEGER
      }
      return
    }

    if (savedScrollTopRef.current !== null) {
      const scrollTop = savedScrollTopRef.current
      const scrollLeft = savedScrollLeftRef.current

      // 重置记录
      savedScrollTopRef.current = null
      savedScrollLeftRef.current = null

      // 外部内容已变化，旧 selection offset 不可复用。
      const container = el.closest(".immersive-scroll-container")
      if (container && document.activeElement !== el) {
        if (scrollTop !== null) {
          container.scrollTop = scrollTop
        }
        if (scrollLeft !== null) {
          container.scrollLeft = scrollLeft
        }
      }
    } else if (autoFocus && !initialFocusDoneRef.current && document.activeElement !== el) {
      // 仅在本次挂载首次执行一次"聚焦并光标置末"，避免用户每次输入/删除后
      // 因 value 变化触发本 effect，把光标强行跳到文末（"跳位置"根因）。
      initialFocusDoneRef.current = true
      el.focus()
      const caret = el.value.length
      el.setSelectionRange(caret, caret)
    }
  }, [value, autoFocus])

  const rebuild = useCallback((h: string, b: string) => {
    onSave(h ? `# ${h}\n\n${b}` : b)
  }, [onSave])

  useLayoutEffect(() => {
    resize()
  }, [value, resize])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    const resizeTarget = el.parentElement ?? el
    let frame: number | null = null

    const scheduleResize = () => {
      if (frame !== null) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = null
        resize()
      })
    }

    scheduleResize()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleResize)
      return () => {
        if (frame !== null) cancelAnimationFrame(frame)
        window.removeEventListener("resize", scheduleResize)
      }
    }

    const observer = new ResizeObserver(scheduleResize)
    observer.observe(resizeTarget)
    return () => {
      if (frame !== null) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [resize])

  useEffect(() => {
    const doc = document as Document & { fonts?: { ready: Promise<unknown> } }
    let cancelled = false
    if (doc.fonts?.ready) {
      doc.fonts.ready.then(() => {
        if (!cancelled) resize()
      })
    }
    const onLoad = () => resize()
    window.addEventListener("load", onLoad)
    return () => {
      cancelled = true
      window.removeEventListener("load", onLoad)
    }
  }, [resize])

  const refreshSelection = useCallback(() => {
    const el = textareaRef.current
    if (!el || !onSelectionAction) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const start = el.selectionStart
    const end = el.selectionEnd
    if (start === end) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const text = value.slice(start, end)
    if (!text.trim()) {
      setSelection(null)
      setToolbarPosition(null)
      return
    }

    const nextPosition = getTextareaSelectionToolbarPosition(el, start, end)
    setSelection({
      start,
      end,
      text,
      bodySnapshot: value,
    })
    setToolbarPosition(nextPosition)
  }, [onSelectionAction, value])

  useEffect(() => {
    if (!highlightRequest) return
    const target = highlightRequest.text.trim()
    const textarea = textareaRef.current
    if (!textarea || !target) {
      onHighlightHandled?.()
      return
    }
    const start = value.indexOf(target)
    if (start < 0) {
      onHighlightHandled?.()
      return
    }
    const end = start + target.length
    requestAnimationFrame(() => {
      textarea.focus()
      textarea.setSelectionRange(start, end)
      const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight || "32") || 32
      const scrollTop = Math.max(0, value.slice(0, start).split("\n").length * lineHeight - textarea.clientHeight / 3)
      textarea.scrollTop = scrollTop
      refreshSelection()
      onHighlightHandled?.()
    })
  }, [highlightRequest, onHighlightHandled, refreshSelection, value])

  useEffect(() => {
    if (!selection || !onSelectionAction) return
    const handleWindowChange = () => refreshSelection()
    document.addEventListener("scroll", handleWindowChange, true)
    window.addEventListener("resize", handleWindowChange)
    return () => {
      document.removeEventListener("scroll", handleWindowChange, true)
      window.removeEventListener("resize", handleWindowChange)
    }
  }, [selection, onSelectionAction, refreshSelection])

  const triggerSelectionAction = useCallback((action: ChapterSelectionAction) => {
    if (!selection || !onSelectionAction) return
    onSelectionAction(action, selection)
    setToolbarPosition(null)
  }, [selection, onSelectionAction])

  return (
    <div className="relative flex w-full flex-col">
      {selection && toolbarPosition && onSelectionAction ? (
        <div
          data-selection-toolbar="true"
          className="fixed z-30 flex items-center gap-1 rounded-full border border-border/80 bg-background/95 px-2 py-1 shadow-lg backdrop-blur"
          style={{ top: toolbarPosition.top, left: toolbarPosition.left, transform: "translate(-50%, -100%)" }}
        >
          <button
            type="button"
            className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => triggerSelectionAction("polish")}
          >
            AI润色
          </button>
          <button
            type="button"
            className="rounded-full px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => triggerSelectionAction("de-ai")}
          >
            去AI味
          </button>
        </div>
      ) : null}
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => {
          const next = e.target.value
          setValue(next)
          setSelection(null)
          setToolbarPosition(null)
          if (manualSave) {
            // 跟踪本地最新 body，使"外部 content 更新时是否存在未保存改动"判断生效
            previousBodyRef.current = next
            notifyDirty(next !== lastSavedBodyRef.current)
          } else {
            rebuild(heading, next)
          }
        }}
        onSelect={refreshSelection}
        onMouseUp={refreshSelection}
        onKeyUp={refreshSelection}
        onBlur={() => {
          window.setTimeout(() => {
            const active = document.activeElement
            if (active instanceof HTMLElement && active.closest("[data-selection-toolbar='true']")) {
              return
            }
            setSelection(null)
            setToolbarPosition(null)
          }, 0)
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          e.preventDefault()
          const target = e.currentTarget
          const start = target.selectionStart
          const end = target.selectionEnd
          const container = target.closest(".immersive-scroll-container")
          const scrollTopBeforeInput = container?.scrollTop
          // 原生 API 同步修改正文并把 caret 放在新行，避免等待下一帧时
          // 用户的新输入先落到文末；React 随后的同值回写也不会重置选区。
          target.setRangeText("\n　　", start, end, "end")
          const next = target.value
          setValue(next)
          if (manualSave) {
            previousBodyRef.current = next
            notifyDirty(next !== lastSavedBodyRef.current)
          } else {
            rebuild(heading, next)
          }
          requestAnimationFrame(() => {
            if (document.activeElement !== target) return
            resize()
            // 用户或浏览器已经调整了视窗时，不覆盖那次滚动。
            if (!container || scrollTopBeforeInput === undefined || Math.abs(container.scrollTop - scrollTopBeforeInput) > 1) return
            const caret = target.selectionEnd
            const position = getTextareaSelectionToolbarPosition(target, caret, caret)
            if (!position) return
            const bounds = container.getBoundingClientRect()
            const lineHeight = Number.parseFloat(window.getComputedStyle(target).lineHeight) || 32
            const caretTop = position.top + 8 // 工具条定位扣除了 8px 间距，还原 caret 行坐标。
            const caretBottom = caretTop + lineHeight
            if (caretBottom > bounds.bottom) {
              container.scrollTop += caretBottom - bounds.bottom
            } else if (caretTop < bounds.top) {
              container.scrollTop -= bounds.top - caretTop
            }
          })
        }}
        className="w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-lg leading-8 text-foreground outline-none shrink-0"
        style={{ 
          fontFamily: "inherit",
          minHeight: "100%",
          height: "auto"
        }}
        spellCheck={false}
      />
    </div>
  )
}

function WikiEditorInner({ content, onSave }: WikiEditorInnerProps) {
  // Milkdown fires `markdownUpdated` once on initial parse before any
  // user interaction. That one emit must not be forwarded as a save,
  // otherwise just opening a file can overwrite its content with
  // Milkdown's normalized-but-equivalent re-emit (or, worse, with a
  // placeholder string that came back from a failed read).
  const initialEmitConsumedRef = useRef(false)

  useEditor(
    (root) =>
      Editor.make()
        .config(nord)
        .config((ctx) => {
          ctx.set(rootCtx, root)
          ctx.set(defaultValueCtx, content)
          initialEmitConsumedRef.current = false
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown) => {
            if (!initialEmitConsumedRef.current) {
              initialEmitConsumedRef.current = true
              return
            }
            onSave(markdown)
          })
        })
        .use(commonmark)
        .use(gfm)
        .use(math)
        .use(history)
        .use(listener),
    [],
  )

  return <Milkdown />
}

interface WikiEditorProps {
  content: string
  onSave: (markdown: string) => void
  defaultMode?: "read" | "edit"
  immersiveWriting?: boolean
  onSelectionAction?: (action: ChapterSelectionAction, selection: ChapterBodySelection) => void
  highlightRequest?: PendingEditorHighlight | null
  onHighlightHandled?: () => void
  manualSave?: boolean
  onFlushed?: (markdown: string) => void
  registerFlush?: (flush: (() => void) | null) => void
  onDirtyChange?: (dirty: boolean) => void
}

function wrapBareMathBlocks(text: string): string {
  return text.replace(
    /(?<!\$\$\s*)(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(?!\s*\$\$)/g,
    (_match, block: string) => `$$\n${block}\n$$`,
  )
}

export function WikiEditor({
  content,
  onSave,
  defaultMode = "read",
  immersiveWriting = false,
  onSelectionAction,
  highlightRequest,
  onHighlightHandled,
  manualSave = false,
  onFlushed,
  registerFlush,
  onDirtyChange,
}: WikiEditorProps) {
  // Default to read mode (ReactMarkdown render). Edit mode swaps
  // in Milkdown WYSIWYG. We default to read because:
  //   1. Milkdown's commonmark/gfm preset has no wikilink schema,
  //      so `[[…]]` shows up as raw text — exactly what users
  //      called out as "looking like raw code".
  //   2. We can pre-process wikilinks for the read view safely
  //      (the rendered output is throwaway). Doing the same in
  //      Milkdown would be a save-corruption hazard because
  //      Milkdown serializes its current state on save — the
  //      transformed `[label](#slug)` would overwrite the
  //      original `[[…]]` source.
  //   3. Users read wiki pages far more often than they edit
  //      them; the toggle makes editing a deliberate action
  //      rather than the default state.
  const [mode, setMode] = useState<"read" | "edit">(defaultMode)

  // Split frontmatter from body. Both modes consume `body`;
  // Milkdown additionally rebuilds the full file via `rawBlock`
  // on save so user-managed YAML survives untouched.
  const { frontmatter, body, rawBlock } = useMemo(
    () => parseFrontmatter(content),
    [content],
  )

  const processedBody = useMemo(() => wrapBareMathBlocks(body), [body])

  const handleSave = useMemo(
    () => (markdown: string) => onSave(rawBlock + markdown),
    [onSave, rawBlock],
  )

  useEffect(() => {
    setMode(defaultMode)
  }, [defaultMode])

  const effectiveMode = immersiveWriting ? "edit" : mode

  return (
    <div className={immersiveWriting ? "relative h-full overflow-hidden" : "relative h-full overflow-auto"}>
      {!immersiveWriting && (
        <button
          type="button"
          onClick={() => setMode((m) => (m === "read" ? "edit" : "read"))}
          title={mode === "read" ? "Edit (raw markdown)" : "Done editing"}
          className="absolute right-3 top-3 z-10 inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/90 px-2 py-1 text-xs text-muted-foreground shadow-sm hover:bg-accent hover:text-foreground"
        >
          {mode === "read" ? <Pencil className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          {mode === "read" ? "Edit" : "Done"}
        </button>
      )}

      {effectiveMode === "read" ? (
        <div className="px-6 py-6">
          {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
          <WikiReader body={body} />
        </div>
      ) : (
        immersiveWriting ? (
          <div className="immersive-scroll-container flex h-full w-full flex-col overflow-auto" style={{
            scrollbarWidth: "thin",
            scrollbarColor: "oklch(0.75 0 0) transparent",
            overflowAnchor: "none",
          }}>
            <style>{`
              .immersive-scroll-container::-webkit-scrollbar {
                width: 8px;
              }
              .immersive-scroll-container::-webkit-scrollbar-track {
                background: transparent;
              }
              .immersive-scroll-container::-webkit-scrollbar-thumb {
                background: oklch(0.75 0 0);
                border-radius: 4px;
              }
              .immersive-scroll-container::-webkit-scrollbar-thumb:hover {
                background: oklch(0.65 0 0);
              }
            `}</style>
            <div className="mx-auto w-full max-w-4xl px-8 pt-10 shrink-0">
              <WritingTextarea
                content={body}
                onSave={handleSave}
                autoFocus={immersiveWriting}
                onSelectionAction={onSelectionAction}
                highlightRequest={highlightRequest}
                onHighlightHandled={onHighlightHandled}
                manualSave={manualSave}
                onFlushed={onFlushed}
                registerFlush={registerFlush}
                onDirtyChange={onDirtyChange}
              />
            </div>
            <div style={{ height: 80 }} className="shrink-0" aria-hidden />
          </div>
        ) : (
          <MilkdownProvider>
            <div className="prose prose-invert min-w-0 max-w-none overflow-hidden p-6">
              {!immersiveWriting && frontmatter && <FrontmatterPanel data={frontmatter} />}
              <WikiEditorInner content={processedBody} onSave={handleSave} />
            </div>
          </MilkdownProvider>
        )
      )}
    </div>
  )
}

function getTextareaSelectionToolbarPosition(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
): FloatingToolbarPosition | null {
  const text = textarea.value.slice(start, end) || "\u200b"
  if (!text) return null

  const style = window.getComputedStyle(textarea)
  const mirror = document.createElement("div")
  const marker = document.createElement("span")
  const textareaRect = textarea.getBoundingClientRect()

  const mirroredStyles = [
    "boxSizing",
    "width",
    "height",
    "overflowX",
    "overflowY",
    "borderTopWidth",
    "borderRightWidth",
    "borderBottomWidth",
    "borderLeftWidth",
    "paddingTop",
    "paddingRight",
    "paddingBottom",
    "paddingLeft",
    "fontStyle",
    "fontVariant",
    "fontWeight",
    "fontStretch",
    "fontSize",
    "fontFamily",
    "lineHeight",
    "letterSpacing",
    "textTransform",
    "textIndent",
    "whiteSpace",
    "wordSpacing",
    "wordBreak",
  ] as const

  mirror.style.position = "absolute"
  mirror.style.visibility = "hidden"
  mirror.style.top = "0"
  mirror.style.left = "-9999px"
  mirror.style.whiteSpace = "pre-wrap"
  mirror.style.wordWrap = "break-word"
  mirror.style.overflowWrap = "break-word"

  for (const key of mirroredStyles) {
    mirror.style[key] = style[key]
  }

  mirror.textContent = textarea.value.slice(0, start)
  marker.textContent = text
  mirror.appendChild(marker)
  document.body.appendChild(mirror)

  const mirrorRect = mirror.getBoundingClientRect()
  const markerRect = marker.getBoundingClientRect()
  const left = textareaRect.left + (markerRect.left - mirrorRect.left) - textarea.scrollLeft + markerRect.width / 2
  const top = textareaRect.top + (markerRect.top - mirrorRect.top) - textarea.scrollTop - 8

  document.body.removeChild(mirror)

  return { top, left }
}
