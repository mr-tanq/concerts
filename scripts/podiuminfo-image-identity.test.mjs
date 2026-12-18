import test from 'node:test';
import assert from 'node:assert/strict';
import {usableConcertImageForArtists} from '../js/concert-image-quality.js';

const portrait = name => 'https://www.festivalinfo.nl/img/artist/123/100_'+name+'_7.jpg';
test('Podiuminfo portraits must name a complete billed artist, never an unrelated artist or a substring',()=>{
  assert.equal(usableConcertImageForArtists(portrait('Editors'),['Boogie Belgique']),null);
  assert.equal(usableConcertImageForArtists(portrait('Editors'),['Editors Tribute']),null);
  assert.equal(usableConcertImageForArtists(portrait('Editors'),['Editors']),portrait('Editors'));
  assert.equal(usableConcertImageForArtists(portrait('The_Dead_South'),['Support Act','The Dead South']),portrait('The_Dead_South'));
  assert.equal(usableConcertImageForArtists(portrait('Solstafir'),['Sólstafir']),portrait('Solstafir'));
  assert.equal(usableConcertImageForArtists(portrait('Band_182'),['Band 182']),portrait('Band_182'));
  assert.equal(usableConcertImageForArtists(portrait('Editors'),[]),null);
});
test('curated photos and festival posters are not forced to have artist filenames',()=>{
  const deezer='https://cdn-images.dzcdn.net/images/artist/abc/1000x1000.jpg';
  const festival='https://www.festivalinfo.nl/img/festival/123/poster.jpg';
  assert.equal(usableConcertImageForArtists(deezer,['Boogie Belgique']),deezer);
  assert.equal(usableConcertImageForArtists(festival,['Boogie Belgique']),festival);
  assert.equal(usableConcertImageForArtists('https://www.podiuminfo.nl/img/podiuminfo-rond.png',['Boogie Belgique']),null);
});
