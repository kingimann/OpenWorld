import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

if (!["staged","required"].includes(process.env.EAC_MODE)) process.exit(0);
if (process.platform!=="linux" || process.arch!=="x64") throw Error("Unsupported hosted verifier architecture");
const cwd=fileURLToPath(new URL(".",import.meta.url));
const bin=join(cwd,"bin");
const tmp=mkdtempSync(join(tmpdir(),"ow-go-"));
const run=(tool,args,env={})=>execFileSync(tool,args,{cwd,env:{PATH:process.env.PATH,HOME:tmp,...env},stdio:"inherit",timeout:240000});
try {
  const archive=join(tmp,"toolchain.tar.gz");
  run("curl",["--retry","2","--proto","=https","-fsS","https://dl.google.com/go/go1.26.12.linux-amd64.tar.gz","-o",archive]);
  const digest=createHash("sha256").update(readFileSync(archive)).digest("hex");
  if(digest!=="625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f")throw Error("Go download checksum mismatch");
  run("tar",["-xzf",archive,"-C",tmp]);
  mkdirSync(bin,{recursive:true});
  run(join(tmp,"go/bin/go"),["build","-modcacherw","-buildvcs=false","-mod=readonly","-trimpath","-o",join(bin,"OpenWorldProof"),"."],
    {GOPATH:join(tmp,"modules"),CGO_ENABLED:"0",GOMAXPROCS:"2",GOTOOLCHAIN:"local"});
  for(const file of ["roots.pem","issuing.pem"])copyFileSync(join(cwd,"trust",file),join(bin,file));
  run(process.execPath,["../vpn-update.js"],{OW_VPN_DIR:process.env.OW_VPN_DIR||join(bin,"vpn")});
} finally {
  rmSync(tmp,{recursive:true,force:true});
}
