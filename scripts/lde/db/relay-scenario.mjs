// Shared synthetic relay + ambient remote scenario (baseline.test.mjs,
// deploy-rehearsal.test.mjs). Synthetic secrets and ids only.

import { normalize, lit } from "./pg-harness.mjs";

export const OWNER = "00000000-0000-4000-8000-0000000000a1";
export const WRITE = "synthetic-write-secret-0123456789abcdef";
export const READ = "synthetic-read-secret-0123456789abcdef";

export function seedRelay(c, db) {
  c.sql(`
    insert into auth.users(id, email) values (${lit(OWNER)}, 'owner@example.invalid');
    insert into private.transport_devices(label, secret_hash, capability, owner_id) values
      ('phone', extensions.crypt(${lit(WRITE)}, extensions.gen_salt('bf', 4)), 'write', ${lit(OWNER)}),
      ('web',   extensions.crypt(${lit(READ)},  extensions.gen_salt('bf', 4)), 'read',  ${lit(OWNER)}),
      ('old',   extensions.crypt('revoked-secret-000000000000', extensions.gen_salt('bf', 4)), 'write', ${lit(OWNER)});
    update private.transport_devices set revoked_at = now() where label = 'old';`, { db });
}

/** The complete observable behaviour of every relay + ambient RPC, as anon. */
export function scenario(c, db) {
  const call = (expr) => normalize(c.as("anon", `select ${expr};`, { db, json: true }));
  const state = `'{"source":"spotify_android","artist":"Synthetic Artist","track":"Synthetic Track","isPlaying":true}'::jsonb`;
  const results = {
    publishBadSecret: call(`public.publish_playback('nope', 1, 'dev-a', 1, ${state}, now())`),
    publishRevoked: call(`public.publish_playback('revoked-secret-000000000000', 1, 'dev-a', 1, ${state}, now())`),
    publishFirst: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 5, ${state}, now())`),
    publishNewer: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 6, ${state}, now())`),
    publishStale: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-a', 6, ${state}, now())`),
    publishOtherDevice: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-b', 1, ${state}, now())`),
    publishTakeover: call(`public.publish_playback(${lit(WRITE)}, 1, 'dev-b', 1, ${state}, now(), true)`),
    readWithWriteSecret: call(`public.read_playback(${lit(WRITE)})`),
    read: call(`public.read_playback(${lit(READ)})`),
    ambientStatusEmpty: call(`public.read_ambient_control_status(${lit(READ)})`),
    ambientReadEmpty: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientSetOn: call(`public.set_ambient_control(${lit(READ)}, true)`),
    ambientSetOff: call(`public.set_ambient_control(${lit(READ)}, false)`),
    ambientStatus: call(`public.read_ambient_control_status(${lit(READ)})`),
    ambientRead: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientAckStale: call(`public.ack_ambient_control(${lit(WRITE)}, 1, true, 'dev-b')`),
    ambientAck: call(`public.ack_ambient_control(${lit(WRITE)}, 2, false, 'dev-b')`),
    ambientReadAfterAck: call(`public.read_ambient_control(${lit(WRITE)})`),
    ambientSetBadSecret: call(`public.set_ambient_control('nope', true)`),
    provisionWeak: call(`public.provision_ambient_control(${lit(READ)}, 'short')`),
    provisionBadRead: call(`public.provision_ambient_control('nope', 'a-long-enough-control-secret-xyz')`),
  };
  // Live behaviour (documented drift): the capability CHECK constraint only
  // allows 'write'/'read', so a real provisioning attempt raises 23514.
  results.provisionValid = c.asError("anon",
    `select public.provision_ambient_control(${lit(READ)}, 'a-long-enough-control-secret-xyz');`, { db })
    ?.match(/transport_devices_capability_check/)?.[0] ?? "no error";
  return results;
}
