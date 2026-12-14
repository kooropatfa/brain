#!/usr/bin/env node
// brain-sync.mjs — the agent↔Brain connection. A portable, dependency-free helper that plugs into
// ANY agent session in ANY project and lets that agent (a) READ the Brain by cloning-or-pulling the
// Brain repo into a known local path, and (b) CONTRIBUTE by branching + committing a local edit and
// opening a PR against the Brain repo. It targets whatever Brain `brain.config.yml` names, so it is
// reusable across projects — never hardcoded to one Brain.
//
// Pure Node (macOS + Linux + Windows): no npm deps, no jq, no bash. Shells out to `git` and `gh`.
//
// Commands:
//   connect     first-clone a knowledge repo onto this machine.
//                 --repo <owner/name>              (required)
//                 --brain <name>                   (optional; overrides default name = repo basename)
//   read        clone-or-pull the Brain repo into the known local path (idempotent). Prints the path.
//   contribute  branch + commit local edits in the Brain clone + push + open a PR. Prints the PR URL.
//               A PR that only touches the Brain's KNOWLEDGE is then merged right away (see
//               "Auto-merge" below); one that touches its machinery stays open for a human.
//                 --message "<commit/PR title>"   (required)
//                 --branch  "<branch name>"        (optional; default brain-sync/<slug>-<short>)
//                 --body    "<PR body>"            (optional)
//                 --base    "<base branch>"        (optional; default = config default_branch)
//                 --no-merge                        (open the PR and leave it for a human)
//                 --dry-run                         (do everything except push + open PR)
//   path        print the resolved local Brain path and exit (no network).
//   config      print the resolved config (repo, default_branch, token_env, brain_dir) and exit.
//
// Brain addressing (two modes):
//   --brain <name>  address a Brain by its clone under ~/.brain/<name>. The clone's OWN
//                   brain.config.yml names the remote. No project-level config needed.
//                   `path --brain <name>` works even before the clone exists (pure local computation).
//   (fallback)      walk UP from $PWD looking for brain.config.yml (legacy single-Brain behaviour).
//
// Config discovery (fallback, so it works from an arbitrary directory):
//   1. --config <file>             explicit path
//   2. $BRAIN_CONFIG               env override
//   3. brain.config.yml found by walking UP from $PWD to the filesystem root
// Only the top-level SCALAR keys `repo:` and `default_branch:` are read (a deliberately scalar-only
// reader — it never parses YAML arrays/blocks, sidestepping the inline-array pitfall noted in the hub
// escalation; see README). `repo:` (owner/name) is required.
//
// Known local path (the "read" destination): $BRAIN_DIR, else ~/.brain/<name> (where name = repo-basename
// in fallback mode, or the explicit --brain value in --brain mode).
//
// Auth: a token read from env — var name is configurable (`token_env:` in config, or $BRAIN_TOKEN_ENV),
// default GH_TOKEN. If that var is empty, falls back to `gh auth token`. The token is used for BOTH
// git-over-HTTPS push and `gh` (gh reads GH_TOKEN natively). Never printed, never written to disk.
//
// Atomic commit attribution: one focused commit per contribution, with a configurable co-author
// trailer so Claude, Codex, and future agents can identify themselves truthfully.
//
// Auto-merge: knowledge does not wait for a review. After opening the PR, `contribute` asks GitHub
// which files it changes and merges it at once when EVERY one of them lies in the Brain's knowledge
// areas — _inbox/ captures, _attachments/, decisions/, the dimension folders and the glossary note.
// Any other path is the Brain's machinery (brain.config.yml, .github/, README, tooling, dotfiles,
// the _inbox schema docs) and leaves the PR open for a human, always; so does deleting a filed
// note. A Brain opts out with `auto_merge: false` in its brain.config.yml; one call opts out with
// --no-merge. Policy and dimensions are read from the BASE branch on the remote, never from this
// clone's working copy. A refusal from GitHub (a protected branch) is relayed, never forced.
//
// The clone: a PR carries its own contribution and nothing else — commits the clone is sitting on
// that the base does not have are left out. Once a PR exists the clone is returned to the default
// branch, merged or not. If the push fails, the edits are given back uncommitted for a retry.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_TRAILER = "Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>";
const die = (m) => { console.error("brain-sync: " + m); process.exit(1); };
const log = (m) => console.error("brain-sync: " + m);   // status to stderr; stdout reserved for results

