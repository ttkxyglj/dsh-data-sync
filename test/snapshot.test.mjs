/**
 * DSH Data Sync — snapshot / collector regression tests.
 *
 * Every case here is a bug that was found by auditing the snapshot layer against
 * real machines (git autocrlf defaults, live files changing during a push,
 * hand-edited or truncated manifests, damaged backups). Run with the bundled node:
 *
 *   node --test test/snapshot.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  applyPull,
  backupNow,
  backupTargets,
  bootstrapDigest,
  buildManifest,
  planPull,
  rollbackTo,
  verifySnapshot,
  writeSnapshotTree,
} from '../lib/snapshot.js'
import { collectFiles, scanForSecrets } from '../lib/collect.js'
import { ensureDir, readJson, resolveConfig, sha256 } from '../lib/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP_ROOT = path.join(HERE, '..', '.tmp-test')
// Every fixture must be its own repository. Without a ceiling, a stray `git`
// command run in a `.tmp-test` fixture discovers the plugin repository that
// encloses it and operates on the real checkout instead (a probe once rewrote
// this repository's .git/config while the suite ran inside it).
process.env.GIT_CEILING_DIRECTORIES = TMP_ROOT

async function makeTemp(name) {
  const dir = path.join(TMP_ROOT, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  await ensureDir(dir)
  return dir
}

async function write(file, text) {
  await ensureDir(path.dirname(file))
  await fsp.writeFile(file, text, 'utf8')
}

/** A complete, healthy snapshot written exactly the way service.push() does it. */
async function makeSnapshot(name, extraFiles = {}) {
  const root = await makeTemp(name)
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const files = {
    'settings.yaml': 'theme: light\n',
    'profiles/desktop/package.json': '{"name":"profile"}\n',
    ...extraFiles,
  }
  for (const [rel, text] of Object.entries(files)) await write(path.join(home, rel), text)
  await write(path.join(memory, 'memories.json'), '{"entries":[]}\n')
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })
  const collected = await collectFiles(cfg)
  const manifest = buildManifest(cfg, collected, '20261103-000000-aaaaaa', { bootstrapDigest: await bootstrapDigest() })
  const warnings = await writeSnapshotTree(cfg, manifest, collected)
  return { root, home, memory, cfg, collected, manifest, warnings }
}

async function scan(name, text) {
  const dir = path.join(TMP_ROOT, 'scan-fixtures')
  const file = path.join(dir, name)
  await write(file, text)
  const stat = await fsp.stat(file)
  return scanForSecrets([{ rel: name, abs: file, size: stat.size }])
}

/* ------------------------------------------------------------ SNAP-01 / 02 */

test('a snapshot carries a .gitattributes that pins the payload line endings', async () => {
  const { cfg, manifest, collected } = await makeSnapshot('attrs')
  const attrs = path.join(cfg.repoDir, '.gitattributes')
  const text = await fsp.readFile(attrs, 'utf8')
  assert.match(text, /^files\/\*\* -text$/m, 'payload must not be converted on checkout')
  assert.match(text, /^bootstrap\/\*\* -text$/m, 'the plugin copy must stay byte-exact too')
  assert.ok(!manifest.files.some((row) => row.path === '.gitattributes'), 'the attributes file is configuration, not payload')

  // A later push rewrites the payload; the attributes file has to survive it.
  const again = await writeSnapshotTree(cfg, manifest, collected)
  assert.deepEqual(again.filter((row) => row.includes('.gitattributes')), [])
  assert.equal(await fsp.readFile(attrs, 'utf8'), text)
  // The attributes file is neither payload nor bootstrap content: verification
  // must not treat it as a stray file or a bootstrap mismatch.
  assert.equal((await verifySnapshot(cfg, manifest, [], null)).ok, true)
})

