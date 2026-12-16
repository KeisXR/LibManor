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
    const { SettingsNavProvider } = await server.ssrLoadModule("/src/settingsNavContext.tsx");
    const { APP_SEARCH_ENTRIES, filterAppEntries } = await server.ssrLoadModule("/src/appSearchIndex.ts");
    const defender = filterAppEntries(APP_SEARCH_ENTRIES, "Defender")[0];
    assert.equal(defender.target, "settings-unity-av-scan");
    assert.equal(filterAppEntries(APP_SEARCH_ENTRIES, "AMSI")[0]?.target, defender.target);
    assert.deepEqual(defender.path, ["設定", "セキュリティ"]);
    assert.equal(defender.fallback, "settings-security");
    assert.equal(filterAppEntries(APP_SEARCH_ENTRIES, "静的検査")[0]?.target, "settings-security-inspection");
    const { selectSettingsTarget } = await server.ssrLoadModule("/src/settingsNav.ts");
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
          createElement(ShellProvider, { value: shell },
            createElement(SettingsNavProvider, { bar: true }, createElement(SettingsPage, { key: String(supported) })))));
      });
      for (let i = 0; i < 150 && !document.querySelector("#settings-unity"); ++i) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      assert.ok(document.querySelector("#settings-unity"));
    };
    const row = () => document.getElementById("settings-unity-av-scan");
    await mount(false);
    assert.equal(row(), null);
    const security = () => document.getElementById("settings-security");
    assert.match(security().textContent, /事前検査.*常時有効/);
    assert.match(security().textContent, /先読み/);
    assert.doesNotMatch(security().textContent, /Windows/);
    await mount(true);
    await act(async () => { selectSettingsTarget(defender.target); });
    assert.equal(security().hidden, false);
    assert.ok(security().contains(row()));
    assert.ok(document.getElementById("settings-unity").hidden);
    assert.doesNotMatch(document.getElementById("settings-unity").textContent, /追加検査/);
    assert.match(row().textContent, /Windows のセキュリティ製品による追加検査（AMSI）/);
    assert.match(row().textContent, /外部への照会.*サンプル提出/);
    assert.match(document.getElementById("settings-privacy").textContent, /外部への照会.*サンプル提出/);
    const toggle = row().querySelector('input[role="switch"]');
    assert.equal(toggle.getAttribute("aria-label"), defender.title);
    const description = toggle.getAttribute("aria-describedby").split(" ")
      .map((id) => document.getElementById(id).textContent).join(" ");
    assert.match(description, /Microsoft Defender.*スクリプトや DLL.*中身.*マルウェア.*受け渡しを止めます/);
    assert.match(description, /外部への照会.*サンプル提出/);
    assert.equal(toggle.checked, false);
    assert.deepEqual(patches, []);
    const props = Object.keys(toggle).find((key) => key.startsWith("__reactProps$"));
    for (const checked of [true, false]) {
      await act(async () => { toggle[props].onChange({ target: { checked } }); });
      assert.equal(toggle.checked, checked);
    }
    assert.deepEqual(patches, [{ windowsAvScan: true }, { windowsAvScan: false }]);
    const slider = security().querySelector('input[type="range"]');
    assert.equal(slider.getAttribute("aria-valuetext"), "標準");
    const comparison = security().querySelector(".confirmation-comparison");
    assert.equal(comparison.hasAttribute("open"), false);
    comparison.setAttribute("open", "");
    const outcomes = [...comparison.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((cell) => cell.textContent));
    assert.deepEqual(outcomes, [
      ["省略", "省略", "省略"], ["省略", "省略", "確認"], ["省略", "確認", "確認"],
      ["確認", "確認", "確認"], ["確認", "確認", "確認"], ["手動選択", "手動選択", "手動選択"],
      ["停止", "停止", "停止"], ["停止", "停止", "停止"],
    ]);
    const sliderProps = Object.keys(slider).find((key) => key.startsWith("__reactProps$"));
    for (const [index, label, value] of [[0, "最小限", "minimal"], [2, "厳格", "strict"], [1, "標準", "standard"]]) {
      await act(async () => { slider[sliderProps].onChange({ currentTarget: { value: String(index) } }); });
      assert.equal(slider.getAttribute("aria-valuetext"), label);
      assert.equal(comparison.hasAttribute("open"), true);
      assert.equal(comparison.querySelector('th[aria-current="true"]').textContent, "✓ " + label);
      assert.equal(comparison.querySelectorAll("td[data-current]").length, outcomes.length);
      assert.deepEqual(patches.at(-1), { importConfirmation: value });
      assert.equal(toggle.checked, false);
    }
    assert.equal(filterAppEntries(APP_SEARCH_ENTRIES, "厳格")[0]?.target, "settings-security-confirmation");

    // セットアップ済みの Windows では設定に案内するだけ。再マウントや初回検査で繰り返さない。
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    const { takeWindowsAvHint } = await server.ssrLoadModule("/src/unityOpen.ts");
    api.setupStatus = async () => ({ complete: true });
    const seen = new Map();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key) => seen.get(key) ?? null, setItem: (key, value) => seen.set(key, value),
      removeItem: (key) => seen.delete(key),
    } });
    const count = patches.length;
    await act(async () => { root.render(createElement(App, { key: "first" })); });
    const notice = () => document.body.textContent.includes("セキュリティ設定へ");
    for (let i = 0; i < 100 && !notice(); ++i) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    }
    assert.ok(notice());
    assert.equal(seen.get("vrclibman.unity.windowsAvHintSeen"), "1");
    assert.equal(takeWindowsAvHint([{ avScan: "disabled", findings: [{ kind: "editor_script" }] }]), false);
    await act(async () => { root.render(createElement(App, { key: "again" })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    assert.equal(notice(), false);
    assert.ok(patches.slice(count).every((patch) => !("windowsAvScan" in patch)));
  } finally {
    await act(async () => { root.unmount(); });
    await server.close();
  }
});
