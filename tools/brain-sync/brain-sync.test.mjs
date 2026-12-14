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

// --- contribute: auto-merge of knowledge-only PRs ---
// Hermetic end-to-end runs of `contribute`. A fake `gh` on PATH answers for GitHub out of a local
// bare repo, and a git insteadOf rule sends the tokened https fetch/push/pull to that same bare
// repo — so the real branch, commit, push, classification and merge decision all run, with no network.

const FAKE_GH = String.raw`#!/usr/bin/env node
// Test double for the GitHub CLI: the bare repo in FAKE_GH_BARE plays GitHub. PR #7 is the one PR.
const fs = require("fs");
const { execFileSync } = require("child_process");
const a = process.argv.slice(2);
const bare = process.env.FAKE_GH_BARE;
fs.appendFileSync(bare + "/gh.log", a.join(" ") + "\n");
const git = (...args) => execFileSync("git", ["-C", bare, ...args], { encoding: "utf8" });
const after = (flag) => a[a.indexOf(flag) + 1];
const head = () => fs.readFileSync(bare + "/pr-head", "utf8");
const refuse = (msg) => { console.error(msg); process.exit(1); };
const changed = () => git("diff", "--name-status", "-M", "main..." + head()).trim().split("\n").map((l) => l.split("\t"));

if (a[0] === "pr" && a[1] === "create") {
  fs.writeFileSync(bare + "/pr-head", after("--head"));
  console.log("https://github.com/you/mybrain/pull/7");
} else if (a[0] === "api" && a[1] === "graphql") {
  // FAKE_GH_MERGEABLE is the sequence GitHub answers with, one value per read; the last one sticks.
  const seq = (process.env.FAKE_GH_MERGEABLE || "MERGEABLE").split(",");
  const reads = fs.readFileSync(bare + "/gh.log", "utf8").split("\n").filter((l) => l.startsWith("api graphql")).length;
  console.log(JSON.stringify({ data: { repository: {
    squashMergeAllowed: process.env.FAKE_GH_SQUASH !== "off", mergeCommitAllowed: true,
    pullRequest: { mergeable: seq[Math.min(reads, seq.length) - 1], changedFiles: Number(process.env.FAKE_GH_CHANGED_FILES || changed().length) },
  } } }));
} else if (a[0] === "api") {
  const route = a.find((x) => x.startsWith("repos/"));
  if (route.includes("/contents/brain.config.yml")) process.stdout.write(git("show", "main:brain.config.yml"));
  else {
    // pulls/7/files through the tool's --jq: status, filename, previous_filename — tab-separated
    const STATUS = { A: "added", M: "modified", D: "removed", R: "renamed" };
    for (const [st, one, two] of changed()) console.log([STATUS[st[0]], two || one, two ? one : ""].join("\t"));
  }
} else if (a[0] === "pr" && a[1] === "merge") {
  if (process.env.FAKE_GH_MERGE === "refuse")
    refuse("X Pull request you/mybrain#7 is not mergeable: the base branch policy prohibits the merge.\nadd the --auto flag.");
  if (after("--match-head-commit") !== git("rev-parse", "refs/heads/" + head()).trim()) refuse("Head branch was modified.");
  git("update-ref", "refs/heads/main", "refs/heads/" + head());   // a fast-forward stands in for the merge
}
`;

const BRAIN_CONFIG_YML = `repo: you/mybrain
default_branch: main
ingestion: local
dimensions:
  - name: technical
    blurb: "architecture, backend, clients, infra"
  - name: r.and.d             # dots are legal in a dimension name (brain-init allows them)
    blurb: "experiments"
infra_folders:
  - _inbox        # loading dock
  - decisions     # the decisions log (ADRs)
integrations:
  - name: tools               # a list of names that is NOT the dimensions block
glossary_note: ubiquitous-language
`;
const CAPTURE = "_inbox/manual-2026-02-02-0900.md";
const PR_URL = "https://github.com/you/mybrain/pull/7";

