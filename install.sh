#!/usr/bin/env bash
#
# One-command installer for a public Kaspa node with a web control panel.
#
#   curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.sh | bash
#
# Installs Docker if it is missing, fetches the stack, and builds and starts
# one thing: the web control panel. Everything else is installed from the
# panel, when you ask for it there:
#   kaspad   - the node itself, built from the official rusty-kaspa release
#   bridge   - a stratum bridge for miners
#   proxy    - nginx and a Cloudflare Tunnel, for web addresses on a domain
#              you own
#   and the apps (the indexer, the bot, translation)
#
# Everything it creates lives in one directory and a handful of docker objects,
# all removable with uninstall.sh.

set -euo pipefail

# This script's own file, when it was run from one (a checkout, or the desktop app's
# download). Read here, at the top: inside a function BASH_SOURCE[0] names the function's
# source, which for `curl ... | bash` is "main", and that once made the current folder
# look like a checkout. Piped in, there is no file and this stays empty.
SELF="${BASH_SOURCE[0]:-}"
SELF_DIR=""
if [ -n "$SELF" ] && [ -f "$SELF" ]; then
    SELF_DIR="$(cd "$(dirname "$SELF")" 2>/dev/null && pwd -P)" || SELF_DIR=""
fi

# Anything started from Finder (the desktop installer) or `do shell script` gets
# PATH=/usr/bin:/bin:/usr/sbin:/sbin, where macOS keeps no docker CLI, and an
# installed Docker would look missing. Add where Docker Desktop and Homebrew put
# it. Added whether or not they exist yet: a Docker Desktop installed below must
# be found without a restart.
if [ "$(uname -s)" = Darwin ]; then
    for p in /Applications/Docker.app/Contents/Resources/bin "${HOME:-/var/empty}/.docker/bin" /opt/homebrew/bin /usr/local/bin; do
        case ":$PATH:" in *":$p:"*) ;; *) PATH="$p:$PATH" ;; esac
    done
    export PATH
fi

# ------------------------------------------------------------------ config --

STACK_REPO="${KASPA_STACK_REPO:-KaspaSilver/Kaspa-Quick-Start}"
STACK_REF="${KASPA_STACK_REF:-main}"
UPSTREAM_REPO="${KASPA_UPSTREAM_REPO:-kaspanet/rusty-kaspa}"
STACK_DIR="${KASPA_STACK_DIR:-$HOME/.kaspa-node}"
# Not 8080. That is the first port anyone reaches for when 80 belongs to
# something else on the network, and only one thing on a machine can hold it --
# a control panel sitting there is a panel in the way of the job it exists to
# do. Nothing expects one on 8420, which is the point. --gui-port changes it,
# and so does the panel itself once it is running.
# Which of the panel-adjustable settings were given explicitly (flag or env). The rest are
# taken from an existing .env on a re-run, so a reinstall keeps what the panel changed.
GUI_PORT_SET=$([ -n "${KASPA_GUI_PORT:-}" ] && echo 1 || echo 0)
BIND_SET=$([ -n "${KASPA_MANAGER_BIND:-}" ] && echo 1 || echo 0)
GUI_PORT="${KASPA_GUI_PORT:-8420}"
# Loopback by default. The panel ships without a password, and it drives the
# Docker socket, so binding it anywhere reachable would hand the host to whoever
# finds the port. --password is what makes a wider bind reasonable.
MANAGER_BIND="${KASPA_MANAGER_BIND:-127.0.0.1}"
KASPAD_VERSION="${KASPA_VERSION:-}"
ADMIN_PASSWORD="${KASPA_ADMIN_PASSWORD:-}"
CLEAR_PASSWORD=0
ASSUME_YES="${KASPA_YES:-0}"
# Restarting Docker stops every container on the machine, so --yes does not cover
# it when other people's containers are running; only this, or a person at a
# terminal, does.
RESTART_DOCKER="${KASPA_RESTART_DOCKER:-0}"
SKIP_DOCKER_INSTALL="${KASPA_SKIP_DOCKER_INSTALL:-0}"

PROJECT="kaspa-node"
MANAGER_IMAGE="kaspa-one-click/manager:1"

while [ $# -gt 0 ]; do
    case "$1" in
        --dir) STACK_DIR="$2"; shift 2 ;;
        --gui-port) GUI_PORT="$2"; GUI_PORT_SET=1; shift 2 ;;
        --bind) MANAGER_BIND="$2"; BIND_SET=1; shift 2 ;;
        --password) ADMIN_PASSWORD="$2"; shift 2 ;;
        --no-password) CLEAR_PASSWORD=1; shift ;;
        --version) KASPAD_VERSION="$2"; shift 2 ;;
        --stack-repo) STACK_REPO="$2"; shift 2 ;;
        --stack-ref) STACK_REF="$2"; shift 2 ;;
        --yes|-y) ASSUME_YES=1; shift ;;
        --restart-docker) RESTART_DOCKER=1; shift ;;
        --skip-docker-install) SKIP_DOCKER_INSTALL=1; shift ;;
        --help|-h)
            cat <<'USAGE'
Usage: install.sh [options]

  --dir <path>          Where to install (default: ~/.kaspa-node)
  --gui-port <port>     Web control panel port (default: 8420)
  --bind <address>      Address the panel listens on (default: 127.0.0.1)
  --password <pass>     Require this password to open the panel. Needed if you
                        widen --bind or proxy the panel to a domain.
  --no-password         Drop a password set by an earlier run
  --version <vX.Y.Z>    kaspad release to install (default: newest)
  --stack-repo <o/r>    Repo to fetch this stack from
  --stack-ref <ref>     Branch or tag of that repo
  --yes, -y             Do not ask for confirmation, and do not offer to
                        open the panel at the end
  --restart-docker      Restart Docker to apply the inbound-P2P setting even
                        when other containers are running (Linux). Without
                        it, only a yes typed at a terminal restarts Docker.
  --skip-docker-install Fail instead of installing Docker
USAGE
            exit 0 ;;
        *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
    esac
done
# No trailing slash, so paths built from it (and matched by find below) are exact.
case "$STACK_DIR" in ?*/) STACK_DIR="${STACK_DIR%/}" ;; esac
# Absolute, because it is written to .env as STACK_DIR, and compose reads a bare
# name there (--dir kn) as a named volume rather than a folder. fetch_stack tidies
# it once the folder exists.
case "$STACK_DIR" in /*) ;; *) STACK_DIR="$PWD/$STACK_DIR" ;; esac

# ------------------------------------------------------------------ output --

if [ -t 1 ]; then
    B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; CYN=$'\033[36m'; R=$'\033[0m'
else
    B=""; DIM=""; RED=""; GRN=""; YLW=""; CYN=""; R=""
fi

say()  { printf '%s==>%s %s\n' "$CYN" "$R" "$*"; }
ok()   { printf '%s  ok%s %s\n' "$GRN" "$R" "$*"; }
warn() { printf '%swarn%s %s\n' "$YLW" "$R" "$*" >&2; }
die()  { printf '%sfail%s %s\n' "$RED" "$R" "$*" >&2; exit 1; }

# Writes stdin to a file in the stack folder through a temp file beside it and a
# rename. A full disk leaves the old file whole, and when this runs as root (the
# desktop app) a symlink planted under the name is replaced, never written through.
put_file() {
    local tmp; tmp="$(mktemp "$1.XXXXXX")" || die "Could not write $1."
    cat > "$tmp" || { rm -f "$tmp"; die "Could not write $1 (is the disk full?)."; }
    chmod 644 "$tmp"
    mv -f "$tmp" "$1" || { rm -f "$tmp"; die "Could not write $1."; }
}

confirm() {
    [ "$ASSUME_YES" = "1" ] && return 0
    # When piped from curl, stdin is the script itself -- read from the tty.
    [ -e /dev/tty ] || return 0
    printf '%s [Y/n] ' "$1" > /dev/tty
    local reply; read -r reply < /dev/tty || reply=""
    case "$reply" in ""|y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# A yes only a person can give. --yes and KASPA_YES (the desktop app always sets
# it) answer no here, and so does a terminal that is missing, exists but cannot be
# opened (pkexec, a detached run), or cannot be read.
confirm_tty() {
    [ "$ASSUME_YES" = "1" ] && return 1
    { : > /dev/tty; } 2>/dev/null || return 1
    printf '%s [y/N] ' "$1" > /dev/tty 2>/dev/null || return 1
    local reply; read -r reply < /dev/tty 2>/dev/null || return 1
    case "$reply" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# ------------------------------------------------------------- environment --

OS="$(uname -s)"
ARCH="$(uname -m)"
case "$OS" in
    Linux)  PLATFORM=linux ;;
    Darwin) PLATFORM=macos ;;
    *) die "Unsupported system: $OS. Use install.ps1 on Windows." ;;
esac
case "$ARCH" in
    x86_64|amd64) DOCKER_ARCH=amd64 ;;
    arm64|aarch64) DOCKER_ARCH=arm64 ;;
    *) die "Unsupported CPU architecture: $ARCH" ;;
esac

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
fi

# Run from the desktop app on macOS this is root (`do shell script ... with administrator
# privileges`), but Docker Desktop belongs to one person: its settings, its window and the
# docker CLI's files in ~/.docker are theirs. This is the person signed in at the screen,
# so those steps run as them (as_mac_user). All empty when this is not root on macOS, or
# nobody is signed in, and then everything runs as before.
MAC_USER=""
MAC_UID=""
MAC_GID=""
MAC_HOME=""
if [ "$PLATFORM" = macos ] && [ "$(id -u)" -eq 0 ]; then
    MAC_USER="$(stat -f %Su /dev/console 2>/dev/null || true)"
    case "$MAC_USER" in "" | root | loginwindow | _mbsetupuser | *[!A-Za-z0-9._-]*) MAC_USER="" ;; esac
    if [ -n "$MAC_USER" ]; then
        MAC_UID="$(id -u "$MAC_USER" 2>/dev/null || true)"
        MAC_GID="$(id -g "$MAC_USER" 2>/dev/null || true)"
        # dscl puts a value with a space in it on a line of its own, after the key.
        MAC_HOME="$(dscl . -read "/Users/$MAC_USER" NFSHomeDirectory 2>/dev/null \
            | awk 'NR == 1 { sub(/^NFSHomeDirectory:[ ]*/, ""); v = $0; next } { sub(/^ /, ""); v = v $0 } END { print v }' || true)"
        case "$MAC_HOME" in /?*) ;; *) MAC_HOME="/Users/$MAC_USER" ;; esac
        case "$MAC_UID:$MAC_GID" in *[!0-9:]* | :* | *:) MAC_USER=""; MAC_UID=""; MAC_GID=""; MAC_HOME="" ;; esac
        [ "$MAC_UID" != 0 ] || { MAC_USER=""; MAC_UID=""; MAC_GID=""; MAC_HOME=""; }
    fi
