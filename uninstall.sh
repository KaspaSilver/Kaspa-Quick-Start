#!/usr/bin/env bash
#
# Removes everything install.sh created.
#
#   curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.sh | bash
#
# By default this is a TRUE uninstall: nothing from the install is left behind.
# It removes the containers, the built images, the network, every data volume
# (including the synced blockchain), and the install directory. A later reinstall
# starts clean and re-syncs the chain from scratch (that takes hours).
#
# Want a reinstall without the re-sync? Pass --keep-data: it keeps the synced
# chain, the app data volumes and the install directory, so a reinstall re-adopts
# them and the node is already synced. The images still go either way, so a
# reinstall builds or downloads them again (on arm64 the node compiles from
# source, 30 to 60 minutes).
#
# Docker itself is deliberately never touched. It is shared machine-wide, and
# uninstalling it would take every unrelated container, image and volume with
# it. Remove Docker yourself if you want it gone.

set -euo pipefail

# Anything started from Finder (the desktop installer) or `do shell script` gets
# PATH=/usr/bin:/bin:/usr/sbin:/sbin, where macOS keeps no docker CLI. Without
# this an installed Docker looks missing, the containers are left running and
# their folder is deleted from under them.
if [ "$(uname -s)" = Darwin ]; then
    for p in /Applications/Docker.app/Contents/Resources/bin "${HOME:-/var/empty}/.docker/bin" /opt/homebrew/bin /usr/local/bin; do
        case ":$PATH:" in *":$p:"*) ;; *) PATH="$p:$PATH" ;; esac
    done
    export PATH
fi

# The install this script sits in, when it is one: the copy install.sh leaves in a
# folder chosen with --dir then removes that folder, not ~/.kaspa-node. Run from curl
# there is no such folder, and the default is the usual one.
SELF_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || SELF_DIR=""
fi
if [ -n "${KASPA_STACK_DIR:-}" ]; then
    STACK_DIR="$KASPA_STACK_DIR"
elif [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/.kqs-install" ]; then
    STACK_DIR="$SELF_DIR"
else
    STACK_DIR="$HOME/.kaspa-node"
fi
ASSUME_YES="${KASPA_YES:-0}"
# A true uninstall by default: wipe everything, so nothing lingers. --keep-data
# opts into keeping the synced chain + install dir, so a reinstall needs no re-sync.
KEEP_DATA=0
KEEP_BASE_IMAGES=0
# The loop below consumes the arguments; the "re-run with sudo" hint needs them.
ORIG_ARGS=("$@")

while [ $# -gt 0 ]; do
    case "$1" in
        --dir) STACK_DIR="$2"; shift 2 ;;
        --keep-data) KEEP_DATA=1; shift ;;
        --delete-data|--purge|--remove-data) KEEP_DATA=0; shift ;;
        --keep-base-images) KEEP_BASE_IMAGES=1; shift ;;
        --yes|-y) ASSUME_YES=1; shift ;;
        --help|-h)
            cat <<'USAGE'
Usage: uninstall.sh [options]

  --dir <path>          Install directory (default: the install this script is
                        in, else ~/.kaspa-node)
  --keep-data           Keep the synced blockchain, the app data volumes and the
                        install directory, so a reinstall needs no re-sync. The
                        images are removed either way and are built or
                        downloaded again on reinstall. Without this, uninstall
                        removes everything.
  --delete-data         Full wipe (the default): also removes the chain, the data
                        volumes and the install directory. Accepted for clarity.
  --keep-base-images    Keep the images the stack pulled (postgres, nginx
                        and the others), even when nothing uses them
  --yes, -y             Do not ask for confirmation
USAGE
            exit 0 ;;
        *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
    esac
