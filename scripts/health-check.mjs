#!/usr/bin/env node
// scripts/health-check.mjs
//
// Runs three checks — QStash queue depth, backup status, image-system status —
// and writes the result to data/. Never fabricates a status: a check with no
// endpoint configured is reported as "not_configured", not "ok".
//
//   data/status.json    latest snapshot (what the dashboard renders "now")
//   data/history.jsonl  append-only, one line per run, capped at HISTORY_MAX
//   data/errors.log     append-only, one line per run that was NOT fully healthy
//
// Env:
//   QSTASH_TOKEN        secret — Upstash QStash REST token. Required for the
//                        QStash check to run at all; without it that check
//                        reports not_configured (never a fabricated "ok").
//   QSTASH_URL          var  — default https://qstash.upstash.io
//   BACKUP_STATUS_URL   var  — a small JSON endpoint returning at least
//                        { "healthy": true|false, "detail": "...", ... }.
//                        No such endpoint is deployed yet — see README.
//   IMAGE_STATUS_URL    var  — same shape, for the image pipeline.

import { writeFile, readFile, mkdir, appendFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const STATUS_FILE = path.join(DATA_DIR, "status.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.jsonl");
const ERRORS_FILE = path.join(DATA_DIR, "errors.log");

const HISTORY_MAX = 500;
const ERRORS_MAX = 200;
const FETCH_TIMEOUT_MS = 10_000;

const nowIso = () => new Date().toISOString();

async function timedFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const ms = Date.now() - started;
    let body = null;
    const text = await res.text();
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { ok: res.ok, status: res.status, ms, body };
  } finally {
    clearTimeout(timer);
  }
}

async function checkQStash() {
  const token = process.env.QSTASH_TOKEN;
  const base = (process.env.QSTASH_URL || "https://qstash.upstash.io").replace(/\/+$/, "");

  if (!token) {
    return {
      name: "qstash",
      label: "QStash queue depth",
      state: "not_configured",
      detail: "QSTASH_TOKEN secret is not set on this repo — add it under Settings > Secrets and variables > Actions",
      queues: [],
    };
  }

  try {
    const { ok, status, ms, body } = await timedFetch(`${base}/v2/queues`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!ok) {
      return { name: "qstash", label: "QStash queue depth", state: "down", detail: `QStash API returned HTTP ${status}`, ms, queues: [] };
    }

    const queues = Array.isArray(body) ? body : [];
    const totalLag = queues.reduce((sum, q) => sum + (Number(q.lag) || 0), 0);

    return {
      name: "qstash",
      label: "QStash queue depth",
      state: totalLag > 0 ? "backlog" : "ok",
      detail: queues.length
        ? `${queues.length} queue(s), ${totalLag} pending message(s)`
        : "no queues provisioned",
      ms,
      totalLag,
      queues: queues.map((q) => ({
        name: q.queueName ?? "unknown",
        lag: Number(q.lag) || 0,
        parallelism: q.parallelism ?? null,
      })),
    };
  } catch (err) {
    return { name: "qstash", label: "QStash queue depth", state: "error", detail: String(err?.message || err), queues: [] };
  }
}

async function checkJsonEndpoint(name, label, envVar) {
  const url = process.env[envVar];

  if (!url) {
    return {
      name,
      label,
      state: "not_configured",
      detail: `${envVar} is not set — no status endpoint has been wired up for this check yet`,
    };
  }

  try {
    const { ok, status, ms, body } = await timedFetch(url);

    if (!ok) {
      return { name, label, state: "down", detail: `Endpoint returned HTTP ${status}`, ms };
    }

    const healthy = body && typeof body === "object" ? body.healthy : undefined;

    return {
      name,
      label,
      state: healthy === false ? "down" : "ok",
      detail: (body && typeof body === "object" && body.detail) || `HTTP ${status}`,
      ms,
      raw: body && typeof body === "object" ? body : undefined,
    };
  } catch (err) {
    return { name, label, state: "error", detail: String(err?.message || err) };
  }
}

function rankState(state) {
  // Higher = worse. Used only to compute the overall rollup.
  return { ok: 0, backlog: 1, not_configured: 1, down: 2, error: 2 }[state] ?? 2;
}

async function appendBounded(file, line, max) {
  let lines = [];
  try {
    const existing = await readFile(file, "utf8");
    lines = existing.split("\n").filter(Boolean);
  } catch {
    // first run — file doesn't exist yet
  }
  lines.push(line);
  if (lines.length > max) lines = lines.slice(-max);
  await writeFile(file, lines.join("\n") + "\n");
}

async function main() {
  if (!existsSync(DATA_DIR)) await mkdir(DATA_DIR, { recursive: true });

  const [backup, images, qstash] = await Promise.all([
    checkJsonEndpoint("backup", "Backup status", "BACKUP_STATUS_URL"),
    checkJsonEndpoint("images", "Image system status", "IMAGE_STATUS_URL"),
    checkQStash(),
  ]);

  const checks = [backup, images, qstash];
  const worst = Math.max(...checks.map((c) => rankState(c.state)));
  const overall = worst === 0 ? "ok" : worst === 1 ? "degraded" : "critical";

  const run = {
    checkedAt: nowIso(),
    runId: process.env.GITHUB_RUN_ID || "local",
    runNumber: process.env.GITHUB_RUN_NUMBER || null,
    trigger: process.env.GITHUB_EVENT_NAME || "manual",
    overall,
    checks,
  };

  await writeFile(STATUS_FILE, JSON.stringify(run, null, 2) + "\n");
  await appendBounded(HISTORY_FILE, JSON.stringify(run), HISTORY_MAX);

  if (overall !== "ok") {
    const failing = checks
      .filter((c) => c.state !== "ok")
      .map((c) => `${c.name}=${c.state} (${c.detail})`)
      .join("; ");
    await appendBounded(ERRORS_FILE, `${run.checkedAt} [${overall}] ${failing}`, ERRORS_MAX);
  }

  console.log(`health-check: ${overall}`);
  console.log(JSON.stringify(run, null, 2));

  // Non-zero exit on critical fails the Action step (visible in the Actions tab
  // and to notify-on-critical) without blocking the dashboard deploy — the
  // deploy job runs with `if: always()` specifically so a bad status still
  // gets published, not hidden.
  if (overall === "critical") process.exitCode = 1;
}

main();