test('the generated BOOTSTRAP.md makes the new machine review path rewrites', async () => {
  const plain = await makeSnapshot('bootstrap-plain')
  const plainDoc = await fsp.readFile(path.join(plain.cfg.repoDir, 'BOOTSTRAP.md'), 'utf8')
  assert.match(plainDoc, /Path rewrites/)
  assert.match(plainDoc, /records no path mappings/)
  assert.match(plainDoc, /failOnStartupError/, 'the doc explains why a stale path breaks the profile')
  assert.match(plainDoc, /link:D:\//, 'the doc warns about the restored package.json link: entries')
  assert.match(plainDoc, /bash .*install\.sh/, 'the install script may not be executable after a clone')

  const root = await makeTemp('bootstrap-mapped')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memory, 'memories.json'), '{"entries":[]}\n')
  const cfg = resolveConfig({
    dshHome: home,
    dataDir: path.join(root, 'data'),
    memoryDir: memory,
    profile: 'desktop',
    pathMappings: [{ from: 'D:\\DevTools', to: 'E:\\DevTools' }],
  })
  const collected = await collectFiles(cfg)
  const manifest = buildManifest(cfg, collected, '20261103-000000-mapped', { bootstrapDigest: await bootstrapDigest() })
  await writeSnapshotTree(cfg, manifest, collected)
  const mappedDoc = await fsp.readFile(path.join(cfg.repoDir, 'BOOTSTRAP.md'), 'utf8')
  assert.match(mappedDoc, /Path on `/, 'recorded rules are listed as a table')
  assert.ok(mappedDoc.includes('D:\\DevTools'), mappedDoc.slice(0, 400))
  assert.ok(mappedDoc.includes('E:\\DevTools'))
})

test('a file that changes after collection is recorded with the bytes that were written', async () => {
  const root = await makeTemp('toctou')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(path.join(memory, 'memories.json'), '{"entries":["one"]}\n')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })

  const collected = await collectFiles(cfg)
  const manifest = buildManifest(cfg, collected, '20261103-000000-toctou', { bootstrapDigest: await bootstrapDigest() })
  // the live host keeps writing while the snapshot is being assembled
  await write(path.join(memory, 'memories.json'), '{"entries":["one","two"]}\n')
  const warnings = await writeSnapshotTree(cfg, manifest, collected)
  assert.ok(warnings.some((row) => row.includes('changed while collecting')), 'the change has to be reported, not hidden')

  const payload = await fsp.readFile(path.join(cfg.repoDir, 'files', 'memory', 'memories.json'))
  const entry = manifest.files.find((row) => row.rel === 'memories.json')
  assert.equal(entry.sha256, sha256(payload), 'the manifest describes the bytes in the repository, not the stale hash')
  assert.equal(entry.size, payload.length)
  const rows = manifest.files.map((row) => `${row.source}:${row.rel}:${row.sha256}`).sort().join('\n')
  assert.equal(manifest.digest, sha256(Buffer.from(rows, 'utf8')), 'the digest is recomputed from the written entries')
  assert.equal(manifest.stats.count, manifest.files.length)
  assert.equal(manifest.stats.bytes, manifest.files.reduce((sum, row) => sum + row.size, 0))

  const report = await verifySnapshot(cfg, manifest, [], null)
  assert.equal(report.ok, true, `the just-written snapshot must verify (${JSON.stringify(report.issues)})`)
})

/* ----------------------------------------------------------------- SNAP-03 */

test('verify refuses a manifest that describes nothing', async () => {
  const { cfg } = await makeSnapshot('verify-empty')
  const report = await verifySnapshot(cfg, {}, [], null)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some((row) => row.path === 'manifest.json' && /lists no files/.test(row.problem)))
  assert.ok(report.issues.some((row) => row.path === 'manifest.json' && /no payload digest/.test(row.problem)))

  const emptied = await verifySnapshot(cfg, { schema: 'dsh-data-sync/1', files: [], digest: '' }, [], null)
  assert.equal(emptied.ok, false)
  assert.equal(emptied.checked, 0)
})

test('verify refuses entries whose checksum and size were blanked', async () => {
  const { cfg, manifest } = await makeSnapshot('verify-blanked')
  const gutted = {
    ...manifest,
    files: manifest.files.map((row, index) => (index === 0 ? { ...row, sha256: '', size: undefined } : row)),
  }
  const report = await verifySnapshot(cfg, gutted, [], null)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some((row) => /no valid sha256/.test(row.problem)))
  assert.ok(report.issues.some((row) => /no size/.test(row.problem)))
})

test('verify refuses an incomplete bootstrap copy', async () => {
  const { cfg, manifest } = await makeSnapshot('verify-bootstrap')
  assert.equal((await verifySnapshot(cfg, manifest, [], null)).ok, true)
  await fsp.rm(path.join(cfg.repoDir, 'bootstrap', 'dsh-data-sync', 'index.js'))
  const report = await verifySnapshot(cfg, manifest, [], null)
  assert.equal(report.ok, false)
  assert.ok(report.issues.some((row) => row.path === 'bootstrap/' && /differs/.test(row.problem)))
})

test('verify refuses payload the manifest does not list', async () => {
  const { cfg, manifest } = await makeSnapshot('verify-extra')
  await write(path.join(cfg.repoDir, 'files', 'config', 'leftover.yaml'), 'stray: true\n')
  const report = await verifySnapshot(cfg, manifest, [], null)
  assert.equal(report.ok, false)
  assert.ok(
    report.issues.some((row) => row.path === 'files/config/leftover.yaml' && /not listed/.test(row.problem)),
    JSON.stringify(report.issues),
  )
})

/* ----------------------------------------------------------------- SNAP-04 */

test('planPull refuses paths the collector deny-lists', async () => {
  const { cfg } = await makeSnapshot('plan-deny', { 'settings.yaml': 'theme: light\n' })
  const entry = (rel) => ({
    path: `files/config/${rel}`,
    source: 'config',
    rel,
    sha256: 'a'.repeat(64),
    size: 1,
  })
  const manifest = {
    schema: 'dsh-data-sync/1',
    snapshotId: 's',
    digest: 'd',
    profile: 'desktop',
    paths: { dshHome: cfg.dshHome, memoryDir: cfg.memoryDir },
    files: [entry('.credentials.yaml'), entry('profiles/desktop/id_rsa'), entry('sync.log')],
  }
  const plan = await planPull(cfg, manifest, [])
  assert.equal(plan.actions.length, 0)
  assert.equal(plan.skipped.length, 3)
  assert.ok(plan.skipped.every((row) => /deny-list/.test(row.reason)), JSON.stringify(plan.skipped))

  const applied = await applyPull(cfg, manifest, [], plan)
  assert.equal(applied.added.length, 0)
  await assert.rejects(fsp.stat(path.join(cfg.dshHome, '.credentials.yaml')))
  await assert.rejects(fsp.stat(path.join(cfg.dshHome, 'profiles', 'desktop', 'id_rsa')))
})

test('planPull refuses names Windows cannot represent faithfully', async () => {
  const { cfg } = await makeSnapshot('plan-unsafe')
  const entry = (rel) => ({ path: `files/config/${rel}`, source: 'config', rel, sha256: 'a'.repeat(64), size: 1 })
  const manifest = {
    schema: 'dsh-data-sync/1',
    snapshotId: 's',
    digest: 'd',
    profile: 'desktop',
    paths: { dshHome: cfg.dshHome, memoryDir: cfg.memoryDir },
    files: [entry('foo:bar.yaml'), entry('name. '), entry('CON.txt')],
  }
  const plan = await planPull(cfg, manifest, [])
  assert.equal(plan.actions.length, 0)
  assert.equal(plan.skipped.length, 3)
  assert.ok(plan.skipped.some((row) => /alternate data stream/.test(row.reason)))
  assert.ok(plan.skipped.some((row) => /ends with a dot or a space/.test(row.reason)))
  assert.ok(plan.skipped.some((row) => /reserved device name/.test(row.reason)))
})

/* ----------------------------------------------------------------- SNAP-05 */

test('collector reports a file over the per-file limit instead of dropping it silently', async () => {
  const root = await makeTemp('collect-big-file')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const big = path.join(home, 'skills', 'huge', 'data.bin')
  await ensureDir(path.dirname(big))
  await fsp.writeFile(big, Buffer.alloc(5 * 1024 * 1024, 1))
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })
  const collected = await collectFiles(cfg)
  assert.ok(
    collected.warnings.some((row) => row.includes('5.0 MiB exceeds')),
    JSON.stringify(collected.warnings),
  )
  assert.ok(!collected.files.some((row) => row.rel.endsWith('data.bin')))
})

test('collector fails loudly when the selection passes the total limit', async () => {
  const root = await makeTemp('collect-total-limit')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(path.join(memory, 'memories.json'), '{"entries":[]}\n')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const bulk = path.join(home, 'skills', 'bulk')
  await ensureDir(bulk)
  try {
    // 25 files of exactly MAX_FILE_BYTES: sparse, so creating them is cheap, and
    // the 25th crosses MAX_TOTAL_BYTES.
    for (let index = 0; index < 25; index += 1) {
      const file = path.join(bulk, `f${String(index).padStart(2, '0')}.bin`)
      await fsp.writeFile(file, '')
      await fsp.truncate(file, 4 * 1024 * 1024)
    }
    const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })
    await assert.rejects(
      () => collectFiles(cfg),
      (error) => error.code === 'SNAPSHOT_TOO_LARGE',
      'the 96 MiB limit has to abort the snapshot instead of truncating it',
    )
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

/* ----------------------------------------------------------------- SNAP-06 */

test('rollback refuses a backup whose stored payload no longer matches', async () => {
  const root = await makeTemp('rollback-checksum')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const live = path.join(memory, 'memories.json')
  await write(live, '{"entries":["precious"]}\n')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })

  const backup = await backupNow(cfg, { reason: 'manual' })
  const stored = path.join(backup.dir, 'files', 'memory', 'memories.json')
  await fsp.writeFile(stored, '{"entries":["CORRUPTED"]}\n') // rot / partial copy
  await write(live, '{"entries":["live"]}\n')

  const rolled = await rollbackTo(cfg, backup.id)
  assert.equal(await fsp.readFile(live, 'utf8'), '{"entries":["live"]}\n', 'a damaged backup must not overwrite live data')
  assert.ok(
    rolled.skipped.some((row) => /checksum/.test(row)),
    JSON.stringify(rolled.skipped),
  )
})

/* ----------------------------------------------------------------- SNAP-07 */

test('rollback never deletes a path it just restored from the backup', async () => {
  const root = await makeTemp('rollback-willcreate')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  const target = path.join(home, 'profiles', 'desktop', 'package.json')
  await write(target, '{"v":"backup"}\n')
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })

  // What pull() builds when the target shows up between planPull and backupTargets:
  // the same path is both backed up and listed as "to be created".
  const backup = await backupTargets(cfg, {
    reason: 'pre-pull',
    targets: [{ target, source: 'config', rel: 'profiles/desktop/package.json' }],
    willCreate: [target],
  })
  await write(target, '{"v":"pulled"}\n')
  const rolled = await rollbackTo(cfg, backup.id)
  assert.equal(rolled.restored, 1)
  assert.equal(await fsp.readFile(target, 'utf8'), '{"v":"backup"}\n', 'the restored file must survive the willCreate sweep')
})

/* ----------------------------------------------------------------- SNAP-08 */

test('backupNow reports the files it had to leave out', async () => {
  const root = await makeTemp('backup-warnings')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(path.join(home, 'settings.yaml'), 'theme: light\n')
  await write(path.join(memory, 'memories.json'), '{"entries":[]}\n')
  const big = path.join(home, 'skills', 'big', 'data.bin')
  await ensureDir(path.dirname(big))
  await fsp.writeFile(big, Buffer.alloc(5 * 1024 * 1024, 1))
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })
  const backup = await backupNow(cfg, { reason: 'manual' })
  assert.ok(Array.isArray(backup.warnings), 'a backup has to say what it skipped')
  assert.ok(backup.warnings.some((row) => row.includes('exceeds')), JSON.stringify(backup.warnings))
})

/* ----------------------------------------------------------------- SNAP-10 */

/* ----------------------------------------------------------- path review */

test('a profile patch with an unmapped absolute path warns on push', async () => {
  const root = await makeTemp('path-review')
  const home = path.join(root, 'home')
  const memory = path.join(root, 'memory')
  await write(
    path.join(home, 'profiles', 'desktop', 'cordis.patch.yml'),
    "- id: mcp\n  config:\n    command: D:\\DevTools\\Python312\\python.exe\n",
  )
  // A path inside the configured roots is remapped automatically, so it must not warn.
  // A URL is not a drive path either: `http://` must not be read as `p:/…`.
  await write(path.join(home, 'settings.yaml'), `storageDir: ${memory}\nendpoint: http://127.0.0.1:12450/api\n`)
  const cfg = resolveConfig({ dshHome: home, dataDir: path.join(root, 'data'), memoryDir: memory, profile: 'desktop' })
  const collected = await collectFiles(cfg)
  const flagged = collected.warnings.filter((row) => row.includes('absolute path'))
  assert.equal(flagged.length, 1, JSON.stringify(collected.warnings))
  assert.ok(!flagged.some((row) => row.includes('http')), 'a URL scheme is not an absolute path')
  assert.match(flagged[0], /D:\\DevTools\\Python312\\python\.exe/)
  assert.match(flagged[0], /add a path mapping/)

  const mapped = resolveConfig({
    dshHome: home,
    dataDir: path.join(root, 'data-2'),
    memoryDir: memory,
    profile: 'desktop',
    pathMappings: [{ from: 'D:\\DevTools', to: 'E:\\DevTools' }],
  })
  const collectedMapped = await collectFiles(mapped)
  assert.equal(
    collectedMapped.warnings.filter((row) => row.includes('absolute path')).length,
    0,
    'an explicit path mapping covers the path, so there is nothing to warn about',
  )
})

