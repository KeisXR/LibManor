import assert from "node:assert/strict";
import test from "node:test";
import { resolveConfig } from "vite";

test("SSR test servers skip browser bundles while the app and browser tests keep React optimization", async () => {
  const client = async options => (await resolveConfig(options, "serve")).environments.client.optimizeDeps;
  const ssr = await client({ appType: "custom", server: { middlewareMode: true } });
  assert.equal(ssr.noDiscovery, true);
  assert.deepEqual(ssr.include, []);

  for (const options of [{}, { appType: "spa", server: { middlewareMode: true } }, { appType: "custom" }]) {
    const browser = await client(options);
    assert.ok(browser.include.includes("react"));
    assert.ok(browser.entries.includes("index.html"));
  }
});
