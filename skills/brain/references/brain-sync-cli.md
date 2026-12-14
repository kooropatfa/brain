# brain-sync CLI reference

`tools/brain-sync/brain-sync.mjs` inside the plugin repo. Pure Node (no `npm install`); shells out to
`git` and (for `contribute`) `gh`. Addresses a Brain by name (`--brain <name>`) — knowledge repos
contain no engine code; the plugin is installed once and serves all bound Brains.

## Commands

| Command | Network | stdout | What it does |
|---|---|---|---|
| `connect --repo <owner/name>` | yes | the local Brain path | First clone of a knowledge repo onto this machine. Clones into `~/.brain/<name>`, scrubs the auth token from origin's remote URL, warns if `brain.config.yml` is absent. No-op (prints path) if already cloned. |
| `read` | yes | the local Brain path | clone-or-pull. If a clone exists: `git checkout <default_branch>` then `git pull --ff-only`. Else `git clone`. Idempotent. |
| `contribute --message "<t>"` | yes | the PR URL | fetch the base -> branch -> `git add -A` -> commit (+ agent trailer) -> push -> `gh pr create` -> merge it if it is knowledge-only (see "Auto-merge") -> back to the default branch. |
| `path` | no | the local Brain path | resolves `$BRAIN_DIR` else `~/.brain/<name>`. Works even before the clone exists (pure local computation). |
| `config` | no | JSON | `{config_file, repo, default_branch, token_env, token_present, brain_dir}`. |
| `help` / `-h` | no | usage | — |

## Brain addressing: `--brain <name>`

All commands accept `--brain <name>` to address a Brain directly by its clone directory name under
`~/.brain/`. No project-level config needed; the clone's own `brain.config.yml` names the remote.

```
--brain <name>   address ~/.brain/<name>; the clone's brain.config.yml names the remote
(fallback)       walk UP from $PWD looking for brain.config.yml (legacy, backward-compatible)
```

- `path --brain <name>` works **before** the clone exists (pure local computation).
- `config --brain <name>`, `read --brain <name>`, `contribute --brain <name>` die with a
  `connect --repo` hint when `~/.brain/<name>` is missing.

## `connect` command

```
brain-sync connect --repo <owner/name> [--brain <name>]
```

- `--repo <owner/name>` — **required**. The GitHub knowledge repo to clone.
- `--brain <name>` — optional; overrides the default name (= repo basename).
- Clones into `~/.brain/<name>`, then scrubs the auth token from the stored remote URL.
- Warns (stderr) if the cloned repo contains no `brain.config.yml`.
- Already cloned: prints the existing path and exits 0 (no-op).
- `<dir> exists and is not a Brain clone — refusing to overwrite` on any non-clone existing dir.

