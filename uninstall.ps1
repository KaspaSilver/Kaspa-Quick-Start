<#
.SYNOPSIS
    Removes everything install.ps1 created.

.DESCRIPTION
    irm https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.ps1 | iex

    By default this is a TRUE uninstall: nothing from the install is left behind.
    It removes the containers, the built images, the network, every data volume
    (including the synced blockchain), and the install directory. A later
    reinstall starts clean and re-syncs the chain from scratch (that takes hours).

    Want a reinstall without the re-sync? Pass -KeepData: it keeps the synced
    chain, the app data volumes and the install directory, so a reinstall
    re-adopts them and the node is already synced. The images still go either
    way, so a reinstall builds or downloads them again.

    Docker Desktop itself is deliberately never touched - it is shared
    machine-wide, and removing it would take every unrelated container, image
    and volume with it.
#>
[CmdletBinding()]
param(
    # The install this script sits in, when it is one: the copy install.ps1 leaves in a
    # folder chosen with -Dir then removes that folder, not the default one. Run through
    # irm | iex there is no such folder, and the default is the usual one.
    [string] $Dir = $(if ($env:KASPA_STACK_DIR) { $env:KASPA_STACK_DIR }
                      elseif ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot '.kqs-install'))) { $PSScriptRoot }
                      else { Join-Path $env:USERPROFILE '.kaspa-node' }),
    [switch] $KeepData,
    [switch] $DeleteData,
    [switch] $KeepBaseImages,
    [switch] $Yes,
    # For the desktop app's elevated run only; see the block below.
    [string] $OutDir,
    [string] $OutUser,
    [int]    $ExitCode
)

# The desktop app's elevated run (desktop-installer/installer.js) calls this script three
# times in one Windows PowerShell process: with -OutDir and -OutUser, to make the folder its
# log and result go in; then for the uninstall itself, its output sent to the log there; and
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
        $done = Join-Path $OutDir 'kaspa-quick-start-uninstall.done'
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
    # The uninstall that follows in this process is the desktop app's (see Stop-Uninstall).
    $global:KqsDesktopRun = $true
    return
}

$ErrorActionPreference = 'Continue'

# How a failure ends this. exit ends the PowerShell process, which is right when it runs
# from a file, or for the desktop app (its process exists only for this run, and its
# finally block still leaves the result). Run as `irm ... | iex`, that process is the
# person's own window, and exit would close it along with the reason it stopped. There a
# failure throws instead, and the window stays open with the message in it.
$UseExit = [bool]$PSCommandPath -or [bool](Get-Variable -Name KqsDesktopRun -Scope Global -ValueOnly -ErrorAction SilentlyContinue)
function Stop-Uninstall {
    Unlock-StackDir
    if ($UseExit) { exit 1 }
    throw 'The uninstall stopped. The reason is above.'
}

# A true uninstall by default: wipe everything so nothing lingers. -KeepData opts
# into keeping the synced chain + install dir, so a reinstall needs no re-sync. -DeleteData
# is accepted for explicitness (it is already the default) and always wins.
$Keep = $KeepData.IsPresent -and -not $DeleteData.IsPresent

function Say  { param($m) Write-Host "==> $m" -ForegroundColor Cyan }
function Ok   { param($m) Write-Host "  ok $m" -ForegroundColor Green }
function Warn { param($m) Write-Host "warn $m" -ForegroundColor Yellow }
# Volumes the data removal could not delete; the closing message says so instead of "all gone".
$script:VolumesLeft = @()

function Confirm-Step {
    param([string] $Question)
    if ($Yes) { return $true }
    $reply = Read-Host "$Question [y/N]"
    return ($reply -match '^(y|yes)$')
}

