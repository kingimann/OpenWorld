import { createEarthworks } from "./earthmoving.js";
// Voxel land digging (the game's Assets/Studio/Voxel, Network/StudioVoxelNet.cs).
//
// On the "voxel" map the ground is voxels players dig with a shovel. Every
// change is an operation of 16 bytes (VoxelOp.Write in the game):
//
//   byte 0  kind: 1 = round dig, 2 = deposit, 8 = square dig (matching clients)
//   byte 1  material of deposited soil (4 sand, 5 loose dirt)
//   2..3    size, uint16 LE: dig radius or half-width in mm, or deposit volume in litres
//   4..15   x, y, z float32 LE (metres)
//
// The game applies operations in one order and the maths is deterministic, so
// the server never simulates the ground: it checks each operation, numbers it
// and sends it to everyone in the world (the sender too: its ground changes
// on the echo, so all games apply the same list in the same order).
//
// Checks: the world's map is "voxel" (when the world says), the player is in
// the world and near the spot, the size is a shovelful, not too fast, the spot
// isn't inside a claim post the player isn't authorized on (build.js), and
// soil isn't made from nothing: each dig credits at most a full scoop of
// soil (the most it can remove) and each deposit spends from that credit.
//
// The list persists in the placed store (cat "voxel", records "vx<n>" of up to
// OPS_PER_RECORD operations, base64), hidden from placed_world; a game asks
// for it with vox_hello and gets it in vox_world parts.
//
// Messages (game -> server): vox_hello {}, vox_op {n, o: base64 16 bytes}.
// (server -> game): vox_world {part, of, q, data}, vox_op {q, by, n, o},
// vox_refused {n, msg}.

const env = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] === undefined || process.env[name] === "" || !Number.isFinite(v) ? fallback : v;
};

export const VOXEL = {
  digReach: 8,                 // metres from the player (reach 3.6 + latency and lag)
  depositReach: 16,            // thrown soil lands up to 9 m away
  maxRadiusMm: 600,
  maxLitres: 600,
  maxCredit: 1.5,              // m3 of soil a player may hold in hand at once
  perSecond: 5, burst: 10,
  maxOps: env("VOXEL_MAX_OPS", 200_000),
  opsPerRecord: 3000,          // 48 000 bytes -> 64 000 base64 characters per record
  claimRadius: 25,             // same as build.js
};
const CAT = "voxel";
const OP = 16;
const V = VOXEL;

// 16 bytes -> { kind, mat, size, x, y, z } or { error }.
export function decodeOp(b64) {
  if (typeof b64 !== "string" || b64.length !== 24 || !/^[A-Za-z0-9+/]{22}==$/.test(b64)) return { error: "That isn't a digging step." };
  const b = Buffer.from(b64, "base64");
  if (b.length !== OP) return { error: "That isn't a digging step." };
  const kind = b[0], mat = b[1], size = b.readUInt16LE(2);
  const x = b.readFloatLE(4), y = b.readFloatLE(8), z = b.readFloatLE(12);
  if (kind !== 1 && kind !== 2 && kind !== 8) return { error: "That isn't a digging step." };
  if (![x, y, z].every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)) return { error: "That spot is out of the world." };
  if (kind === 8) {
    // Exactly one cell at a grid point, or eight around a cell centre.
    const offset = size === 250 ? .125 : 0;
    if (mat !== 0 || (size !== 125 && size !== 250) ||
        ![x, y, z].every(v => Number.isInteger((v - offset) * 4)))
      return { error: "Invalid square scoop." };
  }
  if (kind === 1 && (size < 1 || size > V.maxRadiusMm)) return { error: "That scoop is too big." };
  if (kind === 2 && (size < 1 || size > V.maxLitres)) return { error: "That's too much soil at once." };
  if (kind === 2 && mat !== 4 && mat !== 5) return { error: "That soil isn't loose." };
  return { kind, mat, size, x, y, z, bytes: b };
}

// Most soil a dig of radius r (m) can remove: the whole ball.
export const digCredit = (r) => (4 / 3) * Math.PI * r * r * r;

