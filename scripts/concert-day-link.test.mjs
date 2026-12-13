import test from "node:test";
import assert from "node:assert/strict";
import { takeConcertDayLink, findConcertDayTarget } from "../js/concert-day-link.js";

function take(hash, search = "") {
  const calls = [];
  const state = {lmPage:{tab:"concerts"}};
  const link = takeConcertDayLink({hash,search,pathname:"/concerts/"},{
    state, replaceState(...args) { calls.push(args); }
  });
  return {link,calls,state};
}
test("a concert notification opens the exact saved night, including encoded IDs", () => {
  const id = "planned:A+B & special";
  const {link,calls,state} = take("#concert="+encodeURIComponent(id));
  assert.deepEqual(link,{id});
  assert.deepEqual(calls,[[state,"","/concerts/"]]);
  const target = {id, artist:"Same name", date:"2027-02-17"};
  assert.equal(findConcertDayTarget(link,[{id:"other",artist:target.artist},target]),target);
});
test("preserves unrelated fragment fields, query and navigation state", () => {
  const {link,calls,state} = take("#lde=off&concert=night-1&other=1","?foo=bar");
  assert.deepEqual(link,{id:"night-1"});
  assert.deepEqual(calls,[[state,"","/concerts/?foo=bar#lde=off&other=1"]]);
});
test("no route, malformed duplicate/empty/control/oversize links and missing night", () => {
  assert.deepEqual(take("#lde=lde").calls,[]);
  assert.equal(take("#lde=lde").link,null);
  for (const hash of ["#concert=", "#concert=x&concert=y","#concert=%00","#concert=%20a","#concert="+"x".repeat(513)]) {
    const {link,calls} = take(hash);
    assert.deepEqual(link,{id:null});
    assert.equal(calls.length,1);
    assert.equal(findConcertDayTarget(link,[{id:"x"}]),null);
  }
  assert.equal(findConcertDayTarget({id:"removed"},[{id:"other",artist:"removed"}]),null);
});
