// Server-only contact damage for placed fire. The caller is the existing
// survival tick. No client-provided damage amounts, victim IDs, or hit events.
const snapshots = new WeakMap();
const nextHit = new WeakMap();
const clamp = (n, min, max, fallback) => Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
const position = p => p && [p.x, p.y, p.z].every(Number.isFinite);

// Inverse of a Unity world transform. Euler composition is Z, X, Y.
function localSpace(r) {
  const radians = value => Number.isFinite(value) ? value * Math.PI / 180 : 0;
  const x = radians(r.rx), y = radians(r.ry), z = radians(r.rz);
  const cx = Math.cos(x), sx = Math.sin(x), cy = Math.cos(y), sy = Math.sin(y), cz = Math.cos(z), sz = Math.sin(z);
  const scale = a => a > 0 ? clamp(a, .1, 1000, 1) : 1;
  const w = scale(r.sx), h = scale(r.sy), d = scale(r.sz);
  return p => {
    const dx = p.x - r.x, dy = p.y - r.y, dz = p.z - r.z;
    const ax = cy * dx - sy * dz, az = sy * dx + cy * dz;
    const by = cx * dy + sx * az;
    return { x: (cz * ax + sz * by) / w, y: (cz * by - sz * ax) / h, z: (cx * az - sx * dy) / d };
  };
}

// Share one immutable list across players in the same tick. Exclude malformed
// records and visual-only emitters even if an old map predates validation.
function burning(world, placed, now) {
  const old = snapshots.get(world);
  if (old && now >= old.time && now - old.time < 50) return old.fires;
  const fires = [], pools = [];
  for (const r of placed.list(world, "fx")) {
    if (!position(r) || (r.kind !== "Blaze" && r.kind !== "Water") || typeof r.data !== "string") continue;
    let d;
    try { d = JSON.parse(r.data); } catch { continue; }
    if (!d || d.on === false) continue;
    if (r.kind === "Water") {
      const local = localSpace(r), width = clamp(d.width, .5, 60, 4), length = clamp(d.length, .5, 60, 4), depth = clamp(d.depth, .15, 10, 1);
      pools.push(p => {
        const q = local(p);
        return q.y >= -depth && q.y <= .006 && Math.abs(q.x) <= width / 2 && Math.abs(q.z) <= length / 2;
      });
    } else if (d.damage === true) {
      fires.push({ base: { x: r.x, y: r.y + .04, z: r.z }, local: localSpace(r),
        height: clamp(d.height, .2, 6, 1), radius: clamp(d.width, .25, 8, 1) * .45 + .11,
        intensity: clamp(d.intensity, .2, 2, 1) });
    }
  }
  const active = fires.filter(f => !pools.some(contains => contains(f.base)));
  snapshots.set(world, { time: now, fires: active });
  return active;
}

export function fireDamage(world, client, placed, now = Date.now()) {
  if (!world || world.draft || !placed?.list || !client || client.draft || client.vehicle ||
      (client.hp ?? 100) <= 0 || client.shieldUntil > now || !position(client.state)) return 0;
  const last = nextHit.get(client);
  if (last && last.world === world && last.until > now) return 0;
  let heat = 0;
  for (const fire of burning(world, placed, now)) {
    const q = fire.local(client.state);
    if (q.y < -.64 || q.y > fire.height || q.x * q.x + q.z * q.z >= fire.radius * fire.radius) continue;
    heat = Math.max(heat, fire.intensity);
  }
  // Overlap cannot multiply damage. Four local 3 HP pulses per second.
  if (!heat) return 0;
  nextHit.set(client, { world, until: now + 950 });
  return Math.round(12 * heat);
}
