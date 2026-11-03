/**
 * DSH Data Sync — host service tests.
 *
 * Runs the real Host plugin (`plugin/index.js`) against a fake Cordis context:
 * the service it `provide`s is the same object the tools and the Remote
 * namespace call, so this exercises the whole Host half without a Harness.
 *
 *   node --test test/host.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { apply, inject, name, remoteContribution, autoBackupDecision, retentionRecord, AUTO_BACKUP_RETRY_MS } from '../index.js'
import { ensureDir } from '../lib/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP_ROOT = path.join(HERE, '..', '.tmp-test')
// Every fixture must be its own repository. Without a ceiling, a stray `git`
// command run in a `.tmp-test` fixture discovers the plugin repository that
// encloses it and operates on the real checkout instead (a probe once rewrote
// this repository's .git/config while the suite ran inside it).
process.env.GIT_CEILING_DIRECTORIES = TMP_ROOT

async function makeTemp(label) {
  const dir = path.join(TMP_ROOT, `host-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  await ensureDir(dir)
  return dir
}

async function write(file, text) {
  await ensureDir(path.dirname(file))
  await fsp.writeFile(file, text, 'utf8')
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/** A Cordis-shaped context that records what the plugin registers. */
function fakeContext() {
  const provided = new Map()
  const tools = []
  const sections = []
  const cleanups = []
  const ctx = {
    effect(fn) {
      const cleanup = fn()
      const run = () => {
        if (typeof cleanup === 'function') cleanup()
      }
      cleanups.push(run)
      return run
    },
    provide(namespace, service) {
      provided.set(namespace, service)
      return service
    },
    on() {
      return () => {}
    },
    get() {
      throw new Error('service not available in the fake context')
    },
    typert: { register(contribution) { return contribution } },
    systemPrompt: { section(section) { sections.push(section); return () => {} } },
    tools: { register(definition) { tools.push(definition); return () => {} } },
  }
  return { ctx, provided, tools, sections, cleanups }
}

/** Poll until `predicate` returns a truthy value (async work from the plugin). */
async function waitFor(predicate, timeoutMs = 120000, intervalMs = 200) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the plugin to finish its background work')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** A mounted service over a temp DSH home, with the fake context kept for cleanup. */
async function mountService(label, rawConfig) {
  const root = await makeTemp(label)
  const home = path.join(root, 'home')
  await ensureDir(home)
  const { ctx, provided, tools, cleanups } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data'), ...rawConfig })
  return { root, home, dataDir: path.join(root, 'data'), service: provided.get('dataSync'), tools, cleanups, ctx }
}

test('the plugin exposes its declared surface', () => {
  assert.equal(name, 'data-sync')
  assert.deepEqual(inject, ['tools', 'typert', 'systemPrompt'])
  assert.equal(remoteContribution.descriptors.length, 12)
  const methods = remoteContribution.descriptors.map((row) => row.method)
  assert.deepEqual(methods, [
    'status', 'saveConfig', 'preview', 'push', 'pullPlan', 'pull',
    'backup', 'backups', 'rollback', 'history', 'verify', 'init',
  ])
})

test('the host half registers nine tools and provides the service', () => {
  const { ctx, provided, tools } = fakeContext()
  apply(ctx, {})
  const service = provided.get('dataSync')
  assert.ok(service, 'the dataSync service is provided')
  assert.ok(service.typertRemote, 'the service carries its typertRemote binding')
  assert.deepEqual(tools.map((row) => row.name).sort(), [
    'data_sync_backup', 'data_sync_configure', 'data_sync_history', 'data_sync_init',
    'data_sync_pull', 'data_sync_push', 'data_sync_rollback', 'data_sync_status',
    'data_sync_verify',
  ])
})

