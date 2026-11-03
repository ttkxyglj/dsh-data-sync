# Changelog

## 0.6.0 — 2026-11-04

Two independent audits — one against the **real DSH host** (extracted `app.asar`, a real cordis
context, the real tool runtime and gateway) and one against **this machine's real snapshot and real
Git for Windows defaults** — found two ways the headline promise ("restore this installation on a
new machine") could silently fail, plus a retention setting no Save could keep. Everything below
was reproduced first and now has a regression test; the suite grew from 29 to 111 tests
(`core` 19, `host` 22, `git` 18, `snapshot` 18, `client` 30, `install` 4).

### Fixed — a fresh clone restored nothing on a new machine (P0)

Git for Windows defaults to `core.autocrlf=true`. A clone then checks every text payload out as
CRLF while the manifest records the LF bytes that were pushed: `plan` skipped every file as
"payload unreadable", `pull` wrote 0 files and `verify` reported a healthy snapshot as corrupt.
Reproduced against a local mirror of the real snapshot (0 of 7 files restored, before) and fixed
(7 of 7 restored, `verify` clean).

- `ensureRepo` clones with `-c core.autocrlf=false -c core.eol=lf`, and repairs an existing clone
  whose working tree was already smudged (`pinLineEndings`: local config plus
  `git checkout-index -a -f`) — rewriting the bytes is the only way back without changing checksums.
- snapshots now carry a repository-root `.gitattributes` (`files/** -text`, `bootstrap/** -text`),
  so a clone made even by another tool cannot rewrite the payload.
  *(`G-01 a fresh clone stores payload bytes unchanged even when autocrlf=true`,
  `G-01 an existing clone that was checked out with CRLF is repaired, not re-pushed`)*

### Fixed — the pushed manifest could describe bytes the repository did not contain (P0)

The collector hashed one read while the writer re-read the file. A live host rewriting
`memories.json` in between produced a commit whose manifest checksum matched the old bytes; the
next machine then skipped that payload and lost the memory file behind a generic warning.

- each payload is read exactly once and those bytes are hashed and written; `manifest.files`,
  `digest` and `stats` are rebuilt from what was written, and a file that changed in between is
  named in `warnings` instead of corrupting the snapshot.
  *(`SNAP-02`)*

### Fixed — `install.ps1` wrote a UTF-8 BOM and the profile would not start (P0)

`Set-Content -Encoding utf8` on Windows PowerShell 5.1 emits a BOM; the profile's `package.json`
then failed to parse (`SyntaxError` at `readProfileManifest`) while the script still printed
"Registered…". The script now writes BOM-free UTF-8 (`.NET UTF8Encoding($false)` + LF), reads the
existing manifest as UTF-8 (a BOM-free file is ANSI to PS 5.1), and repairs a BOM left by an older
run. `install.sh` gets the same treatment and is invoked as `bash install.sh <profile>` so it no
longer depends on the executable bit; a push also records `bootstrap/dsh-data-sync/install.sh` as
`100755` with `git update-index --chmod=+x`.
*(`install.ps1 writes a BOM-free, parseable profile manifest (PowerShell 5.1)`,
`the install scripts themselves are plain UTF-8 without BOM`)*

### Fixed — `remoteRetention.keepLast` could not be saved (P1)

The Settings page dropped `keepLast` when loading the form and the Host rebuilt
`remoteRetention` without it, so every Save reset "newest N versions are never pruned" to 3 and
the next push pruned more remote history than configured (the tool schema and docs advertised the
setting). Both halves now carry it through (`clampInt(…, 1, 50)`), and an empty field keeps the
stored value.
*(`H06 a saved keepLast survives a reload and a plain save`)*

### Fixed — `pull` installed nothing (or refused valid pieces) for the wrong reasons

- `pull`/`plan` now run the collector's deny-list in reverse: a manifest entry naming
  `.credentials.yaml`, a private key or a log is skipped, never written.
- Windows-unrepresentable paths (an alternate data stream `name:stream`, a segment ending in a dot
  or a space, a reserved device name, an absolute or drive path) are refused instead of writing
  somewhere other than the path the plan showed.
- `rollback` checks each backup payload against its recorded sha256 before overwriting a live file,
  and `willCreate` cleanup no longer deletes files the rollback just restored.
- a snapshot over the 96 MiB ceiling now fails the push instead of silently truncating the skill
  tree, and a file too large to back up is reported in the backup's `warnings`.
*(`SNAP-04`, `SNAP-05`, `SNAP-06`, `SNAP-07`, `SNAP-08`)*

### Fixed — `verify` returned `ok` for snapshots it had not checked (P1)

`verify` trusted the manifest. It now rejects an empty/absent file list, a missing payload digest,
an entry without a valid sha256 or size, a payload the manifest does not list, a missing bootstrap
copy and a bootstrap copy whose fingerprint differs from `bootstrapDigest`.
*(`SNAP-03`)*

### Fixed — git transport (P1)

- the token is passed through `GIT_CONFIG_COUNT/KEY_n/VALUE_n` instead of `-c` on the command
  line, so it is no longer readable from the process list.
- `ensureRepo` keeps a local commit the remote does not have (recovery of a failed push now
  actually happens) and only resets when the local branch has diverged; a `.git` skeleton that is
  not a repository is quarantined and re-cloned instead of poisoning every later operation.
- `gitLog`/`history` list `origin/<branch>` (what a pull would apply), not local commits that
  would not survive it; a failed fetch is reported in `history.error` instead of claiming an empty
  history.
- retention refuses to rewrite history over unpushed commits, reports a failed post-prune re-sync
  as `syncWarning` instead of "nothing was deleted", and records the post-prune head.
- branch names are validated with `git check-ref-format` rules; `ssh://git@…` remotes are accepted
  while embedded credentials are refused; push failures are classified (auth / rejected / network)
  instead of always blaming the remote history; a GitHub `internal` repository is no longer treated
  as public.
*(git.test.mjs: 18 cases)*

### Fixed — Host state and scheduling (P1/P2)

- `memoryDir` detection follows the memory plugin's own precedence (patch `storageDir` beats
  `DSH_MEMORY_DIR`) and names multiple candidates in `status.warnings`.
