# brain-sync CLI reference

`tools/brain-sync/brain-sync.mjs` inside the plugin repo. Pure Node (no `npm install`); shells out to
`git` and (for `contribute`) `gh`. Addresses a Brain by name (`--brain <name>`) — knowledge repos
contain no engine code; the plugin is installed once and serves all bound Brains.

## Commands

| Command | Network | stdout | What it does |
|---|---|---|---|
| `connect --repo <owner/name>` | yes | the local Brain path | First clone of a knowledge repo onto this machine. Clones into `~/.brain/<name>`, scrubs the auth token from origin's remote URL, warns if `brain.config.yml` is absent. No-op (prints path) if already cloned. |
| `read` | yes | the local Brain path | clone-or-pull. If a clone exists: `git checkout <default_branch>` then `git pull --ff-only`. Else `git clone`. Idempotent. |
| `contribute --message "<t>"` | yes | the PR URL | branch off default -> `git add -A` -> commit (+ agent trailer) -> push -> `gh pr create` -> merge it if it is knowledge-only (see "Auto-merge"). |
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
| `_inbox/<capture>.md` — added, edited or removed | `brain.config.yml` |
| `_attachments/**` | `.github/**` and any other dotfile or dot-directory, at any depth |
| `decisions/**` | `_inbox/README.md`, `_inbox/_TEMPLATE.md` (the capture schema) |
| `<dimension>/**` for each dimension in `brain.config.yml` | `README.md` and every other root file |
| the glossary note (`glossary_note`, default `ubiquitous-language.md`) | any folder that is not a configured dimension |

One machinery path keeps the whole PR open. A rename counts on both ends.

- **Where the rules come from:** `auto_merge` and the dimension list are read from
  `brain.config.yml` on the PR's **base branch on GitHub** — the team's current decision, not this
  clone's copy.
- **Opt out:** `auto_merge: false` in the Brain's `brain.config.yml` (every PR waits for a human),
  or `--no-merge` for one call. Absent key = `true`.
- **How it merges:** squash (one revertable commit per contribution); a merge commit or rebase when
  the repo disallows squash. The remote branch is deleted. Then, when the base is the default
  branch, the clone is switched back to it and fast-forwarded, and the local branch removed.
- **Protected base branch:** a refused merge is never forced (`--admin` is never used). The PR is
  handed to GitHub's own auto-merge, which lands it once the required checks or reviews pass; if
  the repo has that feature off, the PR stays open.
- **Conflicts** with the base, or an unreadable policy or file list: the PR stays open.

stderr reports the outcome on one line: `knowledge-only PR — merged into <base> (<method>)`,
`knowledge-only PR — GitHub auto-merge armed …`, or `PR left open — <reason>`. The exit code is `0`
in all three cases — an open PR is still a successful contribution.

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
under the path `read` prints, then `contribute` from anywhere. After a merge the clone is already
current; after a PR left open, run `read` again to get back on the default branch.

## `.brains.yml` binding guard (contribute)
A project declares its Brain(s) in a `.brains.yml` (`use: [<names>]`, walking up from cwd; fallback
`~/.config/brains.yml`). `contribute` refuses to push to a Brain the project does not bind;
`--force-unbound` overrides — use it only on the user's explicit say-so. No binding file at all =
allowed (single-brain machines need zero ceremony).
