// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  ChapterEditConfirmDialog,
  type ChapterEditConfirmItem,
} from "./chapter-edit-confirm-dialog"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function query<T extends Element = HTMLElement>(selector: string): T | null {
  return document.body.querySelector<T>(selector)
}

function queryAll<T extends Element = HTMLElement>(selector: string): T[] {
  return Array.from(document.body.querySelectorAll<T>(selector))
}

let host: HTMLDivElement
let root: Root

function createPointerEvent(
  type: string,
  init: {
    button?: number
    buttons?: number
    clientX?: number
    clientY?: number
    pointerId?: number
  } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: init.button ?? 0,
    buttons: init.buttons ?? 0,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  })
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 })
  return event
}

const singleItem: ChapterEditConfirmItem[] = [
  {
    chapterNumber: 3,
    originalContent: "第3章原文\n第二行",
    modifiedContent: "第3章修改稿\n第二行\n新增行",
    addedLines: 1,
    removedLines: 0,
  },
]

const multiItems: ChapterEditConfirmItem[] = [
  {
    chapterNumber: 1,
    originalContent: "第1章原文",
    modifiedContent: "第1章修改",
    addedLines: 1,
    removedLines: 1,
  },
  {
    chapterNumber: 2,
    originalContent: "第2章原文",
    modifiedContent: "第2章修改",
    addedLines: 2,
    removedLines: 2,
  },
]

