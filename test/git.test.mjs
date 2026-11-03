/**
 * DSH Data Sync — git transport regression tests.
 *
 * Everything here runs against local bare repositories: no network, no token
 * leaves the machine, and no test touches the real data directory.
 *
 * These cases exist because `core.test.mjs` passes while the transport is wrong:
 * its payloads are single-line (so `core.autocrlf` never had anything to
 * convert), its round-trip test never asserts that every payload landed, and it
 * calls `commitAndPush` without the `ensureRepo` that production always runs
 * first. Each test below names the audit finding it protects (G-01 … G-17).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  assertBranch,
  assertCleanUrl,
  classifyPushFailure,
  commitAndPush,
  ensureRepo,
  gitAuthEnv,
  gitLog,
  gitRemoteOptions,
  privateFlagFromRepoPayload,
  pruneRemoteHistory,
  readRemoteManifest,
  runGit,
  verifyRepoPrivate,
} from '../lib/git.js'
import { ensureDir } from '../lib/util.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP_ROOT = path.join(HERE, '..', '.tmp-test')
// Every fixture must be its own repository. Without a ceiling, a stray `git`
// command run in a `.tmp-test` fixture discovers the plugin repository that
// encloses it and operates on the real checkout instead (a probe once rewrote
// this repository's .git/config while the suite ran inside it).
process.env.GIT_CEILING_DIRECTORIES = TMP_ROOT

const CRLF = Buffer.from('\r\n')

async function tempDir(name) {
  const dir = path.join(TMP_ROOT, `git-${name}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`)
  await ensureDir(dir)
  return dir
}

async function write(file, text) {
  await ensureDir(path.dirname(file))
  await fsp.writeFile(file, text, 'utf8')
}

/** Run git synchronously; throws on a non-zero exit unless `allowFail`. */
function git(cwd, args, options = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: options.env || process.env })
  if (result.status !== 0 && options.allowFail !== true) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`)
  }
  return result
}

async function gitOut(cwd, args) {
  return git(cwd, args).stdout.trim()
}

async function bareRepo(root, name = 'remote.git') {
  const bare = path.join(root, name)
  await ensureDir(bare)
  git(bare, ['init', '--bare', '-q', '-b', 'main'])
  return bare
}

function cfgFor(root, repoUrl, label = 'a') {
  return {
    repoUrl,
    branch: 'main',
    repoDir: path.join(root, `data-${label}`, 'repo'),
    deviceName: `machine-${label}`,
  }
}

/** A snapshot commit pushed to the branch, with a controlled commit date. */
async function commitSnapshot(cfg, id, daysAgo, now = Date.now(), file = 'payload.txt') {
  const payload = path.join(cfg.repoDir, file)
  await write(payload, `${id}\n`)
  const iso = new Date(now - daysAgo * 86400000).toISOString()
  const added = await runGit(['add', '-A'], { cwd: cfg.repoDir })
  assert.equal(added.code, 0, added.stderr)
  const made = await runGit(['commit', '-q', '-m', `snapshot: ${id} — test`], {
    cwd: cfg.repoDir,
    env: { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  })
  assert.equal(made.code, 0, made.stderr)
  const pushed = await runGit(['push', '-q', 'origin', 'HEAD:refs/heads/main'], { cwd: cfg.repoDir })
  assert.equal(pushed.code, 0, pushed.stderr)
}

/* ------------------------------------------------------------------ G-08 */

test('G-08 assertBranch rejects every name git itself rejects', () => {
  for (const bad of ['', '-x', '--upload-pack=touch /tmp/x', 'a..b', 'main.', 'main.lock', 'HEAD', '@', 'a@{1}', '/main', 'main/', 'a//b', 'a b', 'a\x01b', 'a:b', 'a^']) {
    assert.throws(() => assertBranch({ branch: bad }), /BRANCH_INVALID|is not a usable branch name/, `accepted ${JSON.stringify(bad)}`)
  }
  // slashes and dots are legitimate: release branches must keep working.
  for (const good of ['main', 'master', 'feature/x', 'release/1.2.3', 'a_b.c-d']) {
    assert.equal(assertBranch({ branch: good }), good)
  }
})

/* ------------------------------------------------------------------ G-07 */

test('G-07 assertCleanUrl keeps ssh://git@ remotes and rejects real credentials', () => {
  const credential = (error) => error.code === 'CREDENTIAL_IN_URL'
  // a bare user name on ssh is the normal public-key form
  assert.doesNotThrow(() => assertCleanUrl('ssh://git@github.com/owner/repo.git'))
  assert.doesNotThrow(() => assertCleanUrl('git@github.com:owner/repo.git'))
  assert.doesNotThrow(() => assertCleanUrl('https://github.com/owner/repo.git'))
  assert.doesNotThrow(() => assertCleanUrl('D:/repos/local.git'))
  // a password in an ssh URL is a credential
  assert.throws(() => assertCleanUrl('ssh://git:hunter2@host/owner/repo.git'), credential)
  // http(s) userinfo is always a credential — including a token used as user name
  assert.throws(() => assertCleanUrl('https://user:token@github.com/owner/repo.git'), credential)
  assert.throws(() => assertCleanUrl('https://ghp_abc@github.com/owner/repo.git'), credential)
})

/* ------------------------------------------------------------------ G-02 */

test('G-02 the token travels in the environment, never in argv', async () => {
  const token = 'ghp_AUDITONLY0123456789abcdefghijABCDEF'
  const env = gitAuthEnv(token, 'https://github.com/owner/repo.git')
  const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')

  // it is a config-injection environment, not an argument list
  assert.equal(Array.isArray(env), false)
  assert.equal(env.GIT_CONFIG_COUNT, '1')
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.extraheader')
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${encoded}`)
  for (const value of Object.values(env)) {
    assert.ok(!String(value).startsWith('-c'), 'the credential must not be an argv pair')
  }
  // the raw token never appears; only the basic-auth form
  assert.ok(!JSON.stringify(env).includes(token))
  // nothing is attached to a non-GitHub remote (it would be sent to that host)
  assert.deepEqual(gitAuthEnv(token, 'D:/repos/local.git'), {})
  assert.deepEqual(gitAuthEnv(token, ''), {})
  assert.deepEqual(gitAuthEnv('', 'https://github.com/owner/repo.git'), {})

  // and git really reads it: `git config --get-all` sees the injected header
  const root = await tempDir('auth')
  const result = await runGit(['config', '--get-all', 'http.extraheader'], {
    cwd: root,
    token,
    repoUrl: 'https://github.com/owner/repo.git',
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^AUTHORIZATION: basic /)
  // runGit still redacts it out of everything it returns
  assert.ok(!result.stdout.includes(encoded), 'the base64 credential must be redacted')
  assert.match(result.stdout, /\*\*\*/)
})

