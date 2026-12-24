# ADE Blue 설치. 저장소 루트에서 실행한다: powershell -NoProfile -ExecutionPolicy Bypass -File Install.ps1
# 다시 돌려도 이미 된 일은 건너뛰고 설정과 데이터를 덮지 않는다. 빠진 준비물은 설치 명령만 보여 주고 멈춘다(직접 깔지 않는다).
#   -Build           위젯을 Release에서 받지 않고 .NET 10 SDK로 직접 빌드한다
#   -NoStartup       로그인 자동 시작(예약 작업)을 등록하지 않는다
#   -NoStart         끝난 뒤 위젯을 켜지 않는다
#   -InstallBrowser  Playwright 브라우저를 묻지 않고 받는다. -SkipBrowser는 묻지 않고 건너뛴다
param([switch]$Build, [switch]$NoStartup, [switch]$NoStart, [switch]$InstallBrowser, [switch]$SkipBrowser)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot)
$ade = Join-Path $root 'ADE'
$app = Join-Path $root 'app'
$widgetExe = Join-Path $app 'AdeBlue.exe'
$runnerDir = Join-Path $app 'runner'
$runnerExe = Join-Path $runnerDir 'AdeBlueRun.exe'
$helperExe = Join-Path $ade 'native\desktop\bin\Release\net10.0-windows\AdeDesktop.exe'
$releaseAsset = 'AdeBlue-widget.zip'

function Write-Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
function Test-Command([string]$Name) { [bool](Get-Command $Name -ErrorAction SilentlyContinue) }
# 네이티브 명령의 stderr 한 줄에 멈추지 않게 한다(PowerShell 5.1).
function Invoke-Quiet([scriptblock]$Command) {
    $saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $Command 2>&1 | Out-String; return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Out = $out.Trim() } }
    finally { $ErrorActionPreference = $saved }
}
# 출력은 화면에 그대로 흘린다. 이 스크립트의 stderr가 리디렉션되면 5.1은 네이티브 stderr를 오류로 바꾸므로 여기서도 Continue로 둔다.
function Invoke-Checked([string]$What, [scriptblock]$Command) {
    $saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { & $Command 2>&1 | ForEach-Object { "$_" } | Out-Host } finally { $ErrorActionPreference = $saved }
    if ($LASTEXITCODE -ne 0) { throw "$What 실패(종료 코드 $LASTEXITCODE)" }
}

if (!(Test-Path -LiteralPath (Join-Path $ade 'package.json') -PathType Leaf)) { throw "ADE 폴더가 없습니다: $ade" }

Write-Step '준비물 확인'
$missing = [Collections.Generic.List[string]]::new()
$need = { param($label, $fix) $missing.Add("  - ${label}: $fix") }
if (Test-Command node) {
    # 경고(NODE_OPTIONS 등)가 섞여도 버전 줄만 본다.
    $version = (Invoke-Quiet { node -p 'process.versions.node' }).Out
    if ($version -notmatch '(?m)^(\d+)\.(\d+)\.\d+') { & $need "Node(버전을 읽지 못함: $version)" 'winget install OpenJS.NodeJS.LTS' }
    elseif ([int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 19)) { & $need "Node $($Matches[0])(22.19 이상 필요)" 'winget install OpenJS.NodeJS.LTS' }
} else { & $need 'Node' 'winget install OpenJS.NodeJS.LTS' }
if (!(Test-Command git)) { & $need 'Git' 'winget install Git.Git' }
if (!(Test-Command wt.exe)) { & $need 'Windows Terminal(Pi 콘솔 창)' 'winget install Microsoft.WindowsTerminal' }
$runtimes = if (Test-Command dotnet) { (Invoke-Quiet { dotnet --list-runtimes }).Out } else { '' }
$sdks = if (Test-Command dotnet) { (Invoke-Quiet { dotnet --list-sdks }).Out } else { '' }
$hasSdk = $sdks -match '(?m)^10\.'
$needSdk = !$hasSdk -and (!(Test-Path -LiteralPath $helperExe) -or $Build)
# Windows용 .NET 10 SDK는 Desktop Runtime을 함께 깐다. SDK가 필요하면 SDK만 알린다.
if (!$needSdk -and $runtimes -notmatch 'Microsoft\.WindowsDesktop\.App 10\.') { & $need '.NET Desktop Runtime 10(위젯)' 'winget install Microsoft.DotNet.DesktopRuntime.10' }
# 지워진 뒤에도 키가 남아 pv가 비거나 0.0.0.0일 수 있다(ADE doctor와 같은 판정).
$webView = @('HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}') |
    Where-Object { $pv = (Get-ItemProperty -LiteralPath $_ -Name pv -ErrorAction SilentlyContinue).pv; $pv -and $pv -ne '0.0.0.0' }
