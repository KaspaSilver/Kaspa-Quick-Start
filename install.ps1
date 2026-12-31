<#
.SYNOPSIS
    One-command installer for a public Kaspa node with a web control panel.

.DESCRIPTION
    irm https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.ps1 | iex

    Installs Docker Desktop if it is missing, fetches the stack, and builds and
    starts one thing: the web control panel. The node and every other service
    (the stratum bridge, the Cloudflare Tunnel for web addresses on a domain you
    own, the apps) are installed from the panel, when you ask for them there.
#>
[CmdletBinding()]
param(
    [string] $Dir        = $(if ($env:KASPA_STACK_DIR) { $env:KASPA_STACK_DIR } else { Join-Path $env:USERPROFILE '.kaspa-node' }),
    # Not 8080: that is the first port anyone reaches for when 80 belongs to
    # something else, and a panel sitting there is in the way of the job it
    # exists to do.
    [int]    $GuiPort    = $(if ($env:KASPA_GUI_PORT) { [int]$env:KASPA_GUI_PORT } else { 8420 }),
    # Loopback by default. The panel ships without a password, and it drives the
    # Docker socket, so binding it anywhere reachable would hand the host to
    # whoever finds the port. -Password is what makes a wider bind reasonable.
    [string] $Bind       = $(if ($env:KASPA_MANAGER_BIND) { $env:KASPA_MANAGER_BIND } else { '127.0.0.1' }),
    [string] $Password   = $env:KASPA_ADMIN_PASSWORD,
    [switch] $NoPassword,
    [string] $Version    = $env:KASPA_VERSION,
    [string] $StackRepo  = $(if ($env:KASPA_STACK_REPO) { $env:KASPA_STACK_REPO } else { 'KaspaSilver/Kaspa-Quick-Start' }),
    [string] $StackRef   = $(if ($env:KASPA_STACK_REF) { $env:KASPA_STACK_REF } else { 'main' }),
    [string] $UpstreamRepo = 'kaspanet/rusty-kaspa',
    [switch] $Yes,
    [switch] $SkipDockerInstall,
    # For the desktop app's elevated run only; see the block below.
    [string] $OutDir,
    [string] $OutUser,
    [int]    $ExitCode
)

# The desktop app's elevated run (desktop-installer/installer.js) calls this script three
# times in one Windows PowerShell process: with -OutDir and -OutUser, to make the folder its
# log and result go in; then for the install itself, its output sent to the log there; and
# last with -ExitCode, to leave the result. This is here rather than in the app's elevated
# command, which has to stay short: Windows may cut the command line it passes to an
# elevated process at about 2,048 characters.
#
# The folder is readable by the app's user (-OutUser, a SID) and writable only by
# administrators and SYSTEM, and one that already exists is refused. CreateDirectory with
# the ACL leaves no moment when it carries ProgramData's own rules (every user may create
# files there); the owner check catches a folder someone made between Test-Path and
# CreateDirectory, which CreateDirectory would otherwise reuse. Failing that, the process
# ends without running anything. At the end the result is written while the folder is still
# the administrators', then the user gets Modify, so the app can delete the folder, and only
# then is the result moved to where the app looks for it.
if ($OutDir) {
    $ErrorActionPreference = 'Continue'
    $sid = [System.Security.Principal.SecurityIdentifier]
    function New-OutRule { param($Id, $Right) New-Object System.Security.AccessControl.FileSystemAccessRule($Id, $Right, 'ContainerInherit,ObjectInherit', 'None', 'Allow') }
    function Get-OutUser { if ($OutUser -like 'S-1-*') { New-Object $sid $OutUser } else { (New-Object System.Security.Principal.NTAccount $OutUser).Translate($sid) } }
    if ($PSBoundParameters.ContainsKey('ExitCode')) {
        $done = Join-Path $OutDir 'kaspa-quick-start-install.done'
        Set-Content -Encoding ascii -LiteralPath "$done.tmp" -Value $ExitCode
        try {
            $a = Get-Acl -LiteralPath $OutDir
            $a.AddAccessRule((New-OutRule (Get-OutUser) 'Modify'))
            Set-Acl -LiteralPath $OutDir -AclObject $a
        } catch { }
        Move-Item -LiteralPath "$done.tmp" -Destination $done -Force
        return
    }
    try {
        $acl = New-Object System.Security.AccessControl.DirectorySecurity
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule((New-OutRule (New-Object $sid 'S-1-5-18') 'FullControl'))
        $acl.AddAccessRule((New-OutRule (New-Object $sid 'S-1-5-32-544') 'FullControl'))
        $acl.AddAccessRule((New-OutRule (Get-OutUser) 'ReadAndExecute'))
        if (Test-Path -LiteralPath $OutDir) { throw 'exists' }
        $null = [System.IO.Directory]::CreateDirectory($OutDir, $acl)
        $owner = (Get-Acl -LiteralPath $OutDir).GetOwner($sid).Value
        if ($owner -ne 'S-1-5-32-544' -and $owner -ne [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { throw 'not ours' }
    } catch {
        exit 1
    }
    # For the install that follows in this same process: it is the desktop app's (see Die),
    # and it is for this user, who may not be the administrator it runs as (Get-OtherUser).
    $global:KqsDesktopRun = $true
    $global:KqsDesktopUser = $OutUser
    return
}

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$ManagerImage = 'kaspa-one-click/manager:1'

# This script's own folder, when it was run from a file (a checkout). Run as
# `irm ... | iex`, or from memory by the desktop app, there is no file, and the folder
# the person happens to be in must never be taken for one.
$SelfDir = $null
if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath -PathType Leaf)) { $SelfDir = Split-Path -Parent $PSCommandPath }

# How a failure ends this. exit ends the PowerShell process, which is right when it runs
# from a file, or for the desktop app (its process exists only for this run, and its
# finally block still leaves the result). Run as `irm ... | iex`, that process is the
# person's own window, and exit would close it along with the reason it stopped. There a
# failure throws instead, and the window stays open with the message in it.
$UseExit = [bool]$PSCommandPath -or [bool](Get-Variable -Name KqsDesktopRun -Scope Global -ValueOnly -ErrorAction SilentlyContinue)

function Say  { param($m) Write-Host "==> $m" -ForegroundColor Cyan }
function Ok   { param($m) Write-Host "  ok $m" -ForegroundColor Green }
function Warn { param($m) Write-Host "warn $m" -ForegroundColor Yellow }
function Die  {
    param($m)
    Write-Host "fail $m" -ForegroundColor Red
    Unlock-StackDir
    if ($UseExit) { exit 1 }
    throw 'The install stopped. The reason is above.'
}

