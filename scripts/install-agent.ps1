<#
.SYNOPSIS
  Bootstrap a ssh-mcp-pro outbound agent on a Windows host.

.DESCRIPTION
  Installs the published package, enrolls this machine with a one-time
  enrollment token, and registers a Scheduled Task so the agent reconnects
  at logon and restarts if it stops. Run it once per new device.

  When Node.js is missing, installs the official Active LTS through WinGet. Windows
  may prompt for administrator approval. Never bypass UAC.

  The agent capabilities are fixed by the profile chosen when the enrollment
  token is created on the control plane (read-only / operations / full-admin),
  not by this script.

.PARAMETER Server
  Control plane base URL (required).

.PARAMETER Token
  One-time enrollment token (required).

.PARAMETER Alias
  Agent alias shown in the fleet (default: computer name).

.PARAMETER Version
  Package version to install (default: latest).

.PARAMETER TaskName
  Scheduled Task name (default: ssh-mcp-pro-agent).

.EXAMPLE
  ./install-agent.ps1 -Server https://control-plane -Token <one-time-token>
#>

param(
  [string]$Server = "http://127.0.0.1:3000",
  [string]$Token = "",
  [switch]$Browser,
  [switch]$AutoUpdate,
  [switch]$NoAutoUpdate,
  [string]$Alias = $env:COMPUTERNAME,
  [string]$Version = "latest",
  [string]$TaskName = "ssh-mcp-pro-agent"
)

$ErrorActionPreference = "Stop"

if (-not $Server) {
  $Server = "http://127.0.0.1:3000"
}

function Die($message) {
  Write-Error "install-agent: $message"
  exit 1
}

if ($Token -and $Browser) { Die "-Browser and -Token cannot be combined" }
if ($AutoUpdate -and $NoAutoUpdate) { Die "-AutoUpdate and -NoAutoUpdate cannot be combined" }
$agentConfig = if ($env:SSHAUTOMATOR_AGENT_CONFIG) {
  $env:SSHAUTOMATOR_AGENT_CONFIG
} else {
  Join-Path $HOME ".sshautomator\agent.json"
}
if (($AutoUpdate -or -not $Token) -and (Test-Path -LiteralPath $agentConfig)) {
  Die "This device is already enrolled. Use Recover connection in the dashboard to start the existing agent; do not re-enroll."
}

if ($AutoUpdate) {
  if ($TaskName -ne "ssh-mcp-pro-agent") { Die "Automatic updates require the standard agent task name." }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Die "An existing agent task requires maintenance migration; do not overwrite it."
  }
  if (-not (Get-Command gh.exe -CommandType Application -ErrorAction SilentlyContinue)) {
    Die "Verified automatic updates require GitHub CLI (gh.exe) on PATH. Install GitHub CLI (winget install GitHub.cli), rerun with -NoAutoUpdate for manual updates, or test in foreground with: npx.cmd --yes ssh-mcp-pro@latest remote --server $Server"
  }
}

$nodeBin = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $nodeBin) {
  # WinGet installs the official Node.js Active LTS package. It can require
  # Windows administrator approval; do not bypass UAC or loosen script policy.
  $wingetBin = (Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $wingetBin) {
    Die "Node.js is missing and WinGet is unavailable. Install Node.js LTS from https://nodejs.org/en/download and retry."
  }
  Write-Host "install-agent: installing official Node.js LTS with WinGet (Windows may request administrator approval)"
  & $wingetBin install --id OpenJS.NodeJS.LTS --exact --source winget --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { Die "WinGet Node.js installation failed or was cancelled; install Node.js LTS and retry." }

  # MSI installers update the registry PATH but cannot update this shell's PATH.
  $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = @($env:Path, $machinePath, $userPath) -join ";"
  $nodeBin = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $nodeBin) {
    Die "WinGet completed but Node.js is not on PATH. Reopen PowerShell and rerun the install command."
  }
}
# npm installs both npm.ps1 and npm.cmd. PowerShell may select npm.ps1 even
# when the user's execution policy forbids running scripts; use CMD directly.
$npmCmd = (Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $npmCmd) { Die "npm.cmd was not found; install a supported Node.js release with npm" }