- an ambiguous profile is surfaced (`profileConfirmed: false`) instead of silently persisting the
  `web` fallback.
- an automatic backup that fails is retried after 15 minutes instead of waiting a full interval;
  a `lastRunAt` from the future no longer parks the scheduler; a run's warnings reach the log.
- a corrupted `config.json` is kept as `config.json.corrupt-<ts>` and surfaced; `commit` must be a
  string (`INVALID_ARGUMENT` instead of silently applying the newest snapshot); `history` joins the
  exclusive queue; disposal stops in-flight writes.
- tool handlers validate their own arguments (booleans, strings, clamped numbers) because the host
  does not enforce `parameters` for raw tool registrations.
*(host.test.mjs: 22 cases)*

### Fixed — Client (P1/P2)

- the plan's per-file action list is rendered (badge + path + size) inside a collapsible block, so
  "Apply pull" confirms a list the user can actually see; truncated previews say `N of M`.
- the remote namespace is read through the flat `remote.dataSync` service key (the nested
  `ready.remote[NS]` form is always `undefined`), the `$mount` disposer is called on unmount (HMR no
  longer hits "already mounted"), and a mount failure is shown instead of swallowed.
- one Connect writes the configuration once (token first, URL via `init`), the refresh button asks
  for a remote refresh (`refreshRemote: true`) while the 60-second poll stays cached, Save keeps the
  `Status.warnings`, a successful reload clears the error banner, background refresh no longer
  disables the form, numbers can be cleared while typing, `formatBytes` handles GiB, and a
  credential-bearing repository URL is refused before any RPC.
*(client.test.mjs: 30 cases, static contract tests)*

### Changed — restore documentation generated into the snapshot

`BOOTSTRAP.md` now has an explicit **path rewrites** step (with the recorded mappings, or a warning
when there are none — a profile patch with `failOnStartupError: true` that still points at the old
machine will not start), a step to repair `link:D:/…` dependencies in the restored profile
`package.json` before `pnpm install`, and `bash install.sh` as the invocation. A push whose payload
contains absolute paths outside `$DSH_HOME`/the memory directory and that has no path mappings now
warns about it. `docs/remote-api.md` was rewritten to the real wire contract (`{ok, value}` /
`{ok, false, error}`, the browser sees `gateway`/`internal` codes), and documents the three known
limitations: no cross-process lock, the plugin spawns git and writes `$DSH_HOME/dsh-data-sync`
outside the host sandbox, and tool `parameters` are not enforced by the host.

## 0.5.0 — 2026-10-28

Inspired by what mature dotfiles/config-sync tools do (chezmoi `verify`/`diff`, borg/style
`keep-last` retention, bootstrap installers), plus the gaps this plugin still had.

### Added — `data_sync_verify`: a backup that proves itself

