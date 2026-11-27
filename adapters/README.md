# Vendor adapters

Some skill vendors serve their skills to paying members over an HTTP API instead of a git repository. An adapter describes one vendor's API as data: where the member's token goes, and how to read the skills from the response. `tbx` interprets it; no vendor code runs. The format is in [docs/design/adapters.md](../docs/design/adapters.md).

**Adapters are an unofficial convenience.** They are not affiliated with or endorsed by the vendors. They only arrange a vendor's skills into your toolboxes; they give no access to anything.

- **Buy your own membership.** Learn about each vendor on its home page (below, and printed by `tbx source add --api`), and get your own license and token there.
- **Your token stays yours.** `tbx source token <id>` keeps it in your system's credential store (the macOS Keychain, or the Secret Service on Linux). It is sent only to the vendor's host that you approved, and never written to a file, a log or the output.
- **Your download is your own, authorized one.** Each user fetches with their own token. No vendor content is in this repository or in any collection.
- **Adapters can break.** A vendor may change its API at any time; `tbx outdated` reports when a vendor's own installer has a newer version. A vendor can ask for its adapter to be removed.

A collection may add its own adapters, in its own `adapters/` folder and in the same format. For the same id, the collection's adapter wins, and `tbx` asks again before sending a token to a host you have not approved.

| Adapter | Vendor | Home page |
|---|---|---|
| `aiforui` | aiforui.dev (Emil Kowalski) | https://aiforui.dev |
| `interfacecraft` | Interface Craft (Josh Puckett) | https://www.interfacecraft.dev |
