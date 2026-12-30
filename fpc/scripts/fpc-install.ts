// Puts the ready FPC toolchain into VendorsCore/fpc/fpc-main on Linux x86_64 and macOS arm64: the twin of
// win_x64/fpc_release_setup.bat. Plan linux-macos, LMX3.5 (LMX-D5). The workspace's bootstrap.sh calls it.
//
//   bun fpc-install.ts
//
// The archive is the one fpc-build.ts makes and pins: work/release-assets/<asset> when it is there, else the same file of
// the release, which is then kept in that place. Any other file is refused, wherever it came from; the present toolchain is
// replaced only by a new one that already runs. A toolchain unpacked from the pinned archive is left alone.
// FPC_RELEASE_URL -- a folder with the same assets instead of the release (a mirror); the pinned sha256 holds for it too.
// Exit codes: 1 wrong arguments      2 not a platform of this script      3 no archive, or not the pinned one
//             4 the archive did not unpack into a working compiler
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { inputPath, inputProblem, RELEASE_URL, REVISION, TARGETS, type Input, type Target } from "./fpc-build.ts"

/** Inside fpc-main: the sha256 of the archive it was unpacked from. */
export const STAMP = ".archive-sha256"

const say = (aText: string): void => console.log(`[fpc-install] ${aText}`)

/** A command that prints nothing of interest; null -- done, otherwise what went wrong. */
const run = (aCommand: string, aArgs: readonly string[]): string | null => {
  const result = spawnSync(aCommand, [...aArgs], { stdio: ["ignore", "ignore", "inherit"] })
  if (result.error !== undefined) return `${aCommand} did not start: ${result.error.message}`
  return result.status === 0 ? null : `${aCommand} failed: ${result.signal ?? `exit code ${result.status}`}`
}

const versionOf = (aToolchain: string, aTarget: Target): string => {
  const result = spawnSync(join(aToolchain, "bin", aTarget.name, "fpc"), ["-iVD"], { encoding: "utf8" })
  return result.status === 0 ? result.stdout.trim() : ""
}

export const isInstalled = (aToolchain: string, aArchive: Input): boolean => {
  const stamp = join(aToolchain, STAMP)
  return existsSync(stamp) && readFileSync(stamp, "utf8").trim() === aArchive.sha256
}

/** Leaves the pinned archive in its place, or says why it is not there. A present file that is not it is never replaced. */
export const obtainArchive = async (
  aArchive: Input, aFpcDir: string, aReleaseUrl: string, aDownload: (aUrl: string, aPath: string) => string | null,
): Promise<string | null> => {
  const path = inputPath(aArchive, aFpcDir)
  if (existsSync(path)) {
    const problem = await inputProblem(aArchive, aFpcDir)
    return problem === null ? null : `${problem}. Remove it to have the release's one downloaded`
  }
  const url = `${aReleaseUrl.replace(/\/+$/u, "")}/${aArchive.file}`
  say(`Downloading ${url}`)
  mkdirSync(resolve(path, ".."), { recursive: true })
  const part: Input = { ...aArchive, file: `${aArchive.file}.part-${process.pid}` }
  const partPath = inputPath(part, aFpcDir)
  try {
    const failure = aDownload(url, partPath)
    if (failure !== null) return `${url} was not downloaded (${failure}), and there is no local ${path}`
    const problem = await inputProblem(part, aFpcDir)
    if (problem !== null) return `${url}: ${problem}`
    renameSync(partPath, path)
    return null
  } finally {
    rmSync(partPath, { force: true })
  }
}

/** curl gives up when nothing has arrived for a minute; a slow download is not a failure. */
const download = (aUrl: string, aPath: string): string | null => run("curl", [
  "--fail", "--location", "--show-error", "--silent", "--connect-timeout", "30", "--speed-limit", "1", "--speed-time", "60", "--output", aPath, aUrl,
])

const install = async (aTarget: Target, aFpcDir: string): Promise<number> => {
  const toolchain = join(aFpcDir, "fpc-main")
  if (isInstalled(toolchain, aTarget.archive) && versionOf(toolchain, aTarget) === REVISION.version) {
    say(`FPC ${REVISION.version} for ${aTarget.name} is in place: ${toolchain}`)
    return 0
  }
  const problem = await obtainArchive(aTarget.archive, aFpcDir, process.env.FPC_RELEASE_URL || RELEASE_URL, download)
  if (problem !== null) {
    say(`Failed: ${problem}`)
    return 3
  }
  // Beside the target, so that the last step is a rename and a break before it leaves the present toolchain as it was.
  const fresh = join(aFpcDir, "work", `install-${process.pid}`)
  try {
    mkdirSync(fresh, { recursive: true })
    const unpacked = run("tar", ["-xf", inputPath(aTarget.archive, aFpcDir), "-C", fresh])
    if (unpacked !== null) {
      say(`Failed: ${unpacked}`)
      return 4
    }
    const version = versionOf(join(fresh, "fpc-main"), aTarget)
    if (version !== REVISION.version) {
      say(`Failed: the unpacked compiler answers "${version}", expected "${REVISION.version}"`)
      return 4
    }
    writeFileSync(join(fresh, "fpc-main", STAMP), `${aTarget.archive.sha256}\n`)
    if (existsSync(toolchain)) {
      say(`Replacing ${toolchain}: it is not from the pinned archive.`)
      renameSync(toolchain, join(fresh, "replaced"))
    }
    renameSync(join(fresh, "fpc-main"), toolchain)
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
  say(`Done: FPC ${REVISION.version} for ${aTarget.name}, ${toolchain}`)
  return 0
}

if (import.meta.main) {
  const target = TARGETS[`${process.platform}-${process.arch}`]
  if (process.argv.length > 2) {
    say("Usage: bun fpc-install.ts")
    process.exitCode = 1
  } else if (target === undefined) {
    say(`${process.platform}-${process.arch}: this script serves ${Object.keys(TARGETS).join(" and ")}; Windows has win_x64/fpc_release_setup.bat`)
    process.exitCode = 2
  } else {
    try {
      process.exitCode = await install(target, resolve(import.meta.dir, ".."))
    } catch (error) {
      say(`Failed: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 4
    }
  }
}
