// tools/brain-sync/brain-sync.test.mjs — run: node --test tools/brain-sync/*.test.mjs
// Network-free: `path`, `config` and arg-validation paths, plus whole `contribute` runs against a
// fake `gh` and a local bare repo standing in for GitHub (the auto-merge section at the bottom).
// Tests are POSIX-only (fake $HOME via env); the tool itself is cross-platform.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BIN = new URL("./brain-sync.mjs", import.meta.url).pathname;

function fakeHome(brains = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brain-test-"));
  for (const [name, repo] of Object.entries(brains)) {
    const dir = path.join(home, ".brain", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "brain.config.yml"),
      `repo: ${repo}\ndefault_branch: main\n`);
  }
  return home;
}
const sync = (args, home) => spawnSync("node", [BIN, ...args], {
  encoding: "utf8", cwd: home,
  env: { ...process.env, HOME: home, BRAIN_CONFIG: "", BRAIN_DIR: "" },
});
const syncWithEnv = (args, home, env) => spawnSync("node", [BIN, ...args], {
  encoding: "utf8", cwd: home,
  env: { ...process.env, HOME: home, BRAIN_CONFIG: "", BRAIN_DIR: "", ...env },
});

test("path --brain prints ~/.brain/<name> with no project config anywhere", () => {
  const home = fakeHome();
  const r = sync(["path", "--brain", "mybrain"], home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), path.join(home, ".brain", "mybrain"));
});

test("config --brain reads repo from the clone's own brain.config.yml", () => {
  const home = fakeHome({ mybrain: "you/mybrain" });
  const r = sync(["config", "--brain", "mybrain"], home);
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(r.stdout);
  assert.equal(cfg.repo, "you/mybrain");
  assert.equal(cfg.brain_dir, path.join(home, ".brain", "mybrain"));
});

test("config --brain for an unknown brain dies with a connect hint", () => {
  const home = fakeHome();
  const r = sync(["config", "--brain", "ghost"], home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /connect --repo/);
});

test("connect requires --repo owner/name", () => {
  const home = fakeHome();
  const r = sync(["connect"], home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--repo/);
});

test("connect onto an existing clone is a no-op that prints the path", () => {
  const home = fakeHome({ mybrain: "you/mybrain" });
  const dir = path.join(home, ".brain", "mybrain");
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });   // fake clone marker
  const r = sync(["connect", "--repo", "you/mybrain"], home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), dir);
});

// --- fix 1 & 2: brain-name validation ---

test("read --brain ../x rejects traversal name", () => {
  const home = fakeHome();
  const r = sync(["read", "--brain", "../x"], home);
  assert.equal(r.status, 1, "expected exit 1");
  assert.match(r.stderr, /invalid brain name/);
});

test("path --brain .. rejects dot-dot name", () => {
  const home = fakeHome();
  const r = sync(["path", "--brain", ".."], home);
  assert.equal(r.status, 1, "expected exit 1");
  assert.match(r.stderr, /invalid brain name/);
});

test("connect --repo owner/.. rejects dot-dot as derived brain name", () => {
  const home = fakeHome();
  const r = sync(["connect", "--repo", "owner/.."], home);
  assert.equal(r.status, 1, "expected exit 1");
  assert.match(r.stderr, /invalid brain name/);
});

// --- fix 4: connect onto an existing clone of a DIFFERENT repo ---

test("connect refuses to report an existing clone of a different repo as connected", () => {
  const home = fakeHome();
  const dir = path.join(home, ".brain", "mybrain");
  fs.mkdirSync(dir, { recursive: true });
  // Initialise a real (local) git repo and set its origin to you/mybrain
  const init = spawnSync("git", ["init", dir], { encoding: "utf8" });
  if (init.status !== 0) { /* skip if git unavailable in sandbox */ return; }
  spawnSync("git", ["remote", "add", "origin", "https://github.com/you/mybrain.git"], { encoding: "utf8", cwd: dir });
  // Asking to connect other/mybrain over the you/mybrain clone must fail
  const r = sync(["connect", "--repo", "other/mybrain"], home);
  assert.equal(r.status, 1, "expected exit 1 when remotes mismatch");
  assert.match(r.stderr, /refusing/);
});

