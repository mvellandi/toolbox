// `tbx update` (fetch every source and npm version, then report) and `tbx upgrade` (apply what
// changed upstream to a collection's recipes). Upgrade never pushes; it commits when the
// collection is a git repository, and says how to undo.
import { createInterface } from "node:readline/promises"
import nodePath from "node:path"
import { Console, Effect, FileSystem, Option, Path } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { cachedSource } from "../acquisition/cache.ts"
import { readFolder } from "../acquisition/folder.ts"
import { Git, objectId, pullFastForward, unreadable } from "../acquisition/git.ts"
import { fetchMissingFollowed } from "./collection.ts"
import { compareNpm, refreshNpm } from "../acquisition/npm.ts"
import { describe } from "../curation/build.ts"
import { EditRefused, sourceHead } from "../curation/edit.ts"
import type { AddedRow, ManifestRow, ServerRow, SkillRow } from "../curation/outdated.ts"
import { installers, outdatedRows, prefetchFollowed, serverPins } from "../curation/outdated.ts"
import { entryWrite, withEntries } from "../curation/catalog.ts"
import { allowOf, authorizeImport, movedApproval, refusalLines, serverInput } from "../curation/gate.ts"
import { proposalProblem, reviewItem } from "../curation/review-packet.ts"
import type { ReviewItem } from "../curation/review-packet.ts"
import { Reviewer } from "../curation/reviewer.ts"
import { applyWrites, json as jsonText, settle } from "../curation/settle.ts"
import { affectedSelections } from "../curation/selection-edits.ts"
import { toolboxPluginName } from "../store/schema.ts"
import type { Write } from "../curation/settle.ts"
import type { CatalogEntry } from "../store/catalog-schema.ts"
import { SERVER_PART } from "../store/catalog-schema.ts"
import { accessOf } from "../store/schema.ts"
import type { Recipe } from "../store/recipe.ts"
import { lastSegment } from "../store/recipe.ts"
import { collectionRoot, Store } from "../store/store.ts"
import { addedNote, manifestNote, pendingKey, reviewHint, SERVER_WHY, serverNote, skillNotes, summary } from "./outdated.ts"
import { inCollection, json, store, withCollection } from "./shared.ts"


/** Fetches each source; a source that cannot be fetched is reported, the others go on. */
const fetchSources = Effect.fnUntraced(function*(ids: Iterable<string>, progress = false) {
  const failures: Array<{ id: string; reason: string }> = []
  const sources = [...ids]
  for (const [index, id] of sources.entries()) {
    if (progress) yield* Console.log(`Fetching ${id} (${index + 1} of ${sources.length})`)
    const keep = (e: unknown) => Effect.sync(() => void failures.push({ id, reason: describe(e).replace(new RegExp(`^(?:cannot fetch )?${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*`), "") }))
    yield* sourceHead(id, true).pipe(Effect.asVoid, Effect.catch(keep))
  }
  return failures
})

/** A source that could not be fetched, by its id, and what depends on it: the plugins compare with the copy fetched earlier. */
const notFetched = Effect.fnUntraced(function*(f: { id: string; reason: string }) {
  const users = (yield* (yield* Store).recipes).filter((r) => r.recipe.parts.some((p) => p.source === f.id) || r.recipe.follows?.source === f.id).map((r) => r.plugin)
  const effect = users.length ? `Used by ${users.join(", ")}: compared with the copy fetched earlier, so newer upstream changes are missing.` : "No plugin uses it."
  return `not fetched: source \`${f.id}\`: ${f.reason.replace(/\.?\s*$/, ".")} ${effect}`
})

/** Followed collections `update` could not download before reading (set by its wrapper). */
let downloadFailures: ReadonlyArray<string> = []