fi

# Runs a command as that person, in their own login session, so an app it opens appears on
# their screen and a file it writes stays theirs. As this user when there is no such person.
as_mac_user() {
    if [ -n "$MAC_USER" ]; then
        launchctl asuser "$MAC_UID" sudo -u "$MAC_USER" -H "$@"
    else
        "$@"
    fi
}

need() { command -v "$1" >/dev/null 2>&1 || die "'$1' is required but not installed."; }
need curl
need tar

# ---------------------------------------------------------------- docker ----

# Docker may be installed but only reachable as root (fresh Linux install, user
# not yet in the docker group). Track that once and reuse it everywhere.
DOCKER_SUDO=""

# Root's docker CLI keeps its own files (buildx's builders and activity records, contexts)
# under DOCKER_CONFIG, which is ~/.docker by default. `do shell script` keeps the person's
# HOME, so that was their ~/.docker, and root-owned files left there stop Docker Desktop and
# their own docker commands from updating them. So on macOS, run as root for someone signed
# in, root's docker gets a private folder for this run (removed at the end, by on_exit),
# and talks to the engine the person's own docker CLI points at (use_mac_docker_host).
# A DOCKER_CONFIG or DOCKER_HOST the caller set is left alone.
ROOT_DOCKER_CONFIG=""
CALLER_DOCKER_HOST=$([ -n "${DOCKER_HOST:-}" ] && echo 1 || echo 0)

setup_mac_root_docker() {
    [ -n "$MAC_USER" ] && [ -z "${DOCKER_CONFIG:-}" ] || return 0
    ROOT_DOCKER_CONFIG="$(umask 077; mktemp -d /tmp/kqs-docker.XXXXXXXX)" \
        || die "Could not make a private folder for the docker command's settings."
    # Plugins (compose, buildx) are found where Docker Desktop and Homebrew put them, and in
    # the person's own ~/.docker/cli-plugins, which Docker Desktop fills with links.
    local home_json; home_json="$(printf '%s' "$MAC_HOME" | sed 's/[\\"]/\\&/g')"
    printf '{\n  "cliPluginsExtraDirs": [\n    "/Applications/Docker.app/Contents/Resources/cli-plugins",\n    "/opt/homebrew/lib/docker/cli-plugins",\n    "/usr/local/lib/docker/cli-plugins",\n    "%s/.docker/cli-plugins"\n  ]\n}\n' \
        "$home_json" > "$ROOT_DOCKER_CONFIG/config.json" \
        || die "Could not write the docker command's settings in $ROOT_DOCKER_CONFIG."
    export DOCKER_CONFIG="$ROOT_DOCKER_CONFIG"
    reclaim_mac_docker_dir
}

# The engine the person's own docker CLI talks to (its current context), for root's, which
# has none of their contexts. Asked again before each probe: Docker Desktop's first run is
# what moves them to its own context, and its socket in their home.
use_mac_docker_host() {
    [ -n "$ROOT_DOCKER_CONFIG" ] && [ "$CALLER_DOCKER_HOST" = 0 ] || return 0
    local cli host
    cli="$(command -v docker 2>/dev/null)" || return 0
    host="$(sudo -u "$MAC_USER" -H env -u DOCKER_HOST -u DOCKER_CONFIG -u DOCKER_CONTEXT \
        "$cli" context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | head -n1 || true)"
    if [ -n "$host" ]; then export DOCKER_HOST="$host"; fi
}

# Earlier versions ran root's docker against the person's ~/.docker and left root-owned
# files in it. Hand those back. The same care as fetch_stack's chown: only their own real
# folder, find never follows a link (the start folder included), -execdir works on the bare
# name inside a folder find has already opened, and -h changes a link, not its target.
reclaim_mac_docker_dir() {
    local d="$MAC_HOME/.docker"
    [ -d "$d" ] && [ ! -L "$d" ] || return 0
    [ -n "$(find "$d" -maxdepth 0 -uid "$MAC_UID" 2>/dev/null)" ] || return 0
    [ -n "$(find "$d" -uid 0 -print 2>/dev/null | head -n1)" ] || return 0
    if env PATH=/usr/bin:/bin:/usr/sbin:/sbin find "$d" -uid 0 -execdir chown -h "$MAC_UID:$MAC_GID" {} + 2>/dev/null; then
        ok "Gave $MAC_USER back the files in $d that an earlier run left owned by root"
    else
        warn "Some files in $d are owned by root. If Docker Desktop reports a permission error, run: sudo chown -R $MAC_USER \"$d\""
    fi
}

# `docker info` is not guaranteed to come back. Docker Desktop accepts a
# connection long before it can answer one, so the call can block for minutes
# while the VM boots, which turns a bounded "180 tries" wait into an open one.
DOCKER_PROBE_TIMEOUT="${KASPA_DOCKER_PROBE_TIMEOUT:-10}"

# Runs a command quietly and kills it after DOCKER_PROBE_TIMEOUT seconds.
# macOS ships no timeout(1), hence the hand-rolled one.
#
# The subshell earns its keep separately: when a child dies on a signal, bash
# announces it ("Killed: 9") on its own stderr rather than the child's, so
# redirecting the command alone does not hide it. macOS does SIGKILL a binary
# whose app bundle was replaced underneath it, which is precisely what a Docker
# Desktop upgrade does to the docker CLI moments before this probe runs.
run_probe() {
    (
        "$@" >/dev/null 2>&1 &
        probe_pid=$!
        probe_waited=0
        while kill -0 "$probe_pid" 2>/dev/null; do
            if [ "$probe_waited" -ge "$DOCKER_PROBE_TIMEOUT" ]; then
                kill -9 "$probe_pid" 2>/dev/null || true
                wait "$probe_pid" 2>/dev/null || true
                exit 1
            fi
            sleep 1
            probe_waited=$((probe_waited + 1))
        done
        wait "$probe_pid"
    ) 2>/dev/null
}

docker_ok() {
    # The sudo probe must not race the timeout: sudo may be sitting on a
    # password prompt, and a person needs longer than ten seconds to type.
    if [ -n "$DOCKER_SUDO" ]; then
        ( $DOCKER_SUDO docker info >/dev/null 2>&1 ) 2>/dev/null
        return
    fi
    run_probe docker info
}

