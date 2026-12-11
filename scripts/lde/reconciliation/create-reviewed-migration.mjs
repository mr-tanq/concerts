// Called only in the no-secret migration-assembly workflow. The CLI
// creates the migration file; if existing migrations have a future-dated
// timestamp, advance the CLI-generated version monotonically. No linking,
// network/database calls, credentials, or deployment.
import {readdirSync,renameSync,writeFileSync,readFileSync} from "node:fs";
import {resolve} from "node:path";
import {execFileSync} from "node:child_process";
import {reviewedReleaseSql} from "./generate-reviewed-release.mjs";
const dir=resolve("supabase/migrations");
const name="lde3c_reviewed_matcher";
const valid=f=>/^\d{14}_.+\.sql$/.test(f);
const files=()=>readdirSync(dir).filter(valid).sort();
const existing=files().filter(f=>f.endsWith("_"+name+".sql"));
if(existing.length>1)throw Error("multiple reviewed matcher migrations");
let file=existing[0];
if(!file){
  const before=files();
  const cli=process.env.SUPABASE_CLI||"supabase";
  execFileSync(cli,["--version"],{stdio:"inherit"});
  execFileSync(cli,["migration","new","--help"],{stdio:"ignore"});
  execFileSync(cli,["migration","new",name],{stdio:"inherit"});
  const created=files().filter(f=>!before.includes(f));
  if(created.length!==1||!created[0].endsWith("_"+name+".sql"))
    throw Error("CLI did not create exactly one expected migration");
  file=created[0];
  const last=before.at(-1)?.slice(0,14);
  if(last&&file.slice(0,14)<=last){
    const d=new Date(last.slice(0,4)+"-"+last.slice(4,6)+"-"+last.slice(6,8)+"T"+
      last.slice(8,10)+":"+last.slice(10,12)+":"+last.slice(12,14)+"Z");
    d.setUTCSeconds(d.getUTCSeconds()+1);
    const version=d.toISOString().slice(0,19).replace(/[-:T]/g,"");
    const adjusted=version+file.slice(14);
    if(before.includes(adjusted))throw Error("migration version collision");
    renameSync(resolve(dir,file),resolve(dir,adjusted));
    file=adjusted;
  }
  writeFileSync(resolve(dir,file),reviewedReleaseSql(),"utf8");
}else if(readFileSync(resolve(dir,file),"utf8")!==reviewedReleaseSql()){
  throw Error("committed reviewed matcher migration differs from tested generator");
}
process.stdout.write("LDE_MIGRATION_PATH=supabase/migrations/"+file+"\n");