test("connect accepts an existing clone whose remote matches --repo", () => {
  const home = fakeHome();
  const dir = path.join(home, ".brain", "mybrain");
  fs.mkdirSync(dir, { recursive: true });
  const init = spawnSync("git", ["init", dir], { encoding: "utf8" });
  if (init.status !== 0) { /* skip if git unavailable */ return; }
  spawnSync("git", ["remote", "add", "origin", "https://github.com/you/mybrain.git"], { encoding: "utf8", cwd: dir });
  const r = sync(["connect", "--repo", "you/mybrain"], home);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.trim().endsWith("mybrain"), `expected path ending in mybrain, got: ${r.stdout.trim()}`);
});

test("config legacy walk-up rejects dot-dot repo basename from brain.config.yml", () => {
  const home = fakeHome();
  // write a brain.config.yml with a dot-dot repo basename into a temp project dir (NOT under ~/.brain)
  const projectDir = path.join(home, "projects", "myproject");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "brain.config.yml"), "repo: owner/..\ndefault_branch: main\n");
  const r = spawnSync("node", [BIN, "config"], {
    encoding: "utf8", cwd: projectDir,
    env: { ...process.env, HOME: home, BRAIN_CONFIG: "", BRAIN_DIR: "" },
  });
  assert.equal(r.status, 1, "expected exit 1 for dot-dot repo basename");
  assert.match(r.stderr, /not a valid brain name/);
});

