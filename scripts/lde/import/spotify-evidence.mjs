// Local, authenticated rehearsal record. Never include owner, paths, track
// data or credentials in the payload. The CLI verifies the backup separately.
import {createHmac,scryptSync,timingSafeEqual,randomUUID} from "node:crypto";
import {readFileSync,writeFileSync,lstatSync,renameSync} from "node:fs";
import {ImportStopped} from "../../../js/lde/import-client.js";

const fail=()=>{throw new ImportStopped("lde_pg17_rehearsal_required");};
function tag(archive,owner,manifestHash,data){
  const manifest=readFileSync(archive+".manifest.json");
  const pass=process.env.LDE_BACKUP_PASSPHRASE;
  if(!pass || !owner || !manifestHash || !/^17\./.test(JSON.parse(manifest).serverVersion)) fail();
  const key=scryptSync(pass,"lde-packed-17-v1:"+JSON.parse(manifest).fileSha256,32);
  return createHmac("sha256",key).update(manifest)
    .update(JSON.stringify([owner.toLowerCase(),manifestHash,data])).digest();
}

export function saveEvidence(archive,owner,manifestHash,data){
  if(data.major!==17 || data.blocked!==false) fail();
  const mac=tag(archive,owner,manifestHash,data).toString("hex");
  const path=archive+".pg17.json", tmp=path+"."+randomUUID();
  writeFileSync(tmp,JSON.stringify({data,mac}),{flag:"wx",mode:0o600});
  renameSync(tmp,path);
}

export function readEvidence(archive,owner,manifestHash){
  try{
    const path=archive+".pg17.json", stat=lstatSync(path);
    if(!stat.isFile() || (stat.mode&0o077)) fail();
    const {data,mac}=JSON.parse(readFileSync(path,"utf8"));
    if(data.major!==17 || data.blocked!==false ||
       !timingSafeEqual(tag(archive,owner,manifestHash,data),Buffer.from(mac,"hex"))) fail();
    return data;
  }catch{fail();}
}
