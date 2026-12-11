// Local stdin/stdout workflow; no network, credentials, or database writes.
// Input can contain private listening timestamps and IDs: do not redirect
// it into the repository or invoke with real data in CI.
import { readFileSync } from "node:fs";
import { packageReviewSql,packageReview } from "./reconciliation/package-review.mjs";
const [mode,owner,aliasPath,...rest]=process.argv.slice(2);
try{
  if(rest.length||!["--sql","--report"].includes(mode)||!owner||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner))
    throw new Error("usage: node scripts/lde/review-matcher.mjs --sql OWNER_UUID | --report OWNER_UUID [private-alias-file]");
  if(mode==="--sql"){
    if(aliasPath)throw new Error("lde_review_bad_arguments");
    process.stdout.write("begin read only;\n"+packageReviewSql(owner)+"\ncommit;\n");
  }else{
    const chunks=[];let size=0;
    for await(const chunk of process.stdin){
      size+=chunk.length;
      if(size>256*1024*1024)throw new Error("lde_review_input_limit");
      chunks.push(chunk);
    }
    const aliases=aliasPath?JSON.parse(readFileSync(aliasPath,"utf8")):[];
    const report=packageReview(JSON.parse(Buffer.concat(chunks).toString("utf8")),owner,aliases);
    process.stdout.write(JSON.stringify(report,null,2)+"\n");
  }
}catch(e){
  // Never echo raw database/JSON errors, connection strings or private data.
  const msg=String(e?.message??"");
  process.stderr.write((/^lde_[a-z_]+$/.test(msg)?msg:"lde_review_failed")+"\n");
  process.exitCode=1;
}
