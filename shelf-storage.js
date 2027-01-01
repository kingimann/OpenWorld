import { FIRST_SHOE, APPAREL_END, IMPACT_TOOLS, WALKIE, SPARES } from "./weapon-table.js";

// Shelving keeps its transform and finish in fx.data, and its contents in
// server-owned fx.state. Older keepers could submit arbitrary FX states.
export const isShelf = (r) => r?.cat === "fx" && (r.kind === "Shelving" || r.kind === "Camp");

export function savedShelfState(text) {
  if (!text) return "";
  try {
    const s = JSON.parse(text);
    if (s?.shelfStorage === true && Number.isInteger(s.rev) && s.rev >= 0 && Array.isArray(s.items)) return text;
  } catch { /* obsolete effect state */ }
  return "";
}

// Phones 66-69 and lockpick 70 each use one cell.
// InventoryModel.cs footprints and stack limits. The normal cleanItem and
// ODHash checks still decide which IDs may travel over the network.
const width = [0,1,1,1,2,1,1,1,1,1,1,2,2,2,2,3,3,1,1,1,1,3,3,3,1,2,4,4,1,2,1,1,1,1,1,2,1,2,2,2,1,1,1,1,2,1,4,4,1,1,2,2,2,2,2,2,2,4,4,4,4,4,4,4,4,0,1,1,1,1,1];
const height = [0,2,1,1,1,1,1,2,1,1,3,2,2,2,2,3,1,2,1,1,1,1,1,1,4,1,2,2,1,1,1,1,2,2,1,1,1,1,1,1,4,1,1,1,2,1,1,1,1,1,3,1,2,1,1,1,1,2,2,2,2,2,2,2,2,0,1,1,1,1,1];
const limit = [0,1,4,10,5,10,4,1,1,10,1,1,1,1,1,1,1,20,50,90,36,1,1,1,1,1,1,1,4,2,6,6,3,1,4,1,3,1,2,1,1,20,6,6,3,10000,1,1,3,3,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,0,1,1,1,1,1];
for (const table of [width, height, limit]) table.push(...Array(12).fill(1)); // optics, muzzle, rail, wrap
width.push(2,2,2); height.push(1,1,1); limit.push(1,1,1); // knives
for (const table of [width, height, limit]) table.push(1,1,1); // grip sleeves
for (let id = FIRST_SHOE; id < APPAREL_END; id++) { width[id] = height[id] = 2; limit[id] = 1; }
for (const id of IMPACT_TOOLS) { width[id] = height[id] = 2; limit[id] = 1; }
width[65]=4; height[65]=1; limit[65]=1;
width[92]=1; height[92]=2; limit[92]=1;
for(const id of SPARES) width[id]=height[id]=limit[id]=1;
for(const id of [706,707,708,709]){ width[id]=id===706?1:2;height[id]=id===707?3:id===708?2:1;limit[id]=1; }
width[WALKIE]=height[WALKIE]=limit[WALKIE]=1;
width[577]=height[577]=1; limit[577]=12;
const pockets = [[3,2],[4,2],[4,3],[5,4],[7,6]];

// Check before touching the ledger. Dropping invalid entries, clipping counts
// or packing out-of-bounds items into another cell can silently lose a stack.
export function validShelfGrid(raw, items, w=8, h=4, nested=false) {
  if (raw.length !== items.length || items.length > w*h) return false;
  const slots = new Uint8Array(w*h);
  for (const [index, item] of items.entries()) {
    const { id, x, y, a, r } = item;
    const input = raw[index];
    if (!width[id] || a > limit[id] || (input.a ?? 1) !== a ||
        (input.x ?? 0) !== x || (input.y ?? 0) !== y ||
        (input.r != null && typeof input.r !== "boolean")) return false;
    const dx = r ? height[id] : width[id], dy = r ? width[id] : height[id];
    if (x+dx>w || y+dy>h) return false;
    for (let row=y; row<y+dy; row++) for (let col=x; col<x+dx; col++) {
      if (slots[row*w+col]) return false;
      slots[row*w+col] = 1;
    }
    if (input.inner != null && !Array.isArray(input.inner)) return false;
    if (input.inner?.length) {
      const size = pockets[id-11];
      if (nested || !size || !validShelfGrid(input.inner, item.inner || [], ...size, true)) return false;
    }
  }
  return true;
}
