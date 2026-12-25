import { epicSubject } from "./eac-openworld.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { steamAccount, remote } from "./steamaccounts.js";
import { steamConfig } from "./steamauth.js";

const unavailable = "Easy Anti-Cheat is unavailable. Try again shortly.";
const refused = "Protection check failed. Restart OpenWorld Playtest through Steam.";
const linked = "Use your linked Steam account with access to OpenWorld Playtest.";
const plain = "Update OpenWorld Playtest in Steam and launch it through Steam.";

// This ID comes only from EOS Connect VerifyIdToken on the dedicated worker.
export async function ownsLinkedPlaytest(cfg, user, steamId, steam=steamConfig(), fetchFn=fetch) {
  if (!/^[0-9]{17}$/.test(steamId) || !steam.apiKey || steam.playtestId !== "5930730") return false;
  let match;
  if (steam.edgeToken) {
    const res=await remote(fetchFn,cfg.url+"/functions/v1/openworld-steam",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+steam.edgeToken},
      body:JSON.stringify({action:"verify",user,steamId})
    });
    if (!res.ok) return false;
    match=await res.json();
  } else match=await steamAccount(cfg,fetchFn,"verify",user,steamId);
  if(match?.matches!==true)return false;
  const query=new URLSearchParams({key:steam.apiKey,appid:steam.playtestId,steamid:steamId});
  const res=await remote(fetchFn,"https://partner.steam-api.com/ISteamUser/CheckAppOwnership/v4/?"+query);
  return res.ok && (await res.json())?.appownership?.ownsapp===true;
}

export function launchVerifier() {
  const worker=new EventEmitter();
  const win=process.platform==="win32";
  const exe=fileURLToPath(new URL(win?"./eac/bin/dev/Verifier.exe":"./eac/bin/live/Verifier",import.meta.url));
  const env={};
  for(const k of ["EOS_SERVER_ID","EOS_SERVER_SECRET","SystemRoot","TEMP","TMP","PATH","HOME","LANG","LD_LIBRARY_PATH"])
    if(process.env[k]) env[k]=process.env[k];
  if(!win)env.DOTNET_ROOT=fileURLToPath(new URL("./eac/vendor/dotnet",import.meta.url));
  const child=spawn(exe,[],{env,stdio:["pipe","pipe","ignore"],windowsHide:true});
  let closed=false, last=Date.now();
  worker.ready=false;
  function lost(){
    if(closed)return;
    closed=true;worker.ready=false;clearInterval(watch);
    worker.emit("lost");
    if(child.exitCode===null)child.kill();
  }
  const watch=setInterval(()=>{if(Date.now()-last>15000)lost();},2000);
  child.once("error",lost);child.once("exit",lost);
  child.stdin.on("error",lost);
  createInterface({input:child.stdout}).on("line",line=>{
    if(closed)return;
    let m;
    try { m=JSON.parse(line); } catch { return lost(); }
    if(m.op==="ready"||m.op==="pulse"){last=Date.now();if(m.op==="ready")worker.ready=true;return;}
    worker.emit("event",m);
  });
  worker.write=m=>{
    if(!worker.ready || !child.stdin.writable || child.stdin.writableLength>4*1024*1024){lost();return false;}
    child.stdin.write(JSON.stringify(m)+"\n");
    return true;
  };
  worker.stop=()=>{if(!closed)child.stdin.end();};
  return worker;
}