resolve_docker_access() {
    command -v docker >/dev/null 2>&1 || return 1
    DOCKER_SUDO=""
    use_mac_docker_host
    docker_ok && return 0
    # Only Linux has a root-owned daemon socket a plain user may not reach yet.
    # On macOS the daemon belongs to the user, so sudo cannot help. Asking
    # anyway would leave sudo waiting on a password prompt whose output the
    # probe throws away, once every two seconds, with nothing on screen.
    if [ "$PLATFORM" = linux ] && [ -n "$SUDO" ]; then
        DOCKER_SUDO="$SUDO"
        docker_ok && return 0
    fi
    DOCKER_SUDO=""
    return 1
}

# Works out which Docker apt repository this machine should actually use.
#
# get.docker.com cannot be trusted here: on Ubuntu derivatives such as Linux
# Mint it has been observed picking `debian trixie`, whose packages cannot
# satisfy their dependencies against an Ubuntu base -- apt then reports
# "held broken packages" and the install dies half-way. Derivatives carry the
# codename of the distribution they are actually built on, so use that.
#
# Echoes "<ubuntu|debian> <codename>", or nothing if this is not apt-based.
detect_apt_repo() {
    command -v apt-get >/dev/null 2>&1 || return 0
    [ -r /etc/os-release ] || return 0

    # shellcheck disable=SC1091
    . /etc/os-release

    case "${ID:-}" in
        ubuntu) printf 'ubuntu %s\n' "${VERSION_CODENAME:-}" ;;
        debian) printf 'debian %s\n' "${VERSION_CODENAME:-}" ;;
        *)
            # Mint, Pop!_OS, elementary, Zorin, KDE neon ... all set this.
            if [ -n "${UBUNTU_CODENAME:-}" ]; then
                printf 'ubuntu %s\n' "$UBUNTU_CODENAME"
            elif [ -n "${DEBIAN_CODENAME:-}" ]; then
                printf 'debian %s\n' "$DEBIAN_CODENAME"
            # Mint keeps its Ubuntu base here on older releases.
            elif [ -r /etc/upstream-release/lsb-release ]; then
                printf 'ubuntu %s\n' "$(sed -n 's/^DISTRIB_CODENAME=//p' /etc/upstream-release/lsb-release)"
            fi
            ;;
    esac
}

install_docker_apt() {
    local flavour="$1" codename="$2"
    local list=/etc/apt/sources.list.d/docker.list
    local line="deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$flavour $codename stable"

    say "Installing Docker Engine from the $flavour '$codename' repository"

    # A previous run (or get.docker.com) may have left a repository for the
    # wrong distribution behind, with partially installed packages from it.
    # Clear those out first, otherwise apt keeps reporting broken dependencies.
    if [ -f "$list" ] && [ "$(cat "$list")" != "$line" ]; then
        warn "Replacing an existing Docker apt source that points somewhere else."
        warn "  was: $(head -n1 "$list")"
        $SUDO apt-get purge -y -qq docker-ce docker-ce-cli containerd.io \
            docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras \
            docker-model-plugin >/dev/null 2>&1 || true
    fi

    $SUDO install -m 0755 -d /etc/apt/keyrings || die "Could not create /etc/apt/keyrings."
    $SUDO curl -fsSL "https://download.docker.com/linux/$flavour/gpg" -o /etc/apt/keyrings/docker.asc \
        || die "Could not download the Docker signing key."
    $SUDO chmod a+r /etc/apt/keyrings/docker.asc

    printf '%s\n' "$line" | $SUDO tee "$list" >/dev/null || die "Could not write $list."

    # Refresh ONLY the Docker source, not every apt repo on the machine. A plain
    # `apt-get update` fails when the user has an unrelated broken repo -- an
    # appimagelauncher PPA with no Release file for this Ubuntu version, a Brave
    # repo missing its GPG key -- and that has nothing to do with installing
    # Docker. Scoping the update to docker.list keeps their mess from aborting us;
    # dependency resolution below still uses the already-cached base indexes.
    $SUDO apt-get -qq update \
        -o Dir::Etc::sourcelist="sources.list.d/docker.list" \
        -o Dir::Etc::sourceparts="-" \
        -o APT::Get::List-Cleanup="0" >/dev/null \
        || warn "Could not refresh the Docker apt index; attempting the install anyway."
    # `env` rather than a VAR=value prefix: sudo rejects inline assignments
    # unless sudoers grants setenv.
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y \
        docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
        || die "Installing the Docker packages failed. This is often an unrelated broken apt repository on this machine (a PPA with no Release file, or a repo missing its GPG key). Fix or remove that repo, or run 'sudo apt-get install docker-ce' to see the full error, then re-run this."
}

install_docker_generic() {
    say "Installing Docker Engine (get.docker.com)"
    # Made by root, so nothing running as this user can swap the script between the
    # download and root running it.
    local script; script="$($SUDO mktemp)" || die "Could not make a file for the Docker install script."
    $SUDO curl -fsSL https://get.docker.com -o "$script" || die "Could not download the Docker install script."
    $SUDO sh "$script" || die "The Docker install script failed. Install Docker manually, then re-run this."
    $SUDO rm -f "$script"
}

install_docker_linux() {
    [ -n "$SUDO" ] || [ "$(id -u)" -eq 0 ] || die "Installing Docker needs root. Install sudo, or run this script as root."

    local repo flavour codename
    repo="$(detect_apt_repo)"
    flavour="${repo%% *}"
    codename="${repo##* }"

    if [ -n "$flavour" ] && [ -n "$codename" ] && [ "$flavour" != "$codename" ]; then
        install_docker_apt "$flavour" "$codename"
    else
        # Fedora, RHEL, Arch, SUSE and anything else apt-less.
        install_docker_generic
    fi

    if command -v systemctl >/dev/null 2>&1; then
        $SUDO systemctl enable --now docker >/dev/null 2>&1 || warn "Could not enable the docker service automatically."
    fi
    # The last statement decides what the function returns, and under set -e a
    # non-zero return ended the whole install with no message: usermod fails for an
    # LDAP, SSSD or AD account that is not in /etc/passwd. id -un, because USER can
    # be unset and set -u would stop here too; and the number when id -un has no name
    # to give, which would otherwise stop it the same way.
    if [ "$(id -u)" -ne 0 ]; then
        local me; me="$(id -un 2>/dev/null || id -u)"
        if $SUDO usermod -aG docker "$me" >/dev/null 2>&1; then
            warn "Added $me to the 'docker' group. Log out and back in to use docker without sudo."
        else
            warn "Could not add $me to the 'docker' group, so docker needs sudo for now. Ask your administrator to add you to it."
        fi
    fi
    return 0
}

# macOS installs Docker Desktop, the same engine Windows uses. We fetch Docker's
# official .dmg and run its bundled installer -- that path is brew-independent, so
# a renamed or broken Homebrew cask can't dead-end the install. If Homebrew is
# present we let it try the cask first (it handles upgrades cleanly), but always
# fall back to the .dmg.
install_docker_macos() {
    say "Installing Docker Desktop for macOS"
    if command -v brew >/dev/null 2>&1 \
       && { brew install --cask docker-desktop 2>/dev/null || brew install --cask docker 2>/dev/null; }; then
        ok "Installed Docker Desktop via Homebrew"
    else
        local dmg url
        url="https://desktop.docker.com/mac/main/${DOCKER_ARCH}/Docker.dmg"
        dmg="$(mktemp -d)/Docker.dmg"
        say "Downloading Docker Desktop ($url)"
        curl -fsSL "$url" -o "$dmg" || die "Could not download Docker Desktop from $url"
        say "Installing the app (this needs your password)"
        # A mount point of our own: by name, /Volumes/Docker can already be somebody
        # else's folder, and the image would then mount as "Docker 1" beside it.
        local mnt; mnt="$(mktemp -d)"
        hdiutil attach "$dmg" -nobrowse -quiet -mountpoint "$mnt" || die "Could not mount Docker.dmg"
        # Run as root, --user names the person it is for: Docker's installer then does the
        # privileged setup for them, instead of for root.
        $SUDO "$mnt/Docker.app/Contents/MacOS/install" --accept-license ${MAC_USER:+"--user=$MAC_USER"} \
            || { hdiutil detach "$mnt" -quiet || true; die "Docker Desktop installation failed."; }
        hdiutil detach "$mnt" -quiet || true
        rmdir "$mnt" 2>/dev/null || true
        rm -f "$dmg"
        rmdir "$(dirname "$dmg")" 2>/dev/null || true
    fi

    say "Starting Docker Desktop"
    as_mac_user open -a Docker || warn "Could not start Docker Desktop automatically. Open it from Applications."
}

