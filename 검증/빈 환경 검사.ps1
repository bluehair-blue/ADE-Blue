# 지인의 PC처럼 다른 도구의 로그인도 settings/도 없는 상태에서 ADE가 검사를 통과하고 켜지는지 본다.
# 커밋된 상태(HEAD)를 임시 폴더에 복제하므로 미커밋 변경은 검사하지 않는다.
# 복제하는 것: -Source로 준 저장소(내보낸 한 벌 등). 없으면 이 저장소다.
# 실행: powershell -NoProfile -File "검증\빈 환경 검사.ps1" [-Source <저장소 폴더>] [-Keep]. 몇 분 걸린다. 운영 서버와 런타임은 건드리지 않는다.
param([string]$Source, [switch]$Keep)
$ErrorActionPreference = 'Stop'
$widgetRoot = if ($Source) { [IO.Path]::GetFullPath($Source) } else { [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')) }
# 임시 폴더(%TEMP%) 안에 두면 명령 차단 검사기가 그 안의 삭제를 통과시켜 검사기 검사가 틀어진다. 지인도 임시 폴더에 설치하지 않는다.
$work = Join-Path $env:LOCALAPPDATA ('adeblue-empty-check\' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$logs = Join-Path $work 'logs'
$repo = Join-Path $work 'repo'
$ade = Join-Path $repo 'ADE'
$runtime = Join-Path $work 'runtime'
$emptyHome = Join-Path $work 'home'
$steps = [Collections.Generic.List[object]]::new()
$server = $null

function Invoke-Step([string]$Name, [scriptblock]$Body) {
    $started = Get-Date
    Write-Host "[$Name] 시작"
    & $Body
    $seconds = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    $steps.Add([ordered]@{ step = $Name; seconds = $seconds })
    Write-Host "[$Name] 통과 ($seconds 초)"
}

function Invoke-Logged([string]$Name, [string]$Exe, [string[]]$Arguments, [string]$Directory) {
    $log = Join-Path $logs ($Name + '.log')
    # PowerShell 5.1의 Start-Process는 인자를 따옴표 없이 이어 붙인다.
    $quoted = @($Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } })
    $process = Start-Process -FilePath $Exe -ArgumentList $quoted -WorkingDirectory $Directory -NoNewWindow -Wait -PassThru -RedirectStandardOutput $log -RedirectStandardError ($log + '.err')
    if ($process.ExitCode -ne 0) {
        Get-Content -LiteralPath $log, ($log + '.err') -Tail 40 -ErrorAction SilentlyContinue | Write-Host
        throw "$Name 실패(종료 코드 $($process.ExitCode)). 기록: $log"
    }
}

function Get-FreePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
    return $port
}

