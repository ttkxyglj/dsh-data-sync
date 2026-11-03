/**
 * DSH Data Sync — git transport.
 *
 * The repository is the transport, not a storage engine: history, diffs and
 * conflict detection come from git itself. Every command is spawned directly
 * (no shell, no interactive prompt) and its output is capped and redacted.
 *
 * Two invariants matter here because the branch is a restore point for a second
 * machine:
 *  - the bytes git checks out must equal the bytes the collector hashed, so the
 *    repository is pinned to `core.autocrlf=false` / `core.eol=lf`;
 *  - the token travels in the environment, never in argv, because on Windows any
 *    process can read another process's command line.
 */
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { spawn } from 'node:child_process'
import { exists, ensureDir, messageOf, shortId, stamp } from './util.js'

const OUTPUT_LIMIT = 1024 * 1024
const DEFAULT_TIMEOUT = 180000

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Basic-auth header for the token, as environment variables.
 *
 * `git -c http.extraheader=…` would be the obvious way to attach it, but `-c`
 * lands in argv: any process on the machine can read it back out of the process
 * listing (and endpoint agents log it), and base64 is trivially decodable.
 * GIT_CONFIG_COUNT/KEY_n/VALUE_n is git's documented equivalent of `-c` and
 * keeps the credential out of the command line.
 *
 * Returns `{}` when there is no token or when the remote is not GitHub: the
 * stored token is a GitHub token, and attaching the header to every command for
 * a non-GitHub remote would send it to that host as well.
 */
export function gitAuthEnv(token, repoUrl) {
  if (!token) return {}
  let host = ''
  try {
    host = new URL(String(repoUrl || '')).hostname.toLowerCase()
  } catch {
    host = ''
  }
  if (host !== 'github.com' && !host.endsWith('.github.com')) return {}
  const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  // Keep any config the ambient environment already injected instead of
  // clobbering it: the counter and the indices have to stay consistent.
  const existing = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10)
  const offset = Number.isFinite(existing) && existing > 0 ? existing : 0
  return {
    GIT_CONFIG_COUNT: String(offset + 1),
    [`GIT_CONFIG_KEY_${offset}`]: 'http.extraheader',
    [`GIT_CONFIG_VALUE_${offset}`]: `AUTHORIZATION: basic ${encoded}`,
  }
}

function redact(text, token) {
  if (!token) return text
  const encoded = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  return String(text).split(token).join('***').split(encoded).join('***')
}

/**
 * A branch name is spliced into refspecs and `origin/<branch>` lookups, so it
 * has to be a plain ref name — and one git itself accepts, or the failure
 * surfaces later as a cryptic "not a valid ref name" from an unrelated command.
 */
export function assertBranch(cfg) {
  const branch = String(cfg.branch || '')
  const invalid = (reason) => {
    throw fail('BRANCH_INVALID', `"${branch}" is not a usable branch name${reason ? ` (${reason})` : ''}`)
  }
  if (branch === '') invalid('it is empty')
  if (/[\u0000-\u001f\u007f]/.test(branch)) invalid('control characters are not allowed')
  if (branch.startsWith('-')) invalid('it may not start with "-"')
  if (!/^[A-Za-z0-9._\/-]+$/.test(branch)) invalid('only letters, digits, dot, dash, slash and underscore are allowed')
  if (branch === 'HEAD' || branch === '@') invalid('it is a reserved name')
  if (branch.includes('..')) invalid('".." is not allowed')
  if (branch.includes('@{')) invalid('"@{" is not allowed')
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//')) {
    invalid('a branch name may not start or end with "/" or contain "//"')
  }
  if (branch.endsWith('.')) invalid('it may not end with "."')
  if (branch.endsWith('.lock')) invalid('it may not end with ".lock"')
  if (branch.split('/').some((part) => part === '' || part === '.' || part === '..' || part.endsWith('.lock'))) {
    invalid('a path component is "." or ".." or ends with ".lock"')
  }
  return branch
}

/**
 * Run git. Resolves `{ code, stdout, stderr }`; rejects only when git itself is
 * missing or the process cannot start.
 */
