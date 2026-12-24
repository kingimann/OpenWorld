// Community creations: players publish what they make in Create mode
// (prefabs, models, UI screens, scripts, world areas, whole-world server
// templates) and everyone can browse, search, like, import and report them.
// Staff (moderator and up) hide and restore creations and handle reports;
// admins remove them for good.
//
// Plain HTTPS next to the WebSocket, because creations are far bigger than a
// socket message (16 KB). The game sends the player's Supabase access token as
// "authorization: Bearer <token>"; guests may browse and import only.
//
//   GET  /hub/list?scope=live|mine|hidden&q=&kind=&tag=&sort=new|top|downloads&page=0
//   GET  /hub/get/<id>          the whole creation (counts one download per player)
//   GET  /hub/thumb/<id>        its picture (PNG)
//   POST /hub/publish           {kind, title, description, tags[], payload, thumb, meta, replace?}
//   POST /hub/delete            {id}            (your own)
//   POST /hub/like              {id, on}
//   POST /hub/report            {id, reason, detail}
//   GET  /hub/reports           staff: creations with open reports
//   POST /hub/moderate          staff: {id, action: hide|show|dismiss|remove, note}
//
// Supabase stores creations through hub_* with a service key, or community_*
// with the verified player token and a server-only gate. Limits apply here and in SQL.
import crypto from "node:crypto";
import { checkModel } from "./models.js";
import { structural, validGrade } from "./build.js";

export const HUB_KINDS = ["prefab", "model", "ui", "script", "area", "template"];
export const HUB_LIMITS = {
  payload: 512 * 1024,      // bytes of creation text (same as the Project window's asset limit)
  thumb: 96 * 1024,         // characters of base64 PNG
  body: 700 * 1024,         // whole publish request
  areaItems: 400,           // objects in a world area
  templateItems: 2000,      // objects in a server template
  areaReach: 256,           // metres from an area's centre
  worldReach: 5000,         // metres from the world's origin (templates)
  publishGapMs: 15_000,     // one publish every 15 s per player
  requestsPerMinute: 120,   // all hub requests per address
};
const REASONS = ["offensive", "spam", "broken", "stolen", "other"];
const ACTIONS = ["hide", "show", "dismiss", "remove"];
const SORTS = ["new", "top", "downloads"];
const ITEM_CATS = ["script", "model", "ui", "build"];   // build: base pieces, placed through build.js again
const PAGE = 24;

const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const cleanLong = (v, max) => String(v ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f<>]/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const idOk = (id) => typeof id === "string" && /^c[0-9a-f]{12}$/.test(id);
const finite = (v, limit) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= limit;

export function cleanTags(tags) {
  const out = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    const tag = String(t ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 16);
    if (tag.length >= 2 && !out.includes(tag)) out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
}

// Objects of a world area or template: [{cat, kind, label, data, x, y, z, rx, ry, rz, sx, sy, sz}].
// cat: script, model, ui or build (a base piece; kind is its name, e.g. "Wall").
function checkItems(items, max, reach) {
  if (!Array.isArray(items) || items.length === 0) return "There's nothing in it.";
  if (items.length > max) return `That has ${items.length} objects; ${max} at most.`;
  for (const it of items) {
    if (!it || typeof it !== "object" || !ITEM_CATS.includes(it.cat)) return "It holds an object the game doesn't know.";
    if (!["x", "y", "z"].every((k) => finite(it[k] ?? 0, reach))) return `Everything must be within ${reach} m.`;
    if (!["rx", "ry", "rz"].every((k) => finite(it[k] ?? 0, 100_000))) return "An object has a broken turn.";
    if (!["sx", "sy", "sz"].every((k) => it[k] === undefined || finite(it[k], 1000))) return "An object has a broken size.";
    if (typeof (it.data ?? "") !== "string" || typeof (it.kind ?? "") !== "string" || typeof (it.label ?? "") !== "string") return "An object is broken.";
    if (String(it.kind ?? "").length > 40 || String(it.label ?? "").length > 80) return "An object is broken.";
    // CommunityArea stores the decimal grade in data. Empty means timber.
    // Doors and scenery also use the build category but carry other settings.
    if (it.cat === "build" && structural(it.kind) && it.data &&
        (!validGrade(Number(it.data)) || String(Number(it.data)) !== it.data)) return "Unknown building grade.";
    if (it.cat === "model") { const m = checkModel(it.data); if (m.error) return "A model in it: " + m.error; }
  }
  return null;
}

