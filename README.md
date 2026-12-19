# Courtyard multiplayer server

Deploy this folder to Render as a Blueprint (`render.yaml`). Set `SUPABASE_URL` and `SUPABASE_KEY` (publishable or anon key). The game connects to `wss://<your-service>.onrender.com/ws`. See `MULTIPLAYER.md` in the Unity project for the full setup.

The server runs the server list and every server (world) in memory: players sign in, browse the list, create or join servers (with optional passwords and unlisted codes), and return to the list when they leave.

- `npm test` runs local checks of the server list, servers, relay, online friends and parties, with guests and a stand-in for Supabase.
- `ALLOW_GUESTS=1 npm start` runs a local server without Supabase. Never enable it on Render.
- Guest play uses Supabase anonymous sign-in (turn on **Allow anonymous sign-ins** in Supabase). Tokens whose user has `is_anonymous` are guests (`guest.js`): they can list, join and play and join parties in the same server, but can't create servers, use friends or block. `lobby`, `welcome` and entities carry `guest: true`. `GUEST_LIMIT` (default 0 = no separate cap) caps guests online at once.
- `OFFICIAL_SERVERS` (default `Courtyard`) lists always-running servers, comma-separated.
- `ROOM_LIMIT` (default 24) caps players per server. `SERVER_LIMIT` (default 100) caps servers running at once.
- `EMPTY_MINUTES` (default 5) is how long an empty player server waits before closing.
- `PARTY_LIMIT` (default 4) caps players per party. Servers and parties live in memory, so a restart ends player servers and parties.
- `SUPABASE_SECRET` (optional, Render only): a Supabase secret key. `POST /auth/login` uses it to look up the email for a username with `public.login_email`. Never put it in the game. Without it, only email sign-in works.
- `GET /confirmed` is where Supabase email links land. Set Supabase **Site URL** to `https://<service>.onrender.com/confirmed` and add `https://<service>.onrender.com/**` to its Redirect URLs.
- `REJOIN_GRACE_MS` (default 60000) keeps a dropped player's body so a reconnect comes back as the same entity. `SPAWN_POINTS` (`x,y,z,h;...`) and `SERVER_SPAWNS` (JSON keyed by server id) set where players appear. See "Spawning and identity" in `MULTIPLAYER.md`.
- Friends need `Supabase/friends.sql` (in the Unity project) to have been run in the Supabase SQL editor.
- `MIN_CLIENT` (default 0) is the oldest game build allowed online. `UPDATE_MANIFEST` (optional) is the game's published update list (`https://github.com/kingimann/openworld/releases/latest/download/manifest.json`); the server re-reads it every 5 minutes and also refuses builds below its `minBuild`, so publishing a required update needs no server change. Too-old games get `{t:"error", update:true, minClient, latest}` and open their updater. `GET /version` reports `{minClient, latest, version}`. Game releases are the `game-<build>` releases on this repository; never delete old ones (newer updates link to their files). See `UPDATES.md` in the Unity project.

## Lobbies, matchmaking, play and anti-cheat