export function runGit(args, options = {}) {
  const { cwd, token, repoUrl, timeout = DEFAULT_TIMEOUT } = options
  const auth = gitAuthEnv(token, repoUrl)
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          LC_ALL: 'C',
          ...auth,
          ...(options.env && typeof options.env === 'object' ? options.env : {}),
        },
      })
    } catch (error) {
      reject(fail('GIT_MISSING', `git could not be started: ${messageOf(error)}`))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        // On Windows `git` is a wrapper: killing only the direct child leaves
        // git-remote-https running and an index.lock behind.
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        // already gone
      }
      reject(fail('GIT_TIMEOUT', `git ${args[0] || ''} did not finish within ${Math.round(timeout / 1000)}s`))
    }, timeout)

    child.stdout.on('data', (chunk) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error.code === 'ENOENT') {
        // ENOENT is also what spawn reports when the *working directory* does not
        // exist (unmounted drive, moved dataDir); telling the user "git is not
        // installed" then sends them to the wrong problem.
        const missingCwd = typeof cwd === 'string' && cwd !== '' && !exists(cwd)
        reject(
          missingCwd
            ? fail('CWD_MISSING', `the working directory ${cwd} does not exist, so git could not be started there (this is not a missing git installation)`)
            : fail('GIT_MISSING', 'git is not installed or not on PATH'),
        )
        return
      }
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout: redact(stdout, token),
        stderr: redact(stderr, token),
      })
    })
  })
}

function gitFailure(action, result) {
  const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-6).join(' | ')
  return fail('GIT_FAILED', `git ${action} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`)
}

/* ------------------------------------------------------------------ repository */

/** Parse `https://github.com/owner/repo(.git)` and `git@github.com:owner/repo.git`. */
export function parseRepoUrl(repoUrl) {
  const text = String(repoUrl || '').trim()
  const https = /^https?:\/\/([^/]+)\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i.exec(text)
  if (https) return { host: https[1].toLowerCase(), owner: https[2], name: https[3] }
  const ssh = /^git@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/i.exec(text)
  if (ssh) return { host: ssh[1].toLowerCase(), owner: ssh[2], name: ssh[3] }
  return null
}

/**
 * Refuse credentials embedded in the URL: they would end up in `.git/config`.
 *
 * `ssh://git@host/owner/repo.git` is the normal way to reach a public-key
 * remote, so a bare user name is not a credential; a password in the userinfo
 * is. For http(s) any userinfo — including a token used as the user name — is a
 * credential that must live in the token field instead.
 */
export function assertCleanUrl(repoUrl) {
  const text = String(repoUrl || '').trim()
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i.exec(text)
  if (!match) return
  const scheme = match[1].toLowerCase()
  const userinfo = match[2]
  if (scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'sftp') {
    if (userinfo.includes(':')) {
      throw fail('CREDENTIAL_IN_URL', 'the repository URL contains a password; remove it and use an ssh key or the token field instead')
    }
    return
  }
  throw fail('CREDENTIAL_IN_URL', 'the repository URL contains credentials; remove them and use the token field instead')
}

/**
 * Options for a command that talks to the remote.
 *
 * The credential env is only attached when runGit knows which URL it is talking
 * to, so a remote command that forgets `repoUrl` silently becomes an
 * unauthenticated one — which against a private repository always fails, and
 * looks like a network problem.
 */
export function gitRemoteOptions(cfg, token) {
  return { cwd: cfg.repoDir, token, repoUrl: cfg.repoUrl }
}

async function lsRemoteHeads(cfg, token) {
  const result = await runGit(['ls-remote', '--heads', 'origin'], gitRemoteOptions(cfg, token))
  if (result.code !== 0) return { ok: false, heads: [], result }
  const heads = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [, ref] = line.split(/\s+/)
      return ref ? ref.replace('refs/heads/', '') : ''
    })
    .filter((name) => name !== '')
  return { ok: true, heads, result }
}

/**
 * Move a repository directory that is not a usable clone out of the way.
 *
 * The clone is a cache: it can be rebuilt from the remote at any time, and
 * refusing to start until a human deletes the directory is the worse option.
 */
async function quarantineRepoDir(repoDir, log, reason) {
  const broken = `${repoDir}.broken-${stamp()}-${shortId()}`
  try {
    await fsp.rename(repoDir, broken)
  } catch (error) {
    throw fail(
      'REPO_DIR_BROKEN',
      `${repoDir} is not a usable git repository (${reason}) and could not be moved to ${broken}: ${messageOf(error)}`,
    )
  }
  if (log) await log.append('warn', `${repoDir} was not a usable git repository (${reason}); moved it to ${broken} and cloned again`)
  return broken
}

/**
 * Pin the repository to byte-for-byte storage.
 *
 * Snapshot checksums are computed over the exact bytes the collector read, so a
 * checkout that rewrites LF as CRLF (core.autocrlf — the Git for Windows
 * default, often set at system level) makes every text payload fail its manifest
 * check on the next machine, and `verify` then reports a healthy snapshot as
 * corrupt. Clone passes `-c core.autocrlf=false -c core.eol=lf`; this repairs
 * clones created before that, and it is the only way to fix the bytes of such a
 * clone without changing every payload checksum.
 */
