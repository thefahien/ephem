---
name: ephemeral-dashboards
description: Use when a task needs a progress or status page. Push to the ephem hub.
version: 0.2.0
license: MIT
---

# Ephemeral dashboards (ephem)

One hub lists every dashboard (Live / Stale / Closed). You create a dashboard, push JSON state to it,
and say what "done" means; it closes itself when the goal is met and stays in history (with a
replayable timeline) afterwards. You never run a web server for it.

**Rule:** any progress/status/monitoring page for the user goes through `ephem`. Do not start an
ad-hoc web server, open a firewall port, or post a raw `IP:port` link.

## Setup (once per machine)
```bash
export EPHEM_URL=https://<your hub>          # ask the user if it is not already set
mkdir -p ~/.local/bin && curl -fsSLo ~/.local/bin/ephem "$EPHEM_URL/ephem.mjs" && chmod +x ~/.local/bin/ephem
ephem templates                               # check: lists the templates
# only if the hub requires it:  export EPHEM_CREATE_KEY=<key from the user>
# hub behind an auth proxy (e.g. Cloudflare Access)? the user gives you headers; set them BEFORE the curl above
# and add -H to it:  export EPHEM_HEADERS="CF-Access-Client-Id: <id>;;CF-Access-Client-Secret: <secret>"
```
The CLI needs Node 18+. No Node? Use the HTTP API at the end; `curl` is enough. If the job's host
cannot reach the hub, run the feeder on a host that can reach both.

## 1. Create
```bash
ephem new <slug> --title "What is being watched" --template <name> \
  --goal '<expr>' [--goal ...] [--fail '<expr>'] [--progress '<expr 0..1>'] \
  [--idle 2h] [--ttl 1d] [--max 30d] [--owner <link to your thread>] [--host <machine>] [--json]
```
Prints the id (`<slug>-xxxx`) and the URL to give the user, and saves the write token to
`~/.config/ephem/tokens.json` (or use `EPHEM_TOKEN`). Post the URL in your reply.

| Option | Meaning |
|---|---|
| `--template` | `jobs`, `metrics`, `stages`, `json` (default). See below. |
| `--html FILE` | your own page instead of a template (see "Custom page"). |
| `--goal EXPR` | repeatable; when **all** are true on the same push the dashboard closes as **achieved**. |
| `--fail EXPR` | repeatable; when **any** is true it closes as **failed** (checked before goals). |
| `--progress EXPR` | number 0..1 for the list's progress bar (or push a top-level `progress`). |
| `--idle D` | close as **abandoned** if nothing is pushed for D (e.g. `30m`, `2h`). Set this when a job can die silently. |
| `--ttl D` | close as **expired** D after creation. |
| `--max D` | hard cap, default `30d`. |
| `--pin` | never auto-close (and never auto-delete). |
| `--owner URL` | link back to the thread/session that made it (http(s) URL). |
| `--host NAME` | label: where the job runs. |
| `--example` | fill it with the template's example state (to preview a template). |
| `--json` | print `{id, token, url}` as JSON. |

Durations: `90`, `30s`, `10m`, `6h`, `3d`. With no rule it lives until `--max` or `ephem close`.

## 2. Feed it state (pick one)
```bash
ephem push <id> state.json             # or: some_cmd | ephem push <id>      (the full JSON state each time)
ephem event <id> --level warn "text"   # a line in the Events tab (info|warn|error)
ephem feed <id> --poll URL             # GET a JSON endpoint each tick and push it
ephem feed <id> --cmd 'df -B1 --output=avail / | tail -1 | jq -R "{free: tonumber}"'   # stdout JSON = state
ephem feed <id> --tail train.log [--events]   # JSON-object lines merge into the state; other lines -> events
```
`feed` options: `--every 10s` (default), `--once` (one tick, then exit), `--token`. A feeder exits by
itself when the dashboard closes, keeps retrying through source errors (posting one warning event), and
stops with an error on a bad token.
- A push is the **whole** state, not a diff. Max 1 MB. Identical pushes are dropped; at most one snapshot
  per 10 s is kept for history (the latest always wins).
- Run a long feeder detached so it outlives your session, e.g.
  `nohup ephem feed <id> --poll URL >/tmp/ephem-feed-<id>.log 2>&1 &`
  (or `systemd-run --user --unit ephem-feed-<id> ephem feed ...` on systemd hosts).
- Pushing to a closed dashboard returns **410** (`ephem push` exits 3): stop pushing.

Two top-level keys mean something in any template: `progress` (0..1) and `status_text` (a short line
shown in the list).

## 3. Change, close, clean up
```bash
ephem page <id> --template metrics     # or --html page.html: replace the page (open viewers reload it)
ephem close <id> [--outcome achieved|failed|manual] [--reason "347 ok, 3 dead"]
ephem show <id> [--json]               # status, goals, progress, last events
ephem ls [--all] [--json]              # live/stale (and closed) with progress
ephem rm <id>                          # delete it and its history (needs its token)
```
Outcomes: `achieved` (goals met), `failed` (fail expr), `abandoned` (idle), `expired` (ttl/max), `manual`.
"Stale" (amber in the list) only means no push for 10 min; the dashboard is still open.
Closed dashboards stay viewable. The hub may thin their history after a while, or delete them if the
operator set a retention time.

