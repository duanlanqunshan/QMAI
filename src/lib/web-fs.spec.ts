import { expect, test } from "vitest"
import { getWebFs } from "./web-fs"

test("lists parent nodes for nested empty directories created in web fs", async () => {
  const fs = getWebFs()
  const root = `/web-fs-test-${Date.now()}/wiki`

  await fs.createDirectory(`${root}/empty/nested`)

  await expect(fs.listDirectory(root)).resolves.toEqual([
    {
      name: "empty",
      path: `${root}/empty`,
      is_dir: true,
      children: [
        {
          name: "nested",
          path: `${root}/empty/nested`,
          is_dir: true,
          children: [],
        },
      ],
    },
  ])
})

test("renames a file without changing its content", async () => {
  const fs = getWebFs()
  const root = `/web-fs-rename-file-${Date.now()}`
  const source = `${root}/old.md`
  const destination = `${root}/new.md`

  await fs.writeFile(source, "# Content")
  await fs.renamePath(source, destination)

  await expect(fs.fileExists(source)).resolves.toBe(false)
  await expect(fs.readFile(destination)).resolves.toBe("# Content")
})

test("renames a directory with all nested files and empty directories", async () => {
  const fs = getWebFs()
  const root = `/web-fs-rename-dir-${Date.now()}`
  const source = `${root}/old`
  const destination = `${root}/new`

  await fs.writeFile(`${source}/nested/page.md`, "body")
  await fs.createDirectory(`${source}/empty`)
  await fs.renamePath(source, destination)

  await expect(fs.fileExists(source)).resolves.toBe(false)
  await expect(fs.readFile(`${destination}/nested/page.md`)).resolves.toBe("body")
  await expect(fs.listDirectory(destination)).resolves.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "empty", is_dir: true }),
      expect.objectContaining({ name: "nested", is_dir: true }),
    ]),
  )
})