// The creation text is {"v":1, "kind", "name", "data"} (ProjectAssets.Export
// in the game, or the Community panel for models, areas and templates).
export function checkPayload(kind, payload) {
  if (!HUB_KINDS.includes(kind)) return { error: "Unknown kind of creation." };
  if (typeof payload !== "string" || payload.length < 2) return { error: "There's nothing to publish." };
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > HUB_LIMITS.payload) return { error: `That creation is ${Math.ceil(bytes / 1024)} KB; 512 KB at most.` };
  let doc;
  try { doc = JSON.parse(payload); } catch { return { error: "That creation is broken." }; }
  if (!doc || typeof doc !== "object" || doc.v !== 1 || doc.kind !== kind || typeof doc.name !== "string" || doc.data === undefined)
    return { error: "That creation is broken." };
  const meta = {};
  if (kind === "model") {
    if (typeof doc.data !== "string") return { error: "That model is broken." };
    const m = checkModel(doc.data);
    if (m.error) return { error: m.error };
    meta.faces = m.faces;
  } else if (kind === "ui") {
    let ui;
    try { ui = typeof doc.data === "string" ? JSON.parse(doc.data) : doc.data; } catch { return { error: "That UI screen is broken." }; }
    if (!ui || !Array.isArray(ui.elements) || ui.elements.length > 64) return { error: "That UI screen is broken." };
    meta.elements = ui.elements.length;
  } else if (kind === "area" || kind === "template") {
    const d = doc.data;
    if (!d || typeof d !== "object") return { error: "That area is broken." };
    const problem = kind === "area" ? checkItems(d.items, HUB_LIMITS.areaItems, HUB_LIMITS.areaReach)
                                    : checkItems(d.items, HUB_LIMITS.templateItems, HUB_LIMITS.worldReach);
    if (problem) return { error: problem };
    meta.objects = d.items.length;
    if (kind === "template") {
      meta.max = Math.max(2, Math.min(64, Number(d.max) | 0 || 8));
      meta.pvp = d.pvp === true;
      meta.mode = clean(d.mode, 24);
    }
  }
  return { bytes, meta };
}

function thumbOk(thumb) {
  if (thumb === undefined || thumb === null || thumb === "") return true;
  return typeof thumb === "string" && thumb.length <= HUB_LIMITS.thumb && thumb.startsWith("iVBORw0KGgo") && /^[A-Za-z0-9+/=]+$/.test(thumb);
}