# Make sure the Docker daemon comes back by itself after a reboot. This runs on
# every install, not only when we install Docker: a machine can have Docker
# already present but its service disabled, and then a power-off leaves the whole
# stack -- the control panel included -- down until someone starts Docker by
# hand. That is exactly the "the panel won't load after I restarted my PC" case:
# every container is restart:unless-stopped, so they all come back on their own,
# but only once Docker itself is running again.
enable_docker_autostart_linux() {
    command -v systemctl >/dev/null 2>&1 || return 0
    # No system docker.service (Docker Desktop for Linux manages its own startup)
    # means there is nothing for us to enable, and no misleading warning.
    systemctl cat docker.service >/dev/null 2>&1 || return 0
    if systemctl is-enabled docker.service >/dev/null 2>&1; then
        ok "Docker already starts on boot"
        return 0
    fi
    if $SUDO systemctl enable docker.service >/dev/null 2>&1; then
        ok "Set Docker to start on boot"
    else
        warn "Could not set Docker to start on boot. Run: sudo systemctl enable docker"
    fi
}

# The macOS equivalent: flip Docker Desktop's "start when you sign in" setting so
# the daemon is back after a reboot without opening the app by hand. plutil ships
# with the base system and edits JSON safely; a failure here is never fatal.
# Run as root (the desktop app), the settings are the signed-in person's, in their home,
# and plutil runs as them, so the file it writes back stays theirs.
enable_docker_autostart_macos() {
    local changed=0 f home="${MAC_HOME:-$HOME}"
    for f in \
        "$home/Library/Group Containers/group.com.docker/settings-store.json" \
        "$home/Library/Group Containers/group.com.docker/settings.json"; do
        [ -f "$f" ] || continue
        if as_mac_user plutil -replace autoStart -bool true "$f" >/dev/null 2>&1 \
           || as_mac_user plutil -insert autoStart -bool true "$f" >/dev/null 2>&1; then
            changed=1
        fi
    done
    if [ "$changed" = "1" ]; then
        ok "Set Docker Desktop to start when you sign in"
    else
        warn "Turn on Docker Desktop > Settings > General > 'Start Docker Desktop when you sign in' so the node survives a reboot."
    fi
}

# Let the node accept inbound P2P peers. Docker's default "userland proxy" makes
# every inbound connection look like it came from the bridge gateway (a private
# IP), and kaspad drops peers that appear to come from a non-routable address --
# so a fully reachable node still shows 0 inbound peers. Turning the proxy off
# makes containers see real peer IPs. Also raise shutdown-timeout so a daemon
# restart flushes the node/indexer stores cleanly instead of hard-killing them.
# Linux + a system docker.service only (Docker Desktop manages this itself).
ensure_inbound_p2p() {
    [ "$PLATFORM" = linux ] || return 0
    command -v systemctl >/dev/null 2>&1 || return 0
    systemctl cat docker.service >/dev/null 2>&1 || return 0

    local f=/etc/docker/daemon.json content="" others
    if [ ! -f "$f" ]; then
        content=$(printf '{\n  "userland-proxy": false,\n  "shutdown-timeout": 180\n}')
    elif command -v python3 >/dev/null 2>&1; then
        # Merge in place without clobbering other settings.
        local merged
        merged=$($SUDO cat "$f" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    print("__SKIP__"); sys.exit(0)
if not isinstance(d, dict):
    print("__SKIP__"); sys.exit(0)
before = dict(d)
d["userland-proxy"] = False
d.setdefault("shutdown-timeout", 180)
print("__NOCHANGE__" if d == before else json.dumps(d, indent=2))
' 2>/dev/null || echo "__SKIP__")
        case "$merged" in
            __NOCHANGE__) : ;;
            __SKIP__|"") warn "Left $f as-is (could not merge it). For inbound P2P peers, set \"userland-proxy\": false there and restart Docker." ;;
            *) content="$merged" ;;
        esac
    else
        warn "python3 not found, so $f was left alone. For inbound P2P peers, set \"userland-proxy\": false there and restart Docker."
    fi
    [ -n "$content" ] || return 0

    # The restart stops every container on this machine, and those without a
    # restart policy stay stopped. Ours all come back on their own; anyone
    # else's are worth a question first.
    others="$($DOCKER_SUDO docker ps --format '{{.Names}}' 2>/dev/null | grep -v '^kaspa-node' | tr '\n' ' ' || true)"
    others="${others% }"
    if [ -n "$others" ]; then
        warn "Enabling inbound P2P means changing $f and restarting Docker."
        warn "That restart stops every running container, and these are not part of Kaspa Quick Start: $others"
        warn "Any of them without a restart policy stays stopped until you start it again."
        if [ "$RESTART_DOCKER" != "1" ] && ! confirm_tty "Restart Docker now?"; then
            warn "Left $f and Docker alone. For inbound P2P peers, when it suits you, write this to $f:"
            printf '%s\n' "$content" | sed 's/^/        /' >&2
            warn "then run: sudo systemctl restart docker"
            warn "Or re-run this installer with --restart-docker to have it do both."
            return 0
        fi
    fi

    $SUDO mkdir -p /etc/docker
    printf '%s\n' "$content" | $SUDO tee "$f" >/dev/null || { warn "Could not write $f."; return 0; }
    say "Enabling inbound P2P (real peer IPs); restarting Docker to apply it"
    $SUDO systemctl restart docker >/dev/null 2>&1 \
        || warn "Set userland-proxy=false but could not restart Docker; it applies on the next Docker restart."
    wait_for_docker 120 || true
}

# What to tell someone when the Docker daemon never came up. On macOS that is
# nearly always Docker Desktop's first run waiting on the person. Windows has its
# own equivalent in install.ps1.
docker_start_help() {
    if [ "$PLATFORM" = macos ]; then
        printf '%s' \
"Docker is installed, but its engine did not start in time.
Open Docker Desktop and finish its first-run setup:
  1. Accept the licence/service agreement if it asks.
  2. Enter your password when it asks to grant privileged access.
  3. Wait until the whale icon in the menu bar stops animating (engine running).
Then run this again -- your synced data is kept, so it picks up where it left off."
    else
        printf '%s' "Docker did not start. Start Docker manually and re-run this script."
    fi
}

# Takes a budget in seconds, not a number of attempts: a probe can now cost
# anything from an instant to DOCKER_PROBE_TIMEOUT, so counting attempts says
# nothing about how long the caller is actually going to sit here.
wait_for_docker() {
    local limit="${1:-240}"
    say "Waiting for the Docker daemon (up to $(( (limit + 59) / 60 )) min)"
    if [ "$PLATFORM" = macos ]; then
        say "Keep an eye on the Docker Desktop window while this runs. A fresh"
        say "install, and every upgrade, asks you to accept the licence and to"
        say "grant privileged access. The daemon stays down until you do."
    fi
    local deadline=$((SECONDS + limit)) i=0
    while [ "$SECONDS" -lt "$deadline" ]; do
        if resolve_docker_access; then ok "Docker is running${DOCKER_SUDO:+ (via sudo)}"; return 0; fi
        i=$((i + 1))
        # Minutes of silence read as a hang, so say it is still alive.
        if [ $((i % 8)) -eq 0 ]; then say "Still waiting, $((deadline - SECONDS))s left"; fi
        sleep 2
    done
    return 1
}

