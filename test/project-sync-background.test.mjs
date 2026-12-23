import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// 「プロジェクト同期」の段階 5（docs/project-sync.md）: 閉じると同期も止まることの注意と、初めて閉じたときの案内、
// OS の通知を押したときの行き先。値はすべて架空のもの（MyWorld / pc-a）。

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));
const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

function setupDom(url = "http://127.0.0.1:1420/#/project-sync") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const ROOT = "C:\\Example\\UnityProjects";

function row(name, overrides = {}) {
  const path = `${ROOT}\\${name}`;
  return {
    path, normalized_path: path.toLowerCase(), name, source: "alcom", source_label: "ALCOM", registration: "unmanaged",
    list_label: "", enabled: false, stored: false, stored_enabled: false, switch_enabled: false, switch_reason: "",
    can_disable: false, can_remove: false, sandbox: false, real_project: false, in_place: false, repo_ready: false,
    folder_exists: true, record_only: false, remote: null, project_id: null, onboard: "", unpushed: 0,
    release_pending: false, can_relocate: false, ...overrides,
  };
}

function registry(projects) {
  return {
    config_path: "", vcc_root: "", message: "", used_source: null, warnings: [], projects,
    tray: { label: "", detail: "", enabled_count: 0 }, config_readable: true, config_writable: true,
  };
}

function status(name, state = "idle") {
  return {
    path: `${ROOT}\\${name}`, name, state, phase: "", message: "", dirty: false, unity_running: false, unity_source: "",
    unity_process_check: "ok", last_run: null, last_ok: null,
    lock_owner: null, lock_heartbeat_at: null, lock_stale: false, lock_oid: null, waiting_launch: false,
  };
}

function snapshot(projects, backgroundMode) {
  return { projects, notices: [], label: "同期オン 1 件", detail: "", running: true, startError: null, backgroundMode };
}

async function loadModule(t, path) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  t.after(() => server.close());
  return { server, module: await server.ssrLoadModule(path) };
}

test("the standing note shows only while background mode is off and a project syncs", async (t) => {
  const { module } = await loadModule(t, "/src/projectSyncBackground.ts");
  const { closeStopsSync } = module;
  const on = [row("MyWorld", { enabled: true })];
  assert.equal(closeStopsSync(null, on), false, "not read yet");
  assert.equal(closeStopsSync(snapshot([status("MyWorld")], false), on), true);
  assert.equal(closeStopsSync(snapshot([status("MyWorld")], true), on), false, "background mode keeps syncing");
  assert.equal(closeStopsSync(snapshot([], false), [row("MyWorld")]), false, "nothing syncs");
  assert.equal(closeStopsSync(snapshot([], false), on), true, "a switched-on row counts before its syncer starts");
});

test("a notification's route only opens the tab or one of its rows", async (t) => {
  const { module } = await loadModule(t, "/src/projectSyncBackground.ts");
  const { projectSyncRoute } = module;
  assert.equal(projectSyncRoute("#/project-sync"), "#/project-sync");
  // The exact form Rust builds (project_sync/notify.rs: click_route + encode_component).
  assert.equal(projectSyncRoute("#/project-sync/item/X%3A%5CSync%5CMyWorld"), "#/project-sync/item/X%3A%5CSync%5CMyWorld");
  for (const bad of [null, 1, "", "#/settings", "#/project-sync/item/", "#/project-sync/item/a/b", "#/project-sync/item/a?x", "javascript:alert(1)", "#/project-sync/other"]) {
    assert.equal(projectSyncRoute(bad), null, String(bad));
  }
  const rust = source("../src-tauri/src/project_sync/notify.rs");
  assert.match(rust, /pub\(crate\) const TAB_ROUTE: &str = "#\/project-sync";/);
  assert.match(rust, /format!\("\{TAB_ROUTE\}\/item\/\{\}", encode_component\(&first\)\)/);
  // The same encoding as the tab's own links.
  assert.match(source("../src/projectSyncProjects.ts"), /`#\/project-sync\/item\/\$\{encodeURIComponent\(path\)\}`/);
});

