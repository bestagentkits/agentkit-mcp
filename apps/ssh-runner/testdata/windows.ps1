# Run only on a fresh disposable Windows Server VM. No external listener or password login.
# From apps/ssh-runner: pwsh -File testdata/windows.ps1 -DisposableVM
param([switch]$DisposableVM)
$ErrorActionPreference = 'Stop'
if (!( $IsWindows -and $DisposableVM )) { throw 'A disposable Windows fixture is required' }
$dir = 'C:\aksshfixture'
# A non-service OpenSSH daemon accepts only the current VM user. Isolate
# the test identities with a new ACL and force the read-only fixture helper.
$user = $env:USERNAME.ToLowerInvariant()
if ($user -notmatch '^[a-z0-9_.-]+$') { throw 'A local VM user is required' }
if (Test-Path $dir) { throw 'Fixture directory already exists' }
$bin = Join-Path $env:SystemRoot 'System32\OpenSSH'
if (!(Test-Path "$bin\sshd.exe")) {
    Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
}
if (!(Test-Path "$bin\sshd.exe")) { throw 'OpenSSH Server required' }
New-Item $dir -ItemType Directory | Out-Null
$process = $null
try {
    go build -o "$dir\runner.exe" .
    if ($LASTEXITCODE) { throw 'build failed' }
    go test -c -o "$dir\test.exe" .
    if ($LASTEXITCODE) { throw 'test build failed' }
    $identity = '*' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':(OI)(CI)F'
    icacls $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' $identity | Out-Null
    if ($LASTEXITCODE) {throw 'fixture directory permission setup failed'}
    foreach ($name in 'host','client') {
        & "$bin\ssh-keygen.exe" -q -t ed25519 -f "$dir\$name" -N ''
        if ($LASTEXITCODE) { throw 'fixture setup failed' }
        foreach ($item in @("$dir\$name","$dir\$name.pub")) {
            icacls $item /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
            if ($LASTEXITCODE) { throw 'isolated ACL setup failed' }
            icacls $item /setowner '*S-1-5-32-544' | Out-Null
            if ($LASTEXITCODE) { throw 'fixture owner setup failed' }
        }
    }
    '{"summary":true,"disk":true,"services":{"events":{"name":"EventLog","restart":false}}}' | Set-Content "$dir\policy.json" -Encoding ascii
    @"
Port 23172
ListenAddress 127.0.0.1
HostKey C:/aksshfixture/host
PidFile C:/aksshfixture/pid
LogLevel ERROR
AllowUsers $user
PasswordAuthentication no
AuthenticationMethods publickey
AuthorizedKeysFile C:/aksshfixture/client.pub
AllowTcpForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand C:\aksshfixture\runner.exe helper C:\aksshfixture\policy.json
"@ | Set-Content "$dir\sshd_config" -Encoding ascii
    $process = Start-Process "$bin\sshd.exe" -ArgumentList '-D','-f',"$dir\sshd_config" -PassThru -NoNewWindow
    Start-Sleep 3
    if ($process.HasExited) { throw 'fixture OpenSSH refused configuration' }
    # The Windows adapter must deny every SFTP root, including junctions,
    # before dialing or reading any file.
    New-Item "$dir\empty" -ItemType Directory | Out-Null
    $junction = New-Item "$dir\redirect" -ItemType Junction -Target "$dir\empty"
    if (!($junction.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'fixture junction unavailable' }
    Push-Location $dir
    try {
        $env:AK_TEST_WINDOWS='1'
        & .\test.exe '-test.v' '-test.run' '^TestWindowsOpenSSH$'
        if ($LASTEXITCODE) { throw 'OpenSSH fixture failed' }
    } finally { Pop-Location }
} finally {
    Remove-Item Env:\AK_TEST_WINDOWS -ErrorAction SilentlyContinue
    if ($process -and !$process.HasExited) { Stop-Process -Id $process.Id -Force; $process.WaitForExit() }
    if (Test-Path "$dir\redirect") { [IO.Directory]::Delete("$dir\redirect") }
    Remove-Item -Recurse -Force $dir
}
