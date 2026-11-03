/**
 * DSH Data Sync — snapshot format, path remapping, applying and backups.
 *
 * The repository holds one flat snapshot: `manifest.json` describes it,
 * `files/<source>/<rel>` carries the payload verbatim, `bootstrap/` carries this
 * plugin itself so a new machine can install it from the clone, and git history
 * is the version history.
 */
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  MAX_TOTAL_BYTES,
  SCHEMA,
  ensureDir,
  isTextName,
  messageOf,
  pathInside,
  posix,
  readJson,
  sha256,
  shortId,
  stamp,
  writeJsonAtomic,
} from './util.js'
import { collectFiles, denialReason } from './collect.js'

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BOOTSTRAP_FILES = [
  'package.json',
  'cordis.patch.yml',
  'index.js',
  'client.js',
  'locale',
  'lib',
  'icon.svg',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'install.ps1',
  'install.sh',
]
const REPO_DIRS = new Set(['files', 'bootstrap'])

/**
 * Payload bytes are compared against the manifest sha256, so a checkout must not
 * rewrite their line endings. With the Git for Windows default `core.autocrlf=true`
 * a clone turns every LF into CRLF and every checksum in the snapshot fails
 * (verify reports the whole snapshot as corrupt and a pull restores nothing).
 * The attributes file travels with the repository, so every machine that clones
 * it — whatever its local git config — keeps the payload byte-exact.
 */
const GITATTRIBUTES = [
  '# Written by DSH Data Sync: payload bytes must survive a checkout unchanged.',
  '# A missing line here makes every manifest checksum fail on a Windows clone',
  '# with the default core.autocrlf=true.',
  'files/** -text',
  'bootstrap/** -text',
  '',
].join('\n')

/** Every file the repository should carry as its own copy of this plugin. */
async function listBootstrapFiles() {
  const rows = []
  async function walk(current) {
    let entries = []
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const abs = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(abs)
      else if (entry.isFile()) rows.push(abs)
    }
  }
  for (const name of BOOTSTRAP_FILES) {
    const abs = path.join(PACKAGE_ROOT, name)
    try {
      const stat = await fsp.stat(abs)
      if (stat.isDirectory()) await walk(abs)
      else if (stat.isFile()) rows.push(abs)
    } catch {
      // a missing optional asset is not fatal
    }
  }
  return rows
}

/**
 * Fingerprint of the plugin copy stored in the repository, so upgrading the
 * plugin refreshes `bootstrap/` even when the payload itself did not change.
 */