test("a clicked notification's route is taken once on mount and on Rust's event, only while on", async (t) => {
  const window = setupDom("http://127.0.0.1:1420/#/");
  window.__TAURI_INTERNALS__ = {};
  t.after(() => { delete window.__TAURI_INTERNALS__; });
  const { server, module } = await loadModule(t, "/src/projectSyncBackground.ts");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const routes = ["#/project-sync/item/X%3A%5CSync%5CMyWorld", "#/settings", "#/project-sync/item/X%3A%5CSync%5CMyWorld", null];
  let takes = 0;
  let repeats = 0;
  const hooks = new Map();
  api.projectSyncTakeRoute = async () => { takes += 1; return routes.shift() ?? null; };
  api.onProjectSyncEvent = (name, run) => { hooks.set(name, run); return () => hooks.delete(name); };
  function Probe({ enabled }) {
    module.useProjectSyncRoute(enabled, () => { repeats += 1; });
    return null;
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.render(null)); });
  await act(async () => { root.render(createElement(Probe, { enabled: false })); await delay(); });
  assert.equal(takes, 0, "off: never asks");
  assert.equal(hooks.size, 0, "off: never listens");
  await act(async () => { root.render(createElement(Probe, { enabled: true })); await delay(); });
  assert.equal(takes, 1, "taken on mount (a recreated window gets it too)");
  assert.equal(window.location.hash, "#/project-sync/item/X%3A%5CSync%5CMyWorld");
  await act(async () => { hooks.get("project-sync-open-route")(); await delay(); });
  assert.equal(takes, 2);
  assert.equal(window.location.hash, "#/project-sync/item/X%3A%5CSync%5CMyWorld", "a foreign route is refused");
  assert.equal(repeats, 0, "a refused route is no repeat");
  // The same row's notification clicked again: the hash cannot change, so the tab is told to show it again.
  await act(async () => { hooks.get("project-sync-open-route")(); await delay(); });
  assert.equal(takes, 3);
  assert.equal(repeats, 1);
  // Nothing waiting: nothing happens.
  await act(async () => { hooks.get("project-sync-open-route")(); await delay(); });
  assert.equal(repeats, 1);
});

test("Rust's events are not registered or passed on after the page stops listening, and a failed listen is swallowed", async (t) => {
  const window = setupDom();
  const { server } = await loadModule(t, "/src/projectSyncBackground.ts");
  const { onProjectSyncEvent } = await server.ssrLoadModule("/src/api.ts");
  let handler = null;
  let listens = 0;
  let listen = async () => 7;
  window.__TAURI_INTERNALS__ = {
    transformCallback: (callback) => { handler = callback; return 1; },
    invoke: async (command) => {
      if (command !== "plugin:event|listen") return null;
      listens += 1;
      return listen();
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  try {
    // Stopped before the event module has loaded: never registered at all.
    const early = onProjectSyncEvent("project-sync-close-notice", () => assert.fail("never called"));
    early();
    await delay();
    assert.equal(listens, 0, "not registered after stopping");

    let runs = 0;
    const stop = onProjectSyncEvent("project-sync-close-notice", () => { runs += 1; });
    await delay();
    assert.equal(listens, 1);
    handler({ event: "project-sync-close-notice", id: 1, payload: null });
    assert.equal(runs, 1);
    stop();
    // An event already on its way when the page stops listening (the feature went off) is not passed on.
    handler({ event: "project-sync-close-notice", id: 1, payload: null });
    assert.equal(runs, 1);

    const unhandled = [];
    const seen = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", seen);
    try {
      listen = async () => { throw new Error("listen failed"); };
      const stopFailed = onProjectSyncEvent("project-sync-open-route", () => assert.fail("never called"));
      await delay();
      await delay();
      stopFailed();
    } finally {
      process.off("unhandledRejection", seen);
    }
    assert.deepEqual(unhandled, []);
  } finally {
    delete window.__TAURI_INTERNALS__;
    delete window.__TAURI_EVENT_PLUGIN_INTERNALS__;
  }
});

test("the tab shows the standing note with a link to the startup settings", async (t) => {
  const window = setupDom();
  const { server, module } = await loadModule(t, "/src/components/projectSync/ProjectSyncWorkspace.tsx");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  let background = false;
  api.projectSyncProjects = async () => registry([row("MyWorld", { enabled: true, can_disable: true })]);
  api.projectSyncSyncStatus = async () => snapshot([status("MyWorld")], background);
  api.projectSyncSettings = async () => ({ debounce_seconds: 20, pull_interval_seconds: 600, retry_seconds: 60, server_url: "", username: "", clone_root: "", unity_path: "", plain_http_allowed: [] });
  let noticeHook = null;
  api.onProjectSyncNotice = (hook) => { noticeHook = hook; return () => { noticeHook = null; }; };
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.render(null)); });
  await act(async () => { root.render(createElement(module.ProjectSyncWorkspace, { focus: null })); await delay(); });
  const wait = async (check) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await act(delay);
    }
    assert.fail(document.body.textContent.slice(0, 400));
  };
  await wait(() => document.getElementById("project-sync-close-note"));
  const note = document.getElementById("project-sync-close-note");
  assert.match(note.textContent, /ウィンドウを閉じると LibManor が終了し、同期も止まります/);
  assert.match(note.textContent, /「バックグラウンドで動作」をオンにしてください/);
  const link = note.querySelector("a");
  assert.equal(link.textContent, "起動と常駐の設定を開く");
  assert.equal(link.getAttribute("href"), "#/settings");
  assert.match(source("../src/components/projectSync/ProjectSyncWorkspace.tsx"), /<SettingsLink section="settings-startup">起動と常駐の設定を開く<\/SettingsLink>/);

  background = true;
  // A notice makes the tab read the snapshot again at once (no waiting for the 3-second poll).
  assert.ok(noticeHook, "the tab listens for notices");
  await act(async () => { noticeHook({ project: "MyWorld", kind: "lock", title: "ロックで送れません", message: "", at: "2026-12-01T10:00:00+09:00" }); await delay(); });
  await wait(() => !document.getElementById("project-sync-close-note"));
});

