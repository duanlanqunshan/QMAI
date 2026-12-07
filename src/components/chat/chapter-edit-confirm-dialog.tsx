import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { getStore } from "@/lib/web-store"
import { diffLinesToRows, type DiffRow } from "@/lib/text-diff"

export type ChapterEditConfirmItem = {
  chapterNumber: number
  originalContent: string
  modifiedContent: string
  addedLines: number
  removedLines: number
}

const STORE_KEY = "qm-chapter-confirm-size"
const DEFAULT_WIDTH = 900
const DEFAULT_HEIGHT = 560
const MIN_WIDTH = 600
const MIN_HEIGHT = 400
const SIZE_STATE_ACTIVE = "active"

type ViewMode = "diff" | "split"

/** 对比高亮视图的单行渲染（2026-11-10）：新增高亮、删除删除线、行内修改字符级交错。 */
function DiffRowLine({ row }: { row: DiffRow }) {
  if (row.kind === "added") {
    return (
      <div
        data-kind="added"
        className="px-3 py-0.5 whitespace-pre-wrap break-words bg-emerald-500/15 text-emerald-100"
      >
        {row.modifiedText ?? ""}
      </div>
    )
  }
  if (row.kind === "removed") {
    return (
      <div
        data-kind="removed"
        className="px-3 py-0.5 whitespace-pre-wrap break-words bg-rose-500/10 text-rose-300/70 line-through"
      >
        {row.originalText ?? ""}
      </div>
    )
  }
  if (row.kind === "changed") {
    return (
      <div data-kind="changed" className="px-3 py-0.5 whitespace-pre-wrap break-words">
        {(row.segments ?? []).map((seg, index) =>
          seg.kind === "same" ? (
            <span key={index}>{seg.text}</span>
          ) : seg.kind === "del" ? (
            <span
              key={index}
              data-seg-kind="del"
              className="bg-rose-500/15 text-rose-300/80 line-through"
            >
              {seg.text}
            </span>
          ) : (
            <span
              key={index}
              data-seg-kind="add"
              className="bg-emerald-500/20 text-emerald-100"
            >
              {seg.text}
            </span>
          ),
        )}
      </div>
    )
  }
  return (
    <div className="px-3 py-0.5 whitespace-pre-wrap break-words opacity-80">
      {row.modifiedText ?? ""}
    </div>
  )
}

type SizeState = {
  w: number
  h: number
}

function clampSize(w: number, h: number): SizeState {
  const maxW = Math.floor(window.innerWidth * 0.9)
  const maxH = Math.floor(window.innerHeight * 0.9)
  return {
    w: Math.max(MIN_WIDTH, Math.min(w, maxW)),
    h: Math.max(MIN_HEIGHT, Math.min(h, maxH)),
  }
}