async function pinLineEndings(repoDir, token, log) {
  const autocrlf = await runGit(['config', '--get', 'core.autocrlf'], { cwd: repoDir, token })
  const eol = await runGit(['config', '--get', 'core.eol'], { cwd: repoDir, token })
  const value = autocrlf.code === 0 ? autocrlf.stdout.trim().toLowerCase() : ''
  const eolValue = eol.code === 0 ? eol.stdout.trim().toLowerCase() : ''
  if (value === 'false' && eolValue === 'lf') return false
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: repoDir, token })
  await runGit(['config', 'core.eol', 'lf'], { cwd: repoDir, token })
  // Rewrite the working tree from the index: the index holds the bytes that were
  // committed (LF), and this is the only way to repair files git already smudged.
  const rewrite = await runGit(['checkout-index', '-a', '-f'], { cwd: repoDir, token })
  if (rewrite.code !== 0) throw gitFailure('checkout-index (line endings)', rewrite)
  if (log) await log.append('warn', `pinned repository line endings to LF (core.autocrlf was "${value || 'unset'}")`)
  return true
}

/**
 * Make sure `cfg.repoDir` is a clone of `cfg.repoUrl` on `cfg.branch`.
 * Resolves `{ cloned, branchExists, localAhead, repaired }`.
 */
export async function ensureRepo(cfg, token, log) {
  if (!cfg.repoUrl) throw fail('NO_REPO', 'no repository URL is configured yet')
  assertCleanUrl(cfg.repoUrl)
  assertBranch(cfg)
  const repoDir = cfg.repoDir
  let cloned = false
  let repaired = ''
  // `exists(.git)` is not proof of a clone: a killed clone, a power loss or an
  // antivirus quarantine can leave a `.git` skeleton behind, and every later
  // command then fails with "fatal: not a git repository" forever.
  //
  // The probe has to look at `<repoDir>/.git` itself: `git rev-parse --git-dir`
  // walks up and would happily return an enclosing repository (dataDir inside
  // some unrelated project), and then every following command would operate on
  // that project instead of on the clone.
  if (exists(path.join(repoDir, '.git'))) {
    const probe = await runGit(['rev-parse', '--resolve-git-dir', path.join(repoDir, '.git')], { cwd: repoDir, token })
    if (probe.code !== 0) repaired = await quarantineRepoDir(repoDir, log, 'the .git directory is not a git repository')
  }
  if (!exists(path.join(repoDir, '.git'))) {
    await ensureDir(path.dirname(repoDir))
    try {
      const stat = await fsp.stat(repoDir)
      if (stat.isDirectory()) {
        const entries = await fsp.readdir(repoDir)
        if (entries.length > 0) {
          throw fail('REPO_DIR_BUSY', `${repoDir} exists and is not empty; move it away or point dataDir elsewhere`)
        }
      }
    } catch (error) {
      if (error && error.code === 'REPO_DIR_BUSY') throw error
    }
    // `git clone -c` writes the setting into the new repository before the
    // checkout, which is exactly the window where the line-ending filter applies.
    const cloneArgs = ['clone', '--no-tags', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', cfg.repoUrl, repoDir]
    const result = await runGit(cloneArgs, { cwd: path.dirname(repoDir), token, repoUrl: cfg.repoUrl, timeout: 300000 })
    if (result.code !== 0) throw gitFailure('clone', result)
    cloned = true
    if (log) await log.append('info', `cloned ${cfg.repoUrl} into ${repoDir}`)
  } else {
    const current = await runGit(['remote', 'get-url', 'origin'], { cwd: repoDir, token })
    const url = current.stdout.trim()
    if (current.code !== 0 || url !== cfg.repoUrl) {
      const setUrl = await runGit(['remote', 'set-url', 'origin', cfg.repoUrl], { cwd: repoDir, token })
      if (setUrl.code !== 0) throw gitFailure('remote set-url', setUrl)
      const setPush = await runGit(['remote', 'set-url', '--push', 'origin', cfg.repoUrl], { cwd: repoDir, token })
      if (setPush.code !== 0) throw gitFailure('remote set-url --push', setPush)
    }
    const fetch = await runGit(['fetch', '--prune', 'origin'], { cwd: repoDir, token, repoUrl: cfg.repoUrl })
    if (fetch.code !== 0) throw gitFailure('fetch', fetch)
  }
  await runGit(['config', 'user.name', cfg.deviceName], { cwd: repoDir, token })
  await runGit(['config', 'user.email', 'data-sync@localhost'], { cwd: repoDir, token })
  await runGit(['config', 'core.quotepath', 'off'], { cwd: repoDir, token })
  await pinLineEndings(repoDir, token, log)

  const remote = await lsRemoteHeads(cfg, token)
  const branchExists = remote.ok && remote.heads.includes(cfg.branch)
  const branch = cfg.branch
  let localAhead = 0
  if (branchExists) {
    // Local commits the remote does not have are the previous run's snapshot that
    // failed to push. `checkout -B` used to throw them away, which made the
    // recovery in `commitAndPush` unreachable: keep them so the next push sends
    // them instead of losing the commit silently.
    const remoteHead = await runGit(['rev-parse', '--verify', `origin/${branch}^{commit}`], { cwd: repoDir, token })
    const headResult = await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: repoDir, token })
    const currentBranch = await runGit(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoDir, token })
    const onBranch = currentBranch.code === 0 && currentBranch.stdout.trim() === branch
    if (onBranch && remoteHead.code === 0 && headResult.code === 0) {
      const remoteSha = remoteHead.stdout.trim()
      const headSha = headResult.stdout.trim()
      if (headSha !== remoteSha) {
        const ancestor = await runGit(['merge-base', '--is-ancestor', remoteSha, headSha], { cwd: repoDir, token })
        if (ancestor.code === 0) {
          const count = await runGit(['rev-list', '--count', `${remoteSha}..${headSha}`], { cwd: repoDir, token })
          localAhead = count.code === 0 ? Number.parseInt(count.stdout.trim(), 10) || 0 : 0
        }
      }
    }
    const checkout = localAhead > 0
      ? await runGit(['checkout', '-q', branch], { cwd: repoDir, token })
      : await runGit(['checkout', '-q', '-B', branch, `origin/${branch}`], { cwd: repoDir, token })
    if (checkout.code !== 0) throw gitFailure('checkout', checkout)
    if (localAhead > 0 && log) {
      await log.append('info', `${localAhead} local commit(s) on ${branch} are not on the remote yet; keeping them for the next push`)
    }
  } else {
    const checkout = await runGit(['checkout', '-q', '-B', branch], { cwd: repoDir, token })
    if (checkout.code !== 0) throw gitFailure('checkout', checkout)
  }
  return { cloned, branchExists, localAhead, repaired }
}