// Wait before restoring saves or replacing a previous login. A fresh server handle
// belongs to exactly one socket for its lifetime, including after entering a world.
export function createProtection({mode="off", worker, identity, verify, send, fail, timeout=95000}) {
  if(!["off","staged","required"].includes(mode))throw Error("Invalid EAC mode");
  const enabled=mode!=="off";
  if(enabled)worker??=launchVerifier();
  const peers=new Map(), sockets=new Map();
  let seq=0;
  const current=p=>peers.get(p.id)===p && p.ws.readyState===1;
  function remove(ws){
    const p=sockets.get(ws);
    if(!p)return;
    identity?.revoke(p);
    peers.delete(p.id);sockets.delete(ws);clearTimeout(p.timer);
    p.resolve(false);
    if(worker.ready && p.submitted)worker.write({op:"close",id:p.id});
  }
  function reject(p,reason=refused){
    if(!peers.has(p.id))return;
    remove(p.ws);
    if(p.ws.readyState===1)fail(p.ws,reason);
  }
  function post(p,op,fields={}){
    if(!worker.write({op,id:p.id,...fields}))reject(p,unavailable);
  }
  function start(ws,user,version) {
    const itch=version===2 || version===3 || version===4;
    if(itch && (!enabled || !identity?.enabled(user))){
      fail(ws,"Protected itch.io multiplayer is unavailable for this account.");return false;
    }
    if(!enabled || (mode==="staged" && !itch && version!==1))return true;
    if((!itch && version!==1) || user.guest || !/^[a-f0-9-]{36}$/i.test(user.id)){fail(ws,plain);return false;}
    if(!worker.ready || peers.size>=512 || sockets.has(ws)){fail(ws,unavailable);return false;}
    return new Promise(resolve=>{
      const p={id:++seq,user:user.id,ws,itch,platform:itch?version-1:1,resolve,stage:"challenge",chunks:[],budget:256,at:Date.now()};
      p.timer=setTimeout(()=>reject(p,"Easy Anti-Cheat timed out. Restart the game through Steam."),timeout);
      peers.set(p.id,p);sockets.set(ws,p);
      send(ws,itch?{t:"eac_challenge",ticket:identity.issue(p)}:{t:"eac_challenge"});
    });
  }
  function handle(ws,m){
    const p=sockets.get(ws);
    if(!p)return;
    const now=Date.now();
    p.budget=Math.min(256,p.budget+(now-p.at)*0.12);p.at=now;
    if(--p.budget<0)return reject(p);
    if(m.t==="eac_renew" && p.itch && p.stage==="ready"){
      if(p.lastRenew && now-p.lastRenew<30000)return reject(p);
      p.lastRenew=now;
      send(ws,{t:"eac_ticket",ticket:identity.issue(p)});return;
    }
    if(m.t==="eac_proof" && p.stage==="challenge"){
      if(typeof m.user!=="string" || !/^[0-9a-f]{32}$/i.test(m.user) || typeof m.proof!=="string" ||
         !/^[A-Za-z0-9_.-]{32,14000}$/.test(m.proof))return reject(p);
      p.stage="verifying";p.submitted=true;
      return post(p,"verify",{user:m.user,proof:m.proof,platform:p.platform,openworld:p.itch});
    }
    if(m.t==="eac_begin" && p.stage==="verified"){
      p.stage="registered";return post(p,"register");
    }
    if(m.t!=="eac_data" || !["registered","ready"].includes(p.stage) ||
       typeof m.data!=="string" || m.data.length>10924 || !m.data.length || typeof m.more!=="boolean")
      return reject(p);
    const b=Buffer.from(m.data,"base64");
    if(b.toString("base64")!==m.data || b.length>8192 || !b.length || (m.more && b.length!==8192) ||
       (p.chunks.length===7 && m.more))return reject(p);
    p.chunks.push(b);
    if(m.more)return;
    const data=Buffer.concat(p.chunks).toString("base64");p.chunks=[];
    post(p,"data",{data});
  }
  worker?.on("lost",()=>{for(const p of [...peers.values()])reject(p,unavailable);});
  worker?.on("event",async m=>{
    const p=peers.get(m.id);
    if(!p||!current(p))return;
    if(m.op==="openid" && p.itch && p.stage==="verifying" && m.data===epicSubject(p.user)){
      identity.revoke(p);
      p.stage="verified";send(p.ws,{t:"eac_verified"});return;
    }
    if(m.op==="verified" && !p.itch && p.stage==="verifying" && typeof m.data==="string" && /^\d{17}$/.test(m.data)){
      p.stage="account";
      let ok;
      try {ok=await verify(p.user,m.data);}catch{return reject(p,unavailable);}
      if(!current(p))return;
      if(ok!==true)return reject(p,linked);
      p.verifiedSteam=m.data;
      p.stage="verified";send(p.ws,{t:"eac_verified"});return;
    }
    if(m.op==="data" && (p.stage==="registered" || p.stage==="ready")){
      const data=Buffer.from(m.data,"base64");
      if(!data.length || data.length>65536)return reject(p);
      for(let off=0;off<data.length;off+=8192)
        send(p.ws,{t:"eac_data",data:data.subarray(off,off+8192).toString("base64"),more:off+8192<data.length});
      return;
    }
    if(m.op==="remote" && p.stage==="registered"){
      p.stage="ready";clearTimeout(p.timer);
      send(p.ws,{t:"eac_ready"});p.resolve(true);return;
    }
    reject(p);
  });
  return {start,remove,handle,has:ws=>sockets.has(ws),verifiedSteam:ws=>sockets.get(ws)?.verifiedSteam,stop:()=>worker?.stop(),
    health:()=>({mode,ready:enabled && worker.ready})};
}
