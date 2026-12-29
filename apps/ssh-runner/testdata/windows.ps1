# Run only on a fresh disposable Windows Server VM. No external listener or password login.
# From apps/ssh-runner: pwsh -File testdata/windows.ps1 -DisposableVM
param([switch]$DisposableVM)
$ErrorActionPreference = 'Stop'
if (!( $IsWindows -and $DisposableVM )) { throw 'A disposable Windows fixture is required' }
$dir = 'C:\aksshfixture'
$user = 'aksshfixture'
if ((Test-Path $dir) -or (Get-LocalUser -Name $user -ErrorAction SilentlyContinue)) { throw 'Fixture already exists' }
$bin = Join-Path $env:SystemRoot 'System32\OpenSSH'
if (!(Test-Path "$bin\sshd.exe")) {
    Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
}
if (!(Test-Path "$bin\sshd.exe")) { throw 'OpenSSH Server required' }
New-Item $dir -ItemType Directory | Out-Null
$created = $false
$process = $null
try {
    go build -trimpath -o "$dir\runner.exe" .
    if ($LASTEXITCODE) { throw 'build failed' }
    go test -c -o "$dir\test.exe" .
    if ($LASTEXITCODE) { throw 'test build failed' }
    $pw = ConvertTo-SecureString (([Guid]::NewGuid().ToString('N'))+'aA8!') -AsPlainText -Force
    New-LocalUser -Name $user -Password $pw | Out-Null
    $created = $true
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    foreach ($name in 'host','client') {
        & "$bin\ssh-keygen.exe" -q -t ed25519 -f "$dir\$name" -N ''
        if ($LASTEXITCODE) { throw 'fixture setup failed' }
        icacls "$dir\$name" /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
        if ($LASTEXITCODE) { throw 'identity ACL failed' }
    }
    icacls "$dir\client.pub" /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' 'aksshfixture:R' | Out-Null
    '{"summary":true,"disk":true,"services":{"events":{"name":"EventLog","restart":false}}}' | Set-Content "$dir\policy.json" -Encoding ascii
    @'
Port 23172
ListenAddress 127.0.0.1
HostKey C:/aksshfixture/host
PidFile C:/aksshfixture/pid
AllowUsers aksshfixture
PasswordAuthentication no
AuthenticationMethods publickey
AuthorizedKeysFile C:/aksshfixture/client.pub
AllowTcpForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand C:\aksshfixture\runner.exe helper C:\aksshfixture\policy.json
'@ | Set-Content "$dir\sshd_config" -Encoding ascii
    $process = Start-Process "$bin\sshd.exe" -ArgumentList '-D','-f',"$dir\sshd_config" -PassThru -NoNewWindow
    Start-Sleep 3
    if ($process.HasExited) {throw 'loopback OpenSSH refused configuration'}
    Push-Location $dir
    try {
        $env:AK_TEST_WINDOWS='1'
        & .\test.exe '-test.v' '-test.run' '^TestWindowsOpenSSH$'
        if ($LASTEXITCODE) { throw 'OpenSSH fixture failed' }
    } finally { Pop-Location }
} finally {
    Remove-Item Env:\AK_TEST_WINDOWS -ErrorAction SilentlyContinue
    if ($process -and !$process.HasExited) { Stop-Process -Id $process.Id -Force }
    if ($created) { Remove-LocalUser -Name $user }
    Remove-Item -Recurse -Force $dir
}
