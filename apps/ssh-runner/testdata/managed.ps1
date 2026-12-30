# Run from windows.ps1, after completing service tests on the disposable SSH daemon.
param([switch]$DisposableVM)
$ErrorActionPreference = 'Stop'
if (!($IsWindows -and $DisposableVM -and $env:AK_TEST_WINDOWS -eq '1' -and $env:AK_TEST_SVC_USER -eq 'aksshfixture')) {
    throw 'A disposable Windows fixture is required'
}
$dir = 'C:\aksshfixture'
if (!(Get-Command Restart-FixtureDaemon -CommandType Function -ErrorAction SilentlyContinue) -or
    !(Select-String -Path "$dir\sshd_config" -Pattern '^ListenAddress 127\.0\.0\.1$' -Quiet)) {
    throw 'Only the loopback SSH fixture can run this test'
}
$folder = "$dir\managed"
$sid = (Get-LocalUser 'aksshfixture').SID.Value
$policy = '{"rootId":"project","backend":"managed","read":true,"write":true,"export":true,"replace":true,"directory":"C:\\aksshfixture\\managed"}'
$policy | Set-Content "$dir\file-policy.json" -Encoding ascii
icacls "$dir\file-policy.json" /grant:r "*${sid}:R" | Out-Null
if ($LASTEXITCODE) { throw 'file policy setup failed' }
New-Item $folder -ItemType Directory | Out-Null
icacls $folder /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)M" | Out-Null
if ($LASTEXITCODE) { throw 'managed directory ACL setup failed' }
icacls $folder /setowner '*S-1-5-32-544' | Out-Null
if ($LASTEXITCODE) { throw 'managed directory owner setup failed' }
New-Item "$folder\.ak.lock" -ItemType File | Out-Null
icacls "$folder\.ak.lock" /setowner '*S-1-5-32-544' | Out-Null
if ($LASTEXITCODE) { throw 'managed lock owner setup failed' }
New-Item "$folder\public.txt" -ItemType File | Out-Null
icacls "$folder\public.txt" /grant '*S-1-1-0:R' | Out-Null
if ($LASTEXITCODE) { throw 'managed fixture ACL setup failed' }
New-Item "$folder\redirect" -ItemType Junction -Target "$dir\empty" | Out-Null
try {
    (Get-Content "$dir\sshd_config") -replace '^ForceCommand .*$', 'ForceCommand C:\aksshfixture\runner.exe file-helper C:\aksshfixture\file-policy.json' |
        Set-Content "$dir\sshd_config" -Encoding ascii
    Restart-FixtureDaemon
    Push-Location $dir
    try {
        & .\test.exe '-test.v' '-test.run' '^TestWindowsManagedFiles$'
        if ($LASTEXITCODE) { throw 'managed OpenSSH fixture failed' }
        if (Test-Path "$dir\empty\test.txt") { throw 'junction boundary failed' }
    } finally { Pop-Location }
} finally {
    [IO.Directory]::Delete("$folder\redirect")
}