# One install or uninstall at a time in a folder: two at once would remove and copy the same
# folders and build together, and the desktop app's run carries on after its window is
# closed. The lock is a file held open with no sharing for as long as this runs, so Windows
# lets go of it however the run ends, and deletes it then (DeleteOnClose). uninstall.ps1
# takes the same one.
$StackLock = '.kqs-lock'

function Lock-StackDir {
    # A run that stopped on an error in this same window still holds its lock.
    Unlock-StackDir
    $path = Join-Path $StackDir $StackLock
    try {
        $script:KqsLock = New-Object System.IO.FileStream($path, [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::DeleteOnClose)
    } catch {
        $e = $_.Exception
        if ($e.InnerException) { $e = $e.InnerException }
        if ($e -is [System.IO.IOException]) { Die "Another install or uninstall is still running in $StackDir. Wait for it to finish, then run this again." }
        Die "Could not take the lock $($path): $($e.Message)"
    }
}

function Unlock-StackDir {
    $held = Get-Variable -Name KqsLock -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if ($held) { $held.Dispose(); $script:KqsLock = $null }
}

# Whatever stops this script, its lock goes with it. Run with & from a prompt, an open file
# would otherwise stay locked until .NET got round to collecting it.
trap { Unlock-StackDir; break }

# True when TCP $Port is free to bind on this machine. The bind probe is exactly
# what Docker will attempt for the panel's published port; the docker-ps check
# also rejects a port a running container already publishes (Docker's proxy-off
# mode leaves nothing bound on the host, so the bind probe alone would miss it).
function Test-PortFree {
    param([int] $Port)
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $Port)
        $listener.Start()
        $listener.Stop()
    } catch {
        return $false
    }
    $published = ''
    try { $published = (& docker ps --format '{{.Ports}}' 2>$null | Out-String) } catch { }
    if ($published -match ":$Port->") { return $false }
    return $true
}

# The panel is the only host port a base install binds. If it is taken, move it to
# the next free port instead of letting Docker
# dead-end the install with a bare "port is already allocated".
function Resolve-GuiPort {
    # Our own panel already on this port is not a conflict -- compose recreates it
    # in place on a reinstall. Skipping this would drift the port up every reinstall.
    $mgr = ''
    try { $mgr = (& docker ps --filter 'name=kaspa-node-manager' --format '{{.Names}} {{.Ports}}' 2>$null | Out-String) } catch { }
    if ($mgr -match "kaspa-node-manager.*:$($script:GuiPort)->") { return }
    if (Test-PortFree -Port $script:GuiPort) { return }
    $original = $script:GuiPort
    $max = $script:GuiPort + 100
    for ($p = $script:GuiPort; $p -le $max; $p++) {
        if (Test-PortFree -Port $p) {
            $script:GuiPort = $p
            Warn "Port $original is already in use, so the panel will use $($script:GuiPort) instead."
            return
        }
    }
    Die "Port $original is in use and nothing free was found in $original-$max. Re-run with -GuiPort <free port>."
}

function Confirm-Step {
    param([string] $Question)
    if ($Yes) { return $true }
    $reply = Read-Host "$Question [Y/n]"
    return ($reply -eq '' -or $reply -match '^(y|yes)$')
}

# Runs a native command with the stop-on-error preference relaxed for the
# duration of the call.
#
# Windows PowerShell turns anything a native program writes to *stderr* into a
# terminating NativeCommandError while $ErrorActionPreference is 'Stop' -- and it
# does this regardless of stream redirection, so `2>$null` and `*>$null` do NOT
# suppress it. Docker on the WSL2 backend ("No blkio throttle.read_bps_device
# support"), winget, tar and docker compose all write non-fatal progress and
# warnings to stderr, none of which are failures. Relaxing the preference is the
# only reliable way to let that through; the command's exit code ($LASTEXITCODE)
# is what these callers actually test. The scriptblock still sees local
# variables through PowerShell's normal call-stack scoping.
function Invoke-Native {
    param([Parameter(Mandatory)] [scriptblock] $Command)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Command } finally { $ErrorActionPreference = $prev }
}

# --------------------------------------------------------------- docker ----

# winget installs Docker into a new PATH entry, but this PowerShell session was
# started with the old PATH and never sees it -- so `docker` stays "not found"
# in the very session that just installed it, and the user has to close the
# window and run the script again. This rebuilds $env:Path from the registry
# (Machine + User) the way a fresh shell would, and makes sure Docker's own bin
# is on it, so the same session picks the CLI up the moment it is installed.
function Update-SessionPath {
    $parts = @(
        [Environment]::GetEnvironmentVariable('Path', 'Machine'),
        [Environment]::GetEnvironmentVariable('Path', 'User')
    ) | Where-Object { $_ }
    if ($parts) { $env:Path = ($parts -join ';') }

    foreach ($bin in @(
        (Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'),
        (Join-Path $env:ProgramFiles 'Docker\Docker')
    )) {
        if ((Test-Path -LiteralPath $bin) -and (";$env:Path;" -notlike "*;$bin;*")) {
            $env:Path = "$env:Path;$bin"
        }
    }
}

function Test-Docker {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return $false }
    # See Invoke-Native: docker info warns on stderr, which would otherwise abort
    # the whole install under 'Stop'. The exit code is what we actually test.
    Invoke-Native { docker info *> $null }
    return ($LASTEXITCODE -eq 0)
}

function Wait-Docker {
    param([int] $Seconds = 300)
    Say 'Waiting for the Docker daemon (Docker Desktop can take a minute to start)'
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        # Re-read PATH every loop: Docker registers its CLI partway through
        # starting up, and this session would otherwise keep using the PATH it
        # launched with and never notice it arrived.
        Update-SessionPath
        if (Test-Docker) { Ok 'Docker is running'; return $true }
        Start-Sleep -Seconds 3
    }
    return $false
}

# Docker Desktop's engine runs inside a lightweight VM. That needs two separate
# things, and "Virtualization support not detected" means one is missing:
#   1. The Windows features WSL2 + Virtual Machine Platform -- software, and this
#      installer turns them on (a reboot is required after a fresh enable).
#   2. Hardware virtualization switched on in the PC's firmware (BIOS/UEFI) --
#      only the owner can toggle that; no software can.
$script:VirtFeaturesJustEnabled = $false

