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
    Die "Verified automatic updates require trusted GitHub CLI on PATH. Install it or choose manual setup."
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

# WebSocket is exposed as a global from Node 22.22+ (and all of 23/24+).
$nodeMajor = [int](& $nodeBin -p "process.versions.node.split('.')[0]")
$nodeMinor = [int](& $nodeBin -p "process.versions.node.split('.')[1]")
if ($nodeMajor -lt 22 -or ($nodeMajor -eq 22 -and $nodeMinor -lt 22)) {
  Die "Node $(& $nodeBin -v) is too old; install Node 22.22+ or 24/26 LTS"
}

Write-Host "install-agent: installing ssh-mcp-pro@$Version globally"
& $npmCmd install -g "ssh-mcp-pro@$Version"
if ($LASTEXITCODE -ne 0) { Die "npm install failed" }

# Use the same CMD executable for enrollment and the scheduled background task.
# Unlike npm's PowerShell wrapper, this works under a restricted script policy.
$agentCmd = (Get-Command ssh-mcp-pro-agent.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $agentCmd) { Die "ssh-mcp-pro-agent.cmd not found on PATH after install" }

Write-Host "install-agent: checking enrollment as alias '$Alias'"
if ($Token) {
  & $agentCmd enroll --server $Server --token $Token --alias $Alias
} else {
  Write-Host "install-agent: starting browser enrollment approval"
  & $agentCmd enroll --server $Server --browser --alias $Alias
}
if ($LASTEXITCODE -ne 0) { Die "enrollment failed" }

if ($AutoUpdate) {
  Write-Host "install-agent: preparing verified automatic update supervisor"
  $prepared = & $agentCmd update prepare-windows-task
  if ($LASTEXITCODE -ne 0) { Die "Verified supervisor preparation failed; enrollment is preserved." }
  $task = ($prepared -join [Environment]::NewLine) | ConvertFrom-Json
  if (-not $task.execute -or -not $task.arguments -or $task.activation -ne "not_performed") {
    Die "Invalid prepared native task; enrollment is preserved."
  }
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Die "An existing task appeared during preparation. Do not overwrite it."
  }
  $action = New-ScheduledTaskAction -Execute $task.execute -Argument $task.arguments
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -StartWhenAvailable -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "ssh-mcp-pro verified agent supervisor" | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "install-agent: verified automatic update task started. Verify that the device becomes Online in the dashboard."
  exit 0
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
