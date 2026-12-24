# 예전 이름(ADE Next, Codex Next)의 예약 작업과 위젯이 ADE Blue로 넘어가는지 본다.
# 스크립트를 임시 폴더에 복사하고 작업 스케줄러 명령을 메모리의 가짜 목록으로 바꿔 돌린다. 이 PC의 예약 작업과 위젯은 읽지도 바꾸지도 않는다.
# 실행: powershell -NoProfile -ExecutionPolicy Bypass -File "검증\예약 작업 이전 검사.ps1"
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$root = Join-Path ([IO.Path]::GetTempPath()) ('adeblue-task-test-' + [guid]::NewGuid().ToString('N'))
$mySid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$otherExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
$script:checks = 0
function Assert([bool]$Ok, [string]$Name) { if (!$Ok) { throw "실패: $Name`n남은 작업: $((Names) -join ', ')`n부른 순서: $($global:calls -join ' > ')" }; $script:checks++ }

# 모듈을 먼저 읽어 둔다. 나중에 자동으로 읽히면 아래의 가짜 명령을 덮는다.
Import-Module ScheduledTasks
$global:tasks = [Collections.Generic.List[object]]::new()
$global:calls = [Collections.Generic.List[string]]::new()
$global:refuseRegister = $false
function global:Get-ScheduledTask { [CmdletBinding()] param($TaskName, $TaskPath) $global:tasks.ToArray() | Where-Object { !$TaskName -or $_.TaskName -eq $TaskName } }
function global:Get-ScheduledTaskInfo { [CmdletBinding()] param($TaskName) [pscustomobject]@{ LastRunTime = $null; LastTaskResult = 0; NextRunTime = $null } }
function global:Stop-ScheduledTask { [CmdletBinding()] param($TaskName, $TaskPath) $global:calls.Add("stop $TaskName"); foreach ($t in $global:tasks) { if ($t.TaskName -eq $TaskName) { $t.State = 'Ready' } } }
function global:Unregister-ScheduledTask { [CmdletBinding(SupportsShouldProcess)] param($TaskName, $TaskPath) $global:calls.Add("remove $TaskName"); [void]$global:tasks.RemoveAll([Predicate[object]] { param($t) $t.TaskName -eq $TaskName }) }
function global:Register-ScheduledTask {
    [CmdletBinding()] param($TaskName, $TaskPath, $Description, $Action, $Trigger, $Principal, $Settings, [switch]$Force)
    if ($global:refuseRegister) { throw '액세스가 거부되었습니다.' }
    $global:calls.Add("add $TaskName")
    [void]$global:tasks.RemoveAll([Predicate[object]] { param($t) $t.TaskName -eq $TaskName })
    $user = if ($Principal) { $Principal.UserId } else { [Security.Principal.WindowsIdentity]::GetCurrent().Name }
    $global:tasks.Add([pscustomobject]@{ TaskName = $TaskName; Description = $Description; State = 'Ready'; Principal = [pscustomobject]@{ UserId = $user }; Actions = @($Action); Settings = $Settings })
}