test('push, plan, pull and rollback work through the service', async () => {
  const root = await makeTemp('service')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])

  await write(path.join(home, 'profiles', 'desktop', 'package.json'), '{"dependencies":{"x":"link:D:/old/x"}}')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memory, 'memories.json'), '{"entries":[{"text":"keep me"}]}')

  const { ctx, provided } = fakeContext()
  apply(ctx, {
    dshHome: home,
    profile: 'desktop',
    dataDir: path.join(root, 'data'),
    memoryDir: memory,
    repoUrl: bare,
    branch: 'main',
    pathMappings: [{ from: 'D:\\old', to: 'D:\\new' }],
  })
  const service = provided.get('dataSync')

  const initial = await service.status({})
  assert.equal(initial.configured, true)
  assert.equal(initial.tokenPresent, false)
  assert.equal(initial.sources.config, true)

  const preview = await service.preview({})
  assert.ok(preview.count >= 3)
  assert.equal(preview.secretFindings.length, 0)

  const dry = await service.push({ dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.pushed, false)
  assert.equal(dry.commit, '')

  const pushed = await service.push({ message: 'moving house' })
  assert.equal(pushed.pushed, true)
  assert.ok(pushed.commit.length >= 7)
  assert.ok(pushed.count >= 3)

  const again = await service.push({})
  assert.equal(again.upToDate, true, 'a second push with no changes is a no-op')

  const plan = await service.pullPlan({})
  assert.equal(plan.remoteSnapshotId, pushed.snapshotId)
  assert.ok(plan.actions.length >= 3)
  assert.ok(plan.actions.some((row) => row.action === 'same'), 'unchanged files are recognised')
  assert.equal(plan.actions.filter((row) => row.action === 'update').length, 1, 'only the file carrying the mapped path differs')
  const mapping = plan.mappings.find((row) => row.from === 'D:\\old')
  assert.ok(mapping, 'the recorded rule travels with the snapshot')

  const previewPull = await service.pull({})
  assert.equal(previewPull.applied, false)
  assert.equal(previewPull.updated, 1)
  assert.equal(previewPull.added, 0)

  const applied = await service.pull({ apply: true })
  assert.equal(applied.applied, true)
  assert.equal(applied.updated, 1)
  assert.ok(applied.backupId)
  const remapped = await fsp.readFile(path.join(home, 'profiles', 'desktop', 'package.json'), 'utf8')
  assert.match(remapped, /D:\/new\/x/, 'the service remapped the path it applied')

  const verified = await service.verify({ local: true })
  assert.equal(verified.ok, true)
  assert.equal(verified.snapshotId, pushed.snapshotId)
  assert.ok(verified.checked >= 3)
  assert.equal(verified.issues.length, 0)
  assert.equal(verified.drift.length, 0, 'after the pull this machine matches the snapshot')

  const history = await service.history({ limit: 5 })
  assert.ok(history.commits.length >= 1)
  assert.match(history.commits[0].message, /snapshot:/)

  const backup = await service.backup({})
  assert.ok(backup.backupId)
  const listed = await service.backups({})
  assert.ok(listed.backups.length >= 2, 'the pre-pull backup and the manual one are both kept')

  const rolled = await service.rollback({ id: backup.backupId })
  assert.equal(rolled.id, backup.backupId)
  assert.ok(rolled.restored >= 3)

  const remote = await service.status({ refreshRemote: true })
  assert.equal(remote.remote.error, '')
})

test('the secret screen stops a push through the service', async () => {
  const root = await makeTemp('secret')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  await write(path.join(home, 'settings.yaml'), 'apiKey: ghp_0123456789abcdefghijABCDEFGHIJ\n')
  await write(path.join(memory, 'memories.json'), '{"entries":[]}')

  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data'), memoryDir: memory, repoUrl: bare })
  const service = provided.get('dataSync')
  await assert.rejects(() => service.push({}), (error) => error.code === 'SECRETS_FOUND')
})

test('an empty selection is refused instead of wiping the remote', async () => {
  const root = await makeTemp('empty')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])

  const { ctx, provided } = fakeContext()
  apply(ctx, {
    dshHome: home,
    profile: 'desktop',
    dataDir: path.join(root, 'data'),
    memoryDir: memory,
    repoUrl: bare,
    sources: { config: false, memory: false, skills: false },
  })
  const service = provided.get('dataSync')
  await assert.rejects(() => service.push({}), (error) => error.code === 'EMPTY_SNAPSHOT')
})