ensure_docker() {
    if resolve_docker_access; then
        ok "Docker is already installed and running${DOCKER_SUDO:+ (via sudo)}"
    else
        if command -v docker >/dev/null 2>&1; then
            say "Docker is installed but not responding, so trying to start it"
            if [ "$PLATFORM" = macos ]; then
                # Docker Desktop's VM takes minutes to boot, longer after an upgrade,
                # and its first run waits on the person: the same 8 minutes as after
                # installing it. Without Docker.app (only a docker command, from
                # Homebrew or Colima) there is nothing to wait for.
                if as_mac_user open -a Docker >/dev/null 2>&1; then
                    wait_for_docker 480 || die "$(docker_start_help)"
                fi
            else
                if command -v systemctl >/dev/null 2>&1; then
                    $SUDO systemctl start docker >/dev/null 2>&1 || true
                fi
                wait_for_docker 120 || true
            fi
        fi

        if ! resolve_docker_access; then
            [ "$SKIP_DOCKER_INSTALL" = "1" ] && die "Docker is not available and --skip-docker-install was given."
            # A docker command that is here but unreachable is usually Docker Desktop for
            # Linux or rootless Docker, which root's CLI cannot see, or on macOS Colima.
            # Installing Docker beside it (and on Linux purging a docker-ce from another
            # repository first) is not something --yes or a missing terminal should agree to.
            if command -v docker >/dev/null 2>&1; then
                if [ "$PLATFORM" = macos ]; then
                    confirm_tty "Docker is installed but this installer cannot reach it (Colima, or another Docker?). Install Docker Desktop as well?" \
                        || die "Docker is installed but not reachable. Start it (docker info has to work), then re-run this."
                else
                    confirm_tty "Docker is installed but this installer cannot reach it (Docker Desktop or rootless Docker?). Install Docker Engine as well?" \
                        || die "Docker is installed but not reachable. Start it, or run this installer as the user Docker runs for (docker info has to work), then re-run this."
                fi
            else
                confirm "Docker is not installed. Install it now?" || die "Docker is required."
            fi
            if [ "$PLATFORM" = linux ]; then install_docker_linux; else install_docker_macos; fi
            wait_for_docker 480 || die "$(docker_start_help)"
        fi
    fi

    $DOCKER_SUDO docker compose version >/dev/null 2>&1 \
        || die "'docker compose' (v2) is missing. Update Docker, or install the docker-compose-plugin package."
    ok "docker compose $($DOCKER_SUDO docker compose version --short 2>/dev/null || echo v2)"

    # Runs whether Docker was already here or we just installed it, so the daemon
    # (and therefore the whole stack) is back on its own after any reboot.
    if [ "$PLATFORM" = linux ]; then
        enable_docker_autostart_linux
        # Before the stack starts, so on a fresh install nothing is disrupted and
        # the node can accept inbound peers from its first run.
        ensure_inbound_p2p
    elif [ "$PLATFORM" = macos ]; then
        enable_docker_autostart_macos
    fi
}

dc() { $DOCKER_SUDO docker compose -f "$STACK_DIR/docker-compose.yml" -f "$STACK_DIR/conf/ports.yml" --project-directory "$STACK_DIR" "$@"; }

# ------------------------------------------------------------------ stack ----

# Written into every install directory. uninstall.sh deletes a folder whole only
# when it finds this (or an older install's signature, below).
STACK_MARKER=.kqs-install

# A folder this installer made. New installs carry the marker; older ones, from
# before it existed, by their compose file and the panel's source beside it.
is_kqs_dir() {
    [ -f "$1/$STACK_MARKER" ] && return 0
    [ -d "$1/manager" ] && [ -f "$1/docker-compose.yml" ] \
        && grep -qE 'kaspa-node|kaspa-one-click' "$1/docker-compose.yml" 2>/dev/null
}

# Run from the desktop app this is root, in a folder its user owns. A symlink planted at .env
# or conf would have root read the file it points to into .env (handed to the user after) or
# create files in the folder it points to. Nothing the installer makes is a link, so refuse.
# Only then: run as the folder's own user, a conf/ or proxy/ moved to another disk behind a
# symlink is that user's choice, and reaches nothing they could not reach already.
refuse_planted_links() {
    local p
    [ "$(id -u)" -eq 0 ] || return 0
    [ -n "$(find "$STACK_DIR" -maxdepth 0 ! -uid 0 2>/dev/null)" ] || return 0
    for p in .env conf proxy proxy/conf.d proxy/snippets; do
        [ -L "$STACK_DIR/$p" ] && die "$STACK_DIR/$p is a symbolic link, which the installer never makes, so nothing was changed. Remove it (rm \"$STACK_DIR/$p\") and run the installer again."
    done
    return 0
}

# --dir can name any folder, and a refresh replaces same-named entries in it
# wholesale. So write only into a missing or empty folder, or one that is
# already a Kaspa Quick Start install.
check_stack_dir() {
    if [ ! -d "$STACK_DIR" ]; then
        [ -e "$STACK_DIR" ] && die "$STACK_DIR exists and is not a folder. Choose another with --dir."
        return 0
    fi
    # Copying a checkout into itself would delete each folder before copying it.
    if [ -n "$SELF_DIR" ] && [ "$SELF_DIR" = "$(cd "$STACK_DIR" 2>/dev/null && pwd -P)" ]; then
        die "$STACK_DIR is the folder this installer is running from, so it would copy that folder over itself. Nothing was changed. Choose another folder with --dir, or run the one-line install instead."
    fi
    # A lock left by a run that was killed is not content (lock_stack_dir deals with it).
    [ -z "$(ls -A "$STACK_DIR" 2>/dev/null | grep -vxF "$STACK_LOCK" || true)" ] && return 0
    refuse_planted_links
    is_kqs_dir "$STACK_DIR" && return 0
    die "$STACK_DIR already has files in it and is not a Kaspa Quick Start install, so nothing was written there. Choose a new or empty folder with --dir."
}

# One install or uninstall at a time in a folder. Two at once remove and copy the same
# folders and build together, and the desktop app's run carries on after its window is
# closed, so a second one is easy to start. mkdir is atomic, so only one run makes the
# lock. It holds the run's pid and start time, so a lock a killed run left behind is
# recognised and taken over. uninstall.sh takes the same lock.
STACK_LOCK=.kqs-lock
LOCK_HELD=""

# True while the run that wrote a lock is still going: the same pid, started at the same
# time (a pid alone is reused, after a reboot most of all).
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
        # No pid yet: a run that made the lock a moment ago and is about to write it.
        if lock_owner_alive "$pid" "$started" \
           || { [ -z "$pid" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin -2 2>/dev/null)" ]; }; then
            die "Another install or uninstall is still running in $STACK_DIR. Wait for it to finish, then run this again."
        fi
        warn "Clearing a lock left by an earlier run that stopped ($lock)."
        rm -rf "$lock" 2>/dev/null || { [ -n "$SUDO" ] && $SUDO rm -rf "$lock"; } || true
        mkdir "$lock" 2>/dev/null \
            || die "Could not take the lock $lock. If no other install or uninstall is running, delete it and run this again."
    fi
    LOCK_HELD="$lock"
    write_lock_pid "$lock"
}

# The pid file goes in a folder the folder's owner can reach, and this may be root (the
# desktop app): a link planted at .kqs-lock or at .kqs-lock/pid would have root write
# through it. So only into a real folder this run's own account owns (the mkdir above made
# it), and only as a new file (noclobber), never through a name that already exists.
write_lock_pid() {
    [ -d "$1" ] && [ ! -L "$1" ] || return 0
    [ -n "$(find "$1" -maxdepth 0 -uid "$(id -u)" 2>/dev/null)" ] || return 0
    ( set -C; { printf '%s\n' "$$"; ps -p "$$" -o lstart= 2>/dev/null || true; } > "$1/pid" ) 2>/dev/null || true
}

release_lock() {
    [ -n "$LOCK_HELD" ] || return 0
    # Unless a later run decided this one had stopped and took the lock over.
    case "$(sed -n 1p "$LOCK_HELD/pid" 2>/dev/null || true)" in "$$" | "") rm -rf "$LOCK_HELD" 2>/dev/null || true ;; esac
    LOCK_HELD=""
}

# However the run ends: the lock goes, and so do the folders it made for itself (the
# download, and root's private docker settings on macOS).
FETCH_TMP=""
on_exit() {
    release_lock
    if [ -n "$FETCH_TMP" ]; then rm -rf "$FETCH_TMP" 2>/dev/null || true; fi
    if [ -n "$ROOT_DOCKER_CONFIG" ]; then rm -rf "$ROOT_DOCKER_CONFIG" 2>/dev/null || true; fi
    return 0
}