function Names { @($global:tasks | ForEach-Object TaskName | Sort-Object) }
function Has([string]$Name) { (Names) -contains $Name }
function Add-Task([string]$Name, [string]$Description, [string]$Execute, [string]$Arguments = '', [string]$User = $mySid, [string]$State = 'Ready') {
    $action = [pscustomobject]@{ Execute = $Execute; Arguments = $Arguments; WorkingDirectory = $root }
    $global:tasks.Add([pscustomobject]@{ TaskName = $Name; Description = $Description; State = $State; Principal = [pscustomobject]@{ UserId = $User }; Actions = @($action); Settings = $null })
}
function Reset { $global:tasks.Clear(); $global:calls.Clear(); $global:refuseRegister = $false }
function Run([string]$Script, [hashtable]$With = @{}) {
    foreach ($name in 'Get-ScheduledTask', 'Get-ScheduledTaskInfo', 'Stop-ScheduledTask', 'Unregister-ScheduledTask', 'Register-ScheduledTask') {
        if ((Get-Command $name).ModuleName) { throw "가짜 명령이 아니다: $name. 실제 예약 작업을 건드리지 않도록 멈춘다." }
    }
    & (Join-Path $root $Script) @With *>&1 | Out-String
}
$todo = 'ADE Next 오늘의 할 일'; $agy = 'ADE Next AGY 사용량'; $claude = 'ADE Next Claude 사용량'
$oldRunner = Join-Path $root 'app\runner\AdeNextRun.exe'
$oldWidget = Join-Path $root 'app\AdeNext.exe'
function Add-OldJobs([string]$State = 'Ready') {
    Add-Task $todo 'ADE Next 위젯의 할 일을 갱신한다.; owner=AdeNext-todo-v1' $oldRunner 'todo' -State $State
    Add-Task $agy 'ADE Next 위젯의 AGY 사용량을 갱신한다.; owner=AdeNext-usage-v1' $oldRunner 'agy-usage' -State $State
    Add-Task $claude 'ADE Next 위젯의 Claude 사용량을 갱신한다.; owner=AdeNext-usage-v1' $oldRunner 'claude-usage' -State $State
}
function Add-OldWidgets {
    Add-Task 'ADE Next Widget' 'AdeNext independent desktop widget; owner=AdeNext-v1' $oldWidget
    Add-Task 'Codex Next Widget' 'CodexNext independent desktop widget; owner=CodexNext-v1' (Join-Path $root 'app\CodexNext.exe')
}