test('an older snapshot can be applied by commit from the remote history', async () => {  const root = await makeTemp('older')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memory, 'memories.json'), '{"version":1}')

  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data'), memoryDir: memory, repoUrl: bare })
  const service = provided.get('dataSync')

  const first = await service.push({ message: 'v1' })
  assert.equal(first.pushed, true)
  await write(path.join(memory, 'memories.json'), '{"version":2}')
  const second = await service.push({ message: 'v2' })
  assert.equal(second.pushed, true)
  assert.notEqual(second.commit, first.commit)

  const plan = await service.pullPlan({ commit: first.commit })
  assert.equal(plan.remoteCommit, first.commit)
  assert.equal(plan.remoteSnapshotId, first.snapshotId)

  const applied = await service.pull({ apply: true, commit: first.commit })
  assert.equal(applied.applied, true)
  assert.equal(applied.updated, 1)
  const text = await fsp.readFile(path.join(memory, 'memories.json'), 'utf8')
  assert.match(text, /"version":1/)

  // A commit outside the branch history is refused instead of resetting to it.
  await assert.rejects(
    () => service.pull({ apply: true, commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }),
    (error) => error.code === 'COMMIT_NOT_FOUND' || error.code === 'COMMIT_UNREACHABLE',
  )
})

test('a linked bundle patch is scanned for the memory directory', async (t) => {
  const root = await makeTemp('memory-link')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const pkg = path.join(root, 'pkg', '@local', 'dsh-memory')
  await write(path.join(pkg, 'cordis.patch.yml'), `- id: memory\n  config:\n    storageDir: '${memory.replace(/\\/g, '/')}'\n`)
  await write(path.join(memory, 'memories.json'), '{"entries":[]}')
  await ensureDir(path.join(home, 'profiles', 'desktop', 'node_modules', '@local'))
  const link = path.join(home, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-memory')
  try {
    // `link:` installs are junctions on Windows and Dirent.isDirectory() is false
    // for them, which is exactly how this machine installs the memory plugin.
    await fsp.symlink(pkg, link, 'junction')
  } catch (error) {
    t.skip(`cannot create a junction here: ${error.message}`)
    return
  }
  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data') })
  const status = await provided.get('dataSync').status({})
  assert.equal(status.memoryDir, memory)
})

test('a stale saved memory directory is replaced by the detected one', async () => {
  const root = await makeTemp('memory-stale')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const dataDir = path.join(root, 'data')
  await ensureDir(memory)
  // The bundle patch knows the real store; an older save persisted the fallback.
  await write(
    path.join(home, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-memory', 'cordis.patch.yml'),
    `- id: memory\n  config:\n    storageDir: '${memory.replace(/\\/g, '/')}'\n`,
  )
  await write(path.join(memory, 'memories.json'), '{"entries":[]}')
  await write(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ memoryDir: path.join(home, 'storages', 'memory'), profile: 'desktop' }),
  )

  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir })
  const service = provided.get('dataSync')
  const status = await service.status({})
  assert.equal(status.memoryDir, memory)

  // Clearing the field means "detect again", not "keep the old value".
  const cleared = await service.saveConfig({ memoryDir: '' })
  assert.equal(cleared.memoryDir, memory)
})