test('the secret screen catches the newer credential formats', async () => {
  const cases = [
    ['aws-sts.yaml', 'aws: ASIAY34FZKBOKMUTVV7A\n', 'aws-key'],
    ['stripe.yaml', 'stripe: ' + ['sk', 'live', '51H8xQ2LkdIwHu7ixQkLmNoPqRsTuVwXyZ'].join('_') + '\n', 'stripe-key'],
    ['gitlab.yaml', 'gitlab: ' + ['glpat', '9aBcDeFgHiJkLmNoPqRs'].join('-') + '\n', 'gitlab-token'],
    ['npm.yaml', '//registry.npmjs.org/:_authToken=npm_1a2B3c4D5e6F7g8H9i0JkLmNoPqRsTuVwXyZ\n', 'npm-token'],
    ['jwt.yaml', 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U\n', 'jwt'],
    ['url.yaml', 'repo: https://deploy:hunter2hunter2@git.example.com/team/repo.git\n', 'url-credentials'],
    ['bare.yaml', 'token: 9f4b2c7d8e1a6305f2b9c8d7e6a5f4b3\n', 'credential:token'],
  ]
  for (const [name, text, kind] of cases) {
    const findings = await scan(name, text)
    assert.ok(findings.some((row) => row.kind === kind), `${name} must be reported as ${kind}, got ${JSON.stringify(findings)}`)
  }
})

test('the secret screen still ignores references and placeholders', async () => {
  const cases = [
    ['ref-token.yaml', 'token: ${DEPLOY_TOKEN}\n'],
    ['ref-secret.yaml', 'secret: changeme-example-value-1234\n'],
    ['ref-url-port.yaml', 'health: https://example.com:8443/health\n'],
    ['ref-url-ssh.yaml', 'repo: https://git@github.com/owner/repo\n'],
    ['ref-env.yaml', 'token: DEPLOY_TOKEN_VALUE\n'],
  ]
  for (const [name, text] of cases) {
    const findings = await scan(name, text)
    assert.equal(findings.length, 0, `${name} must not be reported, got ${JSON.stringify(findings)}`)
  }
})

test('the secret screen scans a very long single line instead of skipping it', async () => {
  const line = `{"token":"ghp_0123456789abcdefghijABCDEFGHIJ","pad":"${'x'.repeat(21000)}"}`
  const findings = await scan('minified.json', `${line}\n`)
  assert.ok(findings.some((row) => row.kind === 'github-token'), JSON.stringify(findings))
})