test("the first-close notice appears on Rust's event; closing anyway asks Rust to close again", async (t) => {
  const window = setupDom("http://127.0.0.1:1420/#/");
  const { server, module } = await loadModule(t, "/src/components/projectSync/ProjectSyncCloseNotice.tsx");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const hooks = new Map();
  let closes = 0;
  api.onProjectSyncEvent = (name, run) => { hooks.set(name, run); return () => hooks.delete(name); };
  api.projectSyncCloseWindow = async () => { closes += 1; };
  const root = createRoot(document.getElementById("root"));
  t.after(async () => { await act(async () => root.render(null)); });
  await act(async () => { root.render(createElement(module.ProjectSyncCloseNotice, { enabled: false })); await delay(); });
  assert.equal(hooks.size, 0, "off: never listens");
  await act(async () => { root.render(createElement(module.ProjectSyncCloseNotice, { enabled: true })); await delay(); });
  assert.equal(document.getElementById("project-sync-close-notice"), null, "nothing until Rust asks");
  await act(async () => { hooks.get("project-sync-close-notice")(); await delay(); });
  const dialog = document.getElementById("project-sync-close-notice");
  assert.ok(dialog);
  assert.equal(dialog.getAttribute("role"), "dialog", "hides the docked browser (BROWSER_PANEL_COVER_SELECTORS)");
  assert.match(dialog.textContent, /ウィンドウを閉じると、プロジェクト同期も止まります/);
  assert.match(dialog.textContent, /この案内は 1 回だけ表示します/);
  await act(async () => { document.getElementById("project-sync-close-anyway").dispatchEvent(new window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(closes, 1);

  // 「設定を開く」 closes the notice and leaves the window open.
  await act(async () => { root.render(null); await delay(); });
  await act(async () => { root.render(createElement(module.ProjectSyncCloseNotice, { enabled: true })); await delay(); });
  await act(async () => { hooks.get("project-sync-close-notice")(); await delay(); });
  await act(async () => { document.getElementById("project-sync-close-settings").dispatchEvent(new window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(document.getElementById("project-sync-close-notice"), null);
  assert.equal(closes, 1);
  assert.equal(window.location.hash, "#/settings");

  // Switching the feature off closes an open notice, and a late event does not open it again.
  await act(async () => { hooks.get("project-sync-close-notice")(); await delay(); });
  assert.ok(document.getElementById("project-sync-close-notice"));
  const late = hooks.get("project-sync-close-notice");
  await act(async () => { root.render(createElement(module.ProjectSyncCloseNotice, { enabled: false })); await delay(); });
  assert.equal(document.getElementById("project-sync-close-notice"), null, "closed when the feature goes off");
  assert.equal(hooks.size, 0, "and no longer listens");
  await act(async () => { late(); await delay(); });
  assert.equal(document.getElementById("project-sync-close-notice"), null, "a late event opens nothing");
});

test("the app wires the notice and the route only while the feature is on", () => {
  const app = source("../src/App.tsx");
  assert.match(app, /useProjectSyncRoute\(projectSyncEnabled === true, repeatProjectSyncRoute\);/);
  assert.match(app, /<ProjectSyncPage focus=\{route\.focus \?\? null\} focusRequest=\{projectSyncRepeat\} \/>/);
  assert.match(app, /<ProjectSyncCloseNotice enabled=\{projectSyncEnabled === true\} \/>/);
  const lib = source("../src-tauri/src/lib.rs");
  assert.match(lib, /project_sync::notify::open_urls\(&handle, urls\.iter\(\)\.map\(\|url\| url\.as_str\(\)\)\);/);
  assert.match(lib, /project_sync::notify::project_sync_take_route,/);
  assert.match(lib, /project_sync::background::project_sync_close_window,/);
  // The arrival notifications keep their own toast URL.
  const arrival = source("../src-tauri/src/arrival_notice.rs");
  assert.match(arrival, /toast_xml_launching\(title, body, OPEN_URL\)/);
  assert.match(arrival, /const OPEN_URL: &str = "vrclibman:\/\/open";/);
  // No process-wide notification identity and no other notification crate.
  for (const path of ["../src-tauri/src/project_sync/notify.rs", "../src-tauri/src/project_sync/background.rs"]) {
    const text = source(path);
    assert.doesNotMatch(text, /SetCurrentProcessExplicitAppUserModelID|notify_rust/);
  }
  assert.doesNotMatch(source("../src-tauri/Cargo.toml"), /notify-rust/);
});

test("the preview reports background mode off and has no notification route", async (t) => {
  const { module } = await loadModule(t, "/src/preview/projectSync.ts");
  const { previewProjectSyncDispatch } = module;
  assert.deepEqual(previewProjectSyncDispatch("project_sync_take_route", {}), { value: null }, "null even while off");
  previewProjectSyncDispatch("project_sync_set_enabled", { enabled: true });
  assert.equal(previewProjectSyncDispatch("project_sync_sync_status", {}).value.backgroundMode, false);
  assert.throws(() => previewProjectSyncDispatch("project_sync_close_window", {}));
  previewProjectSyncDispatch("project_sync_set_enabled", { enabled: false });
});
