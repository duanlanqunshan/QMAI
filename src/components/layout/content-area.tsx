import { Suspense, lazy } from "react"
import { useWikiStore } from "@/stores/wiki-store"
import { WritingWorkspace } from "./writing-workspace"
import { SearchView } from "@/components/search/search-view"

const ChatPanel = lazy(async () => {
  const mod = await import("@/components/chat/chat-panel")
  return { default: mod.ChatPanel }
})

const SettingsView = lazy(async () => {
  const mod = await import("@/components/settings/settings-view")
  return { default: mod.SettingsView }
})

const SourcesView = lazy(async () => {
  const mod = await import("@/components/sources/sources-view")
  return { default: mod.SourcesView }
})

const LintView = lazy(async () => {
  const mod = await import("@/components/lint/lint-view")
  return { default: mod.LintView }
})

const MemoryCenterView = lazy(async () => {
  const mod = await import("@/components/novel/memory-center-view")
  return { default: mod.MemoryCenterView }
})

const GraphView = lazy(async () => {
  const mod = await import("@/components/graph/graph-view")
  return { default: mod.GraphView }
})

const SoulView = lazy(async () => {
  const mod = await import("@/components/novel/soul-view")
  return { default: mod.SoulView }
})

const ReviewCenterView = lazy(async () => {
  const mod = await import("@/components/review/review-center-view")
  return { default: mod.ReviewCenterView }
})

const MaterialImportView = lazy(async () => {
  const mod = await import("@/components/novel/material-import-view")
  return { default: mod.MaterialImportView }
})

function LoadingView() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
      Loading...
    </div>
  )
}

export function ContentArea() {
  const activeView = useWikiStore((s) => s.activeView)
  const novelMode = useWikiStore((s) => s.novelMode)
  const showWritingWorkspace = activeView === "wiki" || activeView === "trash"

  let overlayContent: React.ReactNode = null
  if (!showWritingWorkspace) {
    switch (activeView) {
      case "settings":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <SettingsView />
          </Suspense>
        )
        break
      case "sources":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <SourcesView />
          </Suspense>
        )
        break
      case "search":
        overlayContent = <SearchView />
        break
      case "soul":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <SoulView />
          </Suspense>
        )
        break
      case "lint":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            {novelMode ? <MemoryCenterView /> : <LintView />}
          </Suspense>
        )
        break
      case "graph":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <GraphView />
          </Suspense>
        )
        break
      case "reviewCenter":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <ReviewCenterView />
          </Suspense>
        )
        break
      case "materialImport":
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <MaterialImportView />
          </Suspense>
        )
        break
      default:
        overlayContent = (
          <Suspense fallback={<LoadingView />}>
            <ChatPanel />
          </Suspense>
        )
        break
    }
  }

  return (
    <div className="relative h-full">
      {/* WritingWorkspace 始终挂载，切到其他视图时用 CSS 隐藏而非卸载，
          避免返回写作页时 activeTab/loadedFilePath 等本地状态丢失
          (Bug fix: 进入模型设置后返回写作页面，左侧目录和正文区域变空) */}
      <div className="h-full" style={{ display: showWritingWorkspace ? "block" : "none" }}>
        <WritingWorkspace />
      </div>
      {overlayContent && (
        <div className="absolute inset-0 h-full">
          {overlayContent}
        </div>
      )}
    </div>
  )
}