if (!$webView) { & $need 'WebView2 런타임(관제 창)' 'winget install Microsoft.EdgeWebView2Runtime' }
if ($needSdk) { & $need '.NET 10 SDK(화면 조작 도우미와 위젯 빌드)' 'winget install Microsoft.DotNet.SDK.10' }
$download = !$Build -and !(Test-Path -LiteralPath $widgetExe)
if ($download) {
    $origin = (Invoke-Quiet { git -C $root remote get-url origin }).Out
    if ($origin -notmatch 'github\.com[:/](?<repo>[^/\s]+/[^/\s]+?)(\.git)?/?$') { & $need '위젯을 받을 GitHub 저장소(git remote origin)' 'git clone으로 받은 폴더에서 실행하거나 .NET 10 SDK를 깔고 -Build' }
    else { $repo = $Matches.repo }
    if (!(Test-Command gh)) { & $need 'GitHub CLI(위젯 내려받기)' 'winget install GitHub.cli 뒤 gh auth login. 또는 .NET 10 SDK를 깔고 -Build' }
    elseif (!(Invoke-Quiet { gh auth status }).Ok) { & $need 'GitHub CLI 로그인' 'gh auth login' }
}
if ($missing.Count) {
    Write-Host '빠진 준비물이 있습니다. 설치한 뒤 새 PowerShell 창에서 이 스크립트를 다시 실행하세요.' -ForegroundColor Yellow
    $missing | ForEach-Object { Write-Host $_ }
    exit 1
}
Write-Host '필요한 준비물이 모두 있습니다.'
if (!(Test-Command pwsh)) { Write-Host '  참고: PowerShell 7.5 이상이 없습니다. Claude 사용량 줄을 켤 때만 필요합니다(winget install Microsoft.PowerShell).' }

Write-Step '설정 폴더'
$settings = Join-Path $root 'settings'
if (Test-Path -LiteralPath $settings) { Write-Host "있음, 그대로 둡니다: $settings" }
else {
    New-Item -ItemType Directory -Path $settings | Out-Null
    $example = Join-Path $root 'settings.example'
    Copy-Item -LiteralPath (Join-Path $example 'settings.json'), (Join-Path $example 'mcp-config.toml') -Destination $settings
    Copy-Item -LiteralPath (Join-Path $example '.env.example') -Destination (Join-Path $settings '.env')
    Write-Host "settings.example을 복사했습니다: $settings"
}

Write-Step 'ADE 의존성'
$lock = Join-Path $ade 'package-lock.json'
$installed = Join-Path $ade 'node_modules\.package-lock.json'
if ((Test-Path -LiteralPath $installed) -and (Get-Item -LiteralPath $installed).LastWriteTimeUtc -ge (Get-Item -LiteralPath $lock).LastWriteTimeUtc) {
    Write-Host 'node_modules가 package-lock.json과 맞습니다. 건너뜁니다.'
} else {
    Push-Location -LiteralPath $ade
    try { Invoke-Checked 'npm ci' { npm ci --no-audit --no-fund } } finally { Pop-Location }
}
if (Test-Path -LiteralPath $helperExe) { Write-Host '화면 조작 도우미가 있습니다.' }
else {
    Push-Location -LiteralPath $ade
    try { Invoke-Checked '화면 조작 도우미 빌드' { npm run desktop:build } } finally { Pop-Location }
}
Push-Location -LiteralPath $ade
# 경고 줄이 섞일 수 있어 마지막 줄만 경로로 본다.
try { $browser = @((Invoke-Quiet { node -e "import('playwright').then(p=>console.log(p.chromium.executablePath()))" }).Out -split "`r?`n")[-1].Trim() } finally { Pop-Location }
if ($browser -and (Test-Path -LiteralPath $browser)) { Write-Host 'Playwright 브라우저가 있습니다.' }
else {
    # 입력이 없는 실행(Read-Host가 $null)에서는 받지 않는다.
    $answer = if ($InstallBrowser) { 'y' } elseif ($SkipBrowser) { 'n' } else { Read-Host 'Playwright 브라우저(Chromium, 내려받기 약 150MB)는 Pi가 웹 화면을 열 때 씁니다. 지금 받을까요? [Y/n]' }
    if ($null -ne $answer -and $answer.Trim() -match '^(|y|yes|예|네)$') { Push-Location -LiteralPath $ade; try { Invoke-Checked 'Playwright 브라우저 받기' { npx playwright install chromium } } finally { Pop-Location } }
    else { Write-Host '건너뜁니다. 나중에 ADE 폴더에서 npx playwright install chromium' }
}

Write-Step '데이터 폴더'
New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null
Write-Host (Join-Path $root 'data')

