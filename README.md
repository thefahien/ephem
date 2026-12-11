# ephem — ephemeral dashboards for AI agents

I like [T3 Code](https://github.com/pingdotgg/t3code) and I like dashboards, so I merged them into one.

T3 Code gives you one list of agent threads: live ones on top, finished ones still there to reopen.
ephem does the same for dashboards. Your agent asks for one when it starts something long, it shows
up in the list, and it closes itself when the job is done.

<p align="center"><img src="docs/demo.svg" alt="An agent creates a jobs dashboard; it counts up and closes itself as achieved" width="100%"></p>

Your agent is running something long (a batch download, a training run, a migration, a deploy) and
you want to watch it. Instead of the agent spinning up a one-off web server on a random port, it asks
one hub for a dashboard:

```bash
ephem new downloads --template jobs --goal 'counts.queued == 0 and counts.running == 0' --idle 2h
ephem feed downloads-1a2b --poll http://localhost:8080/status.json   # or --cmd '...', --tail train.log, or ephem push
```

You open one URL that lists every dashboard, live and past, like a thread list. Each dashboard closes
itself when its goal is met (or it fails, goes idle, or expires) and stays in history, replayable on a
timeline.

- **A dashboard is a record, not a process.** The agent pushes JSON; nothing listens on new ports.
- **Templates**, so the agent doesn't write UI: `jobs`, `metrics`, `stages`, `json`. Or its own HTML
  page, run in a sandbox (no network, no access to the hub).
- **Close rules**: `--goal` → achieved, `--fail` → failed, `--idle` → abandoned, `--ttl`/`--max` → expired.
- **Feeders** turn what you already have into pushes: poll a JSON URL, run a command, tail a log.
- **One SQLite file.** TypeScript on Node 22+ (built-in `node:sqlite`); no runtime dependencies.

## Run the hub
```bash
docker compose up -d                 # see compose.yaml
# or with Node 22.13+:
npm ci && npm run build
node dist/ephem.mjs serve --port 8518 --db ephem.db
```

| Hub env | |
|---|---|
| `EPHEM_PUBLIC_URL` | base URL people open (used in links and the served skill) |
| `EPHEM_DB`, `EPHEM_PORT`, `EPHEM_BIND` | storage and listen address (defaults `ephem.db`, `8518`, `0.0.0.0`) |
| `EPHEM_CREATE_KEY` | optional: agents must send this key to create dashboards; it also allows deleting any |
| `EPHEM_WEBHOOK_URL` | optional: JSON POST when a dashboard closes (wire it to your notifier) |
| `EPHEM_THIN_AFTER`, `EPHEM_THIN_KEEP` | thin history of dashboards closed longer than this (default `7d`, keep `200` snapshots) |
| `EPHEM_RETAIN` | delete closed, unpinned dashboards after this long (default: keep forever) |
| `EPHEM_LIST_PATH` | URL path of the dashboard list (default `/`); set e.g. `/dashboards` when a site homepage owns `/` |

**Access control:** the hub has no login. Viewing, and Close/Pin in the UI, are open to whoever can
reach it, so put it on a private network or behind your reverse proxy's auth. Writing state, events
and pages needs the per-dashboard token returned by `ephem new`.

**Behind an auth proxy** (Cloudflare Access, oauth2-proxy, ...): people log in at the proxy; give
agents a machine credential and set `EPHEM_HEADERS` so the CLI sends it on every request, one
`Name: value` per line (or separated by `;;`). For Cloudflare Access service tokens:
```bash
export EPHEM_HEADERS="CF-Access-Client-Id: <id>;;CF-Access-Client-Secret: <secret>"
```
Downloading `/ephem.mjs` and `/SKILL.md` then needs the same headers on `curl` (`-H`).

## Give it to your agents
The hub serves its own CLI and agent skill, with its URL filled in:
```bash
curl -fsSLo ~/.local/bin/ephem https://dashboards.example.com/ephem.mjs && chmod +x ~/.local/bin/ephem   # needs Node 18+
curl -fsSL https://dashboards.example.com/SKILL.md      # an Agent Skills SKILL.md
```
Install the skill wherever your agent reads skills, e.g.
`~/.claude/skills/ephemeral-dashboards/SKILL.md`. The source is `skills/ephemeral-dashboards/SKILL.md`;
it documents every option an agent gets. Agents in any language can skip the CLI and use the HTTP API
it describes.

## Develop
```bash
npm ci
npm run check        # tsc + build + tests (node:test, no extra deps)
npm run dev          # hub from source on :8518
```
`src/expr.ts` goal language · `src/hub.ts` lifecycle and storage · `src/server.ts` HTTP + SSE ·
`src/feed.ts` feeders · `src/main.ts` CLI · `ui/` hub UI and `eph.js` page bridge · `templates/`.

License: MIT.
