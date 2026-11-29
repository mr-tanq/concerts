import test from 'node:test';
import assert from 'node:assert/strict';
import {setArtistPhoto} from '../js/artist-photo.js';

test('artist photos keep the placeholder until an image loads successfully',()=>{
  const previous=globalThis.Image;
  const probes=[];
  globalThis.Image=class { constructor(){ probes.push(this); } };
  try {
    const classes=new Set();
    const node={style:{},classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)}};
    setArtistPhoto(node,null);
    assert.equal(classes.has('is-empty'),true);
    assert.equal(probes.length,0);
    setArtistPhoto(node,'https://images.example.com/broken.jpg');
    assert.equal(classes.has('is-empty'),true);
    assert.equal(node.style.backgroundImage,undefined);
    setArtistPhoto(node,'https://images.example.com/artist.jpg');
    assert.equal(probes[1].src,'https://images.example.com/artist.jpg');
    probes[1].onload();
    assert.equal(classes.has('is-empty'),false);
    assert.equal(node.style.backgroundImage,'url("https://images.example.com/artist.jpg")');
  } finally {
    globalThis.Image=previous;
  }
});
