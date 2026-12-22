// End-to-end room settings through the normal server, with loopback auth,
// profiles and placed-object storage. Nothing here needs a real account.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { createInterface } from "node:readline";
import { join as pathJoin } from "node:path";

const room = "courtyard", key = "o:" + room, settingsKey = "settings:" + key, configId = "m:official.settings";
const roles = ["owner", "admin", "moderator", "player", "guest"];
const proofCheck=process.platform==="win32" && process.argv.includes("--hardware-check");
async function hardware(c,mutate=false){
  c.send({t:"pc_start"});
  const {id}=await c.next("pc_request");
  const p=spawn(pathJoin(process.env.OW_PROOF_DIR,"OpenWorldProof.exe"),["client"],{windowsHide:true,stdio:["pipe","pipe","ignore"]});
  let step=0;
  const exit=once(p,"exit");
  createInterface({input:p.stdout}).on("line",line=>{
    if(mutate&&step===2){
      const v=JSON.parse(line);v.PCR=Buffer.alloc(32).toString("base64");line=JSON.stringify(v);
    }
    for(let i=0;i<line.length;i+=9000)c.send({t:"pc_part",id,step,part:line.slice(i,i+9000),more:i+9000<line.length});
    step+=2;
  });
  try{
    const challenge=await c.next("pc_challenge");
    assert.equal(challenge.id,id);
    p.stdin.end(challenge.challenge+"\n");
    const verdict=await c.next("pc_result");
    assert.equal(verdict.verified,!mutate);assert.equal(verdict.secureBoot,!mutate);
    assert.equal((await exit)[0],0);
  }finally{p.stdin.end();}
}
const manages = role => role === "owner" || role === "admin";
const secret = "local-test-service";
const visible = { id: "fixture", cat: "fx", kind: "Chair", data: "{}" };
const rows = new Map([[key, new Map([[visible.id, visible]])]]);
const loads = [], writes = [];
let loadGate;
const mock = http.createServer(async (req, res) => {
  const reply = (code, data) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  let raw = "";
  for await (const part of req) raw += part;
  const body = raw ? JSON.parse(raw) : {};
  if (token === secret) {
    const world = body.p_world;
    if (world && !rows.has(world)) rows.set(world, new Map());
    const table = rows.get(world);
    if (req.url === "/rest/v1/rpc/load_placed") {
      loads.push(world);
      if (world === settingsKey && loadGate) await loadGate;
      return reply(200, [...table.values()]);
    }
    if (req.url === "/rest/v1/rpc/save_placed") {
      for (const item of body.p_items) {
        table.set(item.id, { ...item, owner_name: item.ownerName });
        if (item.id === configId) writes.push({ world, item });
      }
      return reply(200, body.p_items.length);
    }
    if (req.url === "/rest/v1/rpc/remove_placed") {
      for (const id of body.p_ids) table.delete(id);
      return reply(200, body.p_ids.length);
    }
    return reply(200, null);
  }
  const role = roles.find(r => token === "local-" + r);
  if (!role) return reply(401, { message: "Unknown fixture account" });
  if (req.url === "/auth/v1/user") return reply(200, {
    id: "00000000-0000-0000-0000-00000000000" + (roles.indexOf(role) + 1),
    email: role + "@example.invalid", is_anonymous: role === "guest", user_metadata: { username: role, name: role },
  });
  if (req.url.startsWith("/rest/v1/profiles?")) return reply(200, [{ username: role, display_name: role, role }]);
  if (["my_ban", "friend_ids", "blocked_ids"].some(fn => req.url === "/rest/v1/rpc/" + fn)) return reply(200, []);
  return reply(200, null);
});

