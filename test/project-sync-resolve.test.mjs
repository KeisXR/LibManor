import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// 「プロジェクト同期」の競合の解決・復帰・履歴から戻す（段階 4、docs/project-sync.md）。
// 値はすべて架空のもの（forgejo.example.test / alice / MyWorld / pc-a / pc-b）。同期エンジンの画面の
// テスト（vcc-git-sync の apps/desktop/ui/app.test.cjs）のうち、競合と復帰に当てはまるものを写している。

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

function setupDom(url = "http://127.0.0.1:1420/#/project-sync") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "Element", "Node", "HTMLInputElement", "HTMLTextAreaElement", "Event", "CustomEvent", "EventTarget", "FocusEvent", "MouseEvent", "KeyboardEvent"]) {
    if (window[name] !== undefined) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  window.document.hasFocus = () => true;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => "visible" });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const ROOT = "C:\\Example\\UnityProjects";
const SANDBOX = "C:\\Example\\vcc-git-sync-projects";

function row(name, folder, overrides = {}) {
  const path = `${folder}\\${name}`;
  return {
    path, normalized_path: path.toLowerCase(), name, source: "alcom", source_label: "ALCOM", registration: "enabled",
    list_label: "同期オン", enabled: true, stored: true, stored_enabled: true, switch_enabled: false, switch_reason: "",
    can_disable: true, can_remove: false, sandbox: false, real_project: true, in_place: false, repo_ready: true,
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

function status(path, name, state, overrides = {}) {
  return {
    path, name, state, phase: "", message: "", dirty: false, unity_running: false, unity_source: "",
    unity_process_check: "ok", last_run: null, last_ok: null,
    lock_owner: null, lock_heartbeat_at: null, lock_stale: false, lock_oid: null, waiting_launch: false,
    ...overrides,
  };
}

function snapshot(projects, notices = []) {
  return { projects, notices, label: "同期オン 1 件", detail: "", running: true, startError: null };
}

function side(host, kind, commit) {
  return { host, kind, commit, message: `auto: ${host}`, committed_at: "2026-12-01T09:20:00+09:00", mtime: null, size: 2048, lfs: false };
}

function conflictView(overrides = {}) {
  return {
    phase: "paused-conflict", branch: "conflict/pc-b-20261201", conflict_count: 2, message: "競合として退避しました。",
    files: [
      { path: "Assets/Scenes/Main.unity", conflict: true, local: side("pc-b", "変更", "4f2c9a1e77"), remote: side("pc-a", "変更", "9b81d0c3aa"), default_take: null },
      { path: "Assets/note.txt", conflict: true, local: side("pc-b", "変更", "4f2c9a1e77"), remote: side("pc-a", "削除", "9b81d0c3aa"), default_take: null },
      { path: "Assets/Prefabs/Door.prefab", conflict: false, local: null, remote: side("pc-a", "追加", "9b81d0c3aa"), default_take: "remote" },
    ],
    ...overrides,
  };
}

function entry(id, time, overrides = {}) {
  return {
    id, short_id: id.slice(0, 7), committed_at: "", time, committed_utc: "", host: "pc-a", kind: "auto", auto_merged: false, restored_from: null,
    message: `auto: pc-a ${time}`, added: 0, modified: 1, deleted: 0, files: [{ path: "Assets/note.txt", kind: "変更" }],
    more_files: 0, sent: true, current: false, ...overrides,
  };
}

const HEAD = "20177a5c0000000000000000000000000000beef";
const FIRST = "ca6f5e6d0000000000000000000000000000cafe";

function plan(target, paths = [], overrides = {}) {
  const whole = paths.length === 0;
  const changes = whole
    ? [
      { path: "Assets/Prefabs/cube.prefab", change: "増える" },
      { path: "Assets/Prefabs/cube.prefab.meta", change: "増える" },
      { path: "Assets/note.txt", change: "変わる" },
    ]
    : [{ path: "Assets/Prefabs/cube.prefab", change: "増える" }, { path: "Assets/Prefabs/cube.prefab.meta", change: "増える" }];
  return {
    target: entry(target, "2026-12-02 08:44", { host: "pc-a" }), head: HEAD, whole, paths,
    selected: whole ? [] : ["Assets/Prefabs/cube.prefab", "Assets/Prefabs/cube.prefab.meta"],
    changes, appear: 2, disappear: 0, change: whole ? 1 : 0, uncommitted: [], blocking: [],
    notes: ["Library などの追跡していないフォルダは変えません。戻した結果は新しい記録として残り、戻す前の時点にもあとで戻せます。"],
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Renders the tab's project part with a stubbed api. Returns helpers and the call log. */
async function mount(t, stubs, focus = null) {
  const window = setupDom();
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const { act, createElement, Fragment } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
  const { useBanners } = await server.ssrLoadModule("/src/useBanners.ts");
  const { ErrorBanner, NoticeBanner } = await server.ssrLoadModule("/src/components/NoticeBanner.tsx");
  const { ProjectSyncWorkspace } = await server.ssrLoadModule("/src/components/projectSync/ProjectSyncWorkspace.tsx");
  const calls = [];
  const log = (name, fn) => async (...args) => { calls.push([name, ...args]); return fn(...args); };
  const defaults = {
    projectSyncProjects: () => registry([]),
    projectSyncSyncStatus: () => snapshot([]),
    projectSyncSettings: () => ({ debounce_seconds: 20, pull_interval_seconds: 600, retry_seconds: 60, server_url: "", username: "", clone_root: "", unity_path: "", plain_http_allowed: [] }),
  };
  for (const [name, fn] of Object.entries({ ...defaults, ...stubs })) api[name] = log(name, fn);
  api.onProjectSyncNotice = () => () => {};
  function ShellHarness({ focus: currentFocus, focusRequest }) {
    const b = useBanners();
    const shell = { revision: 0, refresh: () => {}, notify: b.notify, fail: b.fail, resolveFailure: b.resolveFailure };
    return createElement(
      ShellProvider,
      { value: shell },
      createElement(
        Fragment,
        null,
        b.error && createElement(ErrorBanner, { key: b.error.id, error: b.error, queuedCount: b.errorQueueCount, onDismiss: b.dismissError, onRemoved: b.removeError }),
        b.notice && createElement(NoticeBanner, { key: b.notice.id, notice: b.notice, queuedCount: b.noticeQueueCount, onDismiss: b.dismissNotice, onAction: b.runNoticeAction, onRemoved: b.removeNotice }),
        createElement(ProjectSyncWorkspace, { focus: currentFocus, focusRequest }),
      ),
    );
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => { root.render(null); });
    await server.close();
  });
  await act(async () => root.render(createElement(ShellHarness, { focus })));
  const wait = async (check, what = "") => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await act(delay);
    }
    assert.fail(`DOM did not settle ${what}: ${document.body.textContent.slice(0, 600)}`);
  };
  const click = async (node) => {
    assert.ok(node, "click target exists");
    assert.ok(!node.disabled, "click target is enabled");
    await act(async () => {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      await delay();
    });
  };
  const check = async (node) => {
    await act(async () => {
      node.checked = !node.checked;
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const typeInto = async (node, value) => {
    await act(async () => {
      node.value = value;
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const rowOf = (name) => [...document.querySelectorAll(".project-sync-row")].find((node) => node.querySelector("strong")?.textContent === name);
  const button = (scope, label) => [...scope.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
  const count = (name) => calls.filter((call) => call[0] === name).length;
  const text = (selector) => document.querySelector(selector)?.textContent ?? "";
  const banner = (kind = "notice") => document.querySelector(`.banner.${kind} .banner-message`)?.textContent ?? "";
  const rerender = async (next, focusRequest = 0) => { await act(async () => root.render(createElement(ShellHarness, { focus: next, focusRequest }))); };
  const force = async (node) => {
    await act(async () => { node.dispatchEvent(new window.Event("click", { bubbles: true })); await delay(); });
  };
  return { window, act, api, calls, wait, click, force, check, typeInto, rowOf, button, count, text, banner, rerender };
}

// ---- 競合の解決 ----

test("the conflict screen shows both sides, fills one-sided files, and needs a choice for the rest", async (t) => {
  const shared = row("SharedWorld", SANDBOX, { sandbox: true });
  const work = deferred();
  let asked = "";
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => work.promise,
  });
  a.window.confirm = (message) => { asked = message; return true; };
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the view");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncConflictView"), ["projectSyncConflictView", shared.path]);
  assert.match(a.text("#project-sync-conflict-title"), /競合の解決：SharedWorld/);
  assert.match(a.text("#project-sync-conflict"), /採用しない側も退避ブランチと履歴に残ります。ファイルの中身は混ぜません。/);
  const files = [...document.querySelectorAll("#project-sync-conflict-body > li")];
  assert.equal(files.length, 3);
  assert.match(files[0].textContent, /このPC：pc-b/);
  assert.match(files[0].textContent, /相手：pc-a/);
  assert.match(files[0].textContent, /コミット 4f2c9a1e/);
  assert.match(files[2].textContent, /このPC：変更なし/);
  assert.match(files[2].textContent, /採用：相手の変更を反映/);
  assert.equal(files[2].querySelectorAll("input").length, 0, "a one-sided file needs no choice");

  // Apply waits for every undecided file.
  const apply = document.querySelector("#project-sync-conflict-apply");
  assert.ok(apply.disabled);
  assert.match(a.text("#project-sync-conflict-undecided"), /まだ選んでいないファイルが 2 件あります/);
  await a.check(files[0].querySelector('input[value="local"]'));
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  await a.check(files[1].querySelector('input[value="remote"]'));
  assert.ok(!document.querySelector("#project-sync-conflict-apply").disabled);
  assert.equal(document.querySelector("#project-sync-conflict-undecided"), null);

  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.count("projectSyncConflictApply") === 1, "for the apply");
  assert.match(asked, /「SharedWorld」の競合を、選んだ内容で確定します（このPCを採用 1 件・相手を採用 1 件・片方だけの変更 1 件はそのまま反映）/);
  assert.match(asked, /退避ブランチ（conflict\/pc-b-20261201）と履歴に残ります/);
  // Only the user's choices are sent; the one-sided file uses the engine's default.
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncConflictApply"), ["projectSyncConflictApply", shared.path, [
    { path: "Assets/Scenes/Main.unity", take: "local" },
    { path: "Assets/note.txt", take: "remote" },
  ]]);
  assert.equal(document.querySelector("#project-sync-conflict").getAttribute("aria-busy"), "true");
  assert.match(a.text("#project-sync-conflict-progress"), /適用しています/);
  assert.ok(document.querySelector('#project-sync-conflict [role="progressbar"]'));
  assert.ok([...document.querySelectorAll("#project-sync-conflict button, #project-sync-conflict input")].every((node) => node.disabled));
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled), "other rows wait");
  // A second press does nothing.
  await a.act(async () => { document.querySelector("#project-sync-conflict-apply").dispatchEvent(new a.window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(a.count("projectSyncConflictApply"), 1);
  work.resolve({ phase: "synced", pushed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the panel to close");
  assert.match(a.banner("notice"), /選んだ内容で確定し、送信しました。/);
});

test("all on one side picks every conflicting file; a declined confirmation sends nothing", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => assert.fail("not sent"),
  });
  a.window.confirm = () => false;
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-remote") && !document.querySelector("#project-sync-conflict-all-remote").disabled, "for the view");
  await a.click(document.querySelector("#project-sync-conflict-all-remote"));
  const checked = [...document.querySelectorAll("#project-sync-conflict-body input")].filter((node) => node.checked).map((node) => node.value);
  assert.deepEqual(checked, ["remote", "remote"]);
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.act(delay);
  assert.equal(a.count("projectSyncConflictApply"), 0);
  assert.ok(document.querySelector("#project-sync-conflict"), "the screen stays open");
});

