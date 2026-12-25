import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// 「プロジェクト同期」の一覧・同期・受け取り（段階 3、docs/project-sync.md）。
// 値はすべて架空のもの（forgejo.example.test / alice / MyWorld / pc-a）。同期エンジンの画面の
// テスト（vcc-git-sync の apps/desktop/ui/app.test.cjs）のうち、この段階に当てはまるものを写している。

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

function status(path, name, state, overrides = {}) {
  return {
    path, name, state, phase: "", message: "", dirty: false, unity_running: false, unity_source: "",
    unity_process_check: "ok", last_run: null, last_ok: null,
    lock_owner: null, lock_heartbeat_at: null, lock_stale: false, lock_oid: null, waiting_launch: false,
    ...overrides,
  };
}

function snapshot(projects, notices = []) {
  return { projects, notices, label: "同期オン 1 件", detail: "状態を確認しています", running: true, startError: null };
}

function plan(overrides = {}) {
  return {
    folder_name: "MyAvatar", repo_name: "MyAvatar", owner: "alice", can_run: true,
    files: 9, bytes: 2048, lfs_files: 1, lfs_bytes: 1024, unity_version: "2022.3.22f1",
    integrity: { blocking: false, findings: [] }, stop_reasons: [], warnings: [],
    ignored: [{ path: "Library/", kind: "unity" }], leftovers: [],
    name_taken: null, alternative_name: null, ...overrides,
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
  let noticeHook = null;
  const defaults = {
    projectSyncProjects: () => registry([]),
    projectSyncSyncStatus: () => snapshot([]),
    projectSyncSettings: () => ({ debounce_seconds: 20, pull_interval_seconds: 600, retry_seconds: 60, server_url: "", username: "", clone_root: "", unity_path: "", plain_http_allowed: [] }),
  };
  for (const [name, fn] of Object.entries({ ...defaults, ...stubs })) api[name] = log(name, fn);
  api.onProjectSyncNotice = (hook) => { noticeHook = hook; return () => { noticeHook = null; }; };
  function ShellHarness() {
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
        createElement(ProjectSyncWorkspace, { focus }),
      ),
    );
  }
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(async () => { root.render(null); });
    await server.close();
  });
  await act(async () => root.render(createElement(ShellHarness)));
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
  const typeInto = async (node, value) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(node, value);
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const rowOf = (name) => [...document.querySelectorAll(".project-sync-row")].find((node) => node.querySelector("strong")?.textContent === name);
  const button = (scope, label) => [...scope.querySelectorAll("button")].find((node) => node.textContent.trim() === label);
  const count = (name) => calls.filter((call) => call[0] === name).length;
  const banner = (kind = "notice") => document.querySelector(`.banner.${kind} .banner-message`)?.textContent ?? "";
  return { window, act, api, calls, wait, click, typeInto, rowOf, button, count, banner, notice: (payload) => act(async () => { noticeHook?.(payload); await delay(); }) };
}

test("the list shows rows, live states, and what each row can do; a conflict offers its resolve screen", async (t) => {
  const rows = [
    row("MyWorld", ROOT, { enabled: true, can_disable: true, list_label: "同期オン", real_project: true, repo_ready: true }),
    row("SharedWorld", SANDBOX, { source: "manual", source_label: "手動", enabled: true, can_disable: true, sandbox: true }),
    row("CrashWorld", SANDBOX, { enabled: true, can_disable: true }),
    row("MyAvatar", SANDBOX, { onboard: "onboard", can_remove: true }),
    row("TestWorld", ROOT, { onboard: "copy", in_place: true }),
    row("HasGit", ROOT, { onboard: "copy", in_place: false }),
    row("HalfWorld", SANDBOX, { onboard: "retry" }),
    row("OldWorld", SANDBOX, { folder_exists: false, can_relocate: true, can_remove: true, list_label: "一時停止（フォルダなし）" }),
  ];
  const a = await mount(t, {
    projectSyncProjects: () => registry(rows),
    projectSyncSyncStatus: () => snapshot([
      status(rows[0].path, "MyWorld", "idle", { last_ok: "2026-12-01T00:00:00Z" }),
      status(rows[1].path, "SharedWorld", "paused-conflict", { message: "競合として退避しました。" }),
      status(rows[2].path, "CrashWorld", "unity-crash-suspected", { unity_process_check: "unavailable" }),
    ]),
  });
  await a.wait(() => a.rowOf("SharedWorld")?.querySelector(".project-sync-state"), "for the states");
  assert.equal(document.querySelectorAll("#project-sync-projects > .project-sync-row").length, rows.length);
  assert.match(document.querySelector("#project-sync-status").textContent, /同期オン 1 件。状態を確認しています/);
  assert.equal(document.querySelector("#project-sync-status").getAttribute("role"), "status");
  assert.match(document.querySelector("#project-sync-unity-note").textContent, /プロジェクト画面の「開く」.*開く前に同期しません/);

  const my = a.rowOf("MyWorld");
  assert.equal(my.querySelector(".project-sync-state").textContent, "同期済み");
  assert.ok(a.button(my, "同期してから Unity を開く"), "a synced row offers the launch");
  assert.match(my.textContent, new RegExp(`ALCOM.*${ROOT.replaceAll("\\", "\\\\")}`));

  const shared = a.rowOf("SharedWorld");
  assert.match(shared.querySelector(".project-sync-state").textContent, /競合（選択が必要）/);
  assert.ok(shared.querySelector(".project-sync-state").classList.contains("attention"));
  assert.match(shared.querySelector(".project-sync-paused-text").textContent, /「競合を解決する」で、ファイルごとに/);
  assert.ok(a.button(shared, "競合を解決する…"), "a conflict offers its screen");
  assert.ok(a.button(shared, "履歴・過去に戻す…"), "a started row offers its history");
  assert.equal(a.button(a.rowOf("MyAvatar"), "履歴・過去に戻す…"), undefined, "no history before the sync is on");
  assert.doesNotMatch(document.body.textContent, /次の段階/);
  assert.equal(a.button(shared, "同期してから Unity を開く"), undefined, "no launch while in conflict");

  const crash = a.rowOf("CrashWorld");
  assert.match(crash.textContent, /要確認（Unity の異常終了の疑い）/);
  assert.match(crash.textContent, /一度開き、Unity を普通に閉じて/);
  assert.match(crash.textContent, /プロセス確認は使えません（lockfile で判定中）/);
  assert.equal(a.button(crash, "同期してから Unity を開く"), undefined);
  assert.doesNotMatch(my.textContent, /プロセス確認は使えません/);

  assert.ok(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  assert.equal(a.rowOf("MyAvatar").querySelector(".project-sync-switch"), null, "no switch before the import");
  assert.ok(a.button(a.rowOf("TestWorld"), "この場所で同期を始める…"));
  assert.ok(a.button(a.rowOf("TestWorld"), "コピーを作って取り込む…"));
  assert.equal(a.button(a.rowOf("HasGit"), "この場所で同期を始める…"), undefined);
  assert.ok(a.button(a.rowOf("HasGit"), "コピーを作って取り込む…"));
  assert.ok(a.button(a.rowOf("HalfWorld"), "続きから取り込む…"));
  assert.ok(a.button(a.rowOf("HalfWorld"), "取り込みをやめる"));
  const old = a.rowOf("OldWorld");
  assert.ok(a.button(old, "新しい場所を指定…"));
  assert.ok(a.button(old, "設定から外す"));
  assert.equal(a.button(old, "フォルダを開く"), undefined, "a missing folder cannot be opened");
});

test("enabled rows come first in registry order and keep the focused path when a switch changes", async (t) => {
  const first = row("NotStarted", ROOT, { onboard: "copy" });
  const second = row("World", ROOT, { enabled: true, can_disable: true });
  const third = row("Avatar", ROOT, { switch_enabled: true });
  const last = row("Another", ROOT, { enabled: true, can_disable: true });
  const rows = Object.freeze([first, second, third, last]);
  const a = await mount(t, {
    projectSyncProjects: () => registry(rows),
    projectSyncSwitchOn: () => ({
      result: { message: "同期をオンにしました。" },
      registry: registry([first, second, { ...third, enabled: true, can_disable: true }, last]),
    }),
  }, last.path);
  const names = () => [...document.querySelectorAll("#project-sync-projects .project-sync-row strong")].map((el) => el.textContent);
  await a.wait(() => a.rowOf(last.name), "for the mixed list");
  assert.deepEqual(names(), ["World", "Another", "NotStarted", "Avatar"]);
  assert.equal(document.querySelector("#project-sync-row-1[aria-current]")?.dataset.path, last.path);

  const toggle = a.rowOf(third.name).querySelector(".project-sync-switch");
  toggle.checked = true;
  await a.click(toggle);
  await a.wait(() => a.count("projectSyncSwitchOn") === 1, "for the switch");
  assert.deepEqual(names(), ["World", "Avatar", "Another", "NotStarted"]);
  assert.equal(document.querySelector("#project-sync-row-2[aria-current]")?.dataset.path, last.path);
  assert.equal(a.calls.find(([name]) => name === "projectSyncSwitchOn")[1], third.path);
});

test("the sync switch turns on and off through the service with the row's path, asking before off", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const off = row("SharedWorld", SANDBOX, { switch_enabled: true });
  let asked = "";
  const replies = {
    ask: { state: "choose", path: on.path, unpushed: 2, conflict: false, last_commit_at: "2026-12-01T20:47:05+09:00", message: "このPCに未送信の変更が 2 件あります。" },
    push: { state: "failed", path: on.path, unpushed: 2, conflict: false, message: "送信できなかったので、オンのままです（offline）。" },
    keep: { state: "off", path: on.path, unpushed: 2, message: "同期をオフにしました。未送信 2 件はこのPCの main に残しています（送っていません）。" },
  };
  const a = await mount(t, {
    projectSyncProjects: () => registry([on, off]),
    projectSyncSwitchOn: () => ({ result: { message: "同期をオンにしました。" }, registry: registry([on, off]) }),
    projectSyncSwitchOff: (_path, mode) => ({ result: replies[mode], registry: registry([on, off]) }),
  });
  a.window.confirm = (text) => { asked = text; return true; };
  await a.wait(() => a.rowOf("SharedWorld"), "for the rows");

  const offSwitch = a.rowOf("SharedWorld").querySelector(".project-sync-switch");
  assert.equal(offSwitch.getAttribute("role"), "switch");
  assert.equal(offSwitch.getAttribute("aria-label"), "SharedWorld の同期");
  offSwitch.checked = true;
  await a.click(offSwitch);
  await a.wait(() => a.banner("notice").includes("同期をオンにしました。"), "for switch on");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncSwitchOn"), ["projectSyncSwitchOn", off.path]);

  const onSwitch = a.rowOf("MyWorld").querySelector(".project-sync-switch");
  onSwitch.checked = false;
  await a.click(onSwitch);
  await a.wait(() => document.querySelector("#project-sync-switch-off"), "for the unsent question");
  assert.equal(document.querySelector("#project-sync-switch-off")?.getAttribute("role"), "dialog");
  assert.equal(document.querySelector("#project-sync-switch-off")?.getAttribute("aria-modal"), "true");
  assert.match(asked, /「MyWorld」の同期をオフにします。.*消しません/);
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncSwitchOff"), ["projectSyncSwitchOff", on.path, "ask"]);
  assert.match(document.querySelector("#project-sync-switch-off").textContent, /未送信の変更が 2 件あります（最終：/);
  assert.doesNotMatch(document.querySelector("#project-sync-switch-off").textContent, /T20:47|\+09:00/);

  await a.click(document.querySelector("#project-sync-switch-off-push"));
  await a.wait(() => document.querySelector("#project-sync-switch-off")?.textContent.includes("オンのまま"), "for the failed send");
  assert.ok(document.querySelector("#project-sync-switch-off .error-text"), "failed switch-off shows error tone inside modal");
  await a.click(document.querySelector("#project-sync-switch-off-keep"));
  await a.wait(() => !document.querySelector("#project-sync-switch-off"), "for the panel to close");
  assert.match(a.banner("notice"), /未送信 2 件はこのPCの main に残しています/);
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncSwitchOff").map((call) => call[2]), ["ask", "push", "keep"]);
});