/* ------------------------------------------------------------------ G-06 */

test('G-06 a missing working directory is reported as such, not as a missing git', async () => {
  const root = await tempDir('cwd')
  const missing = path.join(root, 'does-not-exist', 'repo')
  await assert.rejects(runGit(['--version'], { cwd: missing }), (error) => {
    assert.equal(error.code, 'CWD_MISSING')
    assert.match(error.message, /does not exist/)
    assert.ok(!/not installed/.test(error.message))
    return true
  })
  // contrast: git really missing (empty PATH) keeps the other code
  const previous = process.env.PATH
  process.env.PATH = ''
  try {
    await assert.rejects(runGit(['--version'], { cwd: root }), (error) => error.code === 'GIT_MISSING')
  } finally {
    process.env.PATH = previous
  }
})

/* ------------------------------------------------------------------ G-01 */

test('G-01 a fresh clone stores payload bytes unchanged even when autocrlf=true', async () => {
  const root = await tempDir('autocrlf-fresh')
  const bare = await bareRepo(root)
  const payload = 'theme: light\nretention:\n  days: 3\n'

  // machine A: a real snapshot commit with multi-line text (LF on disk)
  const cfgA = cfgFor(root, bare, 'a')
  await ensureRepo(cfgA, '', null)
  await write(path.join(cfgA.repoDir, 'files', 'config', 'settings.yaml'), payload)
  const pushed = await commitAndPush(cfgA, '', 'snapshot: 20261027-000000-aaaaaa — autocrlf')
  assert.equal(pushed.pushed, true)

  // machine B on a Git-for-Windows-style host: core.autocrlf=true inherited
  const globalConfig = path.join(root, 'gitconfig-autocrlf')
  await write(globalConfig, '[core]\n\tautocrlf = true\n')
  const previous = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  try {
    // control: without the pin, the same clone really would smudge the payload
    const control = path.join(root, 'control-clone')
    git(root, ['clone', '--no-tags', bare, control])
    const controlBytes = await fsp.readFile(path.join(control, 'files', 'config', 'settings.yaml'))
    assert.ok(controlBytes.includes(CRLF), 'the control clone must demonstrate the CRLF conversion this test guards against')

    const cfgB = cfgFor(root, bare, 'b')
    const logs = []
    await ensureRepo(cfgB, '', { append: async (level, text) => logs.push(`${level} ${text}`) })
    const bytes = await fsp.readFile(path.join(cfgB.repoDir, 'files', 'config', 'settings.yaml'))
    assert.ok(!bytes.includes(CRLF), 'a payload checked out with CRLF fails its manifest checksum on the next machine')
    assert.equal(bytes.toString('utf8'), payload)
    assert.equal(await gitOut(cfgB.repoDir, ['config', '--get', 'core.autocrlf']), 'false')
    assert.equal(await gitOut(cfgB.repoDir, ['config', '--get', 'core.eol']), 'lf')

    // an already-pinned clone is not rewritten on every push (no warning)
    const again = []
    await ensureRepo(cfgB, '', { append: async (level, text) => again.push(`${level} ${text}`) })
    assert.ok(!again.some((line) => line.includes('pinned repository line endings')), 'a healthy clone must not be rewritten on every operation')
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous
  }
})