test("a conflicting file named like an Object property still needs a choice", async (t) => {
  // Paths come from the peer. A plain object would answer `constructor` with Object's own function
  // and count the file as decided; nothing may be sent for a file the user did not choose.
  const shared = row("SharedWorld", SANDBOX);
  const files = ["constructor", "toString", "__proto__"].map((path) => ({ ...conflictView().files[0], path }));
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView({ conflict_count: files.length, files }),
    projectSyncConflictApply: () => ({ phase: "synced", pushed: true, messages: [] }),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelectorAll("#project-sync-conflict-body > li").length === 3, "for the view");
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  assert.match(a.text("#project-sync-conflict-undecided"), /まだ選んでいないファイルが 3 件あります/);
  const rows = [...document.querySelectorAll("#project-sync-conflict-body > li")];
  await a.check(rows[0].querySelector('input[value="local"]'));
  await a.check(rows[1].querySelector('input[value="remote"]'));
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled, "__proto__ is still undecided");
  await a.check(rows[2].querySelector('input[value="local"]'));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.count("projectSyncConflictApply") === 1, "for the apply");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncConflictApply")[2], [
    { path: "constructor", take: "local" },
    { path: "toString", take: "remote" },
    { path: "__proto__", take: "local" },
  ]);
});

test("a failed or locked apply keeps the choices and permits a retry", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  let reply = () => Promise.reject(new Error("offline"));
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView({ conflict_count: 1, files: conflictView().files.slice(0, 1) }),
    projectSyncConflictApply: () => reply(),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-local") && !document.querySelector("#project-sync-conflict-all-local").disabled, "for the view");
  await a.click(document.querySelector("#project-sync-conflict-all-local"));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.text("#project-sync-conflict-error").includes("offline"), "for the error");
  assert.ok(document.querySelector("#project-sync-conflict"));
  assert.deepEqual([...document.querySelectorAll("#project-sync-conflict-body input")].filter((node) => node.checked).map((node) => node.value), ["local"]);
  reply = () => ({ phase: "locked", messages: ["pc-a が編集中です"] });
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => a.text("#project-sync-conflict-error").includes("適用は完了していません（locked）。pc-a が編集中です"), "for the locked reply");
  assert.ok(document.querySelector("#project-sync-conflict"));
  reply = () => ({ phase: "pending-push", pushed: false, messages: ["つながったら送ります。"] });
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the panel to close");
  assert.match(a.banner("error"), /確定しました（pending-push）。\s*つながったら送ります。/);
  assert.equal(a.count("projectSyncConflictApply"), 3);
});

test("opening the conflict screen says it is loading; an unreadable one shows the engine's error", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const view = deferred();
  let reply = () => view.promise;
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => reply(),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  assert.equal(document.querySelector("#project-sync-conflict")?.getAttribute("role"), "dialog");
  assert.equal(document.querySelector("#project-sync-conflict")?.getAttribute("aria-modal"), "true");
  assert.match(a.text("#project-sync-conflict-progress"), /競合の内容を読み込んでいます。数秒かかることがあります/);
  assert.ok(document.querySelector('#project-sync-conflict [role="progressbar"]'));
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  view.resolve(conflictView());
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the view");
  assert.doesNotMatch(a.text("#project-sync-conflict-progress"), /読み込んでいます/);
  await a.click(document.querySelector("#project-sync-conflict-close"));
  reply = () => Promise.reject("このプロジェクトは同期がオンになっていません");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => a.banner("error").includes("このプロジェクトは同期がオンになっていません"), "for the error");
  assert.equal(document.querySelector("#project-sync-conflict"), null);
});

test("a conflict notice's row opens on its conflict screen", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")], [
      { id: 3, project: "SharedWorld", path: shared.path, kind: "conflict", title: "競合しました", message: "pc-a と同じファイルを変更していました。", at: "2026-12-01T09:31:00Z" },
    ]),
    projectSyncConflictView: () => conflictView(),
  }, shared.path);
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the conflict screen");
  assert.equal(a.count("projectSyncConflictView"), 1);
  assert.match(a.text("#project-sync-notices"), /この行を表示（競合の解決）/);
});

test("leaving a notice's row and opening it again opens its conflict screen again", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
  }, shared.path);
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the conflict screen");
  await a.click(document.querySelector("#project-sync-conflict-close"));
  // The same opening is handled once: closing it keeps it closed.
  await a.rerender(shared.path);
  await a.act(delay);
  assert.equal(document.querySelector("#project-sync-conflict"), null);
  // Back to the tab, then the notice's row again.
  await a.rerender(null);
  await a.rerender(shared.path);
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the screen to open again");
  assert.equal(a.count("projectSyncConflictView"), 2);
});

test("the same row's notification clicked again shows the row and opens its conflict screen again", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const scrolled = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
  }, shared.path);
  a.window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); };
  t.after(() => { delete a.window.HTMLElement.prototype.scrollIntoView; });
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the conflict screen");
  await a.click(document.querySelector("#project-sync-conflict-close"));
  const before = scrolled.length;
  // The route is the same (App only counts the repeat), so the focus does not change.
  await a.rerender(shared.path, 1);
  await a.wait(() => document.querySelector("#project-sync-conflict-body li"), "for the screen to open again");
  assert.equal(a.count("projectSyncConflictView"), 2);
  assert.ok(scrolled.length > before, "the row is shown again");
  assert.match(scrolled.at(-1), /^project-sync-row-\d+$/);
  // A re-render with the same count changes nothing.
  await a.click(document.querySelector("#project-sync-conflict-close"));
  await a.rerender(shared.path, 1);
  await a.act(delay);
  assert.equal(document.querySelector("#project-sync-conflict"), null);
  assert.equal(a.count("projectSyncConflictView"), 2);
});

test("while the confirmation is open, nothing else starts and a second press asks nothing", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const dialog = deferred();
  const work = deferred();
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => work.promise,
  });
  // Like the app: the dialog answers with a Promise.
  a.window.confirm = (message) => { asked.push(message); return dialog.promise; };
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-local") && !document.querySelector("#project-sync-conflict-all-local").disabled, "for the view");
  await a.click(document.querySelector("#project-sync-conflict-all-local"));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  assert.equal(asked.length, 1);
  // The dialog holds the tab's shared busy state: rows, the add button and this screen wait.
  assert.ok(document.querySelector("#project-sync-conflict-apply").disabled);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled));
  assert.ok(document.querySelector("#project-sync-add").disabled);
  await a.force(document.querySelector("#project-sync-conflict-apply"));
  await a.force(document.querySelector("#project-sync-conflict-apply"));
  assert.equal(asked.length, 1, "no second dialog");
  assert.equal(a.count("projectSyncConflictApply"), 0);
  dialog.resolve(true);
  await a.wait(() => a.count("projectSyncConflictApply") === 1, "for the apply");
  await a.force(document.querySelector("#project-sync-conflict-apply"));
  assert.equal(a.count("projectSyncConflictApply"), 1);
  assert.equal(asked.length, 1);
  work.resolve({ phase: "synced", pushed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the panel to close");
});

