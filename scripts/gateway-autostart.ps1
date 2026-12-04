<#
P5.4.4 per-user Windows logon autostart for the Project Comet Gateway.

Registers a Task Scheduler task in the CURRENT USER's own task folder. It does
not require administrator rights and does not use the highest-privilege run
level. Only the Discord Gateway supervisor is started; LINE, Ollama, model
runtimes and background workers are never launched.

Usage (no elevation needed):
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1 -Status
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1 -Unregister

If the machine policy blocks per-user task creation, this script prints the exact
manual steps (Task Scheduler -> Create Task) instead of asking for elevation.
#>
[CmdletBinding()]
param(
    [switch]$Unregister,
    [switch]$Status,
    [string]$TaskName = 'ProjectCometGateway'
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$launcher = Join-Path $PSScriptRoot 'gateway-autostart.cmd'

function Show-Status {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        Write-Output "SCHEDULED_TASK=absent task=$TaskName"
        return
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Output ("SCHEDULED_TASK=present task={0} state={1} lastRun={2} lastResult={3}" -f `
        $TaskName, $task.State, $info.LastRunTime, $info.LastTaskResult)
}

if ($Status) { Show-Status; exit 0 }

if ($Unregister) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Output "UNREGISTERED task=$TaskName"
    } else {
        Write-Output "UNREGISTERED=skipped reason=absent task=$TaskName"
    }
    exit 0
}

if (-not (Test-Path $launcher)) {
    Write-Output "FAILED reason=launcher_missing path=$launcher"
    exit 1
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c "{0}"' -f $launcher) -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# Restart policy lives in gateway-supervisor.js; Task Scheduler only starts it
# once at logon. (A task-level RestartInterval below PT1M is rejected by the
# Task Scheduler XML schema, so it is deliberately not set here.)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -Description 'Project Comet Discord Gateway (Stella). Starts only the gateway supervisor.' `
        -Force | Out-Null
    Write-Output "REGISTERED task=$TaskName scope=current_user logon=at_logon launcher=$launcher"
    Show-Status
} catch {
    Write-Output ("FAILED reason={0}" -f $_.Exception.Message)
    Write-Output 'MANUAL_STEPS:'
    Write-Output '  1. Open Task Scheduler (taskschd.msc) as the current user.'
    Write-Output '  2. Create Task (not Basic Task) named ProjectCometGateway.'
    Write-Output '  3. Triggers -> New -> At log on -> Specific user (current user).'
    Write-Output ('  4. Actions -> New -> Start a program: cmd.exe /c "{0}"' -f $launcher)
    Write-Output ('  5. Start in: {0}' -f $repoRoot)
    Write-Output '  6. Conditions: clear "Start the task only if the computer is on AC power".'
    Write-Output '  7. Settings: "If the task is already running, do not start a new instance".'
    exit 1
}
