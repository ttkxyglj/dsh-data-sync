# Install the DSH Data Sync plugin that sits next to this script.
#
# Run it on the new machine after cloning the private snapshot repository:
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Profile desktop
# or, when powershell is not on PATH:
#   pwsh -File install.ps1 -Profile desktop
#
# `dsh plugin --profile <p> add <path>` installs the package AND (on current
# CLI versions) appends it to the profile's dsh.profile.bundles. The block
# below is a guard for older CLIs and pinned installs: when the bundle is
# missing it registers it by hand, so the package is not installed but never
# loaded. Restoring the snapshot itself stays in Settings -> Data Sync, so the
# human still reviews every file change.
param(
  [string]$Profile = 'desktop',
  [string]$Source = $PSScriptRoot
)

$ErrorActionPreference = 'Stop'
$bundleId = '@local/dsh-data-sync'

if (-not (Test-Path (Join-Path $Source 'package.json'))) {
  throw "not a plugin directory (package.json is missing): $Source"
}

$dsh = Get-Command dsh -ErrorAction SilentlyContinue
if (-not $dsh) {
  Write-Host 'The `dsh` command is not on PATH.' -ForegroundColor Yellow
  Write-Host 'Install DeepSeek Harness first, open a new terminal where `dsh --version` works, then run this script again.'
  exit 1
}

Write-Host "Installing plugin from $Source into profile '$Profile' ..."
& $dsh.Source plugin --profile $Profile add $Source
if ($LASTEXITCODE -ne 0) {
  throw "dsh plugin add failed with exit code $LASTEXITCODE"
}

# Register the bundle, otherwise the package is installed but never loaded.
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profileFile = Join-Path $dshHome "profiles/$Profile/package.json"
if (Test-Path $profileFile) {
  # A BOM left behind by an older version of this script is repaired below
  # instead of aborting the install.
  $rawBytes = [System.IO.File]::ReadAllBytes($profileFile)
  $hadBom = $rawBytes.Length -ge 3 -and $rawBytes[0] -eq 0xEF -and $rawBytes[1] -eq 0xBB -and $rawBytes[2] -eq 0xBF
  # -Encoding UTF8 matters: Windows PowerShell 5.1 reads a BOM-less file as ANSI
  # otherwise, which mojibakes any non-ASCII path in the manifest.
  $json = Get-Content $profileFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $json.PSObject.Properties['dsh']) {
    $json | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{})
  }
  if (-not $json.dsh.PSObject.Properties['profile']) {
    $json.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{})
  }
  if (-not $json.dsh.profile.PSObject.Properties['bundles']) {
    $json.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @()
  }
  $bundles = @($json.dsh.profile.bundles)
  $changed = $bundles -notcontains $bundleId
  if ($changed) {
    $bundles += $bundleId
    $json.dsh.profile.bundles = $bundles
  }
  if ($changed -or $hadBom) {
    # Windows PowerShell 5.1's `Set-Content -Encoding utf8` writes a UTF-8 BOM,
    # and the Host parses this file with JSON.parse, which does not strip one:
    # a BOM here makes the whole profile refuse to boot. Write UTF-8 without a
    # BOM (and LF line endings, like the Host's own writer) through .NET, and
    # verify the bytes afterwards. Do not "simplify" this back to Set-Content.
    $text = ($json | ConvertTo-Json -Depth 20) -replace "`r`n", "`n"
    if (-not $text.EndsWith("`n")) { $text += "`n" }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($profileFile, $text, $utf8NoBom)
    $bytes = [System.IO.File]::ReadAllBytes($profileFile)
    if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
      throw "writing $profileFile produced a UTF-8 BOM; the Host would refuse to parse it"
    }
    if ($hadBom) { Write-Host "Removed a UTF-8 BOM from $profileFile (the Host cannot parse one)" }
  }
  if ($changed) { Write-Host "Registered $bundleId in $profileFile" }
  else { Write-Host "$bundleId is already registered in $profileFile" }
} else {
  Write-Host "Profile file not found: $profileFile" -ForegroundColor Yellow
  Write-Host "Add `"$bundleId`" to dsh.profile.bundles by hand, then restart DeepSeek Harness."
}

Write-Host ''
Write-Host 'Installed. Next steps:' -ForegroundColor Green
Write-Host '  1. Restart DeepSeek Harness.'
Write-Host '  2. Settings -> Data Sync: paste the repository URL and press Connect.'
Write-Host '  3. Press Check remote, review the plan, then Apply pull.'
