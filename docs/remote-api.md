# Data Sync — Remote API contract (Host ↔ Client)

Package: `@local/dsh-data-sync` · remote namespace: `dataSync` · settings section id: `data-sync`

The Host half (`index.js`) and the Client half (`client.js`) declare the **same** descriptor list
(`index.js` → `remoteContribution`, `client.js` → the mounted contribution). Every method is
`invocation: { kind: 'direct' }`, its one parameter is a JSON object named `request`
(`source: 'json'`, strict codec), and its result is a JSON object (strict codec).

## Transport and error handling

A Remote method does **not** resolve to its business value. The Gateway wraps every call in a
`RemoteResult`:

```ts
type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: RemoteFailure }
type RemoteFailure = { code: string; message: string; details?: Record<string, unknown> }
```

- On success the Host's return value is `value`.
- On failure the Host throws (`fail(code, message)`); the Gateway catches it and resolves
  `{ ok: false, error }`. **A failed call does not reject the Promise** — only assembly faults do
  (a method invoked after its mount was withdrawn, or a carrier abort).
- The browser-facing `error.code` is a **gateway** code (`gateway/cancelled`,
  `gateway/internal`, …). The plugin's own business code (`NO_REPO`, `SECRETS_FOUND`, …) is
  *not* preserved across the wire: it survives only inside `error.message` (the message text the
  Host threw). Treat `message` as the user-facing string and do not branch on the plugin code in
  the browser; branch on it inside the Host half and in the agent tools (which call the service
  directly and do see `error.code`).
- `client.js` therefore unwraps the envelope (`if ('ok' in result) …`) and re-throws an `Error`
  whose `code` is the gateway code and whose `message` is the failure message. A result object
  that happens to carry an `ok` field is never a business object on this wire — the envelope comes
  first.
- Business values must be JSON objects. `undefined` fields are dropped by JSON, so a client must
  treat a missing field as "absent", not as `null`.

## Known limitations (this version)

1. **No cross-process lock.** Operations are serialized by an in-process queue
   (`exclusive()`), so two calls from the same Host cannot interleave. Two DSH processes sharing
   one `$DSH_HOME/dsh-data-sync` (for example Desktop plus a CLI profile) are *not* coordinated:
   only git's own `index.lock` protects the clone. `config.json` / `state.json` / `sync.log` are
   written atomically per file (last writer wins, a torn `state.json` is kept aside as
   `state.json.corrupt-<timestamp>`), but a whole push/pull from one process can still interleave
   with another process's push/pull. Run one syncing process at a time.
2. **The plugin is trusted code, not a sandboxed tool.** It writes below
   `$DSH_HOME/dsh-data-sync` (config, credential file, state, log, the git clone, the backup
   rotation) and, when a pull applies, into `$DSH_HOME`, the memory directory and the configured
   workspace roots. It spawns `git` as a child process (argument arrays, never a shell) and talks
   to the configured git host, plus `api.github.com` for the private-repository check and
   repository creation. The Host's file sandbox and approval prompts govern the *agent's* tools;
   they do not gate a third-party plugin's own child processes and file writes. Review the code
   before installing it.
3. **Tool `parameters` schemas are documentation, not enforcement.** The Host does not validate
   the `minimum` / `maximum` / `additionalProperties` / `required` declared on a tool: a model
   (or a caller) can pass anything. Every `data_sync_*` handler validates its own arguments
   (type checks, whitelisting, clamping to the documented range) before calling the service.
   Ranges below are the **handler** guarantees, not JSON-Schema guarantees.

## Methods

All 12 methods take exactly one `request` object; `{}` is always valid. `commit`, when accepted,
is an optional string: `''`/absent means the branch head; a non-empty hash selects that snapshot
(a number or blank string is rejected with `INVALID_ARGUMENT`).

