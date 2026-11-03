#!/usr/bin/env bash
# Install the DSH Data Sync plugin that sits next to this script.
#
# Run it on the new machine after cloning the private snapshot repository:
#
#   bash install.sh [profile]
#
# (The executable bit is not reliable across git clones / Windows checkouts, so
# docs and BOOTSTRAP.md invoke it through `bash` explicitly. `./install.sh`
# works too when the bit survived.)
#
# `dsh plugin --profile <p> add <path>` installs the package AND (on current
# CLI versions) appends it to the profile's dsh.profile.bundles. The block
# below is a guard for older CLIs and pinned installs: when the bundle is
# missing it registers it by hand, so the package is not installed but never
# loaded. Restoring the snapshot itself stays in Settings -> Data Sync, so the
# human still reviews every file change.
set -euo pipefail

PROFILE="${1:-desktop}"
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_ID="@local/dsh-data-sync"

if [ ! -f "$SOURCE/package.json" ]; then
  echo "not a plugin directory (package.json is missing): $SOURCE" >&2
  exit 1
fi

if ! command -v dsh >/dev/null 2>&1; then
  echo "The 'dsh' command is not on PATH. Install DeepSeek Harness first." >&2
  exit 1
fi

echo "Installing plugin from $SOURCE into profile '$PROFILE' ..."
if ! dsh plugin --profile "$PROFILE" add "$SOURCE"; then
  echo "dsh plugin add failed; the package was not installed. Fix the error above and re-run." >&2
  exit 1
fi

DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_FILE="$DSH_HOME_DIR/profiles/$PROFILE/package.json"
if [ -f "$PROFILE_FILE" ]; then
  # Do not grep for the id: `dsh plugin add` also writes it as a dependency, so a
  # grep would report "already registered" even when dsh.profile.bundles is empty.
  if command -v node >/dev/null 2>&1; then
    node - "$PROFILE_FILE" "$BUNDLE_ID" <<'NODE'
const fs = require('node:fs')
const [file, bundle] = process.argv.slice(2)
// The Host parses this file with JSON.parse, which does not strip a UTF-8 BOM:
// read as utf8 and write plain UTF-8 with LF line endings, no BOM. A BOM left
// behind by an older install.ps1 is repaired instead of aborting the install.
const text = fs.readFileSync(file, 'utf8')
const hadBom = text.charCodeAt(0) === 0xfeff
const json = JSON.parse(hadBom ? text.slice(1) : text)
if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${file} is not a JSON object`)
json.dsh = json.dsh && typeof json.dsh === 'object' ? json.dsh : {}
json.dsh.profile = json.dsh.profile && typeof json.dsh.profile === 'object' ? json.dsh.profile : {}
const bundles = Array.isArray(json.dsh.profile.bundles) ? json.dsh.profile.bundles : []
const missing = !bundles.includes(bundle)
if (missing) {
  bundles.push(bundle)
  json.dsh.profile.bundles = bundles
}
if (missing || hadBom) fs.writeFileSync(file, JSON.stringify(json, null, 2) + '\n')
if (hadBom) console.log(`removed a UTF-8 BOM from ${file} (the Host cannot parse one)`)
console.log(missing ? `Registered ${bundle} in ${file}` : `${bundle} is already registered in ${file}`)
NODE
  else
    echo "node is not available; add \"$BUNDLE_ID\" to dsh.profile.bundles in $PROFILE_FILE by hand." >&2
  fi
else
  echo "Profile file not found: $PROFILE_FILE" >&2
  echo "Add \"$BUNDLE_ID\" to dsh.profile.bundles by hand, then restart DeepSeek Harness." >&2
fi

cat <<'DONE'

Installed. Next steps:
  1. Restart DeepSeek Harness.
  2. Settings -> Data Sync: paste the repository URL and press Connect.
  3. Press Check remote, review the plan, then Apply pull.
DONE
