// "Continue with Steam": sign in to a normal Supabase account with a Steam ticket.
//
// POST /auth/steam  {"ticket": "<hex from ISteamUser::GetAuthTicketForWebApi>", "name": "<Steam persona>"}
//
//   1. Valve checks the ticket (ISteamUserAuth/AuthenticateUserTicket on the
//      partner Web API) for our app and identity, and tells us the SteamID.
//   2. The SteamID maps to one Supabase user, steam-<steamid>@steam.openworld.invalid,
//      created on first use with the secret key (email already confirmed,
//      username steam_<account id>, display name = Steam name).
//   3. Its password is HMAC-SHA256(STEAM_LINK_SECRET, steamid): only this server can
//      work it out, so only a valid Steam ticket leads to the session.
//   4. The reply is Supabase's own session JSON, the same shape as /auth/login.
//
// Needs, all on the server only: STEAM_WEB_API_KEY (a publisher Web API key from
// Steamworks; a normal user key can't check tickets), STEAM_APP_ID, STEAM_LINK_SECRET
// (any long random string; changing it locks existing Steam accounts out) and
// SUPABASE_SECRET. Until they are set the route answers 503 and the game shows
// the message. STEAM_IDENTITY (default "openworld") must match the game's
// StudioSteam.json webIdentity. Banned (VAC or publisher) accounts are refused
// when STEAM_REFUSE_BANNED=1.

import { createHmac } from "node:crypto";

const WINDOW_MS = 10 * 60_000;
const MAX_TRIES = 20;
const BODY_LIMIT = 8192;
const tries = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, t] of tries) if (t.until < now) tries.delete(ip);
}, 60_000).unref();

function json(res, code, body) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "";
  return first || req.socket.remoteAddress || "unknown";
}

function overLimit(ip) {
  const now = Date.now();
  let t = tries.get(ip);
  if (!t || t.until < now) { t = { count: 0, until: now + WINDOW_MS }; tries.set(ip, t); }
  return ++t.count > MAX_TRIES;
}

function readBody(req) {
  return new Promise((ok, no) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { no(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", no);
  });
}

export function steamConfig(env = process.env) {
  return {
    apiKey: env.STEAM_WEB_API_KEY || "",
    appId: (env.STEAM_APP_ID || "").trim(),
    linkSecret: env.STEAM_LINK_SECRET || "",
    identity: env.STEAM_IDENTITY || "openworld",
    refuseBanned: env.STEAM_REFUSE_BANNED === "1",
    api: env.STEAM_API_BASE || "https://partner.steam-api.com",
  };
}

export const steamReady = (steam, cfg) =>
  !!(steam.apiKey && /^\d+$/.test(steam.appId) && steam.linkSecret.length >= 16 && cfg.url && cfg.key && cfg.secret);

// Display names: up to 24 characters, no <, > or control characters (same rule as sign-up).
export function cleanName(name) {
  const s = String(name || "").replace(/[<>\u0000-\u001f\u007f]/g, "").trim().slice(0, 24).trim();
  return s.length >= 1 ? s : "Steam player";
}

export const steamEmail = (steamId) => `steam-${steamId}@steam.openworld.invalid`;
export const steamUsername = (steamId) => `steam_${(BigInt(steamId) & 0xffffffffn).toString()}`;
export const steamPassword = (secret, steamId) => createHmac("sha256", secret).update(`steam:${steamId}`).digest("base64url");

// Asks Valve who the ticket belongs to. Returns { steamId } or { error, code }.
export async function checkTicket(steam, ticket, fetchFn = fetch) {
  const q = new URLSearchParams({ key: steam.apiKey, appid: steam.appId, ticket, identity: steam.identity });
  let r;
  try { r = await fetchFn(`${steam.api}/ISteamUserAuth/AuthenticateUserTicket/v1/?${q}`); }
  catch { return { error: "Couldn't reach Steam to check your sign-in. Try again in a moment.", code: 502 }; }
  if (r.status === 403) return { error: "Steam sign-in isn't set up correctly on this server.", code: 503 };
  const body = await r.json().catch(() => null);
  const p = body?.response?.params;
  if (!r.ok || !p || p.result !== "OK" || !/^\d{17}$/.test(String(p.steamid || ""))) {
    return { error: "Steam didn't accept the sign-in ticket. Restart Steam and try again.", code: 401 };
  }
  if (steam.refuseBanned && (p.vacbanned || p.publisherbanned)) return { error: "This Steam account can't sign in.", code: 403 };
  return { steamId: String(p.steamid), owner: String(p.ownersteamid || p.steamid) };
}

async function passwordGrant(cfg, email, password, fetchFn) {
  return fetchFn(`${cfg.url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: cfg.key },
    body: JSON.stringify({ email, password }),
  });
}

async function createUser(cfg, steamId, name, password, fetchFn) {
  return fetchFn(`${cfg.url}/auth/v1/admin/users`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: cfg.secret, authorization: `Bearer ${cfg.secret}` },
    body: JSON.stringify({
      email: steamEmail(steamId),
      password,
      email_confirm: true,
      user_metadata: { username: steamUsername(steamId), display_name: cleanName(name), steam_id: steamId },
      app_metadata: { provider_steam: steamId },
    }),
  });
}

// Signs the Steam user in, making the account on first use. Returns { status, body }.
export async function steamSession(cfg, steam, steamId, name, fetchFn = fetch) {
  const email = steamEmail(steamId);
  const password = steamPassword(steam.linkSecret, steamId);
  let r = await passwordGrant(cfg, email, password, fetchFn);
  if (r.ok) return { status: 200, body: await r.text() };
  if (r.status !== 400 && r.status !== 401) return { status: 502, body: { error: "Sign-in isn't available right now. Try again in a moment." } };

  const made = await createUser(cfg, steamId, name, password, fetchFn);
  if (!made.ok && made.status !== 422) {
    return { status: 502, body: { error: "Couldn't make your account. Try again in a moment." } };
  }
  r = await passwordGrant(cfg, email, password, fetchFn);
  if (r.ok) return { status: 200, body: await r.text() };
  return { status: 502, body: { error: "Couldn't sign you in with Steam. Try again in a moment." } };
}

async function signIn(req, res, cfg, steam, fetchFn) {
  if (!steamReady(steam, cfg)) return json(res, 503, { error: "Steam sign-in isn't set up on this server yet. Sign in with your account or play as a guest." });
  if (overLimit(clientAddress(req))) return json(res, 429, { error: "Too many sign-in attempts. Wait a few minutes, then try again." });
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "The Steam sign-in request was unreadable." }); }
  const ticket = typeof body?.ticket === "string" ? body.ticket.trim() : "";
  if (!/^[0-9a-fA-F]{16,5120}$/.test(ticket)) return json(res, 400, { error: "The Steam sign-in ticket was unreadable." });
  try {
    const who = await checkTicket(steam, ticket, fetchFn);
    if (who.error) return json(res, who.code, { error: who.error });
    const out = await steamSession(cfg, steam, who.steamId, body?.name, fetchFn);
    return json(res, out.status, out.body);
  } catch {
    return json(res, 502, { error: "Sign-in isn't available right now. Try again in a moment." });
  }
}

// Returns true when the request was this route.
export function handleSteamRoutes(req, res, cfg, steam = steamConfig(), fetchFn = fetch) {
  const path = (req.url || "").split("?")[0];
  if (path !== "/auth/steam") return false;
  if (req.method !== "POST") { json(res, 405, { error: "Use POST." }); return true; }
  signIn(req, res, cfg, steam, fetchFn);
  return true;
}