$script:VIRT_HELP = @'
Docker Desktop needs virtualization, which is not ready yet. To fix it:
  1. If this installer just turned on Windows features, REBOOT and run it again.
  2. If Docker still shows "Virtualization support not detected", turn on
     virtualization in your PC's BIOS/UEFI: look for "Intel Virtualization
     Technology" / VT-x, or "SVM Mode" / AMD-V, set it to Enabled, save, reboot.
  3. Make sure Windows is fully up to date (WSL2 needs a recent build).
'@

# True when the CPU reports firmware virtualization is enabled. Note: once Hyper-V
# has claimed the CPU this can read False even though VT-x/AMD-V is on, so a False
# is a hint worth surfacing, not a hard verdict -- hence a warning, never a stop.
function Test-VirtualizationFirmware {
    try {
        $p = Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop | Select-Object -First 1
        return [bool] $p.VirtualizationFirmwareEnabled
    } catch { return $true }
}

# Turn on the Windows features Docker's WSL2 backend depends on, AND install WSL2
# itself (the app + Linux kernel) so Docker Desktop doesn't stop at "WSL not
# installed". Idempotent: features are only touched when not already enabled, and
# any fresh enable/install flags that a reboot is needed before Docker can start.
function Enable-WindowsVirtualization {
    Say 'Making sure Windows virtualization features are on (WSL2, Virtual Machine Platform)'
    foreach ($feat in @('VirtualMachinePlatform', 'Microsoft-Windows-Subsystem-Linux')) {
        try {
            $state = (Get-WindowsOptionalFeature -Online -FeatureName $feat -ErrorAction Stop).State
            if ($state -ne 'Enabled') {
                Invoke-Native { Enable-WindowsOptionalFeature -Online -FeatureName $feat -All -NoRestart *> $null }
                Ok "Turned on $feat (needs a reboot)"
                $script:VirtFeaturesJustEnabled = $true
            }
        } catch {
            Warn "Could not turn on $feat automatically (need an administrator PowerShell): $($_.Exception.Message)"
        }
    }
    # Enabling the Windows features is NOT enough for Docker Desktop: it also needs
    # the WSL app and the Linux kernel installed (the "WSL not installed / run
    # wsl --install" error). If `wsl --status` is not healthy, install WSL2 with no
    # distribution (Docker Desktop ships its own docker-desktop distro). A fresh WSL
    # install needs a reboot before Docker Desktop can use it.
    $wslReady = $false
    try { wsl.exe --status *> $null; $wslReady = ($LASTEXITCODE -eq 0) } catch { $wslReady = $false }
    if (-not $wslReady) {
        Say 'Installing Windows Subsystem for Linux (WSL2)'
        Invoke-Native { wsl.exe --install --no-distribution *> $null }
        # Older Windows builds reject --no-distribution; fall back to a core install.
        if ($LASTEXITCODE -ne 0) { Invoke-Native { wsl.exe --install *> $null } }
        Ok 'Installed WSL2 (needs a reboot)'
        $script:VirtFeaturesJustEnabled = $true
    }
    Invoke-Native { wsl.exe --update *> $null }              # ensure the latest WSL2 kernel
    Invoke-Native { wsl.exe --set-default-version 2 *> $null }
    if (-not (Test-VirtualizationFirmware)) {
        Warn 'Hardware virtualization looks turned OFF in your BIOS/UEFI. Docker cannot start until it is on (Intel VT-x / AMD SVM).'
    }
}

function Install-Docker {
    Say 'Installing Docker Desktop'
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Die 'winget is not available. Install Docker Desktop from https://www.docker.com/products/docker-desktop/ and re-run this script.'
    }
    # Via Invoke-Native: winget streams progress to stderr, which would abort
    # under 'Stop' before it even finished. The exit code is read below.
    Invoke-Native {
        winget install --exact --id Docker.DockerDesktop --silent `
            --accept-package-agreements --accept-source-agreements
    }
    # winget returns a non-zero code when a reboot is pending; that is not fatal.
    if ($LASTEXITCODE -ne 0) { Warn "winget exited with $LASTEXITCODE - continuing." }

    $exe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (Test-Path -LiteralPath $exe) {
        Say 'Starting Docker Desktop'
        Start-Process -FilePath $exe | Out-Null
    } else {
        Warn 'Could not find Docker Desktop - start it from the Start menu once installation finishes.'
    }
}

function Enable-DockerAutostart {
    # Make Docker Desktop launch at sign-in so the node is back after a reboot
    # without opening Docker by hand. This is the fix for "the panel won't load
    # after I restarted my PC": every container is restart:unless-stopped, so
    # they all come back on their own -- but only once Docker itself is running.
    # A per-user Run entry is version-independent and needs no admin rights.
    # -Autostart is Docker's own flag for starting minimised, so no window pops
    # up at every login.
    $exe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    if (-not (Test-Path -LiteralPath $exe) -and ${env:ProgramFiles(x86)}) {
        $exe = Join-Path ${env:ProgramFiles(x86)} 'Docker\Docker\Docker Desktop.exe'
    }
    if (-not (Test-Path -LiteralPath $exe)) {
        Warn "Could not find Docker Desktop to set it to start at login. Turn on Settings > General > 'Start Docker Desktop when you sign in' yourself."
        return
    }
    # For the person installing, which is not always this account: see Get-OtherUser. Their
    # Run key is in their own hive, loaded under HKEY_USERS while they are signed in.
    $other = Get-OtherUser
    $run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $whom = 'you sign in'
    if ($other) {
        $hive = "Registry::HKEY_USERS\$($other.Sid.Value)"
        if (-not (Test-Path -LiteralPath $hive)) {
            Warn "Could not set Docker Desktop to start when $($other.Name) signs in: their settings are not loaded (they are not signed in). Signed in as them, turn on Docker Desktop > Settings > General > 'Start Docker Desktop when you sign in'."
            return
        }
        $run = "$hive\Software\Microsoft\Windows\CurrentVersion\Run"
        $whom = "$($other.Name) signs in"
    }
    try {
        if (-not (Test-Path -LiteralPath $run)) { New-Item -Path $run -Force -ErrorAction Stop | Out-Null }
        New-ItemProperty -LiteralPath $run -Name 'Docker Desktop' -Value "`"$exe`" -Autostart" `
            -PropertyType String -Force -ErrorAction Stop | Out-Null
        Ok "Docker Desktop is set to start when $whom"
    } catch {
        Warn "Could not set Docker to start at login. Turn on Settings > General > 'Start Docker Desktop when you sign in' yourself."
    }
}

