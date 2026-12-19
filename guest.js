// Guest play: Supabase anonymous sign-in.
//
// The game signs a guest in with POST /auth/v1/signup and no email or
// password, so the guest holds a real Supabase token. /auth/v1/user then says
// is_anonymous: true. Guests have no profile row (friends.sql skips them), so
// their name comes from user_metadata.name.
//
// Guests can list, join and quick join servers, play, and make parties with
// players in the same server. They can't host servers, have friends or block,
// and never show in friends presence. GUEST_LIMIT caps how many are online at
// once (0, the default, means no separate cap).
//
// This is separate from ALLOW_GUESTS ("guest:Name" tokens), which is an
// unverified path for local tests only.

export const GUEST_LIMIT = Math.max(0, Number(process.env.GUEST_LIMIT) || 0);

export const GUEST_TEXT = {
  host: "Guests can join servers. Create an account to host one.",
  friends: "Create an account to add friends.",
  block: "Create an account to block players.",
  full: "Guest spots are full right now. Create an account, or try again in a few minutes.",
};

export const isAnonymous = (user) => user?.is_anonymous === true;

// The identity verify() returns for an anonymous user. cleanName is the
// server's username cleaner (3–20 letters, numbers or _).
export function guestIdentity(user, cleanName) {
  const digits = String(parseInt(String(user.id).replace(/[^0-9a-f]/gi, "").slice(-6), 16) % 10000).padStart(4, "0");
  const name = cleanName(user.user_metadata?.name, "Guest" + digits);
  return { id: user.id, name, username: name, role: "player", guest: true };
}

export function guestsOnline(byUser) {
  let n = 0;
  for (const c of byUser.values()) if (c.authed && c.guest) n++;
  return n;
}

// True when one more guest would go over GUEST_LIMIT.
export const guestsFull = (byUser) => GUEST_LIMIT > 0 && guestsOnline(byUser) >= GUEST_LIMIT;