// A Brain clone under a fake $HOME plus the bare repo that plays its GitHub remote, built once and
// copied per test. null when git is too old for `init -b` (keeps the suite portable).
let template;
function ghBrain() {
  const ghEnv = (home) => ({
    HOME: home, GH_TOKEN: "tok", FAKE_GH_BARE: path.join(home, "github.git"),
    PATH: path.join(home, "bin") + path.delimiter + process.env.PATH,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${path.join(home, "github.git")}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://x-access-token:tok@github.com/you/mybrain.git",
  });
  const make = (home) => {
    const env = ghEnv(home);
    const dir = path.join(home, ".brain", "mybrain");
    const bare = env.FAKE_GH_BARE;
    const g = (args, cwd = dir) => spawnSync("git", args, { encoding: "utf8", cwd, env: { ...process.env, ...env } });
    const write = (rel, text = "x\n") => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    return { home, dir, bare, env, g, write };
  };
  if (template === undefined) {
    const t = make(fs.mkdtempSync(path.join(os.tmpdir(), "brain-merge-template-")));
    fs.mkdirSync(path.join(t.home, "bin"));
    fs.mkdirSync(t.dir, { recursive: true });
    fs.writeFileSync(path.join(t.home, "bin", "gh"), FAKE_GH, { mode: 0o755 });
    if (t.g(["init", "--bare", "-b", "main", t.bare], t.home).status !== 0) template = null;
    else {
      t.g(["init", "-b", "main", t.dir], t.home);
      t.g(["config", "user.email", "test@example.com"]);
      t.g(["config", "user.name", "Test Agent"]);
      t.write("brain.config.yml", BRAIN_CONFIG_YML);
      t.write("README.md", "# mybrain\n");
      t.write("_inbox/_TEMPLATE.md", "template\n");
      t.write("_inbox/manual-2026-01-01-0000.md", "an older capture, already on main\n");
      t.write("technical/index.md", "# technical\n");
      t.g(["add", "-A"]);
      t.g(["commit", "-m", "init brain"]);
      t.g(["push", t.bare, "main:main"]);
      template = t.home;
    }
  }
  if (!template) return null;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brain-merge-"));
  fs.cpSync(template, home, { recursive: true });
  const b = make(home);
  return {
    ...b,
    // Two things hold for every outcome: a PR left open is still a success, and stdout is the URL only.
    contribute: (args = [], extraEnv = {}) => {
      const r = syncWithEnv(["contribute", "--brain", "mybrain", "--message", "Capture: test", ...args], home, { ...b.env, ...extraEnv });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), PR_URL);
      return r;
    },
    ghCalls: () => fs.readFileSync(path.join(b.bare, "gh.log"), "utf8").trim().split("\n"),
    merges() { return this.ghCalls().filter((c) => c.startsWith("pr merge")); },
    // commit + push straight to the remote's main, leaving the clone on it — "the team changed main"
    onRemoteMain: (rel, text) => { b.write(rel, text); b.g(["add", "-A"]); b.g(["commit", "-m", "change " + rel]); b.g(["push", b.bare, "main:main"]); },
    remoteHas: (rel) => b.g(["cat-file", "-e", `main:${rel}`], b.bare).status === 0,
    remoteFile: (rel) => b.g(["show", `main:${rel}`], b.bare).stdout,
    branch: () => b.g(["branch", "--show-current"]).stdout.trim(),
    pending: () => b.g(["branch", "--list", "brain-sync/*", "--format=%(refname:short)"]).stdout.trim().split("\n").filter(Boolean),
    has: (rel) => fs.existsSync(path.join(b.dir, rel)),
  };
}
const scenario = (name, body) => test(name, () => { const b = ghBrain(); if (b) body(b); });
// The clone after a PR was left open: back on the default branch, the contribution kept on its own branch.
function assertHeld(b) {
  assert.deepEqual(b.merges(), [], "no merge was attempted");
  assert.ok(!b.remoteHas(CAPTURE), "nothing reached the remote's main");
  assert.equal(b.branch(), "main", "the clone is not left parked on the contribution branch");
  assert.ok(!b.has(CAPTURE), "the pending contribution is not in the default branch's working copy");
  assert.equal(b.pending().length, 1, "the contribution keeps its local branch");
}

