// Phone metadata only. No message bodies or account numbers are retained here.
// The regular whisper path stays compatible with clients without phone chats.
import { randomUUID } from "node:crypto";

// Handset pictures are fixed-size 120x160 BC1 thumbnails, never URLs or
// arbitrary file formats. One photo fits the existing 16 KiB frame limit.
export function validPhoneArt(value) {
  return typeof value === "string" && (/^gif:[0-7]$/.test(value) ||
    (value.length === 12804 && /^pic:[A-Za-z0-9+/]+$/.test(value)));
}

export function createPhoneChat({ byUser, send, blocks, mutes, clean }) {
  const groups = new Map(), records = new Map();
  const online = c => c?.authed && !c.guest && c.phoneNumber && byUser.get(c.user) === c;
  const available = c => online(c) && c.phoneChat;
  const emit = (c, packet) => send(c.ws, { t:"phone_chat", ...packet });
  const error = (c, m, reason) => emit(c, {op:"error", action:m.op, group:typeof m.group==="string"?m.group.slice(0,36):"", reason});
  const muted = c => (mutes.get(c.user) || 0) > Date.now();
  const maxAge = 7*86400000;
  let nextClean = 0;
  function prune(now) {
    if (now < nextClean) return;
    nextClean=now+60000;
    for(const [id,g] of groups) if(now-g.at>maxAge) groups.delete(id);
    for(const [id,r] of records) if(now-r.at>maxAge || (r.group && !groups.has(r.group))) records.delete(id);
  }
  function remember(mid, sender, audience, group="") {
    if (records.size>=16000) records.delete(records.keys().next().value);
    records.set(mid,{sender,group,at:Date.now(),audience:new Set(audience),delivered:new Set(),seen:new Set(),likes:new Set()});
  }
  function whisper(out,c,target) {
    if (!online(c) || !online(target)) return;
    out.receipts=true;
    remember(out.mid,c.user,[target.user]);
  }
  function status(mid,r,user) {
    const mine=r.sender===user;
    return {mid,group:r.group,peer:r.group?"":(mine?[...r.audience][0]:r.sender),
      total:r.audience.size,delivered:mine?r.delivered.size:0,seen:mine?r.seen.size:0,
      liked:r.likes.has(user),likes:r.likes.size};
  }
  function visible(r,c) {
    if (!available(c) || !(c.user===r.sender || r.audience.has(c.user))) return false;
    if (r.group && !groups.get(r.group)?.members.has(c.user)) return false;
    const sender=byUser.get(r.sender);
    return !c.blocked?.has(r.sender) && (!sender || !blocks(sender,c));
  }
  function state(g,c,created=false) {
    const names=[];
    for (const [id,name] of g.members) {
      if(c.blocked?.has(id) || blocks(c,byUser.get(id))) continue;
      names.push(id===c.user?"You":name);
    }
    emit(c,{op:"group",group:g.id,title:g.title,names,created});
  }
  function notify(g,creator) {
    for (const id of g.members.keys()) {
      const c=byUser.get(id);
      if(available(c)) state(g,c,c===creator);
    }
  }
  function handle(c,m) {
    if(!online(c)) return;
    const now=Date.now();
    prune(now);
    c.threadBudget=Math.min(36,(c.threadBudget??36)+(now-(c.threadAt||now))/125);
    c.threadAt=now;
    if(c.threadBudget<1)return;
    c.threadBudget--;
    if(m.op==="sync"){
      if(now<c.nextThreadSync)return;
      c.nextThreadSync=now+1000;
      c.phoneChat=true;
      for(const g of groups.values())if(g.members.has(c.user))state(g,c);
      const updates=[];
      for(const [mid,r] of records)if(visible(r,c))updates.push(status(mid,r,c.user));
      for(let i=Math.max(0,updates.length-160);i<updates.length;i+=40)
        emit(c,{op:"status",updates:updates.slice(i,i+40)});
      return;
    }
    if(!c.phoneChat)return;
    if(m.op==="read" || m.op==="received"){
      if(!Array.isArray(m.ids)||m.ids.length>80)return;
      const batches=new Map();
      for(const mid of m.ids){
        const r=records.get(mid);
        if(!r || !r.audience.has(c.user) || !visible(r,c))continue;
        const read=m.op==="read";
        if(read?r.seen.has(c.user):r.delivered.has(c.user))continue;
        r.delivered.add(c.user);
        if(read)r.seen.add(c.user);
        const author=byUser.get(r.sender);
        if(!visible(r,author))continue;
        if(!batches.has(author))batches.set(author,[]);
        batches.get(author).push(status(mid,r,r.sender));
      }
      for(const [author,updates] of batches)emit(author,{op:"status",updates});
      return;
    }
    if(m.op==="leave"){
      const g=groups.get(m.group);
      if(g?.members.delete(c.user)){
        if(g.members.size===0)groups.delete(g.id);
        else notify(g);
      }
      emit(c,{op:"left",group:typeof m.group==="string"?m.group.slice(0,36):""});
      return;
    }
    if(muted(c))return error(c,m,"Messaging is muted.");
    if(m.op==="like"){
      const r=records.get(m.mid);
      if(!r || !visible(r,c) || typeof m.liked!=="boolean")return error(c,m,"Reaction unavailable.");
      if(r.likes.has(c.user)===m.liked)return;
      if(m.liked)r.likes.add(c.user);else r.likes.delete(c.user);
      for(const id of [r.sender,...r.audience]){
        const p=byUser.get(id);
        if(visible(r,p) && !blocks(c,p))emit(p,{op:"status",updates:[status(m.mid,r,id)]});
      }
      return;
    }
    if(m.op==="create"){
      if(now<c.nextGroup)return error(c,m,"Wait a moment before creating another group.");
      c.nextGroup=now+4000;
      const title=typeof m.title==="string"?clean(m.title,28):"";
      if(!title || !Array.isArray(m.ids) || !m.ids.length || m.ids.length>7)return error(c,m,"Choose a name and 1 to 7 contacts.");
      const members=new Map([[c.user,c.name]]);
      for(const id of m.ids){
        const p=byUser.get(id);
        if(!available(p)||members.has(id)||[...members.keys()].some(u=>blocks(p,byUser.get(u))))
          return error(c,m,"Choose available contacts with active phone lines.");
        members.set(id,p.name);
      }
      if(groups.size>=2048 || [...members.keys()].some(id=>[...groups.values()].filter(g=>g.members.has(id)).length>=16))
        return error(c,m,"Group limit reached. Leave a group first.");
      const g={id:randomUUID(),members,title,at:now};
      groups.set(g.id,g);
      notify(g,c);
      return;
    }
    if(m.op!=="send")return;
    const g=groups.get(m.group);
    if(!g?.members.has(c.user))return error(c,m,"This group is no longer active.");
    const body=typeof m.text==="string"?clean(m.text,200):"";
    if(!body)return error(c,m,"Enter a message.");
    if(m.art && !validPhoneArt(m.art))return error(c,m,"Invalid phone attachment.");
    c.chatTokens=Math.min(5,(c.chatTokens??5)+(now-(c.chatAt||now))/1500);
    c.chatAt=now;
    if(c.chatTokens<1)return error(c,m,"You are sending messages too fast.");
    c.chatTokens--;
    const recipients=[...g.members.keys()].map(id=>byUser.get(id)).filter(p=>available(p)&&p!==c&&!blocks(c,p));
    if(!recipients.length)return error(c,m,"No other group member is online.");
    const mid=randomUUID(), ref=records.get(m.reply);
    const reply=ref?.group===g.id && visible(ref,c)?m.reply:"";
    remember(mid,c.user,recipients.map(p=>p.user),g.id);
    g.at=now;
    for(const p of [c,...recipients])
      emit(p,{op:"message",group:g.id,title:g.title,mid,from:c.user,name:c.name,text:body,...(m.art?{art:m.art}:{}),reply,total:recipients.length});
  }
  return {handle,whisper};
}