test("a confirmed resolve that did not end cleanly shows the engine's words and is not styled as success", async (t) => {
  const shared = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => ({ phase: "sent-resolve-incomplete", pushed: true, messages: ["unity: 閉じています", "送信しました。", "解決の記録を送り切れていません。次の同期で続けます。"] }),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  await a.wait(() => document.querySelector("#project-sync-conflict-all-remote") && !document.querySelector("#project-sync-conflict-all-remote").disabled, "for the view");
  // Each file's choice is named after the file.
  assert.deepEqual([...document.querySelectorAll("#project-sync-conflict-body fieldset")].map((node) => node.getAttribute("aria-label")),
    ["Assets/Scenes/Main.unity の採用", "Assets/note.txt の採用"]);
  await a.click(document.querySelector("#project-sync-conflict-all-remote"));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for the screen to close (the choice was applied)");
  assert.deepEqual(a.banner("error").split("\n"), [
    "選んだ内容で確定し、送信しました（sent-resolve-incomplete）。",
    "送信しました。",
    "解決の記録を送り切れていません。次の同期で続けます。",
  ]);
});

// ---- 同期の途中で Unity が開かれたときの復帰 ----

test("the recovery shows both choices and the changes; Unity open is refused and the screen stays", async (t) => {
  const world = row("MyWorld", ROOT);
  const work = deferred();
  let reply = () => Promise.reject("Unity が開いています。Unity を閉じてから、もう一度押してください。");
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: true, unity_open: true, preview: "", changes: ["?? Assets/new.txt"], more_changes: 2 }),
    projectSyncRecoverOpen: () => reply(),
  });
  a.window.confirm = (message) => { asked.push(message); return true; };
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  assert.match(a.rowOf("MyWorld").textContent, /Unity を閉じてから「復帰の操作を選ぶ」で/);
  assert.equal(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), undefined);
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => document.querySelector("#project-sync-recover-unity-open"), "for the view");
  assert.equal(document.querySelector("#project-sync-recover")?.getAttribute("role"), "dialog");
  assert.equal(document.querySelector("#project-sync-recover")?.getAttribute("aria-modal"), "true");
  assert.match(a.text("#project-sync-recover-title"), /同期の途中で Unity が開かれました：MyWorld/);
  const body = a.text("#project-sync-recover-body");
  assert.match(body, /\?\? Assets\/new\.txt/);
  assert.match(body, /ほか 2 件/);
  assert.match(body, /Unity が開いています。閉じてから選んでください/);
  assert.ok(document.querySelector("#project-sync-recover-retry"));
  assert.ok(document.querySelector("#project-sync-recover-record"));
  assert.match(a.text("#project-sync-recover"), /同期をやり直す：途中だった LFS の取得とパッケージの復元をやり直します/);
  assert.match(a.text("#project-sync-recover"), /この状態を記録する：いまのフォルダの内容を、このPCの変更として記録（commit）します/);

  // Refused while Unity is open: the screen stays, says why, and can be pressed again.
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => a.text("#project-sync-recover-error").includes("Unity を閉じてから"), "for the refusal");
  assert.ok(document.querySelector("#project-sync-recover"));
  assert.equal(document.querySelector("#project-sync-recover-retry").disabled, false);
  assert.deepEqual(asked, [], "a retry asks nothing");

  // One choice runs once; the others wait.
  reply = () => work.promise;
  await a.click(document.querySelector("#project-sync-recover-record"));
  await a.wait(() => a.count("projectSyncRecoverOpen") === 2, "for the record");
  assert.equal(asked.length, 1);
  assert.match(asked[0], /「MyWorld」のいまのフォルダの内容を、このPCの変更として記録（commit）します（3 件）/);
  assert.equal(document.querySelector("#project-sync-recover").getAttribute("aria-busy"), "true");
  assert.ok(["#project-sync-recover-retry", "#project-sync-recover-record", "#project-sync-recover-close"].every((id) => document.querySelector(id).disabled));
  assert.match(a.text("#project-sync-recover-progress"), /記録しています/);
  assert.ok(document.querySelector('#project-sync-recover [role="progressbar"]'));
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRecoverOpen")[1], ["projectSyncRecoverOpen", world.path, "record"]);
  work.resolve({ phase: "pending-push", committed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the screen to close");
  assert.match(a.banner("notice"), /記録しました。自動同期に戻り/);
  assert.equal(a.count("projectSyncRecoverOpen"), 2);
});

test("a retry that is still interrupted keeps the recovery screen; one that finished closes it", async (t) => {
  const world = row("MyWorld", ROOT);
  let reply = { phase: "open-unsynced", messages: ["同期の途中で Unity が開かれました。"] };
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: true, unity_open: false, preview: "", changes: [], more_changes: 0 }),
    projectSyncRecoverOpen: () => reply,
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => a.text("#project-sync-recover-body").includes("未記録の変更はありません"), "for the view");
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => a.text("#project-sync-recover-error").includes("復帰は完了していません"), "for the unfinished retry");
  assert.ok(document.querySelector("#project-sync-recover"));
  reply = { phase: "synced", messages: [] };
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the screen to close");
  assert.match(a.banner("notice"), /最新になりました/);
});

/** Opens MyWorld's recovery screen (with another, idle row) and waits until its choices can be pressed. */
async function openRecover(t, stubs) {
  const world = row("MyWorld", ROOT);
  const other = row("SharedWorld", SANDBOX);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world, other]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced"), status(other.path, "SharedWorld", "idle")]),
    projectSyncRecoverView: () => ({ open_unsynced: true, unity_open: false, preview: "", changes: ["?? Assets/new.txt", " M Assets/note.txt"], more_changes: 1 }),
    ...stubs,
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => a.text("#project-sync-recover-body").includes("?? Assets/new.txt") && !document.querySelector("#project-sync-recover-retry").disabled, "for the view");
  return { a, world, other };
}

/** Clicks each node in turn within one turn, before React draws again (a quick double click, or two buttons at once). */
async function pressTogether(a, ...nodes) {
  for (const node of nodes) assert.ok(node && !node.disabled, "press target is enabled");
  await a.act(async () => {
    for (const node of nodes) node.dispatchEvent(new a.window.Event("click", { bubbles: true }));
    await delay();
  });
}

test("a retry starts at once without a dialog, and a quick second press does not start it again", async (t) => {
  const work = deferred();
  const asked = [];
  const { a, world } = await openRecover(t, { projectSyncRecoverOpen: () => work.promise });
  // A dialog would decline: a retry that still asked would neither run nor leave `asked` empty.
  a.window.confirm = (message) => { asked.push(message); return false; };
  const retry = document.querySelector("#project-sync-recover-retry");
  await pressTogether(a, retry, retry);
  assert.deepEqual(asked, [], "no dialog for a retry");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRecoverOpen"), [["projectSyncRecoverOpen", world.path, "retry"]]);
  // While it runs it holds the tab's shared busy state, like the other choice.
  assert.equal(document.querySelector("#project-sync-recover").getAttribute("aria-busy"), "true");
  assert.ok(["#project-sync-recover-retry", "#project-sync-recover-record", "#project-sync-recover-close"].every((id) => document.querySelector(id).disabled));
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled), "other rows wait");
  assert.ok(document.querySelector("#project-sync-add").disabled);
  assert.match(a.text("#project-sync-recover-progress"), /同期をやり直しています/);
  await a.force(document.querySelector("#project-sync-recover-retry"));
  await a.force(document.querySelector("#project-sync-recover-record"));
  assert.equal(a.count("projectSyncRecoverOpen"), 1);
  work.resolve({ phase: "synced", messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the screen to close");
  assert.match(a.banner("notice"), /同期をやり直し、最新になりました。/);
  assert.equal(a.count("projectSyncRecoverOpen"), 1);
  assert.deepEqual(asked, []);
});

test("a retry does not start while another operation or the record's dialog is running", async (t) => {
  const launch = deferred();
  const dialog = deferred();
  const asked = [];
  const { a, world, other } = await openRecover(t, {
    projectSyncLaunchUnity: () => launch.promise,
    projectSyncRecoverOpen: () => ({ phase: "synced", messages: [] }),
  });
  a.window.confirm = (message) => { asked.push(message); return dialog.promise; };

  // Another row's operation starts first: the retry pressed in the same moment does nothing.
  await pressTogether(a, a.button(a.rowOf("SharedWorld"), "同期してから Unity を開く"), document.querySelector("#project-sync-recover-retry"));
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncLaunchUnity"), ["projectSyncLaunchUnity", other.path]);
  assert.equal(a.count("projectSyncRecoverOpen"), 0);
  assert.ok(document.querySelector("#project-sync-recover-retry").disabled, "drawn as waiting");
  launch.resolve({ launched: false, reason: "サーバーに届かないため、最新にできませんでした。（offline）", editor: "C:\\Example\\Unity.exe" });
  await a.wait(() => !document.querySelector("#project-sync-recover-retry").disabled, "for the launch to end");
  assert.equal(a.count("projectSyncRecoverOpen"), 0);

  // The record's dialog is open: the retry pressed in the same moment does nothing either.
  await pressTogether(a, document.querySelector("#project-sync-recover-record"), document.querySelector("#project-sync-recover-retry"));
  assert.equal(asked.length, 1);
  assert.ok(document.querySelector("#project-sync-recover-retry").disabled, "drawn as waiting while the dialog is open");
  dialog.resolve(false);
  await a.wait(() => !document.querySelector("#project-sync-recover-retry").disabled, "for the dialog to close");
  assert.equal(a.count("projectSyncRecoverOpen"), 0);

  // Once nothing else runs, the same button works.
  await a.click(document.querySelector("#project-sync-recover-retry"));
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the retry");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRecoverOpen"), [["projectSyncRecoverOpen", world.path, "retry"]]);
  assert.equal(asked.length, 1, "the retry asked nothing");
});