test('a second machine pulls the newest pushed snapshot, or an older one by commit', async () => {
  const root = await makeTemp('second-machine')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  const homeA = path.join(root, 'homeA')
  const memoryA = path.join(root, 'memoryA')
  await write(path.join(homeA, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memoryA, 'memories.json'), '{"version":1}')

  const a = fakeContext()
  apply(a.ctx, {
    dshHome: homeA,
    profile: 'desktop',
    dataDir: path.join(root, 'dataA'),
    memoryDir: memoryA,
    repoUrl: bare,
    remoteRetention: { enabled: true, days: 3 },
  })
  const sa = a.provided.get('dataSync')
  const first = await sa.push({ message: 'yesterday' })
  assert.equal(first.pushed, true)
  await write(path.join(memoryA, 'memories.json'), '{"version":2}')
  const second = await sa.push({ message: 'today' })
  assert.equal(second.pushed, true)
  assert.ok(!second.warnings.some((row) => row.includes('retention failed')))
  const statusA = await sa.status({})
  assert.equal(statusA.remoteRetention.enabled, true)
  assert.equal(statusA.remoteRetention.days, 3)

  // A fresh machine with no repository: pull without naming a version means "the
  // newest pushed snapshot" (today's), and the mapping relocates the memory store.
  const homeB = path.join(root, 'homeB')
  const memoryB = path.join(root, 'memoryB')
  await ensureDir(homeB)
  const b = fakeContext()
  apply(b.ctx, { dshHome: homeB, profile: 'desktop', dataDir: path.join(root, 'dataB'), memoryDir: memoryB, repoUrl: bare })
  const sb = b.provided.get('dataSync')
  const applied = await sb.pull({ apply: true })
  assert.equal(applied.applied, true)
  const latest = JSON.parse(await fsp.readFile(path.join(memoryB, 'memories.json'), 'utf8'))
  assert.equal(latest.version, 2)

  const history = await sb.history({})
  assert.ok(history.commits.length >= 2)
  const ids = history.commits.map((row) => row.snapshotId)
  assert.ok(ids.includes(first.snapshotId), 'yesterday\ns snapshot is listed')
  assert.ok(ids.includes(second.snapshotId), 'today\ns snapshot is listed')

  // Yesterday's version is still reachable by commit.
  const older = await sb.pull({ apply: true, commit: first.commit })
  assert.equal(older.applied, true)
  const restored = JSON.parse(await fsp.readFile(path.join(memoryB, 'memories.json'), 'utf8'))
  assert.equal(restored.version, 1)
})

test('the memory directory is detected from an installed bundle patch', async () => {
  const root = await makeTemp('memory-detect')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  // The profile patch has no storageDir; the installed memory bundle does, which
  // is how the real installation stores it.
  await write(path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: memory\n')
  await write(
    path.join(home, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-memory', 'cordis.patch.yml'),
    `- id: memory\n  config:\n    storageDir: '${memory.replace(/\\/g, '/')}'\n`,
  )
  await write(path.join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'profile', dependencies: { '@local/dsh-data-sync': 'link:.' } }))
  await write(path.join(memory, 'memories.json'), '{"entries":[]}')
  await write(path.join(memory, 'MEMORY.md'), '# Memory\n')

  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data'), repoUrl: bare })
  const service = provided.get('dataSync')
  const status = await service.status({})
  assert.equal(status.memoryDir, memory)
  const preview = await service.preview({})
  assert.ok(preview.bySource.memory >= 2, 'both memory files must be collected')
  const pushed = await service.push({})
  assert.equal(pushed.pushed, true)
  assert.ok(!pushed.warnings.some((row) => row.includes('no memory file was found')), 'no false empty-memory warning')
})

/* ---------------------------------------------------------------------------
 * Regression tests for the audit findings (H02/H03/H04/H05/H06/H08/H09/H10/
 * H11/H13/A3/A4/A6/B3/B4). They are intentionally cheap: everything that does
 * not need a clone asserts on config/state files and the pure decision helpers,
 * so the suite stays usable on a slow machine.
 * ------------------------------------------------------------------------ */

