// What this machine can run: the runtimes, their models, and which models
// answer a real request. The review skills ask this instead of branching on
// the runtime they were installed in.
//
//   agent-review capabilities [--verify]
//
// The manifest is a cache in the user's config directory, never in a repo:
//
//   $AGENT_REVIEWS_CAPABILITIES, else capabilities.json next to the user config
//
// A model that is listed is not a model that works: a key can lack an
// entitlement, or a gateway can drop a model. Only --verify sends a request
// (one word, no repository content), and a model counts as reachable for a day
// after that. The manifest holds no keys.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { family } from "./review-ledger.mjs";
import { userConfigPath } from "./review-plan.mjs";

export const MANIFEST_VERSION = 1;
export const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
const RUNNERS = ["pi", "codex", "claude"];
// Frontier families come first when the plan has to choose without a user
// config, so a fallback panel is not a pile of small models.
const PREFERRED_FAMILIES = ["anthropic", "openai", "google"];
const PROBE_PROMPT = "Reply with the single word: ok";

export function manifestPath() {
  return process.env.AGENT_REVIEWS_CAPABILITIES || join(dirname(userConfigPath()), "capabilities.json");
}

export function defaultRun(bin, args, { timeout = 20_000, cwd } = {}) {
  const r = spawnSync(bin, args, { encoding: "utf8", timeout, cwd, maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0 && !r.error, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ? (r.error.code ?? r.error.message) : undefined };
}

// `pi --list-models` prints a table: provider, model, context, max-out,
// thinking, images. A warning or a path can come before it, so a line counts
// only when it has the table's columns.
export function parsePiModels(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4 || /^provider$/i.test(cols[0]) || /^(warning|no)\b/i.test(cols[0])) continue;
    if (!/^[\w.-]+$/.test(cols[0]) || !/^[\w.:@/-]+$/.test(cols[1])) continue;
    rows.push({ provider: cols[0], model: cols[1] });
  }
  return rows;
}

// `pi list` prints "User packages:" then one indented source per package.
export function parsePiPackages(text) {
  return text
    .split("\n")
    .map((l) => l.match(/^ {2}(\S+)$/)?.[1])
    .filter(Boolean);
}

// provider/model, as the ledger records models. Hub models already carry a
// vendor prefix (gcp/google/gemini-4-neon); a built-in one does not.
const planId = ({ provider, model }) => (model.includes("/") ? model : `${provider}/${model}`);

export function probe({ env = process.env, run = defaultRun, previous = null, now = new Date() } = {}) {
  const runners = {};
  for (const bin of RUNNERS) {
    const v = run(bin, ["--version"], { timeout: 10_000 });
    runners[bin] = v.ok ? { available: true, version: v.stdout.trim().split("\n")[0] } : { available: false };
  }
  if (runners.pi.available) {
    const earlier = previous?.runners?.pi?.models ?? [];
    const kept = new Map(earlier.map((m) => [m.id, m]));
    const listed = run("pi", ["--list-models"]);
    const rows = parsePiModels(`${listed.stdout}\n${listed.stderr}`);
    if (listed.ok && rows.length) {
      runners.pi.models = rows.map((e) => {
        const id = planId(e);
        const old = kept.get(id);
        return { id, provider: e.provider, model: e.model, family: family(id), verified: old?.verified ?? null, checkedAt: old?.checkedAt ?? null, error: old?.error, transient: old?.transient };
      });
    } else {
      // A failed listing says nothing about what the machine has, so the last
      // good list and its checks stay rather than being replaced by nothing.
      runners.pi.models = earlier;
      runners.pi.listError = listed.error ?? ((listed.stderr || listed.stdout).trim().split("\n")[0].slice(0, 200) || "no models listed");
    }
    runners.pi.packages = parsePiPackages(run("pi", ["list"]).stdout);
  }
  return { version: MANIFEST_VERSION, generatedAt: now.toISOString(), runners };
}

// A failure that says nothing about whether the key may use the model: the
// model is throttled, the gateway is down, or the request timed out.
const TRANSIENT = /\b(429|5\d\d)\b|throttl|capacity|rate limit|timed out|ETIMEDOUT|ECONNRESET/i;