let child, port, log = "";
const sockets = new Set();
async function waitFor(label, read, ms = proofCheck?30000:4000) {
  const until = Date.now() + ms;
  do {
    const v = read();
    if (v) return v;
    if (child?.exitCode != null || child?.signalCode != null) break;
    await delay(10);
  } while (Date.now() < until);
  throw new Error("Timed out waiting for " + label + "\n" + log.slice(-1200));
}
async function start() {
  const available = net.createServer();
  available.listen(0, "127.0.0.1");
  await once(available, "listening");
  port = available.address().port;
  await new Promise(resolve => available.close(resolve));
  log = "";
  child = spawn(process.execPath, ["server.js"], {
    env: { ...process.env, PORT: String(port), MASTER_URL: "", UPDATE_MANIFEST: "", OFFICIAL_SERVERS: "Courtyard",
      OW_PROOF_LOCAL:proofCheck?"1":"0", OW_PROOF_DIR:proofCheck?process.env.OW_PROOF_DIR:"", OW_VPN_DIR:proofCheck?process.env.OW_VPN_DIR:"",
      SUPABASE_URL: "http://127.0.0.1:" + mock.address().port, SUPABASE_KEY: "local-test", SUPABASE_SECRET: secret,
      ADMIN_PORT: "0", MIN_CLIENT: "0", ROOM_LIMIT: "24", PLACED_FLUSH_MS: "80", ALLOW_GUESTS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const pipe of [child.stdout, child.stderr]) pipe.on("data", d => { log += d; });
  await waitFor("local server", () => log.includes("Listening"), 8000);
}
async function stop() {
  for (const ws of sockets) ws.terminate();
  sockets.clear();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  child = null;
}

async function login(role) {
  const ws = new WebSocket("ws://127.0.0.1:" + port + "/ws");
  sockets.add(ws);
  const inbox = [];
  ws.on("message", data => inbox.push(JSON.parse(data)));
  await once(ws, "open");
  const send = m => ws.send(JSON.stringify(m));
  const next = (type, matches = () => true) => waitFor(role + " " + type, () => {
    const i = inbox.findIndex(m => m.t === type && matches(m));
    return i < 0 ? null : inbox.splice(i, 1)[0];
  });
  send({ t: "hello", token: "local-" + role, v: 2, role: "owner", manageOfficial: true });
  const hello = await next("lobby");
  assert.equal(hello.guest, role === "guest");
  if (!hello.guest) assert.equal(hello.role, role);
  await next("saved");
  await next("servers");
  return {
    role, send, next,
    clear() { inbox.length = 0; },
    async list() {
      inbox.length = 0;
      send({ t: "list" });
      return (await next("servers")).servers.find(w => w.id === room);
    },
    async join() {
      send({ t: "join", server: room });
      const welcome = await next("welcome");
      checkRole(welcome.server, role);
      return welcome.server;
    },
    async leave() { send({ t: "leave_server" }); await next("left"); },
  };
}
function checkRole(server, role) {
  assert.equal(server.id, room);
  assert.equal(server.official, true);
  assert.equal(!!server.manageOfficial, manages(role), role + " settings visibility");
  assert.equal(server.locked, false, "an official room cannot acquire a password");
}
function checkSettings(server, expected) {
  for (const [k, v] of Object.entries(expected)) assert.equal(server[k], v, k + " on " + server.id);
}
async function reject(client, fields) {
  client.clear();
  client.send({ t: "server_settings", server: room, name: "Rejected", ...fields });
  const note = await client.next("notice");
  assert.ok(note.msg?.length, "the requester sees the refusal");
}
async function snapshot(client) {
  client.clear();
  client.send({ t: "placed_hello" });
  const { items } = await client.next("placed_world");
  assert.ok(items.some(i => i.id === visible.id), "a normal stored object is visible");
  assert.ok(!items.some(i => i.id === configId || i.cat === "roomconfig"), "room configuration stays out of snapshots");
}
async function update(editor, members, rev, fields) {
  for (const c of members) c.clear();
  editor.send({ t: "server_settings", server: room, rev, ...fields });
  for (const c of members) {
    const { server } = await c.next("server");
    checkRole(server, c.role);
    checkSettings(server, { ...fields, settingsRev: rev + 1 });
  }
}
async function run() {
  await start();
  const members = await Promise.all(roles.map(login));
  const [owner, admin, moderator, player, guest] = members;
  for (const c of members) {
    const initial = await c.join();
    checkSettings(initial, { name: "Courtyard", access: "public", settingsRev: 0 });
  }
  for (const c of [guest, player, moderator])
    await reject(c, { rev: 0, access: "invite", role: "owner", owner: true, manageOfficial: true, admin: true });
  await reject(owner, { rev: 0, server: "elsewhere" });
  await reject(owner, { rev: 0, server: undefined });
  await reject(admin, { name: "Missing revision" });
  await reject(admin, { rev: 0, password: "must-not-be-stored" });
  assert.equal(writes.length, 0);
  console.log("Official edits require the right room, a trusted account role and supported settings.");

  const first = { name: "North Courtyard", max: 12, access: "public", pvp: true, drops: "expire", dropMinutes: 43 };
  await update(owner, members, 0, first);
  await reject(admin, { rev: 0, pvp: false });
  const final = { name: "Garden Court", max: 15, access: "invite", pvp: false, drops: "save", dropMinutes: 17 };
  await update(admin, members, 1, final);
  const row = await waitFor("official settings write", () => {
    const current = rows.get(settingsKey)?.get(configId);
    return current && current.data.includes(final.name) && current;
  });
  assert.equal(row.cat, "roomconfig");
  assert.equal(row.kind, "official");
  assert.equal(typeof row.data, "string");
  assert.equal(JSON.parse(row.data).name, final.name);
  assert.ok(!rows.get(key).has(configId), "game objects and settings use different storage keys");
  assert.ok(writes.length > 0 && writes.every(w => w.world === settingsKey && !w.item.data.includes("must-not-be-stored")));
  await snapshot(player);
  await snapshot(owner);
  console.log("Both privileged roles can edit. Stale changes fail, every viewer gets the correct permissions, and settings stay private.");

  await stop();
  const readsBefore = loads.length;
  let release;
  loadGate = new Promise(resolve => { release = resolve; });
  await start();
  const again = await Promise.all(roles.map(login));
  assert.ok(loads.slice(readsBefore).includes(settingsKey), "the new process loaded the original settings key");
  const coldOwner = again[0], coldGuest = again[4];
  for (const c of [coldOwner, coldGuest]) {
    c.send({ t: "join", server: room });
    c.send({ t: "list" });
    const pending = await c.next("servers");
    assert(!pending.servers.some(w => w.id === room), "closed until the access rules have loaded");
  }
  release();
  assert.equal((await coldOwner.next("welcome")).server.settingsRev, 2);
  assert.match((await coldGuest.next("join_failed")).msg, /invite/i);
  await coldOwner.leave();
  console.log("Startup joins wait for stored access rules. Only the owner enters the restricted room.");
  for (const c of again) {
    const listed = await c.list();
    if (manages(c.role)) {
      assert.ok(listed, c.role + " can find an invitation-only official room");
      checkSettings(listed, { ...final, settingsRev: 2 });
      const joined = await c.join();
      checkSettings(joined, { ...final, settingsRev: 2 });
      await snapshot(c);
      await c.leave();
      checkSettings(await c.join(), { ...final, settingsRev: 2 });
    } else {
      assert.equal(listed, undefined, c.role + " must not see the unlisted room");
      c.send({ t: "join", server: room, manageOfficial: true, role: "owner" });
      assert.match((await c.next("join_failed")).msg, /invite/i);
    }
  }
  console.log("After a restart, only owner and admin can list and rejoin the restricted Courtyard without an invitation.");

  // Earlier games omit server and revision when editing a player-created room.
  const creator = again.find(c => c.role === "player");
  creator.send({ t: "create", name: "Player room", access: "public" });
  const home = (await creator.next("welcome")).server;
  assert.equal(home.official, false);
  creator.send({ t: "server_settings", name: "My room", max: 6, access: "private", password: "test", pvp: true });
  const changed = (await creator.next("server", m => m.server.id === home.id)).server;
  checkSettings(changed, { name: "My room", max: 6, access: "private", locked: true, pvp: true });
  assert.ok(!changed.manageOfficial);
  console.log("Legacy player-owned room settings still support passwords and changes without a revision.");
  const visitor=again.find(c=>c.role==="moderator");
  async function policy(selected,reason){
    creator.clear();visitor.clear();
    creator.send({t:"entry_rules",server:home.id,...selected});
    const info=(await creator.next("server",m=>m.server.id===home.id)).server;
    checkSettings(info,selected);
    visitor.send({t:"join",server:home.id,password:"test",verified:true,secureBoot:true,sourceIP:"127.0.0.1"});
    if(reason)assert.match((await visitor.next("join_failed")).msg,reason);
    else assert.equal((await visitor.next("welcome")).server.id,home.id);
  }
  await policy({blockVM:false,blockVpn:false,requireBoot:false,requireTpm:false});
  console.log("Room gates checked with separate host and visitor sockets. Removing restrictions permits entry.");
  if(proofCheck){
    await visitor.leave();
    await hardware(creator);
    const strict={requireTpm:true,requireBoot:true,blockVM:true,blockVpn:true};
    await policy(strict,/Verify PC/);
    await hardware(visitor,true);
    await policy(strict,/Verify PC/);
    await delay(15200);
    await hardware(visitor);
    await policy(strict);
    console.log("Two sessions on this Windows PC passed separate fresh TPM proofs and measured Secure Boot. Missing and altered evidence were refused.");
  }
}

mock.listen(0, "127.0.0.1");
await once(mock, "listening");
try { await run(); }
finally {
  await stop();
  mock.closeAllConnections();
  await new Promise(resolve => mock.close(resolve));
}
