# Run only on a fresh disposable Windows Server VM. No external listener or password login.
# From apps/ssh-runner: pwsh -File testdata/windows.ps1 -DisposableVM
param([switch]$DisposableVM)
$ErrorActionPreference = 'Stop'
if (!($IsWindows -and $DisposableVM)) { throw 'A disposable Windows fixture is required' }
$dir = 'C:\aksshfixture'
$user = 'aksshfixture'
$demo = 'AKSSHFixtureDemo'
$listener = @{ process = $null }
if ((Test-Path $dir) -or (Get-LocalUser $user -ErrorAction SilentlyContinue) -or
    (Get-Service $demo -ErrorAction SilentlyContinue)) { throw 'Fixture already exists' }
$bin = Join-Path $env:SystemRoot 'System32\OpenSSH'
if (!(Test-Path "$bin\sshd.exe")) {
    Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
}
if (!(Test-Path "$bin\sshd.exe")) { throw 'OpenSSH Server required' }
New-Item $dir -ItemType Directory | Out-Null
$created = @()
$account = $null
try {
    go build -o "$dir\runner.exe" .
    if ($LASTEXITCODE) { throw 'build failed' }
    go test -c -o "$dir\test.exe" .
    if ($LASTEXITCODE) { throw 'test build failed' }
    # The only service we may restart is a throwaway, unprivileged SCM process.
    @'
package main
import "golang.org/x/sys/windows/svc"
type demo struct{}
func (demo) Execute(_ []string, in <-chan svc.ChangeRequest, out chan<- svc.Status) (bool, uint32) {
    running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop}
    out <- running
    for req := range in {
        if req.Cmd == svc.Stop { break }
        out <- running
    }
    out <- svc.Status{State: svc.StopPending}
    return false, 0
}
func main() { if svc.Run("AKSSHFixtureDemo", demo{}) != nil { panic("service failed") } }
'@ | Set-Content "$dir\demo.go" -Encoding ascii
    go build -o "$dir\demo.exe" "$dir\demo.go"
    if ($LASTEXITCODE) { throw 'demo build failed' }

    # Two fixed executables demonstrate execution and independent verification.
    'package main; import "os"; func main() { if os.WriteFile("run/marker", []byte("ok"), 0600) != nil { os.Exit(1) } }' | Set-Content "$dir\mark.go" -Encoding ascii
    'package main; import "os"; func main() { b, err := os.ReadFile("run/marker"); if err != nil || string(b) != "ok" { os.Exit(1) } }' | Set-Content "$dir\check.go" -Encoding ascii
    foreach ($program in 'mark','check') {
        go build -o "$dir\$program.exe" "$dir\$program.go"
        if ($LASTEXITCODE) { throw 'fixture task build failed' }
    }

    $password = ConvertTo-SecureString ('Q!7a' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $account = New-LocalUser $user -Password $password -UserMayNotChangePassword
    $sid = $account.SID.Value
    $local = [pscredential]::new("$env:COMPUTERNAME\$user", $password)
    $users = Get-LocalGroup -SID 'S-1-5-32-545'
    if (!(Get-LocalGroupMember -Group $users | Where-Object { $_.SID.Value -eq $sid })) {
        Add-LocalGroupMember -Group $users -Member $account
    }
    $identity = '*' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':(OI)(CI)F'
    icacls $dir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' $identity "*${sid}:RX" '*S-1-5-19:RX' | Out-Null
    if ($LASTEXITCODE) { throw 'fixture directory permission setup failed' }
    foreach ($name in 'client') {
        & "$bin\ssh-keygen.exe" -q -t ed25519 -f "$dir\$name" -N ''
        if ($LASTEXITCODE) { throw 'fixture setup failed' }
        foreach ($item in @("$dir\$name","$dir\$name.pub")) {
            icacls $item /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
            if ($LASTEXITCODE) { throw 'isolated ACL setup failed' }
            icacls $item /setowner '*S-1-5-32-544' | Out-Null
            if ($LASTEXITCODE) { throw 'fixture owner setup failed' }
        }
    }
    '{"summary":true,"disk":true,"tasks":{"task.marker":{"run":"C:\\aksshfixture\\mark.exe","verify":"C:\\aksshfixture\\check.exe"}},"services":{"readonly":{"name":"AKSSHFixtureDemo","restart":false},"demo":{"name":"AKSSHFixtureDemo","restart":true}}}' | Set-Content "$dir\policy.json" -Encoding ascii
    foreach ($file in 'runner.exe','mark.exe','check.exe','policy.json') {
        icacls "$dir\$file" /grant:r "*${sid}:RX" | Out-Null
        if ($LASTEXITCODE) { throw 'helper access setup failed' }
    }
    icacls "$dir\demo.exe" /grant:r '*S-1-5-19:RX' | Out-Null
    if ($LASTEXITCODE) { throw 'local service access setup failed' }
    sc.exe create $demo binPath= "$dir\demo.exe" start= demand obj= 'NT AUTHORITY\LocalService' | Out-Null
    if ($LASTEXITCODE) { throw 'demo service setup failed' }
    $created += $demo
    # Give the non-admin helper only query-status, start and stop on this one service.
    sc.exe sdset $demo "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;LCRPWP;;;$sid)" | Out-Null
    if ($LASTEXITCODE) { throw 'disposable service ACL setup failed' }
    Start-Service $demo
    @"
Port 23172
ListenAddress 127.0.0.1
HostKey C:/aksshfixture/run/host
PidFile C:/aksshfixture/run/pid
LogLevel VERBOSE
AllowUsers $user
PasswordAuthentication no
AuthenticationMethods publickey
AuthorizedKeysFile C:/aksshfixture/authorized_keys
AllowTcpForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand C:\aksshfixture\runner.exe helper C:\aksshfixture\policy.json
"@ | Set-Content "$dir\sshd_config" -Encoding ascii
    # Recreate the authorized file without any ACE left by the VM account
    # that generated the client identity. Only the helper may read it directly.
    Get-Content "$dir\client.pub" | Set-Content "$dir\authorized_keys" -Encoding ascii
    icacls "$dir\authorized_keys" /inheritance:r /grant:r "*${sid}:R" '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
    if ($LASTEXITCODE) { throw 'authorized file ACL setup failed' }
    icacls "$dir\authorized_keys" /setowner "*$sid" | Out-Null
    if ($LASTEXITCODE) { throw 'authorized file owner setup failed' }
    # Protect the forced command. The fixture user may only read its configuration.
    icacls "$dir\sshd_config" /inheritance:r /grant:r "*${sid}:R" '*S-1-5-18:F' '*S-1-5-32-544:F' | Out-Null
    if ($LASTEXITCODE) { throw 'daemon ACL setup failed' }
    icacls "$dir\sshd_config" /setowner '*S-1-5-32-544' | Out-Null
    if ($LASTEXITCODE) { throw 'daemon owner setup failed' }
    # A separate non-service daemon can log in only its own account. Keep the
    # VM's built-in OpenSSH listener and its service configuration untouched.
    $run = New-Item "$dir\run" -ItemType Directory
    icacls $run.FullName /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${sid}:(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw 'runtime directory access setup failed' }
    $gen = Start-Process "$bin\ssh-keygen.exe" -Credential $local -LoadUserProfile -WorkingDirectory $run.FullName -PassThru -Wait -ArgumentList '-q -t ed25519 -f host -N ""'
    if ($gen.ExitCode -ne 0) { throw 'fixture identity generation failed' }
    Copy-Item "$dir\run\host.pub" "$dir\host.pub"
    function Stop-FixtureDaemon {
        if ($listener.process -and !$listener.process.HasExited) {
            $listener.process.Kill()
            $listener.process.WaitForExit()
        }
    }
    function Restart-FixtureDaemon {
        Stop-FixtureDaemon
        $launch = @{
            FilePath = "$bin\sshd.exe"
            ArgumentList = @('-D','-f',"$dir\sshd_config",'-E',"$dir\run\sshd.log")
            WorkingDirectory = $dir
            Credential = $local
            LoadUserProfile = $true
            PassThru = $true
        }
        $listener.process = Start-Process @launch
        Start-Sleep 3
        if ($listener.process.HasExited) { throw "OpenSSH refused configuration (exit $($listener.process.ExitCode))" }
    }
    Restart-FixtureDaemon
    New-Item "$dir\empty" -ItemType Directory | Out-Null
    $junction = New-Item "$dir\redirect" -ItemType Junction -Target "$dir\empty"
    if (!($junction.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'fixture junction unavailable' }
    function Get-DemoProcess {
        $item = Get-CimInstance Win32_Service -Filter "Name='$demo'"
        if ($item.State -ne 'Running' -or !$item.ProcessId) { throw 'demo not running' }
        return $item.ProcessId
    }
    Push-Location $dir
    try {
        $env:AK_TEST_WINDOWS = '1'
        $env:AK_TEST_SVC_USER = $user
        $before = Get-DemoProcess
        & .\test.exe '-test.v' '-test.run' '^TestWindowsOpenSSH$'
        if ($LASTEXITCODE) { throw 'OpenSSH fixture failed' }
        if ((Get-DemoProcess) -ne $before) { throw 'probe or denied action restarted service' }
        & .\test.exe '-test.v' '-test.run' '^TestWindowsServiceRestart$'
        if ($LASTEXITCODE) { throw 'approved restart failed' }
        $after = Get-DemoProcess
        if ($after -eq $before) { throw 'restart left PID unchanged' }
        Write-Host "Verified Windows service restart, PID $before to $after. Read-only checks kept the original PID."
        & .\test.exe '-test.v' '-test.run' '^TestWindowsTask$'
        if ($LASTEXITCODE) { throw 'task fixture failed' }
    } finally { Pop-Location }
    & "$PSScriptRoot\managed.ps1" -DisposableVM
} finally {
    Remove-Item Env:\AK_TEST_WINDOWS,Env:\AK_TEST_SVC_USER -ErrorAction SilentlyContinue
    if ($listener.process) { Stop-FixtureDaemon }
    if (Test-Path "$dir\run\sshd.log") {
        $log = Get-Content "$dir\run\sshd.log" -Raw
        foreach ($reason in 'Permission denied','bad ownership','Bad owner','not allowed','invalid user','Could not load host','Unable to load host','no hostkeys','cannot bind','access is denied','unable to open','Failed publickey','userauth_pubkey','failed to start','invalid argument','bad permissions','invalid format','unprotected private','not found','no such file','file not accessible','system error','invalid user','getaddrinfo','could not open','unsupported','unrecognized','error loading','not running as system','not owned','bad configuration','rejected','failed to retrieve','cannot find','denied','error: 5','denied by','bad file modes','invalid format','error spawning','get_user_token','CreateProcess','failed to open','could not chdir','cannot open','win32_getpwnam','authentication refused') {
            if ($log -match [regex]::Escape($reason)) { Write-Host "Daemon reported $reason" }
        }
    }
    foreach ($name in $created) {
        Stop-Service -Name $name -ErrorAction SilentlyContinue
        sc.exe delete $name | Out-Null
    }
    if ($account) { Remove-LocalUser -SID $account.SID }
    if (Test-Path "$dir\redirect") { [IO.Directory]::Delete("$dir\redirect") }
    Remove-Item -Recurse -Force $dir
}
