// Builds the workspace's FPC on Linux x86_64 and macOS arm64 and packs it for the release.
// Plan linux-macos, LMX3.3 (LMX-D5): the same revision and layout as win64, which fpc_main_build.bat still builds.
//
//   bun fpc-build.ts                       build, check, pack into work/release-assets
//   bun fpc-build.ts --check-units <dir>   only the RELEASE=1 check of an existing units folder
//
// Nothing is downloaded: both inputs are local files whose sha256 is pinned below, and a missing one is named together
// with the folder it belongs in. Each run starts from freshly unpacked sources and leaves its log in work/build-<target>/.
// Exit codes: 1 wrong arguments      2 not a platform this script builds for      3 an input is missing or is not the pinned one
//             4 unpacking or make failed            5 the result did not pass its checks               6 packing failed
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { availableParallelism, homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"

const FPC_DIR = resolve(import.meta.dir, "..")

export interface Input {
  readonly file: string
  /** Relative to VendorsCore/fpc. */
  readonly dir: string
  readonly sha256: string
  readonly origin: string
}

/** The revision of the toolchain; win64's is in README.md, «Current staged toolchain». */
export const REVISION = {
  commit: "ea5abcd3b757d87f7db67341120a430cc3a358af",
  /** The time of the commit: the compiler writes it into `fpc -iD` instead of the day of the build. */
  epoch: 1795195242,
  /** What `fpc -iVD` answers. */
  version: "3.3.1 2026/11/20",
} as const

export const SOURCES: Input = {
  file: "fpc-main-src-ea5abcd3.tar.gz",
  dir: "work/release-assets",
  sha256: "ba552cefa6fe8c4b5cf11a3e18271ce4caeef2d35877e7b418dbcc2c24c112d0",
  origin: `git -c core.autocrlf=false -c core.eol=lf archive --prefix=fpc-main-src-ea5abcd3/ ${REVISION.commit}`,
}
const SOURCES_ROOT = "fpc-main-src-ea5abcd3"

/** The release of the win64 toolchain of the same revision, built with RELEASE=1 too. */
export const RELEASE_URL = "https://github.com/Keksov/VendorsCore/releases/download/fpc-3.3.1-20261120-o2"

export interface Target {
  /** FPC's own name: bin/<name>, units/<name>. */
  readonly name: string
  readonly compiler: string
  /** What this script makes; fpc-install.ts takes no other file. A new build of it means a new sha256 here. */
  readonly archive: Input
  readonly bootstrap: Input
  /** The archives inside the bootstrap one, outermost first; the last holds bin/ and lib/fpc/3.2.2/. */
  readonly nested: readonly string[]
}

export const TARGETS: Readonly<Record<string, Target>> = {
  "linux-x64": {
    name: "x86_64-linux",
    compiler: "ppcx64",
    archive: {
      file: "fpc-main-linux-x86_64.tar.gz",
      dir: "work/release-assets",
      sha256: "c1b4ce728c9a6011f04ae8bf8219eddf2fcfdd99153203877ba85859f715fb30",
      origin: `${RELEASE_URL}/fpc-main-linux-x86_64.tar.gz`,
    },
    bootstrap: {
      file: "fpc-3.2.2.x86_64-linux.tar",
      dir: "downloads",
      sha256: "5adac308a5534b6a76446d8311fc340747cbb7edeaacfe6b651493ff3fe31e83",
      origin: "https://downloads.freepascal.org/fpc/dist/3.2.2/x86_64-linux/fpc-3.2.2.x86_64-linux.tar",
    },
    nested: ["fpc-3.2.2.x86_64-linux/binary.x86_64-linux.tar", "base.x86_64-linux.tar.gz"],
  },
  "darwin-arm64": {
    name: "aarch64-darwin",
    compiler: "ppca64",
    archive: {
      file: "fpc-main-darwin-aarch64.tar.gz",
      dir: "work/release-assets",
      sha256: "72a385534fbd5d3ca66b673a963699c26327bf22b767a81d6e9d87a990337483",
      origin: `${RELEASE_URL}/fpc-main-darwin-aarch64.tar.gz`,
    },
    bootstrap: {
      file: "fpc-3.2.2.aarch64-darwin.tar",
      dir: "downloads",
      sha256: "70e93eef29e46a5f7ff24c9689f9e82f3449ae805bc890dcf7709d85bfd1eecf",
      origin: "https://downloads.freepascal.org/fpc/dist/3.2.2/aarch64-darwin/fpc-3.2.2.aarch64-darwin.tar",
    },
    nested: ["fpc-3.2.2.aarch64-darwin/binary.aarch64-darwin.tar", "base.aarch64-darwin.tar.gz"],
  },
}

class Failure extends Error {
  constructor(readonly code: number, aMessage: string) {
    super(aMessage)
  }
}

const say = (aText: string): void => console.log(`[fpc-build] ${aText}`)

/** Reads by pieces: the archives are of a hundred megabytes. */
const sha256Of = async (aPath: string): Promise<string> => {
  const hash = createHash("sha256")
  for await (const chunk of Bun.file(aPath).stream()) hash.update(chunk)
  return hash.digest("hex")
}

export const inputPath = (aInput: Input, aFpcDir: string): string => join(aFpcDir, aInput.dir, aInput.file)

/** What is wrong with the input; null -- it is the pinned file. */
export const inputProblem = async (aInput: Input, aFpcDir: string): Promise<string | null> => {
  const path = inputPath(aInput, aFpcDir)
  if (!existsSync(path)) return `${path} is missing. It comes from: ${aInput.origin}`
  const actual = await sha256Of(path)
  return actual === aInput.sha256 ? null : `${path} is not the pinned file: sha256 ${actual}, expected ${aInput.sha256}`
}

/**
 * Was this .ppu compiled with -Ur, that is with RELEASE=1? null -- not a layout this function knows.
 * The makefiles add -O2 only together with -Ur, and without RELEASE=1 everything still builds, silently unoptimized.
 * The layout is that of win_x64/fpc_check_release.ps1: a 40-byte header, then entry 242, whose flags hold mf_release.
 */
export const isReleaseUnit = (aHead: Uint8Array): boolean | null => {
  if (aHead.length < 52 || String.fromCharCode(...aHead.subarray(0, 3)) !== "PPU" || aHead[45] !== 242) return null
  return ((aHead[51] ?? 0) & 0x10) !== 0
}

/** The number of units; throws when there are none, or one of them is not a release one. */
export const checkUnits = (aUnitsDir: string): number => {
  const units = existsSync(aUnitsDir)
    ? readdirSync(aUnitsDir, { recursive: true }).map(String).filter((aFile) => aFile.endsWith(".ppu")).sort()
    : []
  if (units.length === 0) throw new Error(`no .ppu under ${aUnitsDir}`)
  const verdicts = units.map((aFile) => ({ file: aFile, release: isReleaseUnit(readFileSync(join(aUnitsDir, aFile)).subarray(0, 52)) }))
  const unknown = verdicts.find((aUnit) => aUnit.release === null)
  if (unknown !== undefined) throw new Error(`unknown .ppu layout, update isReleaseUnit: ${unknown.file}`)
  const plain = verdicts.filter((aUnit) => aUnit.release === false).map((aUnit) => aUnit.file)
  if (plain.length > 0) {
    throw new Error(`${plain.length} of ${units.length} units were built without RELEASE=1: ${plain.slice(0, 5).join(", ")}`)
  }
  return units.length
}

/** The compiler itself leaves no .ppu in the toolchain, so its optimization is seen only in make's log. */
export const checkCompilerLog = (aLog: string): number => {
  const builds = aLog.split("\n").filter((aLine) => /\s-\S/u.test(aLine) && /(?:^|\s)pp\.pas(?:\s|$)/u.test(aLine))
  if (builds.length === 0) throw new Error("make's log has no line that compiles pp.pas")
  const plain = builds.filter((aLine) => !/(?:^|\s)-O2(?:\s|$)/u.test(aLine))
  if (plain.length > 0) throw new Error(`the compiler was built without -O2: ${plain[0]?.slice(0, 200)}`)
  return builds.length
}

/** Packages the workspace's own programs name in their configs; without this list a toolchain of the RTL alone passes. */
export const REQUIRED_PACKAGES = [
  "rtl", "rtl-extra", "rtl-generics", "rtl-objpas", "rtl-unicode", "fcl-base", "fcl-json", "fcl-process", "fcl-xml", "fftw",
] as const

export const checkPackages = (aUnitsDir: string): void => {
  const absent = REQUIRED_PACKAGES.filter((aName) => {
    const dir = join(aUnitsDir, aName)
    return !existsSync(dir) || !readdirSync(dir).some((aFile) => aFile.endsWith(".ppu"))
  })
  if (absent.length > 0) throw new Error(`no units of ${absent.join(", ")} under ${aUnitsDir}`)
}

const filesUnder = (aDir: string): readonly string[] =>
  readdirSync(aDir, { recursive: true }).map((aFile) => String(aFile).replaceAll("\\", "/")).filter((aFile) => !lstatSync(join(aDir, aFile)).isDirectory()).sort()

/**
 * Moves what `make install` spread over a unix prefix -- bin, lib/fpc/<version>, share -- into the layout of win64: bin/<target>,
 * units/<target>, fpmkinst, msg, doc. A file that has no place here is an error, not a silent loss.
 */
export const arrangeAsWin64 = (aPrefix: string, aStage: string, aTarget: Pick<Target, "name" | "compiler">): void => {
  const version = REVISION.version.split(" ")[0] ?? ""
  const bin = `bin/${aTarget.name}`
  const place = (aFile: string): string | null => {
    const moved: readonly (readonly [RegExp, string])[] = [
      // `fpc` looks for the compiler beside itself first.
      [new RegExp(`^lib/fpc/${version}/(${aTarget.compiler})$`, "u"), bin],
      [new RegExp(`^lib/fpc/${version}/((?:units|fpmkinst|msg)/.+)$`, "u"), "."],
      [/^bin\/([^/]+)$/u, bin],
      [/^lib\/(lib[^/]+\.(?:so|dylib))$/u, bin],
      [/^lib\/fpc\/lexyacc\/([^/]+)$/u, bin],
      [/^share\/doc\/(?:fpc-[^/]+\/)?(.+)$/u, "doc"],
    ]
    for (const [pattern, into] of moved) {
      const name = pattern.exec(aFile)?.[1]
      if (name !== undefined) return into === "." ? name : `${into}/${name}`
    }
    return null
  }
  // The script that would write an fpc.cfg: every product is built with -n and its own config.
  const files = filesUnder(aPrefix).filter((aFile) => aFile !== `lib/fpc/${version}/samplecfg`)
  const lost = files.filter((aFile) => place(aFile) === null)
  if (lost.length > 0) throw new Error(`make install left files this script has no place for: ${lost.slice(0, 5).join(", ")}`)
  for (const file of files) {
    const to = join(aStage, place(file) ?? "")
    if (existsSync(to)) throw new Error(`two files of make install claim ${to}`)
    mkdirSync(dirname(to), { recursive: true })
    renameSync(join(aPrefix, file), to)
  }
}

/**
 * A package description (.fpm) made the same for every build: its "checksums", own and of the packages it depends on, are the
 * time of the build, and its SourcePath is a folder of the building machine. Nothing else in the toolchain differs from build to build.
 */
export const neutralDescription = (aText: string, aSourcesDir: string): string =>
  aText.replace(/^Checksum=\d+$/mu, `Checksum=${REVISION.epoch}`)
    .replace(/^Depends=.*$/mu, (aLine) => aLine.replace(/\|\d+(?=,|$)/gu, `|${REVISION.epoch}`))
    .replaceAll(`${aSourcesDir}/`, "")

/** The archive is published: a path of the building machine, with the name of its user, must not be in it. */
export const checkNoLocalPaths = (aDir: string, aPaths: readonly string[]): void => {
  const found = filesUnder(aDir).filter((aFile) => {
    const bytes = readFileSync(join(aDir, aFile))
    return aPaths.some((aPath) => bytes.includes(aPath))
  })
  if (found.length > 0) throw new Error(`${found.length} files name a folder of this machine: ${found.slice(0, 5).join(", ")}`)
}

/** The one line a command prints. */
const answer = (aCommand: string, ...aArgs: readonly string[]): string => {
  const run = spawnSync(aCommand, [...aArgs], { encoding: "utf8" })
  if (run.status !== 0) throw new Failure(4, `${aCommand} ${aArgs.join(" ")} failed: ${run.stderr ?? run.error?.message ?? ""}`)
  return run.stdout.trim()
}

const unpack = (aArchive: string, aInto: string): void => {
  mkdirSync(aInto, { recursive: true })
  answer("tar", "-xf", aArchive, "-C", aInto)
}

const build = async (aTarget: Target): Promise<void> => {
  for (const input of [SOURCES, aTarget.bootstrap]) {
    const problem = await inputProblem(input, FPC_DIR)
    if (problem !== null) throw new Failure(3, problem)
  }
  say("Inputs are the pinned ones.")

  const work = join(FPC_DIR, "work", `build-${aTarget.name}`)
  rmSync(work, { recursive: true, force: true })
  unpack(inputPath(SOURCES, FPC_DIR), work)
  const bootstrap = join(work, "bootstrap")
  let archive = inputPath(aTarget.bootstrap, FPC_DIR)
  for (const inner of aTarget.nested) {
    unpack(archive, bootstrap)
    archive = join(bootstrap, inner)
  }
  unpack(archive, bootstrap)

  const sources = join(work, SOURCES_ROOT)
  const prefix = join(work, "prefix")
  const stage = join(work, "stage", "fpc-main")
  const emptyDir = join(work, "no-config")
  mkdirSync(emptyDir)
  const starting = join(bootstrap, "lib", "fpc", "3.2.2", aTarget.compiler)
  const jobs = availableParallelism()
  // `-n` is not on every line of the makefiles: an fpc.cfg of the machine must not get in.
  const env: Record<string, string | undefined> = {
    ...process.env, LC_ALL: "C", TZ: "UTC", SOURCE_DATE_EPOCH: String(REVISION.epoch), PPC_CONFIG_PATH: emptyDir, HOME: emptyDir,
  }
  for (const name of ["FPCDIR", "FPCOPT", "OPT", "PP", "FPC", "MAKEFLAGS"]) delete env[name]

  const logPath = join(work, "make.log")
  const make = (aGoal: string, aCompiler: string): void => {
    const args = [
      "-C", sources, aGoal, "RELEASE=1", "SNAPSHOT=1", `FPC=${aCompiler}`, `FPMAKEOPT=-T ${jobs}`,
      `INSTALL_PREFIX=${prefix}`,
      // The linker of macOS is told where the SDK is; the makefiles do not ask for it themselves.
      ...(process.platform === "darwin" ? [`OPT=-XR${answer("xcrun", "--show-sdk-path")}`] : []),
    ]
    say(`make ${aGoal} (${jobs} jobs), log: ${logPath}`)
    const started = Date.now()
    const log = openSync(logPath, "a")
    const run = spawnSync("make", args, { env, stdio: ["ignore", log, log] })
    closeSync(log)
    if (run.status !== 0) {
      const tail = readFileSync(logPath, "utf8").trimEnd().split("\n").slice(-25).join("\n")
      throw new Failure(4, `make ${aGoal} failed (${run.error?.message ?? `exit code ${run.status}`}):\n${tail}`)
    }
    say(`make ${aGoal}: ${Math.round((Date.now() - started) / 1000)} s`)
  }
  make("all", starting)
  make("install", join(sources, "compiler", aTarget.compiler))

  try {
    arrangeAsWin64(prefix, stage, aTarget)
    const binDir = join(stage, "bin", aTarget.name)
    const descriptions = join(stage, "fpmkinst", aTarget.name)
    for (const file of filesUnder(descriptions)) {
      const path = join(descriptions, file)
      writeFileSync(path, neutralDescription(readFileSync(path, "utf8"), sources))
    }
    // The linker of macOS writes into a library the full path it was linked at; the tool signs the changed file anew.
    for (const file of filesUnder(binDir).filter((aFile) => aFile.endsWith(".dylib"))) {
      answer("install_name_tool", "-id", `@rpath/${file}`, join(binDir, file))
    }
    checkNoLocalPaths(stage, [FPC_DIR, homedir()])
    const lines = checkCompilerLog(readFileSync(logPath, "utf8"))
    const units = checkUnits(join(stage, "units", aTarget.name))
    checkPackages(join(stage, "units", aTarget.name))
    const version = answer(join(binDir, "fpc"), "-iVD")
    if (version !== REVISION.version) throw new Error(`fpc -iVD answers "${version}", expected "${REVISION.version}"`)
    const target = answer(join(binDir, "fpc"), "-iTPTO").replace(" ", "-")
    if (target !== aTarget.name) throw new Error(`fpc builds for ${target}, expected ${aTarget.name}`)
    say(`Checked: ${units} units with RELEASE=1, -O2 in ${lines} builds of the compiler, ${version}, ${target}.`)
  } catch (error) {
    throw error instanceof Failure ? error : new Failure(5, error instanceof Error ? error.message : String(error))
  }

  pack(stage, aTarget.archive, work)
}

/** The archive holds fpc-main/ -- what lies in VendorsCore/fpc/fpc-main -- in a fixed order, with no owner and one time. */
const pack = (aStage: string, aArchive: Input, aWork: string): void => {
  const asset = inputPath(aArchive, FPC_DIR)
  const root = resolve(aStage, "..")
  const files = filesUnder(aStage).map((aFile) => relative(root, join(aStage, aFile)))
  const list = join(aWork, "pack.list")
  writeFileSync(list, `${files.join("\n")}\n`)
  const owner = process.platform === "darwin"
    ? ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""]
    : ["--owner=0", "--group=0", "--numeric-owner"]
  const tarPath = join(aWork, "pack.tar")
  const stamp = new Date(REVISION.epoch * 1000).toISOString().replace(/[-:T]/gu, "").replace(/(\d\d)\.\d+Z$/u, ".$1")
  for (const [command, ...args] of [
    ["find", aStage, "-exec", "touch", "-h", "-t", stamp, "{}", "+"],
    ["tar", "--format=ustar", ...owner, "-cf", tarPath, "-C", root, "-T", list],
    ["gzip", "-n", "-9", "-f", tarPath],
  ] as const) {
    // COPYFILE_DISABLE: the tar of macOS otherwise adds ._ files with extended attributes.
    const run = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, TZ: "UTC", COPYFILE_DISABLE: "1" } })
    if (run.status !== 0) throw new Failure(6, `${command} failed: ${run.stderr ?? run.error?.message ?? ""}`)
  }
  renameSync(`${tarPath}.gz`, asset)
  const sha256 = createHash("sha256").update(readFileSync(asset)).digest("hex")
  say(`Ready: ${asset}, ${files.length} files, ${statSync(asset).size} bytes`)
  say(`sha256 ${sha256}${sha256 === aArchive.sha256 ? ", the pinned one" : `; the pinned one is ${aArchive.sha256} -- fpc-install.ts will refuse this archive`}`)
}

const main = async (aArgs: readonly string[]): Promise<void> => {
  if (aArgs[0] === "--check-units" && aArgs[1] !== undefined && aArgs.length === 2) {
    try {
      say(`OK: ${checkUnits(resolve(aArgs[1]))} units, all built with RELEASE=1.`)
    } catch (error) {
      throw new Failure(5, error instanceof Error ? error.message : String(error))
    }
    return
  }
  if (aArgs.length > 0) throw new Failure(1, "Usage: bun fpc-build.ts [--check-units <dir>]")
  const target = TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) {
    throw new Failure(2, `${process.platform}-${process.arch}: this script builds on ${Object.keys(TARGETS).join(" and ")}; Windows has win_x64/fpc_main_build.bat`)
  }
  await build(target)
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[fpc-build] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(error instanceof Failure ? error.code : 4)
  }
}