test("recording asks first with the project and the change count; no sends nothing, yes sends it once", async (t) => {
  let answer = false;
  const asked = [];
  const { a, world } = await openRecover(t, { projectSyncRecoverOpen: () => ({ phase: "pending-push", committed: true, messages: [] }) });
  a.window.confirm = (message) => { asked.push(message); return answer; };
  const expected = "「MyWorld」のいまのフォルダの内容を、このPCの変更として記録（commit）します（3 件）。\nそのあと自動同期に戻り、サーバーへ送ります。";

  await a.click(document.querySelector("#project-sync-recover-record"));
  await a.act(delay);
  assert.deepEqual(asked, [expected]);
  assert.equal(a.count("projectSyncRecoverOpen"), 0, "a declined record sends nothing");
  assert.ok(document.querySelector("#project-sync-recover"), "the screen stays");
  assert.equal(document.querySelector("#project-sync-recover-record").disabled, false);

  answer = true;
  await a.click(document.querySelector("#project-sync-recover-record"));
  await a.wait(() => !document.querySelector("#project-sync-recover"), "for the record");
  assert.deepEqual(asked, [expected, expected]);
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRecoverOpen"), [["projectSyncRecoverOpen", world.path, "record"]]);
  assert.match(a.banner("notice"), /いまの状態を記録しました。/);
});

test("a recovery that is no longer needed offers no choice", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "paused-open-unsynced")]),
    projectSyncRecoverView: () => ({ open_unsynced: false, unity_open: false, preview: "", changes: [], more_changes: 0 }),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "復帰の操作を選ぶ…"));
  await a.wait(() => a.text("#project-sync-recover-body").includes("復帰が必要な状態ではなくなっています"), "for the view");
  assert.ok(document.querySelector("#project-sync-recover-retry").disabled);
  assert.ok(document.querySelector("#project-sync-recover-record").disabled);
});

// ---- 履歴と、過去の状態に戻す ----

test("the history pages by twenty with もっと読む and marks the current and unsent records", async (t) => {
  const world = row("MyWorld", ROOT);
  const pages = {
    0: { entries: [entry(HEAD, "2026-12-02 08:45", { current: true, sent: false })], skip: 0, limit: 20, next_skip: 20, head: HEAD, unsent: 1, behind: 2, messages: ["サーバーには、この PC がまだ取り込んでいない変更が 2 件あります（最後に確かめた時点）。一覧には入っていません。"] },
    20: { entries: [entry(FIRST, "2026-12-02 08:44", { kind: "restore", restored_from: "8635ce4aaaa", more_files: 12 })], skip: 20, limit: 20, next_skip: null, head: HEAD, unsent: 1, behind: 2, messages: [] },
  };
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: (_path, skip) => pages[skip],
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector("#project-sync-history-list li[data-id]"), "for the first page");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncHistory"), ["projectSyncHistory", world.path, 0, 20]);
  const first = document.querySelector(`#project-sync-history-list li[data-id="${HEAD}"]`);
  assert.match(first.textContent, /20177a5  2026-12-02 08:45  pc-a  追加 0 \/ 変更 1 \/ 削除 0/);
  assert.match(first.textContent, /いまの状態/);
  assert.match(first.textContent, /未送信/);
  assert.equal(first.querySelector('[data-action="view"]'), null, "the current state is not compared with itself");
  assert.match(a.text("#project-sync-history"), /まだ取り込んでいない変更が 2 件あります/);
  assert.match(a.text("#project-sync-history-notes"), /新しい記録として一番上に積みます。履歴は書き換えない/);
  assert.match(a.text("#project-sync-history-notes"), /できないとき（オフライン、ほかの PC が使用中、競合で止まっている、Unity が開いている）は戻さずに/);
  assert.match(a.text("#project-sync-history-notes"), /Library などの追跡していないフォルダは変えません/);

  await a.click(document.querySelector("#project-sync-history-more"));
  await a.wait(() => document.querySelectorAll("#project-sync-history-list li[data-id]").length === 2, "for the second page");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncHistory")[1], ["projectSyncHistory", world.path, 20, 20]);
  const second = document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"]`);
  assert.match(second.textContent, /8635ce4 に戻した/);
  assert.match(second.textContent, /ほか 12 件/);
  assert.equal(document.querySelector("#project-sync-history-more"), null, "no more pages");
});

test("restoring needs the view first, names project, point and counts, and sends exactly what was viewed", async (t) => {
  const world = row("MyWorld", ROOT);
  const other = row("SharedWorld", SANDBOX);
  const work = deferred();
  const asked = [];
  let answer = false;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world, other]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle"), status(other.path, "SharedWorld", "idle")]),
    projectSyncHistory: () => ({ entries: [entry(HEAD, "2026-12-02 08:45", { current: true }), entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => work.promise,
  });
  a.window.confirm = (message) => { asked.push(message); return answer; };
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"] [data-action="view"]`), "for the history");
  assert.equal(document.querySelector("#project-sync-restore-apply"), null, "no restore before a view");

  await a.click(document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"] [data-action="view"]`));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the view");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreView"), ["projectSyncRestoreView", world.path, FIRST, []]);
  assert.match(a.text("#project-sync-restore"), /戻す先：ca6f5e6  2026-12-02 08:44  pc-a/);
  assert.match(a.text("#project-sync-restore-range"), /範囲：プロジェクト全体/);
  assert.equal(a.text("#project-sync-restore-counts"), "いまと比べて：増える 2 件・減る 0 件・変わる 1 件");
  assert.match(a.text("#project-sync-restore-changes"), /増える：Assets\/Prefabs\/cube\.prefab/);

  // Cancelling sends nothing.
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.act(delay);
  assert.equal(a.count("projectSyncRestoreApply"), 0);
  assert.match(asked[0], /^「MyWorld」を、2026-12-02 08:44（ca6f5e6・pc-a）の状態に戻します。/);
  assert.match(asked[0], /範囲：プロジェクト全体/);
  assert.match(asked[0], /いまと比べて：増える 2 件・減る 0 件・変わる 1 件/);
  assert.match(asked[0], /新しい記録として積み、履歴は書き換えません/);

  // Picking a file asks for a new view before anything can be restored.
  await a.check(document.querySelector('.project-sync-restore-pick[data-path="Assets/Prefabs/cube.prefab"]'));
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
  assert.match(a.text("#project-sync-restore-pending"), /「選んだものだけで確かめる」を押してから/);
  await a.typeInto(document.querySelector("#project-sync-restore-paths"), "Assets/Prefabs\n");
  await a.click(document.querySelector("#project-sync-restore-view-selected"));
  await a.wait(() => document.querySelector("#project-sync-restore-selected"), "for the partial view");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRestoreView")[1], ["projectSyncRestoreView", world.path, FIRST, ["Assets/Prefabs/cube.prefab", "Assets/Prefabs"]]);
  assert.match(a.text("#project-sync-restore"), /（\.meta とフォルダの中身を含めて 2 件）/);
  assert.match(a.text("#project-sync-restore-selected"), /cube\.prefab\.meta/);
  assert.equal(a.text("#project-sync-restore-apply"), "選んだものをこの時点に戻す…");

  answer = true;
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.count("projectSyncRestoreApply") === 1, "for the restore");
  assert.match(asked[1], /範囲：選んだファイル・フォルダ（\.meta とフォルダの中身を含めて 2 件）/);
  assert.match(asked[1], /いまと比べて：増える 2 件・減る 0 件・変わる 0 件/);
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreApply"), ["projectSyncRestoreApply", world.path, FIRST, ["Assets/Prefabs/cube.prefab", "Assets/Prefabs"], HEAD]);
  // Busy: this row says so and every row action waits.
  assert.match(a.rowOf("MyWorld").querySelector(".project-sync-row-busy").textContent, /戻しています/);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled));
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
  await a.act(async () => { document.querySelector("#project-sync-restore-apply").dispatchEvent(new a.window.Event("click", { bubbles: true })); await delay(); });
  assert.equal(a.count("projectSyncRestoreApply"), 1);
  work.resolve({
    outcome: "restored", plan: plan(FIRST, ["Assets/Prefabs"]), before: "8635ce4bbbb", commit: "6857737cccc",
    report: { phase: "synced", messages: ["pull: 取り込みました", "2026-12-02 08:44 の状態に戻しました（新しい記録 6857737cccc）。戻す前の状態は 8635ce4bbbb です。"] },
  });
  await a.wait(() => a.text("#project-sync-restore-result").includes("の状態に戻しました"), "for the result");
  assert.match(a.text("#project-sync-restore-result"), /新しい記録 6857737cccc/);
  assert.match(a.text("#project-sync-restore-result"), /元に戻すには、履歴の 8635ce4 の時点に戻してください。/);
  assert.doesNotMatch(a.text("#project-sync-restore-result"), /pull: 取り込みました/);
  assert.equal(document.querySelector("#project-sync-restore"), null, "the view is cleared after a restore");
  // The head is read again just before sending (one record), then the history is read again (the new record is on top).
  const reads = a.calls.filter((call) => call[0] === "projectSyncHistory");
  assert.equal(reads.length, 3);
  assert.deepEqual(reads[1], ["projectSyncHistory", world.path, 0, 1]);
  assert.ok(a.calls.indexOf(reads[1]) < a.calls.findIndex((call) => call[0] === "projectSyncRestoreApply"), "the head check comes before the restore");
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => !node.disabled));
});

