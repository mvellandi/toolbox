# Vendor adapters (design note, draft for review)

Status: **draft**, 2026-11-27. Phase 3 builds on it, so it is reviewed before any code.

## The idea

Some skill vendors serve their skills over an HTTP API to paying members, not from a git repository. An **adapter** describes one vendor's API as data: where to send the member's token, and how to read the skills from the response. `tbx` interprets it: no vendor code runs. Each fetch becomes a commit in a local snapshot repository, so that build, `outdated` and `upgrade` treat a vendor like a git source.

Adapters are an unofficial convenience. They put a vendor's skills into toolboxes; they do not give access to anything. Each user buys their own membership and supplies their own token, and every download is that user's own, authorized one. No vendor content is in any repository. These notes go in `adapters/README.md` and in a "Paid sources" section of the README. `tbx` also prints the vendor's details when a source is added and when a token is refused (HTTP 401 or 403).

## `adapters/<id>.json`

The CLI ships its adapters in the repository's `adapters/` folder, bundled into the CLI. A collection may add its own in its own `adapters/` folder. For the same id, the collection's adapter wins (see "Token binding" for what that allows).

```json
{
  "format": 1,
  "id": "example-vendor",
  "vendor": {
    "name": "Example Vendor",
    "home": "https://example.com",
    "membership": "https://example.com/pricing",
    "terms": "https://example.com/terms"
  },
  "installer": { "package": "@example/install", "version": "0.1.0", "read": "2026-11-25" },
  "request": {
    "url": "https://api.example.com/skills",
    "query": { "files": "nested" },
    "headers": { "Accept": "application/json", "Authorization": "Bearer {token}" }
  },
  "response": {
    "skills": "skills",
    "name": "name",
    "files": "files",
    "path": "path",
    "content": "content",
    "encoding": { "field": "encoding", "default": "utf8" },
    "unavailable": { "list": "unavailable", "text": "{id}: {reason}" }
  }
}
```

- `vendor`: what `tbx` prints for users. `membership` and `terms` are optional (some vendors have no separate page).
- `installer`: the vendor's own installer, which the adapter follows. The adapter author read this version on the given date. `outdated` reports a newer version on npm, which means re-reading it.
- `request`: always a GET over `https`. `{token}` appears **exactly once**, in a header value or a query value. The host is the URL's host and cannot be built from response data.
- `response`: field names (dot paths) into the JSON body: the list of skills, each skill's name and files, each file's path and content. Content is text, or base64 when `encoding` says so (a fixed value, or a field with a default). `unavailable` lists skills the token does not cover, which are printed as a warning.

A schema decodes the file, so an adapter with an unknown field, a second `{token}`, or a non-https URL is refused with the reason.

## Fetching

1. **The token** comes from the system's credential store: on macOS the Keychain (service `toolbox-<source id>`, as today, so stored tokens keep working), on Linux the Secret Service through `secret-tool` (libsecret). There is no file fallback. `tbx source token <id>` reads it hidden, or from a pipe. The token is never written to an argument, a file, a log or the output, and error messages never include the request URL.
2. **Token binding.** A token is sent only to the host the user approved for that source. The approval (source id and host) is kept in the state folder (`~/.local/state/toolbox/approvals.json`). The first fetch asks: "Send your Example Vendor token to api.example.com? [y/N]". Without a terminal, it stops and names `tbx source approve <id>`. If an adapter's host changes, for example through a collection's own adapter, the next fetch asks again. So a collection cannot move a token to another host without the user's consent.
3. **The request** refuses redirects (a redirect could carry the token elsewhere), has a 60-second deadline, and reads at most 64 MB. HTTP 429 and 5xx are retried once, after `Retry-After` up to 30 seconds. A 401 or 403 prints the vendor block: membership ended, or the token changed.
4. **The response** is checked before anything is written: skill names follow the skill name rules and are unique, each skill has a `SKILL.md`, file paths are relative with no `..`, at most 2,000 files and 16 MB per file. Otherwise nothing is stored, and the problems are listed.
5. **The snapshot.** The skills are written to the snapshot repository (`sources/<id>.snapshots` in the cache) under `skills/<name>/`, and committed when anything changed. A recipe records the snapshot's tree id as its `input`, so a part can be checked on another machine (collection format, "Paid sources").

## Testing

Tests run a mock vendor (a local HTTP server) and a fake credential store on `PATH`, as the legacy tests do. They cover 401, 403, 429, redirects, oversized and malformed bodies, unsafe paths, a missing token, a refused approval and a changed host. The test-only URL override accepts only `http://localhost` or `127.0.0.1`.

## Questions for the owner

1. **Approval on first use**, per source and host: acceptable, or too much friction? Recommended: keep it. It costs one prompt per vendor, and it is what makes collection adapters safe to allow.
2. **Linux:** `secret-tool` is required for paid sources, with no file fallback. Recommended: yes. A plaintext token file is what the credential store exists to avoid.
3. **Vendor details:** the catalog has the home pages (aiforui.dev, interfacecraft.dev). I do not know their pricing or terms pages. Should I look them up on the vendors' sites, or do you want to fill them in?
4. **One vendor's API takes the token in the URL query.** That is the vendor's design, and `tbx` follows it as the official installer does: https only, the approved host only, and never printed. Is that acceptable, or should that adapter carry a warning?
