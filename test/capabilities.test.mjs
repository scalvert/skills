// The capabilities manifest and the Pi runner: parsing what Pi lists, checking
// what answers, narrowing the plan to what this machine can reach, and running
// a lens or a verifier on Pi. Pi itself is a stub executable on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { family } from "../cli/src/review-ledger.mjs";
import { isReachable, parsePiModels, parsePiPackages, probe, resolvePiModel, verify, withCapabilities } from "../cli/src/capabilities.mjs";
import { checkUserConfig, resolvePlan } from "../cli/src/review-plan.mjs";
import { checkModel } from "../cli/src/review-ledger.mjs";

const CLI = new URL("../shared/scalvert/scripts/agent-review.mjs", import.meta.url).pathname;

const TABLE = `provider          model                        context  max-out  thinking  images
nv-inference-hub  gcp/google/gemini-3.8-flash  950.3K   65.5K    yes       yes
nv-inference-hub  gcp/google/gemini-4-neon     1.0M     65.5K    yes       yes
nv-inference-hub  azure/anthropic/claude-opus-5-5  200K  64K  yes  yes
nv-inference-hub  azure/openai/gpt-6.1-sol     400K     128K     yes       yes
nv-inference-hub  nvidia/zai-org/glm-5.3       200K     64K      yes       no
`;

// A stub pi: answers --version, --list-models and list, and for -p prints
// "ok" for every model except those named in $STUB_FAIL, which exit 1. It logs
// each -p call's arguments to $STUB_LOG.
function stubPi(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "pi");
  writeFileSync(
    file,
    `#!/bin/sh
case "$1" in
  --version) echo "1.8.0"; exit 0;;
  --list-models) cat "$STUB_TABLE"; exit 0;;
  list) printf 'User packages:\\n  npm:pi-subagents@0.58.0\\n    /x/y\\n'; exit 0;;
esac
[ -n "$STUB_LOG" ] && echo "$@" >> "$STUB_LOG"
for a in "$@"; do
  case " $STUB_FAIL " in *" $a "*) echo "403 forbidden" >&2; exit 1;; esac
done
if [ -n "$STUB_REPLY" ]; then printf '%s' "$STUB_REPLY"; else echo ok; fi
`,
  );
  chmodSync(file, 0o755);
}

const entry = (id, fam, extra = {}) => ({ id, provider: "nv-inference-hub", model: id, family: fam, verified: null, checkedAt: null, ...extra });
const manifestOf = (models) => ({ version: 1, generatedAt: new Date().toISOString(), runners: { pi: { available: true, version: "1.8.0", models, packages: [] } } });
const NOW = Date.parse("2026-12-08T12:00:00Z");
const recent = new Date(NOW - 60_000).toISOString();
const old = new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString();

test("family: Inference Hub IDs resolve to the model's vendor, not the cloud that serves it", () => {
  assert.equal(family("gcp/google/gemini-4-neon"), "google");
  assert.equal(family("azure/anthropic/claude-opus-5-5"), "anthropic");
  assert.equal(family("aws/anthropic/bedrock-claude-sonnet-5-5"), "anthropic");
  assert.equal(family("azure/openai/gpt-6.1-sol"), "openai");
  assert.equal(family("openai/openai/gpt-6.2-sol"), "openai");
  assert.equal(family("nvidia/zai-org/glm-5.3"), "zhipu");
  assert.equal(family("nvidia/moonshotai/kimi-k3.1-pro"), "moonshot");
  assert.equal(family("nvidia/nvidia/nemotron-3.5-super-vl"), "nvidia");
  assert.equal(family("anthropic/opus"), "anthropic", "a plain provider/model ID is unchanged");
});

test("parsePiModels: reads the table, and ignores warnings and paths", () => {
  const text = `Warning: No models available. Use /login.\n  /Users/x/.pi/docs/providers.md\n${TABLE}`;
  const rows = parsePiModels(text);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows[1], { provider: "nv-inference-hub", model: "gcp/google/gemini-4-neon" });
  assert.deepEqual(parsePiModels("No models available. Use /login to log into a provider via OAuth or API key. See:\n  /x/providers.md\n"), []);
});