done
case "$STACK_DIR" in ?*/) STACK_DIR="${STACK_DIR%/}" ;; esac
# Absolute, as install.sh wrote it, so the folder named in the messages and in the
# sudo hint is the same one wherever they are run from.
case "$STACK_DIR" in /*) ;; *) STACK_DIR="$PWD/$STACK_DIR" ;; esac

if [ -t 1 ]; then
    B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; CYN=$'\033[36m'; R=$'\033[0m'
else
    B=""; DIM=""; RED=""; GRN=""; YLW=""; CYN=""; R=""
fi
say()  { printf '%s==>%s %s\n' "$CYN" "$R" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$GRN" "$R" "$*"; }
warn() { printf '%swarn%s %s\n' "$YLW" "$R" "$*" >&2; }

confirm() {
    [ "$ASSUME_YES" = "1" ] && return 0
    [ -e /dev/tty ] || return 1
    printf '%s [y/N] ' "$1" > /dev/tty
    local reply; read -r reply < /dev/tty || reply=""
    case "$reply" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

# The named volumes in docker-compose.yml's volumes: block, exactly (keep in step), plus
# K Nextcloud's two, which older versions made and the panel now keeps on update.
STACK_VOLUMES="kaspa-node-data kaspa-node-bridge-data kaspa-node-kachat-db-data kaspa-node-kachat-app-data
kaspa-node-nextcloud-db-data kaspa-node-nextcloud-data kaspa-node-libretranslate-models
kaspa-node-testnet-data kaspa-node-bridge-testnet-data kaspa-node-bridge-testnet14-data kaspa-node-kachat-db-testnet-data
kaspa-node-kachat-app-testnet-data kaspa-node-kachat-names-db-data kaspa-node-kachat-names-db-testnet-data"

DOCKER_SUDO=""
if command -v docker >/dev/null 2>&1; then
    docker info >/dev/null 2>&1 || DOCKER_SUDO="$SUDO"
fi
d() { $DOCKER_SUDO docker "$@"; }

# The command to run this again as root. Under sudo HOME is /root, so the folder
# is passed explicitly, along with every option this run was given.
sudo_hint() {
    local cmd a skip=0
    cmd="sudo bash $(printf '%q' "$STACK_DIR/uninstall.sh")"
    for a in ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}; do
        if [ "$skip" = 1 ]; then skip=0; continue; fi
        if [ "$a" = --dir ]; then skip=1; continue; fi
        cmd+=" $(printf '%q' "$a")"
    done
    printf '%s --dir %q' "$cmd" "$STACK_DIR"
}

# A folder install.sh made: it writes .kqs-install into every install. Older
# installs, from before that marker, are known by their compose file and the
# panel's source beside it. Anything else is never deleted, whatever --dir says.
is_kqs_dir() {
    [ -f "$1/.kqs-install" ] && return 0
    [ -d "$1/manager" ] && [ -f "$1/docker-compose.yml" ] \
        && grep -qE 'kaspa-node|kaspa-one-click' "$1/docker-compose.yml" 2>/dev/null
}

# One install or uninstall at a time in a folder, as install.sh does it (see its
# lock_stack_dir): the same lock, so neither runs while the other is still going.
STACK_LOCK=.kqs-lock
LOCK_HELD=""

lock_owner_alive() {
    case "$1" in "" | *[!0-9]*) return 1 ;; esac
    if [ -n "$2" ]; then
        [ "$(ps -p "$1" -o lstart= 2>/dev/null || true)" = "$2" ]
        return
    fi
    kill -0 "$1" 2>/dev/null || ps -p "$1" >/dev/null 2>&1
}

lock_stack_dir() {
    local lock="$STACK_DIR/$STACK_LOCK" pid started
    if ! mkdir "$lock" 2>/dev/null; then
        pid="$(sed -n 1p "$lock/pid" 2>/dev/null || true)"
        started="$(sed -n 2p "$lock/pid" 2>/dev/null || true)"
        if lock_owner_alive "$pid" "$started" \
           || { [ -z "$pid" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin -2 2>/dev/null)" ]; }; then
            warn "Another install or uninstall is still running in $STACK_DIR. Wait for it to finish, then run this again."
            exit 1
        fi
        warn "Clearing a lock left by an earlier run that stopped ($lock)."
        rm -rf "$lock" 2>/dev/null || { [ -n "$SUDO" ] && $SUDO rm -rf "$lock"; } || true
        if ! mkdir "$lock" 2>/dev/null; then
            warn "Could not take the lock $lock. If no other install or uninstall is running, delete it and run this again."
            exit 1
        fi
    fi
    LOCK_HELD="$lock"
    trap release_lock EXIT
    write_lock_pid "$lock"
}

# As install.sh does it (see its write_lock_pid): this may be root in a folder its user
# controls, so only into a real folder this run's own account owns, and only as a new file.
write_lock_pid() {
    [ -d "$1" ] && [ ! -L "$1" ] || return 0
    [ -n "$(find "$1" -maxdepth 0 -uid "$(id -u)" 2>/dev/null)" ] || return 0
    ( set -C; { printf '%s\n' "$$"; ps -p "$$" -o lstart= 2>/dev/null || true; } > "$1/pid" ) 2>/dev/null || true
}

release_lock() {
    [ -n "$LOCK_HELD" ] || return 0
    case "$(sed -n 1p "$LOCK_HELD/pid" 2>/dev/null || true)" in "$$" | "") rm -rf "$LOCK_HELD" 2>/dev/null || true ;; esac
    LOCK_HELD=""
}

# ------------------------------------------------------------------- main ----

# Everything that acts is in main, called from the script's last line, so a
# download cut short does nothing instead of half an uninstall. The body is
# left unindented to keep it readable as the script.
main() {

printf '\n%sRemove the Kaspa one-click node%s\n' "$B" "$R"
printf '%s  directory %s%s\n' "$DIM" "$STACK_DIR" "$R"
if [ "$KEEP_DATA" = "1" ]; then
    printf '%s  chain + app data and %s will be KEPT (a reinstall needs no re-sync; images are rebuilt)%s\n\n' "$DIM" "$STACK_DIR" "$R"
else
    printf '%s  EVERYTHING is removed: containers, images, network, the chain +%s\n' "$YLW" "$R"
    printf '%s  all app data, and %s. A reinstall re-syncs from scratch (hours).%s\n' "$YLW" "$STACK_DIR" "$R"
    printf '%s  run with --keep-data to keep the chain, so a reinstall needs no re-sync%s\n\n' "$DIM" "$R"
fi

confirm "Proceed?" || { echo "Nothing was removed."; exit 0; }

# Only in an install's own folder: --dir can name any folder, and nothing is made in one
# that is not an install. Deleting the folder below takes the lock with it.
if [ -d "$STACK_DIR" ] && is_kqs_dir "$STACK_DIR"; then lock_stack_dir; fi

# ------------------------------------------------------------- containers ----

if ! command -v docker >/dev/null 2>&1; then
    warn "Docker is not installed, so there are no containers, images or volumes to remove."
elif ! d info >/dev/null 2>&1; then
    # Docker is here but this user can't reach the daemon (not in the docker group
    # yet, or it needs elevated access). Say so plainly and stop -- silently doing
    # nothing is exactly how a "panel still running after uninstall" happens.
    warn "Docker is installed but not reachable as this user (permission denied, or the daemon is down)."
    warn "Re-run the uninstall with elevated access, for example:"
    warn "    $(sudo_hint)"
    exit 1
else
    # Graceful path: compose down with EVERY profile (bot/translate were
    # missing before, so those services were left running) and --remove-orphans.
    if [ -f "$STACK_DIR/docker-compose.yml" ]; then
        say "Stopping the stack (docker compose down)"
        compose_files=(-f "$STACK_DIR/docker-compose.yml")
        [ -f "$STACK_DIR/conf/ports.yml" ] && compose_files+=(-f "$STACK_DIR/conf/ports.yml")
        down=(--profile mining --profile kachat --profile kachat-desktop \
              --profile proxy --profile bot --profile translate \
              down --remove-orphans --rmi local)
        [ "$KEEP_DATA" = "1" ] || down+=(--volumes)
        d compose "${compose_files[@]}" --project-directory "$STACK_DIR" "${down[@]}" 2>/dev/null \
            || warn "compose down reported an error; sweeping objects directly."
    fi

    # Hard backstop: sweep EVERY container this stack created -- by name prefix AND
    # by the compose-project label -- instead of trusting a hardcoded list or the
    # right set of profiles. This is what guarantees the panel (and every other
    # service, present or future) is actually stopped and removed.
    say "Removing all Kaspa Quick Start containers"
    # And the panel's short-lived backup helpers (manager/lib/backup.js names them kqs-backup-*),
    # which mount the data volumes and would keep them from being removed.
    ids="$( { d ps -aq --filter 'name=^kaspa-node-' 2>/dev/null; \
              d ps -aq --filter 'name=^kqs-backup-' 2>/dev/null; \
              d ps -aq --filter 'label=com.docker.compose.project=kaspa-node' 2>/dev/null; } \
            | sort -u )" || ids=""
    if [ -n "$ids" ]; then
        # shellcheck disable=SC2086
        if d rm -f $ids >/dev/null 2>&1; then
            ok "removed $(printf '%s\n' "$ids" | grep -c .) container(s)"
        else
            warn "some containers would not remove (checked again below)"
        fi
    else
        ok "no Kaspa Quick Start containers were running"
    fi

    say "Removing images"
    # Images this stack built (kaspa-one-click/, and kaspa-quick-start/ for the NFC card helper older versions built).
    while read -r image; do
        [ -n "$image" ] || continue
        d rmi -f "$image" >/dev/null 2>&1 && ok "removed image $image" || true
    done < <(d images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E '^kaspa-(one-click|quick-start)/' || true)
    # And what no name matches: the untagged (<none>) images a rebuild under the same tag
    # leaves behind. Compose labels everything it builds with the project's name, so those
    # are found by that label, the same as the volumes below.
    n=0
    for id in $(d images -q --filter 'label=com.docker.compose.project=kaspa-node' 2>/dev/null | sort -u || true); do
        d rmi -f "$id" >/dev/null 2>&1 && n=$((n + 1)) || true
    done
    [ "$n" = 0 ] || ok "removed $n more image(s) this stack built, untagged ones from rebuilds included"

    if [ "$KEEP_BASE_IMAGES" = "0" ]; then
        # Images the stack pulled: the ones it runs as they are, the bases its own
        # images are built on (Nextcloud's by major version, one per update step), and
        # two that older installs pulled (certbot, Nextcloud's imaginary). All of this
        # stack's containers are gone by now, so a container still on one of these
        # belongs to another project, and the image stays. --filter ancestor does not
        # see containers of an image built FROM one of these, since BuildKit and the
        # containerd store record no parent. Removing the base then takes nothing
        # from that image (the layers it shares stay with it), and that project pulls
        # the base again on its next build.
        for image in nextcloud:stable \
                     certbot/certbot:latest nextcloud/aio-imaginary:latest \
                     $(d images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
                         | grep -E '^(kaspanet/cpuminer:|libretranslate/libretranslate:|nextcloud:[0-9]+$)' || true) \
                     nginx:1.27-alpine cloudflare/cloudflared:2026.10.2 \
                     postgres:17-alpine mariadb:10.11 redis:7-alpine \
                     node:22-alpine alpine:3.21 alpine:3.23 rust:1.91-alpine3.23 rust:1.95-alpine3.23 python:3.12-alpine; do
            d image inspect "$image" >/dev/null 2>&1 || continue
            if [ -n "$(d ps -aq --filter "ancestor=$image" 2>/dev/null)" ]; then
                ok "kept image $image (another project's containers use it)"
                continue
            fi
            d rmi "$image" >/dev/null 2>&1 && ok "removed image $image" || true
        done
    fi

    if [ "$KEEP_DATA" = "0" ]; then
        say "Removing data volumes"
        # This stack's volumes only: whatever compose labelled as project kaspa-node
        # (so a newly added volume can't be missed), plus the exact names from
        # docker-compose.yml's volumes: block in case one was created without that
        # label. Never a name match: docker's name filter matches anywhere in the
        # name, and took another project's my-kaspa-node-backup with it.
        # shellcheck disable=SC2086
        vols="$( { d volume ls -q --filter 'label=com.docker.compose.project=kaspa-node' 2>/dev/null; \
                   printf '%s\n' $STACK_VOLUMES; } | sort -u )" || vols=""
        for volume in $vols; do
            d volume inspect "$volume" >/dev/null 2>&1 || continue
            if d volume rm -f "$volume" >/dev/null 2>&1; then
                ok "removed volume $volume"
            else
                # Most often still mounted by a container outside this stack.
                warn "could not remove volume $volume (is another container using it?)"
                VOLUMES_LEFT="${VOLUMES_LEFT:+$VOLUMES_LEFT }$volume"
            fi
        done
        if [ -n "${VOLUMES_LEFT:-}" ]; then
            warn "Remove what is left by hand once nothing uses it:"
            warn "    $DOCKER_SUDO docker volume rm $VOLUMES_LEFT"
        fi
    fi

    say "Removing the network"
    d network rm kaspa-node-net >/dev/null 2>&1 && ok "removed network kaspa-node-net" || true
    # The NFC card helper's own network, which older versions of the panel made.
    d network rm kaspa-node-nfc >/dev/null 2>&1 && ok "removed network kaspa-node-nfc" || true
    # Tunnel & domains' own network between nginx and the tunnel connector.
    d network rm kaspa-node-tunnel >/dev/null 2>&1 && ok "removed network kaspa-node-tunnel" || true

    # The build cache is left alone. Docker cannot tell which of it this stack made:
    # it carries no project label, and `docker builder prune` takes every other
    # project's unused cache with ours. So say how to reclaim it (several GB after
    # an arm64 source build) instead.
    ok "kept the build cache, which Docker cannot tell apart from other projects'"
    printf '     %sto reclaim it for every project on this machine: %sdocker builder prune%s\n' "$DIM" "${DOCKER_SUDO:+$DOCKER_SUDO }" "$R"

    # Verify: never claim success while a container is still up. This is the check
    # that would have caught "panel still running" instead of printing Done.
    survivors="$(d ps -aq --filter 'name=^kaspa-node-' 2>/dev/null | grep -c . || true)"
    if [ "${survivors:-0}" != "0" ]; then
        warn "$survivors Kaspa Quick Start container(s) are STILL present after uninstall:"
        d ps -a --filter 'name=^kaspa-node-' --format '       {{.Names}}  ({{.Status}})' 2>/dev/null >&2 || true
        warn "Remove them by hand with:"
        warn "    $DOCKER_SUDO docker rm -f \$($DOCKER_SUDO docker ps -aq --filter name=kaspa-node-)"
        exit 1
    fi
    ok "verified: no Kaspa Quick Start containers remain"
fi

# -------------------------------------------------------------- directory ----

if [ -d "$STACK_DIR" ]; then
    if [ "$KEEP_DATA" = "1" ]; then
        # The directory holds .env, and install.sh re-reads its password hash and
        # session secret. Keeping it (and the data volumes) is what lets a
        # reinstall re-adopt the synced chain and the apps' databases as-is.
        say "Keeping $STACK_DIR (its .env holds what a reinstall needs to re-adopt your data)"
    else
        say "Removing $STACK_DIR"
        # Refuse to delete anything that is not recognisably our install directory:
        # --dir can name a shared folder, and this deletes it whole.
        if is_kqs_dir "$STACK_DIR"; then
            # Containers run as root and can leave root-owned files in the bind-
            # mounted config, which a normal-user rm can't delete -- fall back to sudo.
            rm -rf "${STACK_DIR:?}" 2>/dev/null || $SUDO rm -rf "${STACK_DIR:?}" 2>/dev/null || true
            if [ -d "$STACK_DIR" ]; then
                warn "Could not fully remove $STACK_DIR (root-owned files?). Run: sudo rm -rf \"$STACK_DIR\""
            else
                ok "removed $STACK_DIR"
            fi
        else
            warn "$STACK_DIR is not a Kaspa Quick Start install folder (it has no .kqs-install marker), so nothing in it was deleted."
            warn "If it holds only Kaspa Quick Start files, delete it yourself."
        fi
    fi
fi

# install.sh may have turned Docker's userland proxy off in daemon.json (for real
# peer IPs on inbound P2P). It records nothing about whether it did or the setting
# was already there, and undoing it means restarting Docker, which stops everyone
# else's containers. So it is left, and said.
if [ "$(uname -s)" = Linux ] && grep -qE '"userland-proxy"[[:space:]]*:[[:space:]]*false' /etc/docker/daemon.json 2>/dev/null; then
    warn "Docker's /etc/docker/daemon.json still has \"userland-proxy\": false (and maybe \"shutdown-timeout\": 180),"
    warn "which the installer sets for inbound P2P peers unless it was there already. It was left as it is."
    warn "To undo it, delete those lines and run: sudo systemctl restart docker"
fi

if [ "$KEEP_DATA" != "1" ] && [ -n "${VOLUMES_LEFT:-}" ]; then
    printf '\n%sDone, with data left.%s The containers, images and network are gone, but these volumes\n' "$YLW$B" "$R"
    printf 'could not be removed (see above): %s. Only Docker itself was left installed.\n\n' "$VOLUMES_LEFT"
elif [ "$KEEP_DATA" = "1" ]; then
    printf '\n%sDone.%s The containers, images and network are gone; your synced chain,\n' "$GRN$B" "$R"
    printf 'app data and %s were kept. Reinstall any time and it picks up where it left off.\n\n' "$STACK_DIR"
elif [ -d "$STACK_DIR" ]; then
    printf '\n%sDone.%s Every container, image, volume and the network are gone.\n' "$GRN$B" "$R"
    printf '%s is still there (see above). Only Docker itself was left installed.\n\n' "$STACK_DIR"
else
    printf '\n%sDone.%s Nothing from the install is left: every container, image, volume,\n' "$GRN$B" "$R"
    printf 'the network and %s are gone. Only Docker itself was left installed.\n' "$STACK_DIR"
    printf '%sNext time, uninstall with --keep-data to keep the chain, so a reinstall needs no re-sync.%s\n\n' "$DIM" "$R"
fi

}

main