# Absolute, as install.ps1 wrote it, so the folder named in the messages is the same
# one wherever this runs from. Resolved against PowerShell's own location, which
# .NET's current directory does not follow.
$StackDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir).TrimEnd('\', '/')

# The named volumes in docker-compose.yml's volumes: block, exactly (keep in step), plus
# K Nextcloud's two, which older versions made and the panel now keeps on update.
$StackVolumes = @('kaspa-node-data', 'kaspa-node-bridge-data', 'kaspa-node-kachat-db-data', 'kaspa-node-kachat-app-data',
                  'kaspa-node-nextcloud-db-data', 'kaspa-node-nextcloud-data', 'kaspa-node-libretranslate-models',
                  'kaspa-node-testnet-data', 'kaspa-node-bridge-testnet-data', 'kaspa-node-bridge-testnet14-data', 'kaspa-node-kachat-db-testnet-data',
                  'kaspa-node-kachat-app-testnet-data', 'kaspa-node-kachat-names-db-data', 'kaspa-node-kachat-names-db-testnet-data')

# One install or uninstall at a time in a folder, the same lock install.ps1 takes (see its
# Lock-StackDir): a file held open with no sharing while this runs, deleted on close.
$StackLock = '.kqs-lock'

function Lock-StackDir {
    Unlock-StackDir
    $path = Join-Path $StackDir $StackLock
    try {
        $script:KqsLock = New-Object System.IO.FileStream($path, [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::DeleteOnClose)
    } catch {
        $e = $_.Exception
        if ($e.InnerException) { $e = $e.InnerException }
        if ($e -is [System.IO.IOException]) { Warn "Another install or uninstall is still running in $StackDir. Wait for it to finish, then run this again." }
        else { Warn "Could not take the lock $($path): $($e.Message)" }
        Stop-Uninstall
    }
}

function Unlock-StackDir {
    $held = Get-Variable -Name KqsLock -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if ($held) { $held.Dispose(); $script:KqsLock = $null }
}

# Whatever stops this script, its lock goes with it. Run with & from a prompt, an open file
# would otherwise stay locked until .NET got round to collecting it.
trap { Unlock-StackDir; break }

# Run elevated by the desktop app, this works in a folder its user controls. A junction or
# symbolic link planted there would have an administrator delete wherever it points (Windows
# PowerShell 5.1's Remove-Item -Recurse follows junctions). The installer never makes one,
# so refuse before doing anything.
function Assert-NoReparsePoint {
    if (-not (Test-Path -LiteralPath $StackDir)) { return }
    $link = [System.IO.FileAttributes]::ReparsePoint
    $hit = Get-Item -LiteralPath $StackDir -Force
    if (-not ($hit.Attributes -band $link)) {
        $hit = Get-ChildItem -LiteralPath $StackDir -Recurse -Force -Attributes ReparsePoint -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($hit) {
        Warn "$($hit.FullName) is a junction or symbolic link, which the installer never makes, so nothing was removed."
        Warn 'Remove it (the link only, not what it points to) and run the uninstall again.'
        Stop-Uninstall
    }
}

# Deletes a folder, and never anything a junction or symbolic link in it points to: a link
# is removed as itself, and its target is not entered. Carries on past what it cannot
# delete, as Remove-Item did; the caller checks what is left.
function Remove-TreeItem {
    param([System.IO.FileSystemInfo] $Item)
    $attrs = $Item.Attributes
    if (-not ($attrs -band [System.IO.FileAttributes]::ReparsePoint)) {
        if ($attrs -band [System.IO.FileAttributes]::ReadOnly) { $Item.Attributes = $attrs -bxor [System.IO.FileAttributes]::ReadOnly }
        if ($Item -is [System.IO.DirectoryInfo]) {
            foreach ($child in $Item.GetFileSystemInfos()) { try { Remove-TreeItem $child } catch { } }
        }
    }
    # On a junction or a link to a folder this removes the link (RemoveDirectory), not the folder.
    $Item.Delete()
}

# A folder install.ps1 made: it writes .kqs-install into every install. Older
# installs, from before that marker, are known by their compose file and the
# panel's source beside it. Anything else is never deleted, whatever -Dir says.
function Test-KqsDir {
    param([string] $Path)
    if (Test-Path -LiteralPath (Join-Path $Path '.kqs-install')) { return $true }
    $compose = Join-Path $Path 'docker-compose.yml'
    if ((Test-Path -LiteralPath (Join-Path $Path 'manager') -PathType Container) -and (Test-Path -LiteralPath $compose -PathType Leaf)) {
        return [bool](Select-String -LiteralPath $compose -Pattern 'kaspa-node|kaspa-one-click' -Quiet)
    }
    return $false
}

Write-Host ''
Write-Host 'Remove the Kaspa one-click node' -ForegroundColor White
Write-Host "  directory $StackDir" -ForegroundColor DarkGray
if ($Keep) {
    Write-Host '  chain + app data and the install directory will be KEPT (a reinstall needs no re-sync; images are rebuilt)' -ForegroundColor DarkGray
} else {
    Write-Host '  EVERYTHING is removed: containers, images, network, the chain + all app' -ForegroundColor Yellow
    Write-Host "  data, and $StackDir. A reinstall re-syncs from scratch (hours)." -ForegroundColor Yellow
    Write-Host '  run with -KeepData to keep the chain, so a reinstall needs no re-sync' -ForegroundColor DarkGray
}
Write-Host ''

if (-not (Confirm-Step 'Proceed?')) { Write-Host 'Nothing was removed.'; if ($UseExit) { exit 0 }; return }

# Only in an install's own folder: -Dir can name any folder, and nothing in one that is not
# an install is deleted or made.
if ((Test-Path -LiteralPath $StackDir -PathType Container) -and (Test-KqsDir $StackDir)) {
    Assert-NoReparsePoint
    Lock-StackDir
}

$dockerUsable = $false
if (Get-Command docker -ErrorAction SilentlyContinue) {
    docker info 2>&1 | Out-Null
    $dockerUsable = ($LASTEXITCODE -eq 0)
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Warn 'Docker is not installed, so there are no containers, images or volumes to remove.'
} elseif (-not $dockerUsable) {
    # Present but unreachable - say so plainly. Silently doing nothing is exactly
    # how a "panel still running after uninstall" happens.
    Warn 'Docker is installed but not reachable (Docker Desktop may be stopped, or it needs elevated access).'
    Warn 'Start Docker Desktop, or open an elevated PowerShell, then re-run the uninstall.'
    Stop-Uninstall
} else {
    # Graceful path: compose down with EVERY profile (kachat-desktop / bot /
    # translate were missing before, so those services were left running).
    $composeFile = Join-Path $StackDir 'docker-compose.yml'
    if (Test-Path -LiteralPath $composeFile) {
        Say 'Stopping the stack (docker compose down)'
        $files = @('-f', $composeFile)
        $ports = Join-Path $StackDir 'conf\ports.yml'
        if (Test-Path -LiteralPath $ports) { $files += @('-f', $ports) }
        $down = @('--profile','mining','--profile','kachat','--profile','kachat-desktop',
                  '--profile','proxy',
                  '--profile','bot','--profile','translate',
                  'down','--remove-orphans','--rmi','local')
        if (-not $Keep) { $down += '--volumes' }
        & docker compose @files --project-directory $StackDir @down 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { Warn 'compose down reported an error; sweeping objects directly.' }
    }

    # Hard backstop: sweep EVERY container this stack created - by name prefix AND
    # by the compose-project label - instead of trusting a hardcoded list or the
    # right set of profiles. This guarantees the panel (and every service) is gone.
    Say 'Removing all Kaspa Quick Start containers'
    $ids = @()
    $ids += & docker ps -aq --filter 'name=^kaspa-node-' 2>$null
    # And the panel's short-lived backup helpers (manager/lib/backup.js names them kqs-backup-*),
    # which mount the data volumes and would keep them from being removed.
    $ids += & docker ps -aq --filter 'name=^kqs-backup-' 2>$null
    $ids += & docker ps -aq --filter 'label=com.docker.compose.project=kaspa-node' 2>$null
    $ids = $ids | Where-Object { $_ } | Sort-Object -Unique
    if ($ids.Count -gt 0) {
        & docker rm -f @ids 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { Ok "removed $($ids.Count) container(s)" }
        else { Warn 'some containers would not remove (checked again below)' }
    } else {
        Ok 'no Kaspa Quick Start containers were running'
    }

    Say 'Removing images'
    # Images this stack built (kaspa-one-click/, and kaspa-quick-start/ for the NFC card helper older versions built).
    $all = @(& docker images --format '{{.Repository}}:{{.Tag}}' 2>$null | Where-Object { $_ })
    $built = $all | Where-Object { $_ -match '^kaspa-(one-click|quick-start)/' }
    foreach ($image in $built) {
        & docker rmi -f $image 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { Ok "removed image $image" }
    }
    # And what no name matches: the untagged (<none>) images a rebuild under the same tag
    # leaves behind. Compose labels everything it builds with the project's name, so those
    # are found by that label, the same as the volumes below.
    $labelled = @(& docker images -q --filter 'label=com.docker.compose.project=kaspa-node' 2>$null | Where-Object { $_ } | Sort-Object -Unique)
    $n = 0
    foreach ($id in $labelled) {
        & docker rmi -f $id 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { $n++ }
    }
    if ($n -gt 0) { Ok "removed $n more image(s) this stack built, untagged ones from rebuilds included" }

    if (-not $KeepBaseImages) {
        # Images the stack pulled: the ones it runs as they are, the bases its own
        # images are built on (Nextcloud's by major version, one per update step), and
        # two that older installs pulled (certbot, Nextcloud's imaginary). All of this
        # stack's containers are gone by now, so a container still on one of these
        # belongs to another project, and the image stays. --filter ancestor does not
        # see containers of an image built FROM one of these, since BuildKit and the
        # containerd store record no parent. Removing the base then takes nothing
        # from that image (the layers it shares stay with it), and that project pulls
        # the base again on its next build.
        $pulled = @('nextcloud:stable', 'certbot/certbot:latest', 'nextcloud/aio-imaginary:latest')
        $pulled += @($all | Where-Object { $_ -match '^(kaspanet/cpuminer:|libretranslate/libretranslate:|nextcloud:[0-9]+$)' })
        $pulled += @('nginx:1.27-alpine', 'cloudflare/cloudflared:2026.10.2',
                     'postgres:17-alpine', 'mariadb:10.11', 'redis:7-alpine',
                     'node:22-alpine', 'alpine:3.21', 'alpine:3.23', 'rust:1.91-alpine3.23', 'rust:1.95-alpine3.23', 'python:3.12-alpine')
        foreach ($image in $pulled) {
            & docker image inspect $image 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { continue }
            $users = @(& docker ps -aq --filter "ancestor=$image" 2>$null | Where-Object { $_ })
            if ($users.Count -gt 0) { Ok "kept image $image (another project's containers use it)"; continue }
            & docker rmi $image 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) { Ok "removed image $image" }
        }
    }

    if (-not $Keep) {
        Say 'Removing data volumes'
        # This stack's volumes only: whatever compose labelled as project kaspa-node
        # (so a newly added volume can't be missed), plus the exact names from
        # docker-compose.yml's volumes: block in case one was created without that
        # label. Never a name match: docker's name filter matches anywhere in the
        # name, and took another project's my-kaspa-node-backup with it.
        $vols = @()
        $vols += & docker volume ls -q --filter 'label=com.docker.compose.project=kaspa-node' 2>$null
        $vols += $StackVolumes
        $vols = $vols | Where-Object { $_ } | Sort-Object -Unique
        foreach ($volume in $vols) {
            & docker volume inspect $volume 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { continue }
            & docker volume rm -f $volume 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) { Ok "removed volume $volume" }
            else {
                # Most often still mounted by a container outside this stack.
                Warn "could not remove volume $volume (is another container using it?)"
                $script:VolumesLeft += $volume
            }
        }
        if ($script:VolumesLeft.Count -gt 0) {
            Warn 'Remove what is left by hand once nothing uses it:'
            Warn "    docker volume rm $($script:VolumesLeft -join ' ')"
        }
    }

    Say 'Removing the network'
    & docker network rm kaspa-node-net 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Ok 'removed network kaspa-node-net' }
    # The NFC card helper's own network, which older versions of the panel made.
    & docker network rm kaspa-node-nfc 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Ok 'removed network kaspa-node-nfc' }
    # Tunnel & domains' own network between nginx and the tunnel connector.
    & docker network rm kaspa-node-tunnel 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Ok 'removed network kaspa-node-tunnel' }

    # The build cache is left alone. Docker cannot tell which of it this stack made:
    # it carries no project label, and `docker builder prune` takes every other
    # project's unused cache with ours. So say how to reclaim it instead.
    Ok "kept the build cache, which Docker cannot tell apart from other projects'"
    Write-Host '     to reclaim it for every project on this machine: docker builder prune' -ForegroundColor DarkGray

    # Verify: never claim success while a container is still up. This is the check
    # that would have caught "panel still running" instead of printing Done.
    $survivors = @(& docker ps -aq --filter 'name=^kaspa-node-' 2>$null | Where-Object { $_ })
    if ($survivors.Count -gt 0) {
        Warn "$($survivors.Count) Kaspa Quick Start container(s) are STILL present after uninstall:"
        & docker ps -a --filter 'name=^kaspa-node-' --format '       {{.Names}}  ({{.Status}})' 2>$null | ForEach-Object { Write-Host $_ }
        Warn 'Remove them by hand with:'
        Warn '    docker rm -f $(docker ps -aq --filter name=kaspa-node-)'
        Stop-Uninstall
    }
    Ok 'verified: no Kaspa Quick Start containers remain'
}