test("a declined confirmation turns nothing off and removes nothing", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true, can_remove: true });
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSwitchOff: () => assert.fail("not called"),
    projectSyncRemove: () => assert.fail("not called"),
  });
  a.window.confirm = () => false;
  await a.wait(() => a.rowOf("MyWorld"), "for the row");
  const toggle = a.rowOf("MyWorld").querySelector(".project-sync-switch");
  toggle.checked = false;
  await a.click(toggle);
  await a.click(a.button(a.rowOf("MyWorld"), "設定から外す"));
  await a.act(delay);
  assert.equal(a.count("projectSyncSwitchOff") + a.count("projectSyncRemove"), 0);
});

test("the onboarding plan shows what is sent; one confirmation runs the import once", async (t) => {
  const avatar = row("MyAvatar", SANDBOX, { onboard: "onboard" });
  const work = deferred();
  let asked = "";
  const a = await mount(t, {
    projectSyncProjects: () => registry([avatar]),
    projectSyncOnboardPlan: () => ({ mode: "onboard", server_url: "http://forgejo.example.test:3000/", suggested_dest: `${SANDBOX}\\MyAvatar`, plan: plan() }),
    projectSyncOnboardRun: () => work.promise,
  });
  a.window.confirm = (text) => { asked = text; return true; };
  await a.wait(() => a.rowOf("MyAvatar"), "for the row");
  await a.click(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard"), "for the plan");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardPlan"), ["projectSyncOnboardPlan", avatar.path, null, false]);
  const body = document.querySelector("#project-sync-onboard-body").textContent;
  assert.match(body, /送るファイル 9 件/);
  assert.match(body, /LFS 1 件/);
  assert.match(body, /Library\/（Unity が作り直すもの）/);
  assert.match(body, /forgejo\.example\.test.*alice/);
  assert.match(body, /試験的.*バックアップ.*おすすめ/);
  assert.equal(document.querySelector("#project-sync-onboard-dest"), null, "no destination outside copy mode");

  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.wait(() => a.count("projectSyncOnboardRun") === 1, "for the run");
  assert.match(asked, /初回送信.*非公開リポジトリの作成/);
  assert.match(asked, /バックアップ.*おすすめ/);
  assert.equal(document.querySelector("#project-sync-onboard").getAttribute("aria-busy"), "true");
  assert.equal(document.querySelector("#project-sync-onboard").getAttribute("role"), "dialog");
  assert.equal(document.querySelector("#project-sync-onboard").getAttribute("aria-modal"), "true");
  assert.match(document.querySelector("#project-sync-onboard-progress").textContent, /取り込んでいます/);
  assert.ok(document.querySelector('#project-sync-onboard [role="progressbar"]'));
  assert.ok([...document.querySelectorAll("#project-sync-onboard button, #project-sync-onboard input")].every((node) => node.disabled));
  assert.ok(a.button(a.rowOf("MyAvatar"), "取り込む…").disabled, "rows wait while it runs");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardRun"), ["projectSyncOnboardRun", avatar.path, "MyAvatar"]);
  work.resolve({ status: "done", message: "取り込みが終わりました。", path: avatar.path, plan: null, leftovers: [], warnings: [] });
  await a.wait(() => !document.querySelector("#project-sync-onboard"), "for the panel to close");
  assert.match(a.banner("notice"), /取り込みが終わりました/);
  assert.equal(a.count("projectSyncOnboardRun"), 1);
});

test("a stop or a taken name cannot be sent; another name re-plans; copy mode sends source, destination and name", async (t) => {
  const real = row("TestWorld", ROOT, { onboard: "copy" });
  const names = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: (_path, name) => {
      names.push(name);
      return name === "TestWorld-2"
        ? { mode: "copy", server_url: "https://forgejo.example.test/", suggested_dest: `${SANDBOX}\\TestWorld-2`, plan: plan({ folder_name: "TestWorld", repo_name: "TestWorld-2" }) }
        : {
          mode: "copy", server_url: "https://forgejo.example.test/", suggested_dest: `${SANDBOX}\\TestWorld`,
          plan: plan({
            folder_name: "TestWorld", repo_name: "TestWorld", can_run: false, name_taken: { name: "TestWorld" }, alternative_name: "TestWorld-2",
            integrity: { blocking: true, findings: [{ severity: "block", code: "missing-meta", path: "Assets/x", detail: "d" }] },
          }),
        };
    },
    projectSyncOnboardCopy: () => ({ status: "partial", message: "途中で止まりました", path: `${SANDBOX}\\TestWorld-2`, plan: null, leftovers: [".git"], warnings: [] }),
  });
  await a.wait(() => a.rowOf("TestWorld"), "for the row");
  await a.click(a.button(a.rowOf("TestWorld"), "コピーを作って取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard"), "for the plan");
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled);
  const body = document.querySelector("#project-sync-onboard-body").textContent;
  assert.match(body, /missing-meta: Assets\/x/);
  assert.match(body, /同じ名前のリポジトリ「TestWorld」/);
  assert.equal(document.querySelector("#project-sync-onboard-dest").value, `${SANDBOX}\\TestWorld`);

  await a.click(document.querySelector("#project-sync-onboard-rename"));
  await a.wait(() => document.querySelector("#project-sync-onboard-name").value === "TestWorld-2", "for the new name");
  assert.deepEqual(names, [null, "TestWorld-2"]);
  assert.equal(document.querySelector("#project-sync-onboard-dest").value, `${SANDBOX}\\TestWorld-2`, "an untouched proposal follows the name");
  // A typed name must be checked again before sending.
  await a.typeInto(document.querySelector("#project-sync-onboard-name"), "other");
  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.act(delay);
  assert.equal(a.count("projectSyncOnboardCopy"), 0);
  assert.match(document.querySelector("#project-sync-onboard-error").textContent, /もう一度確認/);
  await a.typeInto(document.querySelector("#project-sync-onboard-name"), "TestWorld-2");
  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.wait(() => a.count("projectSyncOnboardCopy") === 1, "for the copy");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardCopy"),
    ["projectSyncOnboardCopy", real.path, `${SANDBOX}\\TestWorld-2`, "TestWorld-2"]);
  await a.wait(() => a.banner("error").includes("残っているもの：.git"), "for the partial result");
  assert.match(document.querySelector("#project-sync-onboard-error").textContent, /残っているもの：\.git/);
});

test("the backup recommendation offers a copy before writing, and declining either confirmation sends nothing", async (t) => {
  const real = row("MyWorld", ROOT, { onboard: "copy", in_place: true });
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: (_path, name, inPlace) => ({
      ...copyPlan(name || real.name), mode: inPlace ? "in-place" : "copy",
    }),
    projectSyncOnboardInPlace: () => assert.fail("no in-place start"),
    projectSyncOnboardCopy: () => assert.fail("no copy"),
  });
  const prompts = [];
  a.window.confirm = (text) => { prompts.push(text); return false; };
  await a.wait(() => a.rowOf(real.name), "for the row");
  await a.click(a.button(a.rowOf(real.name), "この場所で同期を始める…"));
  const backup = () => document.querySelector("#project-sync-onboard-backup");
  await a.wait(backup, "for the backup recommendation");
  assert.match(backup().textContent, /試験的.*Unity を閉じ.*バックアップ/);
  await a.click(document.querySelector("#project-sync-onboard-run"));
  assert.match(prompts[0], /バックアップ.*\n+このフォルダに/);

  await a.typeInto(document.querySelector("#project-sync-onboard-name"), "WorldCopy");
  await a.click(backup().querySelector("button"));
  await a.wait(() => document.querySelector("#project-sync-onboard-dest"), "for the copy plan");
  assert.deepEqual(a.calls.filter(([name]) => name === "projectSyncOnboardPlan").at(-1),
    ["projectSyncOnboardPlan", real.path, "WorldCopy", false]);
  assert.equal(document.querySelector("#project-sync-onboard-dest").value, `${SANDBOX}\\WorldCopy`);
  assert.match(backup().textContent, /元のフォルダは変更せず.*コピー先/);
  assert.equal(backup().querySelector("button"), null);
  assert.equal(prompts.length, 1, "switching only refreshes the plan");
  await a.click(document.querySelector("#project-sync-onboard-run"));
  assert.match(prompts[1], /バックアップ.*\n+元のフォルダは変更せず.*コピー先/);
  assert.equal(a.count("projectSyncOnboardInPlace") + a.count("projectSyncOnboardCopy"), 0);
});

test("the in-place start sends the in-place command, and stopping an import waits while one runs", async (t) => {
  const real = row("MyWorld", ROOT, { onboard: "copy", in_place: true });
  const half = row("HalfWorld", SANDBOX, { onboard: "retry" });
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([real, half]),
    projectSyncOnboardPlan: (path, name, inPlace) => ({
      mode: inPlace ? "in-place" : "retry", server_url: "https://forgejo.example.test/", suggested_dest: "",
      plan: plan({ folder_name: "MyWorld", repo_name: name || "MyWorld", writes: [".git/（新しく作ります）"] }),
    }),
    projectSyncOnboardInPlace: () => work.promise,
    projectSyncOnboardAbandon: () => ({ status: "abandoned", message: "やめました", path: half.path, plan: null, leftovers: [".git"], warnings: [] }),
  });
  await a.wait(() => a.rowOf("MyWorld"), "for the rows");
  await a.click(a.button(a.rowOf("MyWorld"), "この場所で同期を始める…"));
  await a.wait(() => document.querySelector("#project-sync-onboard"), "for the plan");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardPlan"), ["projectSyncOnboardPlan", real.path, null, true]);
  assert.match(document.querySelector("#project-sync-onboard-body").textContent, /このフォルダに書くもの.*\.git\/（新しく作ります）/);
  assert.match(document.querySelector("#project-sync-onboard-body").textContent, /コピーを作らず/);
  assert.match(document.querySelector("#project-sync-onboard-run").textContent, /この場所で始める/);
  // Checking another name keeps the in-place mode.
  await a.typeInto(document.querySelector("#project-sync-onboard-name"), "MyWorld-2");
  await a.click(document.querySelector("#project-sync-onboard-check"));
  await a.wait(() => document.querySelector("#project-sync-onboard-name").value === "MyWorld-2" && a.count("projectSyncOnboardPlan") === 2, "for the re-plan");
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncOnboardPlan")[1], ["projectSyncOnboardPlan", real.path, "MyWorld-2", true]);
  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.wait(() => a.count("projectSyncOnboardInPlace") === 1, "for the in-place start");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardInPlace"), ["projectSyncOnboardInPlace", real.path, "MyWorld-2"]);
  // 取り込みをやめる is refused while an import runs (its button waits too).
  assert.ok(a.button(a.rowOf("HalfWorld"), "取り込みをやめる").disabled);
  work.resolve({ status: "done", message: "この場所で同期を始めました。", path: real.path, plan: null, leftovers: [], warnings: [] });
  await a.wait(() => !document.querySelector("#project-sync-onboard"), "for the panel to close");
  let asked = "";
  a.window.confirm = (text) => { asked = text; return true; };
  await a.click(a.button(a.rowOf("HalfWorld"), "取り込みをやめる"));
  await a.wait(() => a.banner("notice").includes("やめました"), "for the abandon");
  assert.match(asked, /消さずに残します/);
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardAbandon"), ["projectSyncOnboardAbandon", half.path]);
  assert.match(a.banner("notice"), /残っているもの：\.git/);
});

