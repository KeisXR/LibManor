import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { createReleaseNotes } from "../scripts/create-release-notes.mjs";

async function withUpdater(run) {
  const { window } = parseHTML(
    '<html><body><div id="root"></div></body></html>',
  );
  window.location = new URL("http://localhost:1420/");
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "Event",
    "CustomEvent",
    "EventTarget",
  ]) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: window[name],
    });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test" },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  const root = createRoot(document.getElementById("root"));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  const byText = (text) =>
    [...document.querySelectorAll("button")].find(
      (node) => node.textContent === text,
    );
  const click = async (text) =>
    act(async () => {
      const button = byText(text);
      assert.ok(button && !button.disabled, `${text} is enabled`);
      button.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
  try {
    // The browser fixture subscribes through a lazy preview import. Finish loading
    // it before mounting so teardown cannot close Vite with that import pending.
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api, appUpdater } = await server.ssrLoadModule("/src/api.ts");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const idle = {
      revision: 0,
      phase: "idle",
      version: null,
      notes: null,
      downloaded: 0,
      total: null,
      error: null,
      message: null,
    };
    await run({ server, api, appUpdater, AppUpdaterProvider, idle, act, createElement, root, tick, byText, click });
  } finally {
    delete window.__LIBMANOR_DISTRIBUTION__;
    await act(() => root.unmount());
    await server.close();
  }
}

test("sidebar opens release changes without navigating, downloading or dismissing the version", () =>
  withUpdater(async ({ server, api, appUpdater, AppUpdaterProvider, idle, act, createElement, root, click }) => {
    const { SidebarUpdaterBadge } = await server.ssrLoadModule("/src/components/SidebarUpdaterBadge.tsx");
    const notes = createReleaseNotes({
      appVersion: "99.0.0",
      extensionVersion: "99.0.0",
      template: readFileSync(".github/release-notes.md", "utf8"),
      changes: "### 表示の改善\n\n- 一覧を改善しました\n- <img src=x>",
    }).replaceAll(/\r?\n/g, "\r\n");
    const actions = [];
    api.settings = async () => ({ uiUpdateDismissedVersion: "" });
    api.updateSettings = async (patch) => { actions.push(patch); return patch; };
    appUpdater.download = async () => { actions.push("download"); return idle; };
    const render = async (phase, compact, body) => {
      appUpdater.status = async () => ({ ...idle, phase, version: "99.0.0", notes: body });
      await act(async () => root.render(createElement(AppUpdaterProvider, { key: phase },
        createElement(SidebarUpdaterBadge, { compact, onOpenSettings: () => actions.push("settings") }))));
    };
    await render("available", false, notes);
    assert.equal(document.querySelector("dialog"), null);
    await click("v99.0.0 に更新できます");
    const dialog = document.querySelector("dialog[open]");
    assert.equal(dialog.querySelector("h2").textContent, "v99.0.0 の変更点");
    assert.equal(dialog.querySelector("h3").textContent, "表示の改善");
    assert.equal(dialog.querySelectorAll("li").length, 2);
    assert.match(dialog.textContent, /<img src=x>/);
    assert.equal(dialog.querySelector("img"), null);
    assert.doesNotMatch(dialog.querySelector(".update-changes").textContent, /ダウンロード|再分類のおすすめ/);
    await click("あとで");
    assert.equal(document.querySelector("dialog"), null);
    assert.deepEqual(actions, []);
    await act(async () => document.querySelector('[aria-label="このバージョンは通知しない"]').click());
    assert.deepEqual(actions, [{ uiUpdateDismissedVersion: "99.0.0" }]);
    assert.equal(document.querySelector(".sidebar-updater-main"), null);

    await render("ready", true, "見出しのない変更内容");
    await act(async () => document.querySelector('button[aria-haspopup="dialog"]').click());
    assert.match(document.querySelector("dialog").textContent, /見出しのない変更内容/);
    await act(async () => document.querySelector("dialog").dispatchEvent(new Event("cancel")));
    assert.equal(document.querySelector("dialog"), null);
    await render("available", false, null);
    await click("v99.0.0 に更新できます");
    assert.match(document.querySelector("dialog").textContent, /変更点は掲載されていません/);
  }));

