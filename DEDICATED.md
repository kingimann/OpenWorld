# Hosting a dedicated OpenWorld server

A dedicated server is the OpenWorld server running on its own on a machine you
control: a VPS (DigitalOcean, Hetzner, Vultr, Linode, AWS, Oracle…), a home
server or a spare PC. Nobody has to play on that machine. It shows up in
everyone's in-game server list as a player-hosted server, players connect to it
directly, and you look after it from a **web dashboard**.

Players find it in the list, or type its address (for example
`203.0.113.5` or `play.example.com:10000`) into the **Code / IP** box of the
in-game server list. That also reaches a server hidden from the list
(`HOST_LISTED=0`).

What you need: a machine with 1 CPU and 512 MB–1 GB of memory is plenty for a
few dozen players, a public IP address, and one open TCP port (10000 by
default). You also need an OpenWorld account to own the server.

## Download (no Node.js, no game)

The server comes as a standalone program on the
[releases page](https://github.com/kingimann/openworld/releases) (look for
**OpenWorld dedicated server**, tags `server-v…`):

- **Windows**: `openworld-server-<version>-windows-x64.zip`. Unzip it and run
  **OpenWorld Server.exe**. It runs in the background with an icon next to the
  clock, starts with Windows (turn that off in the icon's menu) and opens the
  dashboard signed in. Right-click the icon for the dashboard, the log, the data
  folder, restart, start with Windows and quit. Settings and saves:
  `%LOCALAPPDATA%\OpenWorld Server` (put a different port in `port.txt` there).
- **Linux**: `openworld-server-<version>-linux-x64.tar.gz`, with the
  `openworld-server` program, `install.sh` and a README. Run `./openworld-server`
  directly, or install it as a service (below).

The public address is found by itself when you don't set one, so a server
started with no setup still shows up in the list; set the name and your username
as owner in the dashboard.

## Linux VPS, one command

On any x64 Linux server with systemd, as root:

```sh
curl -fsSL https://raw.githubusercontent.com/kingimann/openworld/main/deploy/install.sh | sudo bash
```

(or `sudo ./install.sh` from the unpacked download). It asks for the server
name, your OpenWorld username and the public address (it guesses your IP),
installs the standalone program as the `openworld` service (starts on boot,
restarts if it stops), opens the port in the firewall and prints the
**dashboard address and key**. Nothing else is installed. `SOURCE=1` runs it
from source with Node.js instead.

- Logs: `journalctl -u openworld -f`
- Update: run the same command again (your settings and saves stay)
- Files: the program in `/opt/openworld`, settings and saves in `/var/lib/openworld`,
  start-up settings in `/etc/openworld/openworld.env`

If your provider has its own firewall (AWS security groups, Oracle Cloud,
Google Cloud…), open TCP 10000 there too.

## Docker

```sh
git clone https://github.com/kingimann/openworld && cd openworld
# edit docker-compose.yml: HOST_NAME, HOST_OWNER and PUBLIC_URL (ws://<your IP>:10000/ws)
docker compose up -d
docker compose logs openworld | grep "Dashboard key"
```

Settings and saves live in the `openworld-data` volume.

## Windows PC from source

Without the download: double-click `host-server.bat` in a copy of this repository (needs [Node.js](https://nodejs.org) 20+). It
asks a few questions and starts the server; forward the port on your router.
Restarting from the dashboard starts it again automatically.

## The dashboard

Open `http://<your server>:10000/admin` and enter the key. The key is printed
when the server starts and kept in `data/admin-token` (`/var/lib/openworld/admin-token`
on a VPS). Set `ADMIN_TOKEN` to choose your own.

- **Overview**: players, uptime, memory, CPU, whether the server list accepted
  your server (and why not, if it didn't), worlds, and a message to everyone.
- **Players**: who is on, ping, position, time online; message, kick or ban them.
- **Console**: the server's live log; save now; restart.
- **Settings**: name, password, most players, PvP, show in the server list,
  message of the day, owner, map (City, Green flats, Voxel land), region, public address, whether everyone may use
  Create mode or build bases, idle time. Most apply at once; the ones marked
  *restart* apply after a restart.
- **World**: time of day, weather and day length; download a backup of
  everything built in the world, and restore one.
- **Bans**: everyone banned, unban, and ban an account that is offline.

Settings saved in the dashboard go to `server.json` in the data folder and win
over the environment variables, so they survive restarts and updates.

### Keeping the dashboard private

The dashboard is on the same port as the game, protected by the key (ten
wrong keys lock an address out for ten minutes). To keep it off the internet
entirely, set `ADMIN_PORT=10001`: it then only answers on the machine itself
(`ADMIN_HOST`, default `127.0.0.1`), and you open it through an SSH tunnel:

```sh
ssh -L 10001:127.0.0.1:10001 you@your-server   # then open http://localhost:10001/admin
```

For HTTPS, put the server behind Caddy or nginx (they proxy WebSockets too)
and use `wss://your-domain/ws` as the public address.

## Settings reference

| Variable | What it does |
| --- | --- |
| `HOST_NAME` | Server name in the list (3–32 letters or numbers) |
| `HOST_OWNER` | Your OpenWorld username: you can do everything in game |
| `PUBLIC_URL` | Address players connect to, `ws://<public IP>:10000/ws` (or `wss://…`) |
| `HOST_PASSWORD` | Password to join (empty: none) |
| `HOST_MAX` | Most players (2 up to `ROOM_LIMIT`, 24) |
| `HOST_PVP` | `1`: players can hurt each other |
| `HOST_DROPS` | Items dropped on the ground: `expire` (default, gone after `HOST_DROP_MINUTES`), `save` (kept, even across restarts) or `destroy` (destroyed when dropped). Dashboard: Settings, live |
| `HOST_DROP_MINUTES` | Minutes before dropped items disappear (1-1440, default 30) |
| `HOST_LISTED` | `0`: not in the server list (players join by typing the address) |
| `HOST_REGION` | Short tag shown in the list (EU, US East…) |
| `HOST_MAP` | `city` (default), `flat` (green flats) or `voxel` (voxel land); applies after a restart |
| `HOST_MOTD` | Message shown to players when they join |
| `SCRIPTS_OFFICIAL` | `all`: everyone may use Create mode (default: only you and staff) |
| `BUILD_OFFICIAL` | `staff`: only you and staff build bases (default `all`) |
| `HOST_TEMPLATE` | A published server template to run |
| `PORT` | Port (default 10000) |
| `DATA_DIR` | Where settings and saves go (default `./data`) |
| `ADMIN_TOKEN` | Dashboard key (default: made on the first start) |
| `ADMIN_PORT`, `ADMIN_HOST` | Put the dashboard on its own port, on this machine only |
| `MASTER_URL`, `SUPABASE_URL`, `SUPABASE_KEY` | The main server list and sign-in (public values, already filled in) |

Builds, world edits, permissions and bans are saved to `DATA_DIR/worlds/`
every few seconds. Players' inventories and positions are saved to their
OpenWorld accounts, the same as on the official server.

### Scripts

The dashboard's API takes the key as `authorization: Bearer <key>`, so you can
script it. Changes also need the header `x-dashboard: 1`:

```sh
curl -H "authorization: Bearer $KEY" http://localhost:10000/admin/api/status
curl -X POST -H "authorization: Bearer $KEY" -H "x-dashboard: 1" -H "content-type: application/json" \
     -d '{"text":"Restarting in 5 minutes"}' http://localhost:10000/admin/api/say
```

Calls: `GET status | players | logs?after=n | bans | backup`, `POST kick {id | user, ban, minutes, reason}`,
`unban {user}`, `say {text, to}`, `settings {...}`, `sky {time, weather, lock, dayMinutes}`, `save`,
`restart`, `restore {items}`.

## Building and publishing the download

`node standalone/build.mjs --version 1.0.1` builds both downloads into
`standalone/dist/` (Node single executable applications: the bundled server
with Node built in; the Windows tray app is .NET Framework 4.8, built with the
.NET SDK, which works on Linux too). Pushing a tag `server-v1.0.1` runs
`.github/workflows/server-release.yml`, which builds both downloads and makes a
**draft** release; publish it on the releases page. Pull requests that touch
the server build them too and keep them as workflow artifacts for testing.
Server releases are never marked *latest*, because the game's updater reads
`releases/latest/download/manifest.json`. The tray app shows *Update
available* when a newer `server-v…` release exists.
