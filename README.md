# Kaspa Quick Start

One command installs Docker (if needed), runs a Kaspa node with the right
arguments, and gives you a web control panel to manage it: node settings,
domains, HTTPS and updates.

A new install starts with the UTXO index on and everything else switched off:
the installer brings up the panel on its own, and you decide which listeners to
bind and which ports to publish before you press Start. **To go public, switch
on the ports you want in the panel and open them on your router.**
A stratum bridge is included, so miners and ASICs can point straight at your
node, with a dashboard for hashrate, workers and blocks found. The
[K-Digital-Freedom-Indexer](https://github.com/KaspaSilver/K-Digital-Freedom-Indexer), K Nextcloud and
[KaChat Bot](https://github.com/KaspaSilver/KaChat-Bot), which tells your phone when this
node finds a block, can be switched on from the same panel, each tracking its own source.

This repository is packaging only. The node itself is stock
[kaspad](https://github.com/kaspanet/rusty-kaspa). The panel builds its image
from the official release archive when you install the node there, and its
update button tracks releases in that same repository.

---

## Install

One line in a terminal. It installs Docker if needed, fetches the stack, and
builds and starts the control panel. That is all it installs: the node and
everything else are installed from the panel.

### Linux / macOS

```bash
curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.ps1 | iex
```

When it finishes it prints the panel URL, `http://localhost:8420`. The first
time you open it, it asks you to choose a password. It is bound to `127.0.0.1`,
so only this machine can open it.

On Docker Desktop (macOS and Windows, and Docker Desktop for Linux) that first
screen also asks for a one-time setup code. Containers reach the panel the same
way your browser does there, so the code is what proves the password comes from
you: the panel writes it to `conf/first-password-code` in the install folder
(`~/.kaspa-node`, or `%USERPROFILE%\.kaspa-node` on Windows) when you open it, and
the installer's summary names the file. Open it, copy the code, and the file is
deleted once the password is set.
See [Opening the panel to other machines](#opening-the-panel-to-other-machines)
if you want to reach it from elsewhere.

On Linux the installer also sets `"userland-proxy": false` in
`/etc/docker/daemon.json`, so the node sees its peers' real addresses, and
restarts Docker to apply it. That restart stops every running container, so if
containers other than Kaspa Quick Start's are running it asks first, and only a
typed yes counts. Run without a terminal or with `--yes`, it leaves Docker alone
and prints the two steps to do yourself; `--restart-docker` has it restart
Docker anyway.

The node itself is not running at that point, and that is deliberate. Syncing
the chain costs hours and tens of gigabytes, and publishing a port is a
decision about your network, so neither happens until you make it. Open the
panel, go to **Kaspad, Ports**, switch on what you want, then press **Start**.
Until then the node listens on P2P and on the wRPC-JSON channel the panel
speaks, and publishes nothing at all.

The one thing that does start on is the UTXO index, under **Indexes & flags**.
It is what wallets and explorers ask a node for, and building it later costs
more than having it from the beginning, so it is a checkbox you can clear rather
than a default you have to find.

### Panel updates

Every six hours the panel asks GitHub whether a newer version of itself is out, and when one
is, a banner across the top of every page says so. **See the update** opens **Global
settings, Updates**, where **Update the panel** installs it. **Not now** hides the banner
until the next version. The check can be switched off in that same place.

Only the panel checks on its own. The node, the indexer and the apps are checked when you
press their **Check** buttons.

### Experimental apps, and getting back to main

New apps are tested on their own branch before they reach everyone. **System, Experimental**
lists them; **Try it** rebuilds the panel from that branch (the regular panel plus the app),
and the sidebar badge shows the branch while you are on it. Your node, apps and data keep
running either way. To return to the regular panel:

1. **System, Experimental, Back to main.** It offers to uninstall the apps only that branch
   can run, then rebuilds the panel from `main`.
2. Or **Global settings, Update panel** with the branch set to `main`.
3. If the panel itself will not open, re-run the installer. It rebuilds the panel from `main`
   and keeps your settings, `.env` and data:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.sh | bash
   ```
   On Windows, the `irm ... | iex` line above does the same.

A branch that fails to build changes nothing: the panel you had keeps running.

### Uninstall

Same two dialects as the install above: Linux and macOS run shell scripts,
Windows runs PowerShell. There is no single line that both understand.

**Linux / macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.sh | bash
```

**Windows (PowerShell)**

```powershell
irm https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.ps1 | iex
```

Both do exactly the same thing and take the same options. By default this is a
**true uninstall — nothing from the install is left behind**: the containers, the
built images, the network, every data volume (including the synced blockchain),
and the install directory are all removed. A later reinstall starts clean and
re-syncs the chain from scratch (that takes hours).

If you'd rather a reinstall be **instant**, add `--keep-data` (Linux/macOS) or
`-KeepData` (Windows) — it keeps the synced chain, the app data and the install
directory, so a reinstall re-adopts them and your node is already synced:

```bash
curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/uninstall.sh | bash -s -- --keep-data
```

The installer also leaves a copy of both scripts in the install directory, so
you never need the URL twice. Run from there, the copy removes the install it
sits in, wherever that is:

```bash
bash ~/.kaspa-node/uninstall.sh
```

Images the stack pulled (Postgres, nginx, Nextcloud and the others) are removed
only when no other project's container uses them; `--keep-base-images`
(`-KeepBaseImages`) keeps them all. Docker's build cache is left alone, because
Docker cannot tell this stack's cache from anyone else's. The uninstaller prints
the command that clears it for every project.

Docker itself is never removed. It is shared machine-wide, so uninstalling it
would destroy every unrelated container, image and volume too. If you want
Docker gone, remove it yourself afterwards.

---

## Working on this repo

Generated state (`conf/`, issued certificates, `.env`) belongs to a running
stack, not to a checkout, and `.gitignore` keeps it out. That only covers files
nobody asked for, so there is also a hook that refuses a commit carrying a
private key, an environment file, or a credential pasted into a tracked file.
Turn it on once per clone:

```bash
git config core.hooksPath .githooks
```

It reads only the lines a commit adds, and `git commit --no-verify` gets past it
when that is genuinely what you want.

### Editing the panel against a running stack

The installer copies this repo into `~/.kaspa-node` and bakes the panel's files
into an image, so there are three copies of every file and the browser sees the
third. `dev.sh` collapses that:

```bash
./dev.sh watch
```

It mounts this working copy over the image's files and then restarts the panel
on every change under `manager/`. The open browser tab notices the restart on
its next status poll and reloads itself, so an edit reaches the screen without
touching either the terminal or the browser. It waits for a quiet moment first:
a reload never interrupts a focused field or an open dialog, it just happens on
the following poll. A tab in a background window polls on the browser's own
throttled schedule, which can be up to a minute.

`./dev.sh link` is the same mount without the watching, `./dev.sh unlink`
restores the image's own files, and `./dev.sh status` says which copy is live.
Nothing outside `manager/` is mounted, so changes to `docker-compose.yml`,
`kaspad/` or the installers still need `./dev.sh sync`.

## Ports

| Port    | What                | Open it to…                             |
| ------- | ------------------- | --------------------------------------- |
| `16111` | P2P                 | be a public node. The only one that is required |
| `16110` | gRPC RPC            | let wallets and tools reach your node    |
| `17110` | wRPC Borsh          | serve Rusty/KDX style clients            |
| `18110` | wRPC JSON           | serve browser / JSON clients (the panel already uses it internally) |
| `5555`  | stratum             | only if you mine, and only for miners outside this machine |
| `3080`  | Posts REST API     | only if K or another client connects from outside this machine |
| `8420`  | control panel       | bound to `127.0.0.1`, so do not forward it. To reach it from outside, publish it under Tunnel & domains |

Nothing here is ever forwarded for a web address. Names on your own domain go
through the Cloudflare Tunnel (below), which opens no port at all.

Testnet-10 uses `16211 / 16210 / 17210 / 18210`; the panel switches them for you.

A fresh install binds only P2P and the wRPC-JSON channel the panel speaks, and
publishes nothing at all. Each row carries two independent switches, and both
matter:

* **On** binds the listener inside the stack. It is what the stratum bridge
  (gRPC) and the K-Digital-Freedom-Indexer (wRPC Borsh) need over the internal network, and
  both tell you which one is missing when you switch them on.
* **Public** maps it to a host port, which is the line between private and
  public.

A new install also publishes on `127.0.0.1`, so a port switched on by mistake is
still reachable from this machine only. **Publish on**, under the table, is what
lets the rest of the network in.

Changing either while the node is stopped simply saves it. Nothing in the panel
starts a node you have switched off: settings, updates and port changes all wait
for you to press Start.

---

## What the panel does

**Dashboard.** Sync progress, block/header counts, DAA score, mempool, peers,
disk usage, start/stop/restart, and a per-port reachability test. Inbound peer
count is used as the real answer to "is my P2P port actually open?", because
nobody can dial in if it is closed.

**Node settings.** Every kaspad argument worth exposing as a toggle: network,
which RPC listeners bind and which get published, archival mode, unsafe RPC,
UPnP, DNS seeding, log level, peer and RPC client limits, RAM scale, retention
period, external IP, user-agent comment, explicit peers, plus a free-form field
for anything else. It shows the exact command line before you apply it.

Two settings need kaspad v2.3.0 or newer, and stay greyed out on an older node:

- **Covenant index** (`--covenant-index`) also indexes UTXOs by covenant ID, for
  apps that look covenant outputs up. It needs the UTXO index.
- **Database disk mode** (`--rocksdb-preset`): Default for an SSD, Hard disk for
  a spinning disk (archival nodes above all), or Fewer disk writes for a pruned
  node on a slow disk or an SD card, which uses about 2 GB more RAM. Hard disk
  works from v1.1.0.

`--appdir` and `--yes` are added by the container entrypoint and cannot be
switched off. `--utxoindex` is added there too, following the UTXO index setting.

**Tunnel and domains.** Your node and apps on a domain you own, like
`node.yourdomain.com`, through a Cloudflare Tunnel. A small connector
(`cloudflared`) dials out to Cloudflare and visitors come back in through it,
so nothing is opened on this machine or forwarded on your router, your home
address stays out of DNS, and Cloudflare serves HTTPS: there is no certificate
to renew. It works behind a provider that never gave your connection an
address of its own. Owning the domain is the point: a free dynamic-DNS name
pointed at a forwarded port is the setup this replaces, and the less safe one.

You need a domain on a Cloudflare account (the free plan is enough) and one
Cloudflare API token. Switch on **Network → Tunnel & domains**, then:

1. Make the API token. The tab's **Setup API token** guide walks Cloudflare's
   form field by field: three permissions (Account · Cloudflare Tunnel · Edit,
   Zone · DNS · Edit, Zone · Zone · Read) on your domain.
2. Paste it on **Overview** and press **Connect**. The panel finds or makes the
   tunnel, starts the connector, and keeps the token in
   `conf/cloudflare/`, readable by you alone.
3. Press **Set up** on anything under Public addresses and give it a name, like
   `node` on your domain. The panel adds the DNS record and the route, switches
   on whatever the service needs, and writes the proxy configuration.

The panel never replaces a DNS record it did not make: a name already pointing
somewhere else is somebody's website, mail or verification record, so it stops
and says what is there. Names are one level deep (`node.example.com`), because
Cloudflare's free certificate covers nothing deeper. **Disconnect** takes every
name off and removes their records; your names stay listed, and connecting
again puts them back.

Behind the tunnel, nginx decides what each name serves, the way you would
otherwise hand-write it:

- the node's wRPC (websockets included), the K-Digital-Freedom-Indexer with its chat and
  push routes, the apps, the panel itself, or any other machine on your network
- several services on one name, each on its own path
- optional username/password, IP allow-lists and per-IP rate limits

Tunnel traffic arrives on the proxy's port 8081, which is never published to
the host. nginx takes each visitor's real address from Cloudflare only for
requests from the tunnel connector, which reaches it over a small network of
its own (`kaspa-node-tunnel`, 10.213.47.0/28 unless `KQS_TUNNEL_SUBNET` in
`.env` says otherwise).
Rate limits and allow-lists keep working per visitor. Uploads through
Cloudflare's free plan are capped at 100 MB each.

**Kaspa node gRPC (experimental)** is for apps that only speak gRPC, like K for
iPhone (`grpcs://your-name`). Cloudflare does not support gRPC on a tunnel's
public names, so it may not work, or may stop working. It needs a name of its
own. That name's route goes to a second nginx listener, 8443, which serves
HTTP/2 over TLS with a self-signed certificate the panel makes and the route
does not check, and passes it to kaspad's gRPC port. While a gRPC name exists,
the tunnel connector talks to Cloudflare over HTTP/2 instead of QUIC, and
switching that over restarts it. In Cloudflare, gRPC also has to be on for the
domain (Network, gRPC). Wallets and KDX should keep using wRPC Borsh.

Upgrading from a version that used DuckDNS: on its first start the panel
removes every DuckDNS name and the services on it, closes ports 80 and 443,
and drops the DuckDNS token. A tunnel you made by hand in the Cloudflare
dashboard keeps running, with its names; connecting an API token from the same
account takes it over. Remove the 80 and 443 forwarding rules from your router.

**Mining.** Switches on the stratum bridge that ships with rusty-kaspa, so
ASICs and miners can point at your own node instead of a pool:

- pool hashrate, active workers, blocks found and accepted shares at a glance
- per-worker table: hashrate, current VarDiff difficulty, shares, stale,
  invalid, blocks, session uptime and online/idle/offline state
- recent blocks your miners found, with blue score and hash
- as many stratum ports as you want, each with its own starting difficulty, so
  a big ASIC and a small home miner do not have to share one
- VarDiff tuning, extranonce size, coinbase tag
- the exact `stratum+tcp://` address to paste into each miner

It also shows the current block reward, when the next monthly reduction lands
and what it drops to, and what your hashrate would earn over 1, 6 and 12 months
with those reductions applied. Kaspa reduces the reward every month by
2^(-1/12), so twelve months compound to exactly half. Over a year that is
roughly 29% less than a flat reward would suggest, which is the point of showing
it. The emission table is generated from the node's own source rather than
transcribed, and the projection is arithmetic on current difficulty, not a
forecast: it says nothing about price and assumes difficulty holds.

Miners supply their own payout address as the stratum username
(`kaspa:YOUR_ADDRESS.WORKERNAME`), so there is no wallet key anywhere in this
stack. The bridge needs kaspad's gRPC listener enabled, though it does not have to
be published, and the panel says so if it is off.

The bridge container only exists while mining is on: it sits behind a compose
profile, so a normal node install never starts a stratum server.

**Mining** and the **K** group stay greyed out in the sidebar until the node is
running *and* synced. Both read live chain data, and a stratum server on a syncing
node hands miners stale work, and the indexer would index a chain that is not
there yet. The API refuses to enable them for the same reason, so the greying is
a courtesy rather than the actual rule. Nextcloud is never gated; it has nothing
to do with the chain.

**K-Digital-Freedom-Indexer.** Runs the [K-Digital-Freedom-Indexer](https://github.com/KaspaSilver/K-Digital-Freedom-Indexer)
and gives you the whole thing here: Overview, Posts, Broadcasts, Chats, Group
chats, Export / Import and Settings, built into this panel rather than framed
from somewhere else. The indexer is the engine and this is the interface to it,
so moderation, deny lists, channel purges, imports and every indexer setting are
all in the sidebar with everything else. Switch it on, pick a branch or tag, and
the panel builds it and keeps it running.

It reads the chain from the node already in this stack over wRPC Borsh, so there
is no second node and no second sync. Upstream's bundled kaspad, Portainer and
nginx-proxy-manager are not used, since this stack already provides all three
(publishing through the Cloudflare Tunnel). Its Postgres does run, as its
own container.

The first build compiles the indexer from Rust source and takes a while; follow
it under Logs → K-Digital-Freedom-Indexer.

**Push Service.** Push notifications for K, the all-in-one app (chats, groups,
Wallet, Posts, Public Chats rooms, Arcade and `.kachat` names), sent by the
indexer. It takes your own Firebase project and service account for Android and
your Apple Team ID, Key ID and `.p8` key for iPhone, and sends to K's
`com.kachat.app` alone. The indexer decides which pushes each phone gets, so
there is no per-app list here. Keys stay on this machine, readable by its owner
only.

**K-Desktop.** The K web client, served from this machine instead
of a website. Switch it on and open the address it gives you in a browser. It is
a browser app, so accounts and settings live in the browser you open it with,
and it talks to whichever node and indexer you point it at from inside the app.
It does not wait for this node to sync, because it does not have to.

**K Extension.** K's wallet for Chrome, Brave
and Edge (it doesn't support Firefox), built here from
[KaPay-Browser-Extension](https://github.com/KaspaSilver/KaPay-Browser-Extension)
so you can load it in developer mode. Nothing runs on this machine: Install
builds it, and its tab shows the folder to pick under **Load unpacked** (or a
zip to download for another computer), with Update and Rebuild for newer
commits on `main`.

**NFC Card.** Loads the open source
[KaChat-NFC](https://github.com/KaspaSilver/KaChat-NFC) software onto a J3R180
Java Card and secures its admin keys, so K can back up the seed phrase of
an account that has a passphrase to the card, behind a 6-digit PIN. The
passphrase is never saved to the card, so keep it and the seed phrase on paper
too. A small helper on your Mac or Windows computer reaches the reader, and the
page shows the one command that installs it. On a Linux server the reader can
plug into the server instead, and the helper runs there in a container while the
page is open. Both follow KaChat-NFC's latest release, so a new release there
needs no change here. The panel never asks for a PIN or a seed, and the card's
new admin key is shown once and never kept. Its **Updates** tab compares the
card software on the card with KaChat-NFC's main branch, and **Reset this card**
on Setup erases a card's backup and PIN and loads the card software fresh. The
**Helper** tab checks the helper against KaChat-NFC's releases and updates the
one on this server. None of this waits for a panel update.

**K Nextcloud.** A Nextcloud for K: the photo, video and voice messages K
sends as links, the encrypted contacts backup and the portfolio backup. Its page in the panel does everything, so
Nextcloud's own pages are never needed:

- **Connect apps**: the server address and username to paste into K, with
  copy buttons, and app passwords made (shown once) and revoked.
- **Shared media**: every link an account has made, with thumbnails, and Stop
  sharing, which K itself cannot do.
- **K folder**: every file K has backed up (contacts and
  portfolio backups, sent media), read live, each one downloadable, and
  deletable one at a time (for good, not to Nextcloud's trash).
- **Accounts**: one per person, each with its own space.

The first time its switch starts it, it sets itself up (previews for
photos, iPhone HEIC and video, public links, new accounts empty of
Nextcloud's sample files) and makes an account called
`kachat`. It has no port on the machine: publish it on a name of its own under
Tunnel & domains, and that name only lets through what K uses
(their files and share links). Nextcloud's web login and pages are not
on the internet. Its background jobs run from the panel every five minutes.

K-Desktop's live site (`https://desktop.kachat.app`) connects to it
straight from the browser, so the app password never passes through a server
K runs. For that, nginx sends CORS headers for exactly that origin, on
only what the site calls (WebDAV files, the login check, revoking the app
password, share links, thumbnails), and answers the preflight itself. Any
other origin gets no CORS headers, and credentials (cookies) are never
allowed: the site signs in with the app password alone.

It is the official `nextcloud:stable` image with ffmpeg added for video
thumbnails; updating checks what that tag points at now and rebuilds on it.
Ported from [Quick Start Home](https://github.com/Shudan10/Home)'s KaChat
Nextcloud. An install that had the earlier general-purpose Nextcloud keeps its
files and accounts.

Both apps have a **Check for updates** button. Neither publishes releases, so the
honest question is how far the branch you track has moved: the panel compares the
commit your running image was built from against the newest commit on that
branch, and rebuilds on request.

**Update node.** Checks `kaspanet/rusty-kaspa` for a newer release, shows the
release notes, and on confirmation rebuilds the kaspad image at that tag and
restarts the container. The chain data volume is untouched, so there is no
resync. Only the newest upstream release can be installed, and a failed build
rolls the pinned version back.

The first start on kaspad v2.3.0 (from any older release) rebuilds the UTXO
index, because its format changed. kaspad logs `Resyncing the utxoindex...`
and then nothing until it is done: no RPC, no peers, no progress of its own.
It can take an hour or more, and several on a slow disk. The dashboard shows it
as "Rebuilding the UTXO index" with how long it has run and how much it has
written. The rebuild only counts once it finishes, so stopping or restarting
the node part-way starts it over: the panel asks before you switch the node off,
and holds any node restart a settings change needs (including an External IP
change) until the rebuild is done, then applies it by itself.

---

## Layout

Everything lives in `~/.kaspa-node` (`%USERPROFILE%\.kaspa-node` on Windows):

```
docker-compose.yml     every service the panel can install
.env                   install settings + admin password hash (chmod 600)
conf/node.json         node settings from the panel
conf/kaspad.args       generated kaspad command line
conf/ports.yml         generated compose override for published ports
conf/proxies.json      proxy host definitions
conf/mining.json       mining settings from the panel
conf/bridge.yaml       generated stratum bridge config
conf/bridge-ports.yml  generated compose override for stratum ports
conf/apps.json         K-Digital-Freedom-Indexer / K Nextcloud settings from the panel
conf/apps-ports.yml    generated compose override for their ports
conf/*-build.json      which upstream commit each app image was built from
conf/cloudflare/       the tunnel: its tokens (0600) and which account it is on
proxy/conf.d/          generated nginx config
kaspad/ manager/       image build contexts
```

Chain data is a named Docker volume (`kaspa-node-data`), not a bind mount,
bind-mounting a RocksDB database into Docker Desktop is painfully slow.

### Services

| Service   | Image                        | Role |
| --------- | ---------------------------- | ---- |
| `kaspad`  | built from the release binary | the node |
| `manager` | Node 22, zero npm deps        | control panel + Docker control plane |
| `proxy`   | `nginx:1.27-alpine`           | what each public name serves (only when Tunnel & domains is on) |
| `cloudflared` | `cloudflare/cloudflared`  | the Cloudflare Tunnel: public names with no open port (only when Tunnel & domains is on and connected) |
| `bridge`  | built from the release binary | stratum server for miners (only when mining is on) |
| `kachat-app` + `kachat-db` | built from K-Digital-Freedom-Indexer | chat/posts indexer and its Postgres (only when KaChat is on) |
| `nextcloud` + db/redis | `nextcloud:stable` + ffmpeg | K Nextcloud: media links and backups for K (only when it is on) |
| `libretranslate` | `libretranslate/libretranslate` | translates posts for the indexer, offline (only when Translation is installed) |
| `kachat-bot` | built from [KaChat-Bot](https://github.com/KaspaSilver/KaChat-Bot) | messages your phone when this node finds a block (only when KaChat Bot is installed) |

Nothing here starts anything else. Installing the bridge does not start the
node, and no compose service declares a dependency on `kaspad` — the bridge and
the indexer retry their connection to it instead. Each service is started by
its own switch and by nothing else.

After a reboot or a power cut, docker brings back exactly what was running when
the machine went down: every container is `restart: unless-stopped`, so
anything you had stopped stays stopped. That relies on docker itself starting,
which is a setting outside this stack — so **the installer turns it on for you**:
on macOS and Windows it enables Docker Desktop's *Start Docker Desktop when you
sign in*, and on Linux it runs `systemctl enable docker`. It does this on every
install, including when Docker was already present, so a machine that comes back
from a power cut brings the panel and the node back on its own. (If the panel
page ever shows *Failed to fetch* right after a reboot, Docker Desktop simply
hasn't finished starting yet — give it a minute.)

On `linux/amd64` the kaspad image is built by downloading the official release
archive. Those binaries are static musl builds, so the image is a bare Alpine
plus one file and builds in seconds. There is no upstream `linux/arm64` asset,
so on arm64 the image compiles kaspad from source at the same tag instead. That
takes 30 to 60 minutes, and it is the panel that runs the build, with its log on
screen, when you press Install on Kaspad.

---

## Installer options

```
--dir <path>          install location (default ~/.kaspa-node): a new or empty folder, or an earlier install
--gui-port <port>     control panel port (default 8420)
--bind <address>      address the panel listens on (default 127.0.0.1)
--password <pass>     require a password to open the panel
--no-password         drop a password set by an earlier run (the panel then asks for a new one)
--version <vX.Y.Z>    install a specific kaspad release
--stack-repo <o/r>    repository to fetch the stack from (default KaspaSilver/Kaspa-Quick-Start)
--stack-ref <ref>     branch or tag of that repository (default main)
--yes                 no prompts
--restart-docker      restart Docker to apply the inbound-P2P setting even when other
                      containers are running (Linux; otherwise only a yes typed at a terminal does)
--skip-docker-install fail instead of installing Docker
```

PowerShell uses the same names as parameters: `-Dir`, `-GuiPort`, `-Password`,
`-StackRepo`, `-StackRef`, `-SkipDockerInstall` and the others. `--restart-docker`
has no Windows counterpart, since Docker Desktop manages that setting itself.

Re-running the installer is safe: it upgrades the stack files and keeps your
settings, chain data and existing password.

---

## Opening the panel to other machines

The panel drives the Docker socket, which is root on the host, so it always needs
a password. Until one is set it shows only its set-password screen, and that
screen accepts the first password only from the machine itself
(`http://localhost:8420` or the machine's own IP). Setting it does not open the
panel to the network. Logins are rate-limited: five wrong passwords lock that
client out for a minute.

The panel speaks plain HTTP. To reach it from elsewhere, prefer an SSH tunnel or a
proxy host (HTTPS) over a wider bind. If you do widen it (Global settings →
"Reachable from other machines", or the installer):

```bash
curl -fsSL https://raw.githubusercontent.com/KaspaSilver/Kaspa-Quick-Start/main/install.sh | bash -s -- --password 'something-long' --bind 0.0.0.0
```

Or keep it loopback-only and forward the port over SSH, which needs no open port
at all:

```bash
ssh -N -L 8420:127.0.0.1:8420 you@your-node
```

Two guard rails enforce this. The installer warns and asks for confirmation if
you widen `--bind` with no password set. And because nginx can reach the manager
over the internal Docker network regardless of what the panel is bound to, the
panel refuses to create a proxy host pointing at itself unless either an admin
password is set or that host has its own basic auth.

The panel also answers only to names it knows, so a web page that points its own
name at your machine (DNS rebinding) gets nowhere: `localhost` and this machine's
addresses, names with no dot or on a local suffix (`.local`, `.lan`, `.home`,
`.internal`, `.home.arpa`, `.ts.net`), the machine's own name, and the names you
publish under Tunnel & domains. Any other name gets *421: This panel does not
answer to that name*. To open it by another name, a dynamic DNS name for example,
add that name to `PANEL_HOSTS` in the `.env` file in the install folder (several
are separated by commas or spaces). It is read on every request, so no restart is
needed:

```bash
PANEL_HOSTS=mynode.duckdns.org
```

---

## Security notes

- The panel always needs a password and is bound to `127.0.0.1` by default. A
  password-less panel would be reachable from any web page through DNS rebinding,
  so until one is set it serves only the set-password screen.
- The manager container has access to the Docker socket, which is equivalent to
  root on the host. Treat the admin password accordingly.
- Values that end up in nginx config or on the kaspad command line are validated
  against strict patterns; anything that does not match is rejected rather than
  escaped.
- `--unsaferpc` exposes RPC calls that change node state. Leave it off unless
  you know you need it, and never combine it with a publicly published RPC port.