# The account this install is for, when that is not the one this runs as: run by the desktop
# app, someone else's administrator password may have been typed into UAC, and then this
# runs as that administrator, whose HKCU and group memberships are not the person's. The app
# names its own user (-OutUser, a SID or DOMAIN\name), in the call that makes the log folder
# (kept for this run) or here. $null when it is this same account, or nobody was named.
# Worked out once.
$script:OtherUserKnown = $false
$script:OtherUser = $null
function Get-OtherUser {
    if ($script:OtherUserKnown) { return $script:OtherUser }
    $script:OtherUserKnown = $true
    $who = $OutUser
    if (-not $who) { $who = Get-Variable -Name KqsDesktopUser -Scope Global -ValueOnly -ErrorAction SilentlyContinue }
    if (-not $who) { return $null }
    $sidType = [System.Security.Principal.SecurityIdentifier]
    try {
        $sid = if ($who -like 'S-1-*') { New-Object $sidType $who } else { (New-Object System.Security.Principal.NTAccount $who).Translate($sidType) }
    } catch {
        Warn "Could not look up the account $($who), so Docker's per-user settings are made for this account instead."
        return $null
    }
    if ($sid.Value -eq [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { return $null }
    $name = $sid.Value
    try { $name = $sid.Translate([System.Security.Principal.NTAccount]).Value } catch { }
    $script:OtherUser = [pscustomobject]@{ Sid = $sid; Name = $name }
    return $script:OtherUser
}

# Docker Desktop runs only for members of docker-users. Its installer adds the account that
# ran it, which here may be the administrator who approved UAC rather than the person, so
# they are added too. It takes effect the next time they sign in.
function Grant-DockerUsers {
    $other = Get-OtherUser
    if (-not $other) { return }
    try {
        Add-LocalGroupMember -Group 'docker-users' -Member $other.Sid.Value -ErrorAction Stop
        Ok "Added $($other.Name) to the docker-users group (it takes effect the next time they sign in)"
    } catch {
        if ("$($_.FullyQualifiedErrorId)" -like 'MemberExists*') { return }
        Warn "Could not add $($other.Name) to the docker-users group, which Docker Desktop needs: $($_.Exception.Message)"
        Warn "In an administrator PowerShell, run: net localgroup docker-users `"$($other.Name)`" /add"
    }
}

function Initialize-Docker {
    Update-SessionPath
    if (Test-Docker) { Ok 'Docker is already installed and running'; }
    else {
        # Docker is not running. Whatever the reason (missing, or installed but its
        # VM won't start), make sure the Windows virtualization features are on
        # first -- that is the most common cause of "Virtualization support not
        # detected", and enabling it needs a reboot before Docker can come up.
        Enable-WindowsVirtualization

        if (Get-Command docker -ErrorAction SilentlyContinue) {
            if ($script:VirtFeaturesJustEnabled) {
                Die "Windows just turned on the features Docker needs. Please REBOOT and run this again to finish.`n$script:VIRT_HELP"
            }
            Say 'Docker is installed but not responding - trying to start Docker Desktop'
            $exe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
            if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe | Out-Null }
            if (-not (Wait-Docker 180)) { Die "Docker is installed but its engine did not start.`n$script:VIRT_HELP" }
        } else {
            if ($SkipDockerInstall) { Die 'Docker is not available and -SkipDockerInstall was given.' }
            if (-not (Confirm-Step 'Docker is not installed. Install Docker Desktop now?')) { Die 'Docker is required.' }
            Install-Docker
            if ($script:VirtFeaturesJustEnabled) {
                Die "Docker Desktop is installed, and Windows just turned on the features it needs. Please REBOOT and run this again to finish.`n$script:VIRT_HELP"
            }
            if (-not (Wait-Docker 600)) {
                Die "Docker Desktop was installed but its engine did not start.`n$script:VIRT_HELP"
            }
        }
    }

    Invoke-Native { docker compose version *> $null }  # see Invoke-Native
    if ($LASTEXITCODE -ne 0) { Die "'docker compose' (v2) is missing. Update Docker Desktop." }
    Ok 'docker compose is available'

    # Runs whether Docker was already here or we just installed it, so the daemon
    # (and therefore the whole stack) is back on its own after any reboot.
    Enable-DockerAutostart
    Grant-DockerUsers
}

# ---------------------------------------------------------------- stack ----

