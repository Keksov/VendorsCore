// Plan linux-macos, LMX3.5 (T-257): only the pinned archive becomes the workspace's compiler -- from the local folder or from
// the release. Unpacking and running it is checked by hand on the stands.
import { afterAll, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inputPath, RELEASE_URL, TARGETS, type Input } from "./fpc-build.ts"
import { isInstalled, obtainArchive, STAMP } from "./fpc-install.ts"

const root = mkdtempSync(join(tmpdir(), "fpc-install-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const archive: Input = { file: "a.tar.gz", dir: "in/deep", sha256: createHash("sha256").update("good").digest("hex"), origin: "the origin" }
const place = (aName: string, aText?: string): string => {
  const dir = join(root, aName)
  mkdirSync(join(dir, archive.dir), { recursive: true })
  if (aText !== undefined) writeFileSync(inputPath(archive, dir), aText)
  return dir
}
/** A download that writes aText, or fails; it remembers what it was asked for. */
const source = (aText: string | null) => {
  const urls: string[] = []
  return {
    urls,
    get: (aUrl: string, aPath: string): string | null => {
      urls.push(aUrl)
      if (aText === null) return "exit code 22"
      writeFileSync(aPath, aText)
      return null
    },
  }
}

test("the local archive is taken without the network", async () => {
  const net = source("good")
  expect(await obtainArchive(archive, place("local", "good"), "https://r", net.get)).toBeNull()
  expect(net.urls).toEqual([])
})

test("a local archive with another sha256 is refused, not replaced and not passed over", async () => {
  const net = source("good")
  const dir = place("foreign", "other")
  expect(await obtainArchive(archive, dir, "https://r", net.get)).toMatch(/not the pinned file.*expected/u)
  expect(net.urls).toEqual([])
  expect(readFileSync(inputPath(archive, dir), "utf8")).toBe("other")
})

test("without a local one the release's is downloaded and kept", async () => {
  const net = source("good")
  const dir = join(root, "release")
  expect(await obtainArchive(archive, dir, "https://r/tag/", net.get)).toBeNull()
  expect(net.urls).toEqual(["https://r/tag/a.tar.gz"])
  expect(readdirSync(join(dir, archive.dir))).toEqual(["a.tar.gz"])
})

test("a failed or foreign download leaves nothing behind", async () => {
  const dir = place("failed")
  expect(await obtainArchive(archive, dir, "https://r", source(null).get)).toMatch(/https:\/\/r\/a\.tar\.gz was not downloaded \(exit code 22\)/u)
  expect(await obtainArchive(archive, dir, "https://r", source("error page").get)).toContain("not the pinned file")
  expect(readdirSync(join(dir, archive.dir))).toEqual([])
})

test("a toolchain of another archive, or of unknown origin, is not the installed one", () => {
  const toolchain = place("toolchain")
  expect(isInstalled(toolchain, archive)).toBe(false)
  writeFileSync(join(toolchain, STAMP), "0000\n")
  expect(isInstalled(toolchain, archive)).toBe(false)
  writeFileSync(join(toolchain, STAMP), `${archive.sha256}\n`)
  expect(isInstalled(toolchain, archive)).toBe(true)
  expect(existsSync(join(toolchain, STAMP))).toBe(true)
})

test("the pins are full sha256 of files of one release", () => {
  for (const { archive: pinned } of Object.values(TARGETS)) {
    expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(pinned.origin).toBe(`${RELEASE_URL}/${pinned.file}`)
  }
})