// Never forward credentials to a redirect or include upstream headers in errors.
async function postRpc(url, fn, body, { key, token, gate }) {
  const headers = { apikey: key, "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (gate) headers["x-openworld-community"] = gate;
  const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST", headers, redirect: "error",
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (res.ok) return res.status === 204 ? null : res.json();
  const problem = await res.json().catch(() => ({}));
  const err = new Error(`${fn}: ${res.status}`);
  // Only SQL's own messages are intended for display.
  if (problem?.code === "P0001" && typeof problem.message === "string" &&
      ![key, token, gate].some(value => value && problem.message.includes(value)))
    err.friendly = problem.message.slice(0, 200);
  throw err;
}

export function supabaseRpc(url, secret) {
  if (!url || !secret) return null;
  return (fn, body) => postRpc(url, fn, body, { key: secret, token: secret });
}

// PostgREST authenticates the bearer again. community_* derives identity
// and display name from auth.uid() and profiles, never from request JSON.
export function delegatedRpc(url, key, gate) {
  if (!url || !key || !gate?.trim()) return null;
  return async (fn, body, token) => {
    const { p_user, p_name, ...args } = body;
    const publicRead = (fn === "hub_activity" && ["stats","feed","join"].includes(args.p_op)) || fn === "hub_get" || fn === "hub_thumb" || (fn === "hub_list" && args.p_scope === "live");
    if (!p_user || !token || token.startsWith("guest:")) {
      if (!publicRead) throw new Error("Account required");
      token = null;
    }
    return postRpc(url, fn.replace(/^hub_/, "community_"), args, { key, token, gate });
  };
}

// rpc(fn, body, verifiedBearer): a Supabase adapter or test double.
// verify(token): the player behind a token ({id, name, role, guest}) or null.
// Count sessions only once admitted to the world. A reconnect reclaims
// the existing session. Keep this off the HTTP router.
export function recordPlay(rpc, world, client, reason) {
  if (!rpc || !idOk(world.template) || reason === "rejoin") return;
  return rpc("hub_activity", {p_user: null, p_op: "join", p_ids: [world.template], p_body: "", p_page: 0}, null)
    .catch(() => console.warn("Community play count unavailable"));
}

export function createHub({ rpc, verify, worlds = () => [] }) {
  const enabled = !!rpc;
  const seen = new Map();       // sha256(token) -> { user, until }
  const lastPublish = new Map();   // user id -> time
  const rate = new Map();       // address -> { n, until }

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of seen) if (v.until < now) seen.delete(k);
    for (const [k, v] of rate) if (v.until < now) rate.delete(k);
    for (const [k, v] of lastPublish) if (now - v > HUB_LIMITS.publishGapMs) lastPublish.delete(k);
  }, 60_000).unref?.();

  function bearer(req) {
    const auth = String(req.headers.authorization || "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    return token && token.length <= 4096 && !token.startsWith("guest:") ? token : null;
  }

  async function who(req) {
    const token = bearer(req);
    if (!token) return null;
    const key = crypto.createHash("sha256").update(token).digest("hex");
    const hit = seen.get(key);
    if (hit && hit.until > Date.now()) return hit.user;
    const user = await verify(token);
    if (user) seen.set(key, { user, until: Date.now() + 60_000 });
    return user;
  }
  const realUser = (u) => (u?.id && !u.guest && !String(u.id).startsWith("guest-") ? u : null);
  const rankOf = (u) => ({ owner: 3, admin: 2, moderator: 1 })[u?.role] || 0;

  function reply(res, code, body) {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function readJson(req, limit) {
    return new Promise((ok) => {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) { ok({ tooBig: true }); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => { try { ok(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch { ok(null); } });
      req.on("error", () => ok(null));
    });
  }

  function limited(req) {
    const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
    const now = Date.now();
    let r = rate.get(ip);
    if (!r || r.until < now) { r = { n: 0, until: now + 60_000 }; rate.set(ip, r); }
    return ++r.n > HUB_LIMITS.requestsPerMinute;
  }

  // Supabase errors carry our own friendly message from "raise exception".
  // p_user is always set by these handlers from who(req). Never keep a
  // bearer on the cached user or reuse it across concurrent requests.
  const invoke = (req, fn, body) => rpc(fn, body, body.p_user ? bearer(req) : null);
  async function call(req, res, fn, body) {
    try {
      return { ok: true, data: await invoke(req, fn, body) };
    } catch (e) {
      if (e?.friendly) reply(res, 400, { error: e.friendly });
      else { console.warn("Community RPC failed:", fn); reply(res, 502, { error: "Community sharing isn't available right now. Try again in a moment." }); }
      return { ok: false };
    }
  }

  const row = (r) => ({
    id: r.id, owner: r.owner, ownerName: r.owner_name, kind: r.kind, title: r.title, description: r.description, tags: r.tags || [],
    size: r.size | 0, likes: r.likes | 0, downloads: r.downloads | 0, reports: r.reports | 0, version: r.version | 0, state: r.state,
    stateReason: r.state_reason || "", created: Date.parse(r.created_at) || 0, updated: Date.parse(r.updated_at) || 0,
    thumb: !!r.has_thumb, liked: !!r.liked, meta: JSON.stringify(r.meta || {}),
  });

  async function list(req, res, url, user) {
    const p = url.searchParams;
    let scope = p.get("scope") || "live";
    if (scope === "mine" && !realUser(user)) return reply(res, 401, { error: "Sign in to see your creations." });
    if (scope === "hidden" && rankOf(user) < 1) return reply(res, 403, { error: "Only staff can see hidden creations." });
    if (!["live", "mine", "hidden"].includes(scope)) scope = "live";
    const kind = HUB_KINDS.includes(p.get("kind")) ? p.get("kind") : "";
    const sort = SORTS.includes(p.get("sort")) ? p.get("sort") : "new";
    const page = Math.max(0, Math.min(200, Number(p.get("page")) | 0));
    const r = await call(req, res, "hub_list", { p_user: realUser(user)?.id ?? null, p_scope: scope, p_query: clean(p.get("q"), 40), p_kind: kind,
                                            p_tag: cleanTags([p.get("tag")])[0] || "", p_sort: sort, p_offset: page * PAGE, p_limit: PAGE });
    if (!r.ok) return;
    const rows = Array.isArray(r.data) ? r.data : [];
    reply(res, 200, { items: rows.map(row), total: Number(rows[0]?.total) || 0, page, pageSize: PAGE });
  }

  async function get(req, res, id, user) {
    if (!idOk(id)) return reply(res, 404, { error: "That creation doesn't exist." });
    const r = await call(req, res, "hub_get", { p_user: realUser(user)?.id ?? null, p_id: id });
    if (!r.ok) return;
    const c = Array.isArray(r.data) ? r.data[0] : null;
    if (!c) return reply(res, 404, { error: "That creation isn't available any more." });
    reply(res, 200, { id: c.id, owner: c.owner, ownerName: c.owner_name, kind: c.kind, title: c.title, payload: c.payload,
                      meta: JSON.stringify(c.meta || {}), version: c.version | 0, state: c.state, downloads: c.downloads | 0 });
  }

  async function thumb(req, res, id, user) {
    if (!idOk(id)) { res.writeHead(404); res.end(); return; }
    let data = null;
    try { data = await invoke(req, "hub_thumb", { p_user: realUser(user)?.id ?? null, p_id: id }); } catch { /* fall through */ }
    if (typeof data !== "string" || !data) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "image/png", "cache-control": user ? "private, no-store" : "public, max-age=300" });
    res.end(Buffer.from(data, "base64"));
  }

  async function publish(req, res, user) {
    const me = realUser(user);
    if (!me) return reply(res, 401, { error: "Sign in with an account to publish." });
    const last = lastPublish.get(me.id) || 0;
    if (Date.now() - last < HUB_LIMITS.publishGapMs) return reply(res, 429, { error: "Wait a few seconds before publishing again." });
    const m = await readJson(req, HUB_LIMITS.body);
    if (m?.tooBig) return reply(res, 413, { error: "That creation is too big to publish (512 KB at most)." });
    if (!m || typeof m !== "object") return reply(res, 400, { error: "That publish request is broken." });
    const kind = String(m.kind || "");
    const title = clean(m.title, 48);
    if (title.length < 3) return reply(res, 400, { error: "Give it a title of 3 to 48 characters." });
    const checked = checkPayload(kind, m.payload);
    if (checked.error) return reply(res, 400, { error: checked.error });
    if (!thumbOk(m.thumb)) return reply(res, 400, { error: "The picture must be a PNG under 72 KB." });
    if (m.replace !== undefined && m.replace !== null && m.replace !== "" && !idOk(m.replace)) return reply(res, 400, { error: "That creation doesn't exist." });
    lastPublish.set(me.id, Date.now());
    const r = await call(req, res, "hub_publish", { p_user: me.id, p_name: clean(me.name, 40), p_kind: kind, p_title: title,
                                               p_description: cleanLong(m.description, 600), p_tags: cleanTags(m.tags), p_payload: m.payload,
                                               p_thumb: m.thumb || "", p_meta: checked.meta, p_replace: m.replace || null });
    if (!r.ok) { lastPublish.delete(me.id); return; }
    reply(res, 200, { ok: true, id: r.data, bytes: checked.bytes });
  }

  async function simple(req, res, user, fn, build) {
    const me = realUser(user);
    if (!me) return reply(res, 401, { error: "Sign in with an account first." });
    const m = await readJson(req, 4096);
    if (!m || m.tooBig || !idOk(m.id)) return reply(res, 400, { error: "That creation doesn't exist." });
    const body = build(me, m);
    if (typeof body === "string") return reply(res, 400, { error: body });
    const r = await call(req, res, fn, body);
    if (r.ok) reply(res, 200, { ok: true, result: r.data });
  }

  async function reports(req, res, user) {
    if (rankOf(user) < 1) return reply(res, 403, { error: "Only staff can see reports." });
    const r = await call(req, res, "hub_reports", { p_user: user.id });
    if (!r.ok) return;
    reply(res, 200, { items: (Array.isArray(r.data) ? r.data : []).map((x) => ({ id: x.id, title: x.title, kind: x.kind, ownerName: x.owner_name,
      state: x.state, open: Number(x.open_reports) || 0, reasons: x.reasons || "", details: x.details || "", latest: Date.parse(x.latest) || 0 })) });
  }

  async function activity(req, res, url, user, op) {
    const ids = [...new Set((url.searchParams.get("ids") || "").split(","))];
    if (ids.length > (op === "feed" ? 1 : PAGE) || !ids.every(idOk))
      return reply(res, 400, {error:"Invalid selection."});
    const r = await call(req, res, "hub_activity", { p_user:user?.id ?? null, p_ids:ids, p_op:op,
      p_body:"", p_page:Math.max(0, Math.min(500, Number(url.searchParams.get("page")) | 0)) });
    if (!r.ok) return;
    if (op === "feed") return reply(res, 200, r.data);
    const counts = new Map();
    for (const world of worlds()) {
      if (world.template && ids.includes(world.template))
        counts.set(world.template, (counts.get(world.template) || 0) + world.players.size);
    }
    reply(res, 200, {items:r.data.map(x => ({...x, playing:counts.get(x.id) || 0}))});
  }

  async function serve(req, res, url) {
    if (limited(req)) return reply(res, 429, { error: "Too many requests. Slow down a little." });
    if (!enabled) return reply(res, 503, { error: "Community sharing isn't set up on this server." });
    const path = url.pathname;
    const user = realUser(await who(req));
    const get_ = req.method === "GET", post = req.method === "POST";
    if (get_ && path === "/hub/stats") return activity(req,res,url,user,"stats");
    if (get_ && path === "/hub/feed") return activity(req,res,url,user,"feed");
    if (post && path === "/hub/comment") return simple(req,res,user,"hub_activity",(me,m) => {
      const body = typeof m.body === "string" && clean(m.body,321);
      if (!body || body.length>320) return "Write a comment of up to 320 characters.";
      return {p_user:me.id,p_ids:[m.id],p_op:"post",p_body:body,p_page:0};
    });
    if (post && path === "/hub/remove-comment") return simple(req,res,user,"hub_activity",(me,m) => {
      if (typeof m.comment !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(m.comment)) return "Invalid comment.";
      return {p_user:me.id,p_ids:[m.id],p_op:"remove",p_body:m.comment,p_page:0};
    });
    if (get_ && path === "/hub/list") return list(req, res, url, user);
    if (get_ && path.startsWith("/hub/get/")) return get(req, res, path.slice(9), user);
    if (get_ && path.startsWith("/hub/thumb/")) return thumb(req, res, path.slice(11), user);
    if (get_ && path === "/hub/reports") return reports(req, res, user);
    if (post && path === "/hub/publish") return publish(req, res, user);
    if (post && path === "/hub/delete") return simple(req, res, user, "hub_delete", (me, m) => ({ p_user: me.id, p_id: m.id }));
    if (post && path === "/hub/like") return simple(req, res, user, "hub_like", (me, m) => ({ p_user: me.id, p_id: m.id, p_on: m.on !== false }));
    if (post && path === "/hub/report")
      return simple(req, res, user, "hub_report", (me, m) => ({ p_user: me.id, p_id: m.id, p_reason: REASONS.includes(m.reason) ? m.reason : "other",
                                                                 p_detail: cleanLong(m.detail, 300) }));
    if (post && path === "/hub/moderate")
      return simple(req, res, user, "hub_moderate", (me, m) => {
        if (rankOf(user) < 1) return "Only staff can moderate creations.";
        if (!ACTIONS.includes(m.action)) return "Unknown action.";
        if (m.action === "remove" && rankOf(user) < 2) return "Only admins can remove creations.";
        return { p_user: me.id, p_id: m.id, p_action: m.action, p_note: clean(m.note, 200) };
      });
    reply(res, 404, { error: "Unknown community request." });
  }

  // Returns true when the request was one of these routes.
  function route(req, res) {
    if (!(req.url || "").startsWith("/hub/")) return false;
    let url;
    try { url = new URL(req.url, "http://hub"); } catch { reply(res, 400, { error: "Bad request." }); return true; }
    serve(req, res, url).catch((e) => {
      console.error("Community request failed");
      try { reply(res, 500, { error: "Something went wrong. Try again." }); } catch { /* already answered */ }
    });
    return true;
  }

  return { route };
}