### `contribute` flags
- `--message "<title>"` / `-m` — **required**; becomes the commit message and PR title.
- `--branch <name>` — default `brain-sync/<slug>-<hash>` (slug from the message; hash from the diff so
  repeated runs don't collide).
- `--body <text>` — PR body; defaults to the message.
- `--base <branch>` — PR base; defaults to config `default_branch`.
- `--no-merge` — open the PR and leave it for a human, whatever it contains.
- `--dry-run` — commit locally on the branch, **skip** push + PR. stdout = the local branch name.
- `--force-unbound` — override the `.brains.yml` binding guard.

## Auto-merge (`contribute`)
Knowledge does not wait for a review. After `gh pr create`, `contribute` lists the PR's files from
GitHub and merges the PR when **every** changed path is knowledge:

| Knowledge (merges) | Machinery (stays open for a human) |
|---|---|
| a file directly in `_inbox/` — a capture added, edited, or filed away | `brain.config.yml` |
| `_attachments/**` | `.github/**` and any other dotfile or dot-directory, at any depth |
| `decisions/**` | `_inbox/README.md`, `_inbox/_TEMPLATE.md` (the capture schema), anything nested under `_inbox/` |
| `<dimension>/**` for each entry of `dimensions:` in `brain.config.yml` | `README.md` and every other root file |
| the glossary note (`glossary_note`, default `ubiquitous-language.md`) | any folder that is not a configured dimension; a `CODEOWNERS` file anywhere |

One machinery path keeps the whole PR open. A rename counts on both ends.

- **Deleting a filed file waits too.** A PR that deletes a note, an ADR, an attachment or the
  glossary stays open. This looks at whole files only — an edit that rewrites or empties a note is
  an edit, and merges. Removing a capture from `_inbox/` is filing, not deletion, and a rename is
  a move.
- **Where the rules come from:** `auto_merge` and the dimension list are read from
  `brain.config.yml` on the PR's **base branch on GitHub** — the team's current decision, not this
  clone's copy.
- **Opt out:** `auto_merge: false` in the Brain's `brain.config.yml` (every PR waits for a human),
  or `--no-merge` for one call. An absent key means on; any value other than `true`/`yes`/`on`
  means off.
- **How it merges:** squash (one revertable commit per contribution); a merge commit or rebase when
  the repo disallows squash. It merges exactly the commit it pushed (`--match-head-commit`) and
  deletes the remote branch.
- **GitHub refuses** (a protected base branch, a conflict): the refusal is relayed and the PR
  stays open. It is never forced — no `--admin`, and no GitHub auto-merge left armed on the branch.
- **Merge queue:** on a base branch with a merge queue GitHub accepts the request and merges
  later. That is reported as accepted-not-landed, never as merged, and the local branch stays.
- **Default-escalate, on a clock:** an unreadable policy or file list, more files than GitHub will
  list, or no answer within 30 seconds — the PR stays open.

**The clone.** A PR carries its own contribution and nothing else. `contribute` fetches the base
first. A clone that is merely behind it is branched from as it stands — GitHub merges from the
common ancestor. A clone sitting on commits the base does not have (parked on a branch, or holding
unpushed commits) has the contribution lifted onto the base, alone. Once the PR exists, the clone
is returned to the default branch: a merged contribution is pulled in and its local branch
removed; one left open keeps its local branch, off the working copy.

**When it fails.** A non-zero exit means no PR was opened. If the push fails — or the edits cannot
be lifted off the commits the clone sits on — they are given back, uncommitted, on the branch the
clone started on, so fixing the cause and running `contribute` again works. If the push landed
but the PR could not be opened, the error names the pushed branch and the `gh pr create` command
that finishes the job.

stderr reports the outcome on one line: `knowledge-only PR — merged into <base> (<method>)`,
`knowledge-only PR — GitHub accepted the merge but has not landed it yet …`, or
`PR left open — <reason>`. The exit code is `0` in all three — an open PR is still a successful
contribution.

## stdout vs stderr (important for scripting)
- **stdout** carries the result only: the path (`connect`/`read`/`path`), the PR URL (`contribute`),
  or the JSON (`config`). Capture it: `BRAIN=$(node …/brain-sync.mjs read --brain <name>)`.
- **stderr** carries every `brain-sync: …` status/log line — including whether `contribute` merged
  the PR. Don't parse it as the result.

## Exit codes
- `0` success.
- `1` any `die()` — examples: `pull failed: <git err>` (not fast-forward → DIVERGED), `clone failed`,
  `no brain.config.yml found`, `brain.config.yml must set 'repo: owner/name'`, `no local changes …`
  (nothing to contribute), `no token in $GH_TOKEN and 'gh auth token' empty — cannot push`,
  `push failed: … — your edits are back in the clone, uncommitted`, `gh pr create failed: … —
  your contribution is pushed as <branch>; open its PR with: …`,
  `<dir> exists and is not a Brain clone — refusing to overwrite`,
  `no Brain named '<name>' on this machine ... Run: brain-sync connect --repo <owner/name>`.
- `2` `help` with no command.

## Config discovery (fallback mode, works from any directory)
Used when `--brain` is not provided (legacy single-Brain behaviour):
1. `--config <file>` → 2. `$BRAIN_CONFIG` → 3. `brain.config.yml` found by walking **up** from `$PWD`.
Only top-level **scalar** keys are read: `repo` (required, `owner/name`), `default_branch` (default
`main`), `token_env` (default `GH_TOKEN`). It deliberately does not parse YAML arrays. (The
auto-merge step additionally reads `auto_merge`, `glossary_note` and the `- name:` dimension lines
— from the base branch's copy on GitHub, see "Auto-merge".)

## Environment overrides
| Var | Purpose | Default |
|---|---|---|
| `BRAIN_CONFIG` | explicit path to `brain.config.yml` (fallback mode only) | found by walking up |
| `BRAIN_DIR` | where the Brain clone lives | `~/.brain/<name>` |
| `BRAIN_TOKEN_ENV` | name of the env var holding the token | config `token_env` / `GH_TOKEN` |
| `BRAIN_AGENT_TRAILER` | commit trailer for agent attribution; set to empty to omit | Claude Code trailer |

## Token handling
Resolution order: the configured env var (default `$GH_TOKEN`) → fallback `gh auth token`. Used for both
`git push` over HTTPS and `gh pr create`. **Never written to disk, never printed** — for git ops it's
injected into the remote URL only for the duration of the push/pull, then scrubbed from `.git/config`.
The simplest setup is **`gh auth login`** (browser) — no token to manage, and it covers both push and PR
via the `gh auth token` fallback. If you'd rather use a token, a `repo`+`workflow` classic PAT (or
fine-grained `Contents:RW`+`Pull requests:RW`) works; set it once so every session inherits it —
macOS/Linux: `export GH_TOKEN=…` in your shell profile; Windows:
`[Environment]::SetEnvironmentVariable('GH_TOKEN','…','User')`.

## Typical agent flow
```bash
BRAIN=$(node "<plugin>/tools/brain-sync/brain-sync.mjs" read --brain <name>)   # sync + get path
# ... read files under $BRAIN ... or write a capture to $BRAIN/_inbox/<file>.md ...
node "<plugin>/tools/brain-sync/brain-sync.mjs" contribute --brain <name> --message "Capture: <title>"
```
Note: `contribute` operates on the **Brain clone** (`~/.brain/<name>`), not your project. Edit files
under the path `read` prints, then `contribute` from anywhere. Afterwards the clone is back on the
default branch — current if the PR merged, unchanged if it was left open.

## `.brains.yml` binding guard (contribute)
A project declares its Brain(s) in a `.brains.yml` (`use: [<names>]`, walking up from cwd; fallback
`~/.config/brains.yml`). `contribute` refuses to push to a Brain the project does not bind;
`--force-unbound` overrides — use it only on the user's explicit say-so. No binding file at all =
allowed (single-brain machines need zero ceremony).