export const update = Command.make(
  "update",
  { json, store },
  Effect.fn("update")(function*({ json }) {
    const s = yield* Store
    // Followed collections first: they may bring new sources. (Missing ones were downloaded before the collections were read.)
    const followed: Array<{ url: string; updated: boolean; error?: string }> = downloadFailures.map((error) => ({ url: error.replace(/^cannot (?:read|fetch) (\S+?):.*$/s, "$1"), updated: false, error }))
    for (const m of s.members.filter((x) => x.followed)) {
      const url = Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url })
      const error = yield* pullFastForward(m.root).pipe(Effect.as(undefined), Effect.catchTag("FetchFailed", (e) => Effect.succeed(unreadable(url, e.reason))))
      followed.push({ url, updated: !error, ...(error && { error }) })
    }
    if (!json) for (const f of followed) yield* Console.log(`Followed collection ${f.url}: ${f.updated ? "updated" : `not updated: ${f.error}`}.`)
    const ids = Object.keys(yield* s.sources)
    const failures = yield* fetchSources(ids, !json && process.stdout.isTTY)
    yield* prefetchFollowed()
    const pins = yield* serverPins
    yield* refreshNpm([...pins.map((p) => p.package), ...(yield* installers).map((i) => i.package)])
    // What changed, per collection the user edits (a followed one changes upstream).
    const own = s.members.filter((m) => !m.followed)
    const rows = []
    for (const m of own) rows.push({ collection: m.root, rows: yield* inCollection(m)(outdatedRows()) })
    if (json) {
      const out = own.length === 1 ? rows[0]!.rows : rows
      yield* Console.log(JSON.stringify(followed.length ? { followed, outdated: out } : out, null, 2))
    } else {
      yield* Console.log(`Fetched ${ids.length - failures.length} of ${ids.length} sources and the npm versions of ${pins.length} pinned servers.`)
      for (const f of failures) yield* Console.log(`  ${yield* notFetched(f)}`)
      for (const r of rows) yield* Console.log(`${own.length > 1 ? `${r.collection}: ` : ""}${summary(r.rows)}`)
    }
    const stale = followed.filter((f) => !f.updated)
    if (stale.length) return yield* new EditRefused({ reason: `${stale.length} followed collection(s) could not be updated (see above)` })
  }, (effect, input) =>
    // A followed collection the cache lacks is downloaded before the collections are read.
    fetchMissingFollowed.pipe(
      Effect.tap((f) => Effect.sync(() => (downloadFailures = f))),
      Effect.provide(Git.layer),
      Effect.flatMap(() => withCollection(effect, input).pipe(Effect.provide(Reviewer.layer)))
    ))
).pipe(Command.withDescription("Fetch every source and the npm versions of pinned servers, then report what changed (applies nothing)"))

type Item = (SkillRow | AddedRow | ManifestRow | (ServerRow & { readonly arg: string })) & {
  recommended?: boolean
  /** Read by the reviewer (`--review`): applied only on its recommendation. */
  underReview?: boolean
  proposal?: { description: string | null; short: string | null }
  /** Why the catalog holds it: the part has no allow (a new part needs `tbx catalog allow`). */
  held?: string | undefined
}