test("a refused restore shows the engine's reason unchanged and keeps the view", async (t) => {
  const world = row("MyWorld", ROOT);
  const reason = "サーバーに届かないため、いまの状態を先に送れませんでした。戻す直前の状態が履歴に残らないので、戻していません。";
  let reply = () => ({ outcome: "refused", plan: plan(FIRST), before: HEAD, commit: null, report: { phase: "offline", messages: ["fetch failed", reason] } });
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "offline")]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => reply(),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the view");
  // Offline may be over by now, so the engine decides.
  assert.equal(document.querySelector("#project-sync-restore-blocked"), null);
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.text("#project-sync-restore-result").includes("戻していません"), "for the refusal");
  // Every engine line is shown unchanged (a line added after the reason must not hide it).
  assert.deepEqual([...document.querySelectorAll("#project-sync-restore-result p")].map((node) => node.textContent), ["fetch failed", reason]);
  assert.match(document.querySelector("#project-sync-restore-result p").className, /error-text/);
  assert.ok(document.querySelector("#project-sync-restore"), "the view stays");
  reply = () => Promise.reject("戻せません: .meta が無くなります: Assets/Prefabs/cube.prefab");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.text("#project-sync-restore-result").includes(".meta が無くなります"), "for the error");
  assert.equal(a.text("#project-sync-restore-result"), "戻せません: .meta が無くなります: Assets/Prefabs/cube.prefab");
});

test("no restore is offered while the row is in a state the engine refuses, and blocking reasons stop it", async (t) => {
  const world = row("MyWorld", ROOT);
  let state = "paused-conflict";
  let blocking = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", state)]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { blocking }),
    projectSyncConflictView: () => conflictView(),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore"), "for the view");
  assert.equal(document.querySelector("#project-sync-restore-apply"), null);
  assert.match(a.text("#project-sync-restore-blocked"), /競合で止まっているため、いまは戻せません。先に競合を解決してください。/);
  state = "unity-running";
  await a.wait(() => a.text("#project-sync-restore-blocked").includes("Unity が開いているため"), "for the Unity state");
  state = "idle";
  blocking = [".meta が無くなります: Assets/Prefabs/cube.prefab"];
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the button");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-blocking"), "for the blocking reasons");
  assert.match(a.text("#project-sync-restore-blocking"), /戻せません：\.meta が無くなります: Assets\/Prefabs\/cube\.prefab/);
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled);
});

test("typed restore paths must be relative inside the project before anything is asked", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => ({ entries: [entry(FIRST, "2026-12-02 08:44")], skip: 0, limit: 20, next_skip: null, head: HEAD, unsent: 0, behind: 0, messages: [] }),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector('#project-sync-history-list [data-action="view"]'), "for the history");
  await a.click(document.querySelector('#project-sync-history-list [data-action="view"]'));
  await a.wait(() => document.querySelector("#project-sync-restore-paths"), "for the view");
  for (const [typed, reason] of [
    ["../Other", /「\.\.」を含むパス/], ["C:\\Example\\UnityProjects\\MyWorld\\Assets", /相対パスで指定/], ["/Assets", /相対パスで指定/],
    [".\\C:\\Windows\\System32", /相対パスで指定/], ["Assets/./x", /「\.」や空の区切り/], ["-foo", /「-」で始まる/],
  ]) {
    await a.typeInto(document.querySelector("#project-sync-restore-paths"), typed);
    await a.click(document.querySelector("#project-sync-restore-view-selected"));
    await a.wait(() => reason.test(a.text("#project-sync-restore-result")), `for the refusal of ${typed}`);
  }
  assert.equal(a.count("projectSyncRestoreView"), 1, "only the first whole view was asked");
});

const SECOND = "8635ce4a0000000000000000000000000000f00d";
const MOVED = "77aa11b20000000000000000000000000000d00d";

function historyPage(head = HEAD, overrides = {}) {
  return {
    entries: [entry(head, "2026-12-02 08:45", { current: true }), entry(FIRST, "2026-12-02 08:44"), entry(SECOND, "2026-12-02 08:40")],
    skip: 0, limit: 20, next_skip: null, head, unsent: 0, behind: 0, messages: [], ...overrides,
  };
}

async function openHistory(a, name = "MyWorld") {
  await a.wait(() => a.rowOf(name) && a.button(a.rowOf(name), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf(name), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector(`#project-sync-history-list li[data-id="${FIRST}"] [data-action="view"]`), "for the history");
}

const viewButton = (id) => document.querySelector(`#project-sync-history-list li[data-id="${id}"] [data-action="view"]`);

test("while a comparison is on its way, nothing can be picked or restored; the plan that arrives is the one sent", async (t) => {
  const world = row("MyWorld", ROOT);
  const answers = [];
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(),
    projectSyncRestoreView: (_path, target) => { const next = deferred(); answers.push({ target, next }); return next.promise; },
    projectSyncRestoreApply: (_path, target) => ({ outcome: "restored", plan: plan(target), before: HEAD, commit: "6857737cccc", report: { phase: "synced", messages: ["の状態に戻しました。"] } }),
  });
  a.window.confirm = (message) => { asked.push(message); return true; };
  await openHistory(a);
  // Compare buttons are told apart by their point in time.
  assert.equal(viewButton(FIRST).getAttribute("aria-label"), "2026-12-02 08:44（ca6f5e6）の時点といまを比べる");
  assert.equal(viewButton(SECOND).getAttribute("aria-label"), "2026-12-02 08:40（8635ce4）の時点といまを比べる");
  await a.click(viewButton(FIRST));
  assert.equal(document.querySelector("#project-sync-history").getAttribute("aria-busy"), "true", "busy while comparing");
  answers[0].next.resolve(plan(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply") && !document.querySelector("#project-sync-restore-apply").disabled, "for the first plan");

  await a.click(viewButton(SECOND));
  assert.equal(answers.length, 2);
  assert.match(a.text("#project-sync-restore"), /戻す先：ca6f5e6/, "the older plan is still on screen");
  assert.ok(document.querySelector("#project-sync-restore-apply").disabled, "but it cannot be restored");
  assert.ok([...document.querySelectorAll(".project-sync-restore-pick")].every((node) => node.disabled));
  assert.ok(document.querySelector("#project-sync-restore-paths").disabled);
  assert.ok(document.querySelector("#project-sync-history-reload").disabled);
  await a.force(document.querySelector("#project-sync-restore-apply"));
  await a.force(viewButton(FIRST));
  assert.equal(asked.length, 0, "no dialog for the older plan");
  assert.equal(answers.length, 2, "no second comparison while one is on its way");
  assert.equal(a.count("projectSyncRestoreApply"), 0);

  answers[1].next.resolve(plan(SECOND));
  await a.wait(() => a.text("#project-sync-restore").includes("戻す先：8635ce4"), "for the second plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.count("projectSyncRestoreApply") === 1, "for the restore");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreApply"), ["projectSyncRestoreApply", world.path, SECOND, [], HEAD]);
});

test("reading the history again drops the plan and what was picked; it has to be compared again", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => assert.fail("not sent"),
  });
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  await a.check(document.querySelector('.project-sync-restore-pick[data-path="Assets/Prefabs/cube.prefab"]'));
  await a.typeInto(document.querySelector("#project-sync-restore-paths"), "Assets/Prefabs");
  await a.click(document.querySelector("#project-sync-history-reload"));
  await a.wait(() => !a.text("#project-sync-history").includes("読み込んでいます"), "for the reload");
  assert.equal(document.querySelector("#project-sync-restore"), null, "no plan from before the reload");
  assert.equal(a.count("projectSyncHistory"), 2);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for a new plan");
  assert.equal(document.querySelectorAll(".project-sync-restore-pick:checked").length, 0, "nothing stays picked");
  assert.equal(document.querySelector("#project-sync-restore-paths").value, "");
});

test("if the history moved after the comparison, nothing is restored and it has to be compared again", async (t) => {
  const world = row("MyWorld", ROOT);
  let head = HEAD;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(head),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { head }),
    projectSyncRestoreApply: () => assert.fail("not sent"),
  });
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  // Another PC's change arrives through the background sync.
  head = MOVED;
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.text("#project-sync-restore-result").includes("履歴が進んだため"), "for the refusal");
  assert.equal(a.text("#project-sync-restore-result"), "確かめたあとに履歴が進んだため、戻していません。履歴を読み直したので、もう一度「この時点といまを比べる」から確かめてください。");
  assert.equal(a.count("projectSyncRestoreApply"), 0);
  assert.equal(document.querySelector("#project-sync-restore"), null);
  await a.wait(() => document.querySelector(`#project-sync-history-list li[data-id="${MOVED}"]`), "for the history read again");
  assert.ok([...document.querySelectorAll(".project-sync-row button")].some((node) => !node.disabled), "the rows are free again");
});

test("restoring sends the head the plan on screen was compared with, not the head of the page", async (t) => {
  const world = row("MyWorld", ROOT);
  let head = HEAD;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(head),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { head }),
    projectSyncRestoreApply: (_path, target) => ({ outcome: "restored", plan: plan(target, [], { head }), before: head, commit: "6857737cccc", report: { phase: "synced", messages: ["の状態に戻しました。"] } }),
  });
  await openHistory(a);
  // Another PC's change arrives after the page was read and before the comparison.
  head = MOVED;
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.count("projectSyncRestoreApply") === 1, "for the restore");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRestoreApply"), ["projectSyncRestoreApply", world.path, FIRST, [], MOVED]);
});

// The engine's reasons (vcc_git_sync::engine::RESTORE_SERVER_MOVED_TEXT / RESTORE_HEAD_MOVED_TEXT). The screen does not
// look for these words; it reads the history head again after a refusal.
const SERVER_MOVED = "確認したあとに、ほかの PC の変更を受け取りました。戻していません。もう一度、何が変わるかを確かめてから戻してください。";
const ENGINE_HEAD_MOVED = "確認したあとに履歴が進んだため、戻していません。もう一度、何が変わるかを確かめてから戻してください。";