fetch_stack() {
    local src_dir="" tmp sha=""
    # Running from a checkout? Use the files next to this script. Never the current folder:
    # piped from curl there is no script file, and SELF_DIR is empty.
    if [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/docker-compose.yml" ]; then
        src_dir="$SELF_DIR"
        say "Using the stack files next to this script ($src_dir)"
    else
        tmp="$(mktemp -d)" || die "Could not make a folder to download the stack into."
        FETCH_TMP="$tmp"
        # The exact commit, so the panel knows which version it runs and can tell when a
        # newer one is out. Downloaded by that commit, so the two cannot differ. Without
        # it (GitHub's API unreachable) the branch is downloaded as before.
        sha="$(curl -fsSL -H 'Accept: application/vnd.github.sha' \
            "https://api.github.com/repos/$STACK_REPO/commits/$STACK_REF" 2>/dev/null || true)"
        case "$sha" in *[!0-9a-f]* | "") sha="" ;; esac
        [ "${#sha}" -eq 40 ] || sha=""
        say "Downloading the stack from $STACK_REPO@$STACK_REF${sha:+ (${sha:0:7})}"
        # GitHub wraps the archive in a <repo>-<ref>/ directory; --strip-components
        # peels it off so the stack lands directly in $tmp.
        curl -fsSL "https://codeload.github.com/$STACK_REPO/tar.gz/${sha:-$STACK_REF}" \
            | tar -xz -C "$tmp" --strip-components=1 \
            || die "Could not download the stack from $STACK_REPO@$STACK_REF."
        src_dir="$tmp"
        [ -f "$src_dir/docker-compose.yml" ] || die "The downloaded archive did not contain the stack."
    fi

    mkdir -p "$STACK_DIR"
    # Without any ./ or ../ a relative --dir brought with it.
    STACK_DIR="$(cd "$STACK_DIR" && pwd)" || die "Could not open $STACK_DIR."
    # The folder as it is on disk, links resolved: what the checks below compare and walk.
    local real; real="$(cd "$STACK_DIR" && pwd -P)" || die "Could not open $STACK_DIR."
    [ "$src_dir" != "$real" ] || die "$STACK_DIR is the folder the stack files come from, so it would be copied over itself. Nothing was changed. Choose another folder with --dir."

    # Reclaim ownership before refreshing. A stack dir left root-owned -- by an
    # earlier install accidentally run under sudo, or by containers (which run as
    # root) writing generated config into the bind-mounted conf/ -- makes the
    # rm/cp below fail with "Permission denied" for a normal-user install. Only the
    # small config/build tree lives here (the chain and every app's DATA are in
    # Docker volumes, which this never touches), so a chown is quick and safe.
    # Except conf/bot: the panel gives that to the bot's own user (uid 10001) on
    # purpose, and handed back to us the bot falls back to running as root.
    #
    # -execdir, not -exec: find runs chown inside each folder it has already opened, on the
    # bare name, so renaming a parent folder while this runs cannot point the chown
    # somewhere else, and -h changes a link rather than what it points to. find never
    # follows a link (-P), the start folder included. A PATH of our own, because GNU find
    # refuses -execdir when PATH has a relative entry in it.
    local me; me="$(id -u)"
    if [ "$me" -ne 0 ] && [ -n "$SUDO" ] \
       && [ -n "$(find "$real" -path "$real/conf/bot" -prune -o ! -uid "$me" -print 2>/dev/null | head -n1)" ]; then
        say "Reclaiming ownership of $STACK_DIR (some files are root-owned from a previous run)"
        $SUDO env PATH=/usr/bin:/bin:/usr/sbin:/sbin \
            find "$real" -path "$real/conf/bot" -prune -o ! -uid "$me" -execdir chown -h "$me:$(id -g)" {} + 2>/dev/null \
            || warn "Could not chown $STACK_DIR; if the update fails, run: sudo find \"$real\" -path \"$real/conf/bot\" -prune -o ! -uid $me -execdir chown -h $me:$(id -g) {} +"
    fi
    printf '%s\n' "Kaspa Quick Start install directory. uninstall.sh deletes this folder only while this file is in it." \
        | put_file "$STACK_DIR/$STACK_MARKER"

    # The indexer's run-*.sh as they were, to tell below whether this refresh changed them.
    # A fresh install has none, and under pipefail the failed cat would end the script here
    # without a word, so it is allowed to find nothing.
    local kachat_before
    kachat_before="$({ cat "$STACK_DIR"/kachat/run-*.sh 2>/dev/null || true; } | cksum)"

    # Only these are replaced wholesale on a re-install. conf/ holds generated
    # state (node.json, proxies.json) and proxy/ the vhosts made from it --
    # wiping either would cost the user real work.
    for item in docker-compose.yml kaspad manager bridge kachat kassigner uninstall.sh uninstall.ps1 README.md; do
        [ -e "$src_dir/$item" ] || continue
        rm -rf "$STACK_DIR/${item:?}"
        cp -R "$src_dir/$item" "$STACK_DIR/$item"
    done
    # Whatever branch the panel was on (System > Experimental), it now runs the one installed
    # here: forget an experimental branch's description and record this ref as the panel's.
    rm -f "$STACK_DIR/EXPERIMENTAL.json"
    [ -f "$src_dir/EXPERIMENTAL.json" ] && cp "$src_dir/EXPERIMENTAL.json" "$STACK_DIR/EXPERIMENTAL.json"
    # Docker may have taken minutes to install since check_stack_dir looked.
    refuse_planted_links
    mkdir -p "$STACK_DIR/conf"
    printf '%s\n' "$STACK_REF" | put_file "$STACK_DIR/conf/panel-ref"
    # The commit just installed, for the panel's own update check. Unknown (a local
    # checkout, or GitHub's API unreachable) means no update is ever claimed.
    if [ -n "$sha" ]; then
        printf 'repo=%s\nref=%s\nsha=%s\n' "$STACK_REPO" "$STACK_REF" "$sha" | put_file "$STACK_DIR/conf/panel-installed"
    else
        rm -f "$STACK_DIR/conf/panel-installed"
    fi
    # Not left to whatever the copy preserved.
    chmod +x "$STACK_DIR/kaspad/entrypoint.sh" "$STACK_DIR/kachat/run-admin.sh" "$STACK_DIR/uninstall.sh" 2>/dev/null || true

    # The indexers mount each run-*.sh as a single file, and a single-file bind
    # mount holds on to the file it was started with: the copy above made new
    # files, so a running indexer keeps the old scripts until it starts again. A
    # restart remounts them. Only when they changed, and only the two indexers that
    # mount them; a stopped one picks them up whenever it is next started.
    if [ "$(cat "$STACK_DIR"/kachat/run-*.sh 2>/dev/null | cksum)" != "$kachat_before" ]; then
        local c
        for c in $($DOCKER_SUDO docker ps --format '{{.Names}}' 2>/dev/null \
                   | grep -xE 'kaspa-node-kachat(-testnet)?' || true); do
            say "Restarting $c so it runs the updated indexer scripts"
            $DOCKER_SUDO docker restart "$c" >/dev/null 2>&1 \
                || warn "Could not restart $c. Restart it from the panel so it picks up the new scripts."
        done
    fi

    # The manager writes nginx's configuration into these as soon as it boots,
    # which is before the proxy can be switched on.
    mkdir -p "$STACK_DIR/conf" "$STACK_DIR/proxy/conf.d" "$STACK_DIR/proxy/snippets"

    # kaspad reads this file the moment it boots, so it has to exist before
    # anyone presses Start. Without it the node would come up on kaspad's own
    # defaults -- gRPC on 127.0.0.1 and no wRPC listeners at all -- and the
    # panel could not reach its own node.
    #
    # It seeds the same thing the panel defaults to: P2P, and the wRPC-JSON
    # channel the panel itself speaks. gRPC and wRPC Borsh stay unbound until
    # someone asks for them. The manager rewrites this file whenever settings
    # change, so this only has to be right once.
    if [ ! -f "$STACK_DIR/conf/kaspad.args" ]; then
        put_file "$STACK_DIR/conf/kaspad.args" <<'ARGS'
# Seeded by install.sh; regenerated by the control panel when you change settings.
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
ARGS
    fi

    # No published ports. The node talks out to the network either way; letting
    # the world talk back is a decision for the panel, made once the person
    # installing this has decided what they want reachable.
    if [ ! -f "$STACK_DIR/conf/ports.yml" ]; then
        put_file "$STACK_DIR/conf/ports.yml" <<'YAML'
# Regenerated by the control panel whenever you change which ports are public.
services:
  kaspad:
    ports:
      []
YAML
    fi
    # The download is copied in by now.
    if [ -n "$FETCH_TMP" ]; then rm -rf "$FETCH_TMP"; FETCH_TMP=""; fi
    ok "Stack files are in $STACK_DIR"
}

latest_release() {
    curl -fsSL -H 'Accept: application/vnd.github+json' \
        "https://api.github.com/repos/$UPSTREAM_REPO/releases/latest" 2>/dev/null \
        | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1
}

