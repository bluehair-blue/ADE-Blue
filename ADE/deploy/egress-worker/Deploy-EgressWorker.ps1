param([switch]$NoPlacementToo)
# 경유 Worker를 내 Cloudflare 계정에 올리고 ADE가 읽는 egress-hub.json을 맞춘다. 미리 할 일: npm i -g wrangler, wrangler login.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\..\Settings.ps1')
$settings = Get-AdeBlueSettings

if (-not (Get-Command wrangler -ErrorAction SilentlyContinue)) { throw 'wrangler가 없습니다. npm i -g wrangler 로 설치하고 wrangler login 으로 Cloudflare에 로그인한 뒤 다시 실행하세요.' }

# ADE와 같은 순서로 파일을 고른다: settings 폴더에 있으면 그것, 없고 런타임 폴더에 있으면 그것, 둘 다 없으면 settings 폴더에 새로 만든다.
$inSettings = Join-Path $settings.settingsDir 'egress-hub.json'
$inRuntime = Join-Path $settings.runtimeDir 'egress-hub.json'
$hubFile = if (Test-Path -LiteralPath $inSettings) { $inSettings } elseif (Test-Path -LiteralPath $inRuntime) { $inRuntime } else { $inSettings }

$hub = [ordered]@{}
if (Test-Path -LiteralPath $hubFile) {
  $old = Get-Content -LiteralPath $hubFile -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach ($property in $old.PSObject.Properties) { $hub[$property.Name] = $property.Value }
}
# 다시 올릴 때도 같은 비밀을 써서, 이미 받은 다른 Worker와 ADE가 그대로 맞물리게 한다.
$key = $hub['key']
if (-not $key) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $key = -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Publish-Worker([string]$envName, [string]$workerName) {
  # Windows PowerShell 5.1은 Stop일 때 wrangler가 stderr에 쓴 경고 한 줄에도 멈춘다. 성패는 종료 코드로 가린다.
  $ErrorActionPreference = 'Continue'
  # wrangler는 이 폴더의 wrangler.jsonc를 읽는다. 실행한 창의 작업 폴더는 끝나면 되돌린다.
  Push-Location -LiteralPath $PSScriptRoot
  try {
    $output = (& wrangler deploy "--env=$envName" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { Write-Host $output; throw "올리지 못했습니다: $workerName. wrangler login 을 했는지 확인하세요." }
    $match = [regex]::Match($output, 'https://' + [regex]::Escape($workerName) + '\.[a-z0-9-]+\.workers\.dev')
    if (-not $match.Success) { Write-Host $output; throw "workers.dev 주소를 찾지 못했습니다: $workerName. Cloudflare 대시보드의 Workers에서 workers.dev 하위 도메인을 먼저 정하세요." }
    $secretOutput = ($key | & wrangler secret put HUB_KEY "--env=$envName" 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) { Write-Host $secretOutput; throw "비밀을 넣지 못했습니다: $workerName" }
  } finally { Pop-Location }
  Write-Host "올림: $workerName"
  return $match.Value
}

$hub['url'] = Publish-Worker '' 'vertex-hub'
$hub['key'] = $key
if (-not $hub.Contains('enabled')) { $hub['enabled'] = $true }
if (-not $hub.Contains('providers')) { $hub['providers'] = @('google-vertex', 'github-copilot') }
if ($NoPlacementToo) {
  $alternates = [ordered]@{}
  if ($hub['alternates']) { foreach ($property in $hub['alternates'].PSObject.Properties) { $alternates[$property.Name] = $property.Value } }
  $alternates['lax'] = Publish-Worker 'noplace' 'vertex-hub-noplace'
  $hub['alternates'] = $alternates
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $hubFile) | Out-Null
[IO.File]::WriteAllText($hubFile, ($hub | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
Write-Host "끝: $hubFile 에 주소와 비밀을 적었습니다(enabled=$($hub['enabled'])). ADE는 다음 요청부터 이 파일을 읽습니다."
