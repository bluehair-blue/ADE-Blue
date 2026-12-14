param([switch]$NewReadKey)
# 할 일 커넥터 Worker를 내 Cloudflare 계정에 올리고, Claude에 붙일 주소와 읽기 키를 알려 주고, 첫 할 일을 보낸다.
# 미리 할 일: npm i -g wrangler, wrangler login. 다시 실행해도 된다(쓰기 키는 그대로, 읽기 키는 -NewReadKey일 때나 Worker에 없을 때만 새로 만든다).
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $repoRoot 'Settings.ps1')
$settingsDir = Get-AdeNextSettingsDir
if (-not $settingsDir) { throw '설정 폴더를 찾지 못했습니다.' }
if (-not (Get-Command wrangler -ErrorAction SilentlyContinue)) { throw 'wrangler가 없습니다. npm i -g wrangler 로 설치하고 wrangler login 으로 Cloudflare에 로그인한 뒤 다시 실행하세요.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node가 없습니다. Node.js 22.19 이상을 설치한 뒤 다시 실행하세요.' }

$workerName = 'ade-next-todo'
$kvTitle = 'ade-next-widget-todo'
$configFile = Join-Path $settingsDir 'todo-connector.json'
$wranglerFile = Join-Path $settingsDir 'todo-connector.wrangler.json'
$utf8 = New-Object Text.UTF8Encoding $false

function New-Key {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

# Windows PowerShell 5.1은 Stop일 때 네이티브 명령이 stderr에 쓴 한 줄에도 멈춘다. 성패는 종료 코드로 가린다.
# StdOut은 stderr(경고, 진행 표시)를 뺀 출력이라 JSON을 읽을 때 쓴다.
function Invoke-Wrangler([string[]]$Arguments, [string]$InputText) {
  $ErrorActionPreference = 'Continue'
  # 이 저장소 안에서 돌리면 wrangler가 상위 폴더의 설정을 찾아 읽을 수 있어 임시 폴더에서 돌린다.
  Push-Location -LiteralPath ([IO.Path]::GetTempPath())
  try {
    if ([string]::IsNullOrEmpty($InputText)) { $lines = @(& wrangler @Arguments 2>&1) }
    else { $lines = @($InputText | & wrangler @Arguments 2>&1) }
    $code = $LASTEXITCODE
    $stdout = @($lines | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }) -join "`n"
    return [pscustomobject]@{ Ok = ($code -eq 0); Output = ($lines -join "`n"); StdOut = $stdout }
  } finally { Pop-Location }
}

function Find-KvId {
  $list = Invoke-Wrangler @('kv', 'namespace', 'list')
  if (-not $list.Ok) { Write-Host $list.Output; throw 'KV 목록을 읽지 못했습니다. wrangler login 을 했는지 확인하세요.' }
  $text = $list.StdOut -replace "\x1b\[[0-9;]*[A-Za-z]", ''
  $start = $text.IndexOf('[')
  $end = $text.LastIndexOf(']')
  if ($start -lt 0 -or $end -lt $start) { return $null }
  # Windows PowerShell 5.1의 ConvertFrom-Json은 배열을 객체 하나로 내보내므로 변수에 받은 뒤 펼친다.
  $parsed = $text.Substring($start, $end - $start + 1) | ConvertFrom-Json
  $namespaces = @($parsed)
  # 예전 wrangler는 Worker 설정 폴더 안에서 만들면 제목 앞에 Worker 이름을 붙였다.
  $found = $namespaces | Where-Object { $_.title -eq $kvTitle -or $_.title -like "*-$kvTitle" } | Select-Object -First 1
  if ($found) { return $found.id } else { return $null }
}

