// Plan linux-macos, LMX3.3 (T-256): what tells a good FPC toolchain from a silently unoptimized one, and a pinned input
// from any other file. The build itself takes minutes and is run by hand on the stands.
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  arrangeAsWin64, checkCompilerLog, checkNoLocalPaths, checkPackages, checkUnits, inputPath, inputProblem, isReleaseUnit, neutralDescription,
  REQUIRED_PACKAGES, RELEASE_URL, REVISION, SOURCES, TARGETS, type Input,
} from "./fpc-build.ts"

const dir = mkdtempSync(join(tmpdir(), "fpc-build-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** The head of a .ppu: header of 40 bytes, entry 242 with the module flags in its last byte. */
const unit = (aFlags: number): Uint8Array => {
  const head = new Uint8Array(60)
  head.set([0x50, 0x50, 0x55])
  head[45] = 242
  head[51] = aFlags
  return head
}

const unitsDir = (aName: string, aUnits: Readonly<Record<string, Uint8Array>>): string => {
  const root = join(dir, aName)
  for (const [file, bytes] of Object.entries(aUnits)) {
    mkdirSync(resolve(root, file, ".."), { recursive: true })
    writeFileSync(join(root, file), bytes)
  }
  return root
}

describe("RELEASE=1 is read from the units", () => {
  test("the flag is one bit among others", () => {
    expect(isReleaseUnit(unit(0x10))).toBe(true)
    expect(isReleaseUnit(unit(0xff))).toBe(true)
    expect(isReleaseUnit(unit(0xef))).toBe(false)
    expect(isReleaseUnit(unit(0))).toBe(false)
  })

  test("another layout is not taken for an answer", () => {
    expect(isReleaseUnit(unit(0x10).subarray(0, 51))).toBeNull()
    expect(isReleaseUnit(new Uint8Array(60))).toBeNull()
    const other = unit(0x10)
    other[45] = 241
    expect(isReleaseUnit(other)).toBeNull()
  })

  test("one plain unit among release ones is named", () => {
    expect(checkUnits(unitsDir("good", { "rtl/system.ppu": unit(0x10), "fcl-base/a/contnrs.ppu": unit(0x11), "rtl/system.o": unit(0) }))).toBe(2)
    expect(() => checkUnits(unitsDir("mixed", { "rtl/system.ppu": unit(0x10), "rtl/classes.ppu": unit(0) }))).toThrow(/1 of 2 units.*classes\.ppu/u)
  })

  test("no units and an unknown layout are failures too", () => {
    expect(() => checkUnits(join(dir, "nothing"))).toThrow(/no \.ppu/u)
    expect(() => checkUnits(unitsDir("alien", { "rtl/system.ppu": new Uint8Array(60) }))).toThrow(/unknown \.ppu layout/u)
  })
})

describe("the compiler's own optimization is read from make's log", () => {
  const line = (aOptions: string): string => `/w/compiler/ppc3 -Ur -Xs ${aOptions} -n -Fux86_64 -o/w/compiler/ppcx64 pp.pas`

  test("every build of pp.pas has -O2", () => {
    expect(checkCompilerLog([line("-O2"), "       Compiling ./fcl-db/src/dbase/dbf_prssupp.pas", line("-O2")].join("\n"))).toBe(2)
    expect(() => checkCompilerLog([line("-O2"), line("")].join("\n"))).toThrow(/without -O2/u)
    expect(() => checkCompilerLog(line("-O21"))).toThrow(/without -O2/u)
  })

  test("a log without them proves nothing", () => {
    expect(() => checkCompilerLog("Compiling ./fv/src/app.pas\nCompiling pp.pas\n")).toThrow(/no line/u)
  })
})

describe("the layout of win64", () => {
  const byte = new Uint8Array(1)
  const linux = { name: "x86_64-linux", compiler: "ppcx64" }
  const installed = {
    "bin/fpc": byte, "lib/fpc/3.3.1/ppcx64": byte, "lib/fpc/3.3.1/samplecfg": byte, "lib/fpc/3.3.1/msg/errore.msg": byte,
    "lib/fpc/3.3.1/units/x86_64-linux/fcl-base/contnrs.ppu": byte, "lib/fpc/3.3.1/fpmkinst/x86_64-linux/hash.fpm": byte,
    "lib/libpas2jslib.so": byte, "lib/fpc/lexyacc/yylex.cod": byte, "share/doc/ide/readme.ide": byte,
  }

  // `fpc` looks for its compiler beside itself, and the products name units/<target>/<package>.
  test("everything make install writes gets its place; the fpc.cfg writer does not come along", () => {
    const stage = join(dir, "stage")
    arrangeAsWin64(unitsDir("prefix", installed), stage, linux)
    const files = readdirSync(stage, { recursive: true }).map((aFile) => String(aFile).replaceAll("\\", "/")).filter((aFile) => /\.|fpc$|ppcx64$/u.test(aFile))
    expect(files.sort()).toEqual([
      "bin/x86_64-linux/fpc", "bin/x86_64-linux/libpas2jslib.so", "bin/x86_64-linux/ppcx64", "bin/x86_64-linux/yylex.cod",
      "doc/ide/readme.ide", "fpmkinst/x86_64-linux/hash.fpm", "msg/errore.msg", "units/x86_64-linux/fcl-base/contnrs.ppu",
    ])
  })

  test("a file with no place stops the build before anything moves", () => {
    const stage = join(dir, "stage-lost")
    expect(() => arrangeAsWin64(unitsDir("lost", { ...installed, "etc/fppkg.cfg": byte }), stage, linux)).toThrow(/etc\/fppkg\.cfg/u)
    expect(existsSync(stage)).toBe(false)
  })

  // The first build passed every check with the RTL alone: the packages had gone to lib/fpc.
  test("the RTL alone is not a toolchain", () => {
    const all = Object.fromEntries(REQUIRED_PACKAGES.map((aName) => [`${aName}/a.ppu`, unit(0x10)]))
    expect(() => checkPackages(unitsDir("packages", all))).not.toThrow()
    expect(() => checkPackages(unitsDir("rtl-only", { "rtl/system.ppu": unit(0x10), "fcl-json/readme": byte }))).toThrow(/rtl-extra.*fcl-json/u)
  })
})

describe("the archive is the same on every build and names no machine", () => {
  const description = (aTime: number, aHome: string): string => [
    "Name=fcl-web", "Version=3.3.1", `Checksum=${aTime}`, `SourcePath=${aHome}/src/packages/fcl-web/`,
    "FPMakeOptions=-o -O2 -o -Fl/usr/lib/gcc/x86_64-linux-gnu/13", `Depends=rtl,fcl-base|${aTime + 1},httpd24|${aTime + 2}`, "",
  ].join("\n")

  test("a package description loses the time and the folder of its build and nothing else", () => {
    const one = neutralDescription(description(1798614772, "/home/a"), "/home/a/src")
    expect(one).toBe(neutralDescription(description(1798615145, "/Users/b"), "/Users/b/src"))
    expect(one.split("\n")).toEqual([
      "Name=fcl-web", "Version=3.3.1", `Checksum=${REVISION.epoch}`, "SourcePath=packages/fcl-web/",
      "FPMakeOptions=-o -O2 -o -Fl/usr/lib/gcc/x86_64-linux-gnu/13", `Depends=rtl,fcl-base|${REVISION.epoch},httpd24|${REVISION.epoch}`, "",
    ])
  })

  test("a binary that names the home folder is refused", () => {
    const bytes = (aText: string): Uint8Array => new TextEncoder().encode(aText)
    const root = unitsDir("paths", { "bin/fpc": bytes("\0/usr/lib\0"), "bin/lib.dylib": bytes("\0/Users/someone/x\0") })
    expect(() => checkNoLocalPaths(root, ["/home/other"])).not.toThrow()
    expect(() => checkNoLocalPaths(root, ["/home/other", "/Users/someone"])).toThrow(/1 files.*lib\.dylib/u)
  })
})

describe("inputs", () => {
  test("only the pinned file passes; the missing one is named with its place and origin", async () => {
    const input: Input = { file: "a.tar", dir: "in", sha256: createHash("sha256").update("good").digest("hex"), origin: "the origin" }
    expect(await inputProblem(input, dir)).toContain("the origin")
    mkdirSync(join(dir, "in"))
    writeFileSync(inputPath(input, dir), "good")
    expect(await inputProblem(input, dir)).toBeNull()
    writeFileSync(inputPath(input, dir), "goof")
    expect(await inputProblem(input, dir)).toContain("not the pinned file")
  })

  test("the revision is the one of the win64 toolchain", () => {
    const readme = readFileSync(resolve(import.meta.dir, "..", "README.md"), "utf8")
    expect(readme).toContain(`@ \`${REVISION.commit}\``)
    expect(readme).toContain(`\`fpc -iVD\` → \`${REVISION.version}\``)
    expect(SOURCES.file).toContain(REVISION.commit.slice(0, 8))
    expect(new Date(REVISION.epoch * 1000).toISOString().slice(0, 10).replaceAll("-", "/")).toBe(REVISION.version.split(" ")[1] ?? "")
  })

  test("Windows takes the same release: common.bat names its tag, not the latest one", () => {
    const common = readFileSync(resolve(import.meta.dir, "win_x64", "common.bat"), "utf8")
    expect(/FPC_MAIN_RELEASE_REF=([^"]+)"/u.exec(common)?.[1]).toBe(RELEASE_URL.split("/").at(-1))
  })

  test("two platforms, assets named as the plan has it (LMX-D2)", () => {
    expect(Object.values(TARGETS).map((aTarget) => aTarget.archive.file)).toEqual(["fpc-main-linux-x86_64.tar.gz", "fpc-main-darwin-aarch64.tar.gz"])
  })
})