test("contribute uses BRAIN_AGENT_TRAILER when committing", () => {
  const home = fakeHome({ mybrain: "you/mybrain" });
  const dir = path.join(home, ".brain", "mybrain");
  const init = spawnSync("git", ["init", "-b", "main", dir], { encoding: "utf8" });
  if (init.status !== 0) return; // older git without -b support; keep this suite portable.
  spawnSync("git", ["remote", "add", "origin", "https://github.com/you/mybrain.git"], { encoding: "utf8", cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { encoding: "utf8", cwd: dir });
  spawnSync("git", ["config", "user.name", "Test Agent"], { encoding: "utf8", cwd: dir });
  fs.writeFileSync(path.join(dir, "note.md"), "hello\n");

  const trailer = "Co-Authored-By: OpenAI Codex <codex@openai.com>";
  const r = syncWithEnv([
    "contribute", "--brain", "mybrain", "--message", "Capture: test", "--dry-run",
  ], home, { BRAIN_AGENT_TRAILER: trailer });
  assert.equal(r.status, 0, r.stderr);

  const log = spawnSync("git", ["log", "-1", "--format=%B"], { encoding: "utf8", cwd: dir });
  assert.equal(log.status, 0, log.stderr);
  assert.match(log.stdout, /Capture: test/);
  assert.match(log.stdout, /Co-Authored-By: OpenAI Codex <codex@openai.com>/);
});

// --- auto-merge of knowledge-only contributions ---
// Hermetic end-to-end runs of `contribute`. A fake `gh` on PATH answers for GitHub out of a local
// bare repo, and a git insteadOf rule sends the tokened https push/pull to that same bare repo —
// so the real branch, commit, push, classification and merge decision all run, with no network.

const FAKE_GH = String.raw`#!/usr/bin/env node
// Test double for the GitHub CLI: the bare repo in FAKE_GH_BARE plays GitHub. PR #7 is the one PR.
const fs = require("fs");
const { execFileSync } = require("child_process");
const a = process.argv.slice(2);
const bare = process.env.FAKE_GH_BARE;
fs.appendFileSync(bare + "/gh.log", JSON.stringify(a) + "\n");
const git = (...args) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8" });
const after = (flag) => a[a.indexOf(flag) + 1];
const head = () => fs.readFileSync(bare + "/pr-head", "utf8");
const refuse = (msg) => { console.error(msg); process.exit(1); };

if (a[0] === "pr" && a[1] === "create") {
  fs.writeFileSync(bare + "/pr-head", after("--head"));
  console.log("https://github.com/you/mybrain/pull/7");
} else if (a[0] === "api") {
  const route = a.find((x) => x.startsWith("repos/"));
  if (route.includes("/contents/brain.config.yml")) process.stdout.write(git("show", "main:brain.config.yml"));
  else if (route.endsWith("/pulls/7/files")) process.stdout.write(git("diff", "--name-only", "--no-renames", "main..." + head()));
  else console.log(process.env.FAKE_GH_REPO || "{}");
} else if (a[0] === "pr" && a[1] === "view") {
  if (after("--json") === "state") console.log(JSON.stringify({ state: fs.existsSync(bare + "/pr-merged") ? "MERGED" : "OPEN" }));
  else {
    // FAKE_GH_MERGEABLE is the sequence GitHub answers with, one value per poll; the last one sticks.
    const seq = (process.env.FAKE_GH_MERGEABLE || "MERGEABLE").split(",");
    const n = fs.existsSync(bare + "/polls") ? Number(fs.readFileSync(bare + "/polls", "utf8")) : 0;
    fs.writeFileSync(bare + "/polls", String(n + 1));
    console.log(JSON.stringify({ mergeable: seq[Math.min(n, seq.length - 1)] }));
  }
} else if (a[0] === "pr" && a[1] === "merge") {
  if (a.includes("--auto")) {
    if (process.env.FAKE_GH_AUTO === "refuse") refuse("GraphQL: Auto merge is not allowed for this repository");
  } else {
    if (process.env.FAKE_GH_MERGE === "refuse")
      refuse("X Pull request you/mybrain#7 is not mergeable: the base branch policy prohibits the merge.\nadd the --auto flag.");
    git("update-ref", "refs/heads/main", "refs/heads/" + head());   // a fast-forward stands in for the merge
    if (a.includes("--delete-branch")) git("update-ref", "-d", "refs/heads/" + head());
    fs.writeFileSync(bare + "/pr-merged", "1");
  }
}
`;

const BRAIN_CONFIG_YML = `repo: you/mybrain
default_branch: main
ingestion: local
dimensions:
  - name: technical
    blurb: "architecture, backend, clients, infra"
  - name: product
    blurb: "what we're building and why"
infra_folders:
  - _inbox        # loading dock
  - decisions     # the decisions log (ADRs)
glossary_note: ubiquitous-language
`;
const CAPTURE = "_inbox/manual-2026-02-02-0900.md";

// A Brain clone under a fake $HOME plus the bare repo that plays its GitHub remote. Returns null
// when git is too old for `init -b` (keeps the suite portable, like the tests above).
function ghBrain({ config = BRAIN_CONFIG_YML } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brain-merge-"));
  const bare = path.join(home, "github.git");
  const dir = path.join(home, ".brain", "mybrain");
  const bin = path.join(home, "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  const env = {
    ...process.env, HOME: home, BRAIN_CONFIG: "", BRAIN_DIR: "", GH_TOKEN: "tok",
    PATH: bin + path.delimiter + process.env.PATH, FAKE_GH_BARE: bare,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://x-access-token:tok@github.com/you/mybrain.git",
  };
  const g = (args, cwd = dir) => spawnSync("git", args, { encoding: "utf8", cwd, env });
  if (g(["init", "--bare", "-b", "main", bare], home).status !== 0) return null;
  g(["init", "-b", "main", dir], home);
  g(["config", "user.email", "test@example.com"]);
  g(["config", "user.name", "Test Agent"]);
  g(["remote", "add", "origin", "https://github.com/you/mybrain.git"]);
  const write = (rel, text = "x\n") => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  write("brain.config.yml", config);
  write("README.md", "# mybrain\n");
  write("_inbox/_TEMPLATE.md", "template\n");
  write("_inbox/manual-2026-01-01-0000.md", "an older capture, already on main\n");
  write("technical/index.md", "# technical\n");
  g(["add", "-A"]);
  g(["commit", "-m", "init brain"]);
  g(["push", bare, "main:main"]);
  return {
    dir, bare, g, write,
    contribute: (args = [], extraEnv = {}) => spawnSync("node",
      [BIN, "contribute", "--brain", "mybrain", "--message", "Capture: test", ...args],
      { encoding: "utf8", cwd: home, env: { ...env, ...extraEnv } }),
    // every `gh` invocation of the run, one string each
    ghCalls: () => fs.readFileSync(path.join(bare, "gh.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).join(" ")),
    // is this path on the remote's main?
    onMain: (rel) => g(["cat-file", "-e", `main:${rel}`], bare).status === 0,
    branch: () => g(["branch", "--show-current"]).stdout.trim(),
  };
}
const merges = (b) => b.ghCalls().filter((c) => c.startsWith("pr merge"));

test("contribute merges a capture-only PR and leaves the clone current on the default branch", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE, "a decision worth keeping\n");
  const r = b.contribute();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "https://github.com/you/mybrain/pull/7", "stdout stays the PR URL only");
  assert.match(r.stderr, /knowledge-only PR — merged into main \(squash\)/);
  assert.deepEqual(merges(b), ["pr merge 7 --repo you/mybrain --squash --delete-branch"]);
  assert.ok(b.onMain(CAPTURE), "the capture is on the remote's main");
  assert.equal(b.branch(), "main", "the clone is back on the default branch");
  assert.ok(fs.existsSync(path.join(b.dir, CAPTURE)), "the merged capture is in the working copy");
  assert.equal(b.g(["branch", "--list", "brain-sync/*"]).stdout.trim(), "", "the contribution branch is gone");
});

