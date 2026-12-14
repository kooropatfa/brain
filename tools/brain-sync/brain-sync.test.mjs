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
const git = (...args) => execFileSync("git", ["-C", bare, "-c", "user.name=GitHub", "-c", "user.email=noreply@github.com", ...args], { encoding: "utf8" });
const after = (flag) => a[a.indexOf(flag) + 1];
const head = () => fs.readFileSync(bare + "/pr-head", "utf8");
const refuse = (msg) => { console.error(msg); process.exit(1); };
const changed = () => git("diff", "--name-status", "-M", "main..." + head()).trim().split("\n").map((l) => l.split("\t"));

if (a[0] === "pr" && a[1] === "create") {
  if (process.env.FAKE_GH_CREATE === "refuse") refuse("pull request create failed: GraphQL: Resource not accessible by personal access token (createPullRequest)");
  fs.writeFileSync(bare + "/pr-head", after("--head"));
  console.log("https://github.com/you/mybrain/pull/7");
} else if (a[0] === "api" && a[1] === "graphql") {
  // FAKE_GH_MERGEABLE is the sequence GitHub answers with, one value per read; the last one sticks.
  const seq = (process.env.FAKE_GH_MERGEABLE || "MERGEABLE").split(",");
  const reads = fs.readFileSync(bare + "/gh.log", "utf8").split("\n").filter((l) => l.startsWith("api graphql")).length;
  console.log(JSON.stringify({ data: { repository: {
    squashMergeAllowed: process.env.FAKE_GH_SQUASH !== "off", mergeCommitAllowed: true,
    pullRequest: {
      state: fs.existsSync(bare + "/pr-merged") ? "MERGED" : "OPEN",
      mergeable: seq[Math.min(reads, seq.length) - 1],
      changedFiles: Number(process.env.FAKE_GH_CHANGED_FILES || changed().length),
    },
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
  if (process.env.FAKE_GH_MERGE === "queue") {   // accepted, exit 0 — and not merged
    console.log("✓ Pull request you/mybrain#7 will be added to the merge queue for main when ready");
  } else {
    // a real squash merge, done in the bare repo: the merged tree as one new commit on main
    const tree = git("merge-tree", "--write-tree", "main", head()).split("\n")[0];
    git("update-ref", "refs/heads/main", git("commit-tree", tree, "-p", "main", "-m", "squash of PR #7").trim());
    fs.writeFileSync(bare + "/pr-merged", "");
  }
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

// A Brain clone under a fake $HOME plus the bare repo that plays its GitHub remote. Built once,
// copied per scenario. Needs git >= 2.38 (`init -b`, `merge-tree --write-tree`); on an older git
// the scenarios are reported as skipped, not passed.
const brainAt = (home) => {
  const bare = path.join(home, "github.git");
  const dir = path.join(home, ".brain", "mybrain");
  const env = {
    HOME: home, GH_TOKEN: "tok", FAKE_GH_BARE: bare,
    PATH: path.join(home, "bin") + path.delimiter + process.env.PATH,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://x-access-token:tok@github.com/you/mybrain.git",
  };
  const g = (args, cwd = dir) => spawnSync("git", args, { encoding: "utf8", cwd, env: { ...process.env, ...env } });
  const write = (rel, text = "x\n") => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  return { home, dir, bare, env, g, write };
};
let template;
function ghTemplate() {
  if (template !== undefined) return template;
  const t = brainAt(fs.mkdtempSync(path.join(os.tmpdir(), "brain-merge-template-")));
  fs.mkdirSync(path.join(t.home, "bin"));
  fs.mkdirSync(t.dir, { recursive: true });
  fs.writeFileSync(path.join(t.home, "bin", "gh"), FAKE_GH, { mode: 0o755 });
  if (t.g(["init", "--bare", "-b", "main", t.bare], t.home).status !== 0) return (template = null);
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
  return (template = t.g(["merge-tree", "--write-tree", "main", "main"], t.bare).status === 0 ? t.home : null);
}
function ghBrain() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brain-merge-"));
  fs.cpSync(ghTemplate(), home, { recursive: true });
  const b = brainAt(home);
  const run = (args = [], extraEnv = {}) =>
    syncWithEnv(["contribute", "--brain", "mybrain", "--message", "Capture: test", ...args], home, { ...b.env, ...extraEnv });
  const ghCalls = () => fs.existsSync(path.join(b.bare, "gh.log")) ? fs.readFileSync(path.join(b.bare, "gh.log"), "utf8").trim().split("\n") : [];
  return {
    ...b, run, ghCalls,
    // Whenever a PR gets opened, two things hold: exit 0 (a PR left open is still a success), and
    // stdout is the PR URL and nothing else.
    contribute: (args, extraEnv) => {
      const r = run(args, extraEnv);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), PR_URL);
      return r;
    },
    merges: () => ghCalls().filter((c) => c.startsWith("pr merge")),
    // commit + push straight to the remote's main, leaving the clone on it — "the team changed main"
    onRemoteMain: (rel, text) => { b.write(rel, text); b.g(["add", "-A"]); b.g(["commit", "-m", "change " + rel]); b.g(["push", b.bare, "main:main"]); },
    remoteHas: (rel) => b.g(["cat-file", "-e", `main:${rel}`], b.bare).status === 0,
    remoteFile: (rel) => b.g(["show", `main:${rel}`], b.bare).stdout,
    branch: () => b.g(["branch", "--show-current"]).stdout.trim(),
    status: () => b.g(["status", "--porcelain"]).stdout,
    pending: () => b.g(["branch", "--list", "brain-sync/*", "--format=%(refname:short)"]).stdout.trim().split("\n").filter(Boolean),
    has: (rel) => fs.existsSync(path.join(b.dir, rel)),
  };
}
const scenario = (name, body) =>
  test(name, { skip: ghTemplate() ? false : "needs git >= 2.38 (init -b, merge-tree --write-tree)" }, () => body(ghBrain()));
// The clone after a PR was opened and left open: back on the default branch, the contribution
// kept on its own local branch, nothing on the remote's main.
function assertHeld(b) {
  assert.deepEqual(b.merges(), [], "no merge was attempted");
  assert.ok(!b.remoteHas(CAPTURE), "nothing reached the remote's main");
  assert.equal(b.branch(), "main", "the clone is not left parked on the contribution branch");
  assert.equal(b.status(), "", "the pending contribution is not in the default branch's working copy");
  assert.equal(b.pending().length, 1, "the contribution keeps its local branch");
}

scenario("contribute merges a capture-only PR and leaves the clone current on the default branch", (b) => {
  b.write(CAPTURE, "a decision worth keeping\n");
  const r = b.contribute();
  assert.match(r.stderr, /knowledge-only PR — merged into main \(squash\)/);
  const [merge, ...more] = b.merges();
  assert.deepEqual(more, []);
  assert.match(merge, /^pr merge 7 --repo you\/mybrain --squash --delete-branch --match-head-commit [0-9a-f]{40}$/);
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
  ["tools/hack.mjs", "infra/index.md", "technical/.obsidian/app.json", "technical/CODEOWNERS", "notes.md"],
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

scenario("contribute leaves a PR that deletes a filed note open", (b) => {
  b.write(CAPTURE);
  fs.rmSync(path.join(b.dir, "technical/index.md"));
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — it removes filed knowledge, a human merges it: technical/index.md\n"), r.stderr);
  assertHeld(b);
});

// --- what goes into the PR, and what happens to the clone ---

scenario("contribute does not carry an earlier, held contribution into the next PR", (b) => {
  b.write("README.md", "# mybrain, with a machinery change\n");
  assert.match(b.contribute().stderr, /PR left open — it touches the Brain's machinery/);
  b.write(CAPTURE);
  const r = b.contribute(["--message", "Capture: the next one"]);
  assert.match(r.stderr, /merged into main/);
  assert.ok(b.remoteHas(CAPTURE));
  assert.equal(b.remoteFile("README.md"), "# mybrain\n", "the held README change did not ride in");
});

scenario("contribute lifts the contribution off unmerged commits the clone is sitting on", (b) => {
  b.g(["checkout", "-b", "left-here-by-an-older-version"]);
  b.write("README.md", "# an unmerged machinery commit under HEAD\n");
  b.g(["commit", "-am", "held for a human"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.match(r.stderr, /lifted the contribution onto main/);
  assert.match(r.stderr, /merged into main/);
  assert.equal(b.remoteFile("README.md"), "# mybrain\n", "the commit under HEAD is not in the PR");
  assert.equal(b.branch(), "main");
});

scenario("contribute gives the edits back when they cannot be separated from the commits under HEAD", (b) => {
  b.g(["checkout", "-b", "parked"]);
  b.write("technical/index.md", "# technical (held)\n");
  b.g(["commit", "-am", "held for a human"]);
  b.write("technical/index.md", "# technical (held, then edited)\n");
  const r = b.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /sits on commits that are not on main \(parked\), and your edits do not apply to main without them — your edits are back in the clone, uncommitted/);
  assert.equal(b.branch(), "parked");
  assert.equal(b.status(), " M technical/index.md\n", "the edit is uncommitted again");
  assert.deepEqual(b.pending(), []);
  assert.deepEqual(b.ghCalls(), [], "nothing was pushed or opened");
});

scenario("contribute from a clone that is behind the remote merges a clean contribution", (b) => {
  b.onRemoteMain("technical/caching.md", "landed upstream while this clone was not looking\n");
  b.g(["reset", "--hard", "HEAD~1"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.match(r.stderr, /merged into main/);
  assert.ok(b.remoteHas(CAPTURE) && b.remoteHas("technical/caching.md"), "main has the upstream change and the capture");
  assert.ok(b.has(CAPTURE) && b.has("technical/caching.md"), "the clone caught up");
});

scenario("contribute opens the PR even when an edit overlaps a change the clone has not pulled", (b) => {
  b.onRemoteMain("technical/index.md", "# technical\n- [[a-note-from-upstream]]\n");
  b.g(["reset", "--hard", "HEAD~1"]);
  b.write("technical/index.md", "# technical\n- [[my-note]]\n");
  b.write("technical/my-note.md");
  const r = b.contribute([], { FAKE_GH_MERGEABLE: "CONFLICTING" });   // what GitHub answers for such a PR
  assert.ok(r.stderr.includes("PR left open — it conflicts with main\n"), r.stderr);
  assertHeld(b);
});

scenario("contribute gives the edits back when the push fails, and the retry works", (b) => {
  const hook = path.join(b.bare, "hooks", "pre-receive");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\ncat >/dev/null\necho 'no pushes today' >&2\nexit 1\n", { mode: 0o755 });
  b.write(CAPTURE);
  const r = b.run();
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /push failed: [\s\S]*your edits are back in the clone, uncommitted/);
  assert.equal(r.stdout, "", "no PR URL");
  assert.equal(b.branch(), "main");
  assert.equal(b.status(), `?? ${CAPTURE}\n`, "the capture is an uncommitted file again");
  assert.deepEqual(b.pending(), []);
  fs.rmSync(hook);
  assert.match(b.contribute().stderr, /merged into main/);
});

scenario("contribute says how to finish when the push landed but the PR could not be opened", (b) => {
  b.write(CAPTURE);
  const r = b.run([], { FAKE_GH_CREATE: "refuse" });
  assert.equal(r.status, 1, r.stderr);
  const [branch] = b.pending();
  assert.ok(r.stderr.includes(`your contribution is pushed as ${branch}; open its PR with: gh pr create --repo you/mybrain --base main --head ${branch} --fill`), r.stderr);
  assert.equal(b.g(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], b.bare).status, 0, "the branch is on the remote");
  assert.equal(b.branch(), "main");
  assert.equal(b.status(), "");
});

// --- the policy ---

scenario("contribute reads the policy from the base branch, not from a stale clone", (b) => {
  // The team switches auto-merge off on main; this clone has not pulled that commit.
  b.onRemoteMain("brain.config.yml", BRAIN_CONFIG_YML + "auto_merge: false   # every PR waits for a human\n");
  b.g(["reset", "--hard", "HEAD~1"]);
  b.write(CAPTURE);
  const r = b.contribute();
  assert.ok(r.stderr.includes("PR left open — auto_merge: false in brain.config.yml\n"), r.stderr);
  assertHeld(b);
});

for (const [value, said] of [
  ["flase", "auto_merge: flase in brain.config.yml"],
  ["[false]", "auto_merge in brain.config.yml is not a plain true or false"],
]) {
  scenario(`contribute fails closed on auto_merge: ${value}`, (b) => {
    b.onRemoteMain("brain.config.yml", BRAIN_CONFIG_YML + `auto_merge: ${value}\n`);
    b.write(CAPTURE);
    const r = b.contribute();
    assert.ok(r.stderr.includes(`PR left open — ${said}\n`), r.stderr);
    assert.deepEqual(b.merges(), []);
  });
}

scenario("contribute --no-merge opens the PR and asks GitHub nothing further", (b) => {
  b.write(CAPTURE);
  const r = b.contribute(["--no-merge"]);
  assert.ok(r.stderr.includes("PR left open — --no-merge\n"), r.stderr);
  assert.deepEqual(b.ghCalls().map((c) => c.split(" ").slice(0, 2).join(" ")), ["pr create"]);
  assertHeld(b);
});

// --- what GitHub answers ---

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
  const calls = b.ghCalls();
  const beforeMerge = calls.slice(0, calls.findIndex((c) => c.startsWith("pr merge")));
  assert.equal(beforeMerge.filter((c) => c.startsWith("api graphql")).length, 3);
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

scenario("contribute does not call a PR merged when GitHub only queued it", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_MERGE: "queue" });
  assert.match(r.stderr, /knowledge-only PR — GitHub accepted the merge but has not landed it yet/);
  assert.ok(!/merged into main/.test(r.stderr));
  assert.equal(b.merges().length, 1);
  assert.ok(!b.remoteHas(CAPTURE));
  assert.equal(b.branch(), "main");
  assert.equal(b.pending().length, 1, "the contribution keeps its local branch until it lands");
});

scenario("contribute leaves the PR open when GitHub lists fewer files than the PR changes", (b) => {
  b.write(CAPTURE);
  const r = b.contribute([], { FAKE_GH_CHANGED_FILES: "3001" });
  assert.ok(r.stderr.includes("PR left open — GitHub listed only 1 of its 3001 changed files\n"), r.stderr);
  assertHeld(b);
});