test("update dialog shares progress and restart safeguards with settings, even after reopening", () =>
  withUpdater(async ({ server, api, appUpdater, AppUpdaterProvider, idle, act, createElement, root, click, tick, byText }) => {
    const { SidebarUpdaterBadge } = await server.ssrLoadModule("/src/components/SidebarUpdaterBadge.tsx");
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    const available = { ...idle, phase: "available", version: "3.0.0", notes: "変更点の見本" };
    const ready = { ...available, phase: "ready", revision: 3 };
    const actions = [];
    let finishDownload;
    let failSave = true;
    api.settings = async () => ({ uiUpdateDismissedVersion: "" });
    appUpdater.status = async () => available;
    appUpdater.download = () => {
      actions.push("download");
      return new Promise((resolve) => { finishDownload = resolve; });
    };
    appUpdater.install = async () => {
      actions.push("install");
      return { ...ready, revision: 4, error: "更新できませんでした" };
    };
    const beforeInstall = async () => {
      actions.push("save");
      if (failSave) throw new Error("保存できません");
    };
    const render = (workInProgress, settings = false) => act(async () => {
      root.render(createElement(AppUpdaterProvider, null,
        createElement(SidebarUpdaterBadge, { workInProgress, onOpenSettings: () => actions.push("settings") }),
        settings && createElement(AppUpdater, { workInProgress, beforeInstall })));
      await tick();
    });
    mockIPC(() => undefined, { shouldMockEvents: true });
    try {
      await server.ssrLoadModule("@tauri-apps/api/event");
      await render(true);
      await click("v3.0.0 に更新できます");
      assert.ok(byText("更新をダウンロード").disabled);
      await render(false);
      await click("更新をダウンロード");
      assert.ok(byText("更新をダウンロード").disabled);
      await act(async () => emit("updater-changed", {
        ...available, phase: "downloading", revision: 1, downloaded: 50, total: 100,
      }));
      assert.equal(document.querySelector("dialog progress").getAttribute("value"), "50");
      await click("閉じて続ける");
      assert.equal(document.querySelector("dialog"), null);
      await act(async () => document.querySelector(".sidebar-updater-main").click());
      assert.match(document.querySelector("dialog").textContent, /ダウンロード中/);
      await act(async () => finishDownload({ ...available, revision: 2, error: "取得に失敗" }));
      assert.match(document.querySelector("dialog [role=alert]").textContent, /取得に失敗/);
      await click("更新をダウンロード");
      await act(async () => finishDownload(ready));
      assert.deepEqual(actions, ["download", "download"]);
      await render(true, true);
      assert.ok(document.querySelector("dialog .primary").disabled);
      await render(false, true);
      window.confirm = async () => false;
      await click("再起動して更新");
      assert.equal(actions.length, 2);
      window.confirm = async () => true;
      await click("再起動して更新");
      assert.match(document.querySelector("dialog [role=alert]").textContent, /保存できません/);
      failSave = false;
      await click("再起動して更新");
      assert.deepEqual(actions, ["download", "download", "save", "save", "install"]);
      assert.match(document.querySelector("dialog [role=alert]").textContent, /更新できませんでした/);
      await render(false);
      await click("再起動して更新");
      assert.deepEqual(actions.slice(-2), ["install", "install"], "no stale settings callback outside settings");

      let confirm;
      window.confirm = () => new Promise((resolve) => { confirm = resolve; });
      await click("再起動して更新");
      await render(true);
      await act(async () => confirm(true));
      assert.equal(actions.length, 6, "work started during confirmation prevents restart");
      assert.match(document.querySelector("dialog [role=alert]").textContent, /実行中の作業/);
    } finally {
      await act(async () => root.render(null));
      clearMocks();
      delete window.__TAURI_INTERNALS__;
      delete window.__TAURI_EVENT_PLUGIN_INTERNALS__;
    }
  }));