random_hex() { head -c "${1:-32}" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# True when something already listens on TCP port $1 (any interface). Uses
# whatever the platform ships -- ss on Linux, lsof on macOS -- and falls back to
# a bash connect probe so it still works when neither is present.
port_in_use() {
    local p="$1"
    # A container already publishing this host port -- catches Docker setups with
    # the userland proxy off, where no host-level listener is visible to ss/lsof.
    if ${DOCKER_SUDO:-} docker ps --format '{{.Ports}}' 2>/dev/null | grep -qE ":${p}->"; then
        return 0
    fi
    if command -v ss >/dev/null 2>&1; then
        ss -Hltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${p}\$"
    elif command -v lsof >/dev/null 2>&1; then
        lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1
    else
        # No ss/lsof: probe by connecting. The subshell opens fd 3 and closes it on
        # exit, so a successful connect means something is listening.
        if (exec 3<>"/dev/tcp/127.0.0.1/$p") >/dev/null 2>&1; then return 0; fi
        return 1
    fi
}

# The panel is the only thing a base install binds to a host port. If its port is
# already taken -- a leftover container, another app, a second install -- Docker
# refuses to start with a bare "port is already allocated" and the whole install
# dead-ends there. So move the panel to the next free port instead of stopping.
# Runs after Docker is up, so a port held
# by a running container is seen too.
# True when our own panel container already publishes host port $1. compose
# recreates it in place on a reinstall, so that is not a conflict -- and treating
# it as one would drift the port up by one on every reinstall.
port_held_by_our_manager() {
    ${DOCKER_SUDO:-} docker ps --filter "name=kaspa-node-manager" --format '{{.Names}} {{.Ports}}' 2>/dev/null \
        | grep -E "^kaspa-node-manager " | grep -qE ":${1}->"
}

# The panel port, whether from --gui-port, KASPA_GUI_PORT or .env, is a number from 1 to 65535
# before anything uses it: as a grep pattern and in $(( )) arithmetic, which would run a
# command written into it (bash evaluates array subscripts there), and in compose's port list.
check_gui_port() {
    case "$GUI_PORT" in
        ''|*[!0-9]*) die "The panel port must be a number from 1 to 65535, not '$GUI_PORT'. Re-run with --gui-port <port>." ;;
    esac
    # Leading zeros would read as octal in $(( )); a long string is never a port.
    if [ "${#GUI_PORT}" -gt 5 ] || [ "$((10#$GUI_PORT))" -lt 1 ] || [ "$((10#$GUI_PORT))" -gt 65535 ]; then
        die "The panel port must be a number from 1 to 65535, not '$GUI_PORT'. Re-run with --gui-port <port>."
    fi
    GUI_PORT="$((10#$GUI_PORT))"
}

resolve_gui_port() {
    check_gui_port
    if port_held_by_our_manager "$GUI_PORT"; then return 0; fi
    port_in_use "$GUI_PORT" || return 0
    local original="$GUI_PORT" p="$GUI_PORT" max=$((GUI_PORT + 100))
    [ "$max" -le 65535 ] || max=65535
    while [ "$p" -le "$max" ]; do
        if ! port_in_use "$p"; then
            GUI_PORT="$p"
            warn "Port $original is already in use, so the panel will use $GUI_PORT instead."
            return 0
        fi
        p=$((p + 1))
    done
    die "Port $original is in use and nothing free was found in $original-$max. Re-run with --gui-port <free port>."
}

# A re-run adopts what is already in .env for anything not passed explicitly: the panel
# changes the panel port, its bind and the kaspad version itself, and a
# reinstall must not quietly undo those (kachat-audits KQS-004).
adopt_existing_env() {
    local env_file="$STACK_DIR/.env" v
    refuse_planted_links
    [ -f "$env_file" ] || return 0
    env_get() { sed -n "s/^$1=//p" "$env_file" | tail -n1; }
    if [ "$GUI_PORT_SET" != 1 ]; then v="$(env_get GUI_PORT)"; [ -n "$v" ] && GUI_PORT="$v"; fi
    if [ "$BIND_SET" != 1 ]; then v="$(env_get MANAGER_BIND)"; [ -n "$v" ] && MANAGER_BIND="$v"; fi
    if [ -z "$KASPAD_VERSION" ]; then v="$(env_get KASPAD_VERSION)"; [ -n "$v" ] && KASPAD_VERSION="$v"; fi
    return 0
}

# Merges instead of overwriting (kachat-audits KQS-004). The installer owns only the keys it
# writes below; every other line -- the database passwords and push secret the panel
# generated, the testnet settings, the names manifest -- is carried over untouched. Writing
# a fresh template used to drop them: the panel then generated new database passwords, and
# the existing Postgres/MariaDB volumes (which only read theirs once, on first start)
# refused every app. HTTP_PORT and HTTPS_PORT are no longer written (nothing binds 80 or 443
# now that publishing goes through the Cloudflare Tunnel); they stay listed so an older
# install's lines for them are dropped.
INSTALLER_ENV_KEYS='STACK_DIR|KASPAD_VERSION|KASPAD_REPO_URL|UPSTREAM_REPO|GUI_PORT|MANAGER_BIND|HTTP_PORT|HTTPS_PORT|SESSION_SECRET|ADMIN_PASSWORD_HASH'
ENV_HEADER='# Generated by install.sh. Delete this file only if you also remove the stack.'

write_env() {
    local env_file="$STACK_DIR/.env"
    local existing_hash="" existing_secret="" tmp
    # Again here, just before it is read: the check at the start was a while ago.
    refuse_planted_links
    if [ -f "$env_file" ]; then
        existing_hash="$(sed -n 's/^ADMIN_PASSWORD_HASH=//p' "$env_file" | head -n1)"
        existing_secret="$(sed -n 's/^SESSION_SECRET=//p' "$env_file" | head -n1)"
    fi
    [ -n "$existing_secret" ] || existing_secret="$(random_hex 32)"

    # Made in the stack folder and renamed over .env: a full disk leaves the old file
    # whole, and a rename replaces a symlink rather than writing through it.
    # umask 077: a new .env holds the session secret, so it is never readable by others.
    tmp="$(umask 077; mktemp "$STACK_DIR/.env.XXXXXX")" || die "Could not write $env_file."
    {
        printf '%s\n' "$ENV_HEADER"
        printf 'STACK_DIR=%s\n' "$STACK_DIR"
        printf 'KASPAD_VERSION=%s\n' "$KASPAD_VERSION"
        printf 'KASPAD_REPO_URL=https://github.com/%s\n' "$UPSTREAM_REPO"
        printf 'UPSTREAM_REPO=%s\n' "$UPSTREAM_REPO"
        printf 'GUI_PORT=%s\n' "$GUI_PORT"
        printf 'MANAGER_BIND=%s\n' "$MANAGER_BIND"
        printf 'SESSION_SECRET=%s\n' "$existing_secret"
        printf 'ADMIN_PASSWORD_HASH=%s\n' "$existing_hash"
        if [ -f "$env_file" ]; then
            # Everything else, in its original order (blank lines and our header dropped).
            grep -v -E "^(${INSTALLER_ENV_KEYS})=" "$env_file" | grep -v -x -F "$ENV_HEADER" | grep -v '^[[:space:]]*$' || true
        fi
    } > "$tmp" || { rm -f "$tmp"; die "Could not write $env_file (is the disk full?)."; }
    chmod 600 "$tmp"
    mv -f "$tmp" "$env_file" || { rm -f "$tmp"; die "Could not write $env_file."; }
    ENV_HAD_PASSWORD=$([ -n "$existing_hash" ] && echo 1 || echo 0)
}

# The hash is computed by the manager image itself so the installer and the
# server agree on the algorithm. The password goes in over stdin so it never
# appears in a process listing.
write_password_hash() {
    # sed -i differs between GNU and BSD; rewrite the file instead.
    # A temp file renamed into place, as in write_env.
    local tmp; tmp="$(umask 077; mktemp "$STACK_DIR/.env.XXXXXX")" || die "Could not write $STACK_DIR/.env."
    { grep -v '^ADMIN_PASSWORD_HASH=' "$STACK_DIR/.env"; printf 'ADMIN_PASSWORD_HASH=%s\n' "${1:-}"; } > "$tmp" \
        || { rm -f "$tmp"; die "Could not write $STACK_DIR/.env (is the disk full?)."; }
    chmod 600 "$tmp"
    mv -f "$tmp" "$STACK_DIR/.env" || { rm -f "$tmp"; die "Could not write $STACK_DIR/.env."; }
}

set_password() {
    local hash
    hash="$(printf '%s' "$ADMIN_PASSWORD" \
        | $DOCKER_SUDO docker run --rm -i "$MANAGER_IMAGE" node lib/hash-password.js)" \
        || die "Could not hash the admin password."
    [ -n "$hash" ] || die "Password hashing produced no output."
    write_password_hash "$hash"
}

is_loopback_bind() {
    case "$MANAGER_BIND" in
        127.*|::1|localhost) return 0 ;;
        *) return 1 ;;
    esac
}

# ------------------------------------------------------------------- main ----