function gitEnv(cwd, args, env) {
  const result = spawnSync('git', ['-c', 'user.name=seed', '-c', 'user.email=seed@localhost', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

/** Plant a snapshot commit dated 2020 so the retention window can prune it. */
async function seedOldSnapshot(seed, n, env) {
  const manifest = { schema: 'dsh-data-sync/1', snapshotId: `20200101-00000${n}-old000${n}`, digest: `old${n}`, files: [], stats: { count: 0, bytes: 0 } }
  await write(path.join(seed, 'manifest.json'), JSON.stringify(manifest))
  gitEnv(seed, ['add', '-A'], env)
  gitEnv(seed, ['commit', '-q', '-m', `snapshot: 20200101-00000${n}-old000${n} — planted`], env)
}

test('H06: remoteRetention.keepLast is saved, survives reload, and is never reset by a bare save', async () => {
  const { root, home, dataDir, service } = await mountService('keeplast', {})
  const saved = await service.saveConfig({ remoteRetention: { enabled: true, days: 3, keepLast: 20 } })
  assert.equal(saved.remoteRetention.keepLast, 20)
  const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'))
  assert.equal(onDisk.remoteRetention.keepLast, 20, 'keepLast is written, not dropped from config.json')

  // A Save that does not mention retention must not revert it.
  const bare = await service.saveConfig({})
  assert.equal(bare.remoteRetention.keepLast, 20)

  // A relaunch re-reads the same config.json: the value survives.
  const again = fakeContext()
  apply(again.ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data') })
  const status = await again.provided.get('dataSync').status({})
  assert.equal(status.remoteRetention.keepLast, 20)
})

test('H02: a patch storageDir wins over DSH_MEMORY_DIR, and the env var is only the fallback', async () => {
  const previous = process.env.DSH_MEMORY_DIR
  try {
    const root = await makeTemp('memory-priority')
    const home = path.join(root, 'home')
    const fromPatch = path.join(root, 'store-patch')
    const fromEnv = path.join(root, 'store-env')
    await write(path.join(home, 'cordis.patch.yml'), `- id: memory\n  config:\n    storageDir: '${fromPatch.replace(/\\/g, '/')}'\n`)
    await write(path.join(fromPatch, 'memories.json'), '{"store":"patch"}')
    await write(path.join(fromEnv, 'memories.json'), '{"store":"env"}')
    process.env.DSH_MEMORY_DIR = fromEnv

    const patchCase = fakeContext()
    apply(patchCase.ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'dataA') })
    const withPatch = await patchCase.provided.get('dataSync').status({})
    assert.equal(withPatch.memoryDir, fromPatch, 'the memory plugin itself lets storageDir beat the env var')

    const bareHome = path.join(root, 'home2')
    await ensureDir(bareHome)
    const envCase = fakeContext()
    apply(envCase.ctx, { dshHome: bareHome, profile: 'desktop', dataDir: path.join(root, 'dataB') })
    const withEnv = await envCase.provided.get('dataSync').status({})
    assert.equal(withEnv.memoryDir, path.resolve(fromEnv), 'without any patch the env var is the fallback')
  } finally {
    if (previous === undefined) delete process.env.DSH_MEMORY_DIR
    else process.env.DSH_MEMORY_DIR = previous
  }
})

test('H02: several existing memory candidates are reported instead of silently picked', async () => {
  const root = await makeTemp('memory-ambiguous')
  const home = path.join(root, 'home')
  const homePatchStore = path.join(root, 'store-home-patch')
  const bundleStore = path.join(root, 'store-bundle')
  await write(path.join(home, 'cordis.patch.yml'), `- id: memory\n  config:\n    storageDir: '${homePatchStore.replace(/\\/g, '/')}'\n`)
  await write(
    path.join(home, 'profiles', 'desktop', 'node_modules', '@local', 'dsh-memory', 'cordis.patch.yml'),
    `- id: memory\n  config:\n    storageDir: '${bundleStore.replace(/\\/g, '/')}'\n`,
  )
  await write(path.join(homePatchStore, 'memories.json'), '{"store":"home"}')
  await write(path.join(bundleStore, 'memories.json'), '{"store":"bundle"}')

  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir: path.join(root, 'data') })
  const status = await provided.get('dataSync').status({})
  assert.equal(status.memoryDir, homePatchStore, 'the documented precedence decides')
  const warning = status.warnings.find((row) => row.includes('several memory directories'))
  assert.ok(warning, 'the ambiguity is a warning, not a silent choice')
  assert.ok(warning.includes(bundleStore), 'the ignored candidate is named')
})