// Shared brain-name validator. Rejects empty strings, path traversal (".", ".."), slashes, and
// any character outside the safe set — so ~/.brain/<name> can never escape ~/.brain/.
const validBrainName = (n) => /^[A-Za-z0-9._-]+$/.test(n) && n !== "." && n !== "..";

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { code: r.status ?? 1, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
const git = (args, cwd, env) => run("git", args, { cwd, env: env ? { ...process.env, ...env } : process.env });

// ---- args ----
const argv = process.argv.slice(2);
const command = argv[0];
const opt = {};
for (let i = 1; i < argv.length; i++) {
  const k = argv[i];
  if (k === "--config") opt.config = argv[++i];
  else if (k === "--message" || k === "-m") opt.message = argv[++i];
  else if (k === "--branch") opt.branch = argv[++i];
  else if (k === "--body") opt.body = argv[++i];
  else if (k === "--base") opt.base = argv[++i];
  else if (k === "--dry-run") opt.dryRun = true;
  else if (k === "--no-merge") opt.noMerge = true;
  else if (k === "--force-unbound") opt.forceUnbound = true;
  else if (k === "--brain") opt.brain = argv[++i];
  else if (k === "--repo") opt.repo = argv[++i];
  else die("unknown arg: " + k);
}
// Guard: flag-like or missing values indicate the user forgot to supply the argument.
if ("brain" in opt && (!opt.brain || opt.brain.startsWith("-"))) die("--brain needs a value");
if ("repo" in opt && (!opt.repo || opt.repo.startsWith("-"))) die("--repo needs a value");
if (!command || ["-h", "--help", "help"].includes(command)) {
  console.log(`brain-sync — agent↔Brain connection
Usage:
  brain-sync connect --repo <owner/name> [--brain <name>]
  brain-sync read    [--brain <name>]
  brain-sync contribute --message "<title>" [--brain <name>] [--branch <name>] [--body <text>] [--base <branch>] [--no-merge] [--dry-run] [--force-unbound]
  brain-sync path    [--brain <name>]
  brain-sync config  [--brain <name>]
Flags:
  --brain <name>   address a Brain by its clone under ~/.brain/<name> (no project config needed)
  --repo  <owner/name>  required for connect
  --no-merge       contribute: open the PR and leave it for a human
contribute merges a PR that only touches knowledge (_inbox/, _attachments/, decisions/, the
dimension folders, the glossary); a PR that touches anything else, or removes a filed note, stays
open for a human. Brain-wide opt-out: auto_merge: false in brain.config.yml.
Env: BRAIN_CONFIG, BRAIN_DIR, BRAIN_TOKEN_ENV (default GH_TOKEN). Reads repo from brain.config.yml.`);
  process.exit(command ? 0 : 2);
}

// ---- config discovery + scalar-only read ----
function findConfig() {
  if (opt.config) return path.resolve(opt.config);
  if (process.env.BRAIN_CONFIG) return path.resolve(process.env.BRAIN_CONFIG);
  let dir = process.cwd();
  for (;;) {
    const cand = path.join(dir, "brain.config.yml");
    if (fs.existsSync(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) break;       // hit filesystem root
    dir = parent;
  }
  die("no brain.config.yml found (searched up from cwd). Set --config or $BRAIN_CONFIG.");
}

// Read ONE top-level scalar by key. Deliberately handles scalars only — ignores list/block values so
// we never mis-handle an array (the inline-array bug the hub escalation flagged lives in a different,
// array-parsing tool; we avoid the whole class by reading only the scalars we need).
function readScalar(text, key) {
  const re = new RegExp(`^${key}\\s*:\\s*(.+?)\\s*(?:#.*)?$`, "m");
  const m = text.match(re);
  if (!m) return null;
  let v = m[1].trim();
  if (v === "" || v === "[" || v.startsWith("[") || v.startsWith("{")) return null;  // not a scalar
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v;
}

function loadConfig() {
  // --brain <name>: address a Brain by its clone under ~/.brain/<name>. The clone's OWN
  // brain.config.yml names the remote; `path` needs no config at all (pure local computation).
  if (opt.brain) {
    if (!validBrainName(opt.brain)) die(`invalid brain name: ${opt.brain}`);
    const brainDir = process.env.BRAIN_DIR
      ? path.resolve(process.env.BRAIN_DIR)
      : path.join(os.homedir(), ".brain", opt.brain);
    const file = path.join(brainDir, "brain.config.yml");
    if (command === "path")
      return { file, repo: null, defaultBranch: "main", tokenEnv: "GH_TOKEN", brainDir, repoBase: opt.brain };
    if (!fs.existsSync(file))
      die(`no Brain named '${opt.brain}' on this machine (expected ${file}). Run: brain-sync connect --repo <owner/name>`);
    const text = fs.readFileSync(file, "utf8");
    const repo = readScalar(text, "repo");
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo))
      die(`${file} must set 'repo: owner/name' (got: ${repo ?? "missing"})`);
    const defaultBranch = readScalar(text, "default_branch") || "main";
    const tokenEnv = process.env.BRAIN_TOKEN_ENV || readScalar(text, "token_env") || "GH_TOKEN";
    return { file, repo, defaultBranch, tokenEnv, brainDir, repoBase: opt.brain };
  }
  // fallback: walk up from cwd (legacy single-Brain behaviour)
  const file = findConfig();
  const text = fs.readFileSync(file, "utf8");
  const repo = readScalar(text, "repo");
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    die(`brain.config.yml (${file}) must set 'repo: owner/name' (got: ${repo ?? "missing"})`);
  }
  const defaultBranch = readScalar(text, "default_branch") || "main";
  const tokenEnv = process.env.BRAIN_TOKEN_ENV || readScalar(text, "token_env") || "GH_TOKEN";
  const repoBase = repo.split("/")[1];
  if (!validBrainName(repoBase)) die(`brain.config.yml (${file}) repo basename '${repoBase}' is not a valid brain name`);
  const brainDir = process.env.BRAIN_DIR
    ? path.resolve(process.env.BRAIN_DIR)
    : path.join(os.homedir(), ".brain", repoBase);
  return { file, repo, defaultBranch, tokenEnv, brainDir, repoBase };
}

