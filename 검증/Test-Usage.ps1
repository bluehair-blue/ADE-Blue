param([string]$TestDirectory = (Join-Path ([IO.Path]::GetTempPath()) ('adeblue-usage-qa-' + [Guid]::NewGuid().ToString('N'))))
# Keep existing runtime and data paths rooted at the project after moving this test.
$projectRoot = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Stop'
. (Join-Path $projectRoot 'Control-State.ps1')
$null=New-Item -ItemType Directory -Path $TestDirectory -Force
try {
    $fixture=Join-Path $TestDirectory 'data'
    $candidate=Join-Path $TestDirectory 'candidate.json'
    $checks=[Collections.Generic.List[string]]::new()
    function Assert([bool]$Condition,[string]$Label){if(-not $Condition){throw $Label};$checks.Add($Label)}
    function Publish($Value){Write-PriorityJson $Value $candidate; $null=& (Join-Path $projectRoot 'Publish-Usage.ps1') -InputPath $candidate -DataDirectory $fixture}
    function Read([string]$Provider){Get-Content -Raw -LiteralPath (Join-Path $fixture ('usage-'+$Provider+'.json')) | ConvertFrom-Json -DateKind String}
    $stamp=[DateTimeOffset]::UtcNow
    $value=[ordered]@{schemaVersion=1;provider='claude';kind='subscription';status='ok';observedAt=$stamp.ToString('o');windows=@(@{label='주간';usedPercent=4;resetAt=$stamp.AddDays(7).ToString('o');resetLabel=$null});detail='주간 4% 사용';source='claude_cli_usage';accountId='must-not-persist';token='must-not-persist'}
    Publish $value
    $read=Read 'claude'
    Assert ([DateTimeOffset]::Parse($read.observedAt).ToUnixTimeMilliseconds() -eq $stamp.ToUnixTimeMilliseconds()) 'UTC timestamp preserved without local-time shift'
    Assert ([DateTimeOffset]::Parse($read.windows[0].resetAt).ToUnixTimeMilliseconds() -eq $stamp.AddDays(7).ToUnixTimeMilliseconds()) 'Reset timestamp preserved'
    Assert (-not $read.PSObject.Properties['accountId'] -and -not $read.PSObject.Properties['token']) 'Only safe whitelisted fields persisted'
    $path=Join-Path $fixture 'usage-claude.json';$before=Get-FileHash -LiteralPath $path
    $value.windows[0].usedPercent=101;$rejected=$false
    try{Publish $value}catch{$rejected=$true}
    Assert ($rejected -and (Get-FileHash -LiteralPath $path).Hash -eq $before.Hash) 'Invalid percentage rejected; last good file preserved'
    $value.windows[0].usedPercent=4;$value.observedAt=$stamp.AddMinutes(-1).ToString('o');$rejected=$false
    try{Publish $value}catch{$rejected=$_.Exception.Message}
    # 위젯은 이 문구를 '예약 작업이 먼저 게시함'으로 읽는다(TaskbarUsagePopup.cs의 RunOneAsync).
    Assert ($rejected -ceq 'Refusing older usage reading' -and (Get-FileHash -LiteralPath $path).Hash -eq $before.Hash) 'Older reading rejected; last good file preserved'
    $kept=$read.observedAt
    $value.observedAt=$stamp.AddSeconds(1).ToString('o');$value.status='error';$value.windows=@();$value.detail='연결 실패';Publish $value
    $read=Read 'claude'
    # 위젯은 관측 시각이 글자 그대로 같은지로 그 뒤에 성공했는지를 가린다(UsageRefresher.FailureOf).
    Assert ($read.observedAt -ceq $kept) 'Refresh failure keeps the observation time text unchanged'
    Assert ($read.status -eq 'error' -and $read.windows[0].usedPercent -eq 4 -and [DateTimeOffset]::Parse($read.observedAt).ToUnixTimeMilliseconds() -eq $stamp.ToUnixTimeMilliseconds()) 'Refresh failure preserves verified number and actual observation time'
    # 설정의 다른 사용량 줄(widget.usage의 id)은 따로 쓰이고 Claude 파일을 건드리지 않는다.
    $value=[ordered]@{schemaVersion=1;provider='local';kind='subscription';status='ok';observedAt=$stamp.ToString('o');windows=@(@{label='5시간';usedPercent=3;resetAt=$null;resetLabel='첫 사용부터 시작'},@{label='주간';usedPercent=7;resetAt=$null;resetLabel='월요일 오전 6:00'});detail='5시간 3% · 주간 7%';source='manual'}
    Publish $value
    Assert ((Read 'local').windows.Count -eq 2 -and (Read 'claude').status -eq 'error') 'Provider updates independent; two-window reading retained'
    # 7단계에서 provider가 설정의 줄 id로 넓어졌다. 파일 이름에 들어가므로 경로 문자를 막고, Claude는 공식 CLI 조회만 받는다.
    $before=@(Get-ChildItem -LiteralPath $fixture -Name)
    foreach($bad in @(@{provider='..\x';source='manual'},@{provider='Local';source='manual'},@{provider='local';source='Manual Input'})){
        $value.provider=$bad.provider;$value.source=$bad.source;$value.observedAt=$stamp.AddSeconds(5).ToString('o');$rejected=$false
        try{Publish $value}catch{$rejected=$true}
        if(-not $rejected){throw "Accepted provider/source $($bad.provider)/$($bad.source)"}
    }
    Assert ((@(Get-ChildItem -LiteralPath $fixture -Name) -join ',') -eq ($before -join ',')) 'Provider ids that are not safe file names and malformed sources rejected without writing'
    $value.provider='claude';$value.source='manual';$hash=(Get-FileHash -LiteralPath (Join-Path $fixture 'usage-claude.json')).Hash;$rejected=$false
    try{Publish $value}catch{$rejected=$true}
    Assert ($rejected -and (Get-FileHash -LiteralPath (Join-Path $fixture 'usage-claude.json')).Hash -eq $hash) 'Claude reading from a source other than the official CLI rejected'
    $agyValue=[ordered]@{schemaVersion=1;provider='agy';kind='subscription';status='ok';observedAt=$stamp.AddSeconds(10).ToString('o');windows=@(@{label='5시간';usedPercent=17;resetAt=$stamp.AddHours(3).ToString('o');resetLabel=$null},@{label='주간';usedPercent=13;resetAt=$stamp.AddDays(5).ToString('o');resetLabel=$null});detail='5시간 17% · 주간 13%';source='agy_cli_usage'}
    Publish $agyValue
    $agyRead=Read 'agy'
    Assert ($agyRead.status -eq 'ok' -and $agyRead.windows.Count -eq 2 -and $agyRead.windows[0].label -eq '5시간' -and $agyRead.windows[1].label -eq '주간') 'AGY official CLI reading published with 5h and weekly windows'
    $agyHash=(Get-FileHash -LiteralPath (Join-Path $fixture 'usage-agy.json')).Hash
    $agyValue.source='manual';$agyValue.observedAt=$stamp.AddSeconds(15).ToString('o');$rejected=$false
    try{Publish $agyValue}catch{$rejected=$true}
    Assert ($rejected -and (Get-FileHash -LiteralPath (Join-Path $fixture 'usage-agy.json')).Hash -eq $agyHash) 'AGY reading from a source other than the official CLI rejected'
    $agyValue.source='agy_cli_usage';$agyValue.status='needs_login';$agyValue.windows=@();$agyValue.detail='AGY 로그인 필요';$agyValue.observedAt=$stamp.AddSeconds(20).ToString('o')
    Publish $agyValue
    $agyRead=Read 'agy'
    Assert ($agyRead.status -eq 'needs_login' -and $agyRead.windows.Count -eq 2 -and [DateTimeOffset]::Parse($agyRead.observedAt).ToUnixTimeMilliseconds() -eq $stamp.AddSeconds(10).ToUnixTimeMilliseconds()) 'AGY needs_login preserves verified windows and observation time'
    $report=[pscustomobject]@{passed=$true;at=[DateTimeOffset]::Now.ToString('o');checks=@($checks);scope='Isolated fixture with real Publish-Usage.ps1; live account values are not fabricated'}
    Write-PriorityJson $report (Join-Path $projectRoot 'qa\usage-test.json')
    $report | ConvertTo-Json -Depth 5
} finally {
    Remove-Item -LiteralPath $TestDirectory -Recurse -Force -ErrorAction SilentlyContinue
}
