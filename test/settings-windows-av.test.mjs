import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

test("Windows additional scan is opt-in, explains privacy and writes only the changed setting", async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://localhost:1420/#/settings");
  window.HTMLInputElement.prototype.select = () => {};
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "Element", "Event", "CustomEvent", "EventTarget", "MutationObserver"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test Windows" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { SettingsPage } = await server.ssrLoadModule("/src/pages/SettingsPage.tsx");
    const { APP_SEARCH_ENTRIES, filterAppEntries } = await server.ssrLoadModule("/src/appSearchIndex.ts");
    assert.equal(filterAppEntries(APP_SEARCH_ENTRIES, "Defender")[0]?.target, "settings-unity-av-scan");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const shell = { revision: 0, refresh() {}, notify() {}, fail: (m) => assert.fail(m), workInProgress: false, builtinBrowser: false, refreshAccount() {} };
    const initial = await api.settings();
    assert.equal(initial.windowsAvScan, false);
    const patches = [];
    const mount = async (supported) => {
      api.settings = async () => ({ ...initial, windowsAvScanSupported: supported });
      api.updateSettings = async (patch) => {
        patches.push(patch);
        return { ...initial, windowsAvScanSupported: supported, ...patch };
      };
      await act(async () => {
        root.render(createElement(AppUpdaterProvider, null,
          createElement(ShellProvider, { value: shell }, createElement(SettingsPage, { key: String(supported) }))));
      });
      for (let i = 0; i < 150 && !document.querySelector("#settings-unity"); ++i) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      assert.ok(document.querySelector("#settings-unity"));
    };
    const row = () => document.getElementById("settings-unity-av-scan");
    await mount(false);
    assert.equal(row(), null);
    await mount(true);
    assert.match(row().textContent, /Windows のセキュリティ製品による追加検査/);
    assert.match(row().textContent, /外部への照会.*サンプル提出/);
    assert.match(document.getElementById("settings-privacy").textContent, /外部への照会.*サンプル提出/);
    const toggle = row().querySelector('input[role="switch"]');
    assert.equal(toggle.checked, false);
    assert.deepEqual(patches, []);
    const props = Object.keys(toggle).find((key) => key.startsWith("__reactProps$"));
    for (const checked of [true, false]) {
      await act(async () => { toggle[props].onChange({ target: { checked } }); });
      assert.equal(toggle.checked, checked);
    }
    assert.deepEqual(patches, [{ windowsAvScan: true }, { windowsAvScan: false }]);
  } finally {
    await act(async () => { root.unmount(); });
    await server.close();
  }
});