describe("ChapterEditConfirmDialog", () => {
  beforeEach(() => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
    window.innerWidth = 1920
    window.innerHeight = 1080
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    host.remove()
    vi.restoreAllMocks()
  })

  it("默认渲染对比高亮视图：行内修改字符级交错、可切换双栏对照", async () => {
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={singleItem}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })

    // 默认：对比高亮视图（新增行高亮、行内修改删除线+高亮交错；
    // 注意删除片段会穿插在文本流中，合并 textContent 不再是连续的「第3章修改稿」）
    const diffView = query<HTMLElement>('[data-testid="diff-view"]')
    expect(diffView).not.toBeNull()
    expect(diffView!.textContent).toContain("第二行")
    expect(diffView!.textContent).toContain("新增行")
    const addedRows = queryAll<HTMLElement>('[data-kind="added"]')
    expect(addedRows.some((row) => row.textContent?.includes("新增行"))).toBe(true)
    const changedRows = queryAll<HTMLElement>('[data-kind="changed"]')
    expect(changedRows.length).toBeGreaterThan(0)
    const delSegments = queryAll<HTMLElement>('[data-seg-kind="del"]')
    expect(delSegments.some((seg) => seg.textContent?.includes("原文"))).toBe(true)
    const addSegments = queryAll<HTMLElement>('[data-seg-kind="add"]')
    expect(addSegments.some((seg) => seg.textContent?.includes("修改稿"))).toBe(true)

    // 切换到双栏对照
    await act(async () => {
      query<HTMLElement>('[data-testid="view-toggle-split"]')!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
    })

    const modifiedPre = query<HTMLPreElement>('[data-testid="modified-pre"]')
    const originalPre = query<HTMLPreElement>('[data-testid="original-pre"]')
    expect(modifiedPre).not.toBeNull()
    expect(originalPre).not.toBeNull()
    expect(modifiedPre!.textContent).toContain("第3章修改稿")
    expect(originalPre!.textContent).toContain("第3章原文")
  })

  it("对比高亮视图渲染被删除的行（删除线），确认写回仍使用修改稿", async () => {
    const items: ChapterEditConfirmItem[] = [
      {
        chapterNumber: 4,
        originalContent: "A\n被删的行\nB\nC",
        modifiedContent: "A\nB\nC\n新行",
        addedLines: 1,
        removedLines: 1,
      },
    ]
    let confirmed = false
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={items}
          onConfirm={() => {
            confirmed = true
          }}
          onCancel={() => {}}
        />,
      )
    })

    const removedRows = queryAll<HTMLElement>('[data-kind="removed"]')
    expect(removedRows.some((row) => row.textContent?.includes("被删的行"))).toBe(true)
    const addedRows = queryAll<HTMLElement>('[data-kind="added"]')
    expect(addedRows.some((row) => row.textContent?.includes("新行"))).toBe(true)

    // 确认写回：修改稿不含被删除行（删除线仅为可视化）
    await act(async () => {
      query<HTMLButtonElement>('[data-testid="confirm-btn"]')!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      )
    })
    expect(confirmed).toBe(true)
    // 写回内容由调用方取 items 的 modifiedContent（"A\nB\nC\n新行"），天然不含「被删的行」
  })

  it("默认尺寸为 900x560", async () => {
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={singleItem}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })

    const content = query<HTMLElement>('[data-testid="chapter-confirm-content"]')
    expect(content).not.toBeNull()
    expect(content!.style.width).toBe("900px")
    expect(content!.style.height).toBe("560px")
  })

  it("拖拽右下角 handle 宽度按 dx 变大,且不超 90vw", async () => {
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={singleItem}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })

    const handle = query<HTMLElement>('[data-testid="resize-handle"]')
    if (!handle) throw new Error("resize handle not found")

    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    handle.setPointerCapture = setPointerCapture
    handle.releasePointerCapture = releasePointerCapture

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: 0,
        clientY: 0,
        pointerId: 17,
      }))
    })
    expect(setPointerCapture).toHaveBeenCalledWith(17)

    const content = query<HTMLElement>('[data-testid="chapter-confirm-content"]')!

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointermove", {
        buttons: 1,
        clientX: 100,
        clientY: 0,
        pointerId: 17,
      }))
    })
    expect(content.style.width).toBe("1000px")

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointermove", {
        buttons: 1,
        clientX: 99999,
        clientY: 0,
        pointerId: 17,
      }))
    })
    expect(parseInt(content.style.width, 10)).toBeLessThanOrEqual(Math.floor(window.innerWidth * 0.9))

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointerup", {
        button: 0,
        pointerId: 17,
      }))
    })
    expect(releasePointerCapture).toHaveBeenCalledWith(17)
  })

  it("拖拽高度按 dy 变大,且不超 90vh", async () => {
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={singleItem}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })

    const handle = query<HTMLElement>('[data-testid="resize-handle"]')!
    handle.setPointerCapture = vi.fn()
    handle.releasePointerCapture = vi.fn()

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: 0,
        clientY: 0,
        pointerId: 17,
      }))
    })

    const content = query<HTMLElement>('[data-testid="chapter-confirm-content"]')!

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointermove", {
        buttons: 1,
        clientX: 0,
        clientY: 80,
        pointerId: 17,
      }))
    })
    expect(content.style.height).toBe("640px")

    await act(async () => {
      handle.dispatchEvent(createPointerEvent("pointermove", {
        buttons: 1,
        clientX: 0,
        clientY: 99999,
        pointerId: 17,
      }))
    })
    expect(parseInt(content.style.height, 10)).toBeLessThanOrEqual(Math.floor(window.innerHeight * 0.9))
  })

  it("多 items 时顶部显示章号 tab,点击切换内容", async () => {
    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={multiItems}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      )
    })

    const tabs = queryAll<HTMLElement>('[data-testid^="chapter-tab-"]')
    expect(tabs.length).toBe(2)
    expect(tabs[0].textContent).toContain("1")
    expect(tabs[1].textContent).toContain("2")

    const diffView = query<HTMLElement>('[data-testid="diff-view"]')!
    expect(diffView.textContent).toContain("第1章")

    await act(async () => {
      tabs[1].dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })

    const diffViewAfter = query<HTMLElement>('[data-testid="diff-view"]')!
    expect(diffViewAfter.textContent).toContain("第2章")
  })

  it("点击确认/取消按钮触发对应回调", async () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    await act(async () => {
      root.render(
        <ChapterEditConfirmDialog
          open={true}
          items={singleItem}
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      )
    })

    const confirmBtn = query<HTMLButtonElement>('[data-testid="confirm-btn"]')!
    const cancelBtn = query<HTMLButtonElement>('[data-testid="cancel-btn"]')!

    await act(async () => {
      cancelBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)

    await act(async () => {
      confirmBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})
