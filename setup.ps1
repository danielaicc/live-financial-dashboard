# Windows setup and starter helper invoked by Start Dashboard.bat and Stop Dashboard.bat.
# Finds Node.js 22 or newer in the usual Windows install locations, or explains
# what to install and opens https://nodejs.org, then runs src/cli/launch.js.
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $ScriptDir

function Pause-IfInteractive {
  if ($env:START_DASHBOARD_NO_PAUSE) { return }
  try {
    if (-not [Console]::IsInputRedirected) {
      Write-Host ''
      Read-Host 'Press Enter to close this window' | Out-Null
    }
  } catch {
    # Non-interactive host; skip pause.
  }
}

function Open-DownloadPage {
  param([string]$Url)
  if ($env:START_DASHBOARD_NO_OPEN) { return }
  try {
    Start-Process $Url | Out-Null
  } catch {
    # Ignore on headless machines.
  }
}

function Get-NodeVersionInfo {
  param([string]$BinPath)
  if (-not $BinPath -or -not (Test-Path -LiteralPath $BinPath -PathType Leaf)) {
    return $null
  }
  try {
    $out = (& $BinPath -p 'process.versions.node' 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    $ver = ($out | Select-Object -First 1).ToString().Trim()
    if ($ver -match '^v?(\d+)\.') {
      return [pscustomobject]@{
        Path    = $BinPath
        Version = $ver.TrimStart('v', 'V')
        Major   = [int]$Matches[1]
      }
    }
  } catch {
    return $null
  }
  return $null
}

$Candidates = New-Object System.Collections.Generic.List[string]

if ($env:START_DASHBOARD_NO_NODE) {
  # Test override: simulate a machine with no Node.js installed.
} elseif ($env:START_DASHBOARD_NODE_PATHS) {
  # Test override: semicolon-separated candidate Node binaries.
  foreach ($entry in ($env:START_DASHBOARD_NODE_PATHS -split ';')) {
    $trimmed = $entry.Trim()
    if ($trimmed -and $trimmed -ne '__NONE__') {
      $Candidates.Add($trimmed)
    }
  }
} else {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { $cmd = Get-Command node -ErrorAction SilentlyContinue }
  if ($cmd -and $cmd.Source) { $Candidates.Add($cmd.Source) }

  $fixedPaths = @()
  if ($env:ProgramFiles) { $fixedPaths += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  if (${env:ProgramFiles(x86)}) { $fixedPaths += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
  if ($env:LOCALAPPDATA) {
    $fixedPaths += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    $fixedPaths += (Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe')
  }
  if ($env:USERPROFILE) { $fixedPaths += (Join-Path $env:USERPROFILE '.volta\bin\node.exe') }
  foreach ($p in $fixedPaths) {
    if ($p) { $Candidates.Add($p) }
  }

  $globPatterns = @()
  if ($env:NVM_HOME) { $globPatterns += (Join-Path $env:NVM_HOME '*\node.exe') }
  if ($env:APPDATA) {
    $globPatterns += (Join-Path $env:APPDATA 'nvm\*\node.exe')
    $globPatterns += (Join-Path $env:APPDATA 'fnm\node-versions\*\installation\node.exe')
  }
  if ($env:LOCALAPPDATA) {
    $globPatterns += (Join-Path $env:LOCALAPPDATA 'fnm_multishells\*\node.exe')
    $globPatterns += (Join-Path $env:LOCALAPPDATA 'fnm\node-versions\*\installation\node.exe')
  }
  if ($env:USERPROFILE) {
    $globPatterns += (Join-Path $env:USERPROFILE 'scoop\apps\nodejs*\current\node.exe')
  }

  foreach ($pattern in $globPatterns) {
    try {
      $matches = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue | Sort-Object FullName -Descending
      foreach ($m in $matches) { $Candidates.Add($m.FullName) }
    } catch {
      # Ignore missing directories.
    }
  }
}

$FoundNode = $null
$FoundOldVersion = $null
$Seen = @{}

foreach ($cand in $Candidates) {
  if ($Seen.ContainsKey($cand)) { continue }
  $Seen[$cand] = $true
  $info = Get-NodeVersionInfo -BinPath $cand
  if ($null -eq $info) { continue }
  if ($info.Major -ge 22) {
    $FoundNode = $info.Path
    break
  }
  if (-not $FoundOldVersion) {
    $FoundOldVersion = $info.Version
  }
}

if (-not $FoundNode) {
  Write-Host ''
  if ($FoundOldVersion) {
    Write-Output "Problem: This computer has Node.js $FoundOldVersion, but the dashboard needs Node.js 22 or newer."
    Write-Output 'What to do: Download and install Node.js 22 or newer from https://nodejs.org, then double-click Start Dashboard again.'
  } else {
    Write-Output 'Problem: Node.js is not installed on this computer.'
    Write-Output 'What to do: Download and install Node.js 22 or newer from https://nodejs.org, then double-click Start Dashboard again.'
  }
  Write-Host ''
  Write-Output 'Opening https://nodejs.org in your browser...'
  Open-DownloadPage -Url 'https://nodejs.org'
  Pause-IfInteractive
  exit 1
}

# Make sure npm.cmd next to the chosen Node binary is first on PATH.
$NodeDir = Split-Path -Parent $FoundNode
$env:PATH = "$NodeDir;$env:PATH"

$LaunchScript = Join-Path $ScriptDir 'src\cli\launch.js'
& $FoundNode $LaunchScript @args
$Status = $LASTEXITCODE

if ($Status -ne 0) {
  Pause-IfInteractive
  exit $Status
}

$IsOneShot = $false
foreach ($arg in $args) {
  if ($arg -in @('--stop', '--status', '--autostart-on', '--autostart-off', '--autostart-status', '--check-docker')) {
    $IsOneShot = $true
    break
  }
}

Write-Host ''
if ($IsOneShot) {
  Write-Output 'You can close this window.'
} else {
  Write-Output 'You can close this window; the dashboard stays running in the background.'
}
Pause-IfInteractive
exit 0