test('H03: an ambiguous profile is surfaced and never persisted as a fact', async () => {
  const previous = process.env.DSH_PROFILE
  try {
    delete process.env.DSH_PROFILE
    const root = await makeTemp('profile-ambiguous')
    const home = path.join(root, 'home')
    const dataDir = path.join(root, 'data')
    const dep = JSON.stringify({ dependencies: { '@local/dsh-data-sync': 'link:x' } })
    await write(path.join(home, 'profiles', 'alpha', 'package.json'), dep)
    await write(path.join(home, 'profiles', 'beta', 'package.json'), dep)
    const { ctx, provided } = fakeContext()
    apply(ctx, { dshHome: home, dataDir })
    const service = provided.get('dataSync')
    const status = await service.status({})
    assert.equal(status.profileConfirmed, false, 'a fallback profile is not a confirmed profile')
    assert.ok(status.warnings.some((row) => row.includes('cannot tell which profile')), 'the ambiguity is visible in status.warnings')

    await service.saveConfig({})
    const config = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.ok(!('profile' in config), 'the guessed profile is not silently persisted by a Save')
  } finally {
    if (previous !== undefined) process.env.DSH_PROFILE = previous
  }
})

test('H09: a corrupt config.json is kept aside, reported, and replaced only by an explicit save', async () => {
  const root = await makeTemp('config-corrupt')
  const home = path.join(root, 'home')
  const dataDir = path.join(root, 'data')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(dataDir, 'config.json'), '{"repoUrl": "https://example.com/x.git", oops')
  const { ctx, provided } = fakeContext()
  apply(ctx, { dshHome: home, profile: 'desktop', dataDir })
  const service = provided.get('dataSync')

  const status = await service.status({})
  assert.ok(status.warnings.some((row) => row.includes('not valid JSON')), 'the corruption is reported')
  const files = await fsp.readdir(dataDir)
  assert.ok(files.some((name) => name.startsWith('config.json.corrupt-')), 'the damaged file is preserved for inspection')

  await service.saveConfig({})
  const config = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'))
  assert.equal(typeof config, 'object')
  assert.ok('sources' in config, 'a fresh configuration file was written')
})

test('H04/H05/B4: the scheduler and retention decisions are explicit and testable', () => {
  const cfg = {
    repoUrl: 'https://example.com/x.git',
    autoBackup: { enabled: true, intervalHours: 24 },
    remoteRetention: { enabled: true, days: 3, keepLast: 10 },
  }
  const t0 = 1_700_000_000_000
  assert.equal(autoBackupDecision({}, { ...cfg, autoBackup: { enabled: false } }, t0).run, false)
  assert.equal(autoBackupDecision({}, cfg, t0).run, true, 'first run happens immediately')
  assert.equal(autoBackupDecision({ autoBackup: { lastRunAt: t0 } }, cfg, t0 + 24 * 3600 * 1000 - 1).run, false)
  assert.equal(autoBackupDecision({ autoBackup: { lastRunAt: t0 } }, cfg, t0 + 24 * 3600 * 1000).run, true)

  // H04: a failed run retries after the short backoff, not after a whole interval.
  const failed = { autoBackup: { lastRunAt: t0, lastError: 'boom', lastErrorAt: t0 } }
  assert.equal(autoBackupDecision(failed, cfg, t0 + 60 * 1000).run, false)
  assert.equal(autoBackupDecision(failed, cfg, t0 + AUTO_BACKUP_RETRY_MS).run, true)

  // H05: a future lastRunAt is a broken clock, not a permanent pause.
  const future = { autoBackup: { lastRunAt: t0 + 7 * 24 * 3600 * 1000 } }
  const clock = autoBackupDecision(future, cfg, t0)
  assert.equal(clock.run, true)
  assert.equal(clock.reason, 'clock')
  assert.ok(clock.nextAt <= t0, 'nextAt is not a date in the far future')
  assert.equal(autoBackupDecision({ autoBackup: { lastRunAt: t0 + 30 * 1000 } }, cfg, t0).run, false, 'small skew is tolerated')

  // B4: a failed prune must not create the ten-minute debounce record.
  assert.equal(retentionRecord({ pruned: 0, kept: 3, error: 'boom' }, cfg, t0), null)
  assert.deepEqual(
    retentionRecord({ pruned: 2, kept: 3, head: 'abc', error: '' }, cfg, t0),
    { at: t0, pruned: 2, kept: 3, days: 3, keepLast: 10, head: 'abc' },
  )
})