$old = $stuck = $null
try {
    New-Item -ItemType Directory -Path (Join-Path $root 'app\runner'), (Join-Path $root 'data') | Out-Null
    foreach ($name in 'Widget-Task.ps1', 'Enable-Startup.ps1', 'Stop-Widget.ps1', 'Uninstall.ps1', 'Register-TodoTask.ps1', 'Register-UsageTasks.ps1', 'Refresh-Todo.ps1', 'Refresh-AgyUsage.ps1', 'Refresh-ClaudeUsage.ps1') {
        Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $root
    }
    foreach ($name in 'app\AdeBlue.exe', 'app\AdeNext.dll', 'app\CodexNext.exe', 'app\runner\AdeBlueRun.exe', 'app\runner\AdeNextRun.exe') { [IO.File]::WriteAllText((Join-Path $root $name), '') }

    # 1. 할 일: 새 작업을 등록한 뒤 예전 것을 해제하고, 도는 중이던 예전 작업은 먼저 멈춘다.
    Add-OldJobs -State 'Running'
    [void](Run 'Register-TodoTask.ps1')
    Assert (((Names) -join '|') -eq (@('ADE Blue 오늘의 할 일', $agy, $claude | Sort-Object) -join '|')) '할 일 작업만 새 이름으로 바뀐다'
    Assert (($global:calls -join '|') -eq "stop $todo|add ADE Blue 오늘의 할 일|remove $todo") '멈춤, 새 등록, 예전 해제 순서'
    $new = $global:tasks | Where-Object TaskName -EQ 'ADE Blue 오늘의 할 일'
    Assert ($new.Actions[0].Execute -eq (Join-Path $root 'app\runner\AdeBlueRun.exe') -and $new.Description -like '*owner=AdeBlue-todo-v1') '새 실행기와 소유 표시로 등록한다'

    # 2. 사용량: 고른 줄만 바꾼다.
    [void](Run 'Register-UsageTasks.ps1' @{ Provider = 'agy' })
    Assert ((Has 'ADE Blue AGY 사용량') -and !(Has $agy) -and (Has $claude) -and !(Has 'ADE Blue Claude 사용량')) '고른 사용량 줄만 바뀐다'
    Assert ((Run 'Register-UsageTasks.ps1' @{ Status = $true }) -match '예전 이름의 작업이 남아 있음: ADE Next Claude 사용량') '상태 확인이 남은 예전 작업을 알린다'
    [void](Run 'Register-UsageTasks.ps1')
    [void](Run 'Register-UsageTasks.ps1')
    Assert (((Names) -join '|') -eq (@('ADE Blue 오늘의 할 일', 'ADE Blue AGY 사용량', 'ADE Blue Claude 사용량' | Sort-Object) -join '|')) '다시 돌려도 새 작업 셋만 남는다'

    # 3. v0.2.0의 안내대로 pwsh로 직접 등록한 작업(소유 표시 없음).
    Reset
    Add-Task $claude '' 'pwsh.exe' "-NoProfile -WindowStyle Hidden -File `"$root\Refresh-ClaudeUsage.ps1`""
    [void](Run 'Register-UsageTasks.ps1' @{ Provider = 'claude' })
    Assert (((Names) -join '|') -eq 'ADE Blue Claude 사용량') '소유 표시가 없던 v0.2.0의 등록도 바뀐다'

    # 4. 새 등록이 실패하면 예전 작업이 남는다.
    foreach ($case in @(@('Register-TodoTask.ps1', @{}), @('Register-UsageTasks.ps1', @{ Provider = 'agy' }))) {
        Reset; Add-OldJobs; $global:refuseRegister = $true; $failed = $false
        try { [void](Run $case[0] $case[1]) } catch { $failed = $true }
        Assert ($failed -and $global:tasks.Count -eq 3) "$($case[0]): 등록이 실패하면 예전 작업을 지우지 않는다"
    }

    # 5. 내 것이 아닌 작업은 두고, 실행 파일이 사라진 것은 걷어낸다.
    foreach ($case in @(
            @('다른 계정', 'x; owner=AdeNext-todo-v1', $oldRunner, 'S-1-5-18', $true),
            @('다른 폴더의 설치', 'x; owner=AdeNext-todo-v1', $otherExe, $mySid, $true),
            @('소유 표시 없음', '내가 만든 작업', $oldRunner, $mySid, $true),
            @('실행 파일이 사라짐', 'x; owner=AdeNext-todo-v1', 'C:\없는 폴더\app\runner\AdeNextRun.exe', $mySid, $false))) {
        Reset; Add-Task $todo $case[1] $case[2] 'todo' -User $case[3]
        [void](Run 'Register-TodoTask.ps1')
        Assert ((Has $todo) -eq $case[4]) "할 일 작업: $($case[0])"
    }
    foreach ($case in @(@('다른 계정', $oldWidget, 'S-1-5-18', $true), @('다른 폴더의 설치', $otherExe, $mySid, $true), @('실행 파일이 사라짐', 'C:\없는 폴더\app\AdeNext.exe', $mySid, $false))) {
        Reset; Add-Task 'ADE Next Widget' 'AdeNext independent desktop widget; owner=AdeNext-v1' $case[1] -User $case[2]
        [void](Run 'Enable-Startup.ps1')
        Assert ((Has 'ADE Blue Widget') -and (Has 'ADE Next Widget') -eq $case[3]) "위젯 작업: $($case[0])"
    }

    # 6. 이름을 따로 주면 예전 작업을 건드리지 않는다. -Unregister는 새것과 예전 것을 함께 해제한다.
    Reset; Add-OldJobs
    [void](Run 'Register-TodoTask.ps1' @{ TaskName = '시험용 할 일' })
    Assert ((Has $todo) -and (Has '시험용 할 일')) '다른 이름의 등록은 예전 작업을 두고 간다'
    [void](Run 'Register-TodoTask.ps1' @{ Unregister = $true })
    [void](Run 'Register-UsageTasks.ps1' @{ Unregister = $true })
    Assert (((Names) -join '|') -eq '시험용 할 일') '-Unregister가 예전 작업도 해제한다'

    # 7. 위젯: 이 폴더에서 뜬 예전 위젯을 멈추고, 등록 뒤 예전 작업 둘과 실행 파일을 지운다. 예약 실행기는 예전 할 일 작업이 쓰므로 둔다.
    Reset; Add-OldWidgets; Add-OldJobs
    Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\PING.EXE') -Destination $oldWidget
    $old = Start-Process -FilePath $oldWidget -ArgumentList '-n', '120', '127.0.0.1' -WindowStyle Hidden -PassThru
    [void](Run 'Stop-Widget.ps1')
    Assert ($old.HasExited -and (Has 'ADE Next Widget')) 'Stop-Widget가 예전 위젯을 멈추고 작업은 둔다'
    [void](Run 'Enable-Startup.ps1')
    Assert ((Has 'ADE Blue Widget') -and !(Has 'ADE Next Widget') -and !(Has 'Codex Next Widget')) '예전 위젯 작업 둘을 새 작업으로 바꾼다'
    $files = @(Get-ChildItem -LiteralPath (Join-Path $root 'app') -Recurse -File | ForEach-Object Name | Sort-Object) -join '|'
    Assert ($files -eq 'AdeBlue.exe|AdeBlueRun.exe|AdeNextRun.exe') "예전 위젯 파일만 지운다($files)"

    # 8. 같은 이름의 작업이 다른 폴더 것이면 바꾸지 않고, 무엇이 막는지와 푸는 명령을 알린다.
    foreach ($script in 'Enable-Startup.ps1', 'Stop-Widget.ps1') {
        Reset; Add-Task 'ADE Blue Widget' 'AdeBlue independent desktop widget; owner=AdeBlue-v1' 'D:\옛 폴더\app\AdeBlue.exe'
        $message = ''; try { [void](Run $script) } catch { $message = $_.Exception.Message }
        Assert ($message.Contains('D:\옛 폴더\app\AdeBlue.exe') -and $message.Contains("Unregister-ScheduledTask -TaskName 'ADE Blue Widget' -Confirm:`$false")) "$($script): 막은 작업의 경로와 해제 명령을 알린다"
        Assert ($global:tasks.Count -eq 1 -and $global:calls.Count -eq 0) "$($script): 다른 폴더의 작업은 그대로 둔다"
    }

    # 9. 종료 요청(--exit)을 모르거나 답하지 않는 위젯은 예전처럼 강제로 끈다. ping은 --exit를 모르는 실행 파일 노릇이다.
    Reset; [void](Run 'Enable-Startup.ps1'); $global:tasks[0].State = 'Running'; $global:calls.Clear()
    $widget = Join-Path $root 'app\AdeBlue.exe'
    Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32\PING.EXE') -Destination $widget -Force
    $stuck = Start-Process -FilePath $widget -ArgumentList '-n', '120', '127.0.0.1' -WindowStyle Hidden -PassThru
    [void](Run 'Stop-Widget.ps1')
    Assert ($stuck.HasExited -and ($global:calls -join '|') -eq 'stop ADE Blue Widget') '종료 요청에 답하지 않는 위젯을 강제로 끈다'
    [IO.File]::WriteAllText($widget, '')

    # 10. 제거: 새 작업과 예전 작업을 모두 걷어내고 다른 작업은 둔다.
    Reset; [void](Run 'Enable-Startup.ps1')
    [void](Run 'Register-TodoTask.ps1'); [void](Run 'Register-UsageTasks.ps1'); Add-OldWidgets
    Add-Task $agy 'x; owner=AdeNext-usage-v1' $oldRunner 'agy-usage'; Add-Task '남의 작업' '' $otherExe
    [void](Run 'Uninstall.ps1')
    Assert (((Names) -join '|') -eq '남의 작업') '제거가 새 작업과 예전 작업을 모두 지운다'
    Write-Output "예약 작업 이전 검사 통과($($script:checks)개, PowerShell $($PSVersionTable.PSVersion))"
}
finally {
    foreach ($process in $old, $stuck) { if ($process -and !$process.HasExited) { $process.Kill() } }
    foreach ($name in 'Get-ScheduledTask', 'Get-ScheduledTaskInfo', 'Stop-ScheduledTask', 'Unregister-ScheduledTask', 'Register-ScheduledTask') { Remove-Item "function:global:$name" -ErrorAction SilentlyContinue }
    Remove-Variable tasks, calls, refuseRegister -Scope Global -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
