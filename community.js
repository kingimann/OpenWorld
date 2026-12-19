// Player-hosted servers.
//
// Anyone can run this same server on their own computer (see host-server.bat
// and README). With MASTER_URL set it becomes a "community" server: it runs one
// world named HOST_NAME, checks players' Supabase sign-ins itself, and tells the
// main server (the master) every 30 seconds that it is up. The master shows it
// in everyone's server list with its address; the game connects to it directly.
//
// The master only lists a community server after fetching its /health page
// and seeing the id that matches the secret key it announced with, so nobody
// can list someone else's address or take over another listing.
import crypto from "node:crypto";
import net from "node:net";

const MASTER_URL = (process.env.MASTER_URL || "").replace(/\/+$/, "");
// These can change while the server runs (the dashboard, admin.js), so they are read each time.
// No PUBLIC_URL: the host's public IP is looked up once at start (detectAddress) so a
// server launched with no setup still lists itself; anything set in the dashboard wins.
let detected = "";
const PUBLIC_URL = () => process.env.PUBLIC_URL || detected;
const HOST_OWNER = () => (process.env.HOST_OWNER || "").toLowerCase();
const HOST_REGION = () => String(process.env.HOST_REGION || "").replace(/[^A-Za-z0-9 -]/g, "").slice(0, 16);
const LISTED = () => process.env.HOST_LISTED !== "0";   // "0": not in the server list (players can't find it there)
// A published server template (hub.js) this host runs. The list shows it, and
// the host owner's game offers to build it in the empty world.
const HOST_TEMPLATE = /^c[0-9a-f]{12}$/.test(process.env.HOST_TEMPLATE || "") ? process.env.HOST_TEMPLATE : "";
const cleanTemplateName = (v) => String(v || "").replace(/[^A-Za-z0-9 _'!?.,&()#-]/g, "").replace(/\s+/g, " ").trim().slice(0, 48);
const ALLOW_LOCAL = process.env.COMMUNITY_ALLOW_LOCAL === "1";   // tests only
const LIST_MS = 90_000;        // a listing disappears 90 s after its last announce
const PER_ADDRESS = 3;         // listings one internet address may have
const COMMUNITY_LIMIT = Number(process.env.COMMUNITY_LIMIT) || 200;

const idOf = (key) => crypto.createHash("sha256").update("community:" + key).digest("hex").slice(0, 16);

function privateHost(host) {
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(host)) return host === "::1" || /^f[cd]/i.test(host) || /^fe80/i.test(host) || host === "::";
  return false;
}

function readBody(req, limit = 2048) {
  return new Promise((ok) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > limit) { req.destroy(); ok(null); } });
    req.on("end", () => { try { ok(JSON.parse(raw || "{}")); } catch { ok(null); } });
    req.on("error", () => ok(null));
  });
}