// Resolve the auth token: configured env var first, then `gh auth token`. Returns "" if none.
function resolveToken(tokenEnv) {
  if (process.env[tokenEnv]) return process.env[tokenEnv];
  const r = run("gh", ["auth", "token"]);
  return r.code === 0 ? r.out : "";
}

function authedRemote(repo, token) {
  // x-access-token is the GitHub convention for a token-as-password over HTTPS.
  return token
    ? `https://x-access-token:${token}@github.com/${repo}.git`
    : `https://github.com/${repo}.git`;
}

// ---- command: connect (first clone of a knowledge repo onto this machine) ----
if (command === "connect") {
  if (!opt.repo || !/^[^/\s]+\/[^/\s]+$/.test(opt.repo)) die('connect needs --repo "<owner/name>"');
  const name = opt.brain || opt.repo.split("/")[1];
  if (!validBrainName(name)) die(`invalid brain name: ${name}`);
  const dir = process.env.BRAIN_DIR
    ? path.resolve(process.env.BRAIN_DIR)
    : path.join(os.homedir(), ".brain", name);
  if (fs.existsSync(path.join(dir, ".git"))) {
    // Verify the existing clone actually tracks the requested repo.
    const expectedUrl = `https://github.com/${opt.repo}.git`;
    const actualUrl = git(["remote", "get-url", "origin"], dir).out;
    const normalise = (u) => u.replace(/\.git$/, "");
    if (actualUrl && normalise(actualUrl) !== normalise(expectedUrl)) {
      die(`${dir} is a clone of ${actualUrl}, not ${opt.repo} — refusing to report it as connected`);
    }
    log(`already connected: ${dir}`); console.log(dir); process.exit(0);
  }
  if (fs.existsSync(dir) && fs.readdirSync(dir).length)
    die(`${dir} exists and is not a Brain clone — refusing to overwrite`);
  const tokenEnv = process.env.BRAIN_TOKEN_ENV || "GH_TOKEN";
  const token = resolveToken(tokenEnv);
  const redact = (s) => (token ? String(s).split(token).join("***") : String(s));
  log(`cloning ${opt.repo} into ${dir}`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const clone = git(["clone", authedRemote(opt.repo, token), dir]);
  if (clone.code !== 0) die(redact(`clone failed: ${clone.err || clone.out}`));
  git(["remote", "set-url", "origin", `https://github.com/${opt.repo}.git`], dir);   // scrub token
  if (!fs.existsSync(path.join(dir, "brain.config.yml")))
    log(`warning: ${opt.repo} contains no brain.config.yml — is it really a Brain knowledge repo?`);
  console.log(dir);
  process.exit(0);
}

const cfg = loadConfig();

// ---- command: config / path (no network) ----
if (command === "config") {
  const token = resolveToken(cfg.tokenEnv);
  console.log(JSON.stringify({
    config_file: cfg.file, repo: cfg.repo, default_branch: cfg.defaultBranch,
    token_env: cfg.tokenEnv, token_present: Boolean(token), brain_dir: cfg.brainDir,
  }, null, 2));
  process.exit(0);
}
if (command === "path") { console.log(cfg.brainDir); process.exit(0); }

// The default branch IS the Brain: `read` puts the clone there and `contribute` returns it there.
// Auth rides on the command line, never in .git/config.
const checkoutDefault = () => git(["checkout", cfg.defaultBranch], cfg.brainDir);
const pullDefault = (token, timeout) =>
  run("git", ["pull", "--ff-only", authedRemote(cfg.repo, token), cfg.defaultBranch], { cwd: cfg.brainDir, timeout });

// ---- command: read (clone-or-pull) ----
if (command === "read") {
  const token = resolveToken(cfg.tokenEnv);
  const redact = (s) => (token ? String(s).split(token).join("***") : String(s));
  const gitInside = fs.existsSync(path.join(cfg.brainDir, ".git"));
  if (gitInside) {
    log(`pulling ${cfg.repo} into ${cfg.brainDir}`);
    // Auth rides on the command line (never written to .git/config). Self-heal clones where an
    // older crashed run left a tokened URL persisted in origin (the old set-url dance could).
    const cur = git(["remote", "get-url", "origin"], cfg.brainDir).out;
    if (/x-access-token/.test(cur)) git(["remote", "set-url", "origin", `https://github.com/${cfg.repo}.git`], cfg.brainDir);
    const ck = checkoutDefault();
    if (ck.code !== 0) log(`note: could not checkout ${cfg.defaultBranch}: ${ck.err}`);
    const pull = pullDefault(token);
    if (pull.code !== 0) die(redact(`pull failed: ${pull.err || pull.out}`));
  } else {
    if (fs.existsSync(cfg.brainDir) && fs.readdirSync(cfg.brainDir).length)
      die(`${cfg.brainDir} exists and is not a Brain clone — refusing to overwrite`);
    log(`cloning ${cfg.repo} into ${cfg.brainDir}`);
    fs.mkdirSync(path.dirname(cfg.brainDir), { recursive: true });
    const clone = git(["clone", authedRemote(cfg.repo, token), cfg.brainDir]);
    if (clone.code !== 0) die(redact(`clone failed: ${clone.err || clone.out}`));
    // scrub token from the persisted remote URL
    git(["remote", "set-url", "origin", `https://github.com/${cfg.repo}.git`], cfg.brainDir);
  }
  console.log(cfg.brainDir);   // stdout = the known local path, for scripting
  process.exit(0);
}

// ---- auto-merge of knowledge-only contributions ----
// The Brain's knowledge areas, from a brain.config.yml text: the folders every Brain has (the set
// brain-init reserves), its dimension folders, and the glossary note. Dimension names are read off
// the `- name:` lines of the `dimensions:` block, in the grammar brain-init enforces — one regex,
// still no YAML parser. A name this cannot read is simply not a knowledge folder: the PR stays open.
function knowledgeAreas(configText) {
  const lines = configText.split(/\r?\n/);
  const at = lines.findIndex((l) => /^dimensions\s*:\s*(#.*)?$/.test(l));
  const rest = at === -1 ? [] : lines.slice(at + 1);
  const end = rest.findIndex((l) => /^[^\s#]/.test(l));   // the next top-level key ends the block
  const dims = (end === -1 ? rest : rest.slice(0, end))
    .map((l) => l.match(/^\s*-\s*name:\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*(?:#.*)?$/))
    .filter(Boolean).map((m) => m[1]);
  return {
    dirs: new Set(["_attachments", "decisions", ...dims]),
    glossary: (readScalar(configText, "glossary_note") || "ubiquitous-language") + ".md",
  };
}
// Mirrors SCHEMA_FILES in tools/classifier/new-captures.mjs: these live in _inbox/ but define how
// the pipeline reads it — machinery.
const SCHEMA_FILES = new Set(["_inbox/_TEMPLATE.md", "_inbox/README.md", "_inbox/.gitkeep"]);
function isKnowledgePath(p, areas) {
  const segs = p.split("/");
  if (SCHEMA_FILES.has(p) || segs.some((s) => s.startsWith("."))) return false;   // .github/, .obsidian/, …
  if (segs.at(-1) === "CODEOWNERS") return false;   // review rules — GitHub honours it in docs/ as well
  if (segs.length === 1) return p === areas.glossary;
  if (segs[0] === "_inbox") return segs.length === 2;   // direct children only, as the pipeline reads it
  return areas.dirs.has(segs[0]);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Merge the just-opened PR when it is knowledge-only. Default-escalate: whatever cannot be shown
// to be knowledge-only — within MERGE_BUDGET_MS — stays open. `ghRun(args, opts)` runs the GitHub
// CLI; `sha` is the commit that was pushed. Returns { merged, note }; `note` is the line the user reads.
const MERGE_BUDGET_MS = 30_000;
function autoMerge({ gh: ghRun, repo, base, url, sha }) {
  const open = (why) => ({ merged: false, note: `PR left open — ${why}` });
  if (opt.noMerge) return open("--no-merge");
  const num = (url.match(/\/pull\/(\d+)/) || [])[1];
  if (!num) return open("could not read the PR number from gh's output");
  // One budget for all the reads: a GitHub brown-out must cost seconds, not the caller's session
  // (the SessionEnd hook runs this inside a hard time limit).
  const deadline = Date.now() + MERGE_BUDGET_MS;
  const gh = (args) => ghRun(args, { timeout: Math.max(1, Math.min(12_000, deadline - Date.now())) });
  const few = (list) => list.slice(0, 5).join(", ") + (list.length > 5 ? ", …" : "");

  // 1. The Brain's policy and knowledge areas — from the base branch on the remote, never from
  //    this clone. An absent key means on; a key with anything but true/yes/on — a typo, a list —
  //    means off.
  const conf = gh(["api", "-H", "Accept: application/vnd.github.raw+json",
    `repos/${repo}/contents/brain.config.yml?ref=${encodeURIComponent(base)}`]);
  if (conf.code !== 0) return open(`could not read brain.config.yml on ${base}`);
  const policy = readScalar(conf.out, "auto_merge");
  if (/^auto_merge\s*:/m.test(conf.out) && !["true", "yes", "on"].includes((policy || "").toLowerCase()))
    return open(policy === null ? "auto_merge in brain.config.yml is not a plain true or false" : `auto_merge: ${policy} in brain.config.yml`);

  // 2. Every file the PR changes, as GitHub will merge it. A rename counts on both ends, so
  //    machinery cannot be renamed into knowledge.
  const listing = gh(["api", "--paginate", `repos/${repo}/pulls/${num}/files`,
    "--jq", '.[] | [.status, .filename, (.previous_filename // "")] | @tsv']);
  const files = listing.code === 0 ? listing.out.split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
  if (!files.length) return open("could not list the PR's files");
  const areas = knowledgeAreas(conf.out);
  const machinery = files.flatMap(([, file, prev]) => [file, prev]).filter((p) => p && !isKnowledgePath(p, areas));
  if (machinery.length) return open(`it touches the Brain's machinery, a human merges it: ${few(machinery)}`);
  // Filing a capture removes it from _inbox/ — that is ingestion. Deleting a note, an ADR or an
  // attachment outright is held for a human. (Whole files only: an edit that guts a note is still
  // an edit, and merges.)
  const removed = files.filter(([status, file]) => status === "removed" && !file.startsWith("_inbox/")).map(([, file]) => file);
  if (removed.length) return open(`it removes filed knowledge, a human merges it: ${few(removed)}`);

  // 3. The PR's state, its file count and the allowed merge methods in one query. GitHub computes
  //    mergeability lazily — a PR opened a second ago reads UNKNOWN — so ask again, briefly.
  const [owner, name] = repo.split("/");
  const query = "query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){squashMergeAllowed mergeCommitAllowed pullRequest(number:$n){state mergeable changedFiles}}}";
  const read = (via) => {
    try { return JSON.parse(via(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${num}`]).out).data.repository; }
    catch { return null; }
  };
  let state = null;
  for (const wait of [0, 500, 500, 1000, 2000, 2000, 4000, 4000]) {
    if (Date.now() + wait >= deadline) break;
    if (wait) sleep(wait);
    state = read(gh);
    if (state?.pullRequest?.mergeable !== "UNKNOWN") break;   // known — or the read itself failed
  }
  const pr = state?.pullRequest;
  if (!pr) return open("could not read the PR's state from GitHub");
  if (pr.mergeable === "CONFLICTING") return open(`it conflicts with ${base}`);
  if (pr.changedFiles > files.length)   // the files endpoint stops at 3000
    return open(`GitHub listed only ${files.length} of its ${pr.changedFiles} changed files`);

  // 4. Merge exactly the commit that was classified — squash (one revertable commit per
  //    contribution) or what the repo allows. A refusal is relayed, never forced: no --admin, and
  //    no GitHub auto-merge either — that is a standing order on a branch others can still push to.
  if (Date.now() >= deadline) return open("GitHub did not answer in time");
  const method = state.squashMergeAllowed !== false ? "squash" : state.mergeCommitAllowed !== false ? "merge" : "rebase";
  // Its own, generous limit: cutting a merge off mid-flight would report an open PR that merged.
  const merge = ghRun(["pr", "merge", num, "--repo", repo, `--${method}`, "--delete-branch", "--match-head-commit", sha],
    { timeout: MERGE_BUDGET_MS });
  if (merge.code !== 0)
    return open(`GitHub refused the merge: ${(merge.err || merge.out).split("\n")[0] || "no answer — check the PR, it may have merged"}`);
  // gh exits 0 as soon as GitHub accepts the request — on a base branch with a merge queue that
  // only queues the PR. Say "merged" when it is merged.
  const landed = [0, 1500].some((wait) => {
    if (wait) sleep(wait);
    return read((args) => ghRun(args, { timeout: 12_000 }))?.pullRequest?.state === "MERGED";
  });
  if (!landed)
    return { merged: false, note: `knowledge-only PR — GitHub accepted the merge but has not landed it yet (a merge queue?); nothing more to do, check the PR if it stays open` };
  return { merged: true, note: `knowledge-only PR — merged into ${base} (${method}), no review wait` };
}

// ---- command: contribute (branch + commit + push + PR) ----
if (command === "contribute") {
  if (!opt.message) die("contribute needs --message \"<title>\"");

  // multi-brain binding guard (.brains.yml; keep in lock-step with hooks/session-start-sync.mjs):
  // a project that declares its Brain(s) — `use: [<repo-basenames>]` in a `.brains.yml` found by
  // walking up from cwd (fallback ~/.config/brains.yml) — only contributes to a Brain it binds.
  // No binding file -> allowed (single-brain machines need zero ceremony).
  if (!opt.forceUnbound) {
    let bindingFile = null;
    let dir = process.cwd();
    for (;;) {
      const cand = path.join(dir, ".brains.yml");
      if (fs.existsSync(cand)) { bindingFile = cand; break; }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!bindingFile) {
      const home = path.join(os.homedir(), ".config", "brains.yml");
      if (fs.existsSync(home)) bindingFile = home;
    }
    if (bindingFile) {
      const m = fs.readFileSync(bindingFile, "utf8").match(/^use\s*:\s*(.+?)\s*(?:#.*)?$/m);
      const v = m ? m[1].trim() : null;
      const names = v == null ? null
        : v.startsWith("[") ? v.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
        : (v && v !== "none" ? [v.replace(/^["']|["']$/g, "")] : []);
      if (names && !names.includes(cfg.repoBase)) {
        die(`this project is bound to [${names.join(", ")}] via ${bindingFile}, not to '${cfg.repoBase}' — refusing to contribute to the wrong Brain (--force-unbound overrides, only on the user's explicit say-so)`);
      }
    }
  }
  if (!fs.existsSync(path.join(cfg.brainDir, ".git")))
    die(`no Brain clone at ${cfg.brainDir} — run 'brain-sync read' first, then edit files there`);

  const status = git(["status", "--porcelain"], cfg.brainDir);
  if (status.code !== 0) die(`git status failed: ${status.err}`);
  if (!status.out) die(`no local changes in ${cfg.brainDir} — edit the Brain, then contribute`);
  log("changes to contribute:\n" + status.out);

  const base = opt.base || cfg.defaultBranch;
  const slug = opt.message.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  // deterministic-ish short suffix from the staged diff so repeated runs don't collide on the same name
  const diffHash = run("git", ["-C", cfg.brainDir, "diff", "--stat"]).out;
  const short = Buffer.from(diffHash + slug).toString("hex").slice(0, 6);
  const branch = opt.branch || `brain-sync/${slug || "contribution"}-${short}`;

  // ensure a commit identity exists (portable default; respects any already-configured identity)
  if (!git(["config", "user.email"], cfg.brainDir).out)
    git(["config", "user.email", "brain-sync@agents.local"], cfg.brainDir);
  if (!git(["config", "user.name"], cfg.brainDir).out)
    git(["config", "user.name", "brain-sync agent"], cfg.brainDir);

  const token = resolveToken(cfg.tokenEnv);
  if (!token && !opt.dryRun) die(`no token in $${cfg.tokenEnv} and 'gh auth token' empty — cannot push`);
  const redact = (s) => (token ? String(s).split(token).join("***") : String(s));
  const dir = cfg.brainDir;

  // The PR must carry this contribution and nothing else. A clone that is merely BEHIND the base
  // is fine to branch from — GitHub merges from the common ancestor. A clone sitting on commits
  // the base does not have (parked on a branch by an older version, or holding unpushed commits)
  // is not: branching there stacks those commits into this PR, and with auto-merge a change held
  // for a human could ride in behind a capture. Such a contribution is committed where it stands
  // and then lifted onto the base, alone. (--dry-run stays offline: no fetch, no lift.)
  const startSha = git(["rev-parse", "HEAD"], dir).out;
  const startBranch = git(["branch", "--show-current"], dir).out;   // "" when detached
  const startName = startBranch || startSha.slice(0, 7);
  let liftOnto = null;
  if (!opt.dryRun) {
    const fetch = run("git", ["fetch", "--no-tags", authedRemote(cfg.repo, token), base], { cwd: dir, timeout: 60_000 });
    if (fetch.code !== 0) die(redact(`could not fetch ${base}: ${fetch.err || fetch.out || "timed out"}`));
    const baseSha = git(["rev-parse", "FETCH_HEAD"], dir).out;
    if (git(["merge-base", "--is-ancestor", startSha, baseSha], dir).code !== 0) liftOnto = baseSha;
  }
  const co = git(["checkout", "-b", branch], dir);
  if (co.code !== 0) die(`could not create branch ${branch}: ${co.err}`);

  // Until the push lands, a failure must not strand the contribution on a branch nobody will look
  // at: the edits go back, uncommitted, to where the clone started, so that fixing the cause and
  // running contribute again simply works.
  let commit = null;
  const giveBack = (why) => {
    if (commit) {
      git(["rebase", "--abort"], dir);                     // a lift that stopped midway; otherwise a no-op
      git(["checkout", "-q", "--detach", commit], dir);
      git(["reset", "-q", startSha], dir);                 // the commit becomes uncommitted edits again
    }
    git(["checkout", "-q", ...(startBranch ? [startBranch] : ["--detach", startSha])], dir);
    git(["branch", "-D", branch], dir);
    die(git(["rev-parse", "HEAD"], dir).out === startSha
      ? `${why} — your edits are back in the clone, uncommitted`
      : `${why} — and the clone could not be put back; your edits are safe in ${commit ? `commit ${commit}` : "the working copy"}`);
  };

  // stage ALL local changes — in a dedicated Brain clone every uncommitted change IS this
  // contribution (this is not a shared worktree; nobody else's work lives here).
  const add = git(["add", "-A"], dir);
  if (add.code !== 0) giveBack(`git add failed: ${add.err}`);
  const trailer = process.env.BRAIN_AGENT_TRAILER ?? DEFAULT_TRAILER;
  const commitArgs = trailer.trim()
    ? ["commit", "-m", opt.message, "-m", trailer.trim()]
    : ["commit", "-m", opt.message];
  const ci = git(commitArgs, dir);
  if (ci.code !== 0) giveBack(`commit failed: ${ci.err || ci.out}`);
  commit = git(["rev-parse", "HEAD"], dir).out;
  log(`committed on ${branch}`);

  if (opt.dryRun) {
    log("--dry-run: skipping push + PR. Created local branch:");
    console.log(branch);
    process.exit(0);
  }

  if (liftOnto) {
    if (git(["rebase", "--onto", liftOnto, startSha, branch], dir).code !== 0)
      giveBack(`this clone sits on commits that are not on ${base} (${startName}), and your edits do not apply to ${base} without them`);
    log(`lifted the contribution onto ${base} — the clone was on ${startName}, which has commits ${base} does not`);
  }

  // push with the token on the command line — never persisted into .git/config
  const sha = git(["rev-parse", "HEAD"], dir).out;
  const push = git(["push", authedRemote(cfg.repo, token), `${branch}:${branch}`], dir);
  if (push.code !== 0) giveBack(redact(`push failed: ${push.err || push.out}`));
  log(`pushed ${branch}`);

  // gh gets the token through GH_TOKEN. Outside `pr create` it runs from a neutral cwd with --repo
  // or an explicit API path, so it acts through the API only and never runs git in the clone.
  const gh = (args, opts = {}) => run("gh", args, { cwd: os.tmpdir(), env: { ...process.env, GH_TOKEN: token }, ...opts });
  const pr = gh([
    "pr", "create", "--repo", cfg.repo, "--base", base, "--head", branch,
    "--title", opt.message, "--body", opt.body || opt.message,
  ], { cwd: dir });
  if (pr.code !== 0) {
    // The contribution is safe on the remote branch; only its PR is missing. Don't park the clone on it.
    checkoutDefault();
    die(`gh pr create failed: ${pr.err || pr.out} — your contribution is pushed as ${branch}; open its PR with: gh pr create --repo ${cfg.repo} --base ${base} --head ${branch} --fill`);
  }
  const url = (pr.out.match(/https?:\/\/\S+/) || [pr.out])[0];
  console.log(url);   // stdout = the PR URL — printed before the merge step so it can never be lost

  const { merged, note } = autoMerge({ gh, repo: cfg.repo, base, url, sha });
  log(redact(note));

  // Never leave the clone parked on the contribution branch, whatever the outcome: any other tool
  // that pushes from the clone would push this branch's commits with it. A PR left open keeps its
  // local branch; a merged one is pulled in, so the next read sees it.
  if (checkoutDefault().code !== 0) log(`note: could not switch the clone back to ${cfg.defaultBranch} — run 'brain-sync read'`);
  else if (merged) {
    if (base === cfg.defaultBranch && pullDefault(token, MERGE_BUDGET_MS).code !== 0)
      log(`note: merged, but could not fast-forward the clone to ${base} — run 'brain-sync read'`);
    git(["branch", "-D", branch], dir);   // its content is on the remote's base now
  }
  process.exit(0);
}

die(`unknown command: ${command} (try: read | contribute | connect | path | config | help)`);
