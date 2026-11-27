// Harnesses on this machine, their installed versions, and the versions the harness facts
// (docs/harnesses.md) were verified with: the CLI's own record, or the user's (`verify --record`).
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import bundled from "./harnesses.json" with { type: "json" }

export interface HarnessEntry {
  readonly id: string
  readonly name: string
  readonly detect: { readonly cmd?: ReadonlyArray<string>; readonly newestDirIn?: string; readonly plist?: string }
  readonly verified: string
  readonly verifiedOn: string
  readonly verifyModel?: string
  readonly slowMcp?: string
  readonly note?: string
}

export const HARNESSES = [
  { id: "claude", name: "Claude Code", adapter: true, dirs: [".claude"], bins: ["claude"] },
  { id: "codex", name: "Codex", adapter: true, dirs: [".codex"], bins: ["codex"] },
  { id: "kimi", name: "Kimi Code", adapter: true, dirs: [".kimi-code"], bins: ["kimi"] },
  { id: "gemini", name: "Gemini CLI", adapter: false, dirs: [".gemini"], bins: ["gemini"], note: "reads GEMINI.md by default, not AGENTS.md" },
  { id: "opencode", name: "OpenCode", adapter: false, dirs: [".config/opencode"], bins: ["opencode"] },
  { id: "pi", name: "Pi", adapter: false, dirs: [".pi"], bins: ["pi"] },
  { id: "vibe", name: "Mistral Vibe", adapter: false, dirs: [".vibe"], bins: ["vibe"] },
  { id: "cursor", name: "Cursor CLI", adapter: false, dirs: [], bins: ["cursor-agent"] },
  { id: "copilot", name: "GitHub Copilot CLI", adapter: false, dirs: [".copilot"], bins: ["copilot"] },
  { id: "droid", name: "Factory Droid", adapter: false, dirs: [".factory"], bins: ["droid"] },
  { id: "qwen", name: "Qwen Code", adapter: false, dirs: [".qwen"], bins: ["qwen"] },
  { id: "amp", name: "Amp", adapter: false, dirs: [], bins: ["amp"] },
  { id: "goose", name: "Goose", adapter: false, dirs: [], bins: ["goose"] }
] as const

export const onPath = (bin: string) => (process.env.PATH ?? "").split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, bin)))
export const detectHarnesses = (home: string) => HARNESSES.filter((h) => h.dirs.some((d) => fs.existsSync(path.join(home, d))) || h.bins.some(onPath))

export const cmpVersion = (a: string, b: string) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

export const installedVersion = (detect: HarnessEntry["detect"], home: string): string | undefined => {
  try {
    if (detect.cmd) {
      if (!onPath(detect.cmd[0]!)) return undefined
      const out = execFileSync(detect.cmd[0]!, detect.cmd.slice(1), { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] })
      return out.match(/\d+\.\d+\.\d+/)?.[0]
    }
    if (detect.newestDirIn) {
      const dir = detect.newestDirIn.replace(/^~(?=\/)/, home)
      return fs.readdirSync(dir).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(cmpVersion).at(-1)
    }
    if (detect.plist && fs.existsSync(detect.plist)) {
      return execFileSync("plutil", ["-extract", "CFBundleShortVersionString", "raw", detect.plist], { encoding: "utf8", timeout: 10000 }).trim().match(/\d+\.\d+\.\d+/)?.[0]
    }
  } catch {
    // not installed or not readable
  }
  return undefined
}

/** The user's own record, if any: $XDG_STATE_HOME/toolbox/harnesses.json. */
export const userRecordFile = (state: string) => path.join(state, "harnesses.json")

/** The entries: the CLI's record, with the user's verified versions taking precedence. */
export const harnessEntries = (state: string): Array<HarnessEntry> => {
  const base = (bundled as { entries: Array<HarnessEntry> }).entries
  let own: Array<Partial<HarnessEntry> & { id: string }> = []
  try {
    own = (JSON.parse(fs.readFileSync(userRecordFile(state), "utf8")) as { entries: typeof own }).entries
  } catch {
    own = []
  }
  return base.map((e) => ({ ...e, ...own.find((o) => o.id === e.id) }))
}

export const versionChecks = (state: string, home: string, ids?: ReadonlyArray<string>) =>
  harnessEntries(state)
    .filter((e) => !ids || ids.includes(e.id))
    .flatMap((e) => {
      const installed = installedVersion(e.detect, home)
      return installed ? [{ ...e, installed, cmp: cmpVersion(installed, e.verified) }] : []
    })