scenario("contribute merges a capture-only PR and leaves the clone current on the default branch", (b) => {
  b.write(CAPTURE, "a decision worth keeping\n");
  const r = b.contribute();
  assert.match(r.stderr, /knowledge-only PR — merged into main \(squash\)/);
  const [merge, ...more] = b.merges();
  assert.deepEqual(more, []);
  const m = merge.match(/^pr merge 7 --repo you\/mybrain --squash --delete-branch --match-head-commit ([0-9a-f]{40})$/);
  assert.ok(m, merge);
  assert.equal(m[1], b.g(["rev-parse", "main"], b.bare).stdout.trim(), "it merged exactly the commit it pushed");
  assert.ok(b.remoteHas(CAPTURE), "the capture is on the remote's main");
  assert.equal(b.branch(), "main");
  assert.ok(b.has(CAPTURE), "the merged capture is in the working copy");
  assert.deepEqual(b.pending(), [], "the contribution branch is gone");
});

scenario("contribute merges notes, ADRs, attachments, the glossary, a move and a capture's filing as knowledge", (b) => {
  b.write("technical/caching.md");
  b.write("r.and.d/findings.md");
  b.write("decisions/ADR-0001-cache.md");
  b.write("_attachments/diagram.pdf");
  b.write("ubiquitous-language.md");
  b.g(["mv", "technical/index.md", "technical/moc.md"]);                // a rename inside knowledge is a move
  fs.rmSync(path.join(b.dir, "_inbox/manual-2026-01-01-0000.md"));      // local ingestion files the capture
  const r = b.contribute();
  assert.match(r.stderr, /merged into main/);
  assert.ok(b.remoteHas("r.and.d/findings.md") && b.remoteHas("technical/moc.md"));
  assert.ok(!b.remoteHas("_inbox/manual-2026-01-01-0000.md"), "the filed capture left _inbox on main");
});

// Each path here is the Brain's machinery: one of them in a PR keeps the whole PR open, the
// knowledge in it included. Two runs cover them all — the message names up to five offenders.
for (const paths of [
  ["brain.config.yml", ".github/workflows/ingest.yml", "README.md", "_inbox/_TEMPLATE.md", "_inbox/nested/raw.md"],
  ["tools/hack.mjs", "infra/index.md", "technical/.obsidian/app.json", "notes.md"],
]) {
  scenario(`contribute leaves a PR open when it touches ${paths.join(", ")}`, (b) => {
    b.write(CAPTURE);
    for (const p of paths) b.write(p, p === "brain.config.yml" ? BRAIN_CONFIG_YML + "auto_merge: true\n" : "edited\n");
    const r = b.contribute();
    const line = r.stderr.split("\n").find((l) => l.includes("PR left open"));
    assert.ok(line.startsWith("brain-sync: PR left open — it touches the Brain's machinery, a human merges it: "), line);
    assert.deepEqual(line.split(": ").pop().split(", ").sort(), [...paths].sort(), "every machinery path is named, and only those");
    assertHeld(b);
  });
}

scenario("contribute treats a rename out of the machinery as machinery", (b) => {
  b.g(["mv", "README.md", "technical/readme-as-a-note.md"]);
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — it touches the Brain's machinery, a human merges it: README.md\n"), r.stderr);
  assert.deepEqual(b.merges(), []);
});

scenario("contribute leaves a PR that removes a filed note open", (b) => {
  b.write(CAPTURE);
  fs.rmSync(path.join(b.dir, "technical/index.md"));
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — it removes filed knowledge, a human merges it: technical/index.md\n"), r.stderr);
  assertHeld(b);
});