## Goal / fail / progress expressions
Evaluated against the latest pushed state on every push.
- **Paths:** dotted paths (`counts.ok`, `items.0.n`), `a['key']`, and negative indexes (`items[-1]`).
- **Values:** numbers, `'strings'`, `true`, `false`, `null`.
- **Operators:** `== != < <= > >=` (chains like `0 < x <= 10` work), `+ - * /`, and `and or not`.
  `&& || !` also work, but quote the expression in the shell.
- **Functions:** `len(x)`, `count(list_or_map, 'field', value)`, `min`, `max`, `abs`.
- **`age`:** seconds since the dashboard was created.

A missing path is `null`, and an ordering comparison with `null` is false, so a goal is never met by
accident before the first push.
```
counts.queued == 0 and counts.running == 0
loss < 0.8
status == 200
count(stages, 'status', 'done') == len(stages)
(counts.ok + counts.failed) / total            # as --progress
counts.failed > 5                              # as --fail
age > 3600 and last_ok == false                # as --fail
```
Bad expressions are rejected when you create the dashboard (HTTP 400, with the reason). Fix them and retry.

## Templates (`ephem templates` prints these)
All keys are optional in every template.
- **`jobs`**: queues and batches (downloads, renders, migrations).
  - `counts{status:n}`, `total`
  - `items[{id,title,status,progress 0-100,group,url,speed,error}]`, or a map keyed by id
  - `eta_s` or `rate` (items/s), and `bytes`, `free`, `elapsed`
- **`metrics`**: numbers over time (loss, temperatures, disk, speed).
  - flat or nested numbers, e.g. `{"loss":0.9}`
  - `units{key:"°C"}` and `targets{key:v}` (drawn as a goal line)
  - or send whole series yourself: `series{name:[[t_ms,v],...]}`
- **`stages`**: ordered pipeline steps.
  - `stages[{name,status,note,progress,started,ended}]`, where status is `pending`, `running`, `done`,
    `failed` or `skipped`, and `started`/`ended` are in ms
- **`json`**: anything else, shown as a collapsible tree.

Pick the template your job can feed with the least reshaping. If a tool already serves JSON, feed it
as-is with `feed --poll` and choose `json` or the closest template.

## Custom page
```bash
ephem new <slug> --html page.html --goal ...
```
The page runs in a sandbox: no network, no external scripts/CSS/fonts (CSP `default-src 'none'`),
inline `<script>`/`<style>` and `data:` images only. `eph.js` is injected for you:
```html
<div id="v"></div>
<script>
eph.onState(function (s, info) { document.getElementById("v").textContent = eph.fmt.bytes(s.free); });
eph.onEvent(function (e) { /* e.at, e.level, e.text */ });
eph.onMeta(function (d) { /* d.title, d.status, d.goals ... */ });
</script>
```
- **Helpers:** `eph.esc`, `eph.fmt.bytes/dur/ago/num/pct`, and `eph.state` (the current state).
- **Render purely from `s`:** the same code then draws live data and any past moment the user scrubs to.
- **Escape inserted text** with `eph.esc`.
- **Template code:** to start from a template, `curl "$EPHEM_URL/p/<id of a dashboard using it>"`.

## HTTP API (no CLI needed)
Send `Content-Type: application/json` on every write. If the hub has a create key, send it as `X-Ephem-Key`.
| Call | Body | Auth |
|---|---|---|
| `POST /api/dashboards` | `{slug,title,template or html,goals[],fails[],progress,idle,ttl,max,owner,host,pinned}` | create key, if set |
| `PUT /api/d/<id>/state` | the state | `Authorization: Bearer <token>` |
| `POST /api/d/<id>/events` | `{level,text}` or a list | token |
| `PUT /api/d/<id>/page` | `{template}` or `{html}` | token |
| `POST /api/d/<id>/close` | `{outcome,reason}` | - |
| `DELETE /api/d/<id>` | - | token (or the create key) |
| `GET /api/d/<id>` | - | - (returns `dash`, `latest`, `events`) |
| `GET /api/dashboards` | - | - |

Create returns `{id, token, url}`. Keep the token; nothing else can write to that dashboard.

## Pitfalls
- Give the user the URL from `ephem new`, not the hub root.
- Set `--idle` for anything that can die silently, or it shows stale for 30 days.
- Don't push faster than about every 5 s; it buys nothing (history is kept at 10 s granularity).
- Don't put secrets in state, events or pages: everything is stored and visible to anyone who can open the hub.
- Lost the token (other machine)? Pass `--token` / `EPHEM_TOKEN`, or create a new dashboard.