- **Lobbies.** `create` takes `access`: `public` (listed), `private` (code or password) or `invite` (only invited players, the owner and staff). `server_invite {to}` invites a friend, party member or anyone (owner/staff) for 10 minutes and skips the password. Owners and admins change `access`, `pvp`, name, password and size with `server_settings`.
- **Matchmaking.** `match` (or the older `quick`) puts the player, with their party, into the fullest public server that has room for everyone, or starts a new one once `MATCH_SIZE` (default 1) players are waiting; `match_cancel` leaves the queue. Replies are `{t:"match", state:"found"|"waiting"|"cancelled"}`.
- **In a server (`play.js`).** Chat (server, party, whisper; `/report`, `/mute` for moderators; staff commands `staff_tp` and `staff_heal` for moderators and `staff_give` for admins; `CHAT_FILTER` = comma-separated words to mask), shared ground items and chests (first taker wins), the dropped hatchet, health, PvP hits (off unless the server has `pvp`), ping, AFK removal after `AFK_MINUTES` (default 20), and saved progress (`Supabase/gameplay.sql`, saved on leave, every 3 minutes and before a restart).
- **Combat (`play.js`).** PvP is server-authoritative. The game sends `hit {id, k}` (k: 0 punch, 1 kick, 2 hatchet) when its blow reaches another player; the server refuses it unless the server has `pvp`, both players are up, the hitter is within `HIT_RANGE` + 1 m and 450 ms have passed (anti-cheat reach/rate otherwise). It subtracts `HIT_DAMAGE` (8, 12, 25) from the health it keeps, sends the victim `hurt {by, name, dmg, k, hp}`, everyone else `hp {id, hp}`, and at zero everyone `downed {id, name, by, byName}` (a fall or starvation within 10 s of a hit credits the hitter). Health reports from the game (`hp`) are taken when they drop; rises come out of a heal budget (50, refilling 1 per second) and anything above it is corrected with `hp_fix {hp}`. A respawn after a knockout resets health to 100. Changing `pvp` broadcasts `pvp {pvp}`.
- **Weapons (`weapons.js`).** Blades, bars, the recurve bow and the firearms from the game's weapon slots, with the server deciding every point of damage. `arm {w, aim}` says which weapon (ODHash id, `""` for none) is drawn; the server checks it against its table, remembers it and relays `arm {id, w, aim}` (arriving players get `arms {list}`). `shot {w, x, y, z, dx, dy, dz}` is one trigger pull: it must be the drawn ranged weapon, no sooner than 70% of the weapon's interval after the last shot and no more than the interval allows over 2 s (anti-cheat `rate`), and is relayed as `shot {id, w, ...}`. Weapon hits are `hit {id, k, w, n}` with k 10 (melee weapon) or 11 (shot) and n pellets: besides the usual PvP and protection rules the weapon must be drawn, a melee weapon keeps its swing time and reach (+1.5 m), a shot needs a shot with that weapon in the last 2.5 s with pellets left and the target within the weapon's range (+3 m). Damage comes from the table (machete 30, crowbar 24, ash bat 18, bow 34, pistol 16, carbine 14, shotgun 7 a pellet falling to 40% from 8 m to its range, at most 60 a hit) and the victim's `hurt` carries `w`. Hits with an undrawn weapon, without a shot or with too many pellets count as anti-cheat `weapon` (3 points). Ammo and weapons (InventoryModel ids 17-27) are ordinary ground items, chest contents and saved items; the hatchet (16) is still per-player gear.
- **Death and respawn (`play.js`, `server.js`).** When a player dies the game sends `bag_drop {ref, x, y, z, items}`; the server keeps only stacks its item ledger allows, names it "Name's bag" and broadcasts `bag {b, rev, x, y, z, name, items, by, ref}` (joining players get `bags` in `world`). Taking from or adding to a bag is `bag_set {b, rev, items}` (same rev and ledger rules as chests); an empty bag or one older than `BAG_MINUTES` (10) goes with `bag_gone {b}`, at most 60 per server. `bed {x, y, z, h}` places the player's one sleeping bag in that server (`remove: true` takes it away), answered with `bed {bed}`. `respawn {at}` takes `spawn`, `bed` or `party` (next to a party member who is up), falls back to a spawn point, waits until 4 s after a knockout, and gives 8 s of protection: `shield {id, s}` (hits on a protected player are refused; attacking ends it, `s: 0`).
- **Restarts.** On SIGTERM the server tells everyone `{t:"restart"}`, saves progress and exits after 3 seconds. Old game builds are refused; see `MIN_CLIENT` / `UPDATE_MANIFEST` above.
- **Anti-cheat (`anticheat.js`).** The server checks movement speed, teleports and flying, reach for pickups, chests and hits, attack and drop rates, message floods and unreadable messages, and keeps an item ledger so nobody can drop, store or save items they never had. Each finding adds points that decay over time; at `AC_WARN` (10) the player is warned, at `AC_KICK` (25) removed from the server, at `AC_BAN` (50) or after `AC_KICKS_TO_BAN` (3) kicks in 10 minutes banned for `AC_BAN_MINUTES` (60). Staff online get `ac_alert`; `ac_log` and `ac_pardon` are staff messages. Bans and the log go to Supabase via `system_ban` / `log_violation` when `SUPABASE_SECRET` is set. Tuning: `AC_ENABLED` (1), `AC_SPEED` (9 m/s), `AC_CLIMB` (7), `AC_FLY_HEIGHT` (6 m), `AC_FLY_SECONDS` (2.5), `AC_DECAY_SECONDS` (10), `AC_EXEMPT_RANK` (2 = admins and the owner are not checked), `AC_STARTER_ALLOWANCE` (12 of each item for the starting pack).
- **Player-hosted servers (`community.js`).** Anyone can run this server on their own machine with `host-server.bat` (or `MASTER_URL=https://<main server> PUBLIC_URL=wss://<their address>/ws HOST_NAME=... npm start`). It announces itself to the main server every 30 seconds and shows in the list as "Player-hosted"; the game connects to it directly. `HOST_OWNER` (username) owns it, `HOST_PASSWORD`, `HOST_PVP=1` and `HOST_REGION` are optional. The main server only lists hosts whose address answers `/health` with the matching key, refuses private addresses (unless `COMMUNITY_ALLOW_LOCAL=1`), caps them at `COMMUNITY_LIMIT` (200) and 3 per address, and drops them 90 seconds after the last announce.
- Saved progress and anti-cheat records need `Supabase/gameplay.sql` (run after `friends.sql`).