// Sends one word to each model in `models` (IDs), with every tool, extension
// and skill off, and records whether it answered. Families that none of those
// models covers get their first listed model checked, unless `exact` is set.
// A transient failure is recorded with its reason but does not mark the model
// unreachable.
export function verify(manifest, { run = defaultRun, now = new Date(), only = null, models: wanted = [], exact = false } = {}) {
  const all = manifest.runners.pi?.models ?? [];
  const targets = all.filter((m) => wanted.includes(m.id));
  const missing = wanted.filter((id) => !all.some((m) => m.id === id));
  if (exact && missing.length) throw new Error(`not in this machine's Pi model list: ${missing.join(", ")}`);
  const covered = new Set(targets.map((m) => m.family));
  if (!exact) {
    for (const m of all) {
      if (covered.has(m.family) || (only && !only.includes(m.family))) continue;
      covered.add(m.family);
      targets.push(m);
    }
  }
  for (const m of targets) {
    const r = run(
      "pi",
      ["-p", "--provider", m.provider, "--model", m.model, "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--", PROBE_PROMPT],
      { timeout: 120_000 },
    );
    const answered = r.ok && /\bok\b/i.test(r.stdout);
    const reason = (r.error || r.stderr || r.stdout).trim().split("\n")[0].slice(0, 200) || "no answer";
    m.checkedAt = now.toISOString();
    if (answered) Object.assign(m, { verified: true, error: undefined, transient: undefined });
    else if (TRANSIENT.test(reason)) Object.assign(m, { verified: null, error: reason, transient: true });
    else Object.assign(m, { verified: false, error: reason, transient: undefined });
  }
  return manifest;
}

export function loadManifest(path = manifestPath()) {
  if (!existsSync(path)) return null;
  try {
    const m = JSON.parse(readFileSync(path, "utf8"));
    return m?.version === MANIFEST_VERSION ? m : null;
  } catch {
    return null;
  }
}

export function saveManifest(manifest, path = manifestPath()) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  return path;
}

const fresh = (m, now) => m.checkedAt && now - Date.parse(m.checkedAt) < VERIFIED_FOR_MS;
export const isReachable = (m, now = Date.now()) => m.verified === true && fresh(m, now);
export const isUnreachable = (m, now = Date.now()) => m.verified === false && fresh(m, now);

// The model to run on Pi, from the plan's ID: the provider Pi needs and the
// model name it takes. Throws when the ID is not in this machine's Pi list,
// so a plan that names a model this machine lacks fails before any request.
export function resolvePiModel(id, manifest = loadManifest()) {
  if (!id) throw new Error("--via pi needs --model: pick one from agent-review capabilities");
  const hit = manifest?.runners?.pi?.models?.find((m) => m.id === id || m.model === id);
  if (!hit) throw new Error(`"${id}" is not in this machine's Pi model list: run agent-review capabilities, and pick a model it lists`);
  return hit;
}

// The user config's tiers for one host, narrowed to what this machine can
// reach. Only Pi has a model list to check against today; any other host
// passes through. Returns the effective config and notes for the plan.
export function withCapabilities(config, manifest, host, now = Date.now()) {
  if (host !== "pi") return { config, notes: [] };
  const pi = manifest?.runners?.pi;
  if (!pi?.available) {
    return { config, notes: ["no capabilities for Pi: run agent-review capabilities --verify, then pin again"] };
  }
  const known = new Map(pi.models.map((m) => [m.id, m]));
  const notes = pi.listError ? [`the last Pi model listing failed (${pi.listError}), so this is the earlier list`] : [];
  const configured = config.hosts?.pi;
  let tiers;
  if (configured && Object.keys(configured).length) {
    tiers = {};
    for (const [tier, ids] of Object.entries(configured)) {
      tiers[tier] = ids.filter((id) => {
        const m = known.get(id);
        if (!m) notes.push(`${id} (${tier}) is not in this machine's Pi model list, so it is out of the plan`);
        else if (isUnreachable(m, now)) notes.push(`${id} (${tier}) failed its last check: ${m.error ?? "no answer"}`);
        return m && !isUnreachable(m, now);
      });
    }
    if (!pi.models.some((m) => isReachable(m, now))) notes.push("no Pi model has a recent check: run agent-review capabilities --verify");
  } else {
    const byFamily = new Map();
    for (const m of pi.models.filter((x) => isReachable(x, now))) if (!byFamily.has(m.family)) byFamily.set(m.family, m.id);
    const rank = (f) => (PREFERRED_FAMILIES.includes(f) ? PREFERRED_FAMILIES.indexOf(f) : PREFERRED_FAMILIES.length);
    const picks = [...byFamily.entries()].sort((a, b) => rank(a[0]) - rank(b[0])).map(([, id]) => id);
    tiers = { fast: picks, strong: picks, tiebreak: picks };
    notes.push(
      picks.length
        ? "no hosts.pi tiers in the user config, so the plan uses one verified model per family: set hosts.pi to choose"
        : "no verified Pi models: run agent-review capabilities --verify",
    );
  }
  return { config: { ...config, hosts: { ...config.hosts, pi: tiers } }, notes };
}
