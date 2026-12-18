import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const script=join(root,'scripts/publish-setlist-snapshot.sh');
const realGit=execFileSync('which',['git'],{encoding:'utf8'}).trim();
const git=(cwd,...args)=>execFileSync(realGit,args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const fixture=t=>{
  const dir=mkdtempSync(join(tmpdir(),'setlist-publish-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const remote=join(dir,'remote.git'),worker=join(dir,'worker'),other=join(dir,'other');
  git(dir,'init','--bare','--initial-branch=main',remote);
  git(dir,'clone',remote,worker);
  git(worker,'config','user.name','Setlist test');git(worker,'config','user.email','test@example.invalid');
  mkdirSync(join(worker,'data'));
  writeFileSync(join(worker,'data/setlists.json'),'{"initial":true}\n');
  writeFileSync(join(worker,'data/warmup-setlists.json'),'{}\n');
  git(worker,'add','data');git(worker,'commit','-m','initial');git(worker,'push','origin','main');
  git(worker,'commit','--allow-empty','-m','second commit');git(worker,'push','origin','main');
  rmSync(worker,{recursive:true,force:true});
  git(dir,'clone','--depth=1','file://'+remote,worker);
  assert.equal(git(worker,'rev-parse','--is-shallow-repository'),'true');
  git(worker,'config','user.name','Setlist test');git(worker,'config','user.email','test@example.invalid');
  git(dir,'clone',remote,other);
  git(other,'config','user.name','Other test');git(other,'config','user.email','test@example.invalid');
  return {dir,remote,worker,other};
};
const publish=(cwd,env=process.env,file='data/setlists.json')=>spawnSync('bash',[script,file,'test snapshot'],{cwd,env,encoding:'utf8'});
const remoteFile=(f,file)=>git(f.remote,'show','main:'+file);

test('both setlist jobs check out current main and call the guarded publisher',()=>{
  for(const name of ['fetch-setlists','fetch-warmup-setlists']){
    const yaml=readFileSync(join(root,'.github/workflows',name+'.yml'),'utf8');
    assert.match(yaml,/actions\/checkout@v4\s+with:\s+ref: main/);
    assert.match(yaml,/bash scripts\/publish-setlist-snapshot\.sh data\/(?:warmup-)?setlists\.json/);
  }
  assert.match(readFileSync(join(root,'.github/workflows/fetch-setlists.yml'),'utf8'),/push:\s+branches: \[main\]/);
});

test('retry a real non-fast-forward push race and preserve both snapshots',t=>{
  const f=fixture(t);
  writeFileSync(join(f.worker,'data/setlists.json'),'{"worker":true}\n');
  const bin=join(f.dir,'bin'),flag=join(f.dir,'raced');
  mkdirSync(bin);
  // Inject a separate real commit just before the publisher's first push.
  // The actual git push then rejects non-fast-forward; no mocked result.
  const wrapper=join(bin,'git');
  writeFileSync(wrapper,`#!/usr/bin/env bash
if [[ "$1" == push && ! -f "$RACE_FLAG" ]]; then
  touch "$RACE_FLAG"
  printf '{"other":true}\\n' > "$RACE_OTHER/data/warmup-setlists.json"
  "$REAL_GIT" -C "$RACE_OTHER" add data/warmup-setlists.json
  "$REAL_GIT" -C "$RACE_OTHER" commit -m concurrent >/dev/null
  "$REAL_GIT" -C "$RACE_OTHER" push origin main >/dev/null 2>&1
fi
exec "$REAL_GIT" "$@"
`);
  chmodSync(wrapper,0o755);
  const r=publish(f.worker,{...process.env,PATH:bin+':'+process.env.PATH,RACE_FLAG:flag,RACE_OTHER:f.other,REAL_GIT:realGit});
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.match(r.stderr,/rejected|fetch first|non-fast-forward/i);
  assert.equal(remoteFile(f,'data/setlists.json'),'{"worker":true}');
  assert.equal(remoteFile(f,'data/warmup-setlists.json'),'{"other":true}');
});

test('overlapping changes fail closed and leave existing remote data and a recoverable local commit',t=>{
  const f=fixture(t);
  writeFileSync(join(f.other,'data/setlists.json'),'{"other":true}\n');
  git(f.other,'add','data/setlists.json');git(f.other,'commit','-m','other');git(f.other,'push','origin','main');
  writeFileSync(join(f.worker,'data/setlists.json'),'{"worker":true}\n');
  const r=publish(f.worker);
  assert.notEqual(r.status,0);
  assert.equal(remoteFile(f,'data/setlists.json'),'{"other":true}');
  assert.equal(git(f.worker,'show','HEAD:data/setlists.json'),'{"worker":true}');
  assert.equal(git(f.worker,'status','--porcelain'),'');
});

test('unchanged snapshots do not create or push commits',t=>{
  const f=fixture(t),before=git(f.remote,'rev-parse','main');
  const r=publish(f.worker,process.env,'data/warmup-setlists.json');
  assert.equal(r.status,0,r.stdout+r.stderr);
  assert.equal(git(f.remote,'rev-parse','main'),before);
});
