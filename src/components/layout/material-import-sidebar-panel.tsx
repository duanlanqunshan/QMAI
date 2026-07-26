import { useTranslation } from "react-i18next"
import { Inbox } from "lucide-react"

export function MaterialImportSidebarPanel() {
  const { t } = useTranslation()

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center border-b px-3 py-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Inbox className="h-4 w-4 text-sky-500" />
          {t("nav.materialImport", { defaultValue: "原始材料导入" })}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3">
        <div className="rounded-md border bg-muted/20 p-3">
          <p className="text-xs text-muted-foreground">
            {t("novel.materialImport.sidebarHint", {
              defaultValue: "在右侧主区域选择文件和导入方式",
            })}
          </p>
        </div>
      </div>
    </div>
  )
}