async function refusedAfterTheHeadMoved(t, lines) {
  const world = row("MyWorld", ROOT);
  let head = HEAD;
  let sent = 0;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(head),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { head }),
    projectSyncRestoreApply: (_path, target) => {
      sent += 1;
      if (sent > 1) return { outcome: "restored", plan: plan(target, [], { head }), before: head, commit: "6857737cccc", report: { phase: "synced", messages: ["の状態に戻しました。"] } };
      // The head the screen checked was still the plan's; it moved inside the engine (its sync took in pc-b's change).
      head = MOVED;
      return { outcome: "refused", plan: plan(target), before: MOVED, commit: null, report: { phase: "synced", messages: lines } };
    },
  });
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => document.querySelector(`#project-sync-history-list li[data-id="${MOVED}"]`), "for the history read again");
  await a.wait(() => [...document.querySelectorAll(".project-sync-row button")].some((node) => !node.disabled), "for the rows to be free");
  // Every engine line, unchanged, as a failure.
  const shown = [...document.querySelectorAll("#project-sync-restore-result p")];
  assert.deepEqual(shown.map((node) => node.textContent), lines);
  assert.ok(shown.every((node) => /error-text/.test(node.className)));
  assert.equal(document.querySelector("#project-sync-restore"), null, "the plan is dropped");
  // After the refusal only the head and the history are read; nothing else is sent.
  const after = a.calls.slice(a.calls.findIndex((call) => call[0] === "projectSyncRestoreApply") + 1);
  assert.deepEqual(after.filter((call) => !["projectSyncSyncStatus", "projectSyncProjects"].includes(call[0])), [
    ["projectSyncHistory", world.path, 0, 1],
    ["projectSyncHistory", world.path, 0, 20],
  ]);
  assert.equal(a.count("projectSyncRestoreApply"), 1);
  // Compared again, the new head is what is sent.
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply") && !document.querySelector("#project-sync-restore-apply").disabled, "for a new plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  await a.wait(() => a.count("projectSyncRestoreApply") === 2, "for the second restore");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncRestoreApply")[1], ["projectSyncRestoreApply", world.path, FIRST, [], MOVED]);
}

test("if the restore's own sync took in another PC's change, the engine's reason is shown, the plan dropped and the history read again", async (t) => {
  await refusedAfterTheHeadMoved(t, ["pull: pc-b の変更を取り込みました", SERVER_MOVED]);
});

test("if the history moved between the screen's head check and the engine's, the same happens", async (t) => {
  await refusedAfterTheHeadMoved(t, [ENGINE_HEAD_MOVED]);
});

test("a plan without a head offers no restore and sends nothing", async (t) => {
  const world = row("MyWorld", ROOT);
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths, { head: null }),
    projectSyncRestoreApply: () => assert.fail("not sent"),
  });
  a.window.confirm = (message) => { asked.push(message); return true; };
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore"), "for the plan");
  assert.match(a.text("#project-sync-restore-counts"), /増える 2 件/, "the comparison itself is shown");
  assert.equal(document.querySelector("#project-sync-restore-apply"), null);
  assert.equal(a.text("#project-sync-restore-blocked"), "比べたいまの状態（履歴の先頭）が分からないため、戻せません。履歴を読み直してから、もう一度確かめてください。");
  assert.equal(asked.length, 0);
  assert.equal(a.count("projectSyncRestoreApply"), 0);
});

test("closing the screen while the confirmation is open sends nothing", async (t) => {
  const world = row("MyWorld", ROOT);
  const dialog = deferred();
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: () => historyPage(),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => assert.fail("not sent"),
  });
  a.window.confirm = (message) => { asked.push(message); return dialog.promise; };
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  assert.equal(asked.length, 1);
  await a.force(document.querySelector("#project-sync-restore-apply"));
  assert.equal(asked.length, 1, "no second dialog");
  await a.click(document.querySelector("#project-sync-history-close"));
  assert.equal(document.querySelector("#project-sync-history"), null);
  dialog.resolve(true);
  await a.act(delay);
  await a.act(delay);
  assert.equal(a.count("projectSyncRestoreApply"), 0);
  assert.equal(a.calls.filter((call) => call[0] === "projectSyncHistory").length, 1, "not even the head check");
  assert.ok([...document.querySelectorAll(".project-sync-row button")].some((node) => !node.disabled));
});

test("the onboarding screen waits while a restore of another row is confirmed or running", async (t) => {
  const world = row("MyWorld", ROOT);
  const avatar = row("MyAvatar", SANDBOX, { onboard: "onboard" });
  const dialog = deferred();
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([world, avatar]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncOnboardPlan: () => ({
      mode: "onboard", server_url: "http://forgejo.example.test:3000/", suggested_dest: `${SANDBOX}\\MyAvatar`,
      plan: {
        folder_name: "MyAvatar", repo_name: "MyAvatar", owner: "alice", can_run: true, files: 9, bytes: 2048, lfs_files: 1, lfs_bytes: 1024,
        unity_version: "2022.3.22f1", integrity: { blocking: false, findings: [] }, stop_reasons: [], warnings: [],
        ignored: [], leftovers: [], name_taken: null, alternative_name: null,
      },
    }),
    projectSyncOnboardRun: () => assert.fail("not sent"),
    projectSyncHistory: () => historyPage(),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
    projectSyncRestoreApply: () => work.promise,
  });
  a.window.confirm = () => dialog.promise;
  await a.wait(() => a.rowOf("MyAvatar"), "for the rows");
  await a.click(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard-run") && !document.querySelector("#project-sync-onboard-run").disabled, "for the onboarding plan");
  await openHistory(a);
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore-apply"), "for the plan");
  await a.click(document.querySelector("#project-sync-restore-apply"));
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled, "waits during the restore's confirmation");
  await a.force(document.querySelector("#project-sync-onboard-run"));
  dialog.resolve(true);
  await a.wait(() => a.count("projectSyncRestoreApply") === 1, "for the restore");
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled, "waits while restoring");
  await a.force(document.querySelector("#project-sync-onboard-run"));
  assert.equal(a.count("projectSyncOnboardRun"), 0);
  work.resolve({ outcome: "restored", plan: plan(FIRST), before: HEAD, commit: "6857737cccc", report: { phase: "synced", messages: [] } });
  await a.wait(() => !document.querySelector("#project-sync-onboard-run").disabled, "for the onboarding screen to be free again");
});

test("paging after the history moved reads it again from the top, without duplicate rows", async (t) => {
  const world = row("MyWorld", ROOT);
  let head = HEAD;
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "idle")]),
    projectSyncHistory: (_path, skip) => (skip === 0
      ? historyPage(head, { entries: head === HEAD ? [entry(HEAD, "2026-12-02 08:45", { current: true }), entry(FIRST, "2026-12-02 08:44")] : [entry(MOVED, "2026-12-02 09:00", { current: true }), entry(HEAD, "2026-12-02 08:45"), entry(FIRST, "2026-12-02 08:44")], next_skip: 2 })
      : historyPage(head, { entries: head === HEAD ? [entry(FIRST, "2026-12-02 08:44"), entry(SECOND, "2026-12-02 08:40")] : [entry(FIRST, "2026-12-02 08:44"), entry(SECOND, "2026-12-02 08:40")], skip, next_skip: null })),
    projectSyncRestoreView: (_path, target, paths) => plan(target, paths),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector("#project-sync-history-more"), "for the first page");
  const ids = () => [...document.querySelectorAll("#project-sync-history-list li[data-id]")].map((node) => node.dataset.id);
  // Same head: the next page overlaps by one (offsets), the row is shown once.
  await a.click(document.querySelector("#project-sync-history-more"));
  await a.wait(() => ids().includes(SECOND), "for the second page");
  assert.deepEqual(ids(), [HEAD, FIRST, SECOND]);
  // The head moves before the next page is asked for: start again from the top.
  await a.click(document.querySelector("#project-sync-history-reload"));
  await a.wait(() => document.querySelector("#project-sync-history-more"), "for the first page again");
  await a.click(viewButton(FIRST));
  await a.wait(() => document.querySelector("#project-sync-restore"), "for a plan");
  head = MOVED;
  await a.click(document.querySelector("#project-sync-history-more"));
  await a.wait(() => document.querySelector("#project-sync-history-moved"), "for the restart");
  assert.equal(a.text("#project-sync-history-moved"), "読んでいる間に履歴が進んだため、最初から読み直しました。");
  assert.deepEqual(ids(), [MOVED, HEAD, FIRST]);
  assert.equal([...document.querySelectorAll("#project-sync-history-list li")].filter((node) => /いまの状態/.test(node.textContent)).length, 1);
  assert.equal(document.querySelector("#project-sync-restore"), null, "the plan compared with the old head is gone");
});

// ---- 見本・文・境界 ----

