// @vitest-environment jsdom

import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { WikiEditor } from "./wiki-editor"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function nextFrame() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("WikiEditor immersive writing", () => {
  // 此文件只覆盖内容同步、保存及结构约束；真实滚动/排版回归在桌面 WebView2 中运行。
  it("prevents the writing textarea from creating a second scrollbar", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    act(() => {
      root.render(
        <WikiEditor
          content={"# 第1章\n\n这是一段正文。"}
          onSave={() => {}}
          immersiveWriting
        />,
      )
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    expect(textarea?.className).toContain("overflow-hidden")

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("keeps typing on the inserted line after the parent normalizes chapter content (manualSave mode)", async () => {
    function ControlledEditor() {
      const [content, setContent] = useState("# 第4章\n\n这个是怎么回事呢?")
      return (
        <WikiEditor
          content={content}
          onSave={(markdown) => setContent(formatChapterWriting(markdown))}
          immersiveWriting
          manualSave
          registerFlush={vi.fn()}
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")

    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
      await nextFrame()
    })

    const insertedLineStart = textarea.value.lastIndexOf("\n") + 1
    expect(insertedLineStart).toBeGreaterThan(0)

    await act(async () => {
      const caret = textarea.selectionStart
      setTextareaValue(textarea, `${textarea.value.slice(0, caret)}雄${textarea.value.slice(textarea.selectionEnd)}`)
      await nextFrame()
    })

    const lines = textarea.value.split("\n")
    expect(lines[0]).toBe("这个是怎么回事呢?")
    expect(lines[lines.length - 1]).toContain("雄")
    expect(textarea.selectionStart).toBeGreaterThan(insertedLineStart)

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("does not overwrite unsaved local edits when external content updates while textarea is blurred", async () => {
    const dirtyChanges: boolean[] = []
    let externalContent = "# 第5章\n\n原始正文。"

    function ControlledEditor({ content }: { content: string }) {
      return (
        <WikiEditor
          content={content}
          onSave={() => {}}
          immersiveWriting
          manualSave
          registerFlush={vi.fn()}
          onDirtyChange={(dirty) => { dirtyChanges.push(dirty) }}
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    // 第一次挂载,加载原始正文
    await act(async () => {
      root.render(<ControlledEditor content={externalContent} />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")

    // 用户在 textarea 中输入新内容
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    await act(async () => {
      setTextareaValue(textarea, `${textarea.value}我手动新增的一句。`)
      await nextFrame()
    })

    expect(textarea.value).toContain("我手动新增的一句。")
    expect(dirtyChanges[dirtyChanges.length - 1]).toBe(true)

    // 用户失焦(点到别处,例如切到 AI 会话)
    textarea.blur()
    await act(async () => { await nextFrame() })

    // 此时外部 content 更新(模拟 AI 会话写回或自动保存回写),推送一个不含用户改动的新内容
    await act(async () => {
      root.render(<ControlledEditor content={"# 第5章\n\nAI 写回的新内容,不再包含我的改动。"} />)
      await nextFrame()
    })

    // 关键断言:textarea 仍保留用户未保存的本地改动,外部 content 被忽略
    // 旧实现:走 setValue(b) 覆盖 → textarea.value 不再含"我手动新增的一句。"
    // 新实现:本地有 dirty → 一律忽略外部 content → textarea.value 仍含本地改动
    expect(textarea.value).toContain("我手动新增的一句。")
    expect(textarea.value).not.toContain("AI 写回的新内容")

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("does not overwrite the browser scroll adjustment for a focused caret", async () => {
    const longContent = Array.from({ length: 50 }, (_, i) => `第 ${i + 1} 行内容，用于撑起滚动。`).join("\n")
    function ControlledEditor() {
      const [content, setContent] = useState(`# 第1章\n\n${longContent}`)
      return (
        <WikiEditor
          content={content}
          onSave={(markdown) => setContent(markdown)}
          immersiveWriting
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")

    const scrollContainer = textarea.closest(".immersive-scroll-container") as HTMLElement | null
    expect(scrollContainer).not.toBeNull()
    if (!scrollContainer) throw new Error("scroll container not found")

    // 先滚到靠近底部的位置，再把 caret 放到当前滚动视窗之外。
    scrollContainer.scrollTop = 500
    scrollContainer.scrollLeft = 10
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    // jsdom 没有布局和 caret 自动滚动能力；这里仅验证组件不再强制恢复旧 scrollTop。
    await act(async () => {
      setTextareaValue(textarea, `${textarea.value}\n新增一行`)
      scrollContainer.scrollTop = 620
      await nextFrame()
    })

    expect(scrollContainer.scrollTop).toBe(620)

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("places the Enter caret on the inserted line before another input can arrive", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<WikiEditor content={"# 第1章\n\n第一段。\n第二段。"} onSave={() => {}} immersiveWriting manualSave />)
      await nextFrame()
    })
    const textarea = host.querySelector("textarea")
    if (!textarea) throw new Error("immersive editor not mounted")
    textarea.focus()
    textarea.setSelectionRange(4, 4)
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    })
    expect(textarea.value).toBe("第一段。\n　　\n第二段。")
    // API 行为约束；真实快速输入和视窗跟随另由 WebView2 用例覆盖。
    expect(textarea.selectionStart).toBe(7)
    expect(textarea.selectionEnd).toBe(7)
    act(() => root.unmount())
    document.body.removeChild(host)
  })

  it("does not treat an IME composition Enter as an editor line break", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<WikiEditor content={"# 第1章\n\n原文。"} onSave={() => {}} immersiveWriting manualSave />)
      await nextFrame()
    })
    const textarea = host.querySelector("textarea")
    if (!textarea) throw new Error("immersive editor not mounted")
    const event = new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })
    act(() => { textarea.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(false)
    expect(textarea.value).toBe("原文。")
    act(() => root.unmount())
    document.body.removeChild(host)
  })

  it("does not issue a whole-chapter scroll reset for a shorter manual-save echo", async () => {
    const original = Array.from({ length: 80 }, (_, i) => `　　第${i + 1}段较长的原文，仅用于测试保存回写的分类。`).join("\n")
    let flush: (() => void) | null = null
    function ControlledEditor() {
      const [content, setContent] = useState(`# 第1章\n\n${original}`)
      return (
        <WikiEditor
          content={content}
          onSave={setContent}
          onFlushed={setContent}
          immersiveWriting
          manualSave
          registerFlush={(fn) => { flush = fn }}
        />
      )
    }
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })
    const textarea = host.querySelector("textarea")
    const scrollContainer = host.querySelector(".immersive-scroll-container") as HTMLElement | null
    if (!textarea || !scrollContainer) throw new Error("immersive editor not mounted")
    const edited = "　　保留的第一段。\n　　保留的第二段。"
    textarea.focus()
    await act(async () => {
      setTextareaValue(textarea, edited)
      await nextFrame()
    })
    textarea.blur()
    await act(async () => {
      flush?.()
      await nextFrame()
    })
    textarea.focus()
    // 仅检查 JS 没有发出 MAX_SAFE_INTEGER 的整章重置；不模拟浏览器布局。
    scrollContainer.scrollTop = 300
    await act(async () => {
      setTextareaValue(textarea, `${edited}继续输入。`)
      await nextFrame()
    })
    expect(textarea.value).toBe(`${edited}继续输入。`)
    expect(scrollContainer.scrollTop).toBe(300)
    act(() => root.unmount())
    document.body.removeChild(host)
  })

  it("keeps a selected-text deletion local until the manual flush and preserves the empty line", async () => {
    const onSave = vi.fn()
    const onFlushed = vi.fn()
    const onDirtyChange = vi.fn()
    let flush: (() => void) | null = null
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(
        <WikiEditor
          content={"# 第1章\n\n　　前段。\n　　打开复核沙盒。\n　　后段。"}
          onSave={onSave}
          onFlushed={onFlushed}
          onDirtyChange={onDirtyChange}
          registerFlush={(fn) => { flush = fn }}
          immersiveWriting
          manualSave
        />,
      )
      await nextFrame()
    })
    const textarea = host.querySelector("textarea")
    if (!textarea) throw new Error("immersive editor not mounted")
    textarea.focus()
    const edited = "　　前段。\n　　\n　　后段。"
    await act(async () => {
      setTextareaValue(textarea, edited)
      await nextFrame()
    })
    expect(onSave).not.toHaveBeenCalled()
    expect(onFlushed).not.toHaveBeenCalled()
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    await act(async () => { flush?.() })
    expect(onFlushed).toHaveBeenLastCalledWith(`# 第1章\n\n${edited}`)
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    act(() => root.unmount())
    document.body.removeChild(host)
  })

  it("preserves inserted text after controlled resize in a long document", async () => {
    const longContent = Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 行内容，用于测试长文本中段输入后滚动视窗保持。`).join("\n")
    function ControlledEditor() {
      const [content, setContent] = useState(`# 第1章\n\n${longContent}`)
      return <WikiEditor content={content} onSave={setContent} immersiveWriting />
    }

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })

    const textarea = host.querySelector("textarea")
    const scrollContainer = host.querySelector(".immersive-scroll-container") as HTMLElement | null
    expect(textarea).not.toBeNull()
    expect(scrollContainer).not.toBeNull()
    if (!textarea || !scrollContainer) throw new Error("immersive editor not mounted")

    await act(async () => {
      textarea.focus()
      textarea.setSelectionRange(1000, 1000)
      scrollContainer.scrollTop = 900
    })
    await act(async () => {
      setTextareaValue(textarea, `${textarea.value.slice(0, 1000)}X${textarea.value.slice(1000)}`)
    })
    await act(async () => { await nextFrame() })

    expect(textarea.value[1000]).toBe("X")
    act(() => root.unmount())
    document.body.removeChild(host)
  })

  it("keeps a user scroll made during the input cycle", async () => {
    const longContent = Array.from({ length: 120 }, (_, index) => `第 ${index + 1} 行内容，用于测试用户滚动优先级。`).join("\n")
    function ControlledEditor() {
      const [content, setContent] = useState(`# 第1章\n\n${longContent}`)
      return <WikiEditor content={content} onSave={setContent} immersiveWriting />
    }

    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })

    const textarea = host.querySelector("textarea")!
    const scrollContainer = host.querySelector(".immersive-scroll-container") as HTMLElement
    await act(async () => {
      textarea.focus()
      textarea.setSelectionRange(1000, 1000)
      scrollContainer.scrollTop = 800
      scrollContainer.dispatchEvent(new WheelEvent("wheel", { bubbles: true }))
      setTextareaValue(textarea, `${textarea.value.slice(0, 1000)}X${textarea.value.slice(1000)}`)
      scrollContainer.scrollTop = 1200
      await nextFrame()
    })

    expect(scrollContainer.scrollTop).toBe(1200)
    act(() => root.unmount())
    document.body.removeChild(host)
  })


  it("resets caret sensibly when external AI edit is applied while textarea is blurred (not big replacement)", async () => {
    const original = "# 第5章\n\n原句A。\n\n原句B。\n\n原句C。"
    function ControlledEditor({ content }: { content: string }) {
      return (
        <WikiEditor
          content={content}
          onSave={() => {}}
          immersiveWriting
          manualSave
          registerFlush={vi.fn()}
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<ControlledEditor content={original} />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")!
    textarea.focus()
    // 用户把光标停在首段中间
    textarea.setSelectionRange(10, 10)
    textarea.blur()

    // AI 小幅改写：只改一句，但首行长度变化，旧索引若被恢复会错位
    const edited = "# 第5章\n\nAI改过的句子变长了。\n\n原句B。\n\n原句C。"
    await act(async () => {
      root.render(<ControlledEditor content={edited} />)
      await nextFrame()
    })

    // 断言：外部内容生效，且 caret 不在旧绝对索引 10 上（避免视觉乱跳）
    expect(textarea.value).toContain("AI改过的句子变长了")
    expect(textarea.selectionStart).not.toBe(10)

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("does not keep stale scroll position when the whole chapter is replaced by much longer content", async () => {
    function ControlledEditor({ content }: { content: string }) {
      return (
        <WikiEditor
          content={content}
          onSave={() => {}}
          immersiveWriting
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    const shortContent = "# 第1章\n\n短内容。"
    await act(async () => {
      root.render(<ControlledEditor content={shortContent} />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")
    const scrollContainer = textarea.closest(".immersive-scroll-container") as HTMLElement | null
    expect(scrollContainer).not.toBeNull()
    if (!scrollContainer) throw new Error("scroll container not found")

    // 模拟用户滚动到中部
    scrollContainer.scrollTop = 500
    // 真实"保存为章节"时焦点在按钮上、textarea 未聚焦,这里 blur 以贴合该路径
    // (聚焦时被动 effect 会提前返回,不会触发整章替换判定)
    textarea.blur()

    // 整章替换为远更长的内容（模拟"保存为章节"写入 AI 长章节）
    const longContent =
      "# 第1章\n\n" +
      Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段很长的内容，用于撑起滚动区域并触发整章替换判定。`).join("\n")
    await act(async () => {
      root.render(<ControlledEditor content={longContent} />)
      await nextFrame()
      await nextFrame()
    })

    // 大幅替换后不应保留旧的滚动位置(500);应滚动到结尾。
    // 真实浏览器下 Number.MAX_SAFE_INTEGER 会被夹紧到底部;jsdom 无真实布局,
    // 这里只验证"不再是旧的 500"(即旧的滚动位置没有被沿用,尾部不再被遮)。
    expect(scrollContainer.scrollTop).not.toBe(500)

    act(() => root.unmount())
    document.body.removeChild(container)
  })
})
