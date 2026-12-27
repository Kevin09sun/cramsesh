# Sets up LearnHarness on a Windows computer: dependencies, build, and the scheduled task
# that starts it. Safe to run again. Needs git, Node, and a logged-in Claude Code.
# -TasksOnly just (re)registers the task, for example after moving the repo.
param([switch]$TasksOnly)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repo

if (-not $TasksOnly) {
	foreach ($tool in 'git', 'node', 'npm', 'claude') {
		if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is not installed." }
	}
	npm ci --no-fund --no-audit
	if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
	# update.ps1 reinstalls whenever the lockfile differs from this record.
	Set-Content 'node_modules\.cramsesh-installed-lock' (Get-FileHash package-lock.json).Hash
	npm run build
	if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
}

$me = "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
New-Item -ItemType Directory -Force (Join-Path $env:LOCALAPPDATA 'LearnHarnessAutostart') | Out-Null

function New-HiddenAction($script) {
	$arguments = '"' + (Join-Path $PSScriptRoot 'run-hidden.vbs') + '" "' + (Join-Path $PSScriptRoot $script) + '"'
	New-ScheduledTaskAction -Execute 'wscript.exe' -Argument $arguments
}

$serverSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -Priority 5
# Restart-on-failure only covers a failed launch, not a running server that gets killed later.
# The 5-minute trigger brings it back: while the server runs, IgnoreNew makes each firing a no-op.
$serverTriggers = @(
	(New-ScheduledTaskTrigger -AtLogOn -User $me),
	(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
Register-ScheduledTask -TaskName 'LearnHarness' -Force -Principal $principal -Settings $serverSettings `
	-Action (New-HiddenAction 'start-server.cmd') `
	-Trigger $serverTriggers `
	-Description 'Starts the LearnHarness server at logon (127.0.0.1:3000) and restarts it within 5 minutes if it stops.' | Out-Null

$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Update Cramsesh.lnk'))
$shortcut.TargetPath = 'powershell.exe'
$shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'update.ps1') + '"'
$shortcut.WorkingDirectory = $repo
$shortcut.IconLocation = (Join-Path $repo 'build\icon.ico')
$shortcut.Description = 'Update Cramsesh to the newest version on GitHub and restart it'
$shortcut.Save()

Write-Host 'Done. Log out and back in, or run: Start-ScheduledTask LearnHarness'
