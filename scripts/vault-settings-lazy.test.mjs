import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const bridge = read("js/listening-data/app-bridge.js");
const app = read("js/app.js");
const tick = () => new Promise(resolve => setImmediate(resolve));

test("Vault Settings and its Companion history UI are not static dependencies of the early bridge", () => {
  assert.doesNotMatch(bridge, /^\s*(?:import|export)\s+.*\sfrom\s+["']\.\/vault-settings\.js["']/m);
  assert.match(bridge, /await import\(["']\.\/vault-settings\.js["']\)/);
  assert.match(read("js/listening-data/vault-settings.js"), /from "\.\/history-settings\.js"/);
  assert.doesNotMatch(app, /(?:import|from)\s*["'][^"']*(?:vault-settings|history-settings)\.js["']/);
});

function lazyBridge(importSettings, root, options) {
  const match = bridge.match(/export async function mountVaultSettings\([\s\S]*?\n\}/);
  assert.ok(match, "the bridge exports an on-demand Settings mount");
  const source = match[0].replace(/^export /, "")
    .replace(/import\("\.\/vault-settings\.js"\)/g, "importSettings()");
  const context = vm.createContext({ importSettings, root, options });
  vm.runInContext(source, context);
  return () => vm.runInContext("mountVaultSettings(root, options)", context);
}

test("first Settings visit loads the view and passes the existing owner data and options unchanged", async () => {
  const root = { isConnected: true };
  const options = { el() {}, esc() {}, data: { auth: {} }, loadComparisonSnapshot() {} };
  const calls = [];
  let release;
  const moduleReady = new Promise(resolve => { release = resolve; });
  const mount = lazyBridge(() => { calls.push("import"); return moduleReady; }, root, options);
  assert.deepEqual(calls, [], "no Settings import just by defining the bridge");
  const pending = mount();
  assert.deepEqual(calls, ["import"]);
  const api = {};
  release({ mountVaultSettings(node, deps) { calls.push({ node, deps }); return api; } });
  assert.equal(await pending, api);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].node, root);
  assert.equal(calls[1].deps, options);
});

test("closing Settings before the module finishes prevents a detached private mount", async () => {
  const root = { isConnected: true };
  const options = { data: { auth: {} } };
  let release, imports = 0, mounts = 0;
  const ready = new Promise(resolve => { release = resolve; });
  const mount = lazyBridge(() => { imports++; return ready; }, root, options);
  const pending = mount();
  root.isConnected = false;
  release({ mountVaultSettings() { mounts++; } });
  await pending;
  await mount();
  assert.equal(imports, 1, "an already-closed pane does not load");
  assert.equal(mounts, 0, "a closed pane does not mount or subscribe to owner state");
});

function settingsApp({ root, data, mountVaultSettings }) {
  const start = app.indexOf('  const vaultBox = veil.querySelector("#vault-settings-box");');
  const end = app.indexOf("\n  for (const r of veil.querySelectorAll", start);
  assert.ok(start >= 0 && end > start);
  const source = app.slice(start, end)
    .replace(/import\("\.\/listening-data\/app-bridge\.js"\)/g, "importBridge()");
  // An async view failure has to be caught at the existing Settings boundary.
  assert.match(source, /await mountVaultSettings\(/);
  const context = vm.createContext({
    veil: { querySelector: () => root }, listeningData: data,
    importBridge: async () => ({ mountVaultSettings }),
    startListeningData: async () => {}, el() {}, esc() {}, loadComparisonSnapshot() {},
  });
  vm.runInContext(source, context);
}

test("a failed lazy import reaches the existing Settings error while a closed pane is untouched", async () => {
  const root = { isConnected: true, textContent: "" };
  const data = { auth: {} };
  const failed = async () => { throw new Error("offline"); };
  settingsApp({ root, data, mountVaultSettings: failed });
  await tick();
  assert.equal(root.textContent, "The Listening Vault preview could not load.");
  const closed = { isConnected: false, textContent: "" };
  settingsApp({ root: closed, data, mountVaultSettings: failed });
  await tick();
  assert.equal(closed.textContent, "");
});