test('G-01 an existing clone that was checked out with CRLF is repaired, not re-pushed', async () => {
  const root = await tempDir('autocrlf-repair')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  await write(path.join(cfg.repoDir, 'files', 'config', 'settings.yaml'), 'one: 1\ntwo: 2\n')
  await commitAndPush(cfg, '', 'snapshot: 20261027-000000-aaaaaa — repair')

  // simulate a clone made before the pin: local config true + a checkout that smudged LF
  git(cfg.repoDir, ['config', 'core.autocrlf', 'true'])
  git(cfg.repoDir, ['config', 'core.eol', 'crlf'])
  await fsp.rm(path.join(cfg.repoDir, 'files', 'config', 'settings.yaml'), { force: true })
  git(cfg.repoDir, ['checkout', '-f', '--', '.'])
  const smudged = await fsp.readFile(path.join(cfg.repoDir, 'files', 'config', 'settings.yaml'))
  assert.ok(smudged.includes(CRLF), 'setup: the old clone must really hold CRLF bytes before the repair')

  const logs = []
  const result = await ensureRepo(cfg, '', { append: async (level, text) => logs.push(`${level} ${text}`) })
  const repaired = await fsp.readFile(path.join(cfg.repoDir, 'files', 'config', 'settings.yaml'))
  assert.ok(!repaired.includes(CRLF), 'the repair must rewrite the working tree from the index')
  assert.equal(repaired.toString('utf8'), 'one: 1\ntwo: 2\n')
  assert.equal(await gitOut(cfg.repoDir, ['config', '--get', 'core.autocrlf']), 'false')
  assert.ok(logs.some((line) => line.startsWith('warn ') && line.includes('line endings')), 'the repair must be visible in the log')
  assert.equal(result.cloned, false)
})