## Day, night and weather

Each server has its own clock and weather (`sky.js`), shared by everyone inside it. Nothing runs for empty servers; a server that fills again carries on where it was.

- `DAY_MINUTES` (default 48) real minutes make one game day (speed 30 game seconds per second).
- `START_HOUR` (default 9) is the hour official servers start at; player servers start at a random hour between 7 and 17.
- `START_WEATHER` (default `clear`): one of `clear`, `cloudy`, `rain`, `storm`, `fog`.
- `WEATHER_MIN` / `WEATHER_MAX` (default 8 / 20) real minutes between automatic weather changes, which follow a weighted table. Fog only starts between 3:00 and 10:00. `LIGHTNING_MIN` / `LIGHTNING_MAX` (default 6 / 22) seconds between strikes during a storm (for tests).

Messages:

- `{t:"sky", time, speed, weather, blend, locked, at}` goes to a player on joining, to the server on every change, and every 2 minutes as a drift correction. `time` is game seconds (0–86400) at the server's `at` (ms); `speed` is game seconds per real second (0 = frozen); the game blends to the new weather over `blend` seconds (45 for automatic changes, 8 for staff changes, 0 otherwise).
- `{t:"sky_flash", seed, dist}`: a lightning strike everyone in the server sees; `dist` 0.2 (close) to 1 (far).
- `{t:"sky_get"}` asks for the current `sky`.
- `{t:"sky_set", time?, speed?, dayMinutes?, weather?, lock?, server?}`: `time` in hours 0–24, `speed` 0–720, `dayMinutes` 1–1440 (`speed` wins), `lock: true` stops automatic weather changes. Staff (moderator and up) can set any server, by `server` id or the one they are in; a server's owner can set their own. Invalid fields are ignored; one change a second.

## Player-made scripts

`scripts.js` keeps the objects players place in each server (logic blocks, doors, plates, lamps, crates, signs, pillars, balls) and the node graphs attached to them. The game builds the graphs in its in-game editor (`Assets/Studio/Scripting`).