test("contribute merges notes, ADRs, attachments, the glossary and a capture removal as knowledge", () => {
  const b = ghBrain();
  if (!b) return;
  b.write("technical/caching.md");
  b.write("technical/index.md", "# technical\n- [[caching]]\n");
  b.write("product/specs/onboarding.md");
  b.write("decisions/ADR-0001-cache.md");
  b.write("_attachments/diagram.pdf");
  b.write("ubiquitous-language.md");
  fs.rmSync(path.join(b.dir, "_inbox/manual-2026-01-01-0000.md"));   // local ingestion files the capture
  const r = b.contribute();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /merged into main/);
  assert.ok(b.onMain("product/specs/onboarding.md"));
  assert.ok(!b.onMain("_inbox/manual-2026-01-01-0000.md"), "the filed capture left _inbox on main");
});

// Each of these is the Brain's machinery: one such path in the PR keeps the whole PR open.
for (const [what, change] of [
  ["brain.config.yml", (b) => b.write("brain.config.yml", BRAIN_CONFIG_YML + "  - name: infra\n")],
  [".github/workflows/ingest.yml", (b) => b.write(".github/workflows/ingest.yml")],
  ["README.md", (b) => b.write("README.md", "# mybrain, edited\n")],
  ["_inbox/_TEMPLATE.md", (b) => b.write("_inbox/_TEMPLATE.md", "a new schema\n")],
  ["tools/hack.mjs", (b) => b.write("tools/hack.mjs")],
  ["infra/index.md", (b) => b.write("infra/index.md")],                 // not a configured dimension
  ["technical/.obsidian/app.json", (b) => b.write("technical/.obsidian/app.json")],
  ["notes.md", (b) => b.write("notes.md")],                            // a root file that is not the glossary
]) {
  test(`contribute leaves a PR that touches ${what} open for a human`, () => {
    const b = ghBrain();
    if (!b) return;
    b.write(CAPTURE);          // real knowledge rides along — it must not carry the machinery in
    change(b);
    const r = b.contribute();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "https://github.com/you/mybrain/pull/7");
    assert.match(r.stderr, /PR left open — it touches the Brain's machinery/);
    assert.ok(r.stderr.includes(what), `names the offending path: ${r.stderr}`);
    assert.deepEqual(merges(b), [], "no merge was attempted");
    assert.ok(!b.onMain(CAPTURE));
    assert.match(b.branch(), /^brain-sync\//, "the clone stays on the contribution branch");
  });
}

test("contribute treats a rename out of the machinery as machinery", () => {
  const b = ghBrain();
  if (!b) return;
  b.g(["mv", "README.md", "technical/readme-as-a-note.md"]);
  const r = b.contribute();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PR left open — it touches the Brain's machinery.*README\.md/);
  assert.deepEqual(merges(b), []);
});

test("contribute honors auto_merge: false in the Brain's config", () => {
  const b = ghBrain({ config: BRAIN_CONFIG_YML + "auto_merge: false   # every PR waits for a human\n" });
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PR left open — auto_merge: false in brain\.config\.yml/);
  assert.deepEqual(merges(b), []);
});