test("sidebar restart waits for the save on leaving Settings and keeps a failed draft for correction", () =>
  withUpdater(async ({ server, api, appUpdater, AppUpdaterProvider, idle, act, createElement, root, click }) => {
    const { SidebarUpdaterBadge } = await server.ssrLoadModule("/src/components/SidebarUpdaterBadge.tsx");
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    const { useSettingsAutosave } = await server.ssrLoadModule("/src/useSettingsAutosave.ts");
    const { inSettingsOrder } = await server.ssrLoadModule("/src/api.ts");
    const ready = { ...idle, phase: "ready", version: "3.0.0" };
    const initial = { uiUpdateDismissedVersion: "", libraryFolder: "original" };
    let autosave, rejectSave;
    let installs = 0;
    api.settings = async () => initial;
    api.updateSettings = () => inSettingsOrder(() => new Promise((_, reject) => { rejectSave = reject; }));
    appUpdater.status = async () => ready;
    appUpdater.install = async () => { installs++; return ready; };
    window.confirm = async () => true;
    function Settings() {
      autosave = useSettingsAutosave(() => {});
      return createElement(AppUpdater, { workInProgress: false, beforeInstall: autosave.flush });
    }
    const render = (settings) => act(async () => root.render(createElement(AppUpdaterProvider, null,
      createElement(SidebarUpdaterBadge, { workInProgress: false, onOpenSettings: assert.fail }),
      settings && createElement(Settings))));
    await render(true);
    await act(async () => {
      autosave.hydrate(initial, autosave.ticket());
      autosave.change({ libraryFolder: "draft" }, 10000);
    });
    await render(false);
    await click("v3.0.0 更新準備完了");
    await click("再起動して更新");
    assert.equal(installs, 0);
    await act(async () => rejectSave(new Error("保存に失敗しました")));
    assert.equal(installs, 0, "a rejected save must block installation");
    assert.match(document.querySelector("dialog [role=alert]").textContent, /保存に失敗しました/);
    await click("再起動して更新");
    assert.equal(installs, 0, "the failure must survive another attempt");
    await click("あとで");
    await render(true);
    await act(async () => autosave.hydrate(initial, autosave.ticket()));
    assert.equal(autosave.settings.libraryFolder, "draft");
    api.updateSettings = async (patch) => ({ ...initial, ...patch });
    await act(async () => autosave.change({ libraryFolder: "fixed" }));
    await render(false);
    await click("v3.0.0 更新準備完了");
    await click("再起動して更新");
    assert.equal(installs, 1);
  }));

test("updater requires explicit download and restart, survives stale status, and permits retries", () =>
  withUpdater(async ({ server, appUpdater, AppUpdaterProvider, idle, act, createElement, root, tick, byText, click }) => {
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    let current = idle;
    let checks = 0,
      downloads = 0,
      installs = 0,
      flushes = 0;
    let rejectFlush = false;
    appUpdater.status = async () => idle; // A late poll must never overwrite a newer response.
    appUpdater.check = async () => {
      checks++;
      return (current = {
        ...idle,
        revision: 1,
        phase: "available",
        version: "99.0.0",
        notes: "<img src=x onerror=alert(1)>",
      });
    };
    appUpdater.download = async () => {
      downloads++;
      return (current = {
        ...current,
        revision: current.revision + 1,
        phase: downloads === 1 ? "available" : "ready",
        error: downloads === 1 ? "署名を確認できません" : null,
      });
    };
    appUpdater.install = async () => {
      installs++;
      return (current = {
        ...current,
        revision: current.revision + 1,
        phase: "ready",
        error: "更新を適用できませんでした",
      });
    };
    const beforeInstall = async () => {
      flushes++;
      if (rejectFlush) throw new Error("設定を保存できません");
    };
    const render = (workInProgress = false) =>
      root.render(
        createElement(AppUpdaterProvider, null, createElement(AppUpdater, { beforeInstall, workInProgress })),
      );
    await act(async () => {
      render();
      await tick();
    });
    assert.equal(checks, 0, "mount only reads local state");
    await click("更新を確認");
    assert.equal(checks, 1);
    assert.equal(downloads, 0);
    assert.ok(document.body.textContent.includes("v99.0.0 に更新できます"));
    assert.equal(
      document.querySelector("img"),
      null,
      "release notes are plain text",
    );
    await click("更新をダウンロード");
    assert.ok(
      document.querySelector('[role="alert"]').textContent.includes("署名"),
    );
    assert.equal(installs, 0);
    await click("更新をダウンロード");
    assert.ok(document.body.textContent.includes("準備ができました"));
    await act(async () => {
      render(true);
      await tick();
    });
    assert.ok(byText("再起動して更新").disabled);
    await act(async () => {
      render();
      await tick();
    });
    window.confirm = () => false;
    await click("再起動して更新");
    assert.equal(installs, 0);
    assert.equal(flushes, 0);
    window.confirm = () => true;
    rejectFlush = true;
    await click("再起動して更新");
    assert.equal(installs, 0, "unsaved settings block installation");
    assert.ok(document.body.textContent.includes("設定を保存できません"));
    rejectFlush = false;
    await click("再起動して更新");
    assert.equal(installs, 1);
    assert.ok(document.body.textContent.includes("更新を適用できませんでした"));
    await click("再起動して更新");
    assert.equal(installs, 2, "installation failure can be retried");

    // A Store window must not offer a GitHub install, even with an old ready state.
    window.__LIBMANOR_DISTRIBUTION__ = "msstore";
    let opened = 0;
    appUpdater.openStore = async () => { opened++; };
    await act(async () => render());
    assert.equal(byText("更新を確認"), undefined);
    assert.equal(byText("再起動して更新"), undefined);
    assert.equal(byText("リリース一覧"), undefined);
    await click("Microsoft Store で開く");
    assert.equal(opened, 1);
    assert.equal(installs, 2);
  }));

