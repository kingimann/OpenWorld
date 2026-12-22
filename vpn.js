import { isIP,BlockList } from "node:net";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export function readRanges(a,b){
  const ranges=new BlockList();
  for(const [n,data] of [[4,a],[6,b]]){
    const lines=data.trim().split(/\r?\n/);
    if(!data.trim() || lines.length>100000)throw Error("Invalid VPN list size");
    for(const row of lines){
      const match=/^([a-f0-9.:]+)\/(\d{1,3})$/i.exec(row);
      if(!match||isIP(match[1])!==n||+match[2]<(n===4?8:16))throw Error("Invalid VPN network");
      ranges.addSubnet(match[1],+match[2],n===4?"ipv4":"ipv6");
    }
  }
  return ranges;
}

// Direct connections always use the TCP peer. For a known reverse proxy,
// configure its exact trusted hop count. Ignore player-supplied leading values.
export function sourceIP(req,env=process.env){
  const count=Number(env.OW_PROXY_HOPS??(env.RENDER?NaN:0));
  if(!Number.isInteger(count)||count<0||count>6)return "";
  const ip=count?String(req?.headers?.["x-forwarded-for"]||"").split(",").at(-count)?.trim():req?.socket?.remoteAddress;
  if(!ip||!isIP(ip))return "";
  if(count && env.RENDER && req.headers["cf-connecting-ip"]!==ip)return "";
  return ip;
}

export function vpnChecks(env=process.env,now=Date.now){
  let ranges,until=0;
  function reload(){
    try{
      const {v4,v6,updated}=JSON.parse(readFileSync(join(env.OW_VPN_DIR,"vpn.json"),"utf8"));
      if(!Number.isSafeInteger(updated)||updated>now())throw Error();
      ranges=readRanges(v4,v6);until=updated+7*86400000;
    }catch{console.warn("VPN data unavailable. Restricted joins need a current local list.");}
  }
  if(env.OW_VPN_DIR){reload();setInterval(reload,3600000).unref();}
  if(env.RENDER==="true" && env.OW_VPN_DIR){
    const updater=fileURLToPath(new URL("./vpn-update.js",import.meta.url));
    setInterval(()=>execFile(process.execPath,[updater],{timeout:90000,env:{OW_VPN_DIR:env.OW_VPN_DIR}},err=>{
      if(err)console.warn("VPN refresh failed. Keeping last valid data until expiration.");
      else reload();
    }),86400000).unref();
  }
  function available(){return !!ranges&&now()<until&&(!env.RENDER||/^[1-6]$/.test(env.OW_PROXY_HOPS));}
  function denied(c,w){
    if(!w.blockVpn)return null;
    const ip=c.sourceIP;
    if(!available()||!ip||!isIP(ip))return "This server needs a current network check. Try another server.";
    return ranges.check(ip,isIP(ip)===4?"ipv4":"ipv6")?"This server blocks known VPN networks. Disconnect your VPN or choose another server.":null;
  }
  return {available,denied};
}