test("the server list clones into the default folder and shows the ALCOM step", async (t) => {
  const a = await mount(t, {
    projectSyncServerProjects: () => ({
      server_url: "http://forgejo.example.test:3000/", clone_root: SANDBOX, owner: "alice", here: [], skipped: 0, warnings: [],
      projects: [{ repo: { name: "MyWorld", updated_at: "2026-12-01T00:00:00Z", size_kb: 25 }, created_by: "pc-a", created_at: "2026-12-01T00:00:00Z" }],
    }),
    projectSyncClone: () => ({ status: "done", message: "復元まで終わりました。", path: `${SANDBOX}\\MyWorld`, alcom_hint: "ALCOM を開いて「既存のプロジェクトを追加」", warnings: [], enabled: true, registry_note: null }),
  });
  await a.act(delay);
  assert.equal(a.count("projectSyncServerProjects"), 0, "the server is asked only on request");
  await a.click(document.querySelector("#project-sync-server-load"));
  await a.wait(() => document.querySelector("#project-sync-server-list .project-sync-clone"), "for the server list");
  const entry = document.querySelector('#project-sync-server-list [data-repo="MyWorld"]');
  assert.match(entry.textContent, /作成：pc-a/);
  assert.equal(entry.querySelector(".project-sync-clone-dest").value, `${SANDBOX}\\MyWorld`);
  await a.click(entry.querySelector(".project-sync-clone"));
  await a.wait(() => document.querySelector("#project-sync-clone-result"), "for the clone result");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncClone"), ["projectSyncClone", "MyWorld", `${SANDBOX}\\MyWorld`]);
  assert.match(document.querySelector("#project-sync-clone-result").textContent, /同期をオンにしました/);
  assert.match(document.querySelector("#project-sync-clone-result").textContent, /既存のプロジェクトを追加/);
  assert.match(a.banner("notice"), /復元まで終わりました/);
  assert.equal(a.count("projectSyncServerProjects"), 2, "the list is read again after the clone");
});

test("a notice event reads the state again, and a notice links to its row", async (t) => {
  const shared = row("SharedWorld", SANDBOX, { enabled: true, can_disable: true });
  let notices = [];
  const a = await mount(t, {
    projectSyncProjects: () => registry([shared]),
    projectSyncSyncStatus: () => snapshot([status(shared.path, "SharedWorld", notices.length ? "paused-conflict" : "idle")], notices),
    projectSyncDismiss: () => { notices = []; },
  }, shared.path);
  await a.wait(() => a.rowOf("SharedWorld")?.querySelector(".project-sync-state"), "for the row");
  assert.ok(a.rowOf("SharedWorld").classList.contains("is-focused"), "the route's row is shown");
  assert.equal(a.rowOf("SharedWorld").getAttribute("aria-current"), "true");
  assert.match(document.querySelector("#project-sync-notices").textContent, /通知はありません/);
  const before = a.count("projectSyncSyncStatus");
  notices = [{ id: 7, project: "SharedWorld", path: shared.path, kind: "conflict", title: "競合しました", message: "pc-a と同じファイルを変更していました。", at: "2026-12-01T09:31:00Z" }];
  await a.notice({ project: "SharedWorld", path: shared.path, kind: "conflict", title: "競合しました", message: "", at: "2026-12-01T09:31:00Z" });
  await a.wait(() => document.querySelector("#project-sync-notices").textContent.includes("SharedWorld：競合しました"), "for the notice");
  assert.ok(a.count("projectSyncSyncStatus") > before);
  assert.ok(a.button(a.rowOf("SharedWorld"), "競合を解決する…"));
  const link = document.querySelector("#project-sync-notices a");
  assert.equal(link.getAttribute("href"), `#/project-sync/item/${encodeURIComponent(shared.path)}`);
  await a.click(document.querySelector("#project-sync-notices-clear"));
  await a.wait(() => document.querySelector("#project-sync-notices").textContent.includes("通知はありません"), "for the clear");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncDismiss"), ["projectSyncDismiss", null]);
});

test("notices of two projects with the same folder name link to their own rows", async (t) => {
  const here = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const copy = row("MyWorld", SANDBOX, { enabled: true, can_disable: true });
  const notices = [
    { id: 1, project: "MyWorld", path: here.path, kind: "error", title: "同期できませんでした", message: "", at: "2026-12-01T09:30:00Z" },
    { id: 2, project: "MyWorld", path: copy.path, kind: "conflict", title: "競合しました", message: "", at: "2026-12-01T09:31:00Z" },
  ];
  const a = await mount(t, {
    projectSyncProjects: () => registry([here, copy]),
    projectSyncSyncStatus: () => snapshot([status(here.path, "MyWorld", "idle"), status(copy.path, "MyWorld", "idle")], notices),
  });
  await a.wait(() => document.querySelectorAll("#project-sync-notices a").length === 2, "for both links");
  // Newest first; each notice opens its own row, not the other one with the same name.
  const links = [...document.querySelectorAll("#project-sync-notices a")];
  assert.deepEqual(links.map((link) => link.getAttribute("href")), [
    `#/project-sync/item/${encodeURIComponent(copy.path)}`,
    `#/project-sync/item/${encodeURIComponent(here.path)}`,
  ]);
  assert.deepEqual(links.map((link) => link.textContent), ["この行を表示（競合の解決）", "この行を表示"]);
});

test("the launch runs once, says that it waits, and reports why Unity did not start", async (t) => {
  const one = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const two = row("SharedWorld", SANDBOX, { enabled: true, can_disable: true });
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([one, two]),
    projectSyncSyncStatus: () => snapshot([status(one.path, "MyWorld", "idle"), status(two.path, "SharedWorld", "idle")]),
    projectSyncLaunchUnity: () => work.promise,
  });
  await a.wait(() => a.rowOf("MyWorld") && a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), "for the rows");
  await a.click(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"));
  assert.match(a.rowOf("MyWorld").querySelector(".project-sync-row-busy").textContent, /取得と送信が終わるまでお待ちください/);
  assert.ok(a.rowOf("MyWorld").querySelector('.project-sync-row-busy [role="progressbar"]'));
  assert.equal(a.rowOf("SharedWorld").querySelector(".project-sync-row-busy"), null);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled));
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncLaunchUnity"), ["projectSyncLaunchUnity", one.path]);
  work.resolve({ launched: false, reason: "サーバーに届かないため、最新にできませんでした。（offline）", editor: "C:\\Example\\Unity.exe" });
  await a.wait(() => a.banner("error").includes("Unity は起動していません。サーバーに届かない"), "for the reason");
  assert.equal(a.count("projectSyncLaunchUnity"), 1);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => !node.disabled));
});

test("a start error is shown, not swallowed; a folder is added only from the picker", async (t) => {
  const a = await mount(t, {
    projectSyncSyncStatus: () => ({ ...snapshot([]), running: false, startError: "設定ファイルを読めません。" }),
    projectSyncChooseFolder: () => `${SANDBOX}\\MyWorld`,
    projectSyncAdd: (path) => ({ message: "手動で追加しました。", changed: true, project: null, registry: registry([row("MyWorld", SANDBOX, { source: "manual" })]) }),
  });
  await a.wait(() => document.querySelector("#project-sync-start-error"), "for the start error");
  assert.match(document.querySelector("#project-sync-start-error").textContent, /同期を始められませんでした。設定ファイルを読めません。/);
  await a.click(document.querySelector("#project-sync-add"));
  await a.wait(() => a.rowOf("MyWorld"), "for the added row");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncAdd"), ["projectSyncAdd", `${SANDBOX}\\MyWorld`]);
  assert.match(a.banner("notice"), /手動で追加しました/);
});

test("pure helpers: busy rows re-list once they settle, times, paths and the paused-row text", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const m = await server.ssrLoadModule("/src/projectSyncProjects.ts");
    const busy = row("MyWorld", ROOT, { enabled: true, can_disable: false });
    const settled = new Map();
    assert.equal(m.needsRelist(new Map(), [status(busy.path, "MyWorld", "starting")], [busy], settled), false, "still starting");
    assert.equal(m.needsRelist(new Map([[busy.path, "starting"]]), [status(busy.path, "MyWorld", "idle")], [busy], settled), true);
    assert.equal(m.needsRelist(new Map([[busy.path, "idle"]]), [status(busy.path, "MyWorld", "idle")], [busy], settled), false, "once per state");
    assert.equal(m.needsRelist(new Map([[busy.path, "idle"]]), [status(busy.path, "MyWorld", "unity-running")], [], new Map()), true);
    assert.equal(m.needsRelist(new Map([[busy.path, "idle"]]), [status(busy.path, "MyWorld", "offline")], [], new Map()), false);
    assert.equal(m.joinPath("C:\\Example\\vcc-git-sync-projects", "MyWorld"), "C:\\Example\\vcc-git-sync-projects\\MyWorld");
    assert.equal(m.joinPath("/home/alice/vcc-git-sync-projects/", "MyWorld"), "/home/alice/vcc-git-sync-projects/MyWorld");
    // UTC and offset timestamps of the same moment read the same.
    assert.equal(m.formatLocalTime("2026-12-01T11:47:05Z"), m.formatLocalTime("2026-12-01T20:47:05+09:00"));
    assert.equal(m.formatLocalTime("not a time"), "—");
    assert.equal(m.formatSize(2048), "2.0 KB");
    assert.match(m.pausedText("paused-conflict"), /競合を解決する/);
    assert.match(m.pausedText("paused-open-unsynced"), /復帰の操作を選ぶ/);
    assert.equal(m.pausedText("idle"), null);
    assert.equal(m.launchText({ launched: true, reason: "", editor: "C:\\Example\\Unity.exe" }), "同期が終わったので Unity を起動しました（C:\\Example\\Unity.exe）。");
    // A notice finds its row by its path, even when two rows share the project name.
    const rows = [row("MyWorld", ROOT), row("MyWorld", SANDBOX), row("SharedWorld", SANDBOX)];
    assert.equal(m.noticeRowPath({ project: "MyWorld", path: rows[0].path }, rows, []), rows[0].path);
    assert.equal(m.noticeRowPath({ project: "MyWorld", path: rows[1].path }, rows, []), rows[1].path);
    assert.equal(m.noticeRowPath({ project: "MyWorld", path: rows[1].path }, [], [status(rows[1].path, "MyWorld", "idle")]), rows[1].path, "before the list has loaded");
    // A path that is not listed (any more) does not fall back to the name.
    assert.equal(m.noticeRowPath({ project: "SharedWorld", path: `${ROOT}\\SharedWorld` }, rows, []), null);
    // Without a path, by the project name as before, and not when two rows share it.
    assert.equal(m.noticeRowPath({ project: "SharedWorld", path: "" }, rows, []), rows[2].path);
    assert.equal(m.noticeRowPath({ project: "SharedWorld" }, rows, []), rows[2].path);
    assert.equal(m.noticeRowPath({ project: "MyWorld", path: "" }, rows, []), null);
    assert.equal(m.noticeRowPath({ project: "MyWorld", path: "" }, rows, [status(rows[1].path, "MyWorld", "idle")]), rows[1].path);
    assert.equal(m.noticeRowPath({ project: rows[0].path, path: "" }, rows, []), rows[0].path);
  } finally {
    await server.close();
  }
});

