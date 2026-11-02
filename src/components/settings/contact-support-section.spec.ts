import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const settingsViewSource = readFileSync(resolve(__dirname, "settings-view.tsx"), "utf8")
const sectionSourcePath = resolve(__dirname, "sections", "contact-support-section.tsx")

describe("settings contact support section", () => {
  it("adds a contact and support category to the settings sidebar", () => {
    expect(settingsViewSource).toContain('"contact-support"')
    expect(settingsViewSource).toContain("settings.categories.contactSupport")
    expect(settingsViewSource).toContain("<ContactSupportSection")
  })

  it("shows donation channels only — the WeChat contact block is removed", () => {
    const sectionSource = readFileSync(sectionSourcePath, "utf8")

    expect(sectionSource).not.toContain("wechat-contact.jpg")
    expect(sectionSource).not.toContain("settings.sections.contactSupport.contact")
    expect(sectionSource).toContain("wechat-pay.png")
    expect(sectionSource).toContain("alipay-pay.png")
    expect(sectionSource).toContain("settings.sections.contactSupport.donation.title")
  })
})
