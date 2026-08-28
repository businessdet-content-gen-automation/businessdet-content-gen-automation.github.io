# businessdet-content-gen-automation — status dashboard

Org-wide GitHub Pages status dashboard for `businessdet-content-gen-automation`:
backup status, image-pipeline status, and QStash queue depth, with a run history
and error log. Deployed live at:

**https://businessdet-content-gen-automation.github.io/**

## How it works

```
push / schedule (*/15) / repository_dispatch / workflow_dispatch
                    │
                    ▼
         .github/workflows/deploy.yml
                    │
        ┌───────────┴───────────┐
        │  job: health-check    │  scripts/health-check.mjs
        │  - queries QStash     │  writes data/status.json (latest)
        │  - queries backup &   │  appends data/history.jsonl (capped 500)
        │    image endpoints    │  appends data/errors.log on non-OK runs
        │  - commits data/ back │  commit message ends "[skip ci]" so the
        │    to main            │  commit's own push doesn't retrigger this
        └───────────┬───────────┘  workflow
                    │
                    ▼
         job: deploy (if: always())
         copies site/ + data/*.json,*.jsonl,*.log → _site/
         actions/deploy-pages
                    │
                    ▼
         job: notify-on-critical (if: failure())
```

The dashboard (`site/index.html`) is a single static file with no build step
and no external dependencies — it fetches `data/status.json`, `data/history.jsonl`
and `data/errors.log` client-side and renders them. It never shows a fabricated
"healthy" state: a check with nothing configured behind it renders as
**Not configured**, not **OK**.

`deploy` runs `if: always()` specifically so a critical health-check result
still gets published to the live dashboard instead of silently failing the
Action and leaving the last-good snapshot on display.

## Triggers

| Trigger | Why |
|---|---|
| `push` to `main` | auto-deploy on every repo push |
| `schedule` — `*/15 * * * *` | periodic health check + redeploy |
| `repository_dispatch: backup-completed` | rebuild right after a new backup lands, instead of waiting for the next poll |
| `repository_dispatch: health-check-failed` | an external monitor can force an immediate rebuild on a failure it detected |
| `workflow_dispatch` | manual trigger, from the Actions tab or `gh workflow run deploy.yml` |

Fire a dispatch event from anywhere with a repo-scoped token:

```bash
curl -s -X POST \
  -H "Authorization: Bearer $GH_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/businessdet-content-gen-automation/businessdet-content-gen-automation.github.io/dispatches \
  -d '{"event_type":"backup-completed"}'
```

## One-time setup

0. **Add the workflow file — blocked on token scope, needs one command.**
   Everything in this repo is pushed *except* `.github/workflows/deploy.yml`:
   the `gh` CLI's OAuth App token has `repo` but not `workflow` scope, and
   GitHub refuses any write (git push *or* Contents API) to `.github/workflows/`
   without it — confirmed both ways while building this. The file is already
   sitting on disk wherever this repo was built, untracked. To finish:
   ```bash
   gh auth refresh -h github.com -s workflow   # opens a device-code URL, ~30s
   cd businessdet-content-gen-automation.github.io
   git add .github/workflows/deploy.yml
   git commit -m "ci: add deploy workflow"
   git push
   ```
   If that working copy is gone, the exact file content is reproduced in full
   in this repo's initial history — `git show 9a6faaf:.github/workflows/deploy.yml`
   — or just paste it in via the GitHub web UI's "Add file" on `.github/workflows/`.

1. **Pages is already set to deploy via Actions** (`build_type: workflow`,
   confirmed via `GET /repos/.../pages`) — nothing to do here once step 0 lands
   and the workflow runs once.

2. **QStash** — real integration, needs one secret:
   - Settings → Secrets and variables → Actions → **New repository secret**
     `QSTASH_TOKEN` = the value of `QSTASH_TOKEN` from the credentials store
     (name only, intentionally not restated here — see
     `rob-ai-brain` memory: *"Read the secrets file safely"*).
   - Optional var `QSTASH_URL` (defaults to `https://qstash.upstash.io`, the
     standard endpoint — only set this if a self-hosted QStash is in play).
   - Uses `GET /v2/queues`, sums each queue's `lag` as pending-message count.
     Without the secret this check reports `not_configured`, never a fake `ok`.

3. **Backup status & image-system status — not live yet.** These need a small
   JSON endpoint each, returning at minimum `{"healthy": true|false, "detail": "..."}`:
   - Settings → Secrets and variables → Actions → **Variables** →
     `BACKUP_STATUS_URL`, `IMAGE_STATUS_URL`.
   - Backups today live in the `backups` collection of the
     `businessdetonator-content-gen` Firestore project, closed to client
     reads/writes by design (worker-written only — see that repo's README).
     A dashboard can't query Firestore directly without exposing admin
     credentials, so this needs a thin serverless function (Cloud Function /
     Vercel function) that reads the latest `backups` doc server-side and
     returns just `{healthy, detail, lastBackupAt}`. Not built yet.
   - The image pipeline (`businessdetonator-content-gen-img/blob-storage/`)
     is itself unbuilt/blocked — see `rob-ops/QUEUE/151`: Vercel Blob vs. the
     Firestore architecture needs Rob's call before there's a live system to
     report on at all. Wire `IMAGE_STATUS_URL` once that's resolved and
     something is actually deployed.
   - Until both are set, the dashboard is honest about it: those two cards
     read **Not configured**, not a green checkmark.

## Local development

```bash
node --version   # need 20+ for global fetch
QSTASH_TOKEN=xxx node scripts/health-check.mjs   # writes data/*, prints the run
python3 -m http.server -d site 8080               # serve the dashboard locally
# then open http://localhost:8080 — it fetches ../data/*.json via relative
# paths, so run this from the repo root, or copy data/ into site/data/ first
```

## Repo layout

```
.github/workflows/deploy.yml   the whole pipeline (see diagram above)
scripts/health-check.mjs       the three checks + bounded read-modify-write of data/
site/index.html                the dashboard (static, zero dependencies)
site/.nojekyll                 stop GitHub Pages' Jekyll step from touching data/
data/status.json               latest snapshot (committed by CI every run)
data/history.jsonl             append-only run history, capped at 500 lines
data/errors.log                append-only, one line per non-OK run, capped at 200 lines
```

## Extending

- **More checks**: add a `check*()` function in `health-check.mjs` returning
  `{name, label, state, detail}` (`state` ∈ `ok | backlog | not_configured | down | error`),
  push it into the `checks` array in `main()`. The dashboard already renders
  any entry in `run.checks` it doesn't have a named card for — add a card in
  `site/index.html`'s `order` array to give it a dedicated slot.
- **Notifications**: `notify-on-critical` in `deploy.yml` currently just logs
  an `::error::` annotation. Point it at ntfy/Slack/webhook once one is chosen
  — do not have it report anything as resolved; it only ever runs `if: failure()`.
