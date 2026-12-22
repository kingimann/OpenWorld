// Pose samples can be superseded. Edges carried in the same packet cannot.
// r=9 means a held prone stance, not a new request on every sample.
export function replaceablePose(m) {
  return m.t === "s" && !(m.f & 28) && (m.r == null || m.r === -1 || m.r === 9);
}

// A snapshot describes the pose now. Replaying stale actions on joining or
// returning from a disconnect makes an idle person jump again on other peers.
export function standingState(state) {
  if (!state) return {};
  const { va, ...standing } = state;
  return { ...standing, f: state.f & ~28, r: state.r === 9 ? 9 : -1 };
}

// Visuals only. Phase (thousandths), style (rail or sill), top height and
// the hand contact relative to the transmitted root (millimetres).
// No endpoint, speed override or other player's identity can be supplied.
export function vaultPose(va) {
  if (!Array.isArray(va) || va.length !== 6 || !va.every(Number.isInteger)) return;
  const [phase, style, height, dx, dy, dz] = va;
  if (phase < 0 || phase > 1000 || (style !== 0 && style !== 1) ||
      height < 390 || height > 1460 || dy < -300 || dy > 2500 ||
      Math.hypot(dx, dz) > 2400) return;
  return [phase, style, height, dx, dy, dz];
}

// An optional pose only, in percentages. The regular movement and combat
// checks always use the accepted player root, never an offset from the client.
export function coverPose(cover) {
  if (!Array.isArray(cover) || cover.length !== 3 || !cover.every(Number.isInteger)) return;
  const [lean, rise, weight] = cover;
  if (Math.abs(lean) > 100 || rise < 0 || rise > 100 || weight < 1 || weight > 100) return;
  return [lean, rise, weight];
}
