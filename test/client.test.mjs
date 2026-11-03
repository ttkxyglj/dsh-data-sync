/**
 * Static contract regression tests for the Data Sync Client half.
 *
 * No browser and no React: these tests read `plugin/client.js` as text and assert the
 * properties the audit fixed. Every assertion names the bug it guards, so a regression
 * fails with a message that says what broke instead of "expected true".
 *
 * Run: node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = path.join(here, '..', 'client.js')
// Normalise line endings: the source may be checked out with CRLF, and the assertions
// below are line-shaped in a few places.
const source = readFileSync(CLIENT_PATH, 'utf8').replace(/\r\n?/g, '\n')

/* ------------------------------------------------------------------ helpers */

/** Extract one balanced object literal that follows `marker` (string/comment aware). */
function extractObject(text, marker) {
  const start = text.indexOf(marker)
  assert.ok(start >= 0, `marker ${JSON.stringify(marker)} not found in client.js`)
  const open = text.indexOf('{', start + marker.length)
  assert.ok(open >= 0, `no object literal after ${JSON.stringify(marker)}`)
  let depth = 0
  let quote = ''
  let lineComment = false
  let blockComment = false
  for (let at = open; at < text.length; at += 1) {
    const char = text[at]
    const next = text[at + 1]
    if (lineComment) {
      if (char === '\n') lineComment = false
      continue
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false
        at += 1
      }
      continue
    }
    if (quote !== '') {
      if (char === '\\') at += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === '/' && next === '/') {
      lineComment = true
      at += 1
      continue
    }
    if (char === '/' && next === '*') {
      blockComment = true
      at += 1
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open, at + 1)
    }
  }
  throw new Error(`unterminated object literal after ${JSON.stringify(marker)}`)
}

function parseObject(literal) {
  // The dictionaries are plain object literals; `new Function` keeps the file's real
  // text authoritative instead of duplicating the keys in this test.
  return new Function(`return (${literal})`)()
}

const en = parseObject(extractObject(source, 'const en = '))
const zh = parseObject(extractObject(source, 'const zh = '))

