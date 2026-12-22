import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { resolve,join } from "node:path";

// Private single-use verifier over pipes. Only its verdict can authorize entry.
// A proof never moves between sockets, even if both belong to the same user.
export function pcProof(send,env=process.env,now=Date.now) {
  const dir=env.OW_PROOF_DIR && resolve(env.OW_PROOF_DIR);
  const exe=dir && join(dir,process.platform==="win32"?"OpenWorldProof.exe":"OpenWorldProof");
  const enabled=!!exe && [exe,join(dir,"roots.pem"),join(dir,"issuing.pem")].every(f=>existsSync(f));
  const pending=new Map();
  const local=c=>env.OW_PROOF_LOCAL==="1" && !env.RENDER &&
    ["127.0.0.1","::1","::ffff:127.0.0.1"].includes(c.ws?._socket?.remoteAddress);
  function available(c){return enabled && !!c.user && !c.guest && (local(c)||!!c.verifiedSteam);}
  function stop(c){
    const p=pending.get(c); if(!p)return;
    pending.delete(c);clearTimeout(p.timer);
    p.process?.kill();
  }
  function result(c,ok=false,b=false){
    stop(c);
    send(c.ws,{t:"pc_result",verified:ok,secureBoot:b});
  }
  function handle(c,m){
    if(!available(c)||!c.authed)return;
    let p=pending.get(c);
    if(m.t==="pc_start"){
      if(p || c.nextPC>now() || pending.size>=6)return result(c);
      c.nextPC=now()+15000;
      p={id:randomUUID(),user:c.user,steam:c.verifiedSteam,step:0,data:""};
      p.timer=setTimeout(()=>result(c),45000);
      pending.set(c,p);
      send(c.ws,{t:"pc_request",id:p.id});
      return;
    }
    if(!p || m.id!==p.id)return;
    if(m.t==="pc_cancel")return stop(c);
    if(m.t!=="pc_part" || m.step!==p.step || (m.step!==0 && m.step!==2) ||
      typeof m.part!=="string" || !/^[ -~]{1,9000}$/.test(m.part) || typeof m.more!=="boolean" ||
      (m.more && m.part.length!==9000) || p.data.length+m.part.length>(m.step===0?65536:250000))return result(c);
    p.data+=m.part;
    if(m.more)return;
    const line=p.data;p.data="";p.step++;
    if(p.step===1){
      const env={GOMEMLIMIT:"48MiB",GOMAXPROCS:"1"};
      if(process.platform==="win32")env.SystemRoot=process.env.SystemRoot;
      const proc=p.process=spawn(exe,["verify",dir],{env,stdio:["pipe","pipe","ignore"],windowsHide:true});
      const fail=()=>{if(pending.get(c)===p)result(c);};
      proc.once("error",fail);proc.once("close",fail);proc.stdin.on("error",fail);
      createInterface({input:proc.stdout}).on("line",reply=>{
        if(pending.get(c)!==p)return;
        if(c.user!==p.user||c.verifiedSteam!==p.steam||!c.authed||!available(c))return fail();
        if(p.step===1 && reply.length<=4096){
          p.step=2;
          return send(c.ws,{t:"pc_challenge",id:p.id,challenge:reply});
        }
        let verdict; try{verdict=JSON.parse(reply);}catch{return fail();}
        if(p.step!==3 || verdict.TPM2!==true || typeof verdict.SecureBoot!=="boolean")return fail();
        c.hardware={until:now()+300000,secureBoot:verdict.SecureBoot};
        result(c,true,verdict.SecureBoot);
      });
    }
    p.process.stdin.write(line+"\n");
  }
  return {enabled,available,handle,stop};
}