- New Remote method `verify` + tool `data_sync_verify` + **校验快照** button. It re-reads
  every payload in the clone and checks sha256 and size against the manifest, recomputes the
  manifest digest from its own file list, and lists the files that differ between this
  machine and the snapshot. `commit` verifies an older version.
  *(`verify re-reads every payload and reports a tampered snapshot`,
  covered through the service in `push, plan, pull and rollback work through the service`)*
- The same command is now step 3 of `BOOTSTRAP.md`: a pull only says what *would* be
  written; verify says the restored bytes *are* the pushed version.

### Added — retention keeps the newest versions (`keepLast`)

- `remoteRetention.keepLast` (default 3, 1–50): the newest N snapshots are never pruned even
  when they are older than the window — the `--keep-last` policy from borg/restic instead of
  "newest one only". Settings exposes it next to the day count.
  *(`retention keeps the newest versions even when they are older than the window`)*

### Added — one-command install on the new machine

- Snapshots now carry `bootstrap/dsh-data-sync/install.ps1` and `install.sh`; each links the
  plugin into a profile (`dsh plugin --profile <p> add <path>`, which forwards to pnpm) and
  prints the next two steps. `BOOTSTRAP.md`, the README and the plugin package `files` list
  were updated. Checked against this machine's CLI: `dsh plugin --help` forwards to pnpm.

### Fixed — Windows path mappings were case-sensitive

- A mapping such as `D:\dsh-memory → E:\mem` did not rewrite `d:\DSH-MEMORY\…`, although
  Windows paths are case-insensitive. Drive-letter rules are now matched case-insensitively
  (`i` flag) while POSIX rules stay case-sensitive; replacements are parked in tokens so a
  rule still cannot rewrite another rule's output.
  *(`drive-letter mappings are case-insensitive, POSIX ones are not`)*

### Changed — pull plan reports the size delta

- `PullPlan.actions` gained `localSize`; the page summarises "new X, rewritten Y (replaces Z
  locally)" so a pull that overwrites a large local file is visible before it happens.

## 0.4.0 — 2026-10-27

### Added — remote retention (keep three days, always keep the newest)

- After a successful push, snapshots older than `remoteRetention.days` (default 3) are
  removed from the remote branch. Each commit is a full snapshot, so this is a history
  rewrite: the retained trees are replayed with `commit-tree` and the branch is
  force-pushed with `--force-with-lease`. **The newest snapshot is always kept**, even if
  it is itself older than the window.
- The rewrite is all-or-nothing: a rejected force push (protected branch, or another
  machine pushed in between) resets the local branch and reports it instead of leaving the
  clone rewritten. Local objects are reclaimed with `reflog expire` + `gc --prune=now`.
- Configurable in Settings (enable + days) and through `data_sync_configure`
  (`remoteRetention`); `status` reports the window and the last prune.
  *(`remote retention drops snapshots older than the window and keeps the newest`)*

### Added — restore a specific version on another machine