/** Read `manifest.json` from the remote branch without touching the working tree. */
export async function readRemoteManifest(cfg, token) {
  // `repoUrl` is what tells runGit this command talks to a remote and may attach
  // the credential; without it a private repository cannot be fetched at all.
  const fetch = await runGit(['fetch', '--prune', 'origin'], gitRemoteOptions(cfg, token))
  if (fetch.code !== 0) throw gitFailure('fetch', fetch)
  const commitResult = await runGit(['rev-parse', `origin/${cfg.branch}`], { cwd: cfg.repoDir, token })
  const commit = commitResult.code === 0 ? commitResult.stdout.trim() : ''
  if (commit === '') return { manifest: null, commit: '', missing: true }
  const show = await runGit(['show', `origin/${cfg.branch}:manifest.json`], { cwd: cfg.repoDir, token })
  if (show.code !== 0) return { manifest: null, commit, missing: true }
  try {
    return { manifest: JSON.parse(show.stdout), commit, missing: false }
  } catch {
    throw fail('MANIFEST_INVALID', 'the repository contains a manifest.json that is not valid JSON')
  }
}

/**
 * Make the local clone mirror the remote branch: this plugin only ever commits
 * snapshots it is about to push, so nothing local can be lost here, and it lets
 * the caller read the payload straight from the working tree.
 */
export async function resetToRemote(cfg, token, commit) {
  assertBranch(cfg)
  const fetch = await runGit(['fetch', '--prune', 'origin'], gitRemoteOptions(cfg, token))
  if (fetch.code !== 0) throw gitFailure('fetch', fetch)
  const remote = await lsRemoteHeads(cfg, token)
  if (!remote.ok || !remote.heads.includes(cfg.branch)) {
    return { manifest: null, commit: '', missing: true }
  }
  let target = `origin/${cfg.branch}`
  if (typeof commit === 'string' && commit.trim() !== '') {
    const wanted = commit.trim()
    const verify = await runGit(['rev-parse', '--verify', `${wanted}^{commit}`], { cwd: cfg.repoDir, token })
    if (verify.code !== 0) throw fail('COMMIT_NOT_FOUND', `the repository has no commit "${wanted}"`)
    const resolved = verify.stdout.trim()
    const ancestor = await runGit(['merge-base', '--is-ancestor', resolved, `origin/${cfg.branch}`], { cwd: cfg.repoDir, token })
    if (ancestor.code !== 0) throw fail('COMMIT_UNREACHABLE', 'that commit is not part of the remote branch history')
    target = resolved
  }
  const reset = await runGit(['reset', '--hard', target], { cwd: cfg.repoDir, token })
  if (reset.code !== 0) throw gitFailure('reset', reset)
  const commitResult = await runGit(['rev-parse', 'HEAD'], { cwd: cfg.repoDir, token })
  const headCommit = commitResult.code === 0 ? commitResult.stdout.trim() : ''
  let manifest = null
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(cfg.repoDir, 'manifest.json'), 'utf8'))
  } catch {
    manifest = null
  }
  return { manifest, commit: headCommit, missing: manifest === null }
}