/* ------------------------------------------------------------------ G-03 */

test('G-03 ensureRepo keeps a local commit the remote does not have, so the next push sends it', async () => {
  const root = await tempDir('keep-local')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  await write(path.join(cfg.repoDir, 'a.txt'), 'one')
  const first = await commitAndPush(cfg, '', 'snapshot: 20261027-000000-aaaaaa — first')
  assert.equal(first.pushed, true)

  // the commit a failed push would leave behind
  await write(path.join(cfg.repoDir, 'b.txt'), 'two')
  git(cfg.repoDir, ['add', '-A'])
  git(cfg.repoDir, ['commit', '-q', '-m', 'snapshot: 20261027-000100-bbbbbb — never pushed'])
  const localSha = await gitOut(cfg.repoDir, ['rev-parse', 'HEAD'])

  // production order: ensureRepo runs before commitAndPush
  const again = await ensureRepo(cfg, '', null)
  assert.equal(again.localAhead, 1, 'the local commit must be counted, not silently reset')
  assert.equal(await gitOut(cfg.repoDir, ['rev-parse', 'HEAD']), localSha, 'the local commit must survive ensureRepo')

  const recovered = await commitAndPush(cfg, '', 'snapshot: 20261027-000200-cccccc — retry')
  assert.equal(recovered.pushed, true)
  assert.equal(recovered.recovered, true, 'the recovery path must be reachable in the production call order')
  assert.equal(await gitOut(bare, ['rev-parse', 'main']), localSha, 'the remote must now have the commit that had failed to push')
})

test('G-03 a diverged remote still wins over a local commit (no accidental rewrite fight)', async () => {
  const root = await tempDir('diverged')
  const bare = await bareRepo(root)
  const cfgA = cfgFor(root, bare, 'a')
  const cfgB = cfgFor(root, bare, 'b')
  await ensureRepo(cfgA, '', null)
  await write(path.join(cfgA.repoDir, 'a.txt'), 'one')
  await commitAndPush(cfgA, '', 'snapshot: 20261027-000000-aaaaaa — one')
  await ensureRepo(cfgB, '', null)

  // B commits locally …
  await write(path.join(cfgB.repoDir, 'b.txt'), 'b')
  git(cfgB.repoDir, ['add', '-A'])
  git(cfgB.repoDir, ['commit', '-q', '-m', 'snapshot: 20261027-000100-bbbbbb — local only'])
  // … and A pushes a different snapshot meanwhile
  await write(path.join(cfgA.repoDir, 'a.txt'), 'two')
  await commitAndPush(cfgA, '', 'snapshot: 20261027-000200-cccccc — two')
  const remoteSha = await gitOut(bare, ['rev-parse', 'main'])

  const again = await ensureRepo(cfgB, '', null)
  assert.equal(again.localAhead, 0, 'a diverged branch is not "local commits worth keeping"')
  assert.equal(await gitOut(cfgB.repoDir, ['rev-parse', 'HEAD']), remoteSha, 'the branch must follow the remote again')
})

/* ------------------------------------------------------------------ G-04 */