# Everything that acts is in main, called from the script's last line. A
# download cut short ends inside this definition (or before the call), which
# bash then never runs, so a truncated script does nothing instead of half an
# install. The body is left unindented to keep it readable as the script.
main() {

printf '\n%sKaspa one-click node%s\n' "$B" "$R"
printf '%sinstall dir%s %s\n' "$DIM" "$R" "$STACK_DIR"
printf '%spanel%s       http://localhost:%s\n\n' "$DIM" "$R" "$GUI_PORT"

trap on_exit EXIT
check_stack_dir
mkdir -p "$STACK_DIR" || die "Could not make $STACK_DIR."
lock_stack_dir
setup_mac_root_docker
ensure_docker
fetch_stack
adopt_existing_env
resolve_gui_port

if [ -z "$KASPAD_VERSION" ]; then
    say "Looking up the newest kaspad release from $UPSTREAM_REPO"
    KASPAD_VERSION="$(latest_release || true)"
    [ -n "$KASPAD_VERSION" ] || { KASPAD_VERSION="v2.0.1"; warn "Could not reach the GitHub API; falling back to $KASPAD_VERSION."; }
fi
ok "kaspad $KASPAD_VERSION"


write_env

# Ask for a password when nobody said either way.
#
# The flags exist for scripted installs; a person running this by hand should be
# offered the choice rather than have to know that --password exists. It is
# asked once, before the long build, because a question at the end of an hour of
# compiling is a question nobody is there to answer.
# The password is no longer typed at the terminal. On the default loopback
# bind the panel prompts for one on first open, where it is easier to get right
# than a hidden `read` and does not hold up a long build. The --password flag
# still works for a scripted install. A non-loopback bind without one gets a
# warning and a question below; --yes, or a run with no terminal to ask on, goes
# ahead. The panel itself then shows only its set-password screen, and accepts
# that first password only from this machine.
prompt_for_password() { :; }
prompt_for_password

# Work out the final auth state before building anything, so the warning lands
# before the user walks away from a long build.
AUTH_STATE=none
if [ -n "$ADMIN_PASSWORD" ]; then
    AUTH_STATE=set
elif [ "$CLEAR_PASSWORD" = "1" ]; then
    AUTH_STATE=cleared
elif [ "$ENV_HAD_PASSWORD" = "1" ]; then
    AUTH_STATE=kept
fi

if [ "$AUTH_STATE" != "set" ] && [ "$AUTH_STATE" != "kept" ] && ! is_loopback_bind; then
    warn "The panel has no password and you asked for it on $MANAGER_BIND."
    warn "It controls the Docker daemon, so anyone who reaches port $GUI_PORT owns this machine."
    warn "Use --password <pass>, or --bind 127.0.0.1 to keep it on this machine only."
    confirm "Continue anyway?" || die "Aborted."
fi

# One image, and it is the panel's. Nothing else is built here.
#
# The node used to be compiled during installation, which on arm64 is an hour of
# waiting before anything can be looked at, for a node the person may not want
# on this machine at all. Everything the stack can run is now installed from the
# panel, by somebody who has seen what it is and asked for it -- including the
# node. What this script installs is the thing that installs the rest.
say "Building the control panel"
dc build manager || die "Could not build the manager image."

case "$AUTH_STATE" in
    set) set_password ;;
    cleared) write_password_hash "" ;;
esac

say "Starting the control panel"
dc up -d manager || die "Could not start the control panel."

# ----------------------------------------------------------------- summary ---

printf '\n%s─────────────────────────────────────────────────%s\n' "$DIM" "$R"
printf '%sYour Kaspa control panel is running.%s\n\n' "$GRN$B" "$R"
printf '  Control panel   %shttp://localhost:%s%s\n' "$B" "$GUI_PORT" "$R"
printf '  Nothing else    %snot installed yet, including the node%s\n' "$YLW" "$R"
printf '                  %severy service is installed from the panel, when you want it%s\n' "$DIM" "$R"
case "$AUTH_STATE" in
    set)
        printf '  Sign in         %swith the password you supplied%s\n' "$DIM" "$R" ;;
    kept)
        printf '  Sign in         %swith the password from your previous install%s\n' "$DIM" "$R" ;;
    *)
        if is_loopback_bind; then
            printf '  Password        %sset it in the panel when you first open it%s\n' "$GRN" "$R"
            printf '                  %sthe panel is bound to %s, so only this machine can reach it until you do%s\n' \
                "$DIM" "$MANAGER_BIND" "$R"
            # On Docker Desktop the containers reach the panel as this machine does, so the
            # first password also takes a code only the owner can read (the panel's setupCode).
            case "$($DOCKER_SUDO docker info --format '{{.OperatingSystem}}' 2>/dev/null || true)" in
                *"Docker Desktop"*)
                    printf '  Setup code      %sthe first-run screen also asks for a one-time code: open%s\n' "$GRN" "$R"
                    printf '                  %s%s/conf/first-password-code once the panel is open, and copy it from there%s\n' \
                        "$DIM" "$STACK_DIR" "$R" ;;
            esac
        else
            printf '  Password        %sset it in the panel when you first open it, from this machine%s\n' "$YLW" "$R"
            printf '                  %sWARNING: bound to %s with no password yet; until one is set, others see only the set-password screen%s\n' \
                "$YLW" "$MANAGER_BIND" "$R"
        fi
        ;;
esac
# Quoted for the shell it will be pasted into: a folder with a space in it is
# otherwise two arguments. uninstall.sh finds the install it sits in by itself,
# but a folder other than the default is still named, so the line stays right
# when it is run as a copy from somewhere else (or from curl).
UNINSTALL_CMD="bash $(printf '%q' "$STACK_DIR/uninstall.sh")"
[ "$STACK_DIR" = "${HOME:-}/.kaspa-node" ] || UNINSTALL_CMD+=" --dir $(printf '%q' "$STACK_DIR")"
cat <<SUMMARY

  First run        Only the panel is installed. Open it and press Install on
                   Kaspad to build and start the node; every other service
                   works the same way, and each has an Uninstall tab that
                   takes its data with it.

                   Installing the node builds it first. On a machine with no
                   upstream binary for its architecture that means compiling
                   from source, which takes roughly 30 to 60 minutes. It is
                   the panel that waits, not this script, and the log is on
                   screen while it happens.

                   Then look at Kaspad, Ports. The node listens on P2P and on
                   the channel the panel uses, and publishes nothing at all.
                   The UTXO index starts on, because wallets and explorers ask
                   the node for exactly that; it is a checkbox under Indexes &
                   flags if you want it off.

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

  Everything lives in ${STACK_DIR}
  Remove it all with:
      ${UNINSTALL_CMD}

SUMMARY
printf '%s─────────────────────────────────────────────────%s\n\n' "$DIM" "$R"

say "First lines from the control panel"
sleep 3
$DOCKER_SUDO docker logs --tail 25 kaspa-node-manager 2>&1 || true
printf '\n%sFollow along with:%s docker logs -f kaspa-node-manager\n' "$DIM" "$R"
printf '%sAnd the node, once you have started it:%s docker logs -f kaspa-node-kaspad\n\n' "$DIM" "$R"

# ------------------------------------------------------------------- open ---
#
# The last thing, and the one thing anybody wants after all of that: the panel,
# open. Offered rather than done, because an installer that seizes the browser
# on a machine somebody is working on is a rude thing to be.

# Which command opens a URL here, or nothing when this machine has no browser
# to open one with -- a server over SSH, a container, a CI runner.
browser_opener() {
    if [ "$(uname -s)" = "Darwin" ] && command -v open >/dev/null 2>&1; then
        printf 'open\n'
        return 0
    fi
    # WSL reaches a browser on the Windows side, where there is no DISPLAY to
    # look for, so it is checked before the desktop test rather than after.
    if command -v wslview >/dev/null 2>&1; then
        printf 'wslview\n'
        return 0
    fi
    if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
        printf 'xdg-open\n'
        return 0
    fi
    return 1
}

offer_to_open_panel() {
    [ "$ASSUME_YES" = "1" ] && return 0
    # Read from the terminal, never from stdin: this script is usually running
    # as `curl … | bash`, where stdin is the rest of the script and a `read`
    # would eat it.
    #
    # Opened rather than tested for existence. /dev/tty is a file on plenty of
    # machines that have no controlling terminal behind it -- a detached build,
    # a container, a CI runner -- where it exists, passes -e, and then fails on
    # the first write. Under `set -e` that ends the install on its last line,
    # after everything has already succeeded.
    { : > /dev/tty; } 2>/dev/null || return 0

    local opener
    opener="$(browser_opener)" || return 0

    local url="http://localhost:$GUI_PORT"
    printf '\n  %sPress Enter to open the panel%s at %s%s%s, or Ctrl-C to leave it. ' \
        "$B" "$R" "$B" "$url" "$R" > /dev/tty
    read -r _ < /dev/tty || return 0

    if "$opener" "$url" >/dev/null 2>&1; then
        printf '\n'
        ok "Opened $url"
    else
        printf '\n'
        warn "Could not open a browser. The panel is at $url"
    fi
}

offer_to_open_panel

}

main