/**
 * Working-tree cleanliness plus the local commit position, so a push whose
 * payload is unchanged can be skipped instead of adding an empty history entry.
 */
export async function repoState(cfg, token) {
  const status = await runGit(['status', '--porcelain'], { cwd: cfg.repoDir, token })
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: cfg.repoDir, token })
  const counts = await runGit(['rev-list', '--count', `origin/${cfg.branch}..HEAD`], { cwd: cfg.repoDir, token })
  return {
    clean: status.code === 0 && status.stdout.trim() === '',
    head: head.code === 0 ? head.stdout.trim() : '',
    ahead: counts.code === 0 ? Number.parseInt(counts.stdout.trim(), 10) || 0 : 0,
  }
}

/**
 * Turn git's push output into something the user can act on.
 *
 * One generic "the remote has commits this machine does not have" message for
 * every failure sends people to `pull` when the real problem is a rejected token
 * or a protected branch, and a pull cannot fix either.
 */
export function classifyPushFailure(stderr, stdout) {
  const text = `${stderr || ''}\n${stdout || ''}`.toLowerCase()
  if (
    /(authentication failed|could not read username|could not read password|permission denied|permission to .* denied|bad credentials|invalid username or password|http 401|http 403|403 forbidden|access denied|repository not found)/.test(
      text,
    )
  ) {
    return {
      code: 'PUSH_AUTH',
      hint: 'the remote rejected the credential; check the stored token (repo scope, not expired) and that the URL names the right repository',
    }
  }
  if (/(non-fast-forward|fetch first|stale info|tip of your current branch is behind)/.test(text)) {
    return {
      code: 'PUSH_REJECTED',
      hint: 'the remote has commits this machine does not have; check the remote and apply a pull before pushing again',
    }
  }
  if (/(protected branch|hook declined)/.test(text)) {
    return {
      code: 'PUSH_REFUSED',
      hint: 'the remote refused the update (branch protection or a server-side hook); this is not a local sync problem',
    }
  }
  if (/(could not resolve host|connection refused|connection timed out|network is unreachable|ssl|could not resolve proxy)/.test(text)) {
    return { code: 'PUSH_NETWORK', hint: 'the remote could not be reached; check the network, the proxy settings and the URL' }
  }
  return { code: 'PUSH_FAILED', hint: '' }
}

/** Stage everything, commit when something changed, and push. */
export async function commitAndPush(cfg, token, message) {
  assertBranch(cfg)
  const push = async (sha) => {
    const result = await runGit(['push', 'origin', `HEAD:${cfg.branch}`], { ...gitRemoteOptions(cfg, token), timeout: 300000 })
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')
      const { code, hint } = classifyPushFailure(result.stderr, result.stdout)
      throw fail(code, `git push failed${detail ? `: ${detail}` : ''}${hint ? `. ${hint}` : ''}`)
    }
    return sha
  }
  const add = await runGit(['add', '-A'], { cwd: cfg.repoDir, token })
  if (add.code !== 0) throw gitFailure('add', add)
  // Git on Windows does not take the executable bit from the filesystem, so the
  // bootstrap installer would be committed as 100644 and `./install.sh` on
  // macOS/Linux would fail with "Permission denied" after a restore. Write the
  // mode into the index explicitly; failure here must never block a push.
  if (exists(path.join(cfg.repoDir, 'bootstrap', 'dsh-data-sync', 'install.sh'))) {
    await runGit(['update-index', '--chmod=+x', 'bootstrap/dsh-data-sync/install.sh'], { cwd: cfg.repoDir, token }).catch(() => {})
  }
  const staged = await runGit(['diff', '--cached', '--quiet'], { cwd: cfg.repoDir, token })
  if (staged.code === 0) {
    // Nothing new to commit — but a previous run may have committed and then
    // failed to push, which leaves the local branch ahead of the remote. Pushing
    // that commit is the difference between "the remote has it" and a lie.
    const head = await runGit(['rev-parse', 'HEAD'], { cwd: cfg.repoDir, token })
    const sha = head.code === 0 ? head.stdout.trim() : ''
    // `origin/<branch>..HEAD` is unusable before the remote branch exists, so
    // count commits that no remote ref contains instead.
    const ahead = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], { cwd: cfg.repoDir, token })
    const count = ahead.code === 0 ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0
    if (count > 0) {
      await push(sha)
      return { commit: sha, pushed: true, upToDate: false, recovered: true }
    }
    return { commit: sha, pushed: false, upToDate: true }
  }
  const commit = await runGit(['commit', '-q', '-m', message], { cwd: cfg.repoDir, token })
  if (commit.code !== 0) throw gitFailure('commit', commit)
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: cfg.repoDir, token })
  const sha = head.code === 0 ? head.stdout.trim() : ''
  await push(sha)
  return { commit: sha, pushed: true, upToDate: false }
}