test('G-04 a .git directory that is not a repository is quarantined and re-cloned', async () => {
  const root = await tempDir('broken-git')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  await write(path.join(cfg.repoDir, 'a.txt'), 'one')
  await commitAndPush(cfg, '', 'snapshot: 20261027-000000-aaaaaa — first')

  // a killed clone leaves exactly this behind: .git exists, but is not a repo
  await fsp.rm(cfg.repoDir, { recursive: true, force: true })
  await ensureDir(path.join(cfg.repoDir, '.git'))

  const logs = []
  const result = await ensureRepo(cfg, '', { append: async (level, text) => logs.push(`${level} ${text}`) })
  assert.equal(result.cloned, true, 'the clone must be rebuilt instead of failing forever')
  assert.match(result.repaired, /repo\.broken-/)
  assert.ok(logs.some((line) => line.startsWith('warn ') && line.includes('not a usable git repository')))
  // the old directory is kept for inspection
  const siblings = await fsp.readdir(path.dirname(cfg.repoDir))
  assert.ok(siblings.some((name) => name.startsWith('repo.broken-')), 'the unusable directory must be moved aside, not deleted')
  assert.equal(await gitOut(cfg.repoDir, ['rev-parse', '--is-inside-work-tree']), 'true')
})

/* ------------------------------------------------------------------ G-10 */

test('G-10 remote commands carry the repository URL so the credential is attached', async () => {
  const cfg = { repoDir: 'D:/data/repo', repoUrl: 'https://github.com/owner/repo.git' }
  const options = gitRemoteOptions(cfg, 'ghp_test')
  assert.equal(options.repoUrl, cfg.repoUrl)
  assert.equal(options.token, 'ghp_test')
  assert.equal(options.cwd, cfg.repoDir)

  // and readRemoteManifest still works end to end against a local remote
  const root = await tempDir('remote-manifest')
  const bare = await bareRepo(root)
  const local = cfgFor(root, bare)
  await ensureRepo(local, '', null)
  await write(path.join(local.repoDir, 'manifest.json'), '{"schema":"dsh-data-sync/1","snapshotId":"x"}')
  await commitAndPush(local, '', 'snapshot: 20261027-000000-aaaaaa — manifest')
  const remote = await readRemoteManifest(local, 'ghp_test')
  assert.equal(remote.missing, false)
  assert.equal(remote.manifest.snapshotId, 'x')
})

/* ------------------------------------------------------------------ G-11 */

test('G-11 prune reports a failed re-sync instead of claiming nothing was deleted', async () => {
  const root = await tempDir('prune-sync-warning')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  const now = Date.now()
  await commitSnapshot(cfg, '20260101-000000-aaaaaa', 9, now)
  await commitSnapshot(cfg, '20260102-000000-bbbbbb', 1, now)

  // the rewrite itself succeeds, then the remote becomes unreachable: the final
  // re-sync must be reported as a warning, not as "nothing was deleted".
  // Git runs hooks with GIT_DIR set to the bare repository, so the hook has to
  // clear it before operating on the client clone.
  const clonePath = cfg.repoDir.split(path.sep).join('/')
  const gonePath = path.join(root, 'gone.git').split(path.sep).join('/')
  const hook = path.join(bare, 'hooks', 'post-receive')
  await write(
    hook,
    `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE\ncd "${clonePath}" && git remote set-url origin "${gonePath}" >/dev/null 2>&1\nexit 0\n`,
  )

  const result = await pruneRemoteHistory(cfg, '', { days: 3, keepLast: 1, now })
  assert.equal(result.pruned, 1, 'the branch really was rewritten')
  assert.equal(result.skipped, false)
  assert.match(result.syncWarning, /pruned and pushed/)
  // the remote kept the expected history even though the clone could not re-sync
  assert.equal(await gitOut(bare, ['rev-list', '--count', 'main']), '1')
})

/* ------------------------------------------------------------------ G-12 */