| id | method | request | result |
|---|---|---|---|
| `#dataSync/status` | `status` | `StatusRequest` | `Status` |
| `#dataSync/saveConfig` | `saveConfig` | `ConfigRequest` | `Status` |
| `#dataSync/preview` | `preview` | `PreviewRequest` | `Preview` |
| `#dataSync/push` | `push` | `PushRequest` | `PushResult` |
| `#dataSync/pullPlan` | `pullPlan` | `PullPlanRequest` | `PullPlan` |
| `#dataSync/pull` | `pull` | `PullRequest` | `PullResult` |
| `#dataSync/backup` | `backup` | `BackupRequest` | `BackupResult` |
| `#dataSync/backups` | `backups` | `BackupsRequest` | `BackupList` |
| `#dataSync/rollback` | `rollback` | `RollbackRequest` | `RollbackResult` |
| `#dataSync/history` | `history` | `HistoryRequest` | `History` |
| `#dataSync/verify` | `verify` | `VerifyRequest` | `VerifyResult` |
| `#dataSync/init` | `init` | `InitRequest` | `InitResult` |

Descriptor id form: `@local/dsh-data-sync#dataSync/<method>` (the table shows the suffix).

## Types

```ts
type StatusRequest = { refreshRemote?: boolean }
type PreviewRequest = Record<string, never>
type BackupRequest = Record<string, never>
type BackupsRequest = Record<string, never>

type Status = {
  configured: boolean              // repoUrl is non-empty
  repoUrl: string
  branch: string
  profile: string
  profileConfirmed: boolean        // false while the profile is a guess, not a saved choice
  deviceName: string
  dataDir: string                  // local clone, backups, state and log live here
  dshHome: string
  profileDir: string
  memoryDir: string
  sources: { config: boolean; memory: boolean; skills: boolean }
  workspaceRoots: Array<{ label: string; path: string }>
  pathMappings: Array<{ from: string; to: string }>
  keepSnapshots: number            // 1–99, default 10
  autoBackup: {
    enabled: boolean
    intervalHours: number          // 1–720
    nextAt: number                 // 0 when disabled or unconfigured
    lastError: string              // last failure message; '' when the last run succeeded
    lastErrorAt: number            // 0 when there is no pending retry
    retryInMs: number              // >0 only while a failed run waits for its retry (15 min)
  }
  remoteRetention: {
    enabled: boolean
    days: number                   // 1–365
    keepLast: number               // 1–50, newest versions that are never pruned
    last: null | { at: number; pruned: number; kept: number; days: number; keepLast: number; head: string }
  }
  tokenPresent: boolean            // never send the token itself to the browser
  lastPush: null | { at: number; snapshotId: string; commit: string; count: number; bytes: number }
  lastPull: null | { at: number; snapshotId: string; count: number }
  lastBackup: null | { at: number; id: string; reason: string; count: number }
  backupCount: number
  backupBytes: number
  remote: null | { checkedAt: number; ahead: number; behind: number; headCommit: string; error: string }
  logTail: string[]                // last 20 log lines, plain text
  warnings: string[]               // the only place the Host states "no token", "no clone yet",
                                   // "memory directory missing", "several memory directories exist"
}

type ConfigRequest = {
  repoUrl?: string                 // '' clears it
  branch?: string                  // '' keeps it
  profile?: string                 // persisted only when set explicitly
  deviceName?: string
  token?: string                   // written to the local credential file, never to a snapshot
  tokenClear?: boolean
  allowSecrets?: boolean           // escape hatch: push despite the secret screen (placeholders);
                                   // the system guidance says never enable it
  sources?: { config?: boolean; memory?: boolean; skills?: boolean }
  memoryDir?: string               // '' means "detect again"
  workspaceRoots?: Array<{ label?: string; path: string }>
  pathMappings?: Array<{ from: string; to: string }>
  keepSnapshots?: number           // 1–99
  autoBackup?: { enabled?: boolean; intervalHours?: number }                // 1–720
  remoteRetention?: { enabled?: boolean; days?: number; keepLast?: number } // 1–365 / 1–50
}

type Preview = {
  snapshotId: string
  count: number
  bytes: number
  bySource: { config: number; memory: number; skills: number; workspace: number }
  files: FileRow[]                 // capped at 300 rows
  truncated: boolean
  warnings: string[]
  secretFindings: Finding[]
}

type FileRow = { path: string; source: string; size: number }
type Finding = { path: string; line: number; kind: string }   // kind: github-token, private-key, …

type PushRequest = { message?: string; dryRun?: boolean }

type PushResult = {
  snapshotId: string
  count: number
  bytes: number
  commit: string                   // '' only for a dry run; otherwise the branch head
  pushed: boolean
  upToDate: boolean                // payload and plugin copy unchanged: no commit was created
  dryRun: boolean
  durationMs: number
  warnings: string[]
  secretFindings: Finding[]
}

type PullPlanRequest = { commit?: string; mappings?: MappingRow[] }
type PullRequest = PullPlanRequest & { apply?: boolean }   // apply: true writes; default is a plan

type PullPlan = {
  remoteSnapshotId: string
  remoteCommit: string
  remoteCreatedAt: number
  localSnapshotId: string          // last snapshot this machine pushed or pulled, '' if none
  actions: ActionRow[]
  mappings: MappingRow[]           // includes the automatic ones, longest prefix first
  workspaceMap: Array<{ label: string; path: string }>
  warnings: string[]
  secretFindings: Finding[]        // always [] in this version: a plan does not rescan payload
}

type MappingRow = { from: string; to: string; auto?: boolean }
type ActionRow = {
  path: string                     // relative to its source root
  action: 'add' | 'update' | 'same'
  source: string                   // config | memory | skills | workspace
  size: number                     // remote payload size in bytes
  localSize: number                // current local size in bytes (0 for add)
  target: string                   // absolute destination on this machine
}
type SkipRow = { path: string; reason: string }

type PullResult = {
  applied: boolean                 // false for a plan, or when the snapshot already matches
  snapshotId: string
  backupId: string                 // '' when nothing was written
  added: number
  updated: number
  skipped: SkipRow[]
  mappings: MappingRow[]
  warnings: string[]
}
// pull({apply:false}) returns PullResult counts only; it is NOT the same shape as pullPlan:
// no actions[], no workspaceMap, no remoteCreatedAt.

type BackupResult = { backupId: string; count: number; bytes: number; path: string; warnings: string[] }
type BackupList = {
  backups: Array<{ id: string; at: number; reason: string; count: number; bytes: number }>
  totalBytes: number
}
type RollbackRequest = { id: string }
type RollbackResult = {
  id: string
  restored: number
  backupId: string                 // safety backup of the state before the rollback
  skipped: string[]                // "path (reason)" rows, never silent
  warnings: string[]
}

type HistoryRequest = { limit?: number }      // 1–100, default 20
type History = {
  commits: Array<{ hash: string; date: string; message: string; snapshotId: string }>
  error: string                    // non-empty when the remote fetch failed
  stale: boolean                   // true when the list is from the local clone, not a fresh fetch
}

type VerifyRequest = { commit?: string; local?: boolean; mappings?: MappingRow[] }
type VerifyResult = {
  ok: boolean                      // every integrity check passed (drift does not affect ok)
  snapshotId: string
  createdAt: number
  checked: number                  // payloads re-read
  verifiedBytes: number            // bytes re-read
  issues: Array<{ path: string; problem: string }>
  drift: Array<{ path: string; action: 'add' | 'update'; target: string; size: number; localSize: number }>
  warnings: string[]
  remoteCommit: string             // the commit that was verified
  profile: string                  // the profile the snapshot was pushed from
}

type InitRequest = { repoUrl?: string; branch?: string; createPrivateName?: string }
type InitResult = {
  repoUrl: string
  branch: string
  created: boolean                 // a new private GitHub repository was created
  isPrivate: boolean               // GitHub's answer, false when it could not be verified
  cloned: boolean
  bootstrapped: boolean            // the remote already carries a readable manifest.json
  warnings: string[]
}
```