/**
 * Read branch history from the remote-tracking ref, not from local HEAD.
 *
 * After another machine prunes the remote, local HEAD still points at the
 * rewritten-away history; listing it would show the user snapshots that no
 * longer exist on the branch and that a pull can no longer select.
 */
export async function gitLog(cfg, token, limit) {
  const count = Math.min(100, Math.max(1, limit || 20))
  const branch = String(cfg.branch || '')
  let target = 'HEAD'
  if (branch !== '' && /^[A-Za-z0-9._\/-]+$/.test(branch)) {
    const remoteRef = `origin/${branch}`
    const check = await runGit(['rev-parse', '--verify', remoteRef], { cwd: cfg.repoDir, token })
    if (check.code === 0) target = remoteRef
  }
  const result = await runGit(['log', `-n${count}`, '--format=%H%x1f%aI%x1f%s', target], { cwd: cfg.repoDir, token })
  if (result.code !== 0) return []
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [hash, date, subject] = line.split('\u001f')
      const match = /snapshot[ :]+([0-9]{8}-[0-9]{6}-[0-9a-f]{6})/i.exec(subject || '')
      return { hash: hash || '', date: date || '', message: subject || '', snapshotId: match ? match[1] : '' }
    })
}

export async function aheadBehind(cfg, token) {
  const result = await runGit(['rev-list', '--left-right', '--count', `origin/${cfg.branch}...HEAD`], { cwd: cfg.repoDir, token })
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: cfg.repoDir, token })
  const remoteHead = await runGit(['rev-parse', `origin/${cfg.branch}`], { cwd: cfg.repoDir, token })
  if (result.code !== 0) return { behind: 0, ahead: 0, headCommit: '', remoteHead: '' }
  const [behind, ahead] = result.stdout.trim().split(/\s+/).map((value) => Number.parseInt(value, 10) || 0)
  return {
    behind: behind || 0,
    ahead: ahead || 0,
    headCommit: head.code === 0 ? head.stdout.trim() : '',
    remoteHead: remoteHead.code === 0 ? remoteHead.stdout.trim() : '',
  }
}

/* ------------------------------------------------------- remote retention */

const SNAPSHOT_ID = /snapshot[ :]+([0-9]{8}-[0-9]{6}-[0-9a-f]{6})/i

function snapshotIdOf(subject) {
  const match = SNAPSHOT_ID.exec(String(subject || ''))
  return match ? match[1] : ''
}

export async function fetchRemote(cfg, token) {
  const fetch = await runGit(['fetch', '--prune', 'origin'], gitRemoteOptions(cfg, token))
  if (fetch.code !== 0) throw gitFailure('fetch', fetch)
  return fetch
}

/**
 * Drop remote snapshots older than `days` from the branch history, always
 * keeping the newest `keepLast` snapshots (borg-style `--keep-last`) — the newest
 * one even when it is itself older than the window.
 *
 * Each commit is a complete snapshot, so dropping commits is what reclaims
 * space on the remote; the retained trees are replayed with `commit-tree` and
 * the branch is force-pushed with a lease. A rejected push (protected branch or
 * another machine pushed in between) restores the local branch and reports the
 * failure instead of leaving the clone rewritten.
 */