export function createCommunity({ servers, byUser, rank, notice, cleanTitle, info, roomLimit, protocol }) {
  const hosting = !!MASTER_URL;
  const key = crypto.randomBytes(24).toString("hex");   // this host's secret for its listing
  const listings = new Map();   // id -> { id, key, name, url, players, max, locked, region, address, seen }
  const hidden = new Set();     // ids staff removed from the list until the master restarts
  let timer = null;

  // ---------------- Master: the list of community servers ----------------

  function list() {
    const now = Date.now();
    const out = [];
    for (const l of listings.values()) {
      if (now - l.seen > LIST_MS) { listings.delete(l.id); continue; }
      if (hidden.has(l.id)) continue;
      out.push({ id: "c-" + l.id, name: l.name, players: l.players, max: l.max, official: false, owner: "", ownerName: "Player-hosted",
                 locked: l.locked, listed: true, access: "public", pvp: l.pvp, map: l.map || "city", friends: 0, community: true, url: l.url, region: l.region,
                 template: l.template || "", templateName: l.templateName || "" });
    }
    return out.sort((a, b) => b.players - a.players || a.name.localeCompare(b.name));
  }

  async function announce(req, res) {
    const reply = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const m = await readBody(req);
    if (!m || typeof m.key !== "string" || m.key.length < 32 || m.key.length > 128) return reply(400, { error: "Bad announce." });
    const id = idOf(m.key);
    const address = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    if (req.url === "/community/remove") { if (listings.get(id)?.key === m.key) listings.delete(id); return reply(200, { ok: true }); }
    const name = cleanTitle(m.name);
    let url;
    try { url = new URL(String(m.url || "")); } catch { return reply(400, { error: "PUBLIC_URL must look like ws://your-address:10000/ws" }); }
    if (!name) return reply(400, { error: "HOST_NAME needs 3–32 letters or numbers." });
    if (!/^wss?:$/.test(url.protocol) || url.username || url.password) return reply(400, { error: "PUBLIC_URL must start with ws:// or wss://" });
    if (!ALLOW_LOCAL && privateHost(url.hostname.replace(/^\[|\]$/g, ""))) return reply(400, { error: "PUBLIC_URL must be your public internet address, not a home network one." });
    const existing = listings.get(id);
    if (existing && existing.key !== m.key) return reply(409, { error: "Listing taken." });
    if (!existing) {
      let fromAddress = 0;
      for (const l of listings.values()) if (l.address === address) fromAddress++;
      if (fromAddress >= PER_ADDRESS) return reply(429, { error: `One address can list ${PER_ADDRESS} servers.` });
      if (listings.size >= COMMUNITY_LIMIT) return reply(503, { error: "The community list is full right now." });
    } else if (Date.now() - existing.seen < 10_000) return reply(429, { error: "Announce every 30 seconds." });
    // Prove the address belongs to whoever announced: its /health must show our id.
    if (!existing || existing.url !== url.href) {
      const health = `${url.protocol === "wss:" ? "https:" : "http:"}//${url.host}/health`;
      try {
        const r = await fetch(health, { signal: AbortSignal.timeout(5000), redirect: "error" });
        const body = await r.json();
        if (body?.community !== id) return reply(400, { error: "The server at PUBLIC_URL did not answer as this host. Check port forwarding." });
      } catch {
        return reply(400, { error: `Could not reach ${health}. Forward the port on your router and allow it through the firewall.` });
      }
    }
    listings.set(id, { id, key: m.key, name, url: url.href, address, seen: Date.now(),
                       players: Math.max(0, Math.min(roomLimit, Number(m.players) | 0)), max: Math.max(2, Math.min(roomLimit, Number(m.max) | 0)),
                       locked: m.locked === true, pvp: m.pvp === true, map: ["city", "flat", "voxel"].includes(m.map) ? m.map : "city", region: String(m.region || "").replace(/[^A-Za-z0-9 -]/g, "").slice(0, 16),
                       template: /^c[0-9a-f]{12}$/.test(m.template || "") ? m.template : "", templateName: cleanTemplateName(m.templateName) });
    reply(200, { ok: true, id: "c-" + id, protocol });
  }

  function route(req, res) {
    if (req.method !== "POST" || (req.url !== "/community/announce" && req.url !== "/community/remove")) return false;
    if (hosting) { res.writeHead(404); res.end(); return true; }   // only the master keeps a list
    announce(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch {} });
    return true;
  }

  // Moderators can take a listing off the list (until the master restarts).
  function hide(client, rawId) {
    if (rank(client) < 1) return;
    const id = String(rawId || "").replace(/^c-/, "");
    if (!listings.has(id)) return notice(client.user, "That server is not listed.");
    hidden.add(id);
    notice(client.user, `Removed ${listings.get(id).name} from the list.`);
  }

  // ---------------- Host: tell the master we are up ----------------

  // What the dashboard shows about the listing.
  const listing = { state: hosting ? "starting" : "off", error: "", at: 0, id: "" };
  const setListing = (state, error = "") => Object.assign(listing, { state, error, at: Date.now() });

  async function beat() {
    const world = [...servers.values()].find((w) => w.official);
    if (!world) return;
    if (!LISTED()) {
      if (listing.state === "listed") remove();
      return setListing("unlisted");
    }
    if (!PUBLIC_URL()) return setListing("error", "Set the public address (PUBLIC_URL) so players can reach this server.");
    try {
      const r = await fetch(`${MASTER_URL}/community/announce`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ key, name: world.name, url: PUBLIC_URL(), players: world.players.size, max: world.max,
                               locked: !!world.secret, pvp: !!world.pvp, map: world.map || "city", region: HOST_REGION(),
                               template: world.template || "", templateName: world.templateName || "" }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (listing.error !== (body.error || String(r.status))) console.warn(`The server list refused this server: ${body.error || r.status}`);
        setListing("error", body.error || `The server list answered ${r.status}.`);
      } else {
        if (listing.state !== "listed") console.log(`Listed on ${MASTER_URL} as "${world.name}"`);
        listing.id = body.id || "";
        setListing("listed");
      }
    } catch (err) {
      if (listing.state !== "error") console.warn(`Could not reach the server list at ${MASTER_URL}: ${err.message}`);
      setListing("error", `Could not reach the server list: ${err.message}`);
    }
  }

  // The template's title, from the master's community list.
  async function loadTemplate() {
    const world = [...servers.values()].find((w) => w.official);
    if (!world) return;
    world.template = HOST_TEMPLATE;
    try {
      const r = await fetch(`${MASTER_URL}/hub/get/${HOST_TEMPLATE}`, { signal: AbortSignal.timeout(10_000) });
      const body = await r.json();
      if (!r.ok || body.kind !== "template") { console.warn(`HOST_TEMPLATE ${HOST_TEMPLATE} is not a published server template.`); world.template = ""; return; }
      world.templateName = cleanTemplateName(body.title);
      console.log(`Running the server template "${world.templateName}"`);
    } catch (err) {
      console.warn(`Could not look up HOST_TEMPLATE: ${err.message}`);
    }
  }

  async function detectAddress() {
    if (process.env.PUBLIC_URL || process.env.DETECT_ADDRESS === "0") return;
    try {
      const r = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(5000) });
      const ip = (await r.text()).trim();
      if (r.ok && net.isIP(ip)) {
        detected = `ws://${net.isIPv6(ip) ? `[${ip}]` : ip}:${Number(process.env.PORT) || 10000}/ws`;
        console.log(`Public address (detected): ${detected}. Set it in the dashboard if players connect another way.`);
      }
    } catch (err) {
      console.warn(`Could not look up this machine's public address: ${err.message}`);
    }
  }

  async function start() {
    if (!hosting) return;
    await detectAddress();
    if (HOST_TEMPLATE) loadTemplate();
    if (!PUBLIC_URL()) console.warn("Set PUBLIC_URL (for example ws://203.0.113.5:10000/ws) so players can reach this server.");
    beat();
    timer = setInterval(beat, 30_000);
  }

  // Settings changed (dashboard): announce now instead of within 30 seconds.
  // The master refuses announces closer than 10 s apart, so wait for that.
  let soon = null;
  function refresh() {
    if (!hosting || soon) return;
    const wait = Math.max(0, 11_000 - (Date.now() - listing.at));
    soon = setTimeout(() => { soon = null; beat(); }, wait);
    soon.unref?.();
  }

  function remove() {
    return fetch(`${MASTER_URL}/community/remove`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }),
                                              signal: AbortSignal.timeout(2000) }).catch(() => {});
  }

  function stop() {
    if (!hosting) return;
    clearInterval(timer);
    clearTimeout(soon);
    remove();
  }

  const health = () => (hosting ? { community: idOf(key) } : { community_servers: listings.size });
  const isHostOwner = (client) => !!HOST_OWNER() && String(client.username || "").toLowerCase() === HOST_OWNER();
  const status = () => ({ ...listing, master: MASTER_URL, url: PUBLIC_URL(), detected: !process.env.PUBLIC_URL && !!detected, listed: LISTED(), region: HOST_REGION(), owner: HOST_OWNER() });

  return { hosting, list, route, hide, start, stop, health, isHostOwner, refresh, status };
}