## Error codes

The Host throws `Error` with one of these `code`s (visible to the agent tools; in the browser
only `error.message` survives — see "Transport and error handling"):

```
NO_REPO            no repository URL is configured yet
NO_SNAPSHOT        the branch has no snapshot to pull/verify
EMPTY_SNAPSHOT     the selected sources collected nothing; refusing to write an empty snapshot
SECRETS_FOUND      the secret screen found credential-shaped text; allowSecrets is off
PUBLIC_REPO        GitHub reports the repository as public; make it private first
NOT_PRIVATE        a created repository did not come back private
TOKEN_REQUIRED     creating a repository needs a token
TOKEN_INVALID      GitHub rejected the token (401)
TOKEN_FORBIDDEN    GitHub refused access to the repository (403/404 with a token)
REPO_EXISTS        a repository with that name already exists
INVALID_NAME       the requested repository name is not usable
GITHUB_API         the GitHub API returned an unexpected status
NETWORK            the GitHub API (or the remote) is unreachable
CREDENTIAL_IN_URL  the repository URL carries a user:token and is refused
BRANCH_INVALID     the branch name is not a plain ref name
GIT_MISSING        git could not be started (not installed / not on PATH)
GIT_FAILED         a git command failed (message carries the command and its stderr tail)
GIT_TIMEOUT        a git command exceeded its timeout
CWD_MISSING        a directory the plugin needed does not exist
REPO_DIR_BUSY      dataDir/repo exists and is not empty and is not a git clone
REPO_DIR_BROKEN    the clone exists but cannot be read as a repository
COMMIT_NOT_FOUND   the requested commit does not exist in the clone
COMMIT_UNREACHABLE the requested commit is not reachable from the branch (usually pruned)
MANIFEST_INVALID   manifest.json is unreadable or not this plugin's manifest
MANIFEST_SCHEMA    the snapshot uses a schema this plugin does not understand
MANIFEST_PATH      a manifest entry tries to escape the repository
MANIFEST_ENTRY     a manifest entry's path/rel disagree
PAYLOAD_MISMATCH   a payload's bytes do not match the manifest checksum
UNSAFE_PATH        a target path cannot be represented on this machine
APPLY_FAILED       writing the snapshot failed; the pre-pull backup id is in the message
BACKUP_ID_INVALID  the backup id is missing or malformed
BACKUP_NOT_FOUND   no backup with that id
BACKUP_READ        the pre-pull backup could not read a target
INVALID_ARGUMENT   a request field has the wrong type (e.g. commit: 42, id: 5)
```