export async function pruneRemoteHistory(cfg, token, options = {}) {
  assertBranch(cfg)
  const days = Math.max(1, Math.trunc(Number(options.days) || 3))
  const keepLast = Math.max(1, Math.min(50, Math.trunc(Number(options.keepLast) || 1)))
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const cutoff = now - days * 24 * 60 * 60 * 1000
  await fetchRemote(cfg, token)
  const remoteRef = `origin/${cfg.branch}`
  const head = await runGit(['rev-parse', '--verify', remoteRef], { cwd: cfg.repoDir, token })
  if (head.code !== 0) {
    return { pruned: 0, kept: 0, head: '', previousHead: '', snapshotIds: [], skipped: true, error: '', syncWarning: '' }
  }
  const previousHead = head.stdout.trim()
  // Rewriting history resets HEAD onto the rewritten chain. If this clone holds
  // commits no remote has (a human commit, or a second DSH process sharing
  // dataDir), that reset would destroy them and the reflog/gc below would make it
  // permanent — refuse instead of guessing.
  const localOnly = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], { cwd: cfg.repoDir, token })
  const localOnlyCount = localOnly.code === 0 ? Number.parseInt(localOnly.stdout.trim(), 10) || 0 : 0
  if (localOnlyCount > 0) {
    return {
      pruned: 0,
      kept: 0,
      head: previousHead,
      previousHead,
      snapshotIds: [],
      skipped: true,
      error: `this clone has ${localOnlyCount} commit(s) that are not on any remote; refusing to rewrite history until they are pushed`,
      syncWarning: '',
    }
  }
  const list = await runGit(['log', '--first-parent', '--reverse', '--format=%H%x1f%cI', remoteRef], { cwd: cfg.repoDir, token })
  if (list.code !== 0) throw gitFailure('log', list)
  const rows = list.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const [hash, date] = line.split('\u001f')
      const time = Date.parse(date || '')
      return { hash: hash || '', time: Number.isFinite(time) ? time : 0 }
    })
    .filter((row) => row.hash !== '')
  if (rows.length <= 1) {
    return { pruned: 0, kept: rows.length, head: previousHead, previousHead, snapshotIds: [], skipped: true, error: '', syncWarning: '' }
  }
  // rows are oldest → newest: the last `keepLast` rows are recent versions that
  // stay no matter how old they are.
  const keep = rows.filter((row, index) => index >= rows.length - keepLast || row.time >= cutoff)
  if (keep.length === rows.length) {
    return { pruned: 0, kept: rows.length, head: previousHead, previousHead, snapshotIds: [], skipped: true, error: '', syncWarning: '' }
  }
  const dropped = rows.filter((row) => !keep.some((kept) => kept.hash === row.hash))
  const droppedIds = []
  for (const row of dropped) {
    const subject = await runGit(['log', '-1', '--format=%s', row.hash], { cwd: cfg.repoDir, token })
    const id = snapshotIdOf(subject.stdout)
    if (id !== '') droppedIds.push(id)
  }
  let parent = ''
  for (const row of keep) {
    const tree = await runGit(['rev-parse', `${row.hash}^{tree}`], { cwd: cfg.repoDir, token })
    if (tree.code !== 0) throw gitFailure('rev-parse', tree)
    const meta = await runGit(['log', '-1', '--format=%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%B', row.hash], { cwd: cfg.repoDir, token })
    if (meta.code !== 0) throw gitFailure('log', meta)
    const parts = meta.stdout.split('\u001f')
    const message = (parts.slice(6).join('\u001f') || '').trim() || `snapshot: ${snapshotIdOf('') || row.hash.slice(0, 8)}`
    const args = ['commit-tree', tree.stdout.trim()]
    if (parent !== '') args.push('-p', parent)
    args.push('-m', message)
    const made = await runGit(args, {
      cwd: cfg.repoDir,
      token,
      env: {
        GIT_AUTHOR_NAME: parts[0] || cfg.deviceName,
        GIT_AUTHOR_EMAIL: parts[1] || 'data-sync@localhost',
        GIT_AUTHOR_DATE: parts[2] || '',
        GIT_COMMITTER_NAME: parts[3] || parts[0] || cfg.deviceName,
        GIT_COMMITTER_EMAIL: parts[4] || 'data-sync@localhost',
        GIT_COMMITTER_DATE: parts[5] || '',
      },
    })
    if (made.code !== 0 || made.stdout.trim() === '') throw gitFailure('commit-tree', made)
    parent = made.stdout.trim()
  }
  const resetLocal = await runGit(['reset', '--hard', parent], { cwd: cfg.repoDir, token })
  if (resetLocal.code !== 0) throw gitFailure('reset', resetLocal)
  const push = await runGit(
    ['push', `--force-with-lease=refs/heads/${cfg.branch}:${previousHead}`, 'origin', `HEAD:refs/heads/${cfg.branch}`],
    { ...gitRemoteOptions(cfg, token), timeout: 300000 },
  )
  if (push.code !== 0) {
    await runGit(['reset', '--hard', previousHead], { cwd: cfg.repoDir, token })
    const detail = (push.stderr || push.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')
    return { pruned: 0, kept: rows.length, head: previousHead, previousHead, snapshotIds: [], skipped: true, error: detail, syncWarning: '' }
  }
  // Reclaim the objects of the dropped commits locally; the remote garbage
  // collects unreachable objects on its own schedule. Only do this when the
  // clone has nothing of its own to lose: `gc --prune=now` after a reflog expiry
  // is not recoverable.
  const ahead = await runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], { cwd: cfg.repoDir, token })
  const aheadCount = ahead.code === 0 ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0
  if (aheadCount === 0) {
    await runGit(['reflog', 'expire', '--expire=now', '--all'], { cwd: cfg.repoDir, token })
    await runGit(['gc', '--prune=now'], { cwd: cfg.repoDir, token, timeout: 300000 })
  }
  // The branch has already been rewritten and force-pushed at this point: a
  // failure while re-syncing this clone must not be reported as "nothing was
  // deleted" (which is what the caller says for any throw).
  let syncWarning = ''
  try {
    await fetchRemote(cfg, token)
    const synced = await runGit(['rev-parse', remoteRef], { cwd: cfg.repoDir, token })
    if (synced.code === 0) {
      const reset = await runGit(['reset', '--hard', synced.stdout.trim()], { cwd: cfg.repoDir, token })
      if (reset.code !== 0) syncWarning = 'the branch was pruned and pushed, but this clone could not be reset to the new head'
    } else {
      syncWarning = 'the branch was pruned and pushed, but the new head could not be read back locally'
    }
  } catch (error) {
    syncWarning = `the branch was pruned and pushed, but this clone could not be re-synced: ${messageOf(error)}`
  }
  return {
    pruned: dropped.length,
    kept: keep.length,
    head: parent,
    previousHead,
    snapshotIds: droppedIds,
    skipped: false,
    error: '',
    syncWarning,
  }
}