test("the preview lists believable fictional projects while on and refuses changes", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    await assert.rejects(dispatch("project_sync_projects", {}), /オフ/);
    await dispatch("project_sync_set_enabled", { enabled: true });
    const list = await dispatch("project_sync_projects", {});
    assert.ok(list.projects.length >= 3);
    assert.ok(list.projects.some((entry) => entry.name === "MyWorld"));
    const snap = await dispatch("project_sync_sync_status", {});
    assert.ok(snap.projects.some((entry) => entry.state === "paused-conflict"));
    assert.equal(snap.notices.length, 1);
    await dispatch("project_sync_dismiss", { id: null });
    assert.equal((await dispatch("project_sync_sync_status", {})).notices.length, 0);
    assert.equal((await dispatch("project_sync_server_projects", {})).projects[0].created_by, "pc-a");
    await assert.rejects(dispatch("project_sync_switch_on", { path: list.projects[0].path }), /見本/);
    await assert.rejects(dispatch("project_sync_clone", { repoName: "MyWorld", dest: null }), /見本/);
    // The onboarding plan of TestWorld is stopped by big scenes and follows the chosen fixes.
    const test = list.projects.find((entry) => entry.name === "TestWorld");
    const blocked = await dispatch("project_sync_onboard_plan", { path: test.path, repoName: null, inPlace: true });
    assert.equal(blocked.mode, "in-place");
    assert.equal(blocked.plan.can_run, false);
    assert.equal(blocked.plan.issues.filter((item) => item.severity === "block").length, 3);
    assert.ok(blocked.plan.issues.filter((item) => item.code === "nfd-name").length >= 2);
    assert.ok(blocked.plan.issues.some((item) => item.code === "external-package-ref"));
    const fixed = await dispatch("project_sync_onboard_plan", {
      path: test.path, repoName: "TestWorld", inPlace: true,
      choices: { extra_lfs: ["Assets/Open Maisonette/Open Maisonette.unity"], extra_ignore: ["ClaudeHandoff/"], append_gitignore_template: false, append_gitattributes_template: false },
    });
    assert.equal(fixed.plan.can_run, true);
    assert.equal(fixed.plan.issues.filter((item) => item.severity === "block").length, 0);
    assert.equal(fixed.plan.lfs_files, blocked.plan.lfs_files + 1);
    assert.ok(fixed.plan.ignored.some((item) => item.path === "ClaudeHandoff/"));
    assert.ok(fixed.plan.writes.some((line) => line.includes("ClaudeHandoff/")));
    assert.equal(await dispatch("project_sync_reveal_path", { path: test.path, relativePath: null }), undefined);
    await assert.rejects(dispatch("project_sync_onboard_in_place", { path: test.path, repoName: "TestWorld" }), /見本/);
    await dispatch("project_sync_set_enabled", { enabled: false });
  } finally {
    await server.close();
  }
});

test("the project part stays inside its own tab and stores or logs nothing", () => {
  const dir = "src/components/projectSync";
  for (const file of [...readdirSync(dir).map((name) => `${dir}/${name}`), "src/projectSyncProjects.ts"]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /localStorage|sessionStorage|console\./, file);
    assert.doesNotMatch(text, /window\.confirm\(/, `${file} uses confirmAction`);
    assert.doesNotMatch(text, /ProjectsPage|ProjectDetailPage|UnityProjects|openUnityProject|syncExport|remoteSync/, file);
  }
  for (const file of ["src/pages/ProjectsPage.tsx", "src/pages/ProjectDetailPage.tsx", "src/components/UnityProjects.tsx", "src/components/UnityOpenDialog.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /projectSync|project_sync|ProjectSync/, file);
  }
  // Every command the front calls is registered on the Rust side.
  const api = readFileSync("src/api.ts", "utf8");
  const lib = readFileSync("src-tauri/src/lib.rs", "utf8");
  const names = [...api.matchAll(/"(project_sync_[a-z_]+)"/g)].map((match) => match[1]);
  assert.ok(names.length >= 25, String(names.length));
  for (const name of names) assert.match(lib, new RegExp(`::${name},`), name);
});

const SERVER = "https://forgejo.example.test/";
const copyPlan = (name) => ({ mode: "copy", server_url: SERVER, suggested_dest: `${SANDBOX}\\${name}`, plan: plan({ folder_name: name, repo_name: name }) });
const done = (path) => ({ status: "done", message: "取り込みが終わりました。", path, plan: null, leftovers: [], warnings: [] });

test("a slower plan for an earlier row never replaces the one on screen, and the import sends what was confirmed", async (t) => {
  const first = row("MyWorld", ROOT, { onboard: "copy", in_place: true });
  const second = row("TestWorld", ROOT, { onboard: "copy" });
  const slow = deferred();
  const answer = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([first, second]),
    projectSyncOnboardPlan: (path) => (path === first.path ? slow.promise : copyPlan("TestWorld")),
    projectSyncOnboardCopy: () => done(`${SANDBOX}\\TestWorld`),
    projectSyncOnboardInPlace: () => assert.fail("the earlier row is not imported"),
  });
  a.window.confirm = () => answer.promise;
  await a.wait(() => a.rowOf("TestWorld"), "for the rows");
  await a.click(a.button(a.rowOf("MyWorld"), "この場所で同期を始める…"));
  assert.match(document.querySelector("#project-sync-onboard-loading").textContent, /確認しています/);
  assert.equal(document.querySelector("#project-sync-onboard-loading-dialog")?.getAttribute("role"), "dialog");
  assert.equal(document.querySelector("#project-sync-onboard-loading-dialog")?.getAttribute("aria-modal"), "true");
  assert.ok(document.querySelector('#project-sync-onboard-loading-dialog [role="progressbar"]'));
  await a.click(a.button(a.rowOf("TestWorld"), "コピーを作って取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard-title")?.textContent.includes("TestWorld"), "for the second plan");
  await a.click(document.querySelector("#project-sync-onboard-run"));
  // While the confirmation is open, nothing else can start and the panel cannot be pressed again or closed.
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled);
  assert.ok(document.querySelector("#project-sync-onboard-close").disabled);
  assert.ok(a.button(a.rowOf("MyWorld"), "この場所で同期を始める…").disabled);
  // The first row's plan arrives late: it is dropped.
  slow.resolve({ mode: "in-place", server_url: SERVER, suggested_dest: "", plan: plan({ folder_name: "MyWorld", repo_name: "MyWorld" }) });
  await a.act(delay);
  assert.match(document.querySelector("#project-sync-onboard-title").textContent, /TestWorld/);
  answer.resolve(true);
  await a.wait(() => a.count("projectSyncOnboardCopy") === 1, "for the import");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardCopy"),
    ["projectSyncOnboardCopy", second.path, `${SANDBOX}\\TestWorld`, "TestWorld"]);
  await a.wait(() => !document.querySelector("#project-sync-onboard"), "for the panel to close");
  assert.equal(a.count("projectSyncOnboardInPlace"), 0);
});

test("closing while a plan is being checked again drops the late answer; the old plan cannot be sent meanwhile", async (t) => {
  const real = row("TestWorld", ROOT, { onboard: "copy" });
  const again = deferred();
  let plans = 0;
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: () => (++plans === 1 ? copyPlan("TestWorld") : again.promise),
    projectSyncOnboardCopy: () => assert.fail("not sent"),
  });
  await a.wait(() => a.rowOf("TestWorld"), "for the row");
  await a.click(a.button(a.rowOf("TestWorld"), "コピーを作って取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard"), "for the plan");
  await a.click(document.querySelector("#project-sync-onboard-check"));
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled, "the shown plan is being replaced");
  assert.match(document.querySelector("#project-sync-onboard-progress").textContent, /確認しています/);
  await a.click(document.querySelector("#project-sync-onboard-close"));
  assert.equal(document.querySelector("#project-sync-onboard"), null);
  again.resolve(copyPlan("TestWorld"));
  await a.act(delay);
  assert.equal(document.querySelector("#project-sync-onboard"), null, "a plan that arrives after closing does not reopen it");
  assert.equal(document.querySelector("#project-sync-onboard-loading"), null);
});

test("stopping an import holds every other action until it is done and runs once", async (t) => {
  const half = row("HalfWorld", SANDBOX, { onboard: "retry" });
  const avatar = row("MyAvatar", SANDBOX, { onboard: "onboard" });
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([half, avatar]),
    projectSyncOnboardAbandon: () => work.promise,
  });
  await a.wait(() => a.rowOf("HalfWorld") && document.querySelector("#project-sync-settings-save"), "for the rows");
  await a.click(a.button(a.rowOf("HalfWorld"), "取り込みをやめる"));
  await a.wait(() => a.count("projectSyncOnboardAbandon") === 1, "for the abandon");
  assert.match(a.rowOf("HalfWorld").querySelector(".project-sync-row-busy").textContent, /取り込みをやめています/);
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled), "rows wait");
  assert.ok(document.querySelector("#project-sync-add").disabled);
  assert.ok(document.querySelector("#project-sync-settings-save").disabled);
  assert.ok(document.querySelector("#project-sync-server-load").disabled);
  work.resolve({ status: "abandoned", message: "やめました", path: half.path, plan: null, leftovers: [], warnings: [] });
  await a.wait(() => a.banner("notice").includes("やめました"), "for the result");
  assert.ok(!a.button(a.rowOf("MyAvatar"), "取り込む…").disabled);
  assert.equal(a.count("projectSyncOnboardAbandon"), 1);
});

test("one busy state reaches the switch-off panel, the onboarding panel, the server list and the engine settings", async (t) => {
  const one = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const two = row("SharedWorld", SANDBOX, { enabled: true, can_disable: true });
  const avatar = row("MyAvatar", SANDBOX, { onboard: "onboard" });
  const launch = deferred();
  const saving = deferred();
  const pushing = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([one, two, avatar]),
    projectSyncSyncStatus: () => snapshot([status(one.path, "MyWorld", "idle"), status(two.path, "SharedWorld", "idle")]),
    projectSyncSwitchOff: (_path, mode) => (mode === "ask"
      ? { result: { state: "choose", path: one.path, unpushed: 1, conflict: false, message: "未送信の変更が 1 件あります。" }, registry: registry([one, two, avatar]) }
      : pushing.promise),
    projectSyncOnboardPlan: () => ({ mode: "onboard", server_url: SERVER, suggested_dest: "", plan: plan() }),
    projectSyncOnboardRun: () => assert.fail("not sent while something else runs"),
    projectSyncLaunchUnity: () => launch.promise,
    projectSyncSaveSettings: (settings) => saving.promise.then(() => settings),
  });
  await a.wait(() => a.rowOf("SharedWorld") && a.button(a.rowOf("SharedWorld"), "同期してから Unity を開く") && document.querySelector("#project-sync-settings-save"), "for the rows");
  const toggle = a.rowOf("MyWorld").querySelector(".project-sync-switch");
  toggle.checked = false;
  await a.click(toggle);
  await a.wait(() => document.querySelector("#project-sync-switch-off"), "for the unsent question");
  await a.click(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  await a.wait(() => document.querySelector("#project-sync-onboard"), "for the plan");

  const panels = () => [
    "#project-sync-switch-off-push", "#project-sync-switch-off-keep", "#project-sync-switch-off-cancel",
    "#project-sync-onboard-run", "#project-sync-onboard-check", "#project-sync-server-load",
  ].map((id) => document.querySelector(id));

  // A row action (the launch) is running.
  await a.click(a.button(a.rowOf("SharedWorld"), "同期してから Unity を開く"));
  assert.ok(panels().every((node) => node.disabled), "panels wait for the launch");
  assert.ok(document.querySelector("#project-sync-settings-save").disabled, "settings wait for the launch");
  launch.resolve({ launched: true, reason: "", editor: "C:\\Example\\Unity.exe" });
  await a.wait(() => !document.querySelector("#project-sync-settings-save").disabled, "for the launch to end");
  assert.ok(panels().every((node) => !node.disabled));

  // The settings are being saved.
  assert.ok(!document.querySelector("#project-sync-settings-save").disabled);
  await a.act(async () => {
    document.querySelector("#project-sync-settings").dispatchEvent(new a.window.Event("submit", { bubbles: true, cancelable: true }));
    await delay();
  });
  await a.wait(() => a.count("projectSyncSaveSettings") === 1, "for the save");
  assert.ok(panels().every((node) => node.disabled), "panels wait for the save");
  assert.ok([...document.querySelectorAll(".project-sync-row button")].every((node) => node.disabled), "rows wait for the save");
  saving.resolve();
  await a.wait(() => a.banner("notice").includes("設定を保存しました"), "for the saved settings");
  assert.ok(panels().every((node) => !node.disabled));

  // Turning a project off (the engine holds its worker): the settings cannot restart the hub meanwhile.
  await a.click(document.querySelector("#project-sync-switch-off-push"));
  await a.wait(() => a.count("projectSyncSwitchOff") === 2, "for the push");
  assert.ok(document.querySelector("#project-sync-settings-save").disabled);
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled);
  assert.ok(document.querySelector("#project-sync-server-load").disabled);
  pushing.resolve({ result: { state: "off", path: one.path, unpushed: 0, message: "同期をオフにしました。" }, registry: registry([one, two, avatar]) });
  await a.wait(() => !document.querySelector("#project-sync-switch-off"), "for the panel to close");
  assert.ok(!document.querySelector("#project-sync-settings-save").disabled);
  assert.equal(a.count("projectSyncOnboardRun"), 0);
});

