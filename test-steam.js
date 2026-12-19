// Tests for steamauth.js (POST /auth/steam) with Valve and Supabase faked.
import assert from "node:assert/strict";
import http from "node:http";
import {
  handleSteamRoutes, steamConfig, steamReady, cleanName, steamEmail, steamUsername, steamPassword, checkTicket, steamSession,
} from "./steamauth.js";

const STEAM_ID = "76561197960287930";
const cfg = { url: "https://db.example", key: "pub", secret: "sec" };
const steam = steamConfig({ STEAM_WEB_API_KEY: "k", STEAM_APP_ID: "480", STEAM_LINK_SECRET: "0123456789abcdef0123", STEAM_IDENTITY: "openworld" });

// A fake world: Valve answers tickets, Supabase keeps users by email.
function fakeWorld({ valve = "ok" } = {}) {
  const users = new Map();
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push(url);
    const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.includes("AuthenticateUserTicket")) {
      const q = new URL(url).searchParams;
      assert.equal(q.get("appid"), "480");
      assert.equal(q.get("identity"), "openworld");
      if (valve === "down") throw new Error("network");
      if (valve === "bad" || q.get("ticket") === "DEAD0000DEAD0000") return reply(200, { response: { error: { errorcode: 101 } } });
      return reply(200, { response: { params: { result: "OK", steamid: STEAM_ID, ownersteamid: STEAM_ID, vacbanned: valve === "vac", publisherbanned: false } } });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    if (url.endsWith("/auth/v1/admin/users")) {
      assert.equal(init.headers.apikey, "sec");
      if (users.has(body.email)) return reply(422, { msg: "exists" });
      users.set(body.email, body);
      return reply(200, { id: "u1" });
    }
    if (url.includes("/auth/v1/token?grant_type=password")) {
      assert.equal(init.headers.apikey, "pub");
      const u = users.get(body.email);
      if (!u || u.password !== body.password) return reply(400, { error: "invalid_grant" });
      return reply(200, { access_token: "tok", refresh_token: "ref", expires_in: 3600, user: { id: "u1", email: body.email, user_metadata: u.user_metadata } });
    }
    return reply(404, {});
  };
  return { users, calls, fetchFn };
}

// Helpers
assert.equal(cleanName("  <b>Iman</b>\u0007 "), "bIman/b");
assert.equal(cleanName(""), "Steam player");
assert.equal(cleanName("x".repeat(40)).length, 24);
assert.equal(steamEmail(STEAM_ID), `steam-${STEAM_ID}@steam.openworld.invalid`);
assert.equal(steamUsername(STEAM_ID), "steam_22202");
assert.equal(steamPassword("a", STEAM_ID), steamPassword("a", STEAM_ID));
assert.notEqual(steamPassword("a", STEAM_ID), steamPassword("b", STEAM_ID));
assert.equal(steamReady(steam, cfg), true);
assert.equal(steamReady(steamConfig({}), cfg), false);
assert.equal(steamReady(steam, { ...cfg, secret: "" }), false);
assert.equal(steamReady({ ...steam, linkSecret: "short" }, cfg), false);

// Valve check
{
  const w = fakeWorld();
  assert.deepEqual((await checkTicket(steam, "ABCD1234ABCD1234", w.fetchFn)).steamId, STEAM_ID);
  assert.equal((await checkTicket(steam, "DEAD0000DEAD0000", w.fetchFn)).code, 401);
  assert.equal((await checkTicket(steam, "ABCD1234ABCD1234", fakeWorld({ valve: "down" }).fetchFn)).code, 502);
  assert.ok((await checkTicket(steam, "ABCD1234ABCD1234", fakeWorld({ valve: "vac" }).fetchFn)).steamId, "VAC bans are allowed unless STEAM_REFUSE_BANNED=1");
  assert.equal((await checkTicket({ ...steam, refuseBanned: true }, "ABCD1234ABCD1234", fakeWorld({ valve: "vac" }).fetchFn)).code, 403);
}

// Session: first use makes the account, the second signs straight in.
{
  const w = fakeWorld();
  const first = await steamSession(cfg, steam, STEAM_ID, "Iman", w.fetchFn);
  assert.equal(first.status, 200);
  assert.equal(JSON.parse(first.body).access_token, "tok");
  const made = w.users.get(steamEmail(STEAM_ID));
  assert.equal(made.email_confirm, true);
  assert.equal(made.user_metadata.display_name, "Iman");
  assert.equal(made.user_metadata.username, "steam_22202");
  const before = w.calls.length;
  const again = await steamSession(cfg, steam, STEAM_ID, "Renamed", w.fetchFn);
  assert.equal(again.status, 200);
  assert.equal(w.calls.length - before, 1, "an existing Steam account signs in with one call");
}

// Over HTTP
async function post(server, path, body, method = "POST") {
  const { port } = server.address();
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? body : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function serve(handler) {
  return new Promise((ok) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => ok(s)); });
}
{
  const w = fakeWorld();
  const server = await serve((req, res) => { if (!handleSteamRoutes(req, res, cfg, steam, w.fetchFn)) { res.writeHead(404); res.end(); } });
  let r = await post(server, "/auth/steam", JSON.stringify({ ticket: "ABCD1234ABCD1234", name: "Iman" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.access_token, "tok");
  r = await post(server, "/auth/steam", JSON.stringify({ ticket: "not hex!" }));
  assert.equal(r.status, 400);
  r = await post(server, "/auth/steam", "{");
  assert.equal(r.status, 400);
  r = await post(server, "/auth/steam", JSON.stringify({ ticket: "DEAD0000DEAD0000" }));
  assert.equal(r.status, 401);
  assert.match(r.body.error, /Steam/);
  r = await post(server, "/auth/steam", "", "GET");
  assert.equal(r.status, 405);
  r = await post(server, "/other", "{}");
  assert.equal(r.status, 404);
  server.close();

  // Not set up: 503 with a message the game shows as is.
  const off = await serve((req, res) => handleSteamRoutes(req, res, cfg, steamConfig({}), w.fetchFn));
  r = await post(off, "/auth/steam", JSON.stringify({ ticket: "ABCD1234ABCD1234" }));
  assert.equal(r.status, 503);
  assert.match(r.body.error, /isn't set up/);
  off.close();
}

console.log("steam sign-in tests passed");