$config = [ordered]@{}
if (Test-Path -LiteralPath $configFile) {
  $old = [IO.File]::ReadAllText($configFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
  foreach ($property in $old.PSObject.Properties) { $config[$property.Name] = $property.Value }
}
if (-not $config['pushKey'] -or "$($config['pushKey'])".Length -lt 32) { $config['pushKey'] = New-Key }

$kvId = Find-KvId
if (-not $kvId) {
  $created = Invoke-Wrangler @('kv', 'namespace', 'create', $kvTitle)
  if (-not $created.Ok) { Write-Host $created.Output; throw "KV를 만들지 못했습니다: $kvTitle" }
  $kvId = Find-KvId
  if (-not $kvId) { Write-Host $created.Output; throw "만든 KV의 ID를 찾지 못했습니다: $kvTitle" }
  Write-Host "KV 만듦: $kvTitle"
}

# KV ID는 계정마다 달라 저장소에 두지 않고 설정 폴더에 wrangler 설정을 만든다.
$wrangler = [ordered]@{
  name = $workerName
  main = (Join-Path $PSScriptRoot 'worker.mjs').Replace('\', '/')
  compatibility_date = '2026-04-01'
  workers_dev = $true
  preview_urls = $false
  observability = @{ enabled = $false }
  kv_namespaces = @(@{ binding = 'TODO'; id = $kvId })
}
New-Item -ItemType Directory -Force -Path $settingsDir | Out-Null
[IO.File]::WriteAllText($wranglerFile, ($wrangler | ConvertTo-Json -Depth 5), $utf8)

$deploy = Invoke-Wrangler @('deploy', '--config', $wranglerFile)
if (-not $deploy.Ok) { Write-Host $deploy.Output; throw "올리지 못했습니다: $workerName" }
$match = [regex]::Match($deploy.Output, 'https://' + [regex]::Escape($workerName) + '\.[a-z0-9-]+\.workers\.dev')
if (-not $match.Success) { Write-Host $deploy.Output; throw "workers.dev 주소를 찾지 못했습니다. Cloudflare 대시보드의 Workers에서 workers.dev 하위 도메인을 먼저 정하세요." }
$url = $match.Value
Write-Host "올림: $url"

# 비밀을 넣기 전까지 Worker는 503으로 모든 요청을 막는다.
$put = Invoke-Wrangler @('secret', 'put', 'PUSH_KEY', '--config', $wranglerFile) $config['pushKey']
if (-not $put.Ok) { Write-Host $put.Output; throw '쓰기 키(PUSH_KEY)를 넣지 못했습니다.' }
# 읽기 키는 Claude만 가진다. 이 PC에는 쓰기 키만 남긴다.
$config['enabled'] = $true
$config['url'] = $url
$config['kvNamespaceId'] = $kvId
[IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json -Depth 5), $utf8)
Write-Host "설정: $configFile"

$secrets = Invoke-Wrangler @('secret', 'list', '--config', $wranglerFile)
if (-not $secrets.Ok) { Write-Host $secrets.Output; throw 'Worker 비밀 목록을 읽지 못했습니다.' }
$readKey = $null
if ($NewReadKey -or $secrets.StdOut -notmatch '\bREAD_KEY\b') {
  $readKey = New-Key
  $put = Invoke-Wrangler @('secret', 'put', 'READ_KEY', '--config', $wranglerFile) $readKey
  if (-not $put.Ok) { Write-Host $put.Output; throw '읽기 키(READ_KEY)를 넣지 못했습니다(Worker에는 아직 이전 키가 있거나 없습니다). 다시 실행하세요.' }
  # 키는 PC에 저장하지 않으므로 뒤의 단계가 실패해도 먼저 보인다.
  Write-Host ''
  Write-Host '== Claude에 붙이기 (claude.ai 웹이나 Claude 데스크톱) =='
  Write-Host '1. Customize > Connectors > + Add > Add custom connector'
  Write-Host "2. 이름: ADE Next 할 일 / 주소: $url/mcp"
  Write-Host '3. 로그인 방식: API key, Authorization: Bearer 로 보내기, 키는 아래 값'
  Write-Host "   $readKey"
  Write-Host '4. Claude Duet에서 "위젯 할 일 보여줘"라고 물어 본다'
  Write-Host '이 키는 이 PC에 저장하지 않았습니다. 잃어버리면 -NewReadKey 로 다시 실행해 새 키로 바꿉니다.'
  Write-Host ''
} else {
  Write-Host '읽기 키는 그대로입니다(Claude에 이미 붙인 커넥터가 계속 동작). 새로 만들려면 -NewReadKey 로 다시 실행하세요.'
}

$ErrorActionPreference = 'Continue'
$publish = (& node (Join-Path $PSScriptRoot 'publish-todo.mjs') --force 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { Write-Host "첫 전송 실패(종료 코드 $LASTEXITCODE). 할 일 갱신이 30분마다 다시 보냅니다:`n$publish" }
else { Write-Host "첫 전송: $publish" }

if ($readKey) {
  # Windows PowerShell 5.1의 기본 TLS 설정으로는 workers.dev에 붙지 못할 수 있다.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $headers = @{ Authorization = "Bearer $readKey"; 'MCP-Protocol-Version' = '2025-11-25'; Accept = 'application/json, text/event-stream' }
  $body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_widget_todos","arguments":{}}}'
  try {
    $reply = Invoke-RestMethod -Method Post -Uri "$url/mcp" -Headers $headers -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($body))
    Write-Host "확인: get_widget_todos 응답 첫 줄 = $(($reply.result.content[0].text -split "`n")[0])"
  } catch { Write-Host "확인 요청 실패: $($_.Exception.Message). 방금 넣은 비밀과 KV가 퍼지는 데 몇십 초 걸릴 수 있으니 잠시 뒤 Claude에서 확인하세요." }
}