scenario("contribute does not carry an earlier, held contribution into the next PR", (b) => {
  b.write("README.md", "# mybrain, with a machinery change\n");
  assert.match(b.contribute().stderr, /PR left open — it touches the Brain's machinery/);
  b.write(CAPTURE);
  const r = b.contribute(["--message", "Capture: the next one"]);
  assert.match(r.stderr, /merged into main/);
  assert.ok(b.remoteHas(CAPTURE));
  assert.equal(b.remoteFile("README.md"), "# mybrain\n", "the held README change did not ride in");
});

scenario("contribute branches off the remote's base even when the clone sits on another branch", (b) => {
  b.g(["checkout", "-b", "left-here-by-an-older-version"]);
  b.write("README.md", "# an unmerged machinery commit under HEAD\n");
  b.g(["commit", "-am", "held for a human"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.match(r.stderr, /merged into main/);
  assert.equal(b.remoteFile("README.md"), "# mybrain\n", "the commit under HEAD is not in the PR");
  assert.equal(b.branch(), "main");
});

scenario("contribute reads the policy from the base branch, not from a stale clone", (b) => {
  // The team switches auto-merge off on main; this clone has not pulled that commit.
  b.onRemoteMain("brain.config.yml", BRAIN_CONFIG_YML + "auto_merge: false   # every PR waits for a human\n");
  b.g(["reset", "--hard", "HEAD~1"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — auto_merge: false in brain.config.yml\n"), r.stderr);
  assertHeld(b);
});

scenario("contribute fails closed on an auto_merge value it does not recognise", (b) => {
  b.onRemoteMain("brain.config.yml", BRAIN_CONFIG_YML + "auto_merge: flase\n");
  b.write(CAPTURE);
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — auto_merge: flase in brain.config.yml\n"), r.stderr);
  assert.deepEqual(b.merges(), []);
});

scenario("contribute --no-merge opens the PR and asks GitHub nothing further", (b) => {
  b.write(CAPTURE);
  const r = b.contribute(["--no-merge"]);
  assert.ok(r.stderr.includes("PR left open — --no-merge\n"), r.stderr);
  assert.deepEqual(b.ghCalls().map((c) => c.split(" ").slice(0, 2).join(" ")), ["pr create"]);
  assertHeld(b);
});

scenario("contribute leaves a conflicting PR open", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGEABLE: "CONFLICTING" });
  assert.ok(r.stderr.includes("PR left open — it conflicts with main\n"), r.stderr);
  assertHeld(b);
});

scenario("contribute asks again while GitHub is still computing mergeability", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGEABLE: "UNKNOWN,UNKNOWN,MERGEABLE" });
  assert.match(r.stderr, /merged into main/);
  assert.equal(b.ghCalls().filter((c) => c.startsWith("api graphql")).length, 3);
});

scenario("contribute uses a merge commit when the repo does not allow squash", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_SQUASH: "off" });
  assert.match(r.stderr, /merged into main \(merge\)/);
  assert.match(b.merges()[0], /^pr merge 7 --repo you\/mybrain --merge --delete-branch /);
});

scenario("contribute relays a refusal from GitHub and never forces the merge", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGE: "refuse" });
  assert.ok(r.stderr.includes(
    "PR left open — GitHub refused the merge: X Pull request you/mybrain#7 is not mergeable: the base branch policy prohibits the merge.\n"), r.stderr);
  assert.ok(!r.stderr.includes("add the --auto flag"), "only the first line of gh's message is relayed");
  assert.equal(b.merges().length, 1, "one attempt, no retry with other flags");
  assert.ok(!b.ghCalls().some((c) => /--admin|--auto/.test(c)));
  assert.ok(!b.remoteHas(CAPTURE));
  assert.equal(b.branch(), "main");
});

scenario("contribute leaves the PR open when GitHub lists fewer files than the PR changes", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_CHANGED_FILES: "3001" });
  assert.ok(r.stderr.includes("PR left open — GitHub listed only 1 of its 3001 changed files\n"), r.stderr);
  assertHeld(b);
});