/* --------------------------------------------------------------- GitHub API */

function parseGitHubRepo(repoUrl) {
  const parsed = parseRepoUrl(repoUrl)
  if (!parsed || parsed.host !== 'github.com') return null
  return parsed
}

/**
 * Reduce a repository payload to "may this branch be pushed into without
 * exposing the snapshot?".
 *
 * Returns `null` when the payload says nothing (`unknown`), so the caller can
 * warn instead of guessing. A GitHub *internal* repository reports
 * `private: false` with `visibility: "internal"`: it is not readable from the
 * internet, and refusing it would block a legitimate organisation repository.
 */
export function privateFlagFromRepoPayload(json) {
  if (!json || typeof json.private !== 'boolean') return null
  if (json.private === true) return true
  return json.visibility === 'internal'
}

async function githubRequest(method, url, token) {
  if (!token) throw fail('TOKEN_REQUIRED', 'this action needs a GitHub token')
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-data-sync',
        'content-type': 'application/json',
      },
      body: method === 'POST' ? JSON.stringify({}) : undefined,
      signal: AbortSignal.timeout(15000),
    })
  } catch (error) {
    throw fail('NETWORK', `GitHub API is unreachable: ${messageOf(error)}`)
  }
  if (response.status === 401) throw fail('TOKEN_INVALID', 'GitHub rejected the token (401)')
  if (response.status === 403) throw fail('TOKEN_FORBIDDEN', 'the token is not allowed to do this (403)')
  if (response.status === 404) return { status: 404, json: null }
  if (!response.ok) throw fail('GITHUB_API', `GitHub API returned ${response.status}`)
  const json = await response.json().catch(() => null)
  return { status: response.status, json }
}

/** `{ exists, isPrivate, fullName }` for a github.com repository URL. */
export async function verifyRepoPrivate(repoUrl, token) {
  const parsed = parseGitHubRepo(repoUrl)
  if (!parsed) return { exists: false, isPrivate: false, fullName: '' }
  if (!token) return { exists: false, isPrivate: false, fullName: `${parsed.owner}/${parsed.name}` }
  const { status, json } = await githubRequest('GET', `https://api.github.com/repos/${parsed.owner}/${parsed.name}`, token)
  if (status === 404) return { exists: false, isPrivate: false, fullName: `${parsed.owner}/${parsed.name}` }
  const isPrivate = privateFlagFromRepoPayload(json)
  if (isPrivate === null) {
    // A proxy portal or an unexpected payload: do not claim the repository is public.
    return { exists: true, isPrivate: false, unknown: true, fullName: (json && json.full_name) || `${parsed.owner}/${parsed.name}` }
  }
  return {
    exists: true,
    isPrivate,
    visibility: json && typeof json.visibility === 'string' ? json.visibility : '',
    fullName: json.full_name || `${parsed.owner}/${parsed.name}`,
  }
}

/** Create a **private** repository for the signed-in token and return its URL. */
export async function createPrivateRepo(name, token, description) {
  const clean = String(name || '').trim()
  if (!/^[A-Za-z0-9._-]+$/.test(clean)) throw fail('INVALID_NAME', 'the repository name may only contain letters, digits, dot, dash and underscore')
  let response
  try {
    response = await fetch('https://api.github.com/user/repos', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-data-sync',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: clean, private: true, auto_init: false, description: description || 'DeepSeek Harness configuration and memory snapshot (created by DSH Data Sync)' }),
      signal: AbortSignal.timeout(20000),
    })
  } catch (error) {
    throw fail('NETWORK', `GitHub API is unreachable: ${messageOf(error)}`)
  }
  const json = await response.json().catch(() => null)
  if (response.status === 401) throw fail('TOKEN_INVALID', 'GitHub rejected the token (401)')
  if (response.status === 422) throw fail('REPO_EXISTS', 'a repository with this name already exists for the account')
  if (!response.ok) throw fail('GITHUB_API', `GitHub API returned ${response.status}`)
  if (!json || json.private !== true) throw fail('NOT_PRIVATE', 'GitHub did not confirm the created repository is private')
  return { url: json.html_url, fullName: json.full_name }
}