## Path mappings

The snapshot records the old machine's `dshHome`, profile directory, memory directory and
workspace roots, plus whatever `pathMappings` the old machine had configured. On a pull, rules
apply **longest `from` first**, in a single pass (a rule cannot rewrite another rule's output),
and are parked in tokens while substituting:

- **Automatic**: old `dshHome` → this machine's `dshHome`; old memory directory → this machine's
  memory directory; a workspace root with the same label → this machine's configured root.
- **Manual**: any `from`/`to` row from the snapshot, plus `mappings` rows passed to a single
  `pull`/`pullPlan`/`verify` call (one-shot; not persisted).
- Text payloads are rewritten in all three spellings a path appears in — `D:\…`, `D:/…` and the
  JSON-escaped `D:\\…` — so `link:` dependencies in `package.json`, `storageDir` in a patch and
  absolute paths in `memories.json` line up. Binary files are copied byte-for-byte.
- A mapping whose `from` is a Windows drive path is matched **case-insensitively**
  (`d:\DSH-Memory` matches `D:\dsh-memory`); POSIX rules stay case-sensitive. Rules only match at
  a path boundary (`D:\dsh` never rewrites `D:\dsh-workplace-data`).

A pull **skips, with a reason in `skipped[]`, and never writes**:

- entries the collector deny-lists (`*.pem`/`*.key`, `.credentials.yaml`, `.env*`, `*.log`,
  `*.sqlite*`, `secrets/`, `node_modules/`, …) — the deny-list holds on the way back too;
- relative paths Windows cannot represent faithfully (trailing dot/space, `:`, reserved device
  names, absolute segments);
- entries whose manifest path and payload path disagree;
- entries for a **different profile** (`files/config/profiles/<other>/…`);
- workspace targets whose workspace is not configured on this machine;
- targets outside `$DSH_HOME`, the memory directory and the configured workspace roots;
- payloads that cannot be read back or whose checksum does not match the manifest.

`pull` backs up exactly the targets it is about to write (`backupTargets`), then writes, and on a
write failure restores that backup and throws `APPLY_FAILED` with its id. When nothing changed it
writes nothing and takes no backup.

## Verify

`verify` does not trust the manifest; it re-reads the repository:

1. manifest schema, a non-empty `files[]`, and a payload `digest` that matches the file list;
2. for every entry: `rel`/`path` agreement, a valid sha256, a recorded size, then the payload's
   checksum **and** size against the manifest (a missing/unreadable payload is an issue);
3. the `bootstrap/dsh-data-sync/` copy: its fingerprint must match `manifest.bootstrapDigest`
   (and the directory must not be empty);
4. payload files under `files/` that the manifest does **not** list;
5. drift: the per-file add/update list a pull would apply to this machine (always included —
   `local: true` only picks the wording of the warning; `ok` is about the snapshot, not drift).

`commit` verifies an older snapshot. Like every other git-backed call it fetches first and
resets the plugin's own clone to the verified commit; it never touches the user's files.

## Versions and retention

The remote branch is a snapshot history: every commit is a complete snapshot. `pull` with no
`commit` applies the branch head ("today's push"); `pull({ commit })` applies an older one (that
version may already have been pruned — the error says so).

After a successful push, snapshots older than `remoteRetention.days` (default 3) are removed from
the branch, always keeping the newest `remoteRetention.keepLast` (default 3) snapshots even when
they are older than the window. Each commit is a full snapshot, so this is a history rewrite: the
retained trees are replayed with `commit-tree` and the branch is force-pushed with
`--force-with-lease`. A rejected force push (protected branch, another machine pushed in between)
restores the local branch and reports a warning — nothing is deleted.

Details that the wire exposes:

- retention runs **at most once per ten minutes per machine** (a manual push right after an
  automatic one does not pay for another fetch and history scan); changing `days`/`enabled`
  resets that debounce. A push therefore may skip pruning even though it succeeded.
- a failed prune does not start the ten-minute debounce (the next push retries).
- when a prune happened, `PushResult` (`commit`), `Status.lastPush.commit` and
  `Status.remote.headCommit` are the **new** head after the rewrite, not the pre-prune commit.
- other machines pick up the shorter history on their next fetch/pull (they `reset --hard` to the
  remote branch head).

## History

`history` fetches `origin` first and lists commits from `origin/<branch>` (not from the local
`HEAD`, which a prune would leave pointing at unreachable history). When the fetch fails it still
returns what the local clone can show, with `error` set and `stale: true` — the page must render
that instead of "no history".

## Client page contract

`client.js` registers one Settings section and talks to the Host only through the methods above.

- Registration: slot `settings.section`, `id: 'data-sync'`, `order: 26`, a locale-aware `label`
  thunk, `locale: 'data-sync'`, `inject: () => ({ api, activeLocale })`. The dictionaries are
  registered with `ctx.locale.register('data-sync', { en, zh })`; the namespace is mounted with
  `ctx.remote.$mount(remote)` and reached lazily (the `acquireNamespace`/`callRemote` pair) so a
  Host that has not finished loading does not blank the page.
- Cards: Connection (repository URL, branch, token + "forget token", Save, Connect), Scope (the
  three source checkboxes, memory directory, workspace roots), Path rewrites, Actions
  (Preview, Push now, Check remote, Apply pull with inline confirm, Back up now, Verify
  snapshot), Backups + remote history (roll back / apply an older version, each with an inline
  confirm), Automatic backup (enable, interval 1/6/12/24/168 h, remote retention toggle + days +
  keepLast), Recent log.
- State rules: a 60-second refresh that never overwrites a form the user is editing (a dirty
  flag) and never runs while an action is in flight; every result's `warnings[]` is rendered, not
  discarded; refresh/action failures render inline (`role="alert"`) instead of blanking the page;
  changing the connection or saving clears a preview/plan/verify taken under the old settings.
- Rules: no `alert`/`confirm`/`prompt` — inline confirm state; every button disables while
  running; all visible text goes through the locale dictionaries (en + zh); styles live in one
  injected `<style>` element tagged `data-plugin="dsh-data-sync"` with the `dsh-sync-` class
  prefix; inherit theme tokens (`--dsw-alias-*`) rather than hard-coded colours; no external
  assets; no DOM access outside the section beyond that style element.
