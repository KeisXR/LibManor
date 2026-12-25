import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { webcrypto } from "node:crypto";

const source = readFileSync("extension/secure-storage.js", "utf8");
const fixture = {
  pairingToken: "sample-code", extensionKey: "sample-key", connectionId: "sample-connection",
  routeDownloadsDirtyToken: "sample-route", deliveryProfile: "sample-profile", bridgeClientId: "sample-client",
  pendingDeliveries: [{ body: { orderId: "sample-order", price: 500, title: "架空の衣装" } }],
  downloadIntents: [{ path: "sample-folder/item.zip" }], checkoutSeen: ["sample-order"],
  downloadLog: [{ filename: "sample-asset" }], importHistory: [{ href: "sample-product" }],
  autoPurchase: true, other: "sample-data",
};

// The browser smoke test uses the real IndexedDB. Here we simulate missing keys and failed commits.
function profile() {
  const p = { data: structuredClone(fixture), writes: 0 };
  const local = {
    async setAccessLevel({ accessLevel }) { assert.equal(accessLevel, "TRUSTED_CONTEXTS"); },
    async get(keys) {
      if (keys === null) return structuredClone(p.data);
      return Object.fromEntries([keys].flat().filter(k => k in p.data).map(k => [k, structuredClone(p.data[k])]));
    },
    async set(values) {
      if (p.full) throw Error("quota");
      p.writes++;
      Object.assign(p.data, structuredClone(values));
    },
  };
  const db = {
    close() {},
    transaction() {
      const tx = { objectStore: () => ({
        get() {
          const request = { result: p.key };
          queueMicrotask(() => request.onsuccess());
          return request;
        },
        add(key) {
          p.key = structuredClone(key);
          queueMicrotask(() => tx.oncomplete());
        },
      }) };
      return tx;
    },
  };
  const indexedDB = { open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess());
    return request;
  }};
  let chain = Promise.resolve();
  const locks = { request(name, fn) {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  }};
  p.start = () => runInNewContext(source, {
    chrome: { storage: { local } }, crypto: webcrypto, indexedDB, navigator: { locks },
    structuredClone, TextEncoder, TextDecoder, atob, btoa,
  }).local;
  return p;
}

test("extension migrates existing records once across concurrent pages and worker, preserving choices", async () => {
  const p = profile();
  const [page, worker] = [p.start(), p.start()];
  const defaults = Object.fromEntries(Object.keys(fixture).map(k => [k, null]));
  for (const value of await Promise.all([page.get(defaults), worker.get(defaults), page.get(defaults)])) {
    assert.deepEqual(JSON.parse(JSON.stringify(value)), fixture);
  }
  assert.equal(p.writes, 1);
  assert.equal(p.key.extractable, false);
  assert.equal(p.key.algorithm.name, "AES-GCM");
  assert.equal(p.key.algorithm.length, 256);
  assert.doesNotMatch(JSON.stringify(p.data), /sample-|架空/);
  assert.equal(p.data.autoPurchase, true);
  const iv = p.data.extensionKey.iv;
  await page.set({ extensionKey: fixture.extensionKey });
  assert.notEqual(p.data.extensionKey.iv, iv);
  await Promise.all([page.set({ other: "長".repeat(50000) }), page.set({ other: "最後" })]);
  assert.equal((await p.start().get({other:""})).other, "最後");
});

test("failed migration preserves the legacy queue and retries without writing new plaintext", async () => {
  const p = profile();
  const page = p.start();
  p.full = true;
  await assert.rejects(page.set({ extensionKey: "new-value" }), /保存データ/);
  assert.deepEqual(p.data, fixture);
  p.full = false;
  assert.equal((await page.get({pendingDeliveries:[]})).pendingDeliveries.length, 1);
  assert.doesNotMatch(JSON.stringify(p.data), /sample-|架空/);
});

test("swapped, damaged or plain records are rejected and missing keys do not replace saved data", async () => {
  const p = profile();
  const page = p.start();
  await page.get({ extensionKey: "" });
  for (const value of [p.data.pairingToken, {...p.data.extensionKey, data:"AAAA"}, "sample-plaintext"]) {
    p.data.extensionKey = value;
    await assert.rejects(page.get({extensionKey:""}), /保存データ/);
  }
  const before = structuredClone(p.data);
  p.key = undefined;
  await assert.rejects(p.start().set({ pairingToken: "sample-replacement" }), /保存データ/);
  assert.equal(p.key, undefined);
  assert.deepEqual(p.data, before);
});
