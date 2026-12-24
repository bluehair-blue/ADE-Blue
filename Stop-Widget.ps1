$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Widget-Task.ps1')
Stop-LegacyWidget
$task = Get-OwnedWidgetTask
$running = @(Get-Process -Name AdeBlue -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $widgetExePath })

# 강제로 끄면 알림 영역에 죽은 아이콘이 남는다. 먼저 위젯에게 스스로 닫으라고 하고, 답이 없을 때만 강제로 끈다.
if ($running -and (Get-Item -LiteralPath $widgetExePath).Length -gt 0) {
    try {
        $request = Start-Process -FilePath $widgetExePath -ArgumentList '--exit' -WindowStyle Hidden -PassThru
        # 5.1은 핸들을 미리 잡아 두지 않으면 끝난 프로세스의 종료 코드를 읽지 못한다.
        $null = $request.Handle
        if (!$request.WaitForExit(3000)) { Stop-Process -Id $request.Id -ErrorAction SilentlyContinue }
        elseif ($request.ExitCode -eq 0) {
            $clock = [Diagnostics.Stopwatch]::StartNew()
            foreach ($process in $running) { [void]$process.WaitForExit([int][Math]::Max(0, 3000 - $clock.ElapsedMilliseconds)) }
        }
    } catch { Write-Warning "위젯에 종료를 요청하지 못해 강제로 끕니다: $($_.Exception.Message)" }
}

$left = @($running | Where-Object { !$_.HasExited })
if ($task -and $task.State -eq 'Running' -and ($left -or !$running)) {
    Stop-ScheduledTask -TaskName $widgetTaskName -TaskPath $widgetTaskPath
}
foreach ($process in $left) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    if (!$process.WaitForExit(10000)) { throw "위젯(PID $($process.Id))이 끝나지 않았습니다. 직접 끈 뒤 다시 실행하세요." }
}