/** The id an item has for the reviewer, and in what is printed. */
const keyOf = (i: Item) => pendingKey(i)
/** git's empty tree: a diff from it shows every file of a new folder. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

const ask = (question: string) =>
  Effect.promise(async () => {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      return (await rl.question(question)).trim().toLowerCase()
    } finally {
      rl.close()
    }
  })

interface UpgradeInput {
  readonly names: ReadonlyArray<string>
  readonly reviewed: boolean
  readonly review: boolean
  readonly preview: boolean
  readonly diff: boolean
  readonly yes: boolean
  readonly noCommit: boolean
}

/** `tbx upgrade` in one collection. */
const upgradeIn = Effect.fnUntraced(function*({ names, reviewed, review, preview, diff, yes, noCommit }: UpgradeInput, collections: Store["Service"]) {
    const s = yield* Store
    const git = yield* Git
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const all = yield* s.recipes
    const pins = yield* serverPins
    for (const n of names) {
      if (!all.some((r) => r.plugin === n) && !pins.some((p) => p.id === n)) {
        return yield* new EditRefused({ reason: `${n} is neither a plugin with a recipe nor a pinned server (servers/<id>.json)` })
      }
    }
    const tPlugins = names.length ? all.filter((r) => names.includes(r.plugin)) : all
    const tPins = names.length ? pins.filter((p) => names.includes(p.id)) : pins

    // Uncommitted changes in what upgrade would change and commit stop it.
    const isGit = yield* fs.exists(path.join(s.root, ".git"))
    const commit = isGit && !noCommit && !preview
    const dirty = (yield* git.run(s.root, ["status", "--porcelain", "--", "plugins", "servers", "catalog"])).stdout.split("\n").filter(Boolean).map((l) => l.slice(3))
    const dirtyTargets = commit ? dirty.filter((f) => tPlugins.some((r) => f.startsWith(`plugins/${r.plugin}/`)) || f.startsWith("servers/") || f.endsWith("/entry.json")) : []
    if (dirtyTargets.length) {
      return yield* new EditRefused({ reason: `uncommitted changes in what upgrade would change and commit:\n  ${dirtyTargets.join("\n  ")}\nCommit or stash them first (or pass --no-commit).` })
    }

    // Like `brew upgrade`, fetch first.
    const sources = new Set(tPlugins.flatMap((r) => r.recipe.parts.map((p) => p.source)))
    const failures = yield* fetchSources(sources)
    for (const f of failures) yield* Console.log(yield* notFetched(f))
    // Repeated at the end, so that the outcome does not read as complete.
    const partial = failures.length ? `Not fetched: ${failures.map((f) => `\`${f.id}\``).join(", ")} (see the top): changes upstream since the last fetch are not included.` : undefined
    yield* prefetchFollowed()
    yield* refreshNpm(tPins.map((p) => p.package))
    const rows = yield* outdatedRows()
    const items: Array<Item> = []
    for (const r of rows) {
      if (r.kind === "skill" && tPlugins.some((t) => t.plugin === r.plugin) && r.class !== "current") items.push({ ...r })
      if ((r.kind === "added" || r.kind === "manifest") && tPlugins.some((t) => t.plugin === r.plugin)) items.push({ ...r })
      if (r.kind === "server" && r.state === "newer") {
        const pin = tPins.find((p) => p.id === r.id && p.package === r.package)
        if (pin) items.push({ ...r, arg: pin.arg })
      }
    }
    if (!items.length) {
      yield* Console.log(`${names.length ? `Up to date: ${names.join(", ")}.` : "Up to date."}${partial ? `\n${partial}` : ""}`)
      return
    }

    const heads = new Map<string, { repo: string; head: string }>()
    for (const id of sources) {
      const src = (yield* s.sources)[id]
      const h = src ? yield* cachedSource(id, src) : Option.none()
      if (Option.isSome(h)) heads.set(id, h.value)
    }
    const partOf = (i: SkillRow) => all.find((r) => r.plugin === i.plugin)!.recipe.parts.find((p) => p.to === i.part)!

    // The catalog: a part moves only when it has an allow (which the upgrade then moves); a new part needs its own allow.
    const catalog = yield* s.catalog
    const inputAt = Effect.fnUntraced(function*(source: string, path: string) {
      const at = heads.get(source)
      const id = at ? yield* objectId(at.repo, at.head, path) : Option.none<string>()
      return Option.isSome(id) ? `git:${id.value}` : undefined
    })
    for (const i of items) {
      if (i.kind === "skill" && i.class !== "kept") {
        // Approved now, or already approved at the new input (read ahead of the upgrade).
        const p = partOf(i)
        const now = authorizeImport(catalog, p.source, [{ path: p.path, input: p.input }])
        if (now.length && authorizeImport(catalog, p.source, [{ path: p.path, input: yield* inputAt(p.source, p.path) }]).length) i.held = refusalLines(p.source, now)[0]
      } else if (i.kind === "added") {
        const refused = authorizeImport(catalog, i.source, [{ path: i.path, input: yield* inputAt(i.source, i.path) }])
        if (refused.length) i.held = `new upstream: ${refusalLines(i.source, refused)[0]}`
      } else if (i.kind === "server") {
        const refused = authorizeImport(catalog, i.id, [{ path: SERVER_PART, input: allowOf(catalog, i.id, SERVER_PART)?.input }])
        if (refused.length) i.held = refusalLines(i.id, refused)[0]
      }
    }
    // The files of both versions, so that diffs can be shown (a blobless cache lacks them).
    const diffOf = Effect.fnUntraced(function*(i: SkillRow, file?: string) {
      const part = partOf(i), at = heads.get(i.source)!
      yield* readFolder(at.repo, part.revision, part.path, { fetch: true }).pipe(Effect.ignore)
      yield* readFolder(at.repo, at.head, part.path, { fetch: true }).pipe(Effect.ignore)
      return (yield* git.run(at.repo, ["diff", part.revision, at.head, "--", file ?? part.path])).stdout
    })
    /** What an item changes, as a diff: a skill's two versions, every file of an added folder, the followed plugin's manifest. */
    const itemDiff = Effect.fnUntraced(function*(i: SkillRow | AddedRow | ManifestRow) {
      if (i.kind === "skill") return yield* diffOf(i)
      const at = heads.get(i.source)!
      if (i.kind === "added") return (yield* git.run(at.repo, ["diff", EMPTY_TREE, at.head, "--", i.path])).stdout
      const f = all.find((r) => r.plugin === i.plugin)!.recipe.follows!
      return (yield* git.run(at.repo, ["diff", f.revision, at.head, "--", ...["plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".cursor-plugin/plugin.json", "gemini-extension.json"].map((m) => `${i.path}/${m}`)])).stdout
    })

    // --review: the reviewer reads every changed part, ready ones too. Only what it recommends is
    // applied: a hold, no answer, a failure or an item it may not receive stays out, also with --yes.
    if (review && !reviewed) {
      const sourceList = yield* s.sources
      const toReview = items.filter((i): i is (SkillRow | AddedRow | ManifestRow) & Item =>
        i.kind !== "server" && i.held === undefined && heads.has(i.source) &&
        (i.kind !== "skill" || (i.class !== "kept" && (i.upstream !== "unchanged" || i.needsReview))))
      const packets: Array<ReviewItem> = []
      for (const i of toReview) {
        i.underReview = true
        const access = sourceList[i.source] ? accessOf(sourceList[i.source]!) : "private"
        if (i.kind === "added") {
          packets.push(reviewItem({ id: keyOf(i), access, context: [`Source ${i.source}: ${i.path} is new upstream at ${i.latest}, in a plugin the collection follows. Applying adds it to ${i.plugin} as ${i.to}.`], diffs: [{ title: "New files (diff)", text: yield* itemDiff(i) }] }))
          continue
        }
        if (i.kind === "manifest") {
          packets.push(reviewItem({ id: keyOf(i), access, context: [`Source ${i.source}: the description of the followed plugin ${i.path} changed. Applying sets it as ${i.plugin}'s description.`], diffs: [{ title: "Plugin manifest (diff)", text: yield* itemDiff(i) }] }))
          continue
        }
        const part = partOf(i), recipe = all.find((r) => r.plugin === i.plugin)!.recipe, name = lastSegment(i.part)
        const noBase = i.upstream === "no-base"
        const diffs = noBase ? [] : [
          { title: `Upstream ${part.path} (diff)`, text: yield* diffOf(i) },
          ...(yield* Effect.forEach(i.licenseChanged ?? [], (f) => diffOf(i, f).pipe(Effect.map((text) => ({ title: `License file ${f} (diff)`, text })))))
        ]
        packets.push(reviewItem({
          id: keyOf(i),
          access,
          context: [`Source ${i.source}, upstream path ${part.path}, ${i.commit}..${i.latest}.`, `Flagged: ${skillNotes(i).join("; ") || "text only"}.`],
          diffs,
          // The owner's replacement, when upstream's description changed or could not be read offline.
          owner: i.adaptStale || i.adaptUnreadable ? ["### The collection's current replacement (written by the owner)", `description: ${recipe.descriptions?.[name] ?? "(none)"}`, `short: ${recipe.summaries?.[name] ?? "(none)"}`, ""] : [],
          noDiff: noBase ? "the imported version is no longer in the cache" : undefined
        }))
      }
      // Nothing omitted is approved: an item whose packet leaves out changed content is held before the
      // reviewer, and so is one only the owner can settle (a changed license).
      for (const p of packets.filter((p) => p.omitted.length)) {
        yield* Console.log(`\n${p.id}: held without review; the reviewer would not see all of it (${p.omitted.join("; ")}). Read it yourself (\`tbx upgrade --preview --diff\`), then \`tbx upgrade --reviewed\`.`)
      }
      for (const p of packets.filter((p) => !p.omitted.length && p.ownerOnly.length)) {
        yield* Console.log(`\n${p.id}: held for you: ${p.ownerOnly.join("; ")}. Read it (\`tbx upgrade --preview --diff\`), then \`tbx upgrade --reviewed\`.`)
      }
      const sent = packets.filter((p) => !p.omitted.length && !p.ownerOnly.length)
      if (sent.length) {
        const outcome = yield* (yield* Reviewer).review(sent)
        const read = sent.length - [...outcome.held.values()].filter((h) => h.includes("not sent to")).length
        yield* Console.log(`\nReviewer (${outcome.label}) read ${read} item(s).`)
        if (outcome.problem) yield* Console.log(`${outcome.problem}\nNothing it read is applied.`)
        for (const p of sent) {
          const i = toReview.find((x) => keyOf(x) === p.id)!
          const v = outcome.verdicts.get(p.id)
          if (!v) {
            if (!outcome.problem || !outcome.held.get(p.id)?.startsWith("the reviewer failed")) yield* Console.log(`\n${p.id}: held: ${outcome.held.get(p.id) ?? "no verdict"}.`)
            continue
          }
          i.recommended = v.recommendation === "apply"
          // A proposed text goes into the recipe only when it is the reviewer's own words; a premium
          // source's description is the owner's to write (the vendor's text must not reach a collection).
          const refused: Array<string> = []
          if (i.recommended && i.kind === "skill" && (i.adaptStale || i.adaptUnreadable)) {
            const take = (text: string | null | undefined, kind: "description" | "short") => {
              if (!text) return null
              const why = p.access === "premium" ? "a premium source: write it yourself" : proposalProblem(text, kind, p)
              if (why) refused.push(`  proposed ${kind} not taken: ${why}`)
              return why ? null : text
            }
            i.proposal = { description: take(v.description, "description"), short: take(v.short, "short") }
          }
          yield* Console.log(`\n${p.id}: ${i.recommended ? "APPLY" : "HOLD"}: ${v.reason ?? ""}${v.summary ? `\n  ${v.summary}` : ""}`)
          if (v.model) {
            const pr = (d: { readonly recommendation: string; readonly probability?: number | undefined }) => `${d.recommendation}${d.probability === undefined ? "" : `, p(apply) ${d.probability.toFixed(2)}`}`
            const why = v.first && p.escalate.length ? `; escalated: ${p.escalate.join(", ")}` : ""
            yield* Console.log(`  decided by ${v.model} (${pr(v)})${v.first ? `; first ${v.first.model} (${pr(v.first)})` : ""}${why}`)
          }
          for (const risk of v.risks ?? []) yield* Console.log(`  risk: ${risk}`)
          if (i.proposal?.description) yield* Console.log(`  new description: ${i.proposal.description}`)
          if (i.proposal?.short) yield* Console.log(`  new short: ${i.proposal.short}`)
          for (const r of refused) yield* Console.log(r)
        }
        const u = outcome.usage
        if (u) {
          const cost = u.costReported ? `, $${u.cost.toFixed(4)}${u.costReported < u.calls ? ` (reported for ${u.costReported} of ${u.calls} calls)` : ""}` : ", cost not reported"
          const pi = outcome.piCalls ? `; pi: ${outcome.piCalls} call(s)` : ""
          yield* Console.log(`\nModel calls: ${u.calls}, ${u.inputTokens} tokens in, ${u.outputTokens} out${cost}${pi}.`)
        }
      }
    }

    const willApply = (i: Item) =>
      i.held !== undefined ? false
      : i.kind === "server"
        ? i.class === "ready" || (i.class === "review" && reviewed)
        : !heads.has(i.source) ? false
        : i.underReview ? i.recommended === true
        : i.kind === "added" || i.kind === "manifest"
        ? reviewed
        : (i.class === "ready" || i.class === "review") && (!i.needsReview || reviewed)
    const title = keyOf
    const what = (i: Item) =>
      i.kind === "server" ? `${i.package} ${i.pinned}..${i.latest}` : i.kind === "added" ? `${i.source} ${i.latest}` : i.kind === "manifest" ? `${i.source} ${i.revision}..${i.latest}` : `${i.source} ${i.commit}..${i.latest}`
    const notes = (i: Item) => (i.kind === "server" ? serverNote(i) : i.kind === "added" ? addedNote(i) : i.kind === "manifest" ? manifestNote(i) : skillNotes(i).join("; "))
    const groups = { ready: "Ready", review: "Needs review", kept: "Kept" } as const
    // With --yes the lists are not needed to decide: the outcome comes first, then what is still held.
    const listed = !yes || preview || diff || !items.some(willApply)
    for (const c of listed ? (["ready", "review", "kept"] as const) : []) {
      const group = items.filter((i) => i.class === c)
      if (!group.length) continue
      yield* Console.log(`\n${groups[c]}:`)
      for (const i of group) yield* Console.log(`  ${willApply(i) ? "+" : " "} ${title(i)}  ${what(i)}  ${notes(i)}${i.held ? `; held by the catalog: ${i.held}` : ""}`)
    }
    if (diff) {
      for (const i of items) {
        if (i.kind === "skill" && i.upstream === "changed" && heads.has(i.source)) yield* Console.log(`\n== ${title(i)}: ${what(i)}\n${(yield* diffOf(i)).trimEnd()}`)
        if ((i.kind === "added" || i.kind === "manifest") && heads.has(i.source)) yield* Console.log(`\n== ${title(i)}: ${what(i)}\n${(yield* itemDiff(i)).trimEnd()}`)
        if (i.kind === "server") {
          const comparison = yield* compareNpm(i.package, i.pinned, i.latest)
          const lines = [`\n== ${title(i)}: ${what(i)}`, SERVER_WHY]
          if (comparison) {
            const { files, manifest, flags, command } = comparison
            if (flags === undefined) lines.push("Install script, dependency and bin changes could not be checked against npm metadata.")
            else lines.push(...flags)
            lines.push(
              files === undefined ? "Changed files could not be listed by npm."
                : files ? `Changed files:\n  ${files.replaceAll("\n", "\n  ")}` : "No files changed.",
              manifest === undefined ? "npm could not compare package.json."
                : manifest || "No changes to package.json.",
              `Read the full package diff: \`${command}\`.`
            )
          } else lines.push("A diff needs two exact npm package versions.")
          yield* Console.log(lines.join("\n"))
        }
      }
    }

    const apply = items.filter(willApply)
    const stillHeld = items.filter((i) => i.class === "review" && !i.held && !willApply(i))
    // The listing above names what needs review, so the hint does not repeat the paths.
    const heldHint = stillHeld.length ? reviewHint(stillHeld, { read: !diff, listed }) : undefined
    if (!apply.length) {
      const hints: Array<string> = []
      if (heldHint) hints.push(heldHint)
      if (stillHeld.some((i) => i.kind !== "server" && !i.underReview)) hints.push("Or let the configured model reviewer read the parts: `tbx upgrade --review`.")
      if (partial) hints.push(partial)
      yield* Console.log(`\nNothing to apply${heldHint ? " without review" : ""}.${hints.length ? `\n${hints.join("\n")}` : ""}`)
      return
    }
    if (preview) {
      yield* Console.log(`\nPreview only: ${apply.length} change(s) marked + would be applied; nothing was changed.\nApply them: \`tbx upgrade${reviewed ? " --reviewed" : ""}${review ? " --review" : ""}${names.length ? ` ${names.join(" ")}` : ""}\` (it asks first; \`--yes\` once the user approved).${heldHint ? `\n${heldHint}` : ""}${partial ? `\n${partial}` : ""}`)
      return
    }
    if (!yes) {
      if (!process.stdin.isTTY) {
        yield* Console.log("\nNot applied: no terminal to confirm. After the user approves, rerun with --yes.")
        return
      }
      if (!["y", "yes"].includes(yield* ask(`\nApply the ${apply.length} change(s) marked +${commit ? " and commit them" : ""}? [y/N] `))) {
        yield* Console.log("Nothing changed.")
        return
      }
    }

    // Skills: the part moves to the newest revision (and its tree id); settle rebuilds and bumps.
    const report: Array<string> = []
    let next = [...all]
    const touched = new Set<string>()
    const bumped = new Set<string>()
    const today = new Date().toISOString().slice(0, 10)
    // Approvals the confirmed upgrade moves (basis: upgrade, unless the new input is the one reviewed).
    const moved = new Map<string, CatalogEntry>()
    const unread: Array<string> = []
    const modelRead: Array<string> = []
    const moveApproval = (label: string, id: string, partPath: string, to: { input: string; commit?: string }, recommended = false) => {
      const entry = moved.get(id) ?? catalog.entries.get(id)?.entry
      if (!entry || entry.parts[partPath]?.decision?.input === to.input) return
      const next = movedApproval(entry, partPath, { ...to, date: today })
      moved.set(id, next)
      if (next.parts[partPath]?.decision?.basis === "upgrade") (recommended ? modelRead : unread).push(label)
    }
    // A plugin the collection follows: added folders become parts; a new description goes into its plugin.json.
    for (const i of apply) {
      if (i.kind !== "added" && i.kind !== "manifest") continue
      const at = heads.get(i.source)!
      const r = next.find((x) => x.plugin === i.plugin)!
      if (i.kind === "added") {
        const id = yield* objectId(at.repo, at.head, i.path)
        if (Option.isNone(id)) continue
        const part = { source: i.source, path: i.path, to: i.to, revision: at.head, input: `git:${id.value}`, importedAt: today }
        next = next.map((x) => (x.plugin === i.plugin ? { ...x, recipe: { ...x.recipe, parts: [...x.recipe.parts, part] } } : x))
        report.push(`${title(i)}: added from ${i.source} ${i.latest}`)
      } else {
        const m = JSON.parse(new TextDecoder().decode(r.manifest)) as Record<string, unknown>
        const { description: _, ...rest } = m
        const manifest = new TextEncoder().encode(jsonText(i.to === null ? rest : { ...rest, description: i.to }))
        next = next.map((x) => (x.plugin === i.plugin ? { ...x, manifest, recipe: { ...x.recipe, follows: { ...x.recipe.follows!, revision: at.head } } } : x))
        report.push(`${title(i)}: description from ${i.source} ${i.latest}`)
      }
      touched.add(i.plugin)
      bumped.add(i.plugin)
    }
    for (const i of apply) {
      if (i.kind !== "skill") continue
      const at = heads.get(i.source)!
      const r = next.find((x) => x.plugin === i.plugin)!
      const tree = yield* objectId(at.repo, at.head, partOf(i).path)
      if (Option.isNone(tree)) continue
      const name = lastSegment(i.part)
      const recipe: Recipe = {
        ...r.recipe,
        parts: r.recipe.parts.map((p) => (p.to === i.part ? { ...p, revision: at.head, input: `git:${tree.value}` } : p)),
        ...(i.proposal?.description && r.recipe.descriptions?.[name] !== undefined && { descriptions: { ...r.recipe.descriptions, [name]: i.proposal.description } }),
        ...(i.proposal?.short && r.recipe.summaries?.[name] !== undefined && { summaries: { ...r.recipe.summaries, [name]: i.proposal.short } })
      }
      next = next.map((x) => (x.plugin === i.plugin ? { ...x, recipe } : x))
      moveApproval(title(i), i.source, partOf(i).path, { input: `git:${tree.value}`, commit: at.head }, i.recommended === true)
      touched.add(i.plugin)
      report.push(i.upstream === "unchanged" ? `${title(i)}: commit ${i.latest} recorded (skill unchanged)` : `${title(i)}: ${i.commit}..${i.latest}`)
      if (i.proposal?.description) report.push(`  new description for ${name} (from the reviewer)`)
      if (i.proposal?.short) report.push(`  new short for ${name} (from the reviewer)`)
    }
    const writes: Array<Write> = []
    if (touched.size) {
      const settled = yield* settle(next, {
        sources: yield* s.sources,
        touched,
        bump: bumped,
        relink: new Set(apply.filter((i): i is SkillRow | AddedRow => i.kind === "skill" || i.kind === "added").map((i) => i.source)),
        fetch: true,
        collectionRoot: collectionRoot(s),
        catalog: withEntries(catalog, moved.values())
      })
      const problems = yield* affectedSelections(collections, s, settled.writes, settled.folders)
      if (problems.length) return yield* new EditRefused({ reason: `nothing changed: these selections would be affected\n  ${problems.join("\n  ")}` })
      writes.push(...settled.writes)
      for (const c of settled.changed) if (c.parts.length) report.push(`${c.plugin} is now ${c.version}.`)
    }
    // Servers: only the version text changes, so the file keeps its layout.
    for (const i of apply) {
      if (i.kind !== "server") continue
      for (const f of (yield* fs.readDirectory(path.join(s.root, "servers"))).filter((f) => f.endsWith(".json"))) {
        const text = yield* fs.readFileString(path.join(s.root, "servers", f))
        if ((JSON.parse(text) as { name?: string }).name !== i.id) continue
        const from = JSON.stringify(i.arg), to = JSON.stringify(`${i.package}@${i.latest}`)
        const out = text.split(from).length === 2 ? text.replace(from, to) : jsonText(JSON.parse(text.replaceAll(from, to)))
        writes.push({ path: `servers/${f}`, data: out })
        moveApproval(title(i), i.id, SERVER_PART, { input: serverInput(JSON.parse(out) as { server: unknown; env?: unknown }) })
        report.push(`${title(i)}: ${i.package} ${i.pinned}..${i.latest}`)
      }
    }
    writes.push(...[...moved.values()].map(entryWrite))
    yield* applyWrites(s.root, writes)
    yield* Console.log(`\n${report.join("\n")}`)
    // Not a task, so not printed: the commit records them, and `tbx outdated` lists them for the catalog review pass.
    if (modelRead.length) yield* Console.log(`\nRecommended by the reviewer, not read by you; the catalog records these as approved without reading until its review pass: ${modelRead.join(", ")}.`)

    if (commit) {
      const changed = (yield* git.run(s.root, ["status", "--porcelain", "--", "plugins", "servers", "catalog"])).stdout.split("\n").filter(Boolean).map((l) => l.slice(3)).filter((f) => !dirty.includes(f))
      if (changed.length) {
        const lines = report.filter((l) => !l.startsWith("  ") && !l.includes(" is now "))
        yield* git.run(s.root, ["add", "-A", "--", ...changed])
        const r = yield* git.exec(s.root, ["commit", "-q", "-m", `tbx upgrade: ${lines.length} change(s)`, "-m", lines.join("\n"), ...(unread.length ? ["-m", `Approved without reading (the catalog review pass reads them): ${unread.join(", ")}`] : []), "--", ...changed])
        if (r.exitCode !== 0) yield* Console.log(`warning: the commit failed (${r.stderr.trim().split("\n").at(-1) ?? `git exited with ${r.exitCode}`}); the changes are in the working tree.`)
        else {
          const sha = (yield* git.run(s.root, ["rev-parse", "--short", "HEAD"])).stdout.trim()
          yield* Console.log(`\nCommitted ${sha} (undo: \`git -C ${s.root} revert HEAD\`). Push when you are ready; tbx never pushes.`)
        }
      }
    } else if (!isGit) yield* Console.log("\nThe collection is not a git repository: nothing committed.")
    else yield* Console.log("\nNot committed (--no-commit): review with `git diff`, then commit.")

    const users: Array<string> = []
    for (const t of yield* s.toolboxNames) if ((yield* s.toolbox(t)).plugins.some((p) => touched.has(toolboxPluginName(p)))) users.push(t)
    const servers = apply.filter((i) => i.kind === "server").map((i) => (i as ServerRow).id)
    if (users.length || servers.length) {
      yield* Console.log(`Projects get this with \`tbx sync\` in each project that uses ${[...users.map((u) => `toolbox ${u}`), ...servers.map((x) => `server ${x}`)].join(", ")}.`)
    }
    // The hint was printed by `update`, `outdated` and the preview: here only what is left, and where to read it.
    if (stillHeld.length) yield* Console.log(`\nNot applied, needs review: ${stillHeld.map(keyOf).join(", ")} (\`tbx upgrade --preview --diff\`).`)
    if (!listed) for (const i of items.filter((i) => i.held)) yield* Console.log(`${stillHeld.length ? "" : "\n"}${keyOf(i)} is held by the catalog: ${i.held}`)
    if (partial) yield* Console.log(`\n${partial}`)
})