export async function bootstrapDigest() {
  const rows = []
  for (const abs of await listBootstrapFiles()) {
    try {
      const rel = posix(path.relative(PACKAGE_ROOT, abs))
      rows.push(`${rel}:${sha256(await fsp.readFile(abs))}`)
    } catch {
      // unreadable file: leave it out of the fingerprint
    }
  }
  rows.sort()
  return sha256(Buffer.from(rows.join('\n'), 'utf8'))
}

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function newSnapshotId() {
  return `${stamp()}-${shortId()}`
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/* ------------------------------------------------------------- manifest */

/** Stable fingerprint of the payload, so an unchanged push can be a no-op. */
export function payloadDigest(collected) {
  return digestOf(collected.files)
}

/** The digest formula shared by buildManifest and verifySnapshot. */
function digestOf(rows) {
  const text = (Array.isArray(rows) ? rows : [])
    .map((file) => `${file.source}:${file.rel}:${file.sha256}`)
    .sort()
    .join('\n')
  return sha256(Buffer.from(text, 'utf8'))
}

export function buildManifest(cfg, collected, snapshotId, extra = {}) {
  return {
    schema: SCHEMA,
    snapshotId,
    digest: payloadDigest(collected),
    bootstrapDigest: typeof extra.bootstrapDigest === 'string' ? extra.bootstrapDigest : '',
    createdAt: Date.now(),
    createdIso: new Date().toISOString(),
    device: { name: cfg.deviceName, platform: process.platform, releases: process.versions.node },
    profile: cfg.profile,
    sources: { ...cfg.sources },
    paths: {
      dshHome: cfg.dshHome,
      profileDir: cfg.profileDir,
      memoryDir: cfg.memoryDir,
      workspaces: cfg.workspaceRoots.map((row) => ({ label: row.label, path: row.path })),
      // The rules themselves travel: a rewrite defined on the old machine keeps
      // working on the new one without retyping it there.
      pathMappings: (cfg.pathMappings || []).map((row) => ({ from: row.from, to: row.to })),
    },
    files: collected.files.map((file) => ({
      path: `files/${file.source}/${file.rel}`,
      source: file.source,
      rel: file.rel,
      sha256: file.sha256,
      size: file.size,
    })),
    stats: { count: collected.count, bytes: collected.bytes },
    note: 'Generated by DSH Data Sync — do not edit by hand.',
  }
}

/* ------------------------------------------------------- writing a snapshot */

export async function writeSnapshotTree(cfg, manifest, collected) {
  const repoDir = cfg.repoDir
  if (!pathInside(cfg.dataDir, repoDir) || repoDir === cfg.dataDir) {
    throw fail('UNSAFE_PATH', `refusing to write a snapshot outside ${cfg.dataDir}`)
  }
  const warnings = []
  for (const dir of REPO_DIRS) {
    await fsp.rm(path.join(repoDir, dir), { recursive: true, force: true })
  }
  // Each payload is read exactly once and those bytes are both hashed and
  // written. Reading the source again after manifest construction (the old
  // behaviour) let a live host write between the two reads: the commit then
  // carried a manifest checksum for bytes the repository did not contain, and a
  // pull silently skipped the file.
  const written = []
  for (const file of collected.files) {
    const buffer = await fsp.readFile(file.abs)
    const actual = sha256(buffer)
    if (actual !== file.sha256) {
      warnings.push(`changed while collecting: ${file.rel} — the snapshot carries the bytes read now, not the ones hashed during collection`)
    }
    const target = path.join(repoDir, 'files', file.source, ...file.rel.split('/'))
    await ensureDir(path.dirname(target))
    await fsp.writeFile(target, buffer)
    written.push({
      path: `files/${file.source}/${file.rel}`,
      source: file.source,
      rel: file.rel,
      sha256: actual,
      size: buffer.length,
    })
  }
  // The manifest describes the repository as it was actually written.
  manifest.files = written
  manifest.digest = digestOf(written)
  manifest.stats = {
    count: written.length,
    bytes: written.reduce((sum, file) => sum + file.size, 0),
  }
  await writeJsonAtomic(path.join(repoDir, 'manifest.json'), manifest)
  await writeJsonAtomic(path.join(repoDir, 'device.json'), {
    deviceName: cfg.deviceName,
    platform: process.platform,
    lastPushAt: manifest.createdAt,
    snapshotId: manifest.snapshotId,
    profile: cfg.profile,
  })
  // Not part of the manifest: it configures git, it is not payload.
  await fsp.writeFile(path.join(repoDir, '.gitattributes'), GITATTRIBUTES, 'utf8')
  await fsp.writeFile(path.join(repoDir, 'README.md'), repoReadme(manifest), 'utf8')
  await fsp.writeFile(path.join(repoDir, 'BOOTSTRAP.md'), bootstrapDoc(cfg, manifest), 'utf8')
  const bootstrapTarget = path.join(repoDir, 'bootstrap', 'dsh-data-sync')
  await ensureDir(bootstrapTarget)
  for (const source of await listBootstrapFiles()) {
    const rel = path.relative(PACKAGE_ROOT, source)
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue
    const target = path.join(bootstrapTarget, rel)
    await ensureDir(path.dirname(target))
    try {
      await fsp.copyFile(source, target)
    } catch (error) {
      warnings.push(`bootstrap: could not copy ${rel}: ${messageOf(error)}`)
    }
  }
  return warnings
}

function repoReadme(manifest) {
  return `# DeepSeek Harness data snapshot

This repository is written by **DSH Data Sync**, a plugin for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Do not edit it by hand —
the next push replaces the payload.

- snapshot: \`${manifest.snapshotId}\`
- created: ${manifest.createdIso}
- device: \`${manifest.device.name}\` (${manifest.device.platform})
- profile: \`${manifest.profile}\`
- files: ${manifest.stats.count} (${(manifest.stats.bytes / 1024).toFixed(1)} KiB)

## Layout

| Path | Contents |
|---|---|
| \`manifest.json\` | what this snapshot contains: every file with its sha256 |
| \`.gitattributes\` | pins payload line endings (\`files/** -text\`) so a clone never rewrites them |
| \`files/config/…\` | \`$DSH_HOME\` documents: settings, the profile patch, \`package.json\`, the lockfile |
| \`files/memory/…\` | the long-term memory store (\`memories.json\`, \`MEMORY.md\`) |
| \`files/skills/…\` | \`$DSH_HOME\` skills, agent presets, \`AGENTS.md\` |
| \`files/workspace/<label>/…\` | per-workspace skills and instruction files |
| \`bootstrap/dsh-data-sync/\` | this plugin's source, so a new machine can install it from the clone |

## Why it is safe to keep private

A snapshot carries machine names, the plugin list, the profile patch and your memory store.
It is designed for a **private** repository; the plugin refuses a public remote when it can
verify it, and it refuses to include credentials at all.

Restore steps are in \`BOOTSTRAP.md\`.
`
}

function pathRewriteSection(manifest) {
  const saved = manifest.paths && Array.isArray(manifest.paths.pathMappings) ? manifest.paths.pathMappings : []
  const rows = saved.filter((row) => row && typeof row.from === 'string' && typeof row.to === 'string' && row.from !== '')
  const device = manifest.device.name
  if (rows.length === 0) {
    return `**This snapshot records no path mappings.** Home, profile and memory paths are
remapped automatically, but anything else written as an absolute path still points at
\`${device}\`. If this machine's layout differs (a different Java/Python/Node location, a
project directory on another drive), open **Settings → Data Sync → Path rewrites** and add
one rule per path — \`from\` = the path on \`${device}\`, \`to\` = the path here — **before**
applying the pull. A profile patch with \`failOnStartupError: true\` will not start while it
still points at a directory that does not exist on this machine.`
  }
  const table = rows.map((row) => `| \`${row.from}\` | \`${row.to}\` |`).join('\n')
  return `This snapshot records the path rewrites below (applied automatically). Check that each
\`to\` path exists on this machine; edit them under **Settings → Data Sync → Path rewrites**
before applying the pull if it does not.

| Path on \`${device}\` | Path here |
|---|---|
${table}`
}

function bootstrapDoc(cfg, manifest) {
  return `# Restoring this Harness on a new machine

The snapshot in this repository was pushed by \`${manifest.device.name}\` on
${new Date(manifest.createdAt).toISOString()} from profile \`${manifest.profile}\`.

## 1. Install DeepSeek Harness, then this plugin

Clone this repository somewhere (it is private, so use a token or your SSH key):

\`\`\`bash
git clone ${cfg.repoUrl || '<this repository>'} dsh-sync-data
\`\`\`

Install the plugin copy that lives in the clone — one command, which links the
plugin into the profile with \`dsh plugin add\`:

\`\`\`powershell
# Windows
powershell -ExecutionPolicy Bypass -File ./dsh-sync-data/bootstrap/dsh-data-sync/install.ps1 -Profile ${manifest.profile}
\`\`\`

\`\`\`bash
# macOS / Linux; a fresh clone may not carry the executable bit, so call bash explicitly
bash ./dsh-sync-data/bootstrap/dsh-data-sync/install.sh ${manifest.profile}
\`\`\`

The long form of the same step is \`dsh plugin --profile ${manifest.profile} add
./dsh-sync-data/bootstrap/dsh-data-sync\` (it forwards \`add\` to pnpm in the profile).
Then restart DeepSeek Harness so the new bundle is loaded.

## 2. Point the plugin at this repository

Open **Settings → Data Sync**, paste the repository URL and a token with \`repo\` scope
(or let git use your existing credential helper), then press **Connect**.

## 3. Apply the snapshot

1. **Review the path rewrites before anything is written.** The pull rewrites paths
   recorded on \`${manifest.device.name}\` to this machine's paths, but only for the rules
   below; everything else is copied verbatim.

${pathRewriteSection(manifest)
  .split('\n')
  .map((line) => (line === '' ? '' : `   ${line}`))
  .join('\n')}

2. Press **Check remote** (\`pullPlan\`) to review what would change. The review lists every
   mapping it will apply.
3. Press **Apply pull** (\`pull\`). A backup of this machine's current files is taken first and
   can be restored with **Roll back**.
4. Press **Verify snapshot** (\`verify\`) — it re-reads every payload, the bootstrap copy and
   compares checksums with the manifest, so the restored files are provably the pushed ones.
5. **Rebuild the profile's dependency spec before \`pnpm install\`.** The pull overwrites this
   machine's profile \`package.json\` with the one from \`${manifest.device.name}\`. Entries of
   the form \`link:D:/…\` point at a local directory that does not exist here: replace them
   with the published spec (for example \`github:ttkxyglj/dsh-data-sync#v0.5.0\` or the npm
   version you want) in \`~/.dsh/profiles/${manifest.profile}/package.json\`, then:

   \`\`\`bash
   cd ~/.dsh/profiles/${manifest.profile} && pnpm install
   \`\`\`

6. Restart DeepSeek Harness so the restored bundle list and the remapped \`cordis.patch.yml\`
   take effect. Only after this restart is the restored memory store the live one.

## What is not automatic, on purpose

- Plugin installation (\`pnpm install\`) is a decision about this machine, not a sync step;
  see step 3.5 for the \`link:\` entries to replace first.
- Path rewrites for toolchains, SDKs and project directories: see step 3.1. Only the
  home/profile/memory paths are remapped without a rule.
- Workspace git repositories are not copied. Only workspace-level skills and instruction files
  travel; clone your repositories with git as usual.
- Credentials are never in the snapshot. Authenticate again with \`dsh auth\` or fill in
  \`$DSH_HOME/.credentials.yaml\` by hand.
`
}

/* -------------------------------------------------------------- mappings */

/**
 * Build the path mapping table: the paths recorded by the pushing machine, then
 * the user's explicit `pathMappings` (which win). Longest `from` first so a
 * specific rule beats a broader prefix.
 */
export function buildMappings(cfg, manifest) {
  const rows = []
  const add = (from, to, auto) => {
    if (typeof from !== 'string' || typeof to !== 'string') return
    if (from === '' || to === '' || from === to) return
    rows.push({ from, to, auto })
  }
  const saved = manifest && manifest.paths ? manifest.paths : {}
  add(saved.dshHome, cfg.dshHome, true)
  add(saved.profileDir, cfg.profileDir, true)
  add(saved.memoryDir, cfg.memoryDir, true)
  for (const workspace of Array.isArray(saved.workspaces) ? saved.workspaces : []) {
    const current = cfg.workspaceRoots.find((row) => row.label === workspace.label || row.path === workspace.path)
    if (current) add(workspace.path, current.path, true)
  }
  const byFrom = new Map()
  for (const row of rows) byFrom.set(row.from, row)
  // Rules recorded by the pushing machine first, then this machine's own rules,
  // which always win when the same prefix is listed twice.
  for (const row of Array.isArray(saved.pathMappings) ? saved.pathMappings : []) {
    if (!row || typeof row.from !== 'string' || typeof row.to !== 'string') continue
    const entry = { from: row.from, to: row.to, auto: false }
    byFrom.set(entry.from, entry)
  }
  for (const row of cfg.pathMappings || []) {
    if (!row || typeof row.from !== 'string' || typeof row.to !== 'string') continue
    byFrom.set(row.from, { from: row.from, to: row.to, auto: false })
  }
  return [...byFrom.values()].sort((left, right) => right.from.length - left.from.length)
}

/** Which workspace root of this machine a manifest workspace label maps to. */
export function buildWorkspaceMap(cfg, manifest) {
  const map = new Map()
  const saved = manifest && manifest.paths && Array.isArray(manifest.paths.workspaces) ? manifest.paths.workspaces : []
  for (const workspace of saved) {
    const current = cfg.workspaceRoots.find((row) => row.label === workspace.label || row.path === workspace.path)
    if (current) map.set(workspace.label, current.path)
  }
  return map
}

/** Replace recorded absolute paths in text payloads, keeping the separator style. */
export function remapText(text, mappings) {
  let output = String(text)
  const windows = []
  const exact = []
  for (const mapping of mappings) {
    if (!mapping || typeof mapping.from !== 'string' || mapping.from.length < 4) continue
    const raw = mapping.from
    const to = typeof mapping.to === 'string' ? mapping.to : ''
    if (to === '' || raw === to) continue
    // One entry per spelling: plain, forward slashes, backslashes, JSON-escaped
    // backslashes. A drive letter makes the path case-insensitive on Windows.
    const raws = [raw, raw.split('\\').join('/'), raw.split('/').join('\\'), raw.split('\\').join('\\\\')]
    const tos = [to, to.split('\\').join('/'), to.split('/').join('\\'), to.split('\\').join('\\\\')]
    const insensitive = /^[A-Za-z]:[\\/]/.test(raw)
    raws.forEach((from, index) => {
      if (from.length < 4 || from === tos[index]) return
      const row = { from, to: tos[index] }
      ;(insensitive ? windows : exact).push(row)
    })
  }
  if (windows.length === 0 && exact.length === 0) return { text: output, replacements: 0 }
  const byLength = (left, right) => right.from.length - left.from.length
  let replacements = 0
  // Windows rules first, longest first; their output is parked in tokens so a
  // later rule can never rewrite it (and case differences are honoured).
  const parked = []
  for (const row of windows.sort(byLength)) {
    const pattern = new RegExp(`${escapeRegExp(row.from)}(?![\\w.-])`, 'gi')
    output = output.replace(pattern, () => {
      replacements += 1
      parked.push(row.to)
      return `\u0001${parked.length - 1}\u0001`
    })
  }
  for (const row of exact.sort(byLength)) {
    const pattern = new RegExp(`${escapeRegExp(row.from)}(?![\\w.-])`, 'g')
    output = output.replace(pattern, () => {
      replacements += 1
      return row.to
    })
  }
  if (parked.length > 0) output = output.replace(/\u0001(\d+)\u0001/g, (match, index) => parked[Number(index)] ?? match)
  return { text: output, replacements }
}

/* ------------------------------------------------------------ pull planning */

function targetFor(cfg, entry, workspaceMap) {
  if (entry.source === 'config' || entry.source === 'skills') return path.join(cfg.dshHome, ...entry.rel.split('/'))
  if (entry.source === 'memory') return path.join(cfg.memoryDir, ...entry.rel.split('/'))
  if (entry.source === 'workspace') {
    const [label, ...rest] = entry.rel.split('/')
    const root = workspaceMap.get(label)
    if (!root) return null
    return path.join(root, ...rest)
  }
  return null
}

async function hashFile(file) {
  try {
    return sha256(await fsp.readFile(file))
  } catch {
    return ''
  }
}

async function fileSize(file) {
  try {
    const stat = await fsp.stat(file)
    return stat.isFile() ? stat.size : 0
  } catch {
    return 0
  }
}

/**
 * Manifest payload paths must stay inside the repository. `..` or an absolute
 * path in a hand-edited manifest would otherwise read an arbitrary local file.
 */
function safeManifestPath(value) {
  const text = String(value || '')
  if (!text.startsWith('files/')) return false
  if (text.includes('..')) return false
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return false
  return true
}

/**
 * A manifest entry must be self-consistent: the payload path has to be exactly
 * `files/<source>/<rel>`. Validating only `path` while writing to `rel` would let
 * a hand-edited manifest copy one file's bytes over an unrelated target.
 */
function entryPathMatches(entry) {
  if (!entry || typeof entry.rel !== 'string' || entry.rel === '') return false
  if (entry.rel.includes('..') || entry.rel.startsWith('/') || /^[A-Za-z]:/.test(entry.rel)) return false
  if (typeof entry.source !== 'string' || entry.source === '') return false
  return entry.path === `files/${entry.source}/${entry.rel}`
}

/** Read the payload of a manifest entry from the repository working tree. */
export async function readEntryContent(cfg, entry, mappings) {
  if (!entryPathMatches(entry)) {
    if (!safeManifestPath(entry && entry.path)) throw fail('MANIFEST_PATH', `refusing to read "${entry && entry.path}" from the repository`)
    throw fail('MANIFEST_ENTRY', `entry "${entry.rel}" does not match its payload path "${entry.path}"`)
  }
  const source = path.join(cfg.repoDir, ...entry.path.split('/'))
  const buffer = await fsp.readFile(source)
  if (typeof entry.sha256 === 'string' && entry.sha256 !== '' && sha256(buffer) !== entry.sha256) {
    throw fail('PAYLOAD_MISMATCH', `the payload for "${entry.rel}" does not match the checksum recorded in the manifest`)
  }
  if (!isTextName(entry.path) || buffer.length > 512 * 1024) return buffer
  const text = buffer.toString('utf8')
  const remapped = remapText(text, mappings)
  return remapped.replacements > 0 ? Buffer.from(remapped.text, 'utf8') : buffer
}

/**
 * Names Windows cannot represent faithfully: a trailing dot or space is silently
 * stripped, a colon opens an alternate data stream, and a few names are devices.
 * Accepting one would make the plan advertise a target that is not the file the
 * write actually lands on.
 */
function unsafeTargetReason(rel) {
  if (typeof rel !== 'string' || rel === '') return 'entry has no usable path'
  if (rel.includes(':')) return 'path contains ":", which is an alternate data stream or a drive on Windows'
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return 'path is absolute'
  for (const segment of rel.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return 'path contains an empty or relative segment'
    if (/[. ]$/.test(segment)) return `path segment "${segment}" ends with a dot or a space, which Windows silently strips`
    if (/[<>"|?*\u0000-\u001f]/.test(segment)) return `path segment "${segment}" contains a character Windows cannot store`
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) return `path segment "${segment}" is a reserved device name on Windows`
  }
  return ''
}

export async function planPull(cfg, manifest, mappings) {
  const workspaceMap = buildWorkspaceMap(cfg, manifest)
  const actions = []
  const skipped = []
  for (const entry of manifest.files || []) {
    // The collector's deny-list has to hold on the way back too: a manifest that
    // names `.credentials.yaml` or a private key must not install one, even
    // though a snapshot written by this plugin can never contain it.
    const denied = denialReason(entry && entry.rel)
    if (denied !== '') {
      skipped.push({ path: (entry && entry.rel) || '?', reason: `denied by the collector's deny-list: ${denied}` })
      continue
    }
    const unsafe = unsafeTargetReason(entry && entry.rel)
    if (unsafe !== '') {
      skipped.push({ path: (entry && entry.rel) || '?', reason: unsafe })
      continue
    }
    if (!entryPathMatches(entry)) {
      skipped.push({ path: entry.rel || '?', reason: 'invalid entry in the manifest' })
      continue
    }
    // A snapshot pushed from another profile names that profile explicitly; its
    // files are not part of this profile's backup, so writing them could not be
    // rolled back.
    if (entry.source === 'config' && entry.rel.startsWith('profiles/')) {
      const owner = entry.rel.split('/')[1]
      if (owner && owner !== cfg.profile) {
        skipped.push({ path: entry.rel, reason: `belongs to profile "${owner}", this machine runs "${cfg.profile}"` })
        continue
      }
    }
    const target = targetFor(cfg, entry, workspaceMap)
    if (!target) {
      skipped.push({ path: entry.rel, reason: `workspace "${entry.rel.split('/')[0]}" is not configured on this machine` })
      continue
    }
    const allowed =
      pathInside(cfg.dshHome, target) || pathInside(cfg.memoryDir, target) || cfg.workspaceRoots.some((row) => pathInside(row.path, target))
    if (!allowed) {
      skipped.push({ path: entry.rel, reason: 'target is outside the configured roots' })
      continue
    }
    let content = null
    try {
      content = await readEntryContent(cfg, entry, mappings)
    } catch (error) {
      skipped.push({ path: entry.rel, reason: `remote payload unreadable: ${messageOf(error)}` })
      continue
    }
    const remoteHash = sha256(content)
    const localHash = await hashFile(target)
    const action = localHash === '' ? 'add' : localHash === remoteHash ? 'same' : 'update'
    actions.push({
      path: entry.rel,
      action,
      source: entry.source,
      size: content.length,
      localSize: action === 'add' ? 0 : await fileSize(target),
      target,
    })
  }
  return { actions, skipped, workspaceMap }
}

/** Every regular file under `dir`, as absolute paths (never follows links). */
async function walkRegularFiles(dir, options = {}) {
  const skip = new Set(Array.isArray(options.skip) ? options.skip : ['node_modules', '.git'])
  const rows = []
  async function walk(current) {
    let entries = []
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue
      const abs = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await walk(abs)
      else if (entry.isFile()) rows.push(abs)
    }
  }
  await walk(dir)
  return rows
}

/**
 * Fingerprint of a bootstrap copy on disk: the same recipe as `bootstrapDigest`,
 * but rooted at the repository's `bootstrap/dsh-data-sync` instead of this
 * plugin. Returns '' when the directory holds no file.
 */
async function bootstrapFingerprint(dir) {
  const rows = []
  for (const abs of await walkRegularFiles(dir)) {
    try {
      rows.push(`${posix(path.relative(dir, abs))}:${sha256(await fsp.readFile(abs))}`)
    } catch {
      // unreadable file: it simply cannot be part of the fingerprint
    }
  }
  rows.sort()
  return rows.length === 0 ? '' : sha256(Buffer.from(rows.join('\n'), 'utf8'))
}

const SHA256_HEX = /^[0-9a-f]{64}$/i

/**
 * Integrity report for one snapshot: the manifest digest, every payload checksum
 * and size, the bootstrap copy and any payload the manifest does not describe,
 * plus the drift between this machine and the snapshot. A backup that was never
 * checked is a guess, so this mirrors `chezmoi verify`/`git fsck`: it reads the
 * payload instead of trusting the manifest.
 */
export async function verifySnapshot(cfg, manifest, mappings, plan) {
  const issues = []
  const doc = manifest && typeof manifest === 'object' ? manifest : {}
  const files = Array.isArray(doc.files) ? doc.files : []
  if (doc.schema !== SCHEMA) issues.push({ path: 'manifest.json', problem: `unknown snapshot schema "${doc.schema}"` })
  // A manifest that describes nothing must not come back as "verified": that is
  // what a truncated file, a bad merge or an emptied list looks like.
  if (!Array.isArray(doc.files) || doc.files.length === 0) {
    issues.push({ path: 'manifest.json', problem: 'the manifest lists no files; there is nothing to verify' })
  }
  if (typeof doc.digest !== 'string' || doc.digest.trim() === '') {
    issues.push({ path: 'manifest.json', problem: 'the manifest records no payload digest' })
  } else if (doc.digest !== digestOf(files)) {
    issues.push({ path: 'manifest.json', problem: 'the recorded payload digest does not match the file list' })
  }
  let checked = 0
  let verifiedBytes = 0
  for (const file of files) {
    if (!entryPathMatches(file)) {
      issues.push({ path: file.rel || '?', problem: 'entry path does not match its payload path' })
      continue
    }
    const shaValid = typeof file.sha256 === 'string' && SHA256_HEX.test(file.sha256)
    if (!shaValid) issues.push({ path: file.rel, problem: 'the entry records no valid sha256' })
    if (!Number.isFinite(file.size)) issues.push({ path: file.rel, problem: 'the entry records no size' })
    try {
      const buffer = await fsp.readFile(path.join(cfg.repoDir, ...file.path.split('/')))
      checked += 1
      verifiedBytes += buffer.length
      if (shaValid && sha256(buffer) !== file.sha256) {
        issues.push({ path: file.rel, problem: 'payload checksum does not match the manifest' })
      }
      if (Number.isFinite(file.size) && buffer.length !== file.size) {
        issues.push({ path: file.rel, problem: `payload size ${buffer.length} does not match the recorded ${file.size}` })
      }
    } catch (error) {
      issues.push({ path: file.rel, problem: `payload missing or unreadable: ${messageOf(error)}` })
    }
  }
  // The plugin copy in bootstrap/ is what a new machine installs itself from, so
  // an incomplete or edited copy must fail verification too.
  if (typeof doc.bootstrapDigest === 'string' && doc.bootstrapDigest !== '') {
    const bootstrapDir = path.join(cfg.repoDir, 'bootstrap', 'dsh-data-sync')
    const actual = await bootstrapFingerprint(bootstrapDir)
    if (actual === '') {
      issues.push({ path: 'bootstrap/', problem: 'the repository carries no bootstrap copy of the plugin' })
    } else if (actual !== doc.bootstrapDigest) {
      issues.push({ path: 'bootstrap/', problem: 'the bootstrap copy differs from the fingerprint recorded in the manifest' })
    }
  }
  // Payload the manifest does not describe: a leftover from an interrupted write
  // or an edit, and exactly the file a pull would leave behind.
  const listed = new Set(files.filter((file) => file && typeof file.path === 'string').map((file) => file.path))
  for (const abs of await walkRegularFiles(path.join(cfg.repoDir, 'files'))) {
    const rel = posix(path.relative(cfg.repoDir, abs))
    if (!listed.has(rel)) issues.push({ path: rel, problem: 'payload in the repository is not listed in the manifest' })
  }
  const drift = (plan && Array.isArray(plan.actions) ? plan.actions : [])
    .filter((row) => row.action !== 'same')
    .map((row) => ({ path: row.path, action: row.action, target: row.target, size: row.size || 0, localSize: row.localSize || 0 }))
  return {
    ok: issues.length === 0,
    snapshotId: doc.snapshotId || '',
    createdAt: doc.createdAt || 0,
    checked,
    verifiedBytes,
    issues,
    drift,
  }
}

/* ----------------------------------------------------------------- applying */

export async function applyPull(cfg, manifest, mappings, planOverride) {
  const plan = planOverride && Array.isArray(planOverride.actions) ? planOverride : await planPull(cfg, manifest, mappings)
  const added = []
  const updated = []
  for (const action of plan.actions) {
    if (action.action === 'same') continue
    const entry = (manifest.files || []).find((row) => row.rel === action.path && row.source === action.source)
    if (!entry) continue
    const target = targetFor(cfg, entry, plan.workspaceMap)
    if (!target) continue
    const content = await readEntryContent(cfg, entry, mappings)
    try {
      await ensureDir(path.dirname(target))
      await fsp.writeFile(target, content)
    } catch (error) {
      throw fail('APPLY_FAILED', `writing ${target} failed: ${messageOf(error)}`)
    }
    if (action.action === 'add') added.push(target)
    else updated.push(target)
  }
  return { added, updated, skipped: plan.skipped, workspaceMap: plan.workspaceMap }
}

/* ------------------------------------------------------------------ backups */

export async function listBackups(cfg) {
  let entries = []
  try {
    entries = await fsp.readdir(cfg.backupDir, { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifest = await readJson(path.join(cfg.backupDir, entry.name, 'backup.json'), null)
    if (!manifest) continue
    rows.push({
      id: entry.name,
      at: manifest.at || 0,
      reason: manifest.reason || '',
      count: Array.isArray(manifest.files) ? manifest.files.length : 0,
      bytes: Number.isFinite(manifest.bytes) ? manifest.bytes : 0,
    })
  }
  return rows.sort((left, right) => right.at - left.at)
}

/**
 * Copy the current logical payload aside. `willCreate` names the absolute paths
 * a following pull is about to create, so a rollback can remove them again.
 */
export async function backupNow(cfg, options = {}) {
  const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'manual'
  const collected = await collectFiles({ ...cfg, sources: { config: true, memory: true, skills: true } })
  const id = `${stamp()}-${shortId()}`
  const dir = path.join(cfg.backupDir, id)
  const rows = []
  let bytes = 0
  for (const file of collected.files) {
    const row = { source: file.source, rel: file.rel, abs: file.abs, sha256: file.sha256, size: file.size }
    rows.push(row)
    bytes += file.size
    const target = path.join(dir, 'files', file.source, ...file.rel.split('/'))
    await ensureDir(path.dirname(target))
    await fsp.copyFile(file.abs, target)
  }
  const willCreate = Array.isArray(options.willCreate) ? options.willCreate.filter((row) => typeof row === 'string') : []
  await writeJsonAtomic(path.join(dir, 'backup.json'), {
    id,
    at: Date.now(),
    reason,
    bytes,
    files: rows,
    willCreate,
    paths: { dshHome: cfg.dshHome, profileDir: cfg.profileDir, memoryDir: cfg.memoryDir, workspaces: cfg.workspaceRoots },
  })
  await pruneBackups(cfg, Array.isArray(options.protect) ? options.protect : [])
  // The collector silently skips files that are too large or deny-listed; the
  // caller has to be able to show that a backup is incomplete instead of
  // trusting `count` alone.
  return { id, dir, count: rows.length, bytes, warnings: [...collected.warnings] }
}

/**
 * Back up exactly the files a pull is about to overwrite or create. A backup
 * built from the current-profile whitelist would miss a target outside it, and
 * the rollback of that pull would then be incomplete.
 */
export async function backupTargets(cfg, options = {}) {
  const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'pre-pull'
  const targets = Array.isArray(options.targets) ? options.targets : []
  const id = `${stamp()}-${shortId()}`
  const dir = path.join(cfg.backupDir, id)
  const rows = []
  let bytes = 0
  for (const row of targets) {
    const abs = path.resolve(String((row && (row.target || row.abs)) || ''))
    if (abs === '' || abs === path.resolve('.')) continue
    let stat = null
    try {
      stat = await fsp.stat(abs)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    let content = null
    try {
      content = await fsp.readFile(abs)
    } catch (error) {
      throw fail('BACKUP_READ', `the pre-pull backup could not read ${abs}: ${messageOf(error)}`)
    }
    const source = typeof row.source === 'string' && row.source !== '' ? row.source : 'config'
    const rel = typeof row.rel === 'string' && row.rel !== '' ? row.rel : path.basename(abs)
    const stored = path.join(dir, 'files', source, ...rel.split('/'))
    await ensureDir(path.dirname(stored))
    await fsp.writeFile(stored, content)
    rows.push({ source, rel, abs, sha256: sha256(content), size: content.length })
    bytes += content.length
  }
  const willCreate = Array.isArray(options.willCreate) ? options.willCreate.filter((row) => typeof row === 'string') : []
  await writeJsonAtomic(path.join(dir, 'backup.json'), {
    id,
    at: Date.now(),
    reason,
    bytes,
    files: rows,
    willCreate,
    paths: { dshHome: cfg.dshHome, profileDir: cfg.profileDir, memoryDir: cfg.memoryDir, workspaces: cfg.workspaceRoots },
  })
  await pruneBackups(cfg, Array.isArray(options.protect) ? options.protect : [])
  return { id, dir, count: rows.length, bytes }
}

/**
 * Keep the newest `keepSnapshots` backups, never deleting a protected id — a
 * rollback creates a safety backup, and pruning right after must not remove the
 * very backup it is about to restore from.
 */
export async function pruneBackups(cfg, protectedIds = []) {
  const protect = new Set(protectedIds.filter((value) => typeof value === 'string' && value !== ''))
  const rows = await listBackups(cfg)
  let kept = 0
  for (const row of rows) {
    if (protect.has(row.id)) continue
    if (kept < cfg.keepSnapshots) {
      kept += 1
      continue
    }
    await fsp.rm(path.join(cfg.backupDir, row.id), { recursive: true, force: true }).catch(() => {})
  }
}

export async function rollbackTo(cfg, backupId) {
  const id = String(backupId || '').trim()
  if (!id || id === '.' || id === '..' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw fail('BACKUP_ID_INVALID', 'a backup id is required')
  const dir = path.join(cfg.backupDir, id)
  const manifest = await readJson(path.join(dir, 'backup.json'), null)
  if (!manifest) throw fail('BACKUP_NOT_FOUND', `no backup named ${id} exists`)
  const safety = await backupNow(cfg, { reason: `pre-rollback:${id}`, protect: [id] })
  let restored = 0
  const skipped = []
  // Paths the backup actually holds bytes for. A path can appear in both `files`
  // and `willCreate` (the target appeared between planPull and backupTargets);
  // the sweep below must not delete what this loop just restored.
  const backedUp = new Set()
  for (const row of manifest.files || []) {
    const candidate = String((row && row.abs) || '')
    if (candidate !== '') backedUp.add(path.resolve(candidate))
  }
  for (const row of manifest.files || []) {
    const abs = String(row.abs || '')
    const allowed =
      pathInside(cfg.dshHome, abs) || pathInside(cfg.memoryDir, abs) || cfg.workspaceRoots.some((root) => pathInside(root.path, abs))
    if (!allowed) {
      skipped.push(abs)
      continue
    }
    const source = path.join(dir, 'files', row.source, ...String(row.rel || '').split('/'))
    try {
      const content = await fsp.readFile(source)
      // A backup directory can rot (sync tool, antivirus, a half copy). Writing
      // it back unchecked would replace the live file with damaged bytes and
      // still report success.
      if (typeof row.sha256 === 'string' && row.sha256 !== '' && sha256(content) !== row.sha256) {
        skipped.push(`${abs} (backup payload does not match its recorded checksum)`)
        continue
      }
      await ensureDir(path.dirname(abs))
      await fsp.writeFile(abs, content)
      restored += 1
    } catch (error) {
      skipped.push(`${abs} (${messageOf(error)})`)
    }
  }
  for (const abs of Array.isArray(manifest.willCreate) ? manifest.willCreate : []) {
    if (!pathInside(cfg.dshHome, abs) && !pathInside(cfg.memoryDir, abs) && !cfg.workspaceRoots.some((root) => pathInside(root.path, abs))) continue
    if (backedUp.has(path.resolve(String(abs)))) continue
    await fsp.rm(abs, { force: true }).catch(() => {})
  }
  return { restored, skipped, safetyBackupId: safety.id }
}

export const SNAPSHOT_SCHEMA = SCHEMA
export const SNAPSHOT_LIMIT = MAX_TOTAL_BYTES
export { posix }
