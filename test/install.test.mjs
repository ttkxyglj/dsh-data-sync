/**
 * DSH Data Sync — install script tests.
 *
 * The two installers are the only code that edits a profile's `package.json`
 * outside the plugin, and a broken manifest makes the whole profile refuse to
 * boot (the Host parses it with JSON.parse). These tests run the real scripts
 * against a throw-away DSH_HOME with a stub `dsh` on PATH, then assert the
 * written manifest is still readable by the Host: plain UTF-8, no BOM, LF.
 *
 *   node --test test/install.test.mjs
 *
 * Skips instead of failing when the platform tool is missing:
 *   - the PowerShell test needs Windows + powershell.exe (5.1)
 *   - the bash test needs bash (`DSH_BASH` overrides the lookup)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fsp, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.join(HERE, '..')
const TMP_ROOT = path.join(PACKAGE_ROOT, '.tmp-test')
const BUNDLE_ID = '@local/dsh-data-sync'

const isWindows = process.platform === 'win32'

async function makeTemp(label) {
  const dir = path.join(TMP_ROOT, `install-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  await fsp.mkdir(dir, { recursive: true })
  return dir
}

async function write(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, text, 'utf8')
}

/** A minimal profile manifest that does not carry this plugin's bundle yet.
 *  The non-ASCII dependency proves the script round-trips UTF-8: Windows
 *  PowerShell 5.1 reads a BOM-less file as ANSI unless told otherwise. */
const UNICODE_DEP = 'file:D:/开发环境/demo-plugin'
const PROFILE_MANIFEST = JSON.stringify(
  { name: 'dsh-profile-install-test', private: true, dependencies: { 'demo-plugin': UNICODE_DEP } },
  null,
  2,
) + '\n'

/** Read the manifest the way the Host does: JSON.parse of a UTF-8 string. */
async function readManifestAsHost(file) {
  const bytes = await fsp.readFile(file)
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const text = bytes.toString('utf8')
  const value = JSON.parse(text) // throws on a BOM, exactly like readProfileManifest
  if (value?.dependencies?.['demo-plugin'] !== undefined) {
    assert.equal(value.dependencies['demo-plugin'], UNICODE_DEP, 'the non-ASCII dependency must survive the round-trip')
  }
  return { bytes, hasBom, value, text }
}

async function cleanup(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
}

function assertBundleRegistered(value, label) {
  const bundles = value?.dsh?.profile?.bundles
  assert.ok(Array.isArray(bundles), `${label}: dsh.profile.bundles must be an array`)
  assert.ok(bundles.includes(BUNDLE_ID), `${label}: bundles must contain ${BUNDLE_ID}`)
  assert.equal(bundles.filter((row) => row === BUNDLE_ID).length, 1, `${label}: ${BUNDLE_ID} must appear once`)
}

/** Stub `dsh` so the scripts' `dsh plugin add` does nothing real. */
async function stubDsh(dir, flavor) {
  const bin = path.join(dir, 'bin')
  await fsp.mkdir(bin, { recursive: true })
  if (flavor === 'cmd') {
    await write(path.join(bin, 'dsh.cmd'), '@echo off\r\necho stub-dsh %*\r\nexit /b 0\r\n')
    return bin
  }
  const file = path.join(bin, 'dsh')
  await write(file, '#!/bin/sh\necho "stub-dsh $*"\nexit 0\n')
  await fsp.chmod(file, 0o755).catch(() => {})
  return bin
}

/* ------------------------------------------------------------ static checks */

test('the install scripts themselves are plain UTF-8 without BOM', async () => {
  for (const name of ['install.ps1', 'install.sh']) {
    const bytes = await fsp.readFile(path.join(PACKAGE_ROOT, name))
    assert.ok(
      !(bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf),
      `${name} must not start with a UTF-8 BOM`,
    )
    if (name.endsWith('.sh') || name.endsWith('.ps1')) {
      assert.equal(bytes.includes(0x0d), false, `${name} must use LF line endings, not CRLF`)
    }
  }
})

test('install.sh passes bash -n', (t) => {
  const bash = findBash()
  if (!bash) return t.skip('no bash on PATH (set DSH_BASH to test it)')
  const result = spawnSync(bash, ['-n', path.join(PACKAGE_ROOT, 'install.sh')], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, `bash -n failed: ${result.stderr || result.stdout}`)
})

/* --------------------------------------------------------- install.ps1 (Win) */

function powershellPath() {
  if (!isWindows) return ''
  const candidates = [
    process.env.DSH_POWERSHELL || '',
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) continue
    const probe = spawnSync(candidate, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    })
    if (probe.status === 0) return candidate
  }
  return ''
}