test('G-12 prune refuses to rewrite history over unpushed local commits', async () => {
  const root = await tempDir('prune-local-only')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  const now = Date.now()
  await commitSnapshot(cfg, '20260101-000000-aaaaaa', 9, now)
  await commitSnapshot(cfg, '20260102-000000-bbbbbb', 1, now)

  // a commit no remote has (a human commit, or a second DSH process)
  await write(path.join(cfg.repoDir, 'local-only.txt'), 'my work\n')
  git(cfg.repoDir, ['add', '-A'])
  git(cfg.repoDir, ['commit', '-q', '-m', 'snapshot: 20260103-000000-cccccc — local only'])
  const localSha = await gitOut(cfg.repoDir, ['rev-parse', 'HEAD'])

  const result = await pruneRemoteHistory(cfg, '', { days: 3, keepLast: 1, now })
  assert.equal(result.skipped, true)
  assert.equal(result.pruned, 0)
  assert.match(result.error, /not on any remote/)
  // nothing was destroyed: the commit object and the branch still have it
  assert.equal(git(cfg.repoDir, ['cat-file', '-e', `${localSha}^{commit}`], { allowFail: true }).status, 0)
  assert.equal(await gitOut(bare, ['rev-list', '--count', 'main']), '2')
})

/* ------------------------------------------------------------------ G-14 */

test('G-14 gitLog lists the remote branch, not local commits that would not survive a pull', async () => {
  const root = await tempDir('gitlog-remote')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  // no branch yet: falls back to HEAD without throwing
  await ensureRepo(cfg, '', null)
  assert.deepEqual(await gitLog(cfg, '', 5), [])

  await commitSnapshot(cfg, '20261027-000000-aaaaaa', 0)
  await write(path.join(cfg.repoDir, 'local.txt'), 'x\n')
  git(cfg.repoDir, ['add', '-A'])
  git(cfg.repoDir, ['commit', '-q', '-m', 'snapshot: 20261027-000100-bbbbbb — local only'])

  const commits = await gitLog(cfg, '', 10)
  assert.equal(commits.length, 1, 'only the remote branch history belongs in the list')
  assert.equal(commits[0].snapshotId, '20261027-000000-aaaaaa')
  assert.ok(!commits.some((row) => row.message.includes('local only')))
})

/* ------------------------------------------------------------------ G-16 */

test('G-16 push failures are classified instead of always blaming the remote history', () => {
  const auth = classifyPushFailure(
    'remote: Invalid username or password.\nfatal: Authentication failed for \'https://github.com/o/r.git/\'',
    '',
  )
  assert.equal(auth.code, 'PUSH_AUTH')
  assert.match(auth.hint, /token/i)

  const lease = classifyPushFailure(
    ' ! [rejected]        HEAD -> main (non-fast-forward)\nerror: failed to push some refs to \'origin\'',
    '',
  )
  assert.equal(lease.code, 'PUSH_REJECTED')
  assert.match(lease.hint, /pull/i)

  const policy = classifyPushFailure('remote: error: GH006: Protected branch update failed\n ! [remote rejected] HEAD -> main (protected branch hook declined)', '')
  assert.equal(policy.code, 'PUSH_REFUSED')

  const network = classifyPushFailure('fatal: unable to access \'https://github.com/o/r.git/\': Could not resolve host: github.com', '')
  assert.equal(network.code, 'PUSH_NETWORK')

  const other = classifyPushFailure('error: src refspec main does not match any', '')
  assert.equal(other.code, 'PUSH_FAILED')
  assert.equal(other.hint, '')
})

/* ------------------------------------------------------------------ G-17 */

test('G-17 an internal GitHub repository is not treated as public', () => {
  assert.equal(privateFlagFromRepoPayload({ private: true, visibility: 'private' }), true)
  assert.equal(privateFlagFromRepoPayload({ private: false, visibility: 'internal' }), true, 'internal is not readable from the internet')
  assert.equal(privateFlagFromRepoPayload({ private: false, visibility: 'public' }), false)
  assert.equal(privateFlagFromRepoPayload({}), null, 'an unknown payload must stay unknown so the caller can warn')

  // offline behaviour of verifyRepoPrivate (no network on these paths)
  return (async () => {
    const notGithub = await verifyRepoPrivate('https://gitlab.com/owner/repo.git', 'ghp_x')
    assert.deepEqual(notGithub, { exists: false, isPrivate: false, fullName: '' })
    const noToken = await verifyRepoPrivate('https://github.com/owner/repo.git', '')
    assert.equal(noToken.exists, false)
    assert.equal(noToken.fullName, 'owner/repo')
  })()
})

