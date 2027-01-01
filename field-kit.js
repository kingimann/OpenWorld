// Transient room interactions. No restraint or request survives a disconnect.
export function createFieldKit({servers,send,broadcast,ac,now=Date.now}){
  const active=new Set(), wearing=new Set();
  const ready=(c,w)=>w && c && c.room===w.id && w.players.get(c.id)===c && c.fieldKit &&
      !c.draft && !c.draftJoining && !c.replaced && !c.blueprintBusy && c.state && (c.hp??100)>0;
  const near=(a,b)=>a && b && Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)<=2.3;
  const held=c=>!c.vehicle && !c.restraint && c.state?.prop===706 && ac.holds(c,706);
  const status=(c,msg)=>send(c.ws,{t:"kit_note",msg});
  const look=c=>({t:"kit_look",id:c.id,hat:!!c.softHat,glasses:!!c.frames});
  const note=r=>({t:"kit_bound",id:r.target.id,npc:r.npc,by:r.by.id,seconds:Math.max(0,(r.until-now())/1000)});
  function free(r){
    if(!r || !active.delete(r))return;
    r.target.restraint=null;
    r.target.cuffGrace=now()+12000;
    broadcast(r.w,{...note(r),seconds:0});
  }
  function leave(c,w){
    c.offer=null;c.fieldKit=false;c.kitSync=0;
    for(const r of active)if(r.target===c || r.by===c)free(r);
    if(w)for(const p of w.players.values())if(p.offer?.by===c)p.offer=null;
    wearing.delete(c);c.softHat=c.frames=false;
  }
  function tick(){
    for(const r of active){
      const {target:t,by,w,npc}=r;
      if(now()>=r.until || !ready(by,w) || !ac.holds(by,706) || (r.forced && !w.pvp) ||
        (npc ? t.down || w.npcs?.get(t.id)!==t : !ready(t,w) || t.vehicle))free(r);
    }
    for(const c of wearing){
      const w=servers.get(c.room);
      if(!w || w.players.get(c.id)!==c){wearing.delete(c);continue;}
      const h=c.softHat && ac.holds(c,708),g=c.frames && ac.holds(c,709);
      if(h!==c.softHat || g!==c.frames){c.softHat=h;c.frames=g;broadcast(w,look(c));}
      if(!h&&!g)wearing.delete(c);
    }
  }
  function bind(w,by,t,npc,forced){
    if(!ready(by,w) || !held(by) || !t || t===by || t.restraint || t.cuffGrace>now() ||
       (npc ? t.down || now()-t.seenAt>4500 || !t.seenAt : !ready(t,w) || t.vehicle || (forced && !w.pvp)) ||
       !near(by.state,npc?t:t.state))return status(by,"Move closer to an available target.");
    for(const r of active)if(r.by===by)return status(by,"Release your handcuffs first.");
    const r={target:t,by,w,npc,forced,until:now()+30000,anchor:npc?null:{x:t.state.x,y:t.state.y,z:t.state.z}};
    active.add(r);t.restraint=r;t.offer=null;
    broadcast(w,note(r));
  }
  function handle(c,m){
    if(!["kit_hello","kit_wear","kit_cuff","kit_answer"].includes(m.t))return false;
    const w=servers.get(c.room);
    if(!w || w.players.get(c.id)!==c || c.replaced || c.draft || c.draftJoining)return true;
    if(m.t==="kit_hello"){
      if(c.kitSync>now())return true;
      c.kitSync=now()+1000;c.fieldKit=true;
      for(const p of wearing)if(p.room===w.id)send(c.ws,look(p));
      for(const r of active)if(r.w===w)send(c.ws,note(r));
      return true;
    }
    if(!ready(c,w) || (m.t!=="kit_answer" && c.kitAt>now()))return true;
    c.kitAt=now()+220;
    if(m.t==="kit_answer"){
      const offer=c.offer;
      if(!offer || offer.by.id!==m.id || offer.until<now())return true;
      c.offer=null;
      if(m.accept===true)bind(w,offer.by,c,false,false);
      else status(offer.by,"Handcuffs declined.");
      return true;
    }
    if(c.restraint)return true;
    if(m.t==="kit_wear"){
      if((m.item!==708 && m.item!==709) || !ac.holds(c,m.item))return true;
      if(m.item===708)c.softHat=!c.softHat;else c.frames=!c.frames;
      wearing.add(c);broadcast(w,look(c));return true;
    }
    if(!held(c) || typeof m.id!=="string" || m.id.length>100)return true;
    const npc=m.npc===true,t=npc?w.npcs?.get(m.id):w.players.get(m.id);
    if(!t || t===c || !near(c.state,npc?t:t.state)){status(c,"Get closer to the person.");return true;}
    if(t.restraint?.by===c){free(t.restraint);return true;}
    if(npc || m.force===true){
      if(!npc && !w.pvp)status(c,"Force is only available in PvP.");
      else bind(w,c,t,npc,!npc);
    }else if(!ready(t,w) || t.vehicle || t.restraint || t.cuffGrace>now() ||
             c.nextAsk>now() || t.offer?.until>now())status(c,"This player is unavailable.");
    else{
      c.nextAsk=now()+10000;t.offer={by:c,until:now()+8000};
      send(t.ws,{t:"kit_offer",id:c.id,name:c.name});status(c,"Waiting for consent.");
    }
    return true;
  }
  function blocks(c,m){
    return !!c.restraint && /^(?:hit$|hurt$|fire$|npc_hit$|npc_claim$|npc_strike$|lockpick$|emote$|drop$|take$|grenade_throw$|fireworks$|kit_use$|bag_drop$|door$|chest$|bed$|veh_|vox_|build_|harvest_hit|gear$|use_kit|draft_on|shop_trade|trade_|fx_)/.test(m.t);
  }
  function limit(c,s){
    if(!c.restraint)return;
    const a=c.restraint.anchor;
    Object.assign(s,{x:a.x,y:a.y,z:a.z,vx:0,vz:0,mx:0,my:0,r:-1,f:0});
    delete s.cover;delete s.prop;delete s.va;
  }
  return {handle,tick,leave,blocks,limit};
}
