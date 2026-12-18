import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {initSheetGestures} from '../js/sheet-gestures.js';

const wait=()=>new Promise(resolve=>setTimeout(resolve,220));
function fixture(t,{interactive=false,scrolled=false,nestedScrolled=false,closable=true}={}){
  const handlers=new Map();
  const doc={addEventListener(type,fn){handlers.set(type,fn);}};
  let clicks=0;
  const button={isConnected:true,click(){clicks++;}};
  const root={querySelector(selector){return closable?button:null;}};
  const panel={scrollTop:scrolled?20:0,style:{},isConnected:true,closest(){return root;}};
  const target={scrollTop:nestedScrolled?12:0,parentElement:panel,
    closest(selector){return selector.includes('.sheet-inner')?panel:interactive?this:null;}};
  initSheetGestures(doc);
  const point=(clientX,clientY,identifier=1)=>({clientX,clientY,identifier});
  const fire=(type,touches=[],changedTouches=[])=>{
    let prevented=false;
    handlers.get(type)({target,touches,changedTouches,cancelable:true,preventDefault(){prevented=true;}});
    return prevented;
  };
  return {panel,button,point,fire,clicks:()=>clicks,
    start:(x=20,y=20)=>fire('touchstart',[point(x,y)]),
    move:(x,y)=>fire('touchmove',[point(x,y)]),
    end:(x,y)=>fire('touchend',[],[point(x,y)]),
    cancel:()=>fire('touchcancel',[],[point(20,170)])};
}

test('horizontal / diagonal interaction is not captured as a dismiss gesture',async t=>{
  const f=fixture(t);
  f.start();
  assert.equal(f.move(200,150),false);
  f.end(200,150);
  await wait();
  assert.equal(f.clicks(),0);
  assert.ok(!f.panel.style.transform);
});

test('a gesture initially scrolling up never switches to a dismissal',async t=>{
  const f=fixture(t);
  f.start(20,80);
  assert.equal(f.move(20,55),false);
  assert.equal(f.move(20,240),false);
  f.end(20,240);
  await wait();
  assert.equal(f.clicks(),0);
});

test('touchcancel restores a translated sheet even after crossing the close threshold',async t=>{
  const f=fixture(t);
  f.start();
  assert.equal(f.move(23,180),true);
  assert.equal(f.panel.style.transform,'translateY(160px)');
  f.cancel();
  await wait();
  assert.equal(f.clicks(),0);
  assert.equal(f.panel.style.transform,'');
  assert.equal(f.panel.style.transition,'');
});

test('multi-touch interruption cancels and cleans up an ongoing gesture',t=>{
  const f=fixture(t);
  f.start();f.move(20,100);
  f.fire('touchstart',[f.point(20,100),f.point(100,100,2)]);
  assert.equal(f.panel.style.transform,'');
  assert.equal(f.panel.style.transition,'');
  assert.equal(f.fire('touchmove',[]),false);
});

test('a control, scrolled sheet, nested scroller or prompt without a close button owns its own gesture',async t=>{
  for(const options of [{interactive:true},{scrolled:true},{nestedScrolled:true},{closable:false}]){
    const f=fixture(t,options);
    f.start();
    assert.equal(f.move(20,180),false,JSON.stringify(options));
    f.end(20,180);
    assert.ok(!f.panel.style.transform);
    await wait();
    assert.equal(f.clicks(),0);
  }
});

test('actual downward dismiss uses existing close action; short drags snap back',async t=>{
  const f=fixture(t);
  f.start();
  assert.equal(f.move(22,65),true);
  assert.equal(f.panel.style.animation,'none','finished entrance animation cannot override drag transform');
  f.end(22,65);
  assert.equal(f.panel.style.transform,'');
  assert.equal(f.clicks(),0);
  f.start();
  assert.equal(f.move(22,175),true);
  f.end(22,175);
  await wait();
  assert.equal(f.clicks(),1);
});

test('a sheet replaced during dismissal cannot close the replacement',async t=>{
  const f=fixture(t);
  f.start();f.move(20,180);f.end(20,180);
  f.panel.isConnected=false;
  await wait();
  assert.equal(f.clicks(),0);
});

test('sheet toolbar action targets are 44px without changing their icon sizes',()=>{
  const css=readFileSync(new URL('../css/style.css',import.meta.url),'utf8');
  const rule=css.match(/\.sheet-toolbar \.sheet-close,\s*\.sheet-toolbar \.sheet-more\s*\{([^}]+)\}/)?.[1];
  assert.ok(rule);
  assert.match(rule,/width:\s*44px/);
  assert.match(rule,/height:\s*44px/);
});
