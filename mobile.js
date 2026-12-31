import { randomInt } from "node:crypto";

// An account owns its number. A phone in the pack never carries a player's
// line, messages or voice data through a sale or drop.
export const linePrice = 10;
export function validNumber(value) {
  return typeof value === "string" && /^[2-9][0-9]{9}$/.test(value);
}

export function createMobile({servers, byUser, charge, send, ac, blocks, muted}) {
  function active(c) {
    return c && c.authed && !c.guest && c.playerLoad === "ready" &&
      byUser.get(c.user) === c && servers.get(c.room)?.players.get(c.id) === c;
  }
  function request(c,m) {
    if (!Number.isSafeInteger(m.request)) return;
    const reply = (op,fields) => send(c.ws,{t:"mobile",request:m.request,op,...fields});
    const fail = reason => reply("error",{reason});
    if (!active(c)) return fail("Sign in and join a server.");
    if (m.op === "buy") {
      if (c.phoneNumber) return reply("line",{number:c.phoneNumber});
      if (c.survival || servers.get(c.room).creative)
        return fail("Buy your line outside Creative. It works in both modes.");
      if (m.price !== linePrice) return fail("Rejoin to refresh the line price.");
      if (![66,67,68,69].some(id=>ac.holds(c,id))) return fail("Carry a phone in your pack to buy a line.");
      if (!c.save || c.playerOwner !== c.user || !charge(c,linePrice)) return fail("You need more cash.");
      const occupied = new Set(Array.from(byUser.values(),p=>p.phoneNumber));
      let number;
      do { number = String(randomInt(2000000000,10000000000)); } while (occupied.has(number));
      c.save.phoneNumber=c.phoneNumber=number;
      c.saveDirty=true;
      return reply("line",{number});
    }
    if (m.op !== "find" || !c.phoneNumber || !validNumber(m.number)) return fail("Line unavailable.");
    const now = Date.now();
    if (now<c.lookupAfter) return fail("Wait a moment and try again.");
    c.lookupAfter=now+1200;
    // Only resolve an unambiguous peer, never return a list of numbers.
    const candidates=Array.from(byUser.values()).filter(p=>p.phoneNumber===m.number);
    const peer=candidates[0];
    if (candidates.length!==1 || !active(peer) || peer===c || blocks(c,peer) || muted(c.user))
      return fail("Line unavailable.");
    reply("found",{peer:peer.user,name:peer.name});
  }

  return {request};
}
