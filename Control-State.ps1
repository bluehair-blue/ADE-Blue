function Enter-PriorityLock([string]$Directory) {
    $key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Directory).ToLowerInvariant())))
    $lock=[Threading.Mutex]::new($false, ('Local\AdeBlue-'+$key.Substring(0,24)))
    try { $acquired=$lock.WaitOne(15000) } catch [Threading.AbandonedMutexException] { $acquired=$true }
    if (-not $acquired) { $lock.Dispose(); throw 'Priority update is busy' }
    return $lock
}
function Write-PriorityJson($Value, [string]$Path) {
    $temp=$Path+'.'+[Guid]::NewGuid().ToString('N')+'.tmp'
    $Value | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath $temp -Encoding utf8
    [IO.File]::Move($temp,$Path,$true)
}
