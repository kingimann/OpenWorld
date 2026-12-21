// Pose samples can be superseded. Edges carried in the same packet cannot.
// r=9 means a held prone stance, not a new request on every sample.
export function replaceablePose(m) {
  return m.t === "s" && !(m.f & 28) && (m.r == null || m.r === -1 || m.r === 9);
}

// A snapshot describes the pose now. Replaying stale actions on joining or
// returning from a disconnect makes an idle person jump again on other peers.
export function standingState(state) {
  if (!state) return {};
  return { ...state, f: state.f & ~28, r: state.r === 9 ? 9 : -1 };
}