test("parsePiPackages: reads one source per indented line", () => {
  assert.deepEqual(parsePiPackages("User packages:\n  npm:pi-subagents@0.58.0\n    /Users/x/node_modules/pi-subagents\n"), ["npm:pi-subagents@0.58.0"]);
});

test("probe: lists Pi's models by plan ID with their family, and carries earlier checks forward", () => {
  const run = (bin, args) => {
    if (bin !== "pi") return { ok: false, stdout: "", stderr: "" };
    if (args[0] === "--version") return { ok: true, stdout: "1.8.0\n", stderr: "" };
    if (args[0] === "--list-models") return { ok: true, stdout: TABLE, stderr: "" };
    return { ok: true, stdout: "User packages:\n  npm:pi-subagents@0.58.0\n", stderr: "" };
  };
  const previous = manifestOf([entry("gcp/google/gemini-4-neon", "google", { verified: true, checkedAt: recent })]);
  const m = probe({ run, previous });
  assert.equal(m.runners.codex.available, false);
  assert.equal(m.runners.pi.version, "1.8.0");
  assert.deepEqual(m.runners.pi.packages, ["npm:pi-subagents@0.58.0"]);
  const neon = m.runners.pi.models.find((x) => x.id === "gcp/google/gemini-4-neon");
  assert.equal(neon.family, "google");
  assert.equal(neon.verified, true, "an earlier check survives a new probe");
  assert.equal(m.runners.pi.models.find((x) => x.id === "azure/anthropic/claude-opus-5-5").verified, null);
});

test("verify: checks one model per family and records failures with their reason", () => {
  const calls = [];
  const run = (bin, args) => {
    calls.push(args[args.indexOf("--model") + 1]);
    return args.includes("gcp/google/gemini-3.8-flash") ? { ok: false, stdout: "", stderr: "403 forbidden\nmore" } : { ok: true, stdout: "ok\n", stderr: "" };
  };
  const m = manifestOf([entry("gcp/google/gemini-3.8-flash", "google"), entry("gcp/google/gemini-4-neon", "google"), entry("azure/anthropic/claude-opus-5-5", "anthropic")]);
  verify(m, { run, now: new Date(NOW) });
  assert.deepEqual(calls, ["gcp/google/gemini-3.8-flash", "azure/anthropic/claude-opus-5-5"], "one request per family");
  const [flash, neon, opus] = m.runners.pi.models;
  assert.equal(flash.verified, false);
  assert.equal(flash.error, "403 forbidden");
  assert.equal(neon.verified, null, "a model that was not asked stays unchecked");
  assert.equal(opus.verified, true);
});

test("verify: models asked for by ID are checked, and a family they cover is not checked again", () => {
  const calls = [];
  const run = (bin, args) => (calls.push(args[args.indexOf("--model") + 1]), { ok: true, stdout: "ok", stderr: "" });
  const m = manifestOf([entry("gcp/google/gemini-3.8-flash", "google"), entry("gcp/google/gemini-4-neon", "google"), entry("azure/anthropic/claude-opus-5-5", "anthropic")]);
  verify(m, { run, models: ["gcp/google/gemini-4-neon"] });
  assert.deepEqual(calls, ["gcp/google/gemini-4-neon", "azure/anthropic/claude-opus-5-5"]);
  calls.length = 0;
  verify(m, { run, models: ["gcp/google/gemini-4-neon"], exact: true });
  assert.deepEqual(calls, ["gcp/google/gemini-4-neon"], "exact checks only what was named");
});