test("a late list does not put an older list back, and state reads are one at a time", async (t) => {
  const added = row("MyWorld", SANDBOX, { source: "manual" });
  const firstList = deferred();
  const firstStatus = deferred();
  let lists = 0;
  let reads = 0;
  const a = await mount(t, {
    projectSyncProjects: () => (++lists === 1 ? firstList.promise : registry([added])),
    projectSyncSyncStatus: () => (++reads === 1 ? firstStatus.promise : snapshot([])),
    projectSyncChooseFolder: () => added.path,
    projectSyncAdd: () => ({ message: "手動で追加しました。", changed: true, project: null, registry: registry([added]) }),
  });
  await a.click(document.querySelector("#project-sync-add"));
  await a.wait(() => a.rowOf("MyWorld"), "for the added row");
  firstList.resolve(registry([]));
  await a.act(delay);
  assert.ok(a.rowOf("MyWorld"), "the first, older list does not remove the added row");

  // Notices while the first read is still out ask for one more read, not one each.
  await a.notice({ project: "MyWorld", kind: "offline", title: "", message: "", at: "2026-12-01T09:31:00Z" });
  await a.notice({ project: "MyWorld", kind: "offline", title: "", message: "", at: "2026-12-01T09:31:01Z" });
  assert.equal(a.count("projectSyncSyncStatus"), 1, "no second read while one is out");
  firstStatus.resolve(snapshot([]));
  await a.wait(() => a.count("projectSyncSyncStatus") === 2, "for the one follow-up read");
});

test("the engine settings refuse empty or non-integer seconds in Japanese and save once on a double submit", async (t) => {
  const saving = deferred();
  const a = await mount(t, {
    projectSyncSaveSettings: (settings) => saving.promise.then(() => settings),
  });
  await a.wait(() => document.querySelector("#project-sync-settings"), "for the settings");
  const form = document.querySelector("#project-sync-settings");
  const debounce = document.querySelector("#project-sync-set-debounce");
  assert.ok(debounce.hasAttribute("required"));
  const submit = () => a.act(async () => {
    form.dispatchEvent(new a.window.Event("submit", { bubbles: true, cancelable: true }));
    await delay();
  });
  await a.typeInto(debounce, "");
  await submit();
  assert.match(a.banner("error"), /「変更を待つ時間」を秒数（整数）で入力してください/);
  await a.typeInto(debounce, "1.5");
  await submit();
  assert.match(a.banner("error"), /「変更を待つ時間」は 0 以上の整数/);
  assert.equal(a.count("projectSyncSaveSettings"), 0, "nothing is sent");

  await a.typeInto(debounce, "30");
  await a.act(async () => {
    form.dispatchEvent(new a.window.Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new a.window.Event("submit", { bubbles: true, cancelable: true }));
    await delay();
  });
  saving.resolve();
  await a.wait(() => a.banner("notice").includes("設定を保存しました"), "for the save");
  assert.equal(a.count("projectSyncSaveSettings"), 1);
  assert.equal(a.calls.find((call) => call[0] === "projectSyncSaveSettings")[1].debounce_seconds, 30);
});

test("the switch-off question keeps its text id unique when a conflict adds a line", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSwitchOff: () => ({ result: { state: "choose", path: on.path, unpushed: 1, conflict: true, message: "未送信の変更が 1 件あります。" }, registry: registry([on]) }),
  });
  await a.wait(() => a.rowOf("MyWorld"), "for the row");
  const toggle = a.rowOf("MyWorld").querySelector(".project-sync-switch");
  toggle.checked = false;
  await a.click(toggle);
  await a.wait(() => document.querySelector("#project-sync-switch-off"), "for the question");
  assert.equal(document.querySelectorAll("#project-sync-switch-off-text").length, 1);
  assert.match(document.querySelector("#project-sync-switch-off-text").textContent, /競合で一時停止中/);
  assert.ok(document.querySelector("#project-sync-switch-off-push").disabled, "a conflict cannot be sent");
});

test("the notice listener drops notices after it stops and swallows a failed listen", async (t) => {
  const window = setupDom();
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  t.after(() => server.close());
  const { onProjectSyncNotice } = await server.ssrLoadModule("/src/api.ts");
  let handler = null;
  let listen = async () => 7;
  window.__TAURI_INTERNALS__ = {
    transformCallback: (callback) => { handler = callback; return 1; },
    invoke: async (command) => (command === "plugin:event|listen" ? listen() : null),
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  try {
    const got = [];
    const stop = onProjectSyncNotice((notice) => got.push(notice));
    await delay();
    handler({ event: "project-sync-notice", id: 1, payload: { project: "MyWorld" } });
    assert.equal(got.length, 1);
    stop();
    // A notice already on its way when the page stops listening is not passed on.
    handler({ event: "project-sync-notice", id: 1, payload: { project: "MyWorld" } });
    assert.equal(got.length, 1);

    const unhandled = [];
    const seen = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", seen);
    try {
      listen = async () => { throw new Error("listen failed"); };
      const stopFailed = onProjectSyncNotice(() => assert.fail("never called"));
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

test("locked-by-peer rows and blocked launches offer wait-and-launch and confirmed stale lock takeover", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const peerOid = "a".repeat(40);
  let live = status(on.path, "MyWorld", "locked", {
    lock_owner: "pc-a",
    lock_heartbeat_at: "2026-12-04T01:00:00Z",
    lock_stale: false,
    lock_oid: peerOid,
    message: "pc-a が編集中です。",
  });
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([live]),
    projectSyncStartWaitLaunch: () => {
      live = status(on.path, "MyWorld", "waiting-launch", { waiting_launch: true, lock_owner: "pc-a", message: "pc-a の終了を待っています。" });
    },
    projectSyncCancelWaitLaunch: () => {
      live = status(on.path, "MyWorld", "locked", { lock_owner: "pc-a", lock_oid: peerOid });
    },
    projectSyncLaunchUnity: () => ({
      launched: false,
      reason: "pc-a のロックが古くなっている疑いがあります。",
      editor: "2022.3.22f1",
      lock_owner: "pc-a",
      lock_heartbeat_at: "2026-12-04T00:00:00Z",
      lock_stale: true,
      lock_oid: peerOid,
    }),
    projectSyncTakeoverLock: () => ({
      state: "mine",
      acquired: true,
      oid: "b".repeat(40),
      owner_host: null,
      heartbeat_at: null,
      message: "pc-a の応答が途絶えたロックを引き継ぎました。",
    }),
  });
  await a.wait(() => a.button(a.rowOf("MyWorld"), "相手の終了を待って自動で開く"), "for wait-launch button");
  assert.match(a.rowOf("MyWorld").textContent, /使用中：pc-a/);
  assert.equal(a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"), undefined, "fresh lock offers no takeover");

  await a.click(a.button(a.rowOf("MyWorld"), "相手の終了を待って自動で開く"));
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncStartWaitLaunch"), ["projectSyncStartWaitLaunch", on.path]);
  await a.wait(() => a.button(a.rowOf("MyWorld"), "起動待ちをやめる"), "for cancel wait button");
  assert.equal(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), undefined, "launch button hidden while waiting");

  await a.click(a.button(a.rowOf("MyWorld"), "起動待ちをやめる"));
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncCancelWaitLaunch"), ["projectSyncCancelWaitLaunch", on.path]);

  // Blocked launch with stale lock surfaces takeover immediately even before next status poll.
  live = status(on.path, "MyWorld", "idle");
  await a.wait(() => a.rowOf("MyWorld").querySelector('[data-state="idle"]'), "for idle state");
  await a.click(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"));
  await a.wait(() => a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"), "for immediate takeover button");
  assert.match(a.rowOf("MyWorld").textContent, /応答が途絶えています/);

  a.window.confirm = () => false;
  await a.click(a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"));
  assert.equal(a.count("projectSyncTakeoverLock"), 0, "cancel confirmation prevents takeover");

  a.window.confirm = () => true;
  await a.click(a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"));
  await a.wait(() => a.count("projectSyncTakeoverLock") === 1, "for takeover call");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncTakeoverLock"), ["projectSyncTakeoverLock", on.path, peerOid]);
});

test("lock-lost pause requires confirmation before acknowledging and peer-conflict stays neutral", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const peer = {
    id: 9,
    project: "MyWorld",
    path: on.path,
    kind: "peer-conflict",
    key: "vcc-git-sync/conflict/abcd1234/20261204",
    title: "相手の PC で競合が起きました",
    message: "相手の PC（pc-a）で競合が起き、変更は退避されています。",
    at: "2026-12-04T01:10:00Z",
  };
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([
      status(on.path, "MyWorld", "locked", {
        phase: "lock-lost",
        message: "Unity を開いている間にロックを失ったため、変更はこのPCに記録だけしました。",
      }),
    ], [peer]),
    projectSyncAcknowledgeLockLost: () => {},
  });
  await a.wait(() => a.button(a.rowOf("MyWorld"), "確認して同期を再開…"), "for lock-lost resume button");
  const stateBadge = a.rowOf("MyWorld").querySelector(".project-sync-state");
  assert.equal(stateBadge.textContent, "一時停止（ロック喪失）");
  assert.ok(stateBadge.classList.contains("attention"));
  assert.equal(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), undefined);

  const noticeEl = document.querySelector('.project-sync-notice[data-kind="peer-conflict"]');
  assert.ok(noticeEl, "peer-conflict notice renders");
  const noticeBadge = noticeEl.querySelector(".badge");
  assert.equal(noticeBadge.textContent, "相手の競合");
  assert.ok(!noticeBadge.classList.contains("attention"), "peer-conflict badge is neutral");
  const noticeLink = noticeEl.querySelector("a.button");
  assert.equal(noticeLink.textContent, "この行を表示");
  assert.equal(noticeLink.getAttribute("href"), `#/project-sync/item/${encodeURIComponent(on.path)}`);

  a.window.confirm = () => false;
  await a.click(a.button(a.rowOf("MyWorld"), "確認して同期を再開…"));
  assert.equal(a.count("projectSyncAcknowledgeLockLost"), 0);

  a.window.confirm = () => true;
  await a.click(a.button(a.rowOf("MyWorld"), "確認して同期を再開…"));
  await a.wait(() => a.count("projectSyncAcknowledgeLockLost") === 1, "for acknowledge call");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncAcknowledgeLockLost"), ["projectSyncAcknowledgeLockLost", on.path]);
});

test("pure helpers: live and seen locks, settled lock notices, and engine times in local time", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const m = await server.ssrLoadModule("/src/projectSyncProjects.ts");
    const path = `${ROOT}\\MyWorld`;
    const owner = { lock_owner: "pc-b", lock_heartbeat_at: "2026-12-04T05:26:51.306Z", lock_stale: false, lock_oid: "d".repeat(40) };
    // The status's lock is used only where the engine reads it again.
    assert.deepEqual(m.liveStatusLock(status(path, "MyWorld", "locked", owner)), owner);
    assert.deepEqual(m.liveStatusLock(status(path, "MyWorld", "unity-running", owner)), owner);
    assert.deepEqual(m.liveStatusLock(status(path, "MyWorld", "idle", { ...owner, waiting_launch: true })), owner);
    assert.equal(m.liveStatusLock(status(path, "MyWorld", "paused-conflict", owner)), null, "a conflict keeps an old owner");
    assert.equal(m.liveStatusLock(status(path, "MyWorld", "idle", owner)), null);
    assert.equal(m.liveStatusLock(status(path, "MyWorld", "locked", { ...owner, phase: "lock-lost" })), null);
    assert.equal(m.liveStatusLock(status(path, "MyWorld", "locked")), null);
    assert.equal(m.liveStatusLock(undefined), null);
    // A lock seen when the launch stopped says so, in local time.
    const seen = m.blockedLockDetail({ ...owner, lock_stale: true });
    assert.match(seen, /^起動しようとしたとき、pc-b が使用中でした（最後の応答：/);
    assert.ok(seen.includes(m.formatLocalTime(owner.lock_heartbeat_at)));
    assert.match(seen, /応答が途絶えています$/);
    assert.equal(m.blockedLockDetail({ lock_owner: null }), null);
    // Only lock notices of rows that went back to synced (or waiting to save) are settled.
    const notice = (id, kind, at = path) => ({ id, project: "MyWorld", path: at, kind, title: "", message: "", at: "" });
    const other = `${ROOT}\\OtherWorld`;
    const notices = [notice(1, "lock"), notice(2, "conflict"), notice(3, "lock", other), notice(4, "lock", `${ROOT}\\Gone`), notice(5, "lock", "")];
    assert.deepEqual(m.settledLockNoticeIds(notices, [status(path, "MyWorld", "idle"), status(other, "OtherWorld", "locked")]), [1]);
    assert.deepEqual(m.settledLockNoticeIds(notices, [status(path, "MyWorld", "waiting"), status(other, "OtherWorld", "idle")]), [1, 3]);
    assert.deepEqual(m.settledLockNoticeIds(notices, [status(path, "MyWorld", "paused-conflict")]), [1], "a conflict, not the lock, stops it now");
    for (const state of ["locked", "starting", "offline", "unity-running", "waiting-launch", "error", "paused-missing"]) {
      assert.deepEqual(m.settledLockNoticeIds(notices, [status(path, "MyWorld", state)]), [], state);
    }
    assert.deepEqual(m.settledLockNoticeIds(notices, [status(path, "MyWorld", "idle", { waiting_launch: true })]), []);
    // Engine times in a text read like the rows; other text is left alone.
    const local = m.formatLocalTime("2026-12-04T05:26:51.306Z");
    assert.equal(
      m.localTimesInText("pc-a が編集中（ロック、最後の応答 2026-12-04T05:26:51.306Z）のため、起動しませんでした。"),
      `pc-a が編集中（ロック、最後の応答 ${local}）のため、起動しませんでした。`,
    );
    assert.equal(m.localTimesInText("最後の応答 2026-12-04T14:26:51+09:00）"), `最後の応答 ${m.formatLocalTime("2026-12-04T14:26:51+09:00")}）`);
    assert.equal(m.localTimesInText("2026-12-03 16:01 の状態に戻しました（32f0838）"), "2026-12-03 16:01 の状態に戻しました（32f0838）");
    assert.equal(m.localTimesInText("2026-13-45T99:99:99Z"), "2026-13-45T99:99:99Z", "an impossible time stays as it is");
    assert.equal(
      m.launchText({ launched: false, reason: "pc-a が編集中（ロック、最後の応答 2026-12-04T05:26:51.306Z）のため、起動しませんでした。", editor: "" }),
      `Unity は起動していません。pc-a が編集中（ロック、最後の応答 ${local}）のため、起動しませんでした。`,
    );
  } finally {
    await server.close();
  }
});