test('install.ps1 writes a BOM-free, parseable profile manifest (PowerShell 5.1)', async (t) => {
  const powershell = powershellPath()
  if (!powershell) return t.skip('Windows PowerShell (powershell.exe) is not available')

  const root = await makeTemp('ps1')
  t.after(() => cleanup(root))
  const home = path.join(root, 'home')
  const profile = 'installtest'
  const profileFile = path.join(home, 'profiles', profile, 'package.json')
  await write(profileFile, PROFILE_MANIFEST)
  const bin = await stubDsh(root, 'cmd')

  const run = () =>
    spawnSync(
      powershell,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(PACKAGE_ROOT, 'install.ps1'), '-Profile', profile, '-Source', PACKAGE_ROOT],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120000,
        env: { ...process.env, DSH_HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` },
      },
    )

  const result = run()
  assert.equal(result.status, 0, `install.ps1 failed: ${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}${result.stderr}`, /Registered|already registered/, 'the script must report what it did')

  const first = await readManifestAsHost(profileFile) // JSON.parse throws if a BOM slipped in
  assert.equal(first.hasBom, false, 'install.ps1 must not write a UTF-8 BOM (the Host cannot parse one)')
  assert.equal(first.text.includes('\r'), false, 'install.ps1 must keep LF line endings like the Host writer')
  assertBundleRegistered(first.value)

  // Running it again must stay idempotent and keep the manifest valid.
  const again = run()
  assert.equal(again.status, 0, `second install.ps1 run failed: ${again.stdout}\n${again.stderr}`)
  const second = await readManifestAsHost(profileFile)
  assert.equal(second.hasBom, false)
  assertBundleRegistered(second.value)

  // A BOM left by an older version of the script is repaired, not ignored.
  await write(profileFile, '\uFEFF' + second.text)
  const repair = run()
  assert.equal(repair.status, 0, `repair run failed: ${repair.stdout}\n${repair.stderr}`)
  assert.match(`${repair.stdout}${repair.stderr}`, /BOM/, 'the script must say it removed the BOM')
  const repaired = await readManifestAsHost(profileFile)
  assert.equal(repaired.hasBom, false, 'install.ps1 must strip a pre-existing UTF-8 BOM')
  assertBundleRegistered(repaired.value)
})

/* -------------------------------------------------------------- install.sh */

function findBash() {
  const candidates = [process.env.DSH_BASH || '', 'bash']
  if (isWindows) {
    const programFiles = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
    for (const base of programFiles) candidates.push(path.join(base, 'Git', 'bin', 'bash.exe'))
    candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'))
  } else {
    candidates.push('/bin/bash', '/usr/bin/bash')
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    const probe = spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
    if (probe.status === 0) return candidate
  }
  return ''
}

test('install.sh writes a BOM-free, parseable profile manifest', async (t) => {
  const bash = findBash()
  if (!bash) return t.skip('no bash available (set DSH_BASH to test the POSIX installer)')

  const root = await makeTemp('sh')
  t.after(() => cleanup(root))
  const home = path.join(root, 'home')
  const profile = 'installtest'
  const profileFile = path.join(home, 'profiles', profile, 'package.json')
  await write(profileFile, PROFILE_MANIFEST)
  const bin = await stubDsh(root, 'sh')

  const result = spawnSync(bash, [path.join(PACKAGE_ROOT, 'install.sh'), profile], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    env: { ...process.env, DSH_HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` },
  })
  assert.equal(result.status, 0, `install.sh failed: ${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}${result.stderr}`, /Registered|already registered/, 'the script must report what it did')

  const manifest = await readManifestAsHost(profileFile) // JSON.parse throws on a BOM
  assert.equal(manifest.hasBom, false, 'install.sh must not write a UTF-8 BOM')
  assert.equal(manifest.text.includes('\r'), false, 'install.sh must write LF line endings')
  assertBundleRegistered(manifest.value)

  // A second run is a no-op and must leave a valid manifest behind.
  const again = spawnSync(bash, [path.join(PACKAGE_ROOT, 'install.sh'), profile], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
    env: { ...process.env, DSH_HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` },
  })
  assert.equal(again.status, 0, `second install.sh run failed: ${again.stdout}\n${again.stderr}`)
  const second = await readManifestAsHost(profileFile)
  assert.equal(second.hasBom, false)
  assertBundleRegistered(second.value)

  // A manifest corrupted by an older install.ps1 (UTF-8 BOM) is repaired, not
  // rejected: the node helper re-writes it without the BOM.
  if (spawnSync('node', ['-v'], { encoding: 'utf8', windowsHide: true }).status === 0) {
    await write(profileFile, '\uFEFF' + second.text)
    const repair = spawnSync(bash, [path.join(PACKAGE_ROOT, 'install.sh'), profile], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 120000,
      env: { ...process.env, DSH_HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` },
    })
    assert.equal(repair.status, 0, `repair run failed: ${repair.stdout}\n${repair.stderr}`)
    assert.match(`${repair.stdout}${repair.stderr}`, /BOM/, 'the script must say it repaired the BOM')
    const repaired = await readManifestAsHost(profileFile)
    assert.equal(repaired.hasBom, false, 'install.sh must strip a pre-existing UTF-8 BOM')
    assertBundleRegistered(repaired.value)
  }
})
