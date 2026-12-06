<#
.SYNOPSIS
    Removes everything install.ps1 created.

.DESCRIPTION
    irm https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.ps1 | iex

    By default this is a TRUE uninstall: nothing from the install is left behind.
    It removes the containers, the built images, the network, every data volume
    (including the synced blockchain), and the install directory. A later
    reinstall starts clean and re-syncs the chain from scratch (that takes hours).

    Want a reinstall to be instant instead? Pass -KeepData: it keeps the synced
    chain, the app data volumes and the install directory, so a reinstall
    re-adopts them and the node is already synced.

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
    [switch] $Yes
)

$ErrorActionPreference = 'Continue'

# A true uninstall by default: wipe everything so nothing lingers. -KeepData opts
# into keeping the synced chain + install dir for an instant reinstall. -DeleteData
# is accepted for explicitness (it is already the default) and always wins.
$Keep = $KeepData.IsPresent -and -not $DeleteData.IsPresent

function Say  { param($m) Write-Host "==> $m" -ForegroundColor Cyan }
function Ok   { param($m) Write-Host "  ok $m" -ForegroundColor Green }
function Warn { param($m) Write-Host "warn $m" -ForegroundColor Yellow }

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

# The named volumes in docker-compose.yml's volumes: block, exactly. Keep in step.
$StackVolumes = @('kaspa-node-data', 'kaspa-node-bridge-data', 'kaspa-node-kachat-db-data', 'kaspa-node-kachat-app-data',
                  'kaspa-node-nextcloud-db-data', 'kaspa-node-nextcloud-data', 'kaspa-node-libretranslate-models',
                  'kaspa-node-testnet-data', 'kaspa-node-bridge-testnet-data', 'kaspa-node-kachat-db-testnet-data',
                  'kaspa-node-kachat-app-testnet-data', 'kaspa-node-kachat-names-db-data', 'kaspa-node-kachat-names-db-testnet-data')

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
    Write-Host '  chain + app data and the install directory will be KEPT (a reinstall is instant)' -ForegroundColor DarkGray
} else {
    Write-Host '  EVERYTHING is removed: containers, images, network, the chain + all app' -ForegroundColor Yellow
    Write-Host "  data, and $StackDir. A reinstall re-syncs from scratch (hours)." -ForegroundColor Yellow
    Write-Host '  run with -KeepData to keep the chain for an instant reinstall' -ForegroundColor DarkGray
}
Write-Host ''

if (-not (Confirm-Step 'Proceed?')) { Write-Host 'Nothing was removed.'; exit 0 }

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
    exit 1
} else {
    # Graceful path: compose down with EVERY profile (kachat-desktop / bot /
    # translate were missing before, so those services were left running).
    $composeFile = Join-Path $StackDir 'docker-compose.yml'
    if (Test-Path $composeFile) {
        Say 'Stopping the stack (docker compose down)'
        $files = @('-f', $composeFile)
        $ports = Join-Path $StackDir 'conf\ports.yml'
        if (Test-Path $ports) { $files += @('-f', $ports) }
        $down = @('--profile','mining','--profile','kachat','--profile','kachat-desktop',
                  '--profile','nextcloud','--profile','proxy',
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
    # Images this stack built (the NFC card helper's are kaspa-quick-start/).
    $all = @(& docker images --format '{{.Repository}}:{{.Tag}}' 2>$null | Where-Object { $_ })
    $built = $all | Where-Object { $_ -match '^kaspa-(one-click|quick-start)/' }
    foreach ($image in $built) {
        & docker rmi -f $image 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) { Ok "removed image $image" }
    }

    if (-not $KeepBaseImages) {
        # Images the stack pulled: the ones it runs as they are, and the bases its own
        # images are built on (Nextcloud's by major version, one per update step). All
        # of this stack's containers are gone by now, so a container still on one of
        # these (or on an image built from it, which --filter ancestor also matches)
        # belongs to another project, and the image stays. One that only another
        # project's Dockerfile starts from, with none of its containers on it, goes
        # too; that project pulls it again on its next build.
        $pulled = @('libretranslate/libretranslate:latest', 'nextcloud:stable')
        $pulled += @($all | Where-Object { $_ -match '^(kaspanet/cpuminer:|nextcloud:[0-9]+$)' })
        $pulled += @('nginx:1.27-alpine', 'cloudflare/cloudflared:2026.10.2',
                     'postgres:17-alpine', 'mariadb:10.11', 'redis:7-alpine',
                     'node:22-alpine', 'alpine:3.21', 'rust:1.91-alpine3.23', 'python:3.12-alpine')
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
        }
    }

    Say 'Removing the network'
    & docker network rm kaspa-node-net 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Ok 'removed network kaspa-node-net' }
    # The NFC helper's own network, made by the panel rather than compose.
    & docker network rm kaspa-node-nfc 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Ok 'removed network kaspa-node-nfc' }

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
        exit 1
    }
    Ok 'verified: no Kaspa Quick Start containers remain'
}

if (Test-Path $StackDir) {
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
            Remove-Item $StackDir -Recurse -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path $StackDir)) { Ok "removed $StackDir" }
            else { Warn "Could not fully remove $StackDir - delete it by hand." }
        } else {
            Warn "$StackDir is not a Kaspa Quick Start install folder (it has no .kqs-install marker), so nothing in it was deleted."
            Warn 'If it holds only Kaspa Quick Start files, delete it yourself.'
        }
    }
}

Write-Host ''
if ($Keep) {
    Write-Host 'Done. The containers, images and network are gone; your synced chain,' -ForegroundColor Green
    Write-Host "app data and $StackDir were kept. Reinstall any time and it picks up where it left off." -ForegroundColor Green
} elseif (Test-Path $StackDir) {
    Write-Host 'Done. Every container, image, volume and the network are gone.' -ForegroundColor Green
    Write-Host "$StackDir is still there (see above). Only Docker Desktop was left installed." -ForegroundColor Green
} else {
    Write-Host 'Done. Nothing from the install is left: every container, image, volume,' -ForegroundColor Green
    Write-Host "the network and $StackDir are gone. Only Docker Desktop was left installed." -ForegroundColor Green
    Write-Host 'Next time, uninstall with -KeepData to keep the chain for an instant reinstall.' -ForegroundColor DarkGray
}
Write-Host ''