try {
    New-Item -ItemType Directory -Path $logs, $emptyHome | Out-Null
    $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    # 내려받기를 줄이려고 npm 캐시만 원래 것을 쓴다. 홈을 바꾸기 전에 읽는다.
    $npmCache = "$(& $npm config get cache 2>$null | Select-Object -Last 1)".Trim()
    if ($LASTEXITCODE -ne 0 -or -not $npmCache) { throw 'npm 캐시 위치를 읽지 못했습니다.' }
    # Playwright 브라우저는 LOCALAPPDATA에 있으므로 그 위치만 원래 것을 쓴다.
    $browsers = if ($env:PLAYWRIGHT_BROWSERS_PATH) { $env:PLAYWRIGHT_BROWSERS_PATH } else { Join-Path $env:LOCALAPPDATA 'ms-playwright' }
    # 데스크톱 도우미 빌드의 NuGet 내려받기를 줄이려고 패키지 캐시도 원래 것을 쓴다.
    $nugetPackages = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path $env:USERPROFILE '.nuget\packages' }

    Invoke-Step '복제' {
        Invoke-Logged 'clone-widget' 'git' @('clone', '--quiet', $widgetRoot, $repo) $work
        if (!(Test-Path -LiteralPath (Join-Path $ade 'package.json'))) { throw '복제본에 ADE가 없습니다.' }
        if (Test-Path -LiteralPath (Join-Path $repo 'settings')) { throw '복제본에 settings/가 있습니다. Git에서 빠져 있어야 합니다.' }
    }

    # 다른 도구의 로그인 파일이 없는 홈, 내 설정과 키가 없는 환경을 만든다. 이 프로세스와 자식에게만 걸린다.
    # Windows의 도구는 로그인을 홈뿐 아니라 APPDATA·LOCALAPPDATA에도 둔다(gcloud, gh, Copilot).
    $env:USERPROFILE = $emptyHome; $env:HOME = $emptyHome
    $env:HOMEDRIVE = [IO.Path]::GetPathRoot($emptyHome).TrimEnd('\'); $env:HOMEPATH = $emptyHome.Substring($env:HOMEDRIVE.Length)
    $env:APPDATA = Join-Path $emptyHome 'AppData\Roaming'; $env:LOCALAPPDATA = Join-Path $emptyHome 'AppData\Local'
    New-Item -ItemType Directory -Path $env:APPDATA, $env:LOCALAPPDATA | Out-Null
    $env:npm_config_cache = $npmCache; $env:PLAYWRIGHT_BROWSERS_PATH = $browsers; $env:NUGET_PACKAGES = $nugetPackages
    # 빌드가 남겨 두는 컴파일러 서버와 MSBuild 노드를 띄우지 않는다. Start-Process -Wait가 남은 자손까지 기다려 설치 단계가 10분 넘게 멈췄다.
    $env:UseSharedCompilation = 'false'; $env:MSBUILDDISABLENODEREUSE = '1'
    foreach ($name in @('ADE_RUNTIME_DIR', 'ADE_PORT', 'ADE_LIBRARY_ROOT', 'ADE_MCP_CONFIG', 'ADE_ENV_FILE', 'ADE_GCP_CONFIG', 'ADE_SETTINGS_DIR', 'NODE_TEST_CONTEXT',
            'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_WORKSPACE_ID', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY',
            'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN')) {
        Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
    }

    # 설치 스크립트가 npm ci, 화면 조작 도우미(AdeDesktop.exe), 위젯 빌드를 한다. Release가 아직 없어 -Build로 .NET 10 SDK 빌드를 쓴다.
    $install = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $repo 'Install.ps1'), '-NoStartup', '-NoStart', '-SkipBrowser')
    Invoke-Step '설치' {
        Invoke-Logged 'install' 'powershell.exe' ($install + '-Build') $repo
        foreach ($path in @('settings\settings.json', 'settings\.env', 'data', 'ADE\node_modules', 'ADE\native\desktop\bin\Release\net10.0-windows\AdeDesktop.exe', 'app\AdeBlue.exe', 'app\runner\AdeBlueRun.exe')) {
            if (!(Test-Path -LiteralPath (Join-Path $repo $path))) { throw "설치 뒤에 $path가 없습니다." }
        }
        $read = (& (Join-Path $repo 'app\AdeBlue.exe') --print-settings | Out-String) | ConvertFrom-Json
        if ($read.ade.source -ne 'settings' -or $read.ade.appRoot -ne $ade -or $read.runtimeDir -ne (Join-Path $repo 'runtime')) { throw "위젯이 설정에서 ADE 위치를 얻지 못했습니다: $($read | ConvertTo-Json -Compress)" }
    }
    # 다시 돌리면 이미 된 일을 건너뛰고 고친 설정을 덮지 않는다.
    Invoke-Step '설치 다시' {
        $settingsFile = Join-Path $repo 'settings\settings.json'
        [IO.File]::WriteAllText($settingsFile, '{ "port": 47999 }', [Text.UTF8Encoding]::new($false))
        Invoke-Logged 'install-again' 'powershell.exe' $install $repo
        if ([IO.File]::ReadAllText($settingsFile) -ne '{ "port": 47999 }') { throw '다시 설치가 settings.json을 덮었습니다.' }
        $log = Get-Content -LiteralPath (Join-Path $logs 'install-again.log') -Raw -Encoding UTF8
        foreach ($skip in @('그대로 둡니다', 'package-lock.json과 맞습니다', '화면 조작 도우미가 있습니다', 'http://127.0.0.1:47999/monitor.html')) {
            if ($log -notmatch [regex]::Escape($skip)) { throw "다시 설치의 출력에 '$skip'이 없습니다." }
        }
        Remove-Item -LiteralPath $settingsFile
    }
    Invoke-Step 'npm test' { Invoke-Logged 'npm-test' $npm @('test') $ade }

    function Start-AdeServer([string]$Name, [string]$Runtime) {
        $port = Get-FreePort
        $env:ADE_PORT = [string]$port; $env:ADE_RUNTIME_DIR = $Runtime
        $script:server = Start-Process -FilePath $node -ArgumentList 'src/server.mjs' -WorkingDirectory $ade -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logs "$Name.log") -RedirectStandardError (Join-Path $logs "$Name.err.log")
        $url = "http://127.0.0.1:$port"
        $deadline = [DateTime]::UtcNow.AddSeconds(30); $health = $null
        while (-not $health -and [DateTime]::UtcNow -lt $deadline) {
            if ($script:server.HasExited) { Get-Content -LiteralPath (Join-Path $logs "$Name.log"), (Join-Path $logs "$Name.err.log") -Tail 40 -ErrorAction SilentlyContinue | Write-Host; throw '서버가 켜지다 끝났습니다.' }
            Start-Sleep -Milliseconds 250
            try { $health = Invoke-RestMethod "$url/api/health" -TimeoutSec 2 } catch {}
        }
        if (-not $health -or $health.service -ne 'project-ade') { throw '/api/health가 답하지 않습니다.' }
        return $url
    }
    function Stop-AdeServer([string]$Url) {
        $stopped = Invoke-RestMethod "$Url/api/service/stop" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 10
        if (-not $stopped.stopping -or -not $script:server.WaitForExit(20000)) { throw '서버가 정상 종료되지 않았습니다.' }
    }

    Invoke-Step '서버 켜기' {
        $script:url = Start-AdeServer 'server' $runtime
        $state = Invoke-RestMethod "$script:url/api/state" -TimeoutSec 5
        $script:projects = @($state.projects).Count
        if ($script:projects -ne 0) { throw "설정 없이 켰는데 프로젝트가 $($script:projects)개입니다." }
        # 첫 실행은 없는 설정 파일을 만들지 않고 없는 대로 돈다.
        foreach ($name in @('mcp-config.toml', '.env', 'catalog.json')) {
            if (Test-Path -LiteralPath (Join-Path $runtime $name)) { throw "첫 실행이 런타임에 $name을 만들었습니다." }
        }
    }
    # 점검 명령은 로그인도 설정도 없는 상태에서 0으로 끝나고 연결이 없다고 알려야 한다.
    Invoke-Step 'doctor' {
        Invoke-Logged 'doctor' $node @('src/doctor.mjs') $ade
        $report = Get-Content -LiteralPath (Join-Path $logs 'doctor.log') -Raw -Encoding UTF8
        if ($report -notmatch '쓸 수 있는 연결이 없습니다') { throw 'doctor가 연결이 없다고 알리지 않았습니다.' }
    }
    Invoke-Step 'launch-pi --check' { Invoke-Logged 'launch-pi-check' $node @('src/launch-pi.mjs', '--check', '--server', $script:url, '--runtime', $runtime) $ade }
    Invoke-Step '서버 끄기' { Stop-AdeServer $script:url }

    # 프로젝트 폴더를 서로 다른 두 곳에 두고 설정의 폴더 목록으로 찾는다. 하나는 nested로 한 단계 더 들어간다.
    Invoke-Step '프로젝트 폴더 둘' {
        $settingsTwo = Join-Path $work 'settings-two'
        $first = Join-Path $work 'folders\first'; $second = Join-Path $work 'other place\second'
        foreach ($dir in @((Join-Path $first 'alpha'), (Join-Path $first 'group\beta'), (Join-Path $second 'gamma'), $settingsTwo)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $settingsJson = [ordered]@{ projects = [ordered]@{ roots = @([ordered]@{ path = $first; category = 'first'; nested = @('group') }, [ordered]@{ path = $second }) } } | ConvertTo-Json -Depth 6
        [IO.File]::WriteAllText((Join-Path $settingsTwo 'settings.json'), $settingsJson, [Text.UTF8Encoding]::new($false))
        $priorSettingsDir = $env:ADE_SETTINGS_DIR; $env:ADE_SETTINGS_DIR = $settingsTwo
        try {
            $url = Start-AdeServer 'server-two' (Join-Path $work 'runtime-two')
            $found = @((Invoke-RestMethod "$url/api/state" -TimeoutSec 5).projects | ForEach-Object { "$($_.category):$(Split-Path -Leaf $_.path)" } | Sort-Object)
            Stop-AdeServer $url
        } finally { $env:ADE_SETTINGS_DIR = $priorSettingsDir }
        $expected = @('first:alpha', 'group:beta', 'second:gamma')
        if (($found -join ',') -ne ($expected -join ',')) { throw "폴더 목록으로 찾은 프로젝트가 다릅니다: $($found -join ', ')" }
        $script:twoFolders = $found
    }

    [ordered]@{ passed = $true; projects = $projects; twoFolders = $twoFolders; steps = $steps; work = if ($Keep) { $work } else { $null } } | ConvertTo-Json -Depth 4
    $ok = $true
} catch {
    Write-Host "실패: $($_.Exception.Message)"
    Write-Host "임시 폴더를 남겼습니다: $work"
    $ok = $false
} finally {
    # 실패로 끝났으면 서버와 그 자식(워커)을 함께 끈다.
    if ($server -and -not $server.HasExited) { & taskkill.exe /PID $server.Id /T /F | Out-Null; [void]$server.WaitForExit(10000) }
}
if ($ok -and -not $Keep) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
if (-not $ok) { exit 1 }