test("a blocked launch keeps wait and takeover until the lock is seen free, and hides them while its row is busy", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const peerOid = "c".repeat(40);
  const heartbeat = "2026-12-04T05:26:51.306Z";
  const refusal = {
    launched: false,
    reason: `pc-a が編集中（ロック、最後の応答 ${heartbeat}）のため、起動しませんでした。終わるのを待って起動することもできます。`,
    editor: "2022.3.22f1",
    lock_owner: "pc-a",
    lock_heartbeat_at: heartbeat,
    lock_stale: false,
    lock_oid: peerOid,
  };
  let live = status(on.path, "MyWorld", "idle", { last_run: "2026-12-04T05:00:00Z" });
  let gate = null;
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([live]),
    projectSyncLaunchUnity: async () => {
      if (gate) await gate.promise;
      return refusal;
    },
  });
  const refresh = () => a.notice({});
  const waitButton = () => a.button(a.rowOf("MyWorld"), "相手の終了を待って自動で開く");
  await a.wait(() => a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), "for launch button");

  // While the launch runs, a status that shows the peer's lock offers nothing that could not start.
  gate = deferred();
  await a.click(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"));
  live = status(on.path, "MyWorld", "locked", { lock_owner: "pc-a", lock_heartbeat_at: heartbeat, lock_oid: peerOid });
  await refresh();
  await a.wait(() => a.rowOf("MyWorld").querySelector(".project-sync-state")?.dataset.state === "locked", "for the locked state");
  assert.ok(a.rowOf("MyWorld").querySelector(".project-sync-row-busy"), "the launch is still running");
  assert.equal(waitButton(), undefined, "no wait button while the row's own action runs");
  gate.resolve();
  gate = null;
  await a.wait(() => waitButton() && !waitButton().disabled, "for the wait button after the refusal");
  const text = a.banner("error");
  assert.ok(!text.includes("T05:26:51"), `the refusal shows no raw UTC time: ${text}`);
  assert.ok(text.includes("最後の応答 2026/12/04"), text);

  // Locked, then synced: this PC took the lock and sent, so the peer let go.
  live = status(on.path, "MyWorld", "idle", { last_run: "2026-12-04T05:31:00Z" });
  await refresh();
  await a.wait(() => !waitButton(), "for the buttons to go after locked → synced");

  // A refusal while the row stays synced: periodic pulls say nothing about the lock, so the buttons stay.
  await a.click(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"));
  await a.wait(() => waitButton(), "for the wait button");
  assert.match(a.rowOf("MyWorld").textContent, /起動しようとしたとき、pc-a が使用中でした/);
  for (const lastRun of ["2026-12-04T05:32:00Z", "2026-12-04T05:33:00Z"]) {
    live = status(on.path, "MyWorld", "idle", { last_run: lastRun });
    await refresh();
  }
  assert.ok(waitButton(), "wait-and-launch survives idle refreshes");
  // A live read of the lock replaces what the launch saw; Unity opening here ends it.
  live = status(on.path, "MyWorld", "locked", { lock_owner: "pc-a", lock_heartbeat_at: "2026-12-04T05:36:00Z", lock_stale: true, lock_oid: "e".repeat(40) });
  await refresh();
  await a.wait(() => a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"), "for takeover from the live stale lock");
  assert.match(a.rowOf("MyWorld").textContent, /使用中：pc-a/);
  live = status(on.path, "MyWorld", "unity-running");
  await refresh();
  live = status(on.path, "MyWorld", "idle", { last_run: "2026-12-04T05:40:00Z" });
  await refresh();
  await a.wait(() => !waitButton(), "for the buttons to go once Unity opened here");
});

test("a takeover the engine refuses drops the old lock and says how to look again, in local time", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([status(on.path, "MyWorld", "idle")]),
    projectSyncLaunchUnity: () => ({
      launched: false, reason: "pc-x のロックが古くなっている疑いがあります。", editor: "2022.3.22f1",
      lock_owner: "pc-x", lock_heartbeat_at: "2026-12-04T01:00:00Z", lock_stale: true, lock_oid: "f".repeat(40),
    }),
    projectSyncTakeoverLock: () => { throw new Error("pc-x のロックはまだ応答があります（最後の応答 2026-12-04T05:26:51Z）。引き継ぎません。"); },
  });
  await a.wait(() => a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"), "for launch button");
  await a.click(a.button(a.rowOf("MyWorld"), "同期してから Unity を開く"));
  await a.wait(() => a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"), "for takeover");
  await a.click(a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"));
  await a.wait(() => !a.button(a.rowOf("MyWorld"), "ロックを引き継ぐ…"), "for the old lock to be dropped");
  const text = a.banner("error");
  assert.ok(!text.includes("T05:26:51Z"), text);
  assert.match(text, /もう一度押すと、現在のロックを再確認します/);
});

test("a lock notice goes once the lock no longer stops its row; a conflict row shows no stale owner", async (t) => {
  const on = row("MyWorld", ROOT, { enabled: true, can_disable: true });
  const lockNotice = { id: 5, project: "MyWorld", path: on.path, kind: "lock", key: "locked", title: "ロックで送れません", message: "pc-b が編集中です。", at: "2026-12-04T05:00:00Z" };
  const conflictNotice = { id: 6, project: "MyWorld", path: on.path, kind: "conflict", key: "paused-conflict", title: "競合しました", message: "選んでください。", at: "2026-12-04T05:01:00Z" };
  const dismissed = new Set();
  const owner = { lock_owner: "pc-b", lock_heartbeat_at: "2026-12-04T05:00:00Z", lock_oid: "a".repeat(40) };
  let live = status(on.path, "MyWorld", "locked", owner);
  const a = await mount(t, {
    projectSyncProjects: () => registry([on]),
    projectSyncSyncStatus: () => snapshot([live], [lockNotice, conflictNotice].filter((item) => !dismissed.has(item.id))),
    projectSyncDismiss: (id) => { dismissed.add(id); },
  });
  const noticeOf = (kind) => document.querySelector(`.project-sync-notice[data-kind="${kind}"]`);
  await a.wait(() => noticeOf("lock"), "for the lock notice");
  assert.match(a.rowOf("MyWorld").textContent, /使用中：pc-b/);
  // Unity open here while pc-b holds the lock: the lock notice stays.
  live = status(on.path, "MyWorld", "unity-running", owner);
  await a.notice({});
  await a.wait(() => a.rowOf("MyWorld").querySelector('[data-state="unity-running"]'), "for the unity-running row");
  assert.ok(noticeOf("lock"));
  assert.equal(a.count("projectSyncDismiss"), 0);
  // The engine keeps the owner it saw before the conflict: not shown. The lock no longer stops the row,
  // so its notice is dismissed once; the conflict notice is left alone.
  live = status(on.path, "MyWorld", "paused-conflict", owner);
  await a.notice({});
  await a.wait(() => a.rowOf("MyWorld").querySelector('[data-state="paused-conflict"]'), "for the conflict row");
  assert.doesNotMatch(a.rowOf("MyWorld").textContent, /使用中：pc-b/);
  await a.wait(() => !noticeOf("lock"), "for the lock notice to go");
  live = status(on.path, "MyWorld", "idle");
  await a.notice({});
  await a.notice({});
  assert.deepEqual(a.calls.filter((call) => call[0] === "projectSyncDismiss"), [["projectSyncDismiss", 5]]);
  assert.ok(noticeOf("conflict"), "the conflict notice stays");
});

// 取り込みの確認の直し方（止める理由・注意の操作と、「初回送信」で書き足すもの）。
const MB = 1024 * 1024;
const SCENE = "Assets/Open Maisonette/Open Maisonette.unity";
const BACKUP = "ClaudeHandoff/Backup_1/Open Maisonette.unity";
const HANDOFF = "ClaudeHandoff/";
const noChoices = () => ({ extra_lfs: [], extra_ignore: [], append_gitignore_template: false, append_gitattributes_template: false });
const issue = (id, severity, code, overrides = {}) => ({
  id, severity, code, title: `title-${id}`, detail: `detail-${id}`, guidance: `guide-${id}`, path: null, size_bytes: null, actions: [], ...overrides,
});

/** TestWorld の確認。選んだもの（`choices`）に合わせて止める理由が消える。 */
function guidedPlan(path, name, inPlace, choices) {
  const c = choices ?? noChoices();
  const issues = [];
  if (!c.extra_lfs.includes(SCENE)) {
    issues.push(issue("scene", "block", "too-large", {
      title: "1 つのファイルが大きすぎます", path: SCENE, size_bytes: 56 * MB,
      detail: "50 MB を超えるファイルは LFS でないと受け取れません", guidance: "シーンは LFS で送ってください",
      actions: [
        { kind: "add-lfs", label: "LFS で送る", target: SCENE, note: "LFS はサーバーの容量を使います" },
        { kind: "open-in-folder", label: "フォルダで見る", target: SCENE, note: null },
        { kind: "switch-to-copy", label: "コピーを作って取り込む", target: null, note: null },
      ],
    }));
  }
  if (!c.extra_ignore.includes(HANDOFF)) {
    issues.push(issue("backup", "block", "too-large", {
      title: "控えのシーンが大きすぎます", path: BACKUP, size_bytes: 54 * MB,
      actions: [{ kind: "add-ignore", label: `${HANDOFF} を送らない`, target: HANDOFF, note: null }],
    }));
  }
  for (const n of [1, 2, 3]) issues.push(issue(`nfd-${n}`, "warn", "nfd-name", { path: `Assets/ガラス${n}.png`, title: "NFD の名前" }));
  issues.push(issue("ext", "warn", "external-package-ref", { title: "外のパッケージを参照しています", path: "Packages/manifest.json" }));
  issues.push(issue("hand", "warn", "handmade-package", { title: "手作りのパッケージ" }));
  const blocks = issues.filter((item) => item.severity === "block");
  return {
    mode: inPlace ? "in-place" : "copy", server_url: SERVER, suggested_dest: `${SANDBOX}\\${name || "TestWorld"}`,
    plan: plan({
      folder_name: "TestWorld", repo_name: name || "TestWorld", can_run: blocks.length === 0, issues,
      stop_reasons: blocks.map((item) => `legacy-stop-${item.id}`), warnings: ["legacy-warning-text"],
      writes: [".git/（新しく作ります）", ...c.extra_lfs.map((p) => `.gitattributes に追加：${p}`)],
    }),
  };
}

const planCalls = (a) => a.calls.filter((call) => call[0] === "projectSyncOnboardPlan");
const card = (id) => document.querySelector(`[data-issue-id="${id}"]`);
const actionIn = (node, kind) => node?.querySelector(`[data-action="${kind}"]`);
const draftItem = (kind, target) => [...document.querySelectorAll("#project-sync-onboard-draft li")]
  .find((node) => node.getAttribute("data-choice-kind") === kind && (target === null || node.getAttribute("data-choice-target") === target));

test("blocking issues show what is wrong and how to fix it; chosen fixes re-plan, unlock the start, and are sent with it", async (t) => {
  const real = row("TestWorld", ROOT, { onboard: "copy", in_place: true });
  const work = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: guidedPlan,
    projectSyncOnboardInPlace: () => work.promise,
  });
  await a.wait(() => a.rowOf("TestWorld"), "for the row");
  await a.click(a.button(a.rowOf("TestWorld"), "この場所で同期を始める…"));
  await a.wait(() => document.querySelector("#project-sync-onboard-issues"), "for the issues");
  assert.deepEqual(planCalls(a)[0], ["projectSyncOnboardPlan", real.path, null, true], "nothing chosen yet: no choices are sent");
  const scene = card("scene");
  assert.equal(document.querySelectorAll("#project-sync-onboard-issues li[data-issue-id]").length, 2);
  assert.match(scene.textContent, /1 つのファイルが大きすぎます/);
  assert.match(scene.textContent, /Open Maisonette\.unity（56\.0 MB）/);
  assert.match(scene.textContent, /50 MB を超えるファイル/);
  assert.match(scene.textContent, /対処方法.*シーンは LFS で送ってください/);
  assert.match(scene.textContent, /LFS はサーバーの容量を使います/, "the action's note is shown");
  assert.deepEqual([...scene.querySelectorAll("button")].map((node) => node.textContent), ["LFS で送る", "フォルダで見る", "コピーを作って取り込む"]);
  assert.match(card("backup").textContent, /54\.0 MB/);
  const body = document.querySelector("#project-sync-onboard-body").textContent;
  assert.doesNotMatch(body, /legacy-stop|legacy-warning-text/, "structured issues replace the plain lines");
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled);
  assert.equal(document.querySelector("#project-sync-onboard-draft"), null);

  await a.click(actionIn(card("scene"), "add-lfs"));
  await a.wait(() => planCalls(a).length === 2 && !card("scene"), "for the LFS re-plan");
  assert.deepEqual(planCalls(a)[1], ["projectSyncOnboardPlan", real.path, "TestWorld", true, { ...noChoices(), extra_lfs: [SCENE] }]);
  assert.match(draftItem("add-lfs", SCENE).textContent, /Open Maisonette\.unity を LFS で送る/);
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled, "the backup still stops it");

  await a.click(actionIn(card("backup"), "add-ignore"));
  await a.wait(() => planCalls(a).length === 3 && !document.querySelector("#project-sync-onboard-issues"), "for the ignore re-plan");
  const both = { ...noChoices(), extra_lfs: [SCENE], extra_ignore: [HANDOFF] };
  assert.deepEqual(planCalls(a)[2], ["projectSyncOnboardPlan", real.path, "TestWorld", true, both]);
  assert.ok(!document.querySelector("#project-sync-onboard-run").disabled, "nothing stops it any more");
  assert.ok(draftItem("add-ignore", HANDOFF));

  // 取り消すと、外した選択で確かめ直す。
  await a.click(a.button(draftItem("add-lfs", SCENE), "取り消す"));
  await a.wait(() => planCalls(a).length === 4 && card("scene"), "for the undo re-plan");
  assert.deepEqual(planCalls(a)[3], ["projectSyncOnboardPlan", real.path, "TestWorld", true, { ...noChoices(), extra_ignore: [HANDOFF] }]);
  assert.equal(draftItem("add-lfs", SCENE), undefined);
  assert.ok(document.querySelector("#project-sync-onboard-run").disabled);
  // Re-checking the same name keeps what was chosen.
  await a.click(document.querySelector("#project-sync-onboard-check"));
  await a.wait(() => planCalls(a).length === 5, "for the re-check");
  assert.deepEqual(planCalls(a)[4][4], { ...noChoices(), extra_ignore: [HANDOFF] });
  await a.click(actionIn(card("scene"), "add-lfs"));
  await a.wait(() => planCalls(a).length === 6 && !document.querySelector("#project-sync-onboard-run").disabled, "for the unlocked start");

  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.wait(() => a.count("projectSyncOnboardInPlace") === 1, "for the in-place start");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardInPlace"),
    ["projectSyncOnboardInPlace", real.path, "TestWorld", { ...noChoices(), extra_ignore: [HANDOFF], extra_lfs: [SCENE] }]);
  work.resolve(done(real.path));
  await a.wait(() => !document.querySelector("#project-sync-onboard"), "for the panel to close");
  // Choices do not survive closing.
  await a.click(a.button(a.rowOf("TestWorld"), "この場所で同期を始める…"));
  await a.wait(() => planCalls(a).length === 7, "for the fresh plan");
  assert.deepEqual(planCalls(a)[6], ["projectSyncOnboardPlan", real.path, null, true]);
});