test("verify: a throttled or timed-out request is not a verdict on the model", () => {
  const m = manifestOf([entry("a/x", "anthropic", { verified: true, checkedAt: recent }), entry("b/y", "openai"), entry("c/z", "google")]);
  const reply = { "a/x": '429: {"message":"Model capacity reached"}', "b/y": "403 forbidden", "c/z": "request timed out" };
  verify(m, { run: (b, args) => ({ ok: false, stdout: "", stderr: reply[args[args.indexOf("--model") + 1]] }), now: new Date(NOW) });
  const [x, y, z] = m.runners.pi.models;
  assert.deepEqual([x.verified, x.transient], [null, true], "an earlier pass is not kept as proof, and the failure is not final");
  assert.deepEqual([y.verified, y.transient], [false, undefined]);
  assert.deepEqual([z.verified, z.transient], [null, true]);
  const out = withCapabilities({ hosts: { pi: { strong: ["a/x", "b/y"] } } }, m, "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, ["a/x"], "only the refused model leaves the plan");
});

test("verify: a request never carries tools, extensions, skills or repository content", () => {
  let seen;
  verify(manifestOf([entry("azure/anthropic/claude-opus-5-5", "anthropic")]), { run: (b, a) => ((seen = a), { ok: true, stdout: "ok", stderr: "" }) });
  for (const flag of ["--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-session"]) assert.ok(seen.includes(flag), flag);
});

test("withCapabilities: another host passes through unchanged", () => {
  const config = { hosts: { tau: { strong: ["glean/GPT6_1_SOL"] } } };
  assert.deepEqual(withCapabilities(config, null, "tau"), { config, notes: [] });
});

test("withCapabilities: configured tiers drop models this machine lacks or that failed their check", () => {
  const m = manifestOf([
    entry("azure/anthropic/claude-opus-5-5", "anthropic", { verified: true, checkedAt: recent }),
    entry("gcp/google/gemini-4-neon", "google", { verified: false, checkedAt: recent, error: "403 forbidden" }),
  ]);
  const config = { hosts: { pi: { strong: ["azure/anthropic/claude-opus-5-5", "gcp/google/gemini-4-neon", "azure/openai/gpt-6.1-sol"] } } };
  const out = withCapabilities(config, m, "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, ["azure/anthropic/claude-opus-5-5"]);
  assert.equal(out.notes.length, 2);
  assert.match(out.notes.join("\n"), /gemini-4-neon.*403 forbidden/);
  assert.match(out.notes.join("\n"), /gpt-6\.1-sol.*not in this machine's Pi model list/);
});

test("withCapabilities: a check older than a day no longer counts, either way", () => {
  const m = manifestOf([entry("a/x", "anthropic", { verified: false, checkedAt: old }), entry("b/y", "openai", { verified: true, checkedAt: old })]);
  assert.equal(isReachable(m.runners.pi.models[1], NOW), false);
  const out = withCapabilities({ hosts: { pi: { strong: ["a/x"] } } }, m, "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, ["a/x"], "a stale failure does not remove a model");
  assert.match(out.notes.join("\n"), /no Pi model has a recent check/);
});

test("withCapabilities: without tiers in the config, the plan uses one verified model per family, frontier families first", () => {
  const m = manifestOf([
    entry("nvidia/zai-org/glm-5.3", "zhipu", { verified: true, checkedAt: recent }),
    entry("gcp/google/gemini-4-neon", "google", { verified: true, checkedAt: recent }),
    entry("azure/anthropic/claude-opus-5-5", "anthropic", { verified: true, checkedAt: recent }),
    entry("azure/openai/gpt-6.1-sol", "openai"),
  ]);
  const out = withCapabilities({}, m, "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, ["azure/anthropic/claude-opus-5-5", "gcp/google/gemini-4-neon", "nvidia/zai-org/glm-5.3"], "an unchecked model is never chosen");
  assert.match(out.notes[0], /set hosts\.pi to choose/);
  const plan = resolvePlan({ depth: "standard", lenses: ["correctness", "security", "tests"], host: "pi", config: out.config, notes: out.notes });
  assert.ok(new Set(plan.reviewers.map((r) => r.family)).size >= 2, "the panel spans families");
  assert.ok(plan.warnings.some((w) => /hosts\.pi/.test(w)), "the note reaches the plan's warnings");
});

test("withCapabilities: nothing verified yields no models and says how to fix it", () => {
  const out = withCapabilities({}, manifestOf([entry("azure/openai/gpt-6.1-sol", "openai")]), "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, []);
  assert.match(out.notes[0], /capabilities --verify/);
  assert.match(withCapabilities({}, null, "pi", NOW).notes[0], /capabilities --verify/);
});

test("resolvePiModel: finds the provider for a plan ID, and refuses an ID this machine lacks", () => {
  const m = manifestOf([entry("gcp/google/gemini-4-neon", "google")]);
  assert.equal(resolvePiModel("gcp/google/gemini-4-neon", m).provider, "nv-inference-hub");
  assert.throws(() => resolvePiModel("anthropic/opus", m), /not in this machine's Pi model list/);
});

// Runs the built CLI with a stub pi first on PATH and the manifest in a temp file.
function cli(args, { models, env = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "caps-"));
  const bin = join(root, "bin");
  stubPi(bin);
  writeFileSync(join(root, "table.txt"), TABLE);
  const manifest = join(root, "capabilities.json");
  if (models) writeFileSync(manifest, JSON.stringify(manifestOf(models)));
  const out = execFileSync("node", [CLI, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_TABLE: join(root, "table.txt"), AGENT_REVIEWS_CAPABILITIES: manifest, AGENT_REVIEWS_CONFIG: join(root, "config.json"), ...env },
  });
  return { out, root, manifest };
}

test("capabilities --verify: probes the stub, checks each family, and writes the manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "caps-"));
  const log = join(root, "log");
  const { out, manifest } = cli(["capabilities", "--verify"], { env: { STUB_LOG: log, STUB_FAIL: "gcp/google/gemini-3.8-flash" } });
  const printed = JSON.parse(out);
  assert.equal(printed.path, manifest);
  const saved = JSON.parse(readFileSync(manifest, "utf8"));
  const byId = Object.fromEntries(saved.runners.pi.models.map((m) => [m.id, m]));
  assert.equal(byId["azure/anthropic/claude-opus-5-5"].verified, true);
  assert.equal(byId["gcp/google/gemini-3.8-flash"].verified, false, "the first google model is the one asked, and it failed");
  assert.equal(byId["gcp/google/gemini-4-neon"].verified, null);
  assert.deepEqual(saved.runners.pi.packages, ["npm:pi-subagents@0.58.0"]);
});

test("capabilities --no-write: prints the manifest and leaves no file", () => {
  const { out, manifest } = cli(["capabilities", "--no-write"]);
  assert.equal(JSON.parse(out).path, null);
  assert.throws(() => readFileSync(manifest), /ENOENT/);
});

const FINDING = { findings: [{ file: "a.js", line: 2, title: "t", precondition: "p", scenario: "s", evidence: "e", axiom: null, class: "c", instances: [] }] };

test("lens run --via pi: runs read-only on Pi with the plan's model, and tags findings with it", () => {
  const root = mkdtempSync(join(tmpdir(), "ctx-"));
  const log = join(root, "log");
  const { out } = cli(["lens", "run", "correctness", "--via", "pi", "--model", "gcp/google/gemini-4-neon", "--thinking", "high", "--context", root, "--repo-dir", root], {
    models: [entry("gcp/google/gemini-4-neon", "google")],
    env: { STUB_LOG: log, STUB_REPLY: JSON.stringify(FINDING) },
  });
  const findings = JSON.parse(out);
  assert.equal(findings[0].model, "gcp/google/gemini-4-neon");
  assert.equal(findings[0].lens, "correctness");
  const args = readFileSync(log, "utf8");
  for (const flag of ["-p", "--provider nv-inference-hub", "--model gcp/google/gemini-4-neon", "--thinking high", "--tools read,grep,find,ls", "--no-extensions", "--no-skills", "--no-context-files"]) {
    assert.ok(args.includes(flag), flag);
  }
});

test("lens run --via pi: a model this machine lacks fails before any request", () => {
  const root = mkdtempSync(join(tmpdir(), "ctx-"));
  const log = join(root, "log");
  assert.throws(
    () => cli(["lens", "run", "correctness", "--via", "pi", "--model", "anthropic/opus", "--context", root], { models: [entry("gcp/google/gemini-4-neon", "google")], env: { STUB_LOG: log } }),
    (e) => /not in this machine's Pi model list/.test(e.stderr),
  );
  assert.throws(() => readFileSync(log), /ENOENT/, "pi was never asked");
});

test("agent run --via pi: sends the prompt file and returns the model's text", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const prompt = join(root, "prompt.md");
  writeFileSync(prompt, "Verify this finding.");
  const log = join(root, "log");
  const { out } = cli(["agent", "run", "--via", "pi", "--model", "azure/anthropic/claude-opus-5-5", "--prompt-file", prompt, "--repo-dir", root], {
    models: [entry("azure/anthropic/claude-opus-5-5", "anthropic")],
    env: { STUB_LOG: log, STUB_REPLY: '{"label":"confirmed"}' },
  });
  assert.deepEqual(JSON.parse(out), { model: "azure/anthropic/claude-opus-5-5", text: '{"label":"confirmed"}' });
  assert.ok(readFileSync(log, "utf8").includes("Verify this finding."));
});

test("verify: a request that times out is not a verdict, even when the error is not in the output", () => {
  const m = manifestOf([entry("a/x", "anthropic")]);
  verify(m, { run: () => ({ ok: false, stdout: "", stderr: "", error: "ETIMEDOUT" }), now: new Date(NOW) });
  const [x] = m.runners.pi.models;
  assert.deepEqual([x.verified, x.transient, x.error], [null, true, "ETIMEDOUT"]);
});

test("verify: only limits which other families are checked", () => {
  const calls = [];
  const run = (bin, args) => (calls.push(args[args.indexOf("--model") + 1]), { ok: true, stdout: "ok", stderr: "" });
  const m = manifestOf([entry("a/x", "anthropic"), entry("b/y", "openai"), entry("c/z", "google")]);
  verify(m, { run, only: ["google"] });
  assert.deepEqual(calls, ["c/z"]);
});

test("verify: a model named with --model that Pi does not list is an error, not a silent skip", () => {
  const m = manifestOf([entry("a/x", "anthropic")]);
  assert.throws(() => verify(m, { run: () => ({ ok: true, stdout: "ok", stderr: "" }), models: ["a/typo"], exact: true }), /not in this machine's Pi model list: a\/typo/);
  assert.throws(() => cli(["capabilities", "--verify", "--model", "gcp/google/typo"]), (e) => /not in this machine's Pi model list/.test(e.stderr));
});

test("probe: a failed model listing keeps the earlier list and its checks, and says so", () => {
  const previous = manifestOf([entry("a/x", "anthropic", { verified: true, checkedAt: recent })]);
  const run = (bin, args) => (args[0] === "--list-models" ? { ok: false, stdout: "", stderr: "", error: "ETIMEDOUT" } : { ok: true, stdout: "1.8.0", stderr: "" });
  const m = probe({ run, previous, now: new Date(NOW) });
  assert.equal(m.runners.pi.models[0].verified, true);
  assert.equal(m.runners.pi.listError, "ETIMEDOUT");
  const out = withCapabilities({ hosts: { pi: { strong: ["a/x"] } } }, m, "pi", NOW);
  assert.deepEqual(out.config.hosts.pi.strong, ["a/x"], "the configured model stays in the plan");
  assert.match(out.notes[0], /listing failed \(ETIMEDOUT\)/);
});

test("probe: a failed check keeps its reason across a later listing", () => {
  const previous = manifestOf([entry("nv/m", "anthropic", { verified: false, checkedAt: recent, error: "403 forbidden" })]);
  previous.runners.pi.models[0].provider = "nv-inference-hub";
  const run = (bin, args) => (args[0] === "--list-models" ? { ok: true, stdout: "nv-inference-hub  nv/m  200K  64K  yes  yes\n", stderr: "" } : { ok: true, stdout: "1.8.0", stderr: "" });
  const [m] = probe({ run, previous, now: new Date(NOW) }).runners.pi.models;
  assert.deepEqual([m.verified, m.error], [false, "403 forbidden"]);
});

test("resolvePiModel and lens run --via pi: a missing --model says so", () => {
  assert.throws(() => resolvePiModel(undefined, manifestOf([entry("a/x", "anthropic")])), /--via pi needs --model/);
  const root = mkdtempSync(join(tmpdir(), "ctx-"));
  assert.throws(() => cli(["lens", "run", "correctness", "--via", "pi", "--context", root], { models: [entry("a/x", "anthropic")] }), (e) => /--via pi needs --model/.test(e.stderr));
});

test("plan verifier and plan tiebreak on Pi: the plan is narrowed to what this machine can reach", () => {
  const root = mkdtempSync(join(tmpdir(), "plan-"));
  const ctx = join(root, "ctx");
  mkdirSync(ctx);
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ hosts: { pi: { strong: ["azure/anthropic/claude-opus-5-5", "azure/openai/gpt-6.1-sol", "gcp/google/gemini-4-neon"], tiebreak: ["gcp/google/gemini-4-neon"] } } }));
  const plan = resolvePlan({ depth: "standard", lenses: ["correctness"], host: "pi", config: JSON.parse(readFileSync(config, "utf8")) });
  writeFileSync(join(ctx, "context.json"), JSON.stringify({ plan }));
  const models = [
    entry("azure/anthropic/claude-opus-5-5", "anthropic", { verified: true, checkedAt: new Date().toISOString() }),
    entry("azure/openai/gpt-6.1-sol", "openai", { verified: false, checkedAt: new Date().toISOString(), error: "403" }),
    entry("gcp/google/gemini-4-neon", "google", { verified: true, checkedAt: new Date().toISOString() }),
  ];
  const env = { AGENT_REVIEWS_CONFIG: config };
  const { out } = cli(["plan", "verifier", "--context", ctx, "--author", "azure/anthropic/claude-opus-5-5"], { models, env });
  assert.equal(JSON.parse(out).model, "gcp/google/gemini-4-neon", "the OpenAI model failed its check, so it is skipped");
  const tie = cli(["plan", "tiebreak", "--context", ctx, "--exclude", "azure/anthropic/claude-opus-5-5"], { models, env });
  assert.equal(JSON.parse(tie.out).model, "gcp/google/gemini-4-neon");
});

test("the pi host and gateway model IDs pass the config and ledger checks", () => {
  assert.doesNotThrow(() => checkUserConfig({ hosts: { pi: { strong: ["azure/anthropic/claude-opus-5-5", "gcp/google/gemini-4-neon"] } } }));
  assert.throws(() => checkUserConfig({ hosts: { pi: { strong: ["opus"] } } }), /provider\/model/);
  assert.doesNotThrow(() => checkModel("azure/anthropic/claude-opus-5-5"));
  assert.throws(() => checkModel("azure//claude"), /provider\/model/);
  assert.equal(resolvePlan({ depth: "standard", lenses: ["correctness"], host: "pi", config: { hosts: { pi: { strong: ["azure/anthropic/claude-opus-5-5"] } } } }).host, "pi");
});

test("lens run and agent run --via codex: the output schema is passed for a lens and left off for an agent run", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "log");
  writeFileSync(
    join(bin, "codex"),
    `#!/bin/sh
cat > /dev/null
echo "$@" >> "$STUB_LOG"
while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done
printf '%s' '{"findings":[]}' > "$out"
`,
  );
  chmodSync(join(bin, "codex"), 0o755);
  const prompt = join(root, "prompt.md");
  writeFileSync(prompt, "p");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log };
  execFileSync("node", [CLI, "lens", "run", "correctness", "--via", "codex", "--context", root, "--repo-dir", root], { env, cwd: root, encoding: "utf8" });
  execFileSync("node", [CLI, "agent", "run", "--via", "codex", "--prompt-file", prompt, "--repo-dir", root], { env, cwd: root, encoding: "utf8" });
  const [lens, agent] = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(lens.includes("--output-schema"));
  assert.ok(!agent.includes("--output-schema"));
});