Write-Step '위젯 실행 파일'
. (Join-Path $root 'Widget-Task.ps1')
# 멈춰야 할 이유가 있으면 켜져 있는 위젯을 끄기 전에 알린다.
$legacyRunner = Get-Process -Name AdeNextRun -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $legacyJobRunner }
if ($legacyRunner) { throw "예전 예약 작업 실행기(AdeNextRun.exe)가 돌고 있습니다. 잠시 뒤 다시 실행하세요." }
if ($Build) {
    $running = Get-Process -Name AdeBlue -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $widgetExe }
    if ($running) { throw "위젯이 켜져 있어 교체할 수 없습니다. 먼저 .\Stop-Widget.ps1로 끄세요." }
    $runningRunner = Get-Process -Name AdeBlueRun -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $runnerExe }
    if ($runningRunner) { throw "예약 작업 실행기(AdeBlueRun.exe)가 돌고 있습니다. 잠시 뒤 다시 실행하세요." }
    Stop-LegacyWidget
    Invoke-Checked '위젯 빌드' { dotnet publish (Join-Path $root 'src\AdeBlue.csproj') -c Release -o $app --nologo }
    Invoke-Checked '예약 실행기 빌드' { dotnet publish (Join-Path $root 'src\runner\AdeBlueRun.csproj') -c Release -o $runnerDir --nologo }
} elseif (Test-Path -LiteralPath $widgetExe) {
    Stop-LegacyWidget
    Write-Host "있음: $widgetExe"
    if (!(Test-Path -LiteralPath $runnerExe) -and $hasSdk) {
        Invoke-Checked '예약 실행기 빌드' { dotnet publish (Join-Path $root 'src\runner\AdeBlueRun.csproj') -c Release -o $runnerDir --nologo }
    }
}
else {
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('adeblue-widget-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temp | Out-Null
    try {
        Invoke-Checked "Release에서 $releaseAsset 받기" { gh release download --repo $repo --pattern $releaseAsset --dir $temp }
        # 내려받기가 끝난 뒤에야 예전 위젯을 멈춰, 네트워크·릴리스 실패 시 기존 위젯이 꺼진 채 남지 않게 한다.
        Stop-LegacyWidget
        Expand-Archive -LiteralPath (Join-Path $temp $releaseAsset) -DestinationPath $app -Force
    } finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
    if (!(Test-Path -LiteralPath $widgetExe)) { throw "$releaseAsset 안에 AdeBlue.exe가 없습니다." }
    if (!(Test-Path -LiteralPath $runnerExe) -and $hasSdk) {
        Invoke-Checked '예약 실행기 빌드' { dotnet publish (Join-Path $root 'src\runner\AdeBlueRun.csproj') -c Release -o $runnerDir --nologo }
    }
}
# 5.1은 스크립트 블록 안의 창 프로그램(WinExe)을 파이프로 받지 않으면 기다리지 않고 출력도 버린다.
$printed = (Invoke-Quiet { & $widgetExe --print-settings | Out-String }).Out
try { $read = $printed | ConvertFrom-Json } catch { throw "위젯이 설정을 읽지 못했습니다: $printed" }
if (!$read.ade) { throw '위젯이 ADE 위치를 찾지 못했습니다.' }
Write-Host "관제 주소 $($read.ade.monitorUrl), 런타임 $($read.runtimeDir), 글꼴 $($read.fontFamily)"

Write-Step '시작'
if ($NoStartup) {
    Write-Host '로그인 자동 시작은 등록하지 않았습니다(-NoStartup).'
    $remainingLegacyWidgets = @(Get-LegacyWidgetTask)
    if ($remainingLegacyWidgets.Count) {
        Write-Host "`n예전 이름의 자동 시작 위젯 작업이 남아 있습니다: $(($remainingLegacyWidgets | ForEach-Object TaskName) -join ', ')" -ForegroundColor Yellow
        Write-Host '다음 로그인 시 예전 위젯이 함께 뜰 수 있습니다. 새 자동 시작으로 바꾸려면 Enable-Startup.ps1, 모두 지우려면 Uninstall.ps1을 실행하세요.' -ForegroundColor Yellow
    }
}
else { & (Join-Path $root 'Enable-Startup.ps1') }
if ($NoStart) { Write-Host '위젯은 켜지 않았습니다(-NoStart).' }
elseif ($NoStartup) { Start-Process -FilePath $widgetExe -WorkingDirectory $root; Write-Host '위젯을 켰습니다.' }
else { & (Join-Path $root 'Start-Widget.ps1'); Write-Host '위젯을 켰습니다.' }

# 할 일·사용량 갱신은 사용자가 골라 등록하는 작업이라 여기서 새로 걸지 않는다. 예전 이름으로 남은 것만 바꾸는 법을 알린다.
$renew = @()
if (Get-LegacyJobTask 'todo') { $renew += 'Register-TodoTask.ps1' }
if (@(Get-LegacyJobTask 'agy-usage').Count) { $renew += 'Register-UsageTasks.ps1 -Provider agy' }
if (@(Get-LegacyJobTask 'claude-usage').Count) { $renew += 'Register-UsageTasks.ps1 -Provider claude' }
if ($renew) {
    Write-Host "`n예전 이름(ADE Next)의 갱신 작업이 남아 있습니다. 아래를 실행하면 새 이름으로 바뀝니다." -ForegroundColor Yellow
    $renew | ForEach-Object { Write-Host "  powershell -NoProfile -ExecutionPolicy Bypass -File $_" }
}

Write-Host "`n설치가 끝났습니다. 다음은 모델 연결입니다: 안내\연결\연결 만들기.md" -ForegroundColor Green
Write-Host '점검: ADE 폴더에서 npm run doctor'
