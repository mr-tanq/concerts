import test from 'node:test';
import assert from 'node:assert/strict';
import {playlistTrackNames} from '../js/warmup-spotify-playlist.js';

test('playlist names are ordered, trimmed and deduplicated',()=>{
  const guide={showCount:2,songs:[{name:'B',order:2},{name:' A ',order:0},{name:'a',order:1},{name:'  ',order:3},{name:'C',order:4}]};
  assert.deepEqual(playlistTrackNames(guide,'MONO'),['A','B','C']);
});
test('no setlist or no songs gives no playlist',()=>{
  assert.deepEqual(playlistTrackNames({showCount:0,songs:[]},'MONO'),[]);
  assert.deepEqual(playlistTrackNames({showCount:1,songs:[{name:' '}]},'MONO'),[]);
  assert.deepEqual(playlistTrackNames(null,'MONO'),[]);
});
