import { createHash, randomBytes } from "node:crypto";

// Epic's UserInfo provider gets only an opaque, short-lived login ticket.
// Never forward a Supabase bearer token, email, profile name or Steam ID.
export function epicSubject(id) {
  return createHash("sha256").update("openworld-eos-v1:"+id.toLowerCase()).digest("hex").slice(0,32);
}

export function openWorldIdentity({allow="",now=Date.now}={}) {
  const ids = new Set(allow.split(",").map(x=>x.trim().toLowerCase()).filter(Boolean));
  const tickets = new Map();
  const enabled = user => user.confirmed===true && !user.guest &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(user.id) &&
    (ids.has(user.id.toLowerCase()) || allow==="confirmed");
  function issue(peer) {
    revoke(peer);
    const key=randomBytes(32).toString("hex");
    tickets.set(key,{peer,until:now()+60000});
    peer.epicTicket=key;
    return key;
  }
  function revoke(peer) {
    if(peer.epicTicket) tickets.delete(peer.epicTicket);
    peer.epicTicket=null;
  }
  function route(req,res) {
    if (req.url!=="/auth/eos/userinfo")return false;
    const key=/^Bearer ([0-9a-f]{64})$/i.exec(req.headers.authorization||"")?.[1];
    const ticket=req.method==="GET" && key && tickets.get(key);
    res.setHeader("Cache-Control","no-store");
    res.setHeader("Content-Type","application/json");
    if(!ticket || ticket.until<=now() || ticket.peer.ws.readyState!==1){
      if(ticket)revoke(ticket.peer);
      res.setHeader("WWW-Authenticate",'Bearer error="invalid_token"');
      res.writeHead(401);res.end('{"error":"invalid_token"}');return true;
    }
    const sub=epicSubject(ticket.peer.user);
    revoke(ticket.peer);
    res.end(JSON.stringify({sub,nickname:"Player"+sub.slice(0,8)}));
    return true;
  }
  return {enabled,issue,revoke,route};
}