test("warnings: important ones stay visible with their actions, repeated noise folds; copy mode keeps the choices and opens the folder", async (t) => {
  const real = row("TestWorld", ROOT, { onboard: "copy", in_place: true });
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: guidedPlan,
    projectSyncRevealPath: () => undefined,
    projectSyncOnboardCopy: () => done(`${SANDBOX}\\TestWorld`),
  });
  await a.wait(() => a.rowOf("TestWorld"), "for the row");
  await a.click(a.button(a.rowOf("TestWorld"), "この場所で同期を始める…"));
  await a.wait(() => document.querySelector("#project-sync-onboard-warnings"), "for the warnings");
  const folded = document.querySelector('#project-sync-onboard-warnings details[data-code="nfd-name"]');
  assert.ok(folded, "three NFD names fold into one group");
  assert.match(folded.querySelector("summary").textContent, /NFD 形式のファイル名 · 3 件/);
  assert.equal(folded.querySelectorAll("li").length, 3);
  const ext = document.querySelector('#project-sync-onboard-warnings li[data-code="external-package-ref"]');
  assert.ok(ext && !ext.closest("details"), "an external package reference is never folded away");
  assert.match(ext.textContent, /外のパッケージを参照しています.*Packages\/manifest\.json/);
  assert.match(ext.textContent, /対処方法/);
  const hand = document.querySelector('#project-sync-onboard-warnings li[data-code="handmade-package"]');
  assert.ok(hand && !hand.closest("details"), "a single handmade package is shown on its own");
  assert.equal(document.querySelectorAll('#project-sync-onboard-warnings li[data-code="nfd-name"]').length, 0);

  await a.click(actionIn(card("scene"), "open-in-folder"));
  await a.wait(() => a.count("projectSyncRevealPath") === 1, "for the reveal");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncRevealPath"), ["projectSyncRevealPath", real.path, SCENE]);
  assert.equal(planCalls(a).length, 1, "revealing does not re-plan");

  await a.click(actionIn(card("backup"), "add-ignore"));
  await a.wait(() => planCalls(a).length === 2 && !card("backup"), "for the ignore");
  await a.click(actionIn(card("scene"), "switch-to-copy"));
  await a.wait(() => document.querySelector("#project-sync-onboard-title").textContent.includes("コピーを作って取り込み"), "for copy mode");
  assert.deepEqual(planCalls(a)[2], ["projectSyncOnboardPlan", real.path, "TestWorld", false, { ...noChoices(), extra_ignore: [HANDOFF] }]);
  assert.ok(draftItem("add-ignore", HANDOFF), "the choices survive switching to copy");
  assert.equal(document.querySelector("#project-sync-onboard-dest").value, `${SANDBOX}\\TestWorld`);
  await a.click(actionIn(card("scene"), "add-lfs"));
  await a.wait(() => !document.querySelector("#project-sync-onboard-run").disabled, "for the unlocked copy");
  assert.equal(planCalls(a)[3][3], false, "copy mode stays after another fix");
  await a.click(document.querySelector("#project-sync-onboard-run"));
  await a.wait(() => a.count("projectSyncOnboardCopy") === 1, "for the copy");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardCopy"),
    ["projectSyncOnboardCopy", real.path, `${SANDBOX}\\TestWorld`, "TestWorld", { ...noChoices(), extra_ignore: [HANDOFF], extra_lfs: [SCENE] }]);
});

