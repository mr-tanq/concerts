import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
const root=new URL('../',import.meta.url),read=p=>readFileSync(new URL(p,root),'utf8');

test('README describes the vault and current independent catalogue, not retired listening jobs',()=>{
  const readme=read('README.md');
  assert.match(readme,/GitHub Pages/);
  assert.match(readme,/private[^\n]*Listening Vault|Listening Vault[^\n]*private/i);
  assert.match(readme,/\[.*\]\(docs\/lde\/ROADMAP\.md\)/);
  assert.doesNotMatch(readme,/It runs entirely on GitHub|\| Fetch identity \||Fetch listening history|\x60LASTFM_USER\x60/);
  const daily=read('.github/workflows/discover-concerts-full.yml');
  assert.match(daily,/timezone: "Europe\/Amsterdam"/);
  assert.match(daily,/node scripts\/run-neutral-catalogue\.mjs/);
  assert.match(readme,/neutral public concert catalogue/i);
  assert.match(readme,/07:00 Europe\/Amsterdam/);
});

test('historic deployment and activation documents lead to the dated current roadmap',()=>{
  for(const p of ['docs/lde/README.md','docs/lde/PRODUCTION_DEPLOYMENT.md',
    'docs/lde/DEEP_LISTENING.md','docs/lde/HISTORY_SYNC_ACTIVATION.md',
    'docs/lde/SIMILARITY_ENGINE.md','docs/lde/PRIVATE_CONCERT_DISCOVERY.md']){
    const introduction=read(p).slice(0,1200);
    assert.match(introduction,/\[.*\]\(ROADMAP\.md\)/,p);
  }
  const roadmap=read('docs/lde/ROADMAP.md');
  assert.match(roadmap,/## Production state, \d{1,2} \w+ 20\d\d \(checked read-only\)/);
  assert.match(roadmap,/merge[^\n]*not[^\n]*deployment/i);
  for(const p of ['supabase/ops/similarity-packed-seeds.sql','supabase/ops/similarity-packed-seeds-rollback.sql']){
    assert.ok(existsSync(new URL(p,root)),p);
    assert.ok(roadmap.includes(p),p);
  }
});