// Keep old builds on the original journal format. Only enable on servers
// whose minimum client build can replay square cuts, even after reconnect.
export function createVoxel({ ac, pressureStrokes=process.env.VOXEL_PRESSURE_STROKES==="1", servers, send, broadcast, placed, canUse=(c,w,v)=>!v.lk || v.placedBy===c.user, earthworks=process.env.VOXEL_EARTHWORKS==="1", squareCuts = process.env.VOXEL_SQUARE_CUTS === "1" }) {
  const worldOf = (c) => (c.room ? servers.get(c.room) : null);
  const refuse = (c, n, msg) => send(c.ws, { t: "vox_refused", n, msg });
  const isVoxel = (world) => !world.map || world.map === "voxel";

  // The world's list as one Buffer (loaded from the placed store once).
  function listOf(world) {
    if (!world.voxel) {
      const recs = placed.list(world, CAT)
        .filter((r) => /^vx\d+$/.test(r.id))
        .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)));
      const parts = [];
      for (const r of recs) {
        const b = Buffer.from(r.data || "", "base64");
        parts.push(b.subarray(0, b.length - (b.length % OP)));
      }
      const all = Buffer.concat(parts);
      world.voxel = { buf: Buffer.alloc(Math.max(all.length, 4096)), count: all.length / OP };
      all.copy(world.voxel.buf, 0);
    }
    return world.voxel;
  }

  function append(world, bytes) {
    const l = listOf(world);
    if ((l.count + 1) * OP > l.buf.length) {
      const bigger = Buffer.alloc(l.buf.length * 2);
      l.buf.copy(bigger, 0, 0, l.count * OP);
      l.buf = bigger;
    }
    bytes.copy(l.buf, l.count * OP);
    l.count++;
    // Rewrite the record this operation landed in.
    const rec = Math.floor((l.count - 1) / V.opsPerRecord);
    const from = rec * V.opsPerRecord * OP, to = l.count * OP;
    placed.put(world, { id: "vx" + rec, cat: CAT, kind: "ops", owner: "", ownerName: "", label: "Digging",
                        x: 0, y: 0, z: 0, data: l.buf.subarray(from, to).toString("base64") });
    return l.count;
  }

  function allowed(c) {
    const now = Date.now();
    const b = (c.voxRate ||= { tokens: V.burst, at: now });
    b.tokens = Math.min(V.burst, b.tokens + ((now - b.at) / 1000) * V.perSecond);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Outside every claim, or authorized on every claim covering the spot.
  function mayDig(world, user, at, pad=0) {
    const claims = placed.list(world, "build").filter((r) => r.kind === "Claim post" && Math.hypot(r.x - at.x, r.z - at.z) <= V.claimRadius+pad);
    return claims.every((cl) => {
      if (cl.owner && cl.owner === user) return true;
      try { const d = JSON.parse(cl.data || "{}"); return Array.isArray(d.auth) && d.auth.includes(user); } catch { return false; }
    });
  }

  function hello(c, world, m) {
    if (c.voxRoom!==world) { c.voxRoom=world; c.voxCredit=0; }
    c.earthRoom=earthworks && world.map==="voxel" && m.earth===1 && !c.guest && !c.draft && !c.draftJoining ? world : null;
    // Enable only for rooms with a client floor that understands journal kinds 26 and 27.
    c.pressureRoom = pressureStrokes && c.earthRoom===world && m.pressure===true ? world : null;
    c.voxSquareRoom = squareCuts && m.squareCuts === true ? world.id : null;
    const l = listOf(world);
    const per = V.opsPerRecord;
    const of = Math.max(1, Math.ceil(l.count / per));
    for (let part = 0; part < of; part++) {
      const from = part * per * OP, to = Math.min(l.count, (part + 1) * per) * OP;
      send(c.ws, { t: "vox_world", part, of, earth:c.earthRoom===world?1:0, pressure:c.pressureRoom===world, squareCuts: c.voxSquareRoom === world.id, q: l.count, data: l.buf.subarray(from, to).toString("base64") });
    }
  }

  function op(c, world, m) {
    const n = Number.isInteger(m.n) ? m.n : 0;
    if (!isVoxel(world)) return refuse(c, n, "There's nothing to dig on this map.");
    const o = decodeOp(m.o);
    if (o.error) return refuse(c, n, o.error);
    const s = c.state;
    if (!s) return refuse(c, n, "Stand in the world first.");
    if (o.kind === 8 && (!squareCuts || c.voxSquareRoom !== world.id))
      return refuse(c, n, "This room only supports circular cuts.");
    const reach = o.kind === 2 ? V.depositReach : V.digReach;
    if (Math.hypot(s.x - o.x, s.y - o.y, s.z - o.z) > reach) return refuse(c, n, "That's too far away.");
    if (!allowed(c)) return refuse(c, n, "Slow down a little.");
    if (!mayDig(world, c.user, o)) return refuse(c, n, "That ground is inside someone's claim.");
    const l = listOf(world);
    if (l.count >= V.maxOps) return refuse(c, n, "This world can't take any more digging.");
    if (o.kind !== 2) {
      // The deposit protocol uses whole litres. A single cell is 15.625 L.
      const credit = o.kind === 8 ? (o.size === 250 ? .125 : .016) : digCredit(o.size / 1000);
      c.voxCredit = Math.min(V.maxCredit, (c.voxCredit || 0) + credit);
    } else {
      const v = o.size / 1000;
      if ((c.voxCredit || 0) + 1e-6 < v) return refuse(c, n, "You have no soil to drop.");
      c.voxCredit -= v;
    }
    if(o.kind===2 && c.earthRoom===world) o.bytes[0]=13;
    const q = append(world, o.bytes);
    broadcast(world, { t: "vox_op", q, by: c.id, n, o: o.bytes.toString("base64") });
  }

  function handle(c, m) {
    if (typeof m.t !== "string" || !m.t.startsWith("vox_")) return false;
    const world = worldOf(c);
    if (!world) return true;
    if (!world.placedLoaded) { placed.ready(world).then(() => { if (c.room === world.id) run(c, world, m); }); return true; }
    run(c, world, m);
    return true;
  }

  const earth=createEarthworks({send,broadcast,mayDig,append,listOf,maximum:V.maxOps,canUse});
  function run(c, world, m) {
    if(m.t==="vox_drill"){
      if(!ac || !c.fieldKit || c.restraint || c.replaced || c.vehicle || c.draft || c.draftJoining ||
         world.players?.get(c.id)!==c || !isVoxel(world) || c.hp<=0 || c.state?.prop!==707 ||
         !ac.holds(c,707) || ![m.x,m.y,m.z].every(Number.isFinite) ||
         !(Math.hypot(m.x-c.state.x,m.y-c.state.y-1.19,m.z-c.state.z)<=2.32) ||
         Date.now()<(c.chopAt||0) || !allowed(c) || !mayDig(world,c.user,m,.3) || listOf(world).count>=V.maxOps)return;
      c.chopAt=Date.now()+440;
      const bytes=Buffer.alloc(OP);
      bytes[0]=1;bytes.writeUInt16LE(300,2);
      bytes.writeFloatLE(m.x,4);bytes.writeFloatLE(m.y,8);bytes.writeFloatLE(m.z,12);
      const q=append(world,bytes);
      broadcast(world,{t:"vox_op",q,by:c.id,n:-1,o:bytes.toString("base64")});
      return;
    }
    if (m.t==="vox_work") return earth(c,world,m);
    if (m.t === "vox_hello") hello(c, world, m);
    else if (m.t === "vox_op") op(c, world, m);
  }

  // Kind 7 is created here only. Never accept it through the shovel decoder.
  function mine(world,c,m,terrain){
    const x=Math.round(m.x*4),y=Math.round(m.y*4),z=Math.round(m.z*4);
    const point={x:x/4,y:y/4,z:z/4};
    if(!isVoxel(world) || Math.max(Math.abs(x),Math.abs(y),Math.abs(z))>4000000 ||
        !mayDig(world,c.user,point) || !terrain.stone(point.x,point.y,point.z))return false;
    const l=listOf(world);
    if(l.count>=V.maxOps)return false;
    // A 30 cm cut empties its centre and the six adjacent 25 cm samples.
    // Rebuild from the persistent operation stream once, including on restart.
    const key=(a,b,d)=>a+","+b+","+d;
    if(!l.cuts){
      l.cuts=new Set();
      for(let i=0;i<l.count*OP;i+=OP)if(l.buf[i]===7)
        l.cuts.add(key(l.buf.readFloatLE(i+4)*4,l.buf.readFloatLE(i+8)*4,l.buf.readFloatLE(i+12)*4));
    }
    for (const [a,b,d] of [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]])
      if(l.cuts.has(key(x+a,y+b,z+d)))return false;
    const bytes=Buffer.alloc(OP);
    bytes[0]=7;bytes.writeUInt16LE(300,2);
    bytes.writeFloatLE(point.x,4);bytes.writeFloatLE(point.y,8);bytes.writeFloatLE(point.z,12);
    const q=append(world,bytes);
    l.cuts.add(key(x,y,z));
    broadcast(world,{t:"vox_op",q,by:c.id,n:-1,o:bytes.toString("base64")});
    return true;
  }
  return { handle, mine, mayDig, LIMITS: V };
}