- Every graph is checked before it is shared: known node types only (`NODE_TYPES`, kept in step with `ScriptLibrary.cs`), at most 200 nodes, 400 links, 40 comments, 32 variables and 48 KB, clean text, links to real ports, Give item limited to plain supplies and at most 5.
- Building: anyone on a player server unless the owner limits it (`script_rules`); staff only on official servers unless `SCRIPTS_OFFICIAL=all`; never guests. Editing and removing: the object's owner, the server owner or staff. Objects must be placed near the player.
- Player events (interact, enter, exit, hit) are numbered and relayed to everyone in the server, so every game runs the same script with the same random numbers. Events a script doesn't listen for are dropped; each player is rate limited.
- Give item is granted only when the object's script has that exact node, at most 20 a minute per player and once every 2 s per node, and goes into the anti-cheat item ledger.
- Objects are kept in the shared placed-object store (`placed.js`), which base building uses too. With `SUPABASE_SECRET` set they are written to Supabase (run `Supabase/placed.sql` once) every few seconds and on shutdown, and come back after a restart: official servers by id, player servers when the same owner creates a server with the same name again. Without it they stay in memory while the server runs.
- Live state (doors, lamps, signs, colours, moved objects, script variables) is reported by the game of the player who has been in the server longest (`placed_state`) and sent to players who join later in `placed_world`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCRIPT_OBJECTS_PER_PLAYER` | 30 | Objects one player may have in a server (staff are exempt) |
| `SCRIPT_OBJECTS_PER_SERVER` | 200 | Objects in one server |
| `SCRIPTS_OFFICIAL` | `staff` | `all` lets every account build on official servers |
| `PLACED_FLUSH_MS` | 5000 | How often changed placed objects are written to Supabase |

## Progression

`progress.js` keeps each player's XP, level, skills, perks, lifetime stats and achievements. It never takes the game's word for anything: `send()` and `broadcast()` in `server.js` pass the messages listed in `TAPPED` to it, so XP follows what the server already accepted.

| Source | Message | XP |
| --- | --- | --- |
| Quests | `quest_reward` with `ok` (`quests.js`) | 75 + 25 per objective (up to 8), repeatable quests 40 |
| Combat | `hurt` (PvP blow), `downed` (PvP knockout), `npc_hp`, `npc_down` | 2, 40 (the same victim once per 10 min), 1, 20 (the same NPC once per 2 min) |
| Looting | `took` (not your own drop), `chest` (once per chest per server), `bag` (not your own, once per bag) | 1, 8, 6 |
| Driving | `veh` as the driver | 1 per 100 m |
| Building | `build_piece` for a new piece | 4 |

Each source has an hourly budget (quests 4000, combat 1500, looting 600, driving 600, building 800); stats keep counting past it. Levels need 100 XP, then 50 more for each level after (cap 60), and each level gives a perk point. The game asks with `progress_get`, `perk_buy {id}` and `perk_reset` (once an hour); the server sends `progress_defs` once, then `progress`, `xp`, `level_up`, `achievement` and `perk_refused`. Records are read and written with `SUPABASE_SECRET` through `progress_load` / `progress_save` (`Supabase/progression.sql`, run once): on sign-in, every 3 minutes, on leaving and before a restart. A player who reconnects within 10 minutes gets the copy in memory. Guests are never saved; without the secret key progress lasts until the player disconnects.

## Prefab instances

`prefabs.js` keeps the prefab instances players place from Create mode's Project window. The prefab itself lives in the player's account (`Supabase/assets.sql` in the Unity project, called by the game directly with the player's sign-in), so this module never sees it. An instance is one placed-store record, cat `prefab`: `kind` is the prefab's asset id, `label` its name, `x`..`sz` the pivot, and `data` lists its objects and what the prefab last gave each one (`v1|<version>|k,cat,id,px,py,pz,qx,qy,qz,qw,sx,sy,sz,hl,hp;...`). The objects themselves are ordinary scripted objects, models, UI signs or other modules' objects, each checked by its own module.

- `prefab_put {id, def, label, data, x, y, z, rx, ry, rz, sx, sy, sz}` adds or changes an instance; `prefab_remove {id}` removes it (its objects stay unless the game removes them too). The server sends `prefab_inst {inst}`, `prefab_gone {id}` and `prefab_error {msg, id}`; instances also come in `placed_world`.
- Placing follows the same rules as scripted objects (the "Everyone can build" switch, staff only on official servers, never guests) and must be near the player; changing or removing needs the instance's owner, the server owner or staff.
- Limits: 40 objects per instance, each within 200 m of the pivot, 7000 characters of data, `PREFABS_PER_PLAYER` (60) and `PREFABS_PER_SERVER` (250), `PREFAB_REACH` (30 m), 4 changes a second. `test-prefabs.js` checks them.

## Materials, paint and images

`materials.js` keeps the materials players put on placed objects from Create mode's Materials tab (`Assets/Studio/Materials` in the game). A material or procedural texture (noise, bricks, tiles, planks, stripes, gradient, checker) is a few dozen bytes of numbers that every game draws the same way, so nothing heavy is sent. Each object gets at most one "look": placed cat `look`, id `k` + the object's id, `kind` = the object's id, `data` = which material sits on which slot plus paint strokes and stamps.

- `look_set {target, data}` and `look_clear {target}` need the object's owner, the server owner or staff, and nobody else holding the object's edit lock. A refused change sends the player the look the server has (`look` or `look_gone`) so their game shows the truth.
- Every material, texture and stroke is decoded and checked byte for byte (the layouts are documented in `MaterialDef.cs` and `MaterialLook.cs`): 16 slots, 64 strokes, 1500 paint points, 12 000 characters per look. Looks whose object was removed are dropped.
- Images: PNG or JPEG only, at most 256 x 256 pixels (read from the file's own header) and 48 KB, uploaded in pieces (`img_upload {up, i, n, part}`, then `img_done {up, id, name}`), stored once per server as cat `tdef` (id `i` + 16 hex of the SHA-256). Adding images follows the building rules (never guests). Limits: `IMAGES_PER_PLAYER` (20), `IMAGES_PER_SERVER` (100), `IMAGE_BYTES_PER_SERVER` (2 500 000).
- Other modules can call `checkMaterial(buffer)` and `checkTexture(text)`, which return `{ ok: true, ... }` or `{ error }`. Tests: `node test-materials.js`.

## Community creations

`hub.js` serves the Community browser over HTTPS next to the socket, because creations are bigger than a socket message. The routes are `GET /hub/list`, `/hub/get/<id>`, `/hub/thumb/<id>`, `/hub/reports` (staff) and `POST /hub/publish`, `/hub/delete`, `/hub/like`, `/hub/report` and `/hub/moderate` (staff). The game sends the player's Supabase token as `authorization: Bearer`. Guests can browse and import only. Everything is stored with the secret key through the `hub_*` functions in `Supabase/community.sql`, so run that file once (after `friends.sql`). Without `SUPABASE_SECRET` the routes answer 503. The server checks each kind's payload (models against the model format, areas and templates for object counts and reach), PNG pictures up to 96 KB of text, one publish per 15 seconds per player and 120 requests a minute per address. SQL checks the hourly, daily and total limits, ranks and report thresholds again. A player server made with **Host a server** carries `template`/`templateName` in the list, and the owner's game builds it through the normal place messages. A player-hosted server can run a template with `HOST_TEMPLATE=<creation id>`. Tests: `node test-hub.js`.

## Game content ids (ODHash)

The game names its content (items, clothing, scenes, world cells and more) with ODHash ids: 64-bit xxHash64 values of a normalized name, sent as 16 lowercase hex characters in `h` fields. `odhash.js` computes the same hashes as the game and reads `odregistry.json`, which the Unity editor writes (Studio > ODHash > Rebuild Registry, or `ODHashBatch.Rebuild` in batch mode) with every networked entry, its aliases and its old integer id.

- Ground items, chests, bags and death bags accept `{h}`, `{id}` or both. A hash must be a known entry flagged Networked and ClientPlaceable, and must agree with `id` when both are sent; anything else is refused. Every item the server sends out carries both, so old and new games can share a server.
- Saves (`hi`, `hw`) may only name known networked items; an unknown hash is treated as a malformed message by the anti-cheat.
- `hello` carries `reg` (the game's registry hash) and `rc` (its content version). A game whose content version is below the minimum is sent the same "update required" error as an old build (code 4002). `/health` reports `content`.
- Hashes are identifiers, not security tokens: the server still checks ownership, reach and the item ledger.
- With no `odregistry.json` the server behaves as before (old integer ids only).

| Variable | Default | Meaning |
| --- | --- | --- |
| `ODHASH_REGISTRY` | `./odregistry.json` | Registry file written by the Unity editor |
| `ODHASH_MIN_CONTENT` | 0 | Lowest game content version accepted (the registry's own minimum also applies) |