test('H11: a non-string commit is refused by pullPlan, pull and verify before any repository work', async () => {
  const { service } = await mountService('commit-type', {})
  for (const method of ['pullPlan', 'pull', 'verify']) {
    await assert.rejects(() => service[method]({ commit: 42 }), (error) => error.code === 'INVALID_ARGUMENT')
    await assert.rejects(() => service[method]({ commit: '   ' }), (error) => error.code === 'INVALID_ARGUMENT')
  }
  // An empty string keeps meaning "the branch head": it gets past the argument
  // check and fails on the missing repository instead.
  await assert.rejects(() => service.pull({ commit: '' }), (error) => error.code === 'NO_REPO')
})

test('A4: the tool handlers whitelist and clamp their arguments', async () => {
  const { dataDir, service, tools } = await mountService('tool-args', {})
  const byName = new Map(tools.map((row) => [row.name, row]))

  const status = await byName.get('data_sync_status').execute({ bogus: 1, refreshRemote: false })
  assert.equal(status.configured, false, 'unknown keys are dropped and the call still runs')

  await assert.rejects(() => byName.get('data_sync_pull').execute({ apply: 'yes' }), (error) => error.code === 'INVALID_ARGUMENT')
  await assert.rejects(() => byName.get('data_sync_verify').execute({ commit: 42 }), (error) => error.code === 'INVALID_ARGUMENT')
  await assert.rejects(() => byName.get('data_sync_rollback').execute({ id: 42 }), (error) => error.code === 'INVALID_ARGUMENT')

  await byName.get('data_sync_configure').execute({
    bogus: 1,
    sources: { config: 'yes', skills: false },
    pathMappings: [{ from: '', to: 'X' }, { from: 'A', to: 'B' }],
    keepSnapshots: 9999,
    remoteRetention: { keepLast: 20 },
  })
  const config = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'))
  assert.ok(!('bogus' in config), 'unknown keys never reach config.json')
  assert.equal(config.sources.config, true, 'a wrong-typed source switch is dropped, not coerced')
  assert.equal(config.sources.skills, false)
  assert.deepEqual(config.pathMappings, [{ from: 'A', to: 'B' }], 'a from-less mapping row is ignored')
  assert.equal(config.keepSnapshots, 99, 'keepSnapshots is clamped to the schema range')
  assert.equal(config.remoteRetention.keepLast, 20)
  assert.ok(service)
})

test('A3/H01/H10/H13: one connect saves once, history reports a failed fetch, a pruned commit says so', async () => {
  const { root, home, dataDir, service } = await mountService('history-errors', {})
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')

  await service.saveConfig({ repoUrl: bare, branch: 'main' })
  await service.init({ repoUrl: bare, branch: 'main' })
  const logText = await fsp.readFile(path.join(dataDir, 'sync.log'), 'utf8')
  assert.equal((logText.match(/config saved/g) || []).length, 1, 'init does not repeat the save the client just made')

  const pushed = await service.push({})
  const fresh = await service.history({})
  assert.equal(fresh.error, '')
  assert.equal(fresh.stale, false)
  assert.ok(fresh.commits.some((row) => row.snapshotId === pushed.snapshotId))

  // The remote disappears: the local history is still returned, but it no longer
  // pretends to be the remote history (H01).
  const parked = `${bare}.off`
  await fsp.rename(bare, parked)
  const stale = await service.history({})
  assert.notEqual(stale.error, '')
  assert.equal(stale.stale, true)
  assert.ok(Array.isArray(stale.commits) && stale.commits.length >= 1, 'readable local commits are still listed')
  await fsp.rename(parked, bare)

  // H10: a commit the branch no longer has names the retention policy.
  await assert.rejects(
    () => service.pull({ apply: false, commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }),
    (error) => error.code === 'COMMIT_NOT_FOUND' && /data_sync_history/.test(error.message),
  )
})