test("contribute reads the policy from the base branch, not from a stale clone", () => {
  const b = ghBrain();
  if (!b) return;
  // The team switches auto-merge off on main; this clone has not pulled that commit.
  b.write("brain.config.yml", BRAIN_CONFIG_YML + "auto_merge: false\n");
  b.g(["commit", "-am", "require a human on every merge"]);
  b.g(["push", b.bare, "main:main"]);
  b.g(["reset", "--hard", "HEAD~1"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PR left open — auto_merge: false in brain\.config\.yml/);
  assert.deepEqual(merges(b), []);
});

test("contribute --no-merge opens the PR and asks GitHub nothing further", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute(["--no-merge"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PR left open — --no-merge/);
  assert.equal(b.ghCalls().length, 1, "only `gh pr create` ran");
});

test("contribute leaves a conflicting PR open", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGEABLE: "CONFLICTING" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /PR left open — it conflicts with main/);
  assert.deepEqual(merges(b), []);
});

test("contribute waits for GitHub to compute mergeability before merging", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGEABLE: "UNKNOWN,MERGEABLE" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /merged into main/);
  assert.equal(b.ghCalls().filter((c) => c.startsWith("pr view")).length, 2, "polled until it was known");
});

test("contribute uses a merge commit when the repo does not allow squash", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_REPO: JSON.stringify({ allow_squash_merge: false, allow_merge_commit: true }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /merged into main \(merge\)/);
  assert.deepEqual(merges(b), ["pr merge 7 --repo you/mybrain --merge --delete-branch"]);
});

test("contribute hands a PR on a protected branch to GitHub auto-merge, never --admin", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGE: "refuse" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /GitHub auto-merge armed \(squash\)/);
  assert.deepEqual(merges(b), [
    "pr merge 7 --repo you/mybrain --squash --delete-branch",
    "pr merge 7 --repo you/mybrain --squash --auto",
  ]);
  assert.ok(!b.ghCalls().some((c) => c.includes("--admin")));
  assert.ok(!b.onMain(CAPTURE), "nothing merged yet");
  assert.match(b.branch(), /^brain-sync\//);
});

test("contribute still succeeds, PR open, when GitHub refuses both the merge and auto-merge", () => {
  const b = ghBrain();
  if (!b) return;
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGE: "refuse", FAKE_GH_AUTO: "refuse" });
  assert.equal(r.status, 0, "an unmerged PR is still a successful contribution: " + r.stderr);
  assert.equal(r.stdout.trim(), "https://github.com/you/mybrain/pull/7");
  assert.match(r.stderr, /PR left open — GitHub refused the merge: X Pull request you\/mybrain#7 is not mergeable/);
  assert.ok(!r.stderr.includes("add the --auto flag"), "only the first line of gh's message is relayed");
});
