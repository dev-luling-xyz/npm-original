# npm-original

Find the **likely original** npm package among same or near-name results (including scoped forks).

This is **not** a typosquat / spelling-fuzz scanner. Competitors answer “was this name misspelled?” — this tool answers: **among same/near-name packages, which is the original?**

- Source: https://github.com/dev-luling-xyz/npm-original
- Registry: [`agents.json`](./agents.json) · [`llms.txt`](./llms.txt)

## Human UI

Open `/npm-original/` and enter a package name (default example: `tsc-rs`).

Columns: name, weekly downloads, created, GitHub repo, classification, short reason.

## Agent / JSON

```
GET https://dev.luling.xyz/api/npm-original?q=tsc-rs
```

Server-side, so no CORS and no browser needed. The page keeps `?q=…&format=json` for a browser-rendered JSON document; both paths load [`app.js`](./app.js).

## Judgment order

1. **GitHub fork parent** (strongest): if `repo.fork` and `parent` maps to another candidate → `fork of X`
2. **Same GitHub repo** as a higher-ranked package → `same-project` (platform binaries / scoped companions)
3. **Download order-of-magnitude** gap among non-forks
4. **Repo ownership** / dominant repo among candidates
5. **Publish time** — weak signal only (never “earliest = original”; `@bext-stack/tsc-rs` is older than `tsc-rs` but a different project)
6. **Independent same-name** — similar name, different non-fork repo → labeled separately (not typosquat, not fork)

## Search variants

Exact name, spaces instead of `-`, stripped separators (`tscrs`), light suffix stripping (`-rs` / `-rust`), then npm search for each. Deduped by package name.

## Upstream APIs

- `https://registry.npmjs.org/-/v1/search?text=…&size=25`
- `https://registry.npmjs.org/<pkg>` for `time.created`
- `https://api.github.com/repos/{owner}/{repo}` for fork/parent (sessionStorage cache in the browser; the Worker uses `GITHUB_TOKEN` when set)

## Local

```bash
npm run dev   # from the repo root
# http://localhost:8787/npm-original/?q=tsc-rs
# http://localhost:8787/api/npm-original?q=tsc-rs
```