test('A6: an unloaded plugin does not write from a late automatic backup', async () => {
  const root = await makeTemp('disposed')
  const home = path.join(root, 'home')
  const dataDir = path.join(root, 'data')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const { ctx, cleanups } = fakeContext()
  apply(ctx, {
    dshHome: home,
    profile: 'desktop',
    dataDir,
    repoUrl: path.join(root, 'missing-remote.git'),
    autoBackup: { enabled: true, intervalHours: 24 },
  })
  for (const cleanup of cleanups.reverse()) cleanup()
  await new Promise((resolve) => setTimeout(resolve, 800))
  assert.equal(await fsp.stat(path.join(dataDir, 'state.json')).catch(() => null), null, 'no state is written after dispose')
  assert.equal(await fsp.stat(path.join(dataDir, 'sync.log')).catch(() => null), null, 'no log line is written after dispose')
})

test('H08: an automatic backup logs the push warnings and records only a successful run', async () => {
  const root = await makeTemp('auto-warnings')
  const home = path.join(root, 'home')
  const dataDir = path.join(root, 'data')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const { ctx } = fakeContext()
  apply(ctx, {
    dshHome: home,
    profile: 'desktop',
    dataDir,
    memoryDir: path.join(root, 'memory-never-created'),
    repoUrl: bare,
    autoBackup: { enabled: true, intervalHours: 24 },
    remoteRetention: { enabled: false },
  })

  const logFile = path.join(dataDir, 'sync.log')
  const stateFile = path.join(dataDir, 'state.json')
  // The log line is written before the state patch, so wait for the state too:
  // reading it as soon as the log appears raced the scheduler (test bug, not a
  // plugin bug).
  const text = await waitFor(async () => {
    const current = await fsp.readFile(logFile, 'utf8').catch(() => '')
    if (current.includes('automatic backup failed')) return current
    const state = await fsp.readFile(stateFile, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null)
    if (!state || !(state.autoBackup && state.autoBackup.lastRunAt > 0)) return ''
    return current.includes('automatic backup:') ? current : ''
  })
  assert.doesNotMatch(text, /automatic backup failed/, 'the automatic backup should have succeeded')
  assert.match(text, /automatic backup: .*memory/i, 'the missing memory store is logged, not swallowed')
  const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert.ok(state.autoBackup.lastRunAt > 0, 'a successful run advances lastRunAt')
  assert.equal(state.autoBackup.lastError, '')
})

test('B3: after retention prunes, the recorded head is the rewritten commit that still exists', async () => {
  const root = await makeTemp('prune-head')
  const bare = path.join(root, 'remote.git')
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q'])
  const seed = path.join(root, 'seed')
  await ensureDir(seed)
  git(seed, ['init', '-q', '-b', 'main'])
  const oldDate = {
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
  }
  await seedOldSnapshot(seed, 1, oldDate)
  await seedOldSnapshot(seed, 2, oldDate)
  git(seed, ['remote', 'add', 'origin', bare])
  git(seed, ['push', '-q', 'origin', 'main'])

  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const dataDir = path.join(root, 'data')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memory, 'memories.json'), '{"v":1}')
  const { ctx, provided } = fakeContext()
  apply(ctx, {
    dshHome: home,
    profile: 'desktop',
    dataDir,
    memoryDir: memory,
    repoUrl: bare,
    autoBackup: { enabled: false },
    remoteRetention: { enabled: true, days: 1, keepLast: 1 },
  })
  const service = provided.get('dataSync')
  const pushed = await service.push({})
  assert.ok(pushed.warnings.some((row) => row.includes('remote retention: removed')), 'the planted snapshots were pruned')

  const state = JSON.parse(await fsp.readFile(path.join(dataDir, 'state.json'), 'utf8'))
  const remoteHead = git(bare, ['rev-parse', 'main'])
  assert.equal(pushed.commit, remoteHead, 'the push result names the commit the rewritten branch has')
  assert.equal(state.lastPush.commit, remoteHead, 'lastPush is corrected after the prune')
  assert.equal(state.remote.headCommit, remoteHead, 'the cached remote head is corrected after the prune')
  git(bare, ['cat-file', '-e', `${state.lastPush.commit}^{commit}`])
})