# Compose and the Docker daemon both accept forward slashes on Windows, and
# forward slashes avoid backslash escaping inside the .env file.
#
# Absolute, because it is written to .env as STACK_DIR, and compose reads a bare name
# there (-Dir kn) as a named volume rather than a folder. Resolved against PowerShell's
# own location, which .NET's current directory does not follow, and without needing
# the folder to exist yet.
$StackDir     = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir).TrimEnd('\', '/')
$StackDirPosix = $StackDir -replace '\\', '/'

function Invoke-Compose {
    param([Parameter(ValueFromRemainingArguments = $true)] $ComposeArgs)
    $files = @('-f', (Join-Path $StackDir 'docker-compose.yml'))
    $ports = Join-Path $StackDir 'conf\ports.yml'
    if (Test-Path -LiteralPath $ports) { $files += @('-f', $ports) }
    # docker compose writes all its build and pull progress to stderr, which
    # under 'Stop' would abort the install mid-build. Invoke-Native relaxes that
    # for the call; the exit code below is the real success test.
    Invoke-Native { & docker compose @files --project-directory $StackDir @ComposeArgs }
    if ($LASTEXITCODE -ne 0) { throw "docker compose $($ComposeArgs -join ' ') failed with exit code $LASTEXITCODE" }
}

function Write-TextFile {
    param([string] $Path, [string] $Content)
    # LF endings and no BOM: docker compose keeps a trailing CR as part of the
    # value, which would corrupt STACK_DIR and every path derived from it.
    $normalized = $Content -replace "`r`n", "`n"
    # Written beside it and swapped in, so a full disk leaves the old file whole
    # rather than an empty .env.
    $tmp = "$Path.tmp"
    [System.IO.File]::WriteAllText($tmp, $normalized, (New-Object System.Text.UTF8Encoding $false))
    # [NullString]::Value, not $null: PowerShell hands $null to a .NET string as "",
    # and File.Replace throws on an empty backup name.
    if (Test-Path -LiteralPath $Path) { [System.IO.File]::Replace($tmp, $Path, [NullString]::Value) }
    else { [System.IO.File]::Move($tmp, $Path) }
}

# Written into every install directory. uninstall.ps1 deletes a folder whole only
# when it finds this (or an older install's signature, below).
$StackMarker = '.kqs-install'

# A folder this installer made. New installs carry the marker; older ones, from
# before it existed, by their compose file and the panel's source beside it.
function Test-KqsDir {
    param([string] $Path)
    if (Test-Path -LiteralPath (Join-Path $Path $StackMarker)) { return $true }
    $compose = Join-Path $Path 'docker-compose.yml'
    if ((Test-Path -LiteralPath (Join-Path $Path 'manager') -PathType Container) -and (Test-Path -LiteralPath $compose -PathType Leaf)) {
        return [bool](Select-String -LiteralPath $compose -Pattern 'kaspa-node|kaspa-one-click' -Quiet)
    }
    return $false
}

# -Dir can name any folder, and a refresh replaces same-named entries in it
# wholesale. So write only into a missing or empty folder, or one that is
# already a Kaspa Quick Start install.
function Assert-StackDir {
    if (-not (Test-Path -LiteralPath $StackDir)) { return }
    if (-not (Test-Path -LiteralPath $StackDir -PathType Container)) { Die "$StackDir exists and is not a folder. Choose another with -Dir." }
    # Copying a checkout into itself would delete each folder before copying it.
    if ($SelfDir -and ([System.IO.Path]::GetFullPath($SelfDir).TrimEnd('\', '/') -eq $StackDir)) {
        Die "$StackDir is the folder this installer is running from, so it would copy that folder over itself. Nothing was changed. Choose another folder with -Dir, or run the one-line install instead."
    }
    Assert-NoReparsePoint
    # A lock left by a run that was cut off (a power cut) is not content.
    if (-not (Get-ChildItem -LiteralPath $StackDir -Force | Where-Object { $_.Name -ne $StackLock } | Select-Object -First 1)) { return }
    if (Test-KqsDir $StackDir) { return }
    Die "$StackDir already has files in it and is not a Kaspa Quick Start install, so nothing was written there. Choose a new or empty folder with -Dir."
}

# Run elevated by the desktop app, this works in a folder its user controls. A junction or
# symbolic link planted there would have an administrator write, or on Windows PowerShell 5.1
# (whose Remove-Item -Recurse follows junctions) delete, wherever it points. The installer
# never makes one, so refuse before doing anything.
function Assert-NoReparsePoint {
    if (-not (Test-Path -LiteralPath $StackDir)) { return }
    $link = [System.IO.FileAttributes]::ReparsePoint
    $hit = Get-Item -LiteralPath $StackDir -Force
    if (-not ($hit.Attributes -band $link)) {
        $hit = Get-ChildItem -LiteralPath $StackDir -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($hit) {
        Die "$($hit.FullName) is a junction or symbolic link, which the installer never makes, so nothing was changed. Remove it (the link only, not what it points to) and run the installer again."
    }
}

# Deletes a file or folder, and never anything a junction or symbolic link in it points
# to: a link is removed as itself, and its target is not entered.
function Remove-Tree {
    param([string] $Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Remove-TreeItem (Get-Item -LiteralPath $Path -Force)
}

function Remove-TreeItem {
    param([System.IO.FileSystemInfo] $Item)
    $attrs = $Item.Attributes
    if (-not ($attrs -band [System.IO.FileAttributes]::ReparsePoint)) {
        if ($attrs -band [System.IO.FileAttributes]::ReadOnly) { $Item.Attributes = $attrs -bxor [System.IO.FileAttributes]::ReadOnly }
        if ($Item -is [System.IO.DirectoryInfo]) {
            foreach ($child in $Item.GetFileSystemInfos()) { Remove-TreeItem $child }
        }
    }
    # On a junction or a link to a folder this removes the link (RemoveDirectory), not the folder.
    $Item.Delete()
}

# The indexer's run-*.sh as they are now, to tell whether a refresh changed them.
# Nothing when there are none yet.
function Get-KachatScriptsStamp {
    $files = @(Get-ChildItem -LiteralPath (Join-Path $StackDir 'kachat') -Filter 'run-*.sh' -File -ErrorAction SilentlyContinue | Sort-Object Name)
    return (($files | ForEach-Object { "$($_.Name)=$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)" }) -join ';')
}

function Get-Stack {
    # Docker may have taken minutes to install since Assert-StackDir looked.
    Assert-NoReparsePoint

    $sha = ''
    $tmp = $null
    if ($SelfDir -and (Test-Path -LiteralPath (Join-Path $SelfDir 'docker-compose.yml'))) {
        Say "Using the stack files next to this script ($SelfDir)"
        $src = $SelfDir
    } else {
        # The exact commit, so the panel knows which version it runs and can tell when a
        # newer one is out. Downloaded by that commit, so the two cannot differ. Without it
        # (GitHub's API unreachable) the branch is downloaded as before.
        try {
            $sha = [string](Invoke-RestMethod -Uri "https://api.github.com/repos/$StackRepo/commits/$StackRef" `
                -Headers @{ Accept = 'application/vnd.github.sha' } -UseBasicParsing)
            $sha = $sha.Trim()
        } catch {
            $sha = ''
        }
        if ($sha -notmatch '^[0-9a-f]{40}$') { $sha = '' }
        $what = if ($sha) { "$StackRepo@$StackRef ($($sha.Substring(0, 7)))" } else { "$StackRepo@$StackRef" }
        Say "Downloading the stack from $what"
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("kaspa-" + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        $archive = Join-Path $tmp 'stack.tar.gz'
        $download = if ($sha) { $sha } else { $StackRef }
        Invoke-WebRequest -Uri "https://codeload.github.com/$StackRepo/tar.gz/$download" -OutFile $archive -UseBasicParsing
        # bsdtar ships with Windows 10 1803 and later. Via Invoke-Native because
        # tar reports through stderr, which would abort under 'Stop'.
        Invoke-Native { & tar -xzf $archive -C $tmp }
        if ($LASTEXITCODE -ne 0) { Die 'Could not unpack the downloaded archive.' }
        # GitHub wraps the archive in a <repo>-<ref>\ directory.
        $found = Get-ChildItem -LiteralPath $tmp -Directory |
                 Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'docker-compose.yml') } |
                 Select-Object -First 1
        if (-not $found) { Die "The archive from $StackRepo@$StackRef did not contain the stack." }
        $src = $found.FullName
    }

    New-Item -ItemType Directory -Path $StackDir -Force | Out-Null
    $kachatBefore = Get-KachatScriptsStamp
    Write-TextFile (Join-Path $StackDir $StackMarker) "Kaspa Quick Start install directory. uninstall.ps1 deletes this folder only while this file is in it.`n"
    # Only these are replaced wholesale on a re-install. conf\ holds generated
    # state (node.json, proxies.json) and proxy\ holds issued certificates and
    # generated vhosts - wiping either would cost the user real work.
    foreach ($item in @('docker-compose.yml', 'kaspad', 'manager', 'bridge', 'kachat', 'kassigner', 'uninstall.sh', 'uninstall.ps1', 'README.md')) {
        $from = Join-Path $src $item
        if (-not (Test-Path -LiteralPath $from)) { continue }
        $to = Join-Path $StackDir $item
        Remove-Tree $to
        Copy-Item -LiteralPath $from -Destination $to -Recurse -Force
    }
    # Whatever branch the panel was on (System > Experimental), it now runs the one installed
    # here: forget an experimental branch's description and record this ref as the panel's.
    $exp = Join-Path $StackDir 'EXPERIMENTAL.json'
    if (Test-Path -LiteralPath $exp) { Remove-Item -LiteralPath $exp -Force }
    if (Test-Path -LiteralPath (Join-Path $src 'EXPERIMENTAL.json')) { Copy-Item -LiteralPath (Join-Path $src 'EXPERIMENTAL.json') -Destination $exp -Force }
    New-Item -ItemType Directory -Force -Path (Join-Path $StackDir 'conf') | Out-Null
    Set-Content -LiteralPath (Join-Path $StackDir 'conf\panel-ref') -Value $StackRef -NoNewline -Encoding ascii
    # The commit just installed, for the panel's own update check. Unknown (a local
    # checkout, or GitHub's API unreachable) means no update is ever claimed.
    $installed = Join-Path $StackDir 'conf\panel-installed'
    if ($sha) {
        # LF line endings: the panel reads it on Linux.
        Write-TextFile $installed "repo=$StackRepo`nref=$StackRef`nsha=$sha`n"
    } elseif (Test-Path -LiteralPath $installed) {
        Remove-Item -LiteralPath $installed -Force
    }

    # The manager writes nginx's configuration into these as soon as it boots,
    # which is before the proxy can be switched on.
    foreach ($sub in @('conf', 'proxy\conf.d', 'proxy\snippets')) {
        New-Item -ItemType Directory -Path (Join-Path $StackDir $sub) -Force | Out-Null
    }

    # kaspad reads this the moment it boots, so it has to exist before anyone
    # presses Start -- otherwise the node comes up on kaspad's own defaults
    # (gRPC on 127.0.0.1, no wRPC at all) and the panel cannot reach it.
    # It seeds what the panel defaults to: P2P, and the wRPC-JSON channel the
    # panel speaks. gRPC and wRPC Borsh stay unbound until something asks.
    $argsFile = Join-Path $StackDir 'conf\kaspad.args'
    if (-not (Test-Path -LiteralPath $argsFile)) {
        Write-TextFile $argsFile @'
# Seeded by install.ps1; regenerated by the control panel when you change settings.
# --appdir, --yes and --utxoindex are added by the container entrypoint; the
# marker below is what decides whether the index is on.
# utxoindex-managed: on
--listen=0.0.0.0:16111
--nogrpc
--rpclisten-json=0.0.0.0:18110
--loglevel=info
--outpeers=8
--maxinpeers=128
--rpcmaxclients=128
'@
    }

    # No published ports. The node talks out to the network either way; letting
    # the world talk back is a decision made in the panel.
    $portsFile = Join-Path $StackDir 'conf\ports.yml'
    if (-not (Test-Path -LiteralPath $portsFile)) {
        Write-TextFile $portsFile @'
# Regenerated by the control panel whenever you change which ports are public.
services:
  kaspad:
    ports:
      []
'@
    }

    # Scripts that run inside Linux containers must keep LF endings: the entrypoint
    # is copied into the kaspad image, and the indexers mount kachat\run-*.sh. A
    # checkout made without .gitattributes gives them CRLF, and a CRLF run-*.sh
    # fails on its first line, so the indexer crash-loops.
    $lfScripts = @(Join-Path $StackDir 'kaspad\entrypoint.sh')
    $lfScripts += @(Get-ChildItem -LiteralPath (Join-Path $StackDir 'kachat') -Filter '*.sh' -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    foreach ($lf in $lfScripts) {
        if (Test-Path -LiteralPath $lf) { Write-TextFile $lf ([System.IO.File]::ReadAllText($lf)) }
    }

    # The indexers mount each run-*.sh as a single file, and a single-file bind mount
    # holds on to the file it was started with: the copy above made new files, so a
    # running indexer keeps the old scripts until it starts again. A restart remounts
    # them. Only when they changed (compared after the LF fix-up, which every install
    # applies), and only the two indexers that mount them; a stopped one picks them up
    # whenever it is next started.
    if ((Get-KachatScriptsStamp) -ne $kachatBefore) {
        $running = @(Invoke-Native { & docker ps --format '{{.Names}}' 2>$null }) | Where-Object { $_ -match '^kaspa-node-kachat(-testnet)?$' }
        foreach ($c in $running) {
            Say "Restarting $c so it runs the updated indexer scripts"
            Invoke-Native { & docker restart $c *> $null }
            if ($LASTEXITCODE -ne 0) { Warn "Could not restart $c. Restart it from the panel so it picks up the new scripts." }
        }
    }

    if ($tmp) { try { Remove-Tree $tmp } catch { Warn "Could not remove the download folder $($tmp): $($_.Exception.Message)" } }
    Ok "Stack files are in $StackDir"
}

function Get-LatestRelease {
    try {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$UpstreamRepo/releases/latest" `
            -Headers @{ 'User-Agent' = 'kaspa-one-click-installer'; 'Accept' = 'application/vnd.github+json' } `
            -TimeoutSec 20
        return $release.tag_name
    } catch {
        return $null
    }
}

function New-RandomHex {
    param([int] $Bytes = 32)
    $buffer = New-Object byte[] $Bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    return ([BitConverter]::ToString($buffer) -replace '-', '').ToLower()
}

function Read-EnvValue {
    param([string] $Path, [string] $Key)
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
        if ($line -match "^$Key=(.*)$") { return $Matches[1] }
    }
    return ''
}

# ----------------------------------------------------------------- main ----

Write-Host ''
Write-Host 'Kaspa one-click node' -ForegroundColor White
Write-Host "install dir $StackDir"
Write-Host "panel       http://localhost:$GuiPort"
Write-Host ''

Assert-StackDir
New-Item -ItemType Directory -Path $StackDir -Force | Out-Null
Lock-StackDir
Initialize-Docker
Get-Stack
# A re-run adopts what is already in .env for anything not passed explicitly: the panel
# changes the panel port, its bind and the kaspad version itself, and a
# reinstall must not quietly undo those (kachat-audits KQS-004).
$envFile = Join-Path $StackDir '.env'
if (Test-Path -LiteralPath $envFile) {
    $v = Read-EnvValue $envFile 'GUI_PORT'
    if ($v -and -not $PSBoundParameters.ContainsKey('GuiPort') -and -not $env:KASPA_GUI_PORT) { $GuiPort = [int]$v }
    $v = Read-EnvValue $envFile 'MANAGER_BIND'
    if ($v -and -not $PSBoundParameters.ContainsKey('Bind') -and -not $env:KASPA_MANAGER_BIND) { $Bind = $v }
    $v = Read-EnvValue $envFile 'KASPAD_VERSION'
    if ($v -and -not $Version) { $Version = $v }
}

Resolve-GuiPort

if (-not $Version) {
    Say "Looking up the newest kaspad release from $UpstreamRepo"
    $Version = Get-LatestRelease
    if (-not $Version) { $Version = 'v2.0.1'; Warn "Could not reach the GitHub API; falling back to $Version." }
}
Ok "kaspad $Version"

# Again, right before .env is read and written: the GUI port check and the GitHub lookup above
# can take a while, and a link planted meanwhile would have this (elevated) run write through
# it. install.sh does the same in write_env.
Assert-NoReparsePoint
$existingHash   = Read-EnvValue $envFile 'ADMIN_PASSWORD_HASH'
$existingSecret = Read-EnvValue $envFile 'SESSION_SECRET'
if (-not $existingSecret) { $existingSecret = New-RandomHex 32 }

# Merges instead of overwriting (kachat-audits KQS-004): the installer owns only the keys
# below; every other line -- the database passwords and push secret the panel generated,
# the testnet settings, the names manifest -- is carried over untouched. A fresh template
# used to drop them, the panel generated new database passwords, and the existing
# Postgres/MariaDB volumes refused every app.
$envHeader = '# Generated by install.ps1. Delete this file only if you also remove the stack.'
$installerKeys = '^(STACK_DIR|KASPAD_VERSION|KASPAD_REPO_URL|UPSTREAM_REPO|GUI_PORT|MANAGER_BIND|HTTP_PORT|HTTPS_PORT|SESSION_SECRET|ADMIN_PASSWORD_HASH)='
$keptLines = @()
if (Test-Path -LiteralPath $envFile) {
    $keptLines = @([System.IO.File]::ReadAllLines($envFile) | Where-Object {
        $_ -notmatch $installerKeys -and $_ -ne $envHeader -and $_.Trim() -ne '' -and $_ -notmatch '^# Generated by install\.(sh|ps1)\.'
    })
}

Write-TextFile $envFile ((@"
$envHeader
STACK_DIR=$StackDirPosix
KASPAD_VERSION=$Version
KASPAD_REPO_URL=https://github.com/$UpstreamRepo
UPSTREAM_REPO=$UpstreamRepo
GUI_PORT=$GuiPort
MANAGER_BIND=$Bind
SESSION_SECRET=$existingSecret
ADMIN_PASSWORD_HASH=$existingHash
"@).TrimEnd() + "`n" + (($keptLines -join "`n")) + "`n")

# Work out the final auth state before building anything, so the warning lands
# before the user walks away from a long build.
$isLoopback = $Bind -eq '127.0.0.1' -or $Bind -eq '::1' -or $Bind -eq 'localhost' -or $Bind.StartsWith('127.')

# The password is no longer typed here. On the default loopback bind the panel
# asks for one on first open, which is easier to get right than a hidden prompt
# and does not hold up a long build. -Password still works for a scripted
# install. A non-loopback bind without one gets a warning and a question below,
# which -Yes answers yes. The panel itself then shows only its set-password
# screen, and accepts that first password only from this machine.
$authState = 'none'
if ($Password)          { $authState = 'set' }
elseif ($NoPassword)    { $authState = 'cleared' }
elseif ($existingHash)  { $authState = 'kept' }


if ($authState -notin @('set', 'kept') -and -not $isLoopback) {
    Warn "The panel has no password and you asked for it on $Bind."
    Warn "It controls the Docker daemon, so anyone who reaches port $GuiPort owns this machine."
    Warn 'Use -Password <pass>, or -Bind 127.0.0.1 to keep it on this machine only.'
    if (-not (Confirm-Step 'Continue anyway?')) { Die 'Aborted.' }
}

Say 'Building images'
Invoke-Compose build manager

function Write-PasswordHash {
    param([string] $Hash)
    Assert-NoReparsePoint
    $lines = [System.IO.File]::ReadAllLines($envFile) | Where-Object { $_ -notmatch '^ADMIN_PASSWORD_HASH=' }
    Write-TextFile $envFile (($lines + "ADMIN_PASSWORD_HASH=$Hash") -join "`n")
}

if ($authState -eq 'set') {
    # Via Invoke-Native (and 2>$null): docker run emits the WSL2 stderr warning
    # here too, which would abort under 'Stop'. stdout is the hash we capture.
    # $OutputEncoding is what PowerShell encodes piped text to a native program in.
    # Windows PowerShell 5.1 defaults it to ASCII, which turns every non-ASCII
    # character of the password into '?', so the hash would not match what the owner
    # types. UTF-8 without a BOM (a BOM would become part of the password), for this
    # call only.
    $prevOutputEncoding = $OutputEncoding
    $OutputEncoding = New-Object System.Text.UTF8Encoding $false
    try {
        $hash = Invoke-Native { $Password | & docker run --rm -i $ManagerImage node lib/hash-password.js 2>$null }
    } finally {
        $OutputEncoding = $prevOutputEncoding
    }
    if ($LASTEXITCODE -ne 0 -or -not $hash) { Die 'Could not hash the admin password.' }
    Write-PasswordHash $hash
} elseif ($authState -eq 'cleared') {
    Write-PasswordHash ''
}

# The panel, and nothing else. The node stays off until it is switched on
# there, so a fresh install never syncs a chain, opens a port or fills a disk
# that nobody has asked it to.
Say 'Starting the control panel'
Invoke-Compose up -d manager

# The node is not touched here at all. It is installed, started, stopped and
# removed from the panel, like everything else the stack can run.

# uninstall.ps1 finds the install it sits in by itself, but a folder other than the default
# is still named, so the line stays right however it is run. In double quotes, which work
# the same in PowerShell, cmd and the Run box (a Windows path cannot hold a double quote).
# Not when the path has $ or a backtick in it, which PowerShell expands inside double
# quotes, or %, which cmd does: then it is PowerShell's single quotes, and the line says so.
$plainPath = $StackDir -notmatch '[$`%]'
$q = if ($plainPath) { { param($s) '"' + $s + '"' } } else { { param($s) "'" + ($s -replace "'", "''") + "'" } }
$uninstallCmd = "powershell -ExecutionPolicy Bypass -File $(& $q (Join-Path $StackDir 'uninstall.ps1'))"
if ($StackDir -ne (Join-Path $env:USERPROFILE '.kaspa-node')) { $uninstallCmd += " -Dir $(& $q $StackDir)" }
if (-not $plainPath) { $uninstallCmd = "In PowerShell: $uninstallCmd" }

Write-Host ''
Write-Host '-------------------------------------------------' -ForegroundColor DarkGray
Write-Host 'Your Kaspa control panel is running.' -ForegroundColor Green
Write-Host ''
Write-Host "  Control panel   http://localhost:$GuiPort"
Write-Host '  Nothing else    not installed yet, including the node' -ForegroundColor Yellow
Write-Host '                  every service is installed from the panel, when you want it' -ForegroundColor DarkGray
switch ($authState) {
    'set'  { Write-Host '  Sign in         with the password you supplied' -ForegroundColor DarkGray }
    'kept' { Write-Host '  Sign in         with the password from your previous install' -ForegroundColor DarkGray }
    default {
        if ($isLoopback) {
            Write-Host '  Password        set it in the panel when you first open it' -ForegroundColor Green
            Write-Host "                  the panel is bound to $Bind, so only this machine can reach it until you do" -ForegroundColor DarkGray
            # On Docker Desktop the containers reach the panel as this machine does, so the
            # first password also takes a code only the owner can read (the panel's setupCode).
            $engine = Invoke-Native { & docker info --format '{{.OperatingSystem}}' 2>$null }
            if ("$engine" -match 'Docker Desktop') {
                Write-Host '  Setup code      the first-run screen also asks for a one-time code: open' -ForegroundColor Green
                Write-Host "                  $(Join-Path $StackDir 'conf\first-password-code') once the panel is open, and copy it from there" -ForegroundColor DarkGray
            }
        } else {
            Write-Host '  Password        set it in the panel when you first open it, from this machine' -ForegroundColor Yellow
            Write-Host "                  WARNING: bound to $Bind with no password yet; until one is set, others see only the set-password screen" -ForegroundColor Yellow
        }
    }
}
Write-Host @"

  First run        Only the panel is installed. Open it and press Install on
                   Kaspad to build and start the node; every other service
                   works the same way, and each has an Uninstall tab that
                   takes its data with it. The UTXO index starts on, because
                   wallets and explorers ask the node for exactly that; it is
                   a checkbox under Indexes & flags if you want it off.

                   Anything you do publish binds 127.0.0.1 until you change
                   "Publish on" to 0.0.0.0, so going public takes both.

  Ports to forward on your router, once you have switched them on:
      16111/tcp   P2P            (required to be a public node)
      16110/tcp   gRPC           (wallets and tools, and the stratum bridge)
      17110/tcp   wRPC Borsh     (the KaChat indexer reads the chain here)
      18110/tcp   wRPC JSON      (the panel already uses it internally)
      5555/tcp    stratum        (only if you mine, and only for remote miners)

  Web addresses   A name on a domain you own, like node.example.com, goes
                  through a Cloudflare Tunnel (Tunnel & domains in the panel).
                  Nothing to forward for those, and no certificate to renew.

  Mining          Open the Mining tab to switch on the stratum bridge and
                  watch hashrate, workers and blocks found. It needs the gRPC
                  listener, and tells you so if it is still off.

  Everything lives in $StackDir
  Remove it all with:
      $uninstallCmd

"@
Write-Host '-------------------------------------------------' -ForegroundColor DarkGray
Write-Host ''

Say 'First lines from the control panel'
Start-Sleep -Seconds 3
# Via Invoke-Native: docker logs writes to stderr, and a throw here would end the
# install on an error even though everything succeeded.
Invoke-Native { & docker logs --tail 25 kaspa-node-manager }
Write-Host ''
Write-Host 'Follow along with: docker logs -f kaspa-node-manager' -ForegroundColor DarkGray
Write-Host 'And the node, once you have started it: docker logs -f kaspa-node-kaspad' -ForegroundColor DarkGray
Write-Host ''

# Done with the folder. What follows only waits on a key.
Unlock-StackDir

# ------------------------------------------------------------------- open ---
#
# The last thing, and the one thing anybody wants after all of that: the panel,
# open. Offered rather than done, because an installer that seizes the browser
# on a machine somebody is working on is a rude thing to be.
#
# Skipped with -Yes (a scripted install) and on a host with no desktop. NOT gated
# on redirected input: the one-liner runs as `irm ... | iex`, which feeds the
# script in on stdin -- so Read-Host would see the empty pipe, not the keyboard,
# and the prompt would never wait. Reading a keystroke straight from the console
# host (RawUI.ReadKey) is the Windows equivalent of Linux's /dev/tty: it reaches
# the real keyboard regardless of what stdin is, and throws (caught below) when
# there is genuinely no interactive console.
if (-not $Yes -and [Environment]::UserInteractive) {
    $url = "http://localhost:$GuiPort"
    Write-Host ''
    Write-Host "  Press Enter to open Kaspa Quick Start at $url " -ForegroundColor Cyan -NoNewline
    try {
        while ($true) {
            $key = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
            if ($key.VirtualKeyCode -eq 13) { break }   # Enter
        }
        Write-Host ''
        Start-Process $url
        Ok "Opened $url"
    } catch {
        Write-Host ''
        Ok "Your panel is ready at $url (open it in your browser)."
    }
}