test("pure helpers: result and confirmation texts keep the engine's words", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const m = await server.ssrLoadModule("/src/projectSyncResolve.ts");
    assert.deepEqual(m.restoreResultText({ outcome: "nothing", plan: plan(FIRST), before: HEAD, commit: null, report: { phase: "synced", messages: ["選んだ時点と同じなので、何も変えませんでした。"] } }),
      { ok: true, text: "選んだ時点と同じなので、何も変えませんでした。" });
    assert.equal(m.restoreResultText({ outcome: "refused", plan: plan(FIRST), before: null, commit: null, report: { phase: "locked", messages: [] } }).text, "戻していません（locked）。");
    const text = m.restoreConfirmText("MyWorld", plan(FIRST, [], { uncommitted: ["Assets/note.txt"], target: entry(FIRST, "2026-12-02 08:44", { host: "" }) }));
    assert.match(text, /「MyWorld」を、2026-12-02 08:44（ca6f5e6）の状態に戻します。/);
    assert.match(text, /未記録の変更 1 件は、戻す前に記録して送ります。/);
    assert.equal(m.restoreBlockedText("idle"), null);
    assert.equal(m.restoreBlockedText("offline"), null);
    assert.match(m.restoreBlockedText("paused-open-unsynced"), /「同期をやり直す」か「この状態を記録する」/);
    assert.equal(m.relativePathProblem("Assets/a..b.txt"), null);
    assert.match(m.relativePathProblem("Assets\\..\\x"), /\.\./);
    assert.match(m.relativePathProblem("  "), /空/);
    assert.deepEqual(m.typedPaths(" Assets/A \r\n\r\nAssets/B\n"), ["Assets/A", "Assets/B"]);
    assert.deepEqual(m.sideLines(null, "このPC"), ["このPC：変更なし"]);
    assert.equal(m.conflictResultText({ phase: "synced", pushed: true, messages: [] }).text, "選んだ内容で確定し、送信しました。");
    assert.deepEqual(m.conflictResultText({ phase: "synced", pushed: true, messages: [] }), { ok: true, done: true, text: "選んだ内容で確定し、送信しました。" });
    // Sent, but not a clean end: the engine's words are kept and it is not plain success.
    assert.deepEqual(m.conflictResultText({ phase: "release-pending", pushed: true, messages: ["unity: x", "ロックを返せていません。次の同期で返します。"] }),
      { ok: false, done: true, text: "選んだ内容で確定し、送信しました（release-pending）。\nロックを返せていません。次の同期で返します。" });
    assert.deepEqual(m.conflictResultText({ phase: "pending-push", pushed: false, messages: ["a", "つながったら送ります。"] }),
      { ok: false, done: true, text: "確定しました（pending-push）。\na\nつながったら送ります。" });
    assert.deepEqual(m.conflictResultText({ phase: "locked", messages: ["a", "pc-a が編集中です"] }),
      { ok: false, done: false, text: "適用は完了していません（locked）。\na\npc-a が編集中です" });
    // A restore that ended anywhere but synced shows every engine line and is not plain success.
    const done = (phase, messages) => ({ outcome: "restored", plan: plan(FIRST), before: "8635ce4bbbb", commit: "6857737cccc", report: { phase, messages } });
    assert.deepEqual(m.restoreResultText(done("synced", ["pull: 取り込みました", "2026-12-02 08:44 の状態に戻しました。"])),
      { ok: true, text: "2026-12-02 08:44 の状態に戻しました。\n元に戻すには、履歴の 8635ce4 の時点に戻してください。" });
    for (const phase of ["open-unsynced", "lfs-incomplete", "pending-push", "sent-resolve-incomplete"]) {
      assert.deepEqual(m.restoreResultText(done(phase, ["pull: 取り込みました", "2026-12-02 08:44 の状態に戻しました。", "LFS のファイルを取り切れていません。"])),
        { ok: false, text: "pull: 取り込みました\n2026-12-02 08:44 の状態に戻しました。\nLFS のファイルを取り切れていません。\n元に戻すには、履歴の 8635ce4 の時点に戻してください。" }, phase);
    }
    // A refusal keeps the reason even when a line follows it.
    assert.deepEqual(m.restoreResultText({ outcome: "refused", plan: plan(FIRST), before: null, commit: null, report: { phase: "locked", messages: ["pc-a が使用中のため、戻していません。", "退避ブランチを送信した。"] } }),
      { ok: false, text: "pc-a が使用中のため、戻していません。\n退避ブランチを送信した。" });
    // When the engine planned again with other counts just before restoring, the result says so.
    assert.match(m.restoreResultText(done("synced", ["の状態に戻しました。"]), plan(FIRST, [], { appear: 5 })).text,
      /確かめたあとに状態が変わったため、戻す直前に確かめ直した内容で戻しました（いまと比べて：増える 2 件・減る 0 件・変わる 1 件）。/);
    assert.doesNotMatch(m.restoreResultText(done("synced", ["の状態に戻しました。"]), plan(FIRST)).text, /確かめ直した/);
    // Paths: the same refusals as the Rust side (`relative_path`).
    for (const bad of ["./C:\\Windows", ".\\C:\\Windows\\System32", ".\\C:foo", "./C:foo", "Assets/a:b", "Assets/x\0y", "/Assets", "\\Assets"]) {
      assert.match(m.relativePathProblem(bad), /相対パスで指定/, bad);
    }
    for (const bad of [".", "./", "./Assets", "Assets/./x", "Assets\\.\\x", "Assets//x", "Assets\\\\x", "Assets/x//", "Assets/ /x"]) {
      assert.match(m.relativePathProblem(bad), /「\.」や空の区切り/, bad);
    }
    assert.match(m.relativePathProblem("-foo"), /「-」で始まる/);
    assert.match(m.relativePathProblem(" -foo"), /「-」で始まるパスは使えません: -foo$/);
    for (const good of ["Assets/アバター/衣装 A.prefab", "Assets/My World/Scene 1.unity", "Assets/Prefabs/", "Assets\\Prefabs\\", "Assets/-dash.txt", "Assets/.hidden/x.txt", ".gitattributes"]) {
      assert.equal(m.relativePathProblem(good), null, good);
    }
    assert.deepEqual(m.historyMarks(entry(FIRST, "t", { kind: "recover" })), ["競合の解決"]);
    assert.deepEqual(m.historyMarks(entry(FIRST, "t", { kind: "auto-merge", auto_merged: true })), ["自動でまとめた"]);
    assert.deepEqual(m.historyMarks(entry(FIRST, "t", { auto_merged: true })), ["自動でまとめた"]);
  } finally {
    await server.close();
  }
});

test("history screen renders the auto-merged badge for auto-merge entries", async (t) => {
  const on = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([status(on.path, "MyWorld", "idle")]),
    projectSyncHistory: () => ({
      entries: [
        entry(HEAD, "2026-12-04 10:00", { current: true, kind: "auto-merge", auto_merged: true }),
        entry(FIRST, "2026-12-04 09:00", { auto_merged: true }),
      ],
      skip: 0,
      limit: 20,
      next_skip: null,
      head: HEAD,
      unsent: 0,
      behind: 0,
      messages: [],
    }),
  });
  await a.wait(() => a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"), "for history button");
  await a.click(a.button(a.rowOf("MyWorld"), "履歴・過去に戻す…"));
  await a.wait(() => document.querySelector("#project-sync-history-list"), "for history list");
  const badges = [...document.querySelectorAll("#project-sync-history-list .badge")].map((node) => node.textContent);
  assert.ok(badges.includes("自動でまとめた"), `expected 自動でまとめた badge in ${JSON.stringify(badges)}`);
});

test("the preview shows a fictional conflict and history, and refuses to resolve or restore", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    await assert.rejects(dispatch("project_sync_history", { path: "x", skip: 0, limit: 20 }), /オフ/);
    await dispatch("project_sync_set_enabled", { enabled: true });
    const conflict = await dispatch("project_sync_conflict_view", { path: "x" });
    assert.equal(conflict.phase, "paused-conflict");
    assert.ok(conflict.files.some((file) => file.conflict) && conflict.files.some((file) => file.default_take));
    const history = await dispatch("project_sync_history", { path: "x", skip: 0, limit: 20 });
    assert.ok(history.entries.length >= 2 && history.entries[0].current);
    assert.ok(history.entries.every((item) => /^pc-[ab]$/.test(item.host)));
    const view = await dispatch("project_sync_restore_view", { path: "x", target: history.entries[1].id, paths: [] });
    assert.equal(view.whole, true);
    assert.ok(view.changes.length > 0);
    const partial = await dispatch("project_sync_restore_view", { path: "x", target: history.entries[1].id, paths: ["Assets\\Prefabs"] });
    assert.equal(partial.whole, false);
    assert.ok(partial.changes.every((item) => item.path.startsWith("Assets/Prefabs")));
    for (const command of ["project_sync_conflict_apply", "project_sync_recover_view", "project_sync_recover_open", "project_sync_restore_apply"]) {
      await assert.rejects(dispatch(command, { path: "x", choices: [], choice: "retry", target: "ca6f5e6", paths: [], expectedHead: view.head }), /見本/, command);
    }
    // Restoring needs the plan's head, as a full id, like the real command.
    assert.match(view.head, /^[0-9a-f]{40}$/);
    for (const expectedHead of [undefined, null, "", "20177a5", "HEAD", `${view.head}0`]) {
      await assert.rejects(dispatch("project_sync_restore_apply", { path: "x", target: "ca6f5e6", paths: [], expectedHead }),
        /確かめたときの履歴の先頭が分からないため、戻していません。/, String(expectedHead));
    }
    await dispatch("project_sync_set_enabled", { enabled: false });
  } finally {
    await server.close();
  }
});