- `pull` without `commit` applies the newest snapshot (today's push); the Settings history
  list applies any older version with an inline confirm. The plan now shows the remote
  snapshot id **and its timestamp**, so the version being applied is unambiguous.
  *(`a second machine pulls the newest pushed snapshot, or an older one by commit`)*

### Fixed — the memory directory shown in Settings was wrong

- `memoryDir` is the storage directory of the memory plugin (`memories.json` +
  `MEMORY.md`) — on this machine `D:\dsh-memory` — but the page showed
  `$DSH_HOME\storages\memory`. Three causes, all fixed:
  1. 0.3.0's detector only replaced the value when nothing had been saved, and an
     older save had persisted the fallback path, which then always won;
  2. `link:` installs are directory **junctions** on Windows and
     `Dirent.isDirectory()` is false for them, so the memory plugin's own bundle
     patch was never scanned (this machine installs it that way);
  3. an empty input meant "keep the old value" instead of "detect again".
  A configured path that does not exist is now replaced by the detected one, and
  `memoryDir: ''` triggers detection. Live check on the real machine: the plugin now
  resolves `D:\dsh-memory` and the preview carries 2 memory files (~197 KiB of the
  201 KiB payload) instead of none.
  *(`a linked bundle patch is scanned for the memory directory`,
  `a stale saved memory directory is replaced by the detected one`)*
- Proof of the old behaviour: the snapshot pushed at 22:15 contained 5 configuration files
  and no `memories.json`/`MEMORY.md`; after this fix the next push carries them.

### Fixed — retention interaction details

- Retention runs at most once every ten minutes per machine, so a manual push right after an
  automatic one does not pay for another fetch and history scan; changing the window in
  Settings resets that debounce so the next push applies it.
- A push whose payload is unchanged still runs retention (`upToDate: true` no longer
  freezes an old history).
- `history()` fetches before reading, so a prune made by another machine is visible.
- `push` reports the new head hash after a prune, and retention failures are warnings,
  never a failed push.

## 0.3.0 — 2026-10-27

An independent audit of 0.2.0 found a theme the first two passes had missed: where the
plugin cannot confirm something (repository visibility, payload integrity, the profile,
the memory store, whether git really pushed), it tended to finish anyway and return
success. Everything below was reproduced first; each fix has a test or a documented
contract change.

### Fixed — "it said it worked" (P0)

- **The memory store was silently not backed up.** `storageDir` is written in the installed
  memory bundle's own patch, not in `profiles/<profile>/cordis.patch.yml`, so the detector fell
  back to a directory that does not exist, collected zero memory files and still pushed
  "successfully" — the one thing this plugin must never do. Detection now checks
  `DSH_MEMORY_DIR`, the home patch, the profile patch and every installed bundle patch, and a
  push whose memory source collects nothing says so in `warnings`.
  *(`the memory directory is detected from an installed bundle patch`)*
- **A pull could overwrite files its backup did not contain.** The pre-pull backup was built
  from the current profile's whitelist, so a snapshot pushed from another profile could write
  into `profiles/<other>/…` and the rollback could not restore it. Pull now backs up exactly the
  targets it is about to write (`backupTargets`), and entries belonging to another profile are
  skipped with a reason instead of written.
  *(`entries from another profile are skipped instead of overwriting it`,
  `a pre-pull backup of the exact targets can be rolled back`)*
- **A commit whose push failed was never pushed.** `commitAndPush` returned `upToDate: true`
  whenever the staging area was empty, so a push that failed after committing left the commit
  local forever while the UI said "already up to date" and `lastPush` recorded it. The empty-stage
  path now counts commits no remote contains and pushes them.
  *(`a commit whose push failed is pushed on the next attempt`)*
- **The stored GitHub token was attached to every host.** The auth header is now only added for
  `github.com`, and it is added to fetch/push/ls-remote as well (previously only to `clone`, so a
  token-only setup worked once and then fell back to a credential helper).

### Fixed — trust boundaries

- **Payload checksums were never verified** against `manifest.files[].sha256`, and an entry whose
  `path` and `rel` disagreed could copy one file over an unrelated target. Both are now asserted;
  a mismatch is a skip, never a write.
- **`applyPull` had no failure path.** A write error (file locked, disk full) left a half-applied
  snapshot, threw with no backup id and did not record `lastPull`. It now restores the pre-pull
  backup and reports `APPLY_FAILED` with that id.
- **The private-repository check** treated an unreadable GitHub response as "public" and a
  public one as verified; it now distinguishes `unknown` and warns instead of lying either way.
- **`remapText` had no path boundary**: `D:\dsh` rewrote `D:\dsh-workplace-data`. Rules now only
  match at a boundary. *(`remapping respects path boundaries`)*
- **The secret screen missed JSON credentials** (`"password": "…"`) and skipped files over
  512 KiB. *(`the secret screen understands JSON credentials`)*
- **Rollback reported a clean success while skipping files**; `skipped` is now returned and shown.

### Fixed — configuration and identity

- **The profile was guessed from `DSH_PROFILE` or hard-coded to `web`.** It is now inferred from
  the profile that installs this bundle, can be set explicitly (`data_sync_configure({profile})`),
  and a pull is refused/skipped per-file when the snapshot comes from another profile.
- **`refs` were spliced from an unvalidated branch name**; branch names are validated, and
  `remote set-url --push`, `fetch` and `checkout` return codes are checked instead of ignored.
- **Clearing configuration was impossible** for `repoUrl`/`memoryDir` (empty values were treated
  as "keep the old one").
- **Workspace labels could collide** (two `proj` directories shared one label and one side's
  skills were silently dropped); labels are now made unique, with Unicode preserved.
- **`state.json` writes are still last-writer-wins**, but a torn file is preserved as
  `state.json.corrupt-<timestamp>` instead of being silently replaced.

### Changed

- `init` and `saveConfig` run inside the same exclusive queue as push/pull, so a scheduled push
  cannot see configuration change halfway through its awaits.
- GitHub API calls have timeouts (15–20 s) and git timeouts kill the process tree on Windows
  (`taskkill /T`), so a network black hole no longer parks the whole write queue.
- `status` reports a real `nextAt` (and none without a repository), the remote head commit, and
  warns when a github.com remote has no stored token.
- The Settings page renders `warnings[]` from every call, keeps an edited form across the 60-second
  refresh, shows refresh errors inline, and reports skipped files on rollback.

## 0.2.0 — 2026-10-27

A self-review pass on the first cut. Every item below is a defect that was
reproduced first and is covered by a test that fails on 0.1.0.

### Fixed — data loss and safety

- **A rollback could delete the backup it was restoring from.** `rollbackTo`
  takes a safety backup first, and the rotation prune that follows kept only the
  newest `keepSnapshots` — so with a small rotation the target backup was removed
  milliseconds before it was read, and the restore silently produced an empty
  result. `pruneBackups` now takes protected ids and `rollbackTo` protects its
  target. *(`a rollback never prunes the backup it is restoring from`)*
- **An empty selection could wipe the remote.** With every source disabled (or
  every path missing), a push wrote an empty `files/` tree and committed the
  deletion. A push with zero collected files is now refused with
  `EMPTY_SNAPSHOT`. *(`an empty selection is refused instead of wiping the remote`)*
- **A hand-edited dataset could escape the repository.** `manifest.files[].path`
  was joined straight onto the repository path, so `../../x` read a local file
  outside the clone. Only `files/…` entries without `..` are accepted now, both
  when planning and when reading. *(`a manifest path that escapes the repository
  is refused`)*

### Fixed — correctness

- **Changing the profile wrote into the old profile directory.** `profileDir` is
  derived config, and `mergeSaved` changed `profile` without recomputing it.
  *(`a profile change moves the derived profile directory`)*
- **Remapping could cascade.** Rules were applied one `split/join` at a time, so
  the output of one rule could be rewritten by the next. `remapText` now builds
  one regex, longest key first, and replaces in a single pass.
  *(`remapping is a single pass …`)*
- **A pull whose plan contained no change still took a backup** and reported
  "applied 0 files". It now writes nothing, takes no backup, and says so.
- **`pull` accepted an unknown snapshot schema** with only a warning; it now
  refuses with `MANIFEST_SCHEMA` before touching a single file.
- **A plugin upgrade never refreshed the repository's `bootstrap/` copy**, because
  the no-op push compared only the payload digest. The manifest now records a
  `bootstrapDigest` and the comparison covers both. A no-op push also explains
  itself in its warnings.
- **`--dry-run` push threw on credential findings** instead of reporting them;
  a dry run now returns the findings plus a warning that a real push would be
  refused.
- **An invalid credential value in the repository URL** aborted nothing; it is
  still refused, and the message is unchanged — but the check now runs before the
  clone so no `.git/config` is written with the credential.

### Added

- **Applying an older snapshot from the remote history.** `pull({ commit })`
  resolves the commit, requires it to be an ancestor of the branch head, resets
  the clone to it and applies it with the usual backup. The Settings page lists
  the remote history with an inline-confirmed "apply this version" per commit.
- **Path-rewrite editor in Settings.** The rules travel with the snapshot, so a
  rewrite defined on the old machine keeps working on the new one; the page now
  shows and edits them instead of only applying them.
- **Snapshot file list in the preview**, capped at 60 rows, with per-source sizes.
- **`data_sync_init` and `data_sync_history` tools**, so an agent can connect (or
  create) the private repository and read the remote history without the page.
- **`repoState()`** and the `bootstrapDigest()` fingerprint as small, tested seams.
- **Workspace labels keep non-ASCII names** (`slugify` now keeps Unicode letters),
  so two Chinese-named workspaces no longer collapse into one label.
- **A torn `state.json` is kept**, as `state.json.corrupt-<timestamp>`, instead of
  being silently replaced — it is the only record of the last push.

### Fixed — UI behaviour

- The 60-second refresh could land mid-push and re-enable every button; it now
  skips while an action holds the page.
- Date formatting followed a locale ref that was never written; it now follows
  the active dictionary.
- Saving or connecting clears a stale preview/plan instead of leaving it on
  screen as if it described the new settings.
- The token field, scope card and workspace rows stay disabled while a refresh or
  an action runs.
- `history` / `backups` failures no longer blank the page.

### Changed

- `init` reports `bootstrapped` truthfully (whether the remote already carries a
  snapshot) instead of always `true`.
- `status` reports the remote head commit, a real `nextAt`, and warns when a
  github.com remote has no stored token.
- Changing the repository URL or branch drops the cached ahead/behind counters,
  which described a repository this machine no longer tracks.
- `git` runs without `GIT_ASKPASS=echo` (a POSIX-ism that fails on Windows) and
  still never prompts: `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`.