export const upgrade = Command.make(
  "upgrade",
  {
    names: Argument.String("plugin-or-server").pipe(Argument.withDescription("Plugins or servers to upgrade (default: all)"), Argument.variadic()),
    reviewed: Flag.Boolean("reviewed").pipe(Flag.withDescription("Also apply what needs review (after you read it)"), Flag.withDefault(false)),
    review: Flag.Boolean("review").pipe(Flag.withDescription("Let the configured model reviewer read what needs review"), Flag.withDefault(false)),
    preview: Flag.Boolean("preview").pipe(Flag.withDescription("Show what would be applied; change nothing"), Flag.withDefault(false)),
    diff: Flag.Boolean("diff").pipe(Flag.withDescription("Show the upstream diffs"), Flag.withDefault(false)),
    yes: Flag.Boolean("yes").pipe(Flag.withDescription("Apply without asking (after the user approved)"), Flag.withDefault(false)),
    noCommit: Flag.Boolean("no-commit").pipe(Flag.withDescription("Leave the changes uncommitted"), Flag.withDefault(false)),
    store
  },
  Effect.fn("upgrade")(function*(input) {
    // Each collection the user edits, in turn; named plugins and servers in the collection that holds them.
    const u = yield* Store
    const followedUrl = (m: typeof u) => Option.match(m.from, { onNone: () => m.root, onSome: (f) => f.url })
    if (u.members.length === 1) {
      if (u.followed) return yield* new EditRefused({ reason: `this collection is one you follow (${followedUrl(u)}): it changes upstream, and \`tbx update\` brings the changes` })
      return yield* upgradeIn(input, u)
    }
    const holders = new Map<string, Array<string>>()
    for (const n of input.names) {
      const m = Option.getOrUndefined(yield* u.memberOf("plugin", n)) ?? Option.getOrUndefined(yield* u.memberOf("server", n))
      if (!m) return yield* new EditRefused({ reason: `${n} is neither a plugin with a recipe nor a pinned server in a listed collection` })
      if (m.followed) return yield* new EditRefused({ reason: `${n} is in a collection you follow (${followedUrl(m)}): it changes upstream, and \`tbx update\` brings the changes` })
      holders.set(m.root, [...(holders.get(m.root) ?? []), n])
    }
    const editable = u.members.filter((x) => !x.followed)
    for (const m of editable) {
      const here = holders.get(m.root) ?? []
      if (input.names.length && !here.length) continue
      const name = nodePath.basename(m.root)
      yield* Console.log(`\n== ${editable.filter((x) => nodePath.basename(x.root) === name).length === 1 ? name : m.root}`)
      yield* inCollection(m)(upgradeIn({ ...input, names: here }, u))
    }
  }, (effect, input) => withCollection(effect, input).pipe(Effect.provide(Reviewer.layer)))
).pipe(Command.withDescription("Apply upstream changes to the collection's recipes: what is ready, and what you or the reviewer reviewed; commits, never pushes"))

