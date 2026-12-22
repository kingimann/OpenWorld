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

// Render's public ingress is behind Cloudflare. Never accept a client-provided
// prefix. Walk back only over known proxies to the address asserted by the edge.
// Reviewed against https://www.cloudflare.com/ips/ on 2026-12-22.
const edgeHops=readRanges(
  ["173.245.48.0/20","103.21.244.0/22","103.22.200.0/22","103.31.4.0/22",
   "141.101.64.0/18","108.162.192.0/18","190.93.240.0/20","188.114.96.0/20",
   "197.234.240.0/22","198.41.128.0/17","162.158.0.0/15","104.16.0.0/13",
   "104.24.0.0/14","172.64.0.0/13","131.0.72.0/22","10.0.0.0/8","172.16.0.0/12","192.168.0.0/16"].join("\n"),
  ["2400:cb00::/32","2606:4700::/32","2803:f800::/32","2405:b500::/32",
   "2405:8100::/32","2a06:98c0::/29","2c0f:f248::/32"].join("\n")
);
function edgeAddress(headers){
  const client=headers?.["cf-connecting-ip"];
  if(!headers?.["cf-ray"] || typeof client!=="string" || !isIP(client))return "";
  const chain=String(headers["x-forwarded-for"]||"").split(",").slice(-6);
  for(const hop of chain.reverse()){
    const addr=hop.trim();
    if(addr===client)return client;
    if(!isIP(addr)||!edgeHops.check(addr,isIP(addr)===4?"ipv4":"ipv6"))return "";
  }
  return "";
}

// Direct connections always use the TCP peer. For a known reverse proxy,
// configure its exact trusted hop count. Ignore player-supplied leading values.
export function sourceIP(req,env=process.env){
  if(env.RENDER==="true" && env.OW_PROXY_HOPS==="edge")return edgeAddress(req.headers);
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
  function available(){return !!ranges&&now()<until&&(!env.RENDER||/^(?:[1-6]|edge)$/.test(env.OW_PROXY_HOPS));}
  function denied(c,w){
    if(!w.blockVpn)return null;
    const ip=c.sourceIP;
    if(!available()||!ip||!isIP(ip))return "This server needs a current network check. Try another server.";
    return ranges.check(ip,isIP(ip)===4?"ipv4":"ipv6")?"This server blocks known VPN networks. Disconnect your VPN or choose another server.":null;
  }
  return {available,denied};
}