test("startup checks once across pending changes, failures and StrictMode; manual checks still work", async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  for (const name of ["window", "document", "HTMLElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  mockIPC(() => undefined, { shouldMockEvents: true });
  const { act, createElement, StrictMode } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const root = createRoot(document.getElementById("root"));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    const { appUpdater } = await server.ssrLoadModule("/src/api.ts");
    const { AppUpdaterProvider, useAppUpdater, useStartupUpdateCheck } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const idle = { revision: 0, phase: "idle", version: null, notes: null, downloaded: 0, total: null, error: null, message: null };
    appUpdater.status = async () => idle;
    let updater;
    function Probe({ enabled }) {
      updater = useAppUpdater();
      useStartupUpdateCheck(enabled);
      return null;
    }
    const render = (key, enabled) => root.render(createElement(StrictMode, null,
      createElement(AppUpdaterProvider, { key }, createElement(Probe, { enabled }))));

    for (const outcome of ["current", "available", "idle", "reject"]) {
      const calls = [];
      let complete;
      appUpdater.check = (manual) => {
        calls.push(manual);
        return new Promise((resolve, reject) => {
          complete = () => outcome === "reject"
            ? reject(new Error("通信失敗"))
            : resolve({ ...idle, revision: calls.length, phase: outcome });
        });
      };
      await act(async () => { render(outcome, true); await tick(); });
      assert.deepEqual(calls, [false], "StrictMode starts one automatic check");
      assert.equal(updater.pending, true);
      await act(async () => { complete(); await tick(); });
      assert.equal(updater.pending, false);
      assert.deepEqual(calls, [false], `${outcome} does not trigger another automatic check`);
      await act(async () => { render(outcome, false); await tick(); });
      await act(async () => { render(outcome, true); await tick(); });
      assert.deepEqual(calls, [false], "re-enabling does not repeat the startup check");

      await act(async () => {
        void updater.check(true);
        void updater.check(true);
        await tick();
      });
      assert.deepEqual(calls, [false, true], "manual retry is allowed, concurrent calls are ignored");
      await act(async () => { complete(); await tick(); });
      assert.equal(updater.pending, false);
      assert.deepEqual(calls, [false, true], "manual completion does not restart the startup check");
    }
    await act(async () => { render("disabled", false); await tick(); });
    let checks = 0;
    appUpdater.check = async () => { checks++; return idle; };
    await act(async () => { render("disabled", false); await tick(); });
    assert.equal(checks, 0, "disabled startup does not check");
    await act(async () => { render("disabled", true); await tick(); });
    assert.equal(checks, 1, "settings loaded after mount can enable the startup check");
    appUpdater.status = async () => ({ ...idle, phase: "unavailable" });
    await act(async () => { render("unavailable", true); await tick(); });
    assert.equal(checks, 1, "builds without an updater skip the startup check");

    window.__LIBMANOR_DISTRIBUTION__ = "msstore";
    let reads = 0;
    appUpdater.status = async () => { reads++; return idle; };
    await act(async () => { render("store", true); await tick(); });
    assert.equal(reads, 0, "Store does not initialize the GitHub updater");
    assert.equal(checks, 1, "shared startup preference cannot start a GitHub check in Store");
  } finally {
    delete window.__LIBMANOR_DISTRIBUTION__;
    await act(() => root.unmount());
    clearMocks();
    await server.close();
  }
});