export function ChapterEditConfirmDialog({
  open,
  items,
  onConfirm,
  onCancel,
}: {
  open: boolean
  items: ChapterEditConfirmItem[]
  onConfirm: () => void
  onCancel: () => void
}) {
  const [size, setSize] = useState<SizeState>({ w: DEFAULT_WIDTH, h: DEFAULT_HEIGHT })
  const [activeChapter, setActiveChapter] = useState<number>(() => items[0]?.chapterNumber ?? 0)
  // 视图模式：默认「对比高亮」（新增高亮 + 删除删除线的合并视图）；可切回双栏对照
  const [viewMode, setViewMode] = useState<ViewMode>("diff")

  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    startW: number
    startH: number
  } | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void (async () => {
      try {
        const store = await getStore()
        const saved = await store.get<{ w: number; h: number }>(STORE_KEY)
        if (!cancelled && saved && typeof saved.w === "number" && typeof saved.h === "number") {
          setSize(clampSize(saved.w, saved.h))
        }
      } catch {}
    })()
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (open && items.length > 0) {
      setActiveChapter(items[0].chapterNumber)
    }
  }, [open, items])

  const activeItem = items.find((i) => i.chapterNumber === activeChapter) ?? items[0]
  const diffRows = useMemo(
    () => (activeItem ? diffLinesToRows(activeItem.originalContent, activeItem.modifiedContent) : []),
    [activeItem],
  )

  const persistSize = useCallback(async (next: SizeState) => {
    try {
      const store = await getStore()
      await store.set(STORE_KEY, next)
    } catch {}
  }, [])

  const onHandlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startW: size.w,
        startH: size.h,
      }
    },
    [size],
  )

  const onHandlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || e.pointerId !== drag.pointerId) return
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      const next = clampSize(drag.startW + dx, drag.startH + dy)
      setSize(next)
    },
    [],
  )

  const onHandlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || e.pointerId !== drag.pointerId) return
      e.currentTarget.releasePointerCapture(e.pointerId)
      dragRef.current = null
      void persistSize({
        w: size.w,
        h: size.h,
      })
    },
    [persistSize, size],
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onCancel()
      }}
    >
      <DialogContent
        data-testid="chapter-confirm-content"
        className="p-0"
        style={{
          width: `${size.w}px`,
          height: `${size.h}px`,
          maxWidth: "90vw",
          maxHeight: "90vh",
          resize: "none",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <DialogHeader className="px-4 pt-4 pb-2">
          <DialogTitle>确认写回章节修改</DialogTitle>
          <DialogDescription>
            AI 已生成修改稿。确认后将先自动备份原内容到 .qmai/chapter-backups，再写入正式章节。取消则原章节保持不变。
          </DialogDescription>
        </DialogHeader>

        {items.length > 1 && (
          <div
            role="tablist"
            data-testid="chapter-tabs"
            className="flex gap-1 px-4 pb-2"
          >
            {items.map((item) => {
              const isActive = item.chapterNumber === activeChapter
              return (
                <button
                  type="button"
                  key={item.chapterNumber}
                  role="tab"
                  data-testid={`chapter-tab-${item.chapterNumber}`}
                  aria-selected={isActive}
                  onClick={() => setActiveChapter(item.chapterNumber)}
                  className={
                    "px-2.5 py-1 rounded-md text-xs border transition-colors " +
                    (isActive
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-background border-border hover:bg-muted/40")
                  }
                >
                  第 {item.chapterNumber} 章
                </button>
              )
            })}
          </div>
        )}

        {activeItem && (
          <div className="flex flex-col gap-1 px-4 pb-2 text-xs text-muted-foreground">
            <div className="flex items-center justify-between gap-2">
              <span data-testid="diff-summary">
                第 {activeItem.chapterNumber} 章 · 新增 {activeItem.addedLines} 行 / 删除 {activeItem.removedLines} 行
              </span>
              <div className="flex gap-1">
                <button
                  type="button"
                  data-testid="view-toggle-diff"
                  onClick={() => setViewMode("diff")}
                  className={
                    "px-2 py-0.5 rounded-md border transition-colors " +
                    (viewMode === "diff"
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-background border-border hover:bg-muted/40")
                  }
                >
                  对比高亮
                </button>
                <button
                  type="button"
                  data-testid="view-toggle-split"
                  onClick={() => setViewMode("split")}
                  className={
                    "px-2 py-0.5 rounded-md border transition-colors " +
                    (viewMode === "split"
                      ? "bg-primary text-primary-foreground border-primary"
                      : "bg-background border-border hover:bg-muted/40")
                  }
                >
                  双栏对照
                </button>
              </div>
            </div>
          </div>
        )}

        {viewMode === "diff" ? (
          <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-2">
            <div
              data-testid="diff-view"
              className="rounded-md border bg-background font-mono text-xs leading-6"
            >
              {diffRows.map((row, index) => (
                <DiffRowLine key={index} row={row} />
              ))}
            </div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2 gap-2 px-4 pb-2 overflow-hidden">
            <div className="flex flex-col min-h-0 rounded-md border bg-emerald-50/40 dark:bg-emerald-950/10">
              <div className="px-3 py-1.5 text-xs font-medium text-foreground/80 border-b">
                修改后
              </div>
              <pre
                data-testid="modified-pre"
                className="flex-1 min-h-0 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2 text-xs leading-6 font-mono bg-background rounded-b-md"
              >
                {activeItem?.modifiedContent ?? ""}
              </pre>
            </div>
            <div className="flex flex-col min-h-0 rounded-md border bg-muted/20">
              <div className="px-3 py-1.5 text-xs font-medium text-foreground/80 border-b">
                原始内容
              </div>
              <pre
                data-testid="original-pre"
                className="flex-1 min-h-0 overflow-y-auto whitespace-pre-wrap break-words px-3 py-2 text-xs leading-6 font-mono bg-background rounded-b-md"
              >
                {activeItem?.originalContent ?? ""}
              </pre>
            </div>
          </div>
        )}

        <DialogFooter className="px-4 py-2 sm:justify-center">
          <Button
            data-testid="cancel-btn"
            variant="outline"
            onClick={onCancel}
          >
            取消写回
          </Button>
          <Button data-testid="confirm-btn" onClick={onConfirm}>
            确认写回
          </Button>
        </DialogFooter>

        <div
          data-testid="resize-handle"
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: 20,
            height: 20,
            cursor: "nwse-resize",
            touchAction: "none",
            userSelect: "none",
            zIndex: 10,
          }}
          aria-hidden="true"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 20 20"
            fill="none"
            data-state={SIZE_STATE_ACTIVE}
          >
            <path
              d="M14 18 L18 14 M10 18 L18 10 M6 18 L18 6 M2 18 L18 2"
              stroke="currentColor"
              strokeOpacity="0.4"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      </DialogContent>
    </Dialog>
  )
}