# Single Node support policy matching package.json engines.node (>=24.24.0; tested LTS majors 24, 26).
$nodeVersionParts = (& $nodeBin -p "process.versions.node.split('.').slice(0,3).join('.')").Trim().Split(".")
$nodeMajor = [int]$nodeVersionParts[0]
$nodeMinor = [int]$nodeVersionParts[1]
$nodePatch = [int]$nodeVersionParts[2]
if ($nodeMajor -lt 24 -or ($nodeMajor -eq 24 -and $nodeMinor -lt 24)) {
  Die "Node $(& $nodeBin -v) is below the minimum supported 24.24.0; install Node 24.24.0+ (24 LTS) or 26 LTS"
}
if ($nodeMajor -notin @(24, 26)) {
  Write-Warning "install-agent: Node v$nodeMajor.$nodeMinor.$nodePatch is outside tested LTS majors (24, 26)."
}

Write-Host "install-agent: installing ssh-mcp-pro@$Version globally"
& $npmCmd install -g "ssh-mcp-pro@$Version"
if ($LASTEXITCODE -ne 0) { Die "npm install failed" }

# Use the same CMD executable for enrollment and the scheduled background task.
# Unlike npm's PowerShell wrapper, this works under a restricted script policy.
$agentCmd = (Get-Command ssh-mcp-pro-agent.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $agentCmd) { Die "ssh-mcp-pro-agent.cmd not found on PATH after install" }

# No explicit choice: a new device updates itself when the installed agent can
# verify releases here. An existing enrollment or task is left as it is.
$autoOptional = $false
if (-not $AutoUpdate -and -not $NoAutoUpdate -and $TaskName -eq "ssh-mcp-pro-agent" -and
    -not (Test-Path -LiteralPath $agentConfig) -and
    -not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
  Write-Host "install-agent: checking whether this computer can verify automatic updates"
  # A failing native command that writes to stderr must not stop the script here.
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & $agentCmd update auto-preflight 2>$null | Out-Null
  $autoOptional = $LASTEXITCODE -eq 0
  $ErrorActionPreference = $previousPreference
  if (-not $autoOptional) {
    Write-Host "install-agent: automatic updates are off (they need a recent GitHub CLI); installing with manual updates"
  }
}

Write-Host "install-agent: checking enrollment as alias '$Alias'"
if ($Token) {
  & $agentCmd enroll --server $Server --token $Token --alias $Alias
} else {
  Write-Host "install-agent: starting browser enrollment approval"
  & $agentCmd enroll --server $Server --browser --alias $Alias
}
if ($LASTEXITCODE -ne 0) { Die "enrollment failed" }

if ($AutoUpdate -or $autoOptional) {
  Write-Host "install-agent: preparing verified automatic update supervisor"
  & $agentCmd update install-windows
  if ($LASTEXITCODE -eq 0) {
    Write-Host "install-agent: connected; verified automatic stable updates enabled"
    exit 0
  }
  # Only an optional attempt that left no task behind may continue manually.
  if (-not $autoOptional -or (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    Die "Verified supervisor setup was not confirmed; enrollment is preserved."
  }
  Write-Warning "install-agent: automatic updates could not be set up; continuing with manual updates"
  & $agentCmd update auto-disable | Out-Null
}

# /d skips user AutoRun commands; /s ensures a quoted path survives /c.
$taskArguments = '/d /s /c ""{0}" run"' -f $agentCmd
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $taskArguments
$trigger = New-ScheduledTaskTrigger -AtLogOn
# Keep the persistent outbound agent alive beyond Task Scheduler's 72-hour default.
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "ssh-mcp-pro outbound agent" `
  -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName

Write-Host "install-agent: scheduled task '$TaskName' registered and started"
Write-Host "install-agent: done. Verify with: ssh-mcp-pro-agent status"