/* ------------------------------------------------- bootstrap installer mode */

test('commitAndPush records bootstrap/install.sh as executable', async () => {
  const root = await tempDir('install-mode')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  // the Windows filesystem cannot express the bit, so it has to go into the index
  await write(path.join(cfg.repoDir, 'bootstrap', 'dsh-data-sync', 'install.sh'), '#!/bin/sh\necho install\n')
  const pushed = await commitAndPush(cfg, '', 'snapshot: 20261027-000000-aaaaaa — install mode')
  assert.equal(pushed.pushed, true)

  const entry = await gitOut(bare, ['ls-tree', '-r', 'main', '--', 'bootstrap/dsh-data-sync/install.sh'])
  assert.match(entry, /^100755 /, `install.sh must be committed as 100755 so ./install.sh works on macOS/Linux (got "${entry}")`)

  // a push with no filesystem change must not flip the mode back to 100644
  await write(path.join(cfg.repoDir, 'other.txt'), 'x\n')
  await commitAndPush(cfg, '', 'snapshot: 20261027-000100-bbbbbb — next')
  const after = await gitOut(bare, ['ls-tree', '-r', 'main', '--', 'bootstrap/dsh-data-sync/install.sh'])
  assert.match(after, /^100755 /, 'the executable bit must survive later pushes')
})

/* ---------------------------------------------------- transport smoke tests */

test('ensureRepo → commitAndPush → readRemoteManifest still work on an empty remote', async () => {
  const root = await tempDir('smoke')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  const first = await ensureRepo(cfg, '', null)
  assert.deepEqual({ cloned: first.cloned, branchExists: first.branchExists }, { cloned: true, branchExists: false })

  await write(path.join(cfg.repoDir, 'manifest.json'), '{"schema":"dsh-data-sync/1"}')
  const pushed = await commitAndPush(cfg, '', 'snapshot: 20261027-000000-aaaaaa — smoke')
  assert.equal(pushed.pushed, true)
  assert.equal(await gitOut(bare, ['rev-parse', 'main']), pushed.commit)

  // nothing changed: no empty commit, and the push is not repeated
  const again = await commitAndPush(cfg, '', 'snapshot: 20261027-000100-bbbbbb — noop')
  assert.equal(again.pushed, false)
  assert.equal(again.upToDate, true)
})

test('prune still drops old snapshots and keeps the newest under the new guards', async () => {
  const root = await tempDir('prune-basic')
  const bare = await bareRepo(root)
  const cfg = cfgFor(root, bare)
  await ensureRepo(cfg, '', null)
  const now = Date.now()
  await commitSnapshot(cfg, '20260101-000000-aaaaaa', 9, now)
  await commitSnapshot(cfg, '20260102-000000-bbbbbb', 7, now)
  await commitSnapshot(cfg, '20260103-000000-cccccc', 1, now)

  const result = await pruneRemoteHistory(cfg, '', { days: 3, keepLast: 1, now })
  assert.equal(result.pruned, 2)
  assert.equal(result.kept, 1)
  assert.equal(result.syncWarning, '', 'a healthy clone must re-sync without a warning')
  assert.deepEqual([...result.snapshotIds].sort(), ['20260101-000000-aaaaaa', '20260102-000000-bbbbbb'])
  assert.equal(await gitOut(bare, ['rev-list', '--count', 'main']), '1')
  assert.equal(await gitOut(cfg.repoDir, ['rev-parse', 'HEAD']), await gitOut(cfg.repoDir, ['rev-parse', 'origin/main']))

  // idempotent: a second prune has nothing to do
  const second = await pruneRemoteHistory(cfg, '', { days: 3, keepLast: 1, now })
  assert.equal(second.skipped, true)
  assert.equal(second.pruned, 0)
})
