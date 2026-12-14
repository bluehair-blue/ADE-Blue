[CmdletBinding()]
param(
    [switch]$WithWindow,
    # 후보를 게시할 폴더 이름(저장소 루트 아래). 후보 위젯을 띄워 둔 동안에는 다른 이름을 준다.
    [string]$Candidate = 'app-후보'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$candidateDir = Join-Path $root $Candidate
$exe = Join-Path $candidateDir 'AdeNext.exe'
$results = [System.Collections.Generic.List[object]]::new()

function Invoke-Check {
    param(
        [string]$Name,
        [scriptblock]$Action
    )
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $ok = $false
    $detail = ''
    try {
        & $Action
        $ok = $true
    }
    catch {
        $detail = $_.Exception.Message
    }
    finally {
        $sw.Stop()
    }
    $status = if ($ok) { '통과' } else { '실패' }
    $sec = [math]::Round($sw.Elapsed.TotalSeconds, 2)
    $line = "{0,-26} {1,-4} {2,6:N2}s" -f $Name, $status, $sec
    if (-not $ok -and $detail) { $line += "  ($detail)" }
    Write-Host $line
    $results.Add([pscustomobject]@{ Name = $Name; Ok = $ok; Seconds = $sec; Detail = $detail })
    return $ok
}

function Invoke-Native {
    param(
        [string]$FilePath,
        [string[]]$Arguments
    )
    $output = & $FilePath @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        $tail = ($output | Select-Object -Last 8) -join ' | '
        throw "exit $LASTEXITCODE : $tail"
    }
}

function Invoke-WinExeCheck {
    param(
        [string]$Flag
    )
    $proc = Start-Process -FilePath $exe -ArgumentList $Flag -Wait -PassThru -WindowStyle Hidden
    if ($proc.ExitCode -ne 0) {
        throw "exit $($proc.ExitCode)"
    }
}

Push-Location $root
try {
    $published = Invoke-Check '후보 게시' {
        Invoke-Native 'dotnet' @('publish', 'src\AdeNext.csproj', '-c', 'Release', '-o', $candidateDir)
    }

    foreach ($flag in @('--self-test', '--test-ade-integration', '--test-ade-launcher', '--test-monitor-target', '--test-design', '--test-taskbar')) {
        if ($published) {
            [void](Invoke-Check "위젯 $flag" { Invoke-WinExeCheck $flag })
        }
        else {
            Write-Host ("{0,-26} {1,-4} {2,6:N2}s  (후보 게시 실패로 건너뜀)" -f "위젯 $flag", '실패', 0)
            $results.Add([pscustomobject]@{ Name = "위젯 $flag"; Ok = $false; Seconds = 0; Detail = '후보 게시 실패' })
        }
    }

    [void](Invoke-Check '사용량 게시 검사' {
        Invoke-Native 'pwsh' @('-NoProfile', '-File', '검증/Test-Usage.ps1')
    })

    [void](Invoke-Check '할 일 갱신 검사' {
        Invoke-Native 'node' @('--test', '검증/할 일 갱신 검사.mjs')
    })

    [void](Invoke-Check '할 일 내보내기 검사' {
        Invoke-Native 'node' @('--test', '검증/할 일 내보내기 검사.mjs')
    })

    [void](Invoke-Check '관제 선택자 계약' {
        Invoke-Native 'node' @('--test', '검증/관제 선택자 계약.mjs')
    })

    [void](Invoke-Check 'ADE 전체 검사' {
        Invoke-Native 'npm.cmd' @('test', '--prefix', 'ADE')
    })

    if ($WithWindow) {
        [void](Invoke-Check '위젯 세션 열기' {
            Invoke-Native 'node' @('검증/위젯 세션 열기.mjs')
        })
    }
}
finally {
    Pop-Location
}

$failed = @($results | Where-Object { -not $_.Ok })
Write-Host ("--- 합계: {0}개 중 {1}개 통과, {2}개 실패 ---" -f $results.Count, ($results.Count - $failed.Count), $failed.Count)
if ($failed.Count -gt 0) { exit 1 }
exit 0