test("the resolve screens stay inside the tab, confirm through confirmAction, and store or log nothing", () => {
  for (const file of [
    "src/projectSyncResolve.ts",
    "src/components/projectSync/ProjectSyncConflict.tsx",
    "src/components/projectSync/ProjectSyncRecover.tsx",
    "src/components/projectSync/ProjectSyncHistory.tsx",
  ]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /localStorage|sessionStorage|console\./, file);
    assert.doesNotMatch(text, /window\.confirm\(/, `${file} uses confirmAction`);
    assert.doesNotMatch(text, /ProjectsPage|ProjectDetailPage|UnityProjects|openUnityProject|syncExport|remoteSync/, file);
    if (file.endsWith(".tsx") && !file.includes("Recover") && !file.includes("Conflict.tsx")) assert.match(text, /deps\.confirm\(restoreConfirmText/);
  }
  assert.match(readFileSync("src/components/projectSync/ProjectSyncConflict.tsx", "utf8"), /deps\.confirm\(conflictConfirmText/);
  assert.match(readFileSync("src/components/projectSync/ProjectSyncRecover.tsx", "utf8"), /deps\.confirm\(recoverConfirmText/);
  // The screens' dialogs go through the tab's shared confirm, which awaits confirmAction and holds the busy state.
  assert.match(readFileSync("src/components/projectSync/ProjectSyncWorkspace.tsx", "utf8"), /panelConfirmRef\.current = true;[\s\S]*?return await confirmAction\(text\);/);
  // The "next stage" placeholders are gone.
  for (const file of ["src/projectSyncProjects.ts", "src/components/projectSync/ProjectSyncRowItem.tsx", "src/pages/ProjectSyncPage.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /次の段階|project-sync-next-stage|nextStageText/, file);
  }
  // Every new command is registered on the Rust side.
  const api = readFileSync("src/api.ts", "utf8");
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  for (const name of ["conflict_view", "conflict_apply", "recover_view", "recover_open", "history", "restore_view", "restore_apply"]) {
    assert.match(api, new RegExp(`"project_sync_${name}"`), name);
    assert.match(lib, new RegExp(`project_sync::resolve::project_sync_${name},`), name);
  }
});

test("ProjectSyncDialog closes on Escape and backdrop click only while idle", async (t) => {
  const shared = row("SharedWorld", SANDBOX, { sandbox: true });
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", "paused-conflict")]),
    projectSyncConflictView: () => conflictView(),
    projectSyncConflictApply: () => work.promise,
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "競合を解決する…"), "for the row");
  const openConflict = async () => {
    await a.click(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
    await a.wait(() => document.querySelector("#project-sync-conflict-all-local") && !document.querySelector("#project-sync-conflict-all-local").disabled, "for the dialog");
  };

  // Escape closes an idle dialog.
  await openConflict();
  await a.act(async () => {
    a.window.dispatchEvent(Object.assign(new a.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
    await delay();
  });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for Escape to close idle dialog");

  // Backdrop mousedown closes an idle dialog, and busy guards both Escape and backdrop mousedown.
  await openConflict();
  await a.act(async () => {
    document.querySelector(".project-sync-dialog-overlay")?.dispatchEvent(new a.window.Event("mousedown", { bubbles: true }));
    await delay();
  });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for backdrop click to close idle dialog");

  await openConflict();
  await a.click(document.querySelector("#project-sync-conflict-all-local"));
  await a.click(document.querySelector("#project-sync-conflict-apply"));
  await a.wait(() => document.querySelector("#project-sync-conflict")?.getAttribute("aria-busy") === "true", "for busy dialog");
  await a.act(async () => {
    a.window.dispatchEvent(Object.assign(new a.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
    document.querySelector(".project-sync-dialog-overlay")?.dispatchEvent(new a.window.Event("mousedown", { bubbles: true }));
    await delay();
  });
  assert.ok(document.querySelector("#project-sync-conflict"), "Escape and backdrop clicks do not close a busy dialog");
  work.resolve({ phase: "synced", pushed: true, messages: [] });
  await a.wait(() => !document.querySelector("#project-sync-conflict"), "for busy finish to close dialog");
});

// ---- 名前の重複を直す（濁点などの文字コード・大文字小文字だけが違う名前） ----

function namesPlan(overrides = {}) {
  const candidate = (path, form, content, extra = {}) => ({
    path, form, on_disk: true, tracked: true, in_head: true, size: 305, modified: "2026-12-07T02:33:25Z",
    content, alias_of: null, ...extra,
  });
  return {
    head: HEAD,
    fingerprint: "f".repeat(64),
    groups: [
      {
        id: "Assets/Prefab/note.txt", path: "Assets/Prefab/note.txt", kind: "unicode", same_content: true, needs_choice: false,
        take: "Assets/Prefab/note.txt",
        candidates: [candidate("Assets/Prefab/note.txt", "NFC", "a77063902f5e"), candidate("Assets/Prefab/note-nfd.txt", "NFD", "a77063902f5e")],
        meta: { path: "Assets/Prefab/note.txt.meta", guid: "13c6c2c1bb4f6e54b8f1baa0f9549d19", guid_source: "head", candidates: [], note: null },
      },
      {
        id: "Assets/Prefab/pic.png", path: "Assets/Prefab/pic.png", kind: "unicode", same_content: false, needs_choice: true, take: null,
        candidates: [candidate("Assets/Prefab/pic.png", "NFC", "111111111111"), candidate("Assets/Prefab/pic-nfd.png", "NFD", "222222222222")],
        meta: null,
      },
    ],
    renames: [{ from: "Assets/Prefab/other-nfd.txt", to: "Assets/Prefab/other.txt" }],
    blocking: [],
    notes: ["外すファイルは、まとめる前に .git/vcc-git-sync/name-repair に写します。"],
    ...overrides,
  };
}

test("a row stopped by same-looking names offers the repair; contents that differ need a choice before anything is sent", async (t) => {
  const world = row("MyWorld", ROOT);
  const message = "濁点などの文字コードだけが違う同じ名前があります（…）。\n詳細: unicode-collision: Assets/Prefab/note.txt | Assets/Prefab/note.txt";
  let views = 0;
  let reply = () => ({ outcome: "refused", reason: "確認したあとに、フォルダの中身か履歴が変わりました。何も変えていません。もう一度、確認からやり直してください。", commit: null, backup: null, merged: 0, renamed: 0, messages: [], plan: namesPlan() });
  const asked = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "error", { message, repair: "names" })]),
    projectSyncNameRepairView: () => { views += 1; return namesPlan(); },
    projectSyncNameRepairApply: (...args) => reply(...args),
  });
  a.window.confirm = (text) => { asked.push(text); return true; };
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "名前の重複を直す…"), "for the row");
  await a.click(a.button(a.rowOf("MyWorld"), "名前の重複を直す…"));
  await a.wait(() => document.querySelector("#project-sync-names-body .project-sync-conflict-file"), "for the plan");
  assert.equal(document.querySelector("#project-sync-names")?.getAttribute("role"), "dialog");
  assert.match(a.text("#project-sync-names-title"), /名前の重複を直す：MyWorld/);
  const body = a.text("#project-sync-names-body");
  assert.match(body, /1 つにまとめるもの（2 件）/);
  assert.match(body, /中身は同じなので、1 つだけ残します/);
  assert.match(body, /記録にある GUID（13c6c2c1bb4f6e54b8f1baa0f9549d19）を残します/);
  assert.match(body, /名前をそろえるもの（1 件）/);
  assert.match(body, /macOS 形式（NFD）/);
  // The group whose contents differ blocks the button until one is chosen.
  assert.equal(document.querySelector("#project-sync-names-apply").disabled, true);
  assert.match(a.text("#project-sync-names-undecided"), /まだ選んでいないものが 1 件/);
  const radio = document.querySelector('#project-sync-names input[type="radio"][data-path="Assets/Prefab/pic-nfd.png"]');
  await a.check(radio);
  assert.equal(document.querySelector("#project-sync-names-apply").disabled, false);

  // Refused (the folder changed): the reason shows, the plan is read again, nothing closes.
  await a.click(document.querySelector("#project-sync-names-apply"));
  await a.wait(() => a.text("#project-sync-names-error").includes("確認したあとに"), "for the refusal");
  assert.equal(asked.length, 1);
  assert.match(asked[0], /「MyWorld」で、同じ名前に見えるファイルをまとめます/);
  assert.deepEqual(
    a.calls.find((call) => call[0] === "projectSyncNameRepairApply"),
    ["projectSyncNameRepairApply", world.path, "f".repeat(64), [{ id: "Assets/Prefab/pic.png", take: "Assets/Prefab/pic-nfd.png" }]],
  );
  await a.wait(() => views === 2, "for the plan to be read again");
  assert.ok(document.querySelector("#project-sync-names"));
  await a.wait(() => document.querySelector("#project-sync-names-apply")?.disabled === true, "for the choice to be asked again");

  // Done: the screen closes and says where the copies are.
  reply = () => ({ outcome: "repaired", reason: null, commit: HEAD, backup: "C:\\Example\\.git\\vcc-git-sync\\name-repair\\x", merged: 2, renamed: 1, messages: ["外したファイルは C:\\Example\\.git\\vcc-git-sync\\name-repair\\x に写してあります。", "2 件をまとめ、1 件の名前をそろえました。次の同期で送ります。"], plan: namesPlan() });
  await a.check(document.querySelector('#project-sync-names input[type="radio"][data-path="Assets/Prefab/pic.png"]'));
  await a.click(document.querySelector("#project-sync-names-apply"));
  await a.wait(() => !document.querySelector("#project-sync-names"), "for the screen to close");
  assert.match(a.banner("notice"), /2 件をまとめ、1 件の名前をそろえました/);
});

test("the repair button shows only for rows stopped by same-looking names", async (t) => {
  const world = row("MyWorld", ROOT);
  const a = await mount(t, {
    projectSyncProjects: () => registry([world]),
    projectSyncSyncStatus: () => snapshot([status(world.path, "MyWorld", "error", { message: "missing-meta" })]),
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "フォルダを開く"), "for the row");
  assert.equal(a.button(a.rowOf("MyWorld"), "名前の重複を直す…"), undefined);
});