test("template fixes, re-check and the registration link; fixes wait while confirming and the chosen ones are run", async (t) => {
  const avatar = row("MyAvatar", SANDBOX, { onboard: "onboard" });
  const answer = deferred();
  const a = await mount(t, {
    projectSyncProjects: () => registry([avatar]),
    projectSyncOnboardPlan: (_path, name, _inPlace, choices) => {
      const c = choices ?? noChoices();
      const issues = [
        ...(c.append_gitignore_template ? [] : [issue("ignore", "warn", "gitignore-missing", {
          title: ".gitignore に Unity 用の除外がありません",
          actions: [{ kind: "append-gitignore-template", label: "雛形を足す", target: null, note: null }],
        })]),
        ...(c.append_gitattributes_template ? [] : [issue("attrs", "warn", "gitattributes-missing", {
          actions: [{ kind: "append-gitattributes-template", label: "LFS の雛形を足す", target: null, note: null }],
        })]),
        issue("server", "warn", "not-registered", {
          actions: [
            { kind: "open-registration", label: "登録の欄を開く", target: null, note: null },
            { kind: "recheck", label: "もう一度確かめる", target: null, note: null },
          ],
        }),
      ];
      return { mode: "onboard", server_url: SERVER, suggested_dest: "", plan: plan({ repo_name: name || "MyAvatar", issues }) };
    },
    projectSyncOnboardRun: () => done(avatar.path),
  });
  const section = document.createElement("section");
  section.className = "settings-section";
  section.innerHTML = '<header><h2 id="project-sync-register">サーバーに登録</h2></header><form><input type="text"></form>';
  document.body.appendChild(section);
  let scrolled = null;
  let focused = false;
  section.scrollIntoView = (options) => { scrolled = options; };
  section.querySelector("input").focus = () => { focused = true; };

  await a.wait(() => a.rowOf("MyAvatar"), "for the row");
  await a.click(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  await a.wait(() => card("ignore"), "for the plan");
  await a.click(actionIn(card("server"), "open-registration"));
  assert.equal(document.querySelector("#project-sync-onboard"), null, "the onboard modal closes before scrolling to registration");
  assert.equal(scrolled?.block, "start", "the registration section is scrolled into view");
  assert.ok(focused, "its first field takes the focus");

  await a.click(a.button(a.rowOf("MyAvatar"), "取り込む…"));
  await a.wait(() => card("ignore"), "for the plan to reopen");
  await a.click(actionIn(card("ignore"), "append-gitignore-template"));
  await a.wait(() => planCalls(a).length === 3 && !card("ignore"), "for the template re-plan");
  assert.deepEqual(planCalls(a)[2][4], { ...noChoices(), append_gitignore_template: true });
  assert.match(draftItem("append-gitignore-template", null).textContent, /\.gitignore に Unity 用の雛形を追加する/);
  await a.click(actionIn(card("server"), "recheck"));
  await a.wait(() => planCalls(a).length === 4, "for the re-check");
  assert.deepEqual(planCalls(a)[3], ["projectSyncOnboardPlan", avatar.path, "MyAvatar", false, { ...noChoices(), append_gitignore_template: true }]);

  // While the confirmation is open, no other fix can be chosen.
  a.window.confirm = () => answer.promise;
  await a.click(document.querySelector("#project-sync-onboard-run"));
  assert.ok(actionIn(card("attrs"), "append-gitattributes-template").disabled, "fixes wait while the confirmation is open");
  answer.resolve(true);
  await a.wait(() => a.count("projectSyncOnboardRun") === 1, "for the run");
  assert.deepEqual(a.calls.find((call) => call[0] === "projectSyncOnboardRun"),
    ["projectSyncOnboardRun", avatar.path, "MyAvatar", { ...noChoices(), append_gitignore_template: true }]);
  section.remove();
});

test("groupOnboardBlocks hoists shared prose and notes while keeping distinct fields per item", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const m = await server.ssrLoadModule("/src/projectSyncProjects.ts");
    const lfsAction = (target) => ({ kind: "add-lfs", label: "LFS で送る", target, note: "LFS は容量を使います" });
    const sharedTitle = "1 つのファイルが大きすぎます";
    const sharedDetail = "50 MB 超です";
    const groups = m.groupOnboardBlocks([
      issue("b1", "block", "too-large", {
        title: sharedTitle, detail: sharedDetail, guidance: "シーンは LFS で", path: "Assets/A.unity",
        actions: [lfsAction("Assets/A.unity"), { kind: "open-in-folder", label: "開く", target: "Assets/A.unity", note: "A 固有の補足" }],
      }),
      issue("b2", "block", "too-large", {
        title: sharedTitle, detail: sharedDetail, guidance: "控えなら除外", path: "ClaudeHandoff/B1.unity",
        actions: [lfsAction("ClaudeHandoff/B1.unity")],
      }),
      issue("b3", "block", "too-large", {
        title: sharedTitle, detail: sharedDetail, guidance: "控えなら除外", path: "ClaudeHandoff/B2.unity",
        actions: [lfsAction("ClaudeHandoff/B2.unity"), lfsAction("ClaudeHandoff/B2.unity")],
      }),
      issue("solo", "block", "missing-meta", {
        title: "meta がありません", detail: "meta 欠落", guidance: "Unity で開く",
        actions: [{ kind: "recheck", label: "再確認", target: null, note: "単独の補足" }],
      }),
    ]);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].code, "too-large");
    assert.equal(groups[0].sharedTitle, sharedTitle);
    assert.equal(groups[0].sharedDetail, sharedDetail);
    assert.equal(groups[0].sharedGuidance, null, "distinct guidance stays per item");
    assert.deepEqual(groups[0].sharedNotes, ["LFS で送る：LFS は容量を使います"]);
    assert.equal(groups[1].code, "missing-meta");
    assert.equal(groups[1].sharedTitle, null, "single-item group hoists nothing");
    assert.deepEqual(groups[1].sharedNotes, []);
  } finally {
    await server.close();
  }
});

test("same-code blocking issues dedupe shared copy, fold writes/ignored details, and hoist shared detail in folded groups", async (t) => {
  const real = row("TestWorld", ROOT, { onboard: "copy", in_place: true });
  const backupGuide = "控えならフォルダごと送らないのがおすすめです。";
  const sharedDetail = "50 MB を超えるファイルは LFS に入れないとサーバーが受け取りません。";
  const lfsNote = "LFS はサーバーの容量を使います。";
  const BACKUP_1 = "ClaudeHandoff/Backup_1/Scene.unity";
  const BACKUP_2 = "ClaudeHandoff/Backup_2/Scene.unity";
  const makeBlocks = (choices) => {
    const c = choices ?? noChoices();
    const list = [];
    if (!c.extra_lfs.includes(SCENE)) {
      list.push(issue("b-main", "block", "too-large", {
        title: "1 つのファイルが大きすぎます", detail: sharedDetail, guidance: "シーンは LFS で送ってください。",
        path: SCENE, size_bytes: 56 * MB,
        actions: [{ kind: "add-lfs", label: "LFS で送る", target: SCENE, note: lfsNote }],
      }));
    }
    if (!c.extra_ignore.includes(BACKUP_1)) {
      list.push(issue("b-bak1", "block", "too-large", {
        title: "1 つのファイルが大きすぎます", detail: sharedDetail, guidance: backupGuide,
        path: BACKUP_1, size_bytes: 54 * MB,
        actions: [
          { kind: "add-ignore", label: `${BACKUP_1} を送らない`, target: BACKUP_1, note: null },
          { kind: "add-lfs", label: "LFS で送る", target: BACKUP_1, note: lfsNote },
        ],
      }));
    }
    if (!c.extra_ignore.includes(BACKUP_2)) {
      list.push(issue("b-bak2", "block", "too-large", {
        title: "1 つのファイルが大きすぎます", detail: sharedDetail, guidance: backupGuide,
        path: BACKUP_2, size_bytes: 55 * MB,
        actions: [
          { kind: "add-ignore", label: `${BACKUP_2} を送らない`, target: BACKUP_2, note: null },
          { kind: "add-lfs", label: "LFS で送る", target: BACKUP_2, note: lfsNote },
        ],
      }));
    }
    return list;
  };
  const a = await mount(t, {
    projectSyncProjects: () => registry([real]),
    projectSyncOnboardPlan: (_path, name, inPlace, choices) => {
      const blocks = makeBlocks(choices);
      const issues = [
        ...blocks,
        ...[1, 2].map((n) => issue(`nfd-${n}`, "warn", "nfd-name", {
          title: "NFD", detail: "Mac の濁点形式です", guidance: "必要ならリネームしてください", path: `Assets/img${n}.png`, size_bytes: 1024,
        })),
      ];
      return {
        mode: inPlace ? "in-place" : "copy", server_url: SERVER, suggested_dest: `${SANDBOX}\\TestWorld`,
        plan: plan({
          folder_name: "TestWorld", repo_name: name || "TestWorld", can_run: blocks.length === 0, issues,
          writes: [".git/（新しく作ります）", ".gitignore"],
          ignored: [{ path: "Library/", kind: "unity" }],
        }),
      };
    },
  });
  await a.wait(() => a.rowOf("TestWorld"), "for the row");
  await a.click(a.button(a.rowOf("TestWorld"), "この場所で同期を始める…"));
  await a.wait(() => document.querySelector("#project-sync-onboard-issues"), "for grouped blocks");

  const blockGroup = document.querySelector('#project-sync-onboard-issues .project-sync-block-group[data-code="too-large"]');
  assert.ok(blockGroup);
  const blockTitle = blockGroup.querySelector(".project-sync-block-group-title");
  assert.ok(blockTitle);
  assert.equal(blockTitle.querySelector(".project-sync-issue-title").textContent, "1 つのファイルが大きすぎます");
  assert.equal(blockTitle.querySelector(".meta").textContent, "3 件");
  assert.doesNotMatch(blockTitle.textContent, /（3 件）/);
  const countMatches = (text, re) => (text.match(re) ?? []).length;
  assert.equal(countMatches(blockGroup.textContent, /1 つのファイルが大きすぎます/g), 1);
  assert.equal(countMatches(blockGroup.textContent, /50 MB を超えるファイルは LFS に入れないとサーバーが受け取りません。/g), 1);
  assert.equal(countMatches(blockGroup.textContent, /LFS はサーバーの容量を使います。/g), 1);
  // Adjacent identical backup guidance is rendered on b-bak1, omitted on b-bak2.
  assert.equal(countMatches(blockGroup.textContent, /控えならフォルダごと送らないのがおすすめです。/g), 1);
  assert.match(card("b-bak1").textContent, /対処方法/);
  assert.doesNotMatch(card("b-bak2").textContent, /対処方法/);

  // Removing b-bak1 makes b-bak2 the first backup row so it regains the backup guidance.
  await a.click(actionIn(card("b-bak1"), "add-ignore"));
  await a.wait(() => !card("b-bak1"), "for first backup removal");
  assert.match(card("b-bak2").textContent, /対処方法.*控えならフォルダごと送らないのがおすすめです/);

  // Unified top overview note replaces scattered parenthetical notes on headings and buttons.
  const note = document.querySelector("#project-sync-onboard-body .project-sync-onboard-note").textContent;
  assert.match(note, /確認中はファイルを書き換えません/);
  assert.match(note, /確認事項はそのままでも送信できます/);
  assert.equal(document.querySelector("#project-sync-onboard-draft h4").textContent, "初回送信で追加する設定");
  assert.equal(document.querySelector("#project-sync-onboard-warnings h4").textContent, "確認事項");
  assert.equal(document.querySelector("#project-sync-onboard-run").textContent, "この場所で始める");

  // Folded nfd-name shows shared detail once above list, not repeated per bullet.
  const nfdGroup = document.querySelector('#project-sync-onboard-warnings details[data-code="nfd-name"]');
  assert.ok(nfdGroup);
  assert.equal(countMatches(nfdGroup.textContent, /Mac の濁点形式です/g), 1);
  assert.equal(nfdGroup.querySelectorAll("li").length, 2);

  // Writes and ignored lists are folded into #project-sync-onboard-details by default.
  const details = document.querySelector("#project-sync-onboard-details");
  assert.ok(details);
  assert.equal(details.hasAttribute("open"), false);
  assert.equal(details.querySelector("summary").textContent, "詳細：このフォルダに書くもの 2 件・送らないもの 1 件");
  assert.match(details.textContent, /Library\/（Unity が作り直すもの）/);
});