if (Test-Path -LiteralPath $StackDir) {
    if ($Keep) {
        # The directory holds .env, and install re-reads its password hash and
        # session secret. Keeping it (and the data volumes) is what lets a
        # reinstall re-adopt the synced chain and the apps' databases as-is.
        Say "Keeping $StackDir (its .env holds what a reinstall needs to re-adopt your data)"
    } else {
        # Refuse to delete anything that is not recognisably our install directory:
        # -Dir can name a shared folder, and this deletes it whole.
        if (Test-KqsDir $StackDir) {
            Say "Removing $StackDir"
            # The lock file is in the folder, and open files cannot be deleted.
            Unlock-StackDir
            try { Remove-TreeItem (Get-Item -LiteralPath $StackDir -Force) } catch { }
            if (-not (Test-Path -LiteralPath $StackDir)) { Ok "removed $StackDir" }
            else { Warn "Could not fully remove $StackDir - delete it by hand." }
        } else {
            Warn "$StackDir is not a Kaspa Quick Start install folder (it has no .kqs-install marker), so nothing in it was deleted."
            Warn 'If it holds only Kaspa Quick Start files, delete it yourself.'
        }
    }
}

Unlock-StackDir

Write-Host ''
if (-not $Keep -and $script:VolumesLeft.Count -gt 0) {
    Write-Host 'Done, with data left. The containers, images and network are gone, but these volumes' -ForegroundColor Yellow
    Write-Host "could not be removed (see above): $($script:VolumesLeft -join ', '). Only Docker Desktop was left installed." -ForegroundColor Yellow
} elseif ($Keep) {
    Write-Host 'Done. The containers, images and network are gone; your synced chain,' -ForegroundColor Green
    Write-Host "app data and $StackDir were kept. Reinstall any time and it picks up where it left off." -ForegroundColor Green
} elseif (Test-Path -LiteralPath $StackDir) {
    Write-Host 'Done. Every container, image, volume and the network are gone.' -ForegroundColor Green
    Write-Host "$StackDir is still there (see above). Only Docker Desktop was left installed." -ForegroundColor Green
} else {
    Write-Host 'Done. Nothing from the install is left: every container, image, volume,' -ForegroundColor Green
    Write-Host "the network and $StackDir are gone. Only Docker Desktop was left installed." -ForegroundColor Green
    Write-Host 'Next time, uninstall with -KeepData to keep the chain, so a reinstall needs no re-sync.' -ForegroundColor DarkGray
}
Write-Host ''