function placeholders(text) {
  return [...String(text).matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
}

function countMatches(text, pattern) {
  return [...text.matchAll(pattern)].length
}

/** Every `t('key', { vars })` call site: key plus the variable names it supplies. */
function callSites(text) {
  const sites = []
  const pattern = /\bt\(\s*'([A-Za-z0-9_]+)'\s*,\s*\{/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const open = pattern.lastIndex - 1
    let depth = 0
    let end = open
    for (; end < text.length; end += 1) {
      const char = text[end]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          end += 1
          break
        }
      }
    }
    const literal = text.slice(open, end)
    const names = new Set()
    for (const named of literal.matchAll(/([A-Za-z_$][\w$]*)\s*:/g)) names.add(named[1])
    for (const short of literal.matchAll(/(?:^|[,{])\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/g)) names.add(short[1])
    sites.push({ key: match[1], supplied: names })
  }
  return sites
}

function sliceBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker ${JSON.stringify(startMarker)}`)
  const end = text.indexOf(endMarker, start + startMarker.length)
  assert.ok(end >= 0, `missing end marker ${JSON.stringify(endMarker)}`)
  return text.slice(start, end)
}

/* ------------------------------------------------------- A1 / keepLast retention */

test('A1: the form carries keepLast on first load (initial state)', () => {
  assert.match(
    source,
    /remoteRetention:\s*\{\s*enabled:\s*true,\s*days:\s*3,\s*keepLast:\s*3\s*\}/,
    'the initial formState must seed remoteRetention.keepLast, otherwise the first Save wipes it',
  )
})

test('A1: load() backfills keepLast from status', () => {
  const mapping = sliceBetween(source, 'remoteRetention: data.remoteRetention', 'setLoadError(')
  assert.match(mapping, /keepLast:\s*data\.remoteRetention\.keepLast\s*\|\|\s*3/, 'load() must copy status.remoteRetention.keepLast into the form')
})

/* ------------------------------------------------ A2 / pull plan action list */

test('A2: the pull plan renders a per-file action list, not only counts', () => {
  assert.match(source, /const planActionRows = plan && Array\.isArray\(plan\.actions\)/, 'plan actions must be materialised as rows')
  assert.match(source, /planActionRows\.filter|filter\(\(row\) => row && row\.action !== 'same'\)/, 'same rows are noise: the list must keep add/update')
  assert.match(source, /planActionRows\.slice\(0, 100\)/, 'the list is capped at 100 rows')
  assert.match(source, /t\(`action_\$\{row\.action\}`\)/, 'each row must use the action_add/action_update dictionary entries')
  assert.match(source, /'data-kind': row\.action/, 'each row must use the .dsh-sync-badge[data-kind] styling')
  assert.match(source, /t\('planTitle'\)/, 'the plan block must carry its title (planTitle was dead before)')
  assert.match(source, /t\('planMore', \{ count: planActionRows\.length - planShown \}\)/, 'rows beyond the cap must be announced')
})

test('A2: the apply confirmation no longer references an unlisted set', () => {
  // The confirm text says "the listed files"; the list must therefore exist nearby.
  assert.match(source, /applyConfirm/, 'confirm copy must still be shown')
  const block = sliceBetween(source, 'const planBlock = plan', 'const actionsCard')
  assert.match(block, /showPlanActions/, 'the plan block must own the collapsible file list')
})

/* ------------------------------------------------------ A3 / single config write */

test('A3: connecting saves the token only (repoUrl/branch go through init)', () => {
  const connect = sliceBetween(source, 'const connect = async () => {', 'const doPreview')
  assert.match(connect, /if \(form\.token\.trim\(\) !== '' \|\| form\.tokenClear === true\)/, 'the pre-save must be conditional on a token change')
  assert.match(connect, /api\.saveConfig\(\{ token: form\.token, tokenClear: form\.tokenClear \}\)/, 'the pre-save payload must contain only token fields')
  assert.match(connect, /api\.init\(\{ repoUrl: form\.repoUrl\.trim\(\), branch: form\.branch\.trim\(\) \}\)/, 'init persists repoUrl and branch itself')
  assert.doesNotMatch(source, /api\.saveConfig\(\{ repoUrl: form\.repoUrl/, 'a URL save before init would write the config twice')
})

/* --------------------------------------------------------- A4 / preview cap */

test('A4: the preview file list shows every row the Host sent and says what was withheld', () => {
  assert.match(source, /previewFileRows\.slice\(0, 300\)/, 'the render cap must match the Host cap of 300')
  assert.match(source, /preview\.truncated === true \|\| preview\.count > previewShown/, 'truncation must be detected from the contract field')
  assert.match(source, /t\('filesMore', \{ shown: previewShown, total:/, 'a "showing N of M" line must be rendered')
  assert.doesNotMatch(source, /preview\.files\.slice\(0, 60\)/, 'the silent 60-row cut is gone')
})

/* ------------------------------------------------------ A5 / stale error banner */

test('A5: a successful refresh clears the failure banner', () => {
  const load = sliceBetween(source, 'const load = React.useCallback', 'React.useEffect(')
  assert.match(load, /setError\(''\)/, 'load() success must clear `error`, otherwise one transient refresh failure sticks forever')
})

/* ------------------------------------------------- A6 / status data actually shown */

test('A6: the subtitle shows device, repository and last push', () => {
  assert.match(source, /t\('subtitle', \{\s*device: current\.deviceName/, 'subtitle must keep the device')
  assert.match(source, /repo: repoLabel\(current\.repoUrl\)/, 'subtitle must name the repository (host/owner/repo)')
  assert.match(source, /t\('lastPush', \{ when: formatTime\(current\.lastPush\.at\) \}\)/, 'subtitle must show when the last push happened')
  assert.match(source, /t\('lastPushNever'\)/, 'an un-pushed machine needs an explicit "no push yet" instead of an empty slot')
})

test('A6: the backups card shows the rotation total', () => {
  assert.match(source, /t\('backupSummary', \{ count: current\.backupCount \|\| 0, size: formatBytes\(current\.backupBytes\) \}\)/)
})

/* -------------------------------------------------------- A7 / result warnings */

test('A7: save() and connect() render the Status.warnings the Host returns', () => {
  const save = sliceBetween(source, 'const save = () =>', 'const connect = async')
  assert.match(save, /setStatusWarnings\(Array\.isArray\(data\.warnings\) \? data\.warnings : \[\]\)/, 'a save result carries warnings (no token, unverified visibility) that must be shown')
  const connect = sliceBetween(source, 'const connect = async () => {', 'const doPreview')
  assert.match(connect, /setStatusWarnings\(Array\.isArray\(saved\.warnings\) \? saved\.warnings : \[\]\)/, 'the token-save result carries warnings too')
  // Status warnings live in their own slot and are merged at render time, so the refresh an
  // action triggers at the end cannot wipe the action's own warnings before they are read.
  assert.match(source, /warningList\(\[\.\.\.new Set\(\[\.\.\.statusWarnings, \.\.\.warnings\]\)\]\)/, 'both warning slots must be rendered together')
})

/* ------------------------------------------------------ A8 / interval dropdown */

test('A8: a configured interval outside the menu gets a real option', () => {
  assert.match(source, /const intervalChoices = \[1, 6, 12, 24, 168\]\.includes\(intervalHours\)/, 'the current value must be checked against the menu')
  assert.match(source, /\[1, 6, 12, 24, 168, intervalHours\]\.sort/, 'a value like 48h must be inserted as its own option instead of displaying 1h')
  assert.match(source, /value: intervalHours,/, 'the select must be driven by the computed value')
})

/* --------------------------------------------------- A9 / numeric inputs do not snap */

test('A9: emptying a numeric field keeps it empty instead of snapping to a default', () => {
  assert.match(source, /keepSnapshots: event\.target\.value === '' \? '' : Number\(event\.target\.value\)/, 'keepSnapshots must allow an empty intermediate state')
  assert.match(source, /days: event\.target\.value === '' \? '' : Number\(event\.target\.value\)/, 'retention days must allow an empty intermediate state')
  assert.match(source, /keepLast: event\.target\.value === '' \? '' : Number\(event\.target\.value\)/, 'keepLast must allow an empty intermediate state')
  assert.doesNotMatch(source, /Number\(event\.target\.value\) \|\| 10/, 'the old keepSnapshots default-on-clear is gone')
  assert.doesNotMatch(source, /Number\(event\.target\.value\) \|\| 3/, 'the old retention default-on-clear is gone')
  assert.match(source, /function buildSavePayload\(form\)/, 'blank numeric fields must be dropped at submit time')
  assert.match(source, /delete payload\.keepSnapshots/, 'a blank keepSnapshots must not be sent as a value')
})

/* ------------------------------------------------------ A10 / refresh vs. form */

test('A10: a background refresh no longer disables the whole form', () => {
  assert.match(source, /const disabled = busy !== ''\n/, 'form controls must only be blocked by a running action')
  assert.match(source, /const refreshDisabled = disabled \|\| refreshing/, 'only the refresh button reflects the refresh state')
  assert.match(source, /disabled: refreshDisabled/, 'the refresh button must use the refresh-specific flag')
})

/* ---------------------------------------------------------- A11 / stale panels */

test('A11: applying a pull clears the pre-pull verify result', () => {
  const finish = sliceBetween(source, 'const finishApply =', 'const doApply =')
  assert.match(finish, /setVerify\(null\)/, 'a verify taken before the pull describes the old machine state')
  assert.match(finish, /setPlan\(null\)/, 'the plan is consumed by the apply')
})

test('A11: pushing clears the preview/verify panels', () => {
  const push = sliceBetween(source, 'const doPush =', 'const doCheck =')
  assert.match(push, /setPreview\(null\)/, 'the preview snapshot id is stale after a push')
  assert.match(push, /setVerify\(null\)/, 'the verified remote snapshot changed after a push')
})

/* ------------------------------------------------------------ A12 / dirty form */

test('A12: only a successful save clears the dirty flag', () => {
  const occurrences = countMatches(source, /dirtyRef\.current = false/g)
  assert.equal(occurrences, 1, 'push/connect must not clear dirty: that would silently discard unsaved edits')
  const save = sliceBetween(source, 'const save = () =>', 'const connect = async')
  assert.match(save, /dirtyRef\.current = false/, 'the single occurrence must live in save()')
})

/* ------------------------------------------------------- A13 / size formatting */

test('A13: formatBytes has a GiB tier and survives odd inputs', () => {
  const fn = sliceBetween(source, 'function formatBytes(bytes)', 'function repoLabel')
  assert.match(fn, /GiB/, '5.5 GiB must not render as 5632.0 MiB')
  assert.match(fn, /Number\.isFinite\(raw\)/, 'NaN/Infinity must not reach the output')
  assert.match(fn, /raw > 0 \? raw : 0/, 'negative byte counts must clamp to zero')
  assert.doesNotMatch(fn, /Number\(bytes\) \|\| 0/, 'the old NaN-to-zero shim is replaced by the explicit clamp')
})

/* ------------------------------------------------------ A14 / manual remote refresh */

test('A14: the Refresh button asks the Host to re-check the remote', () => {
  assert.match(source, /api\.status\(refreshRemote \? \{ refreshRemote: true \} : \{\}\)/, 'status must forward refreshRemote')
  const manual = countMatches(source, /void load\(\{ refreshRemote: true \}\)/g)
  assert.equal(manual, 2, 'both refresh affordances (header and failure page) must force a remote check')
  const interval = sliceBetween(source, 'const timer = setInterval', 'return () => clearInterval(timer)')
  assert.match(interval, /void load\(\)/, 'the background tick keeps the cheap status call')
  assert.doesNotMatch(interval, /refreshRemote/, 'the 60s background tick must not force a network remote check')
})

test('A14b: dates follow the injected locale, not the navigation-label side effect', () => {
  assert.match(source, /inject: \(\) => \(\{ api, activeLocale: \(\) => activeLocaleCode\(ctx\) \}\)/, 'the slot must inject a live locale reader')
  assert.match(source, /props\.activeLocale/, 'the component must read that reader')
  const tag = sliceBetween(source, 'const localeTag = () =>', 'const formatTime')
  assert.match(tag, /\/\^en\/i\.test\(code\)/, 'localeTag must derive from the live code with the dictionary as fallback')
})

/* ----------------------------------------------------- A15 / load failures shown */

test('A15: backup and history load failures are shown, not disguised as "empty"', () => {
  assert.match(source, /setBackupsLoadError\(errorMessage\(caught\)\)/, 'a failed backups() must set an error state')
  assert.match(source, /setHistoryLoadError\(errorMessage\(caught\)\)/, 'a failed history() must set an error state')
  assert.match(source, /t\('backupsError', \{ message: backupsLoadError \}\)/, 'the backups card must render the failure')
  assert.match(source, /historyLoadError \|\| history\.error/, 'the history card must prefer the RPC failure')
})

/* ------------------------------------------------------ A16 / URL gate */

test('A16: a credential-bearing or malformed repo URL is refused before any RPC', () => {
  assert.match(source, /function repoUrlProblem\(repoUrl\)/, 'the URL gate must exist')
  assert.match(source, /url\.username !== '' \|\| url\.password !== ''/, 'URL userinfo must be rejected')
  assert.match(source, /const problem = repoUrlProblem\(form\.repoUrl\)/, 'connect must consult the gate')
  assert.match(source, /t\('urlCredentials'\)/, 'a credential URL needs its own i18n message')
  assert.match(source, /t\('invalidUrl'\)/, 'a malformed URL needs its own i18n message')
  const connect = sliceBetween(source, 'const connect = async () => {', 'const doPreview')
  const gateAt = connect.indexOf('repoUrlProblem(form.repoUrl)')
  const saveAt = connect.indexOf('api.saveConfig')
  assert.ok(gateAt >= 0 && saveAt > gateAt, 'the gate must run before the first write')
})

/* --------------------------------------------------------- A17 / skipped files */

test('A17: PullResult.skipped is rendered; the non-existent plan.skipped branch is gone', () => {
  assert.doesNotMatch(source, /plan\.skipped/, 'PullPlan has no `skipped` field: that branch could never run')
  const finish = sliceBetween(source, 'const finishApply =', 'const doApply =')
  assert.match(finish, /Array\.isArray\(result\.skipped\)/, 'the real skipped list must be rendered')
  assert.match(finish, /t\('skippedOne', \{/, 'each skipped file must be named')
})

/* -------------------------------------- A2/A3 (remote wiring) / namespace + unmount */

test('A2-remote: the namespace is read through the flat service key', () => {
  assert.match(source, /const remoteKey = `remote\.\$\{NS\}`/, 'the Host key is one flat string')
  assert.match(source, /ctx\.inject\(\[remoteKey\]/, 'inject the flat key')
  assert.match(source, /scope\[remoteKey\]/, 'read the flat key off the injected scope')
  assert.doesNotMatch(source, /ready\.remote\[NS\]/, 'ready.remote[NS] is always undefined: cordis does not split the dot')
  assert.doesNotMatch(source, /namespaceReady/, 'the dead 8-second wait for that promise is removed')
  assert.doesNotMatch(source, /did not mount within 8s/, 'the dead timeout branch is removed')
})

test('A3-remote: the $mount disposer is returned from the effect', () => {
  assert.match(source, /ctx\.effect\(\(\) => \(\) => \{\s*mounted/, 'the effect must return a cleanup that unmounts')
  assert.match(source, /\.then\(\(dispose\) => \(typeof dispose === 'function' \? dispose\(\) : undefined\)\)/, 'the async disposer must be awaited as a promise')
  assert.doesNotMatch(source, /mounted\.catch\(\(\) => \{\}\)/, 'a swallowed mount rejection hides the real cause')
  assert.match(source, /const mountFailure = mounted\.then\(/, 'the mount rejection must be recorded once')
  assert.match(source, /const failure = await mountFailure/, 'callers must receive that recorded failure')
})

/* --------------------------------------------------------------- i18n wiring */

test('i18n: en and zh expose the same key set', () => {
  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  assert.deepEqual(zhKeys, enKeys, 'a key missing from one dictionary renders the raw key or the wrong language')
})

test('i18n: every dictionary entry is a non-empty string', () => {
  for (const [locale, dict] of [['en', en], ['zh', zh]]) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, 'string', `${locale}.${key} must be a string`)
      assert.ok(value.trim() !== '', `${locale}.${key} must not be empty`)
    }
  }
})

test('i18n: both dictionaries declare the same placeholders per key', () => {
  for (const key of Object.keys(en)) {
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `placeholder mismatch for ${key}`)
  }
})

test('i18n: every t() call site resolves to a real key with all its placeholders supplied', () => {
  const sites = callSites(source)
  assert.ok(sites.length >= 30, `expected to find the page's t(key, vars) call sites, found ${sites.length}`)
  for (const site of sites) {
    assert.ok(Object.prototype.hasOwnProperty.call(en, site.key), `t('${site.key}') has no en entry`)
    assert.ok(Object.prototype.hasOwnProperty.call(zh, site.key), `t('${site.key}') has no zh entry`)
    const missing = placeholders(en[site.key]).filter((name) => !site.supplied.has(name))
    assert.deepEqual(missing, [], `t('${site.key}') leaves ${missing.join(', ')} visible as a literal placeholder`)
  }
})

test('i18n: the dynamic action_ keys the plan list uses all exist', () => {
  for (const action of ['add', 'update', 'same']) {
    assert.ok(Object.prototype.hasOwnProperty.call(en, `action_${action}`), `missing en action_${action}`)
    assert.ok(Object.prototype.hasOwnProperty.call(zh, `action_${action}`), `missing zh action_${action}`)
  }
})

/* ------------------------------------------------------------- file sanity */

test('the Client half still registers one Settings section with the contract id', () => {
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/, 'the browser module loader entry must stay')
  assert.match(source, /id: 'data-sync'/, 'the Settings section id is part of the contract')
  assert.match(source, /order: 26/, 'the Settings section order is part of the contract')
  assert.match(source, /locale: LOCALE_NS/, 'the section must declare its locale namespace')
  assert.match(source, /const NS = 'dataSync'/, 'the Remote namespace is part of the contract')
  assert.match(source, /const NAME = '@local\/dsh-data-sync'/, 'the package name keys the codec type symbols')
})
