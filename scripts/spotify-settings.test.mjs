import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { getSpotifyConfig, saveSpotifyConfig, isSpotifyConnected, beginSpotifyLogin, disconnectSpotify, getValidAccessToken } from "../js/spotify-auth.js";
import { saveReadSecret, getReadSecret } from "../js/relay-config.js";

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
globalThis.location = { origin: "https://example.test", pathname: "/concerts/", href: "" };
saveReadSecret("lmr_test_only");
saveSpotifyConfig({ clientId: "test-client" });
localStorage.setItem("lm_spotify_tokens", JSON.stringify({ accessToken: "old", refreshToken: "refresh", expiresAt: 0 }));
assert.equal(isSpotifyConnected(), true);
await beginSpotifyLogin();
const authorize = new URL(location.href);
assert.equal(authorize.origin, "https://accounts.spotify.com");
assert.equal(authorize.searchParams.get("redirect_uri"), "https://example.test/concerts/");
assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
assert.equal(isSpotifyConnected(), true, "Reconnect keeps old authorization until success");
assert.equal(getReadSecret(), "lmr_test_only");

let resolveFetch;
globalThis.fetch = () => new Promise(resolve => { resolveFetch = resolve; });
const refresh = getValidAccessToken();
disconnectSpotify();
resolveFetch({ ok: true, json: async () => ({ access_token: "new", refresh_token: "new-refresh", expires_in: 3600 }) });
await assert.rejects(refresh, error => error.code === "reauth-required");
assert.equal(isSpotifyConnected(), false, "Late refresh must not restore disconnected tokens");
assert.equal(getSpotifyConfig().clientId, "test-client");
assert.equal(getReadSecret(), "lmr_test_only", "Spotify disconnect preserves the Companion");

const app = readFileSync(new URL("../js/app.js", import.meta.url), "utf8");
assert.match(app, /mountSpotifySettings\(veil\.querySelector\("#spotify-settings-box"\)/);
const settings = app.slice(app.indexOf("function mountSpotifySettings"), app.indexOf("function mountRelaySettings"));
assert.match(settings, /beginSpotifyLogin\(\)/);
assert.match(settings, /disconnectSpotify\(\)/);
assert.doesNotMatch(settings, /clearReadSecret|saveReadSecret/);
console.log("Spotify reconnect/disconnect isolation checks passed.");
