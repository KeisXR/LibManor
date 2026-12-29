import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

// SSR のみ。開発版の依存キャッシュを更新せず、ファイル監視や WebSocket も開始しない。
function createHistoryTestServer() {
  return createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
}

function setupDom(url = "http://127.0.0.1:1420/") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "Element", "Node", "HTMLInputElement", "HTMLTextAreaElement", "Event", "CustomEvent", "EventTarget", "FocusEvent", "MouseEvent", "KeyboardEvent"]) {
    if (window[name] !== undefined) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  window.document.hasFocus = () => true;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => "visible" });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("local history preview stub is off by default and refuses operations until enabled", async () => {
  const server = await createHistoryTestServer();
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    const { resetPreviewLocalHistory } = await server.ssrLoadModule("/src/preview/localHistory.ts");
    resetPreviewLocalHistory();

    const initial = await dispatch("local_history_status", {});
    assert.equal(initial.supported, true);
    assert.equal(initial.enabled, false, "off by default");

    await assert.rejects(dispatch("local_history_stores", {}), /オフ/);
    await assert.rejects(dispatch("local_history_capture", { projectPath: "C:\\tmp\\p" }), /オフ/);

    // Standalone recovery remains reachable even while normal local history is OFF.
    const recStatus = await dispatch("local_history_recovery_status", {});
    assert.equal(recStatus.supported, true);
    assert.deepEqual(await dispatch("local_history_recovery_stores", {}), {
      stores: [],
      unreadableStores: [],
    });

    const on = await dispatch("local_history_set_enabled", { enabled: true });
    assert.equal(on.enabled, true);
    await dispatch("update_settings", { patch: { localHistoryDefaultRoot: "D:\\History" } });
    assert.equal((await dispatch("local_history_status", {})).historyRoot, "D:\\History");
    assert.equal((await dispatch("local_history_preview_init", {})).historyRoot, "D:\\History");
    assert.equal((await dispatch("local_history_preview_init", { customRoot: "E:\\A" })).historyRoot, "E:\\A");
    await dispatch("update_settings", { patch: { localHistoryDefaultRoot: "" } });
    assert.equal((await dispatch("local_history_status", {})).historyRoot, initial.historyRoot);
    assert.deepEqual(await dispatch("local_history_stores", {}), {
      stores: [],
      unreadableStores: [],
    });

    const off = await dispatch("local_history_set_enabled", { enabled: false });
    assert.equal(off.enabled, false);
    await assert.rejects(dispatch("local_history_stores", {}), /オフ/);
  } finally {
    await server.close();
  }
});

test("Store history handoff scans on demand and copies only a confirmed store ID", async () => {
  const window = setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const calls = [];
  mockIPC((cmd, args) => {
    if (cmd === "local_history_status") return {
      supported: true, enabled: false, historyRoot: "D:\\Custom", standardHistoryRoot: "C:\\Store",
    };
    calls.push([cmd, args]);
    if (cmd === "local_history_github_candidates") return [
      { storeId: "one", displayName: "Avatar", projectPath: "D:\\Avatar", unavailable: null },
      { storeId: "two", displayName: "Other", projectPath: "D:\\Other", unavailable: "引き継ぎ済みです。" },
    ];
    if (cmd === "local_history_import_github") return 7;
    throw new Error(cmd);
  });
  try {
    const { LocalHistorySettings, useLocalHistorySettings } = await server.ssrLoadModule("/src/components/LocalHistorySettings.tsx");
    function Settings() {
      return createElement(LocalHistorySettings, { history: useLocalHistorySettings(assert.fail, () => {}) });
    }
    const row = () => document.getElementById("settings-unity-github-history");
    await act(async () => root.render(createElement(Settings)));
    assert.equal(row(), null);
    window.__LIBMANOR_DISTRIBUTION__ = "msstore";
    await act(async () => root.render(createElement(Settings)));
    assert.equal(calls.length, 0);
    await act(async () => row().querySelector("button").click());
    assert.ok(row().textContent.includes("C:\\Store"));
    assert.equal(row().querySelectorAll("button.primary").length, 1);
    const copy = () => act(async () => row().querySelector("button.primary").click());
    window.confirm = () => false;
    await copy();
    assert.equal(calls.length, 1);
    window.confirm = () => true;
    await copy();
    assert.deepEqual(calls[1], ["local_history_import_github", { storeId: "one" }]);
    assert.match(row().textContent, /7 件/);
    assert.equal(row().querySelector("button.primary"), null);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    delete window.__LIBMANOR_DISTRIBUTION__;
    delete window.__TAURI_INTERNALS__;
    await server.close();
  }
});

test("default backup folder is independent of the switch and only changes after a successful save", async () => {
  const window = setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const standardHistoryRoot = "C:\\Data\\local-history";
  const patches = [];
  let chosen = null;
  let error = "";
  mockIPC((cmd, args) => {
    if (cmd === "local_history_status") return {
      supported: true, enabled: false, historyRoot: standardHistoryRoot, standardHistoryRoot,
    };
    if (cmd === "plugin:dialog|open") return chosen;
    if (cmd === "update_settings") {
      patches.push(args.patch);
      if (args.patch.localHistoryDefaultRoot === "D:\\Missing") throw new Error("ドライブを確認してください");
      return args.patch;
    }
    throw new Error(cmd);
  });
  try {
    const { LocalHistorySettings, useLocalHistorySettings } = await server.ssrLoadModule("/src/components/LocalHistorySettings.tsx");
    const fail = (message) => { error = message; };
    function Settings() {
      const history = useLocalHistorySettings(fail, () => {});
      return createElement(LocalHistorySettings, { history });
    }
    await act(async () => root.render(createElement(Settings)));
    const row = document.getElementById("settings-unity-history-root");
    const button = (text) => [...row.querySelectorAll("button")].find((b) => b.textContent === text);
    const change = () => act(async () => button("既定の保存先を変更…").click());
    assert.ok(row.textContent.includes(standardHistoryRoot));
    await change();
    assert.deepEqual(patches, []);
    chosen = "D:\\Missing";
    await change();
    assert.match(error, /ドライブ/);
    assert.ok(row.textContent.includes(standardHistoryRoot));
    chosen = "E:\\履歴";
    await change();
    assert.ok(row.textContent.includes(chosen));
    await act(async () => button("標準に戻す").click());
    assert.ok(row.textContent.includes(standardHistoryRoot));
    assert.equal(button("標準に戻す"), undefined);
    assert.deepEqual(patches, [
      { localHistoryDefaultRoot: "D:\\Missing" },
      { localHistoryDefaultRoot: chosen },
      { localHistoryDefaultRoot: "" },
    ]);
    assert.equal(document.querySelector('input[aria-label="改変履歴"]').checked, false);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    delete window.__TAURI_INTERNALS__;
    await server.close();
  }
});

test("backup moves require selection, save first, and report each failure without replaying successful moves", async () => {
  const window = setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const calls = [];
  let rejectSave = false;
  let resume;
  const records = [
    ["A", "active", "C:\\Old\\a"], ["B", "paused", "D:\\Other\\b"],
    ["C", "active", "e:/New/c"], ["D", "needs_relink", "D:\\Other\\d"],
    ["E", "initializing", null],
  ].map(([trackingId, state, storePath]) => ({ trackingId, displayName: "Project" + trackingId, state, storePath }));
  mockIPC(async (cmd, args) => {
    if (cmd === "local_history_status") return {
      supported: true, enabled: true, historyRoot: "C:\\Old", standardHistoryRoot: "C:\\Old",
    };
    if (cmd === "plugin:dialog|open") return "E:\\New";
    if (cmd === "local_history_tracked_projects") return { projects: records };
    if (cmd === "update_settings") {
      calls.push(args.patch.localHistoryDefaultRoot);
      if (rejectSave) throw new Error("保存失敗");
      return args.patch;
    }
    if (cmd === "local_history_move_store") {
      calls.push([args.storePath, args.newParentDir]);
      if (resume !== null && args.storePath === records[1].storePath) throw new Error("Unity を閉じてください");
      if (resume === null) await new Promise((resolve) => { resume = resolve; });
      return { warning: "元のコピーが残っています" };
    }
    throw new Error(cmd);
  });
  try {
    const { useLocalHistorySettings } = await server.ssrLoadModule("/src/components/LocalHistorySettings.tsx");
    const { HistoryStorageSettings } = await server.ssrLoadModule("/src/components/localHistory/HistoryStorageSettings.tsx");
    function Settings() {
      return createElement(HistoryStorageSettings, { history: useLocalHistorySettings(assert.fail, () => {}) });
    }
    await act(async () => root.render(createElement(Settings)));
    const click = (label) => act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === label).click());
    const dialog = () => document.querySelector("dialog");
    await click("既定の保存先を変更…");
    assert.equal(dialog().querySelectorAll('input[type="checkbox"]').length, 2);
    assert.match(dialog().textContent, /ProjectB/);
    assert.doesNotMatch(dialog().textContent, /Project[CDE]/);
    await click("キャンセル");
    assert.deepEqual(calls, []);
    await click("既定の保存先を変更…");
    await click("すべて選択");
    rejectSave = true;
    await click("変更して 2 件を移動");
    assert.deepEqual(calls, ["E:\\New"]);
    assert.match(dialog().textContent, /保存失敗/);
    rejectSave = false;
    await click("選択を解除");
    await click("既定のみ変更");
    assert.equal(dialog(), null);
    assert.deepEqual(calls, ["E:\\New", "E:\\New"]);
    await click("既存の履歴をまとめて移動…");
    await click("すべて選択");
    await click("2 件を移動");
    assert.deepEqual(calls.slice(2), [["C:\\Old\\a", "E:\\New"], ["D:\\Other\\b", "E:\\New"]]);
    assert.match(dialog().textContent, /2 件中 1 件/);
    assert.match(dialog().textContent, /ProjectB を移動できませんでした/);
    assert.match(dialog().textContent, /元のコピーが残っています/);
    await click("閉じる");
    resume = null;
    await click("標準に戻す");
    await click("すべて選択");
    await click("変更して 2 件を移動");
    await click("この項目の後で停止");
    await act(async () => resume());
    assert.deepEqual(calls.slice(4), ["", ["D:\\Other\\b", "C:\\Old"]]);
    assert.match(dialog().textContent, /残り 1 件/);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    delete window.__TAURI_INTERNALS__;
    await server.close();
  }
});

test("sidebar shows ローカル履歴 only when enabled and redirects when turned back off", async () => {
  const window = setupDom();
  const server = await createHistoryTestServer();
  let root;
  try {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { resetPreviewLocalHistory } = await server.ssrLoadModule("/src/preview/localHistory.ts");
    resetPreviewLocalHistory();
    await server.ssrLoadModule("/src/preview/api.ts");
    await server.ssrLoadModule("/package.json");
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");

    const wait = async (check, what = "") => {
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await act(delay);
      }
      assert.fail(`DOM did not settle ${what}: ${document.body.textContent.slice(0, 400)}`);
    };
    const route = async (hash) =>
      act(async () => {
        location.hash = hash;
        window.dispatchEvent(new window.Event("hashchange"));
        await delay();
      });
    const click = async (node) => {
      assert.ok(node, "click target exists");
      await act(async () => {
        node.dispatchEvent(new window.Event("click", { bubbles: true }));
        await delay();
      });
    };

    const navLink = () => document.querySelector('#main-sidebar-nav a[href="#/local-history"]');

    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(App)));
    await wait(() => document.querySelector('#main-sidebar-nav a[href="#/projects"]'), "for sidebar");
    await act(delay);
    assert.equal(navLink(), null, "hidden while off");

    await route("#/local-history");
    await wait(() => location.hash === "#/", "fallback to home when off");

    await route("#/settings");
    await wait(() => document.querySelector('input[aria-label="改変履歴"]:not([disabled])'), "for switch");
    const toggle = document.querySelector('input[aria-label="改変履歴"]');
    assert.equal(toggle.checked, false);

    toggle.checked = true;
    await click(toggle);
    await wait(() => navLink() !== null, "sidebar item appears when enabled");

    await route("#/local-history");
    await wait(() => document.body.textContent.includes("プロジェクト別の改変履歴"), "local history page renders project-first view");
    await click([...document.querySelectorAll('a[href="#/settings"]')].find((a) => a.textContent === "バックアップ先の変更・一括移動"));
    assert.equal(location.hash, "#/settings");
    // linkedom の URL はブラウザと違い、hash を書き換えても hashchange を送らない。
    await route(location.hash);
    const storage = () => document.querySelector('#settings-unity:not([hidden]) #settings-unity-history-root');
    await wait(storage, "history link selects Unity");
    assert.ok(storage().textContent.includes("既存の履歴をまとめて移動…"));
    await click(document.querySelector('button[data-target="settings-library"]'));
    const library = document.querySelector('#settings-library:not([hidden])');
    assert.ok(library);
    assert.ok(!library.textContent.includes("既定の保存先を変更…"));
    await click(library.querySelector('#settings-library-folder a[href="#/settings"]'));
    await wait(storage, "library shortcut selects Unity");

    // Disable again -> sidebar item disappears and hash leaves local-history.
    await wait(() => document.querySelector('input[aria-label="改変履歴"]:not([disabled])'), "for switch off");
    const again = document.querySelector('input[aria-label="改変履歴"]');
    assert.equal(again.checked, true);
    again.checked = false;
    await click(again);
    await wait(() => navLink() === null, "sidebar item hides on rollback");
  } finally {
    if (root) {
      const { act } = await import("react");
      await act(async () => root.unmount());
    }
    await server.close();
  }
});

test("LibManor 2.1.0 app search indexes ローカル履歴 and standalone recovery applies LibManor branding and context menu", async () => {
  const window = setupDom("http://127.0.0.1:1420/?localHistoryRecovery=1");
  window.innerWidth = 1024;
  window.innerHeight = 768;
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });
  const icon = document.createElement("link");
  icon.rel = "icon";
  icon.href = "/vrclibman.svg";
  document.head.appendChild(icon);

  let blocked = false;
  let registered = false;
  let retries = 0;
  const invoked = [];
  mockIPC(
    (cmd, args) => {
      invoked.push({ cmd, args });
      if (cmd === "plugin:app|name") return "LibManor";
      if (cmd === "local_history_recovery_status") {
        return {
          supported: true,
          standaloneMode: true,
          registryError: "追跡設定を確認できません。",
          dbError: "database disk image is malformed",
          historyRoot: "C:\\Temp\\local-history",
        };
      }
      if (cmd === "local_history_recovery_stores") {
        return {
          stores: [
            {
              storeId: "store-1",
              projectId: "proj-1",
              displayName: "DemoAvatar",
              storePath: "C:\\Temp\\local-history\\demo",
              livePoints: 1,
              generation: 1,
              catalogOid: "abc",
            },
          ],
          unreadableStores: [],
        };
      }
      if (cmd === "local_history_restore_targets") {
        return [{ exportId: "recovered", destination: "D:\\Recovered", editorVersion: blocked ? null : "2022.3.22f1",
          registrationFailed: !registered, blockedReason: blocked ? "ProjectVersion.txt が必要です" : null, missingPackages: ["com.b 1.2.0"] }];
      }
      if (cmd === "local_history_retry_registration") {
        if (++retries === 1) {
          blocked = true;
          throw new Error("ProjectVersion.txt が必要です");
        }
        registered = true;
        return;
      }
      if (cmd === "local_history_recovery_points") {
        return {
          points: [
            {
              pointId: "1111222233334444",
              generation: 1,
              capturedAt: "2026-12-22T00:00:00Z",
              reason: "manual",
              status: "unverified",
            },
          ],
          incompleteExports: [],
        };
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const server = await createHistoryTestServer();
  try {
    const { APP_SEARCH_ENTRIES, filterAppEntries } = await server.ssrLoadModule("/src/appSearchIndex.ts");
    const hits = filterAppEntries(APP_SEARCH_ENTRIES, "ローカル履歴");
    assert.ok(filterAppEntries(APP_SEARCH_ENTRIES, "既定のバックアップ先")
      .some((entry) => entry.target === "settings-unity-history-root" && entry.path.at(-1) === "Unity"));
    assert.ok(
      hits.some((entry) => entry.target === "settings-unity-local-history"),
      "LibManor 2.1.0 search finds settings-unity-local-history",
    );

    const { act } = await import("react");
    await server.ssrLoadModule("@tauri-apps/api/event");
    await act(async () => {
      await server.ssrLoadModule("/src/main.tsx");
      for (let i = 0; i < 60; i++) {
        if (document.querySelector(".local-history-recovery-standalone") && document.querySelector(".project-sync-row")) {
          break;
        }
        await delay();
      }
    });

    assert.equal(document.documentElement.dataset.product, "libmanor");
    assert.equal(document.title, "LibManor 履歴の独立復旧");
    assert.equal(icon.href, "/libmanor.svg");
    assert.ok(document.body.textContent.includes("LibManor 履歴の独立復旧モード"));
    assert.ok(document.body.textContent.includes("追跡設定を確認できません"));
    assert.ok(document.body.textContent.includes("元のプロジェクトを指定して保護"));
    assert.ok(document.body.textContent.includes("限定救出の親フォルダを選択"));
    assert.ok(document.body.textContent.includes("ファイル救出済み・VPM 取得待ち"));
    const action = (label) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(label));
    await act(async () => action("復元先を再確認して登録").click());
    assert.ok(action("復元先を再検査"));
    assert.equal(document.body.textContent.split("ProjectVersion.txt が必要です").length - 1, 1);
    assert.ok(!action("復元先を再確認して登録"));
    blocked = false;
    await act(async () => action("復元先を再検査").click());
    assert.ok(!document.body.textContent.includes("ProjectVersion.txt が必要です"));
    await act(async () => action("復元先を再確認して登録").click());
    assert.ok(document.body.textContent.includes("独立復旧中は通信しません"));
    assert.ok(!invoked.some((entry) => entry.cmd === "local_history_restore_dependencies"));
    assert.ok(document.body.textContent.includes("com.b 1.2.0"));
    assert.equal(
      invoked.some((entry) => ["library_stats", "get_settings", "setup_status"].includes(entry.cmd)),
      false,
      "standalone recovery must not invoke main DB commands",
    );

    // LibManor 2.1.0 common right-click context menu opens on saved point rows
    const row = document.querySelector(".project-sync-row");
    assert.ok(row, "renders saved point row");
    await act(async () => {
      const evt = new window.Event("contextmenu", { bubbles: true, cancelable: true });
      evt.clientX = 120;
      evt.clientY = 140;
      row.dispatchEvent(evt);
      await delay();
    });
    const menuEl = document.querySelector(".context-menu");
    assert.ok(menuEl, "context menu opens on point row");
    assert.ok(menuEl.textContent.includes("この時点を検証"));
    assert.ok(menuEl.textContent.includes("別フォルダへの復元を計画"));
  } finally {
    clearMocks();
    delete globalThis.window?.__TAURI_INTERNALS__;
    delete globalThis.window?.__TAURI_EVENT_PLUGIN_INTERNALS__;
    delete globalThis.__TAURI_INTERNALS__;
    delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
    await server.close();
  }
});

test("T01 stage-local-history-git stages and verifies 6 files and rejects missing DLL", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { REQUIRED_FILES, stageMinimalGit, verifyMinimalGit } = await import(
    "../scripts/stage-local-history-git.mjs"
  );
  const work = mkdtempSync(join(tmpdir(), "t01-stage-test-"));
  try {
    const src = join(work, "src");
    const dst = join(work, "dst");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(src, { recursive: true });
    for (const f of REQUIRED_FILES) {
      writeFileSync(join(src, f), `dummy-${f}`);
    }
    const manifest = stageMinimalGit({ sourceDir: src, destDir: dst });
    assert.equal(manifest.files.length, 6);
    assert.equal(verifyMinimalGit(dst).files.length, 6);

    // Tampering one DLL must fail verification.
    writeFileSync(join(dst, "zlib1.dll"), "tampered");
    assert.throws(() => verifyMinimalGit(dst), /SHA-256/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("LocalHistoryTimeline renders first-time opt-in preview, R13 unresolved import alert, and L05 restore plan", async () => {
  const window = setupDom();
  window.innerWidth = 1024;
  window.innerHeight = 768;
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });

  const oldStore = "C:\\Temp\\local-history\\proj_original";
  const rescueCalls = [];
  const repairCalls = [];
  let registered = false;
  let initial = "needs_relink";
  let finishCheck;
  let extension = new Promise((resolve) => { finishCheck = resolve; });
  let listed = true;
  let validVersion = false;
  mockIPC(
    (cmd, args) => {
      if (cmd === "local_history_start_project") return {
        project: { state: initial },
        capture: { published: initial !== "initializing", publishStatus: initial === "initializing" ? "uncertain" : "published", storePath: "C:\\Temp\\local-history\\proj_a" },
      };
      if (cmd === "local_history_retry_registration") {
        assert.equal(args.exportId, "exp_1");
        assert.equal(args.storePath, oldStore);
        registered = true;
        return;
      }
      if (cmd === "local_history_restore_targets") {
        if (args.storePath === "D:/Another") return [];
        if (args.storePath === oldStore) return rescueCalls.length >= 3
          ? [{ exportId: "exp_1", destination: "D:\\Restore\\Out", registrationFailed: !registered, editorVersion: "2022.3.22f1" }] : [];
        const other = { exportId: "other", destination: "D:\\Restore\\Other", editorVersion: null, blockedReason: "別の対象のエラー" };
        if (!listed) return [other];
        return [{ exportId: "resumed", blockedReason: validVersion ? null : "ProjectVersion.txt が必要です", editorVersion: validVersion ? "2022.3.22f1" : null, destination: "D:\\Restore\\Previous" }, other];
      }
      if (cmd === "local_history_set_project_state") throw new Error("追跡設定の変更に失敗しました");
      if (cmd === "local_history_restore_dependencies") {
        if (args.exportId === "resumed") {
          listed = false;
          validVersion = false;
          throw new Error("版情報を読み取れませんでした");
        }
        repairCalls.push(args);
        if (args.confirmed && repairCalls.length === 2) throw new Error("接続エラー");
        return ["com.example.test 1.0.0"];
      }
      if (cmd === "local_history_export") { rescueCalls.push(args); return {}; }
      if (cmd === "local_history_describe") {
        rescueCalls.push(args);
        return { pointId: args.pointId, available: true, capturedAt: "2025-04-01T10:00:00Z", generation: 17 };
      }
      if (cmd === "local_history_unity_extension") {
        if (!extension) throw new Error("check unavailable");
        return extension;
      }
      if (cmd === "plugin:dialog|open") return "E:\\AvatarBackup";
      if (cmd === "local_history_preview_init") {
        return {
          projectPath: "D:\\Projects\\AvatarA",
          displayName: "AvatarA",
          targetFolders: ["Assets", "Packages", "ProjectSettings"],
          excludedItems: ["Library", "Temp", "Logs"],
          historyRoot: args.customRoot ?? "C:\\Temp\\local-history",
          estimatedBytes: 10 * 1024 * 1024,
          estimatedFiles: 42,
          destinationFreeBytes: 50 * 1024 * 1024 * 1024,
          unityRunning: false,
          hasGitDir: false,
          projectSyncConflict: null,
          unexpandedLfsError: null,
          existingStorePath: null,
          nonGuaranteedPaths: ["LibManor の「Unity で開く」ボタンからの直接起動"],
        };
      }
      if (cmd === "local_history_points") {
        return {
          storePath: "C:\\Temp\\local-history\\proj_a",
          points: [
            {
              pointId: "aaaa1111bbbb2222",
              opId: "op1",
              protected: false,
              available: true,
              status: "verified",
              reason: "before_import",
              capturedAt: "2026-12-22T01:00:00Z",
              generation: 2,
            },
          ],
          incompleteExports: [],
          recoveredPublished: 0,
          recoveredHeld: 0,
        };
      }
      if (cmd === "local_history_plan_export") {
        rescueCalls.push(args);
        return {
          exportId: "exp_1",
          storePath: oldStore,
          workspaceDependencyStatus: "ok",
          workspaceDependencyNotes: ["現在は一致"],
          pointId: "aaaa1111bbbb2222",
          destination: "D:\\Restore\\Out",
          requiredBytes: 1024 * 1024,
          missingCount: 0,
          restoreScope: "プロジェクト全体（Assets・Packages・ProjectSettings）",
          excludedItems: ["Library", "Temp"],
          destinationFreeBytes: 20 * 1024 * 1024 * 1024,
          workspaceDiffAvailable: true,
          workspaceDiff: [{ path: "Assets/avatar.mat", change: "changed" }],
          dependencyStatus: "missing",
          dependencyNotes: ["VPM マニフェスト記載パッケージのうち 1 件が見当たりません。"],
        };
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const server = await createHistoryTestServer();
  let root;
  try {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { LocalHistoryTimeline } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");

    root = createRoot(document.getElementById("root"));
    // 1. Untracked project shows explicit first-time confirmation card (NOT auto-recorded).
    await act(async () =>
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(LocalHistoryTimeline, {
            projectName: "AvatarA",
            projectPath: "D:\\Projects\\AvatarA",
            storePath: null,
            trackedRecord: null,
            onStoresChanged: () => {},
          }),
        ),
      ),
    );
    for (let i = 0; i < 40 && !document.body.textContent.includes("この PC で履歴を残す"); i++) {
      await act(delay);
    }
    assert.ok(document.body.textContent.includes("この PC で履歴を残す"));
    assert.ok(document.body.textContent.includes("導入前保存の保証範囲外となる操作について"));
    assert.ok(document.body.textContent.includes("バックアップ先を変更…"));
    const locationButton = (label) => [...document.querySelectorAll("button")].find((button) => button.textContent === label);
    assert.equal(locationButton("既定に戻す"), undefined);
    await act(async () => locationButton("バックアップ先を変更…").click());
    assert.ok(document.body.textContent.includes("このプロジェクトのバックアップ先　E:\\AvatarBackup"));
    await act(async () => locationButton("既定に戻す").click());
    assert.ok(document.body.textContent.includes("既定のバックアップ先　C:\\Temp\\local-history"));
    assert.equal(locationButton("既定に戻す"), undefined);

    const startButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent.includes("この PC で履歴を残す"));
    assert.ok(startButton().disabled);
    assert.match(document.body.textContent, /Unity 拡張を確認中/);
    await act(async () => finishCheck({ enabled: true, status: "missing", version: null, bundledVersion: "2.2.0" }));
    assert.ok(!startButton().disabled);
    const checkAgain = () => act(async () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "拡張を再確認").click());
    assert.match(document.body.textContent, /Unity 拡張は未導入/);
    assert.match(document.body.textContent, /このままでも開始できます/);
    assert.match(document.body.textContent, /アバターの自動撮影/);
    extension = null;
    await checkAgain();
    assert.match(document.body.textContent, /導入状況を確認できません/);
    extension = { enabled: false, status: "current", supportsHistory: true, supportsVisuals: true, version: "2.2.0", bundledVersion: "2.2.0" };
    await checkAgain();
    assert.match(document.body.textContent, /Unity 連携オフ/);
    assert.match(document.body.textContent, /Unity 拡張 2.2.0 を導入済み/);
    extension = { ...extension, enabled: true, supportsVisuals: false };
    await checkAgain();
    assert.match(document.body.textContent, /2.2.0 は自動撮影に未対応/);
    assert.match(document.body.textContent, /パッケージ全体を適用/);
    assert.equal(startButton().disabled, false);
    extension = { ...extension, supportsHistory: false };
    await checkAgain();
    assert.match(document.body.textContent, /履歴連携を確認できません/);
    extension = { ...extension, status: "newer", version: "2.10.0" };
    await checkAgain();
    assert.match(document.body.textContent, /本体の更新を確認/);
    extension = { ...extension, status: "older", version: "2.1.0" };
    await checkAgain();
    assert.match(document.body.textContent, /古いバージョンです · 導入済み 2\.1\.0 \/ 同梱版 2\.2\.0/);
    assert.match(document.body.textContent, /拡張の更新手順を見る/);
    const start = () => act(async () => startButton().click());
    await start();
    assert.ok(!document.body.textContent.includes("自動記録を開始しました"));
    assert.ok(document.body.textContent.includes("初回の履歴は保存しました。自動記録は保留中です"));
    initial = "initializing";
    await start();
    assert.ok(document.body.textContent.includes("結果が確定しませんでした"));
    initial = "active";
    await start();
    assert.ok(document.body.textContent.includes("自動記録を開始しました"));

    // 2. Active project with R13 unresolved import shows rescue alert & separates file restorability from VPM deps.
    const renderTracked = (otherStore = false) => act(async () =>
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(LocalHistoryTimeline, {
            projectName: "AvatarA",
            projectPath: "D:\\Projects\\AvatarA",
            storePath: "C:\\Temp\\local-history\\proj_a",
            trackedRecord: {
              trackingId: "proj_a",
              projectPath: "D:\\Projects\\AvatarA",
              displayName: "AvatarA",
              fingerprint: { productGuid: "g1", dirFileId: "f1" },
              storePath: "C:\\Temp\\local-history\\proj_a",
              customHistoryRoot: null,
              state: "active",
              pendingOpId: null,
              needsRelinkReason: null,
              unityWasRunning: false,
              lastCapturedAt: "2026-12-22T01:00:00Z",
              lastReason: "before_import",
              lastError: null,
            },
            unresolvedImports: [
              ...(otherStore ? [{ importId: "another", storePath: "D:/Another", packageNames: [], beforePointId: "test" }] : []),
              {
                importId: "imp_r13_1",
                projectPath: "D:\\Projects\\AvatarA",
                trackingId: "proj_a",
                storePath: oldStore,
                beforePointId: "aaaa1111bbbb2222",
                packageNames: ["Outfit.unitypackage"],
                phase: "started",
                updatedAt: "2026-12-22T01:01:00Z",
                acknowledged: false,
              },
            ],
          }),
        ),
      ),
    );
    await renderTracked();
    for (let i = 0; i < 40 && !document.body.textContent.includes("導入前の時点を別フォルダへ救出…"); i++) {
      await act(delay);
    }
    assert.ok(document.body.textContent.includes("記録中"));
    assert.ok(document.body.textContent.includes("パッケージ導入の完了を確認できませんでした"));
    assert.ok(document.body.textContent.includes("要確認"));
    const headerMenuBtn = () => document.querySelector('button[aria-label="改変履歴の管理メニュー"]');
    assert.ok(headerMenuBtn());
    await act(async () => headerMenuBtn().click());
    assert.ok(document.body.textContent.includes("一時停止"));
    assert.ok(document.body.textContent.includes("管理を解除"));
    await act(async () => headerMenuBtn().click());
    assert.ok(document.body.textContent.includes("Outfit.unitypackage"));
    assert.ok(document.body.textContent.includes("D:\\Restore\\Previous"));
    const button = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(text));
    assert.doesNotMatch(document.body.textContent, /このままでも開始できます/);
    assert.match(document.body.textContent, /古いバージョンです/);
    await act(async () => button("この案内を閉じる").click());
    assert.doesNotMatch(document.body.textContent, /古いバージョンです/);
    assert.ok(document.body.textContent.includes("ProjectVersion.txt が必要です"));
    assert.ok(!button("不足パッケージを確認して取得"));
    validVersion = true;
    await act(async () => button("復元先を再検査").click());
    assert.ok(button("不足パッケージを確認して取得"));
    await act(async () => headerMenuBtn().click());
    await act(async () => button("一時停止").click());
    await act(async () => button("不足パッケージを確認して取得").click());
    assert.ok(document.body.textContent.includes("D:\\Restore\\Previous"));
    assert.ok(document.body.textContent.includes("D:\\Restore\\Other"));
    assert.ok(document.body.textContent.includes("版情報を読み取れませんでした"));
    await act(async () => button("復元先を再検査").click());
    assert.ok(document.body.textContent.includes("版情報を読み取れませんでした"));
    for (const extra of [true, false]) {
      await renderTracked(extra);
      assert.ok(document.body.textContent.includes("D:\\Restore\\Previous"));
      assert.ok(document.body.textContent.includes("版情報を読み取れませんでした"));
      assert.ok(!button("不足パッケージを確認して取得"));
    }
    listed = true;
    assert.ok(!button("不足パッケージを確認して取得"));
    validVersion = true;
    await act(async () => button("復元先を再検査").click());
    assert.ok(!document.body.textContent.includes("版情報を読み取れませんでした"));
    assert.ok(document.body.textContent.includes("別の対象のエラー"));
    assert.ok(document.body.textContent.includes("追跡設定の変更に失敗しました"));
    assert.ok(button("不足パッケージを確認して取得"));
    await act(async () => button("導入前の時点を別フォルダへ救出").click());
    assert.ok(document.body.textContent.includes("世代 17"));
    assert.ok(document.body.textContent.includes(oldStore));
    const input = document.querySelector('[aria-label="復元先フォルダパス"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, "D:\\Restore\\Out");
      const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
      input[propsKey].onChange({ target: input, currentTarget: input });
    });
    await act(async () => button("復元計画を確認").click());
    assert.deepEqual(rescueCalls.map((c) => c.storePath), [oldStore, oldStore]);
    assert.ok(rescueCalls.every((c) => c.pointId === "aaaa1111bbbb2222"));
    assert.ok(document.body.textContent.includes("現在は一致"));
    assert.ok(document.body.textContent.includes("不足またはバージョン違いあり"));
    await act(async () => button("この内容で別フォルダへ復元").click());
    assert.equal(rescueCalls[2].storePath, oldStore);
    assert.equal(repairCalls.length, 0);
    assert.ok(document.body.textContent.includes("VPM 取得先の記録に失敗"));
    await act(async () => button("復元先を再確認して登録").click());
    assert.ok(registered);
    const repair = () => act(async () => button("不足パッケージを確認して取得").click());
    await repair();
    assert.ok(document.body.textContent.includes("接続エラー"));
    await repair();
    assert.deepEqual(repairCalls.map((c) => c.confirmed), [null, ["com.example.test 1.0.0"], null, ["com.example.test 1.0.0"]]);
    assert.ok(repairCalls.every((c) => c.exportId === "exp_1" && c.editorVersion === "2022.3.22f1"));
    assert.ok(document.body.textContent.includes("復元先に追加しました"));
    assert.ok(document.body.textContent.includes("Previous"));
  } finally {
    if (root) {
      const { act } = await import("react");
      await act(async () => root.unmount());
    }
    clearMocks();
    delete globalThis.window?.__TAURI_INTERNALS__;
    delete globalThis.window?.__TAURI_EVENT_PLUGIN_INTERNALS__;
    delete globalThis.__TAURI_INTERNALS__;
    delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
    await server.close();
  }
});

test("history renders a verified point before the last reply, updates same-store captures and folds paths", async () => {
  const window = setupDom();
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });
  const server = await createHistoryTestServer();
  let root;
  const { createElement, act } = await import("react");
  try {
    const { createRoot } = await import("react-dom/client");
    const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { LocalHistoryTimeline } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const point = (generation, status = "unverified") => ({
      generation, pointId: "id" + generation, status, protected: false,
      reason: generation === 2 ? "unsaved_material" : "manual", capturedAt: "2026-12-22T01:00:00Z",
    });
    let finish;
    let reads = 0;
    api.localHistoryPoints = async (_, verify, update) => {
      if (!verify) return { points: ++reads === 1 ? [point(2), point(1)] : [point(3), point(2), point(1)], incompleteExports: [] };
      update([1, 2, point(2, "verified")]);
      return new Promise((resolve) => { finish = () => resolve({ points: [point(2, "verified"), point(1, "missing")], incompleteExports: [] }); });
    };
    api.localHistoryUnityExtension = async () => ({
      enabled: true, status: "current", supportsHistory: true, supportsVisuals: false,
      version: "2.2.0", bundledVersion: "2.2.0",
    });
    api.localHistoryDiff = async (_, from, to) => ({
      migration: {
        fromVersion: "2022.3.22f1", toVersion: "6000.0.67f1", packageFiles: 340, settingsFiles: 3,
        assetFiles: 1, updates: ["VRChat SDK　3.10.7 → 3.11.0-beta.3"], details: ["パッケージ変更の詳細"],
      },
      highlights: ["マテリアルを変更　Coat（_Color）", from + "→" + to],
      products: [{boothId: "42", title: "Test Outfit", change: "added", matched: 112, link: { kind: "asset" }}],
      entries: [{ path: "Assets/Coat.mat", change: "changed" }],
    });
    root = createRoot(document.getElementById("root"));
    const render = (lastCapturedAt) => act(async () => root.render(createElement(ContextMenuProvider, null,
      createElement(LocalHistoryTimeline, {
        projectName: "Sample", projectPath: "D:/Sample", storePath: "D:/Store",
        trackedRecord: { trackingId: "sample", state: "active", lastCapturedAt, storePath: "D:/Store" },
      }))));
    await render("2026-12-22T01:00:00Z");
    assert.match(document.body.textContent, /2.2.0 は自動撮影に未対応/);
    assert.match(document.body.textContent, /Unity 6 へ移行　2022.3.22f1 → 6000.0.67f1/);
    assert.match(document.body.textContent, /VRChat SDK　3.10.7 → 3.11.0-beta.3/);
    assert.match(document.body.textContent, /Assets の変更　1 ファイル/);
    assert.match(document.body.textContent, /パッケージ 340 件・プロジェクト設定 3 件/);
    assert.match(document.body.textContent, /未保存のマテリアル/);
    assert.match(document.body.textContent, /シーンや Prefab は最後に保存した状態/);
    assert.match(document.body.textContent, /マテリアルを変更　Coat（_Color）/);
    assert.equal(document.querySelector('a[href="#/assets/item/42"]')?.textContent, "Test Outfit");
    assert.match(document.body.textContent, /112 ファイルの GUID が一致/);
    assert.equal(document.querySelector("details summary")?.parentElement.hasAttribute("open"), false);
    const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
    let protectedPoint;
    api.localHistoryProtect = async (store, id, value) => {
      protectedPoint = [store, id, value];
      return { protected: value };
    };
    await act(async () => button("移行前の履歴を保護").click());
    assert.deepEqual(protectedPoint, ["D:/Store", "id1", true]);
    assert.match(document.body.textContent, /移行前の履歴は保護済み/);
    let analyses = 0;
    const mib = 1024 * 1024;
    let finishProjectSize;
    api.localHistoryProjectSize = () => new Promise((resolve) => { finishProjectSize = resolve; });
    api.localHistoryFolderSize = async () => ({
      largeFileBytes: 10 * mib, smallFilesAndVersionsBytes: 2 * mib, managementBytes: mib,
    });
    api.localHistoryReachability = async () => {
      analyses++;
      return {
        livePointCount: 2, deadPointCount: 1, totalCasBytes: 10 * mib,
        liveReferencedBytes: 9 * mib, sharedLiveBytes: 8 * mib, protectedReferencedBytes: 7 * mib,
        deadOnlyReclaimableBytes: mib,
      };
    };
    await act(async () => button("保存先・容量・設定").click());
    assert.ok(document.querySelector('section[aria-label="バックアップ先"]').textContent.includes("D:/Store"));
    const capacity = document.querySelector('section[aria-label="履歴の使用容量"]');
    assert.equal(capacity.querySelector(".capacity-history dd").textContent, "13.0 MiB");
    assert.equal(capacity.querySelector(".capacity-project dd").textContent, "集計中…");
    assert.equal(capacity.querySelector(".history-capacity-bar"), null);
    await act(async () => finishProjectSize(52 * mib));
    assert.equal(capacity.querySelector(".capacity-project dd").textContent, "52.0 MiB");
    assert.equal(capacity.querySelector(".capacity-history dd").textContent, "13.0 MiB");
    const segments = capacity.querySelectorAll(".history-capacity-bar span");
    assert.equal(segments.length, 2);
    assert.equal(+segments[0].style.flexGrow / +segments[1].style.flexGrow, 4);
    assert.equal(capacity.querySelector("details").hasAttribute("open"), false);
    capacity.querySelector("details").setAttribute("open", "");
    assert.match(capacity.textContent, /ディスクの空き容量は増えません/);
    assert.equal(analyses, 0);
    await act(async () => button("大きなファイルの共有状況を調べる").click());
    assert.equal(analyses, 1);
    assert.match(capacity.textContent, /複数の履歴で使う分8.0 MiB/);
    assert.match(capacity.textContent, /保護した履歴で使う分7.0 MiB/);
    assert.match(capacity.textContent, /どの履歴も使っていないデータが 1.0 MiB/);
    assert.doesNotMatch(capacity.textContent, /論理削除|実体|参照|回収候補/);
    await act(async () => button("保存先・容量・設定").click());
    assert.equal(capacity.isConnected, false);
    api.localHistoryProjectSize = async () => null;
    api.localHistoryFolderSize = async () => ({
      largeFileBytes: 0, smallFilesAndVersionsBytes: 400, managementBytes: 150,
    });
    await act(async () => button("保存先・容量・設定").click());
    assert.equal(document.querySelector(".capacity-history dd").textContent, "550 B");
    assert.equal(document.querySelector(".capacity-project dd").textContent, "確認できません");
    assert.equal(document.querySelector(".history-capacity-bar"), null);
    assert.equal(button("大きなファイルの共有状況を調べる"), undefined);
    await act(async () => document.querySelector('button[aria-label="改変履歴の管理メニュー"]').click());
    const verify = button("全時点を検証");
    await act(async () => verify.click());
    assert.equal(document.querySelector('section[aria-label="履歴の使用容量"]'), null);
    assert.match(document.body.textContent, /1 \/ 2/);
    assert.match(document.body.textContent, /復元可/);
    assert.match(document.body.textContent, /未検証/);
    assert.equal(document.querySelector('[role="progressbar"]').getAttribute("aria-valuenow"), "50");
    await act(async () => finish());
    assert.match(document.body.textContent, /破損・不足 1 件/);
    assert.equal(document.querySelector('[role="progressbar"]'), null);
    await render("2026-12-22T01:01:00Z");
    assert.match(document.body.textContent, /id2→id3/);
    assert.equal(reads, 2);
    api.localHistoryCapture = async () => ({
      published: true, publishStatus: "published_pending_post_process", storePath: "D:/Store",
      message: "移行前の保護を確認できません。「移行前の履歴を保護」を選んでください。",
    });
    await act(async () => button("今の状態を残す").click());
    assert.match(document.body.textContent, /後処理が残っています。移行前の保護を確認できません/);
    await act(async () => root.render(null));
    let resolve;
    api.localHistoryPoints = () => new Promise((done) => { resolve = done; });
    await render("2026-12-22T01:01:00Z");
    assert.match(document.body.textContent, /前回の一覧を表示中/);
    assert.match(document.body.textContent, /id3/);
    assert.doesNotMatch(document.body.textContent, /復元可/);
    assert.ok(button("別フォルダへ復元…").disabled);
    await act(async () => resolve({
      points: [point(4)], incompleteExports: [], protectionWarning: "移行前の履歴の保護を再確認してください。",
    }));
    assert.match(document.querySelector(".warn-text[role=alert]")?.textContent ?? "", /移行前の履歴の保護を再確認/);
    assert.doesNotMatch(document.body.textContent, /前回の一覧を表示中|id3/);
    assert.match(document.body.textContent, /id4/);
    const { projectHistoryJobs } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
    const jobs = {
      "local-history-auto:sample": { state: "running" },
      "local-history-import:sample": { state: "done" },
      "local-history-unity-manual:sample": { state: "error" },
      "local-history-backup:sample": { state: "running" },
      "local-history-auto:other": { state: "running" },
    };
    assert.deepEqual(projectHistoryJobs({ jobs }, "sample").map((p) => p.state), ["running", "done", "error", "running"]);
    assert.deepEqual(projectHistoryJobs({ jobs }, null), []);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("history shows finished stores and projects while slower store checks are pending", async () => {
  setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  let root;
  try {
    const { createRoot } = await import("react-dom/client");
    const { LocalHistoryPage } = await server.ssrLoadModule("/src/pages/LocalHistoryPage.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const store = { storeId: "a", storePath: "D:/Store1", livePoints: 2, displayName: "EarlierStore" };
    let finish;
    api.localHistoryStatus = async () => ({ enabled: true, supported: true });
    api.unityProjects = async () => ({ projects: [{ id: "p", path: "D:/Project", name: "RegisteredSample", kind: "avatar" }] });
    api.localHistoryTrackedProjects = async () => ({ projects: [], unresolvedImports: [] });
    api.localHistoryStores = async (update) => {
      update([1, 2, store]);
      return new Promise((resolve) => {
        finish = () => resolve({ stores: [store], unreadableStores: [{ storePath: "D:/Broken", error: "読み取り失敗" }] });
      });
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(LocalHistoryPage)));
    assert.match(document.body.textContent, /RegisteredSample/);
    assert.match(document.body.textContent, /EarlierStore/);
    assert.match(document.body.textContent, /1 \/ 2 件/);
    await act(async () => finish());
    assert.match(document.body.textContent, /読み取り失敗/);
    assert.equal(document.querySelector('[role="progressbar"]'), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("a broken registry drops stale tracking actions, offers rescue and confirms repair before reloading", async () => {
  const window = setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  let root;
  try {
    const { createRoot } = await import("react-dom/client");
    const { LocalHistoryPage } = await server.ssrLoadModule("/src/pages/LocalHistoryPage.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    let failure = "";
    let state = "active";
    let repairs = 0;
    api.localHistoryStatus = async () => ({ enabled: true, supported: true });
    api.unityProjects = async () => ({ projects: [{ id: "p", path: "D:/Project", name: "Sample", kind: "avatar" }] });
    api.localHistoryStores = async () => ({ stores: [], unreadableStores: [] });
    api.localHistoryTrackedProjects = async () => {
      if (failure) throw new Error(failure);
      return { projects: [{ projectPath: "D:/Project", trackingId: "p", state }], unresolvedImports: [] };
    };
    api.localHistoryRepairRegistry = async () => {
      repairs++;
      failure = "";
      state = "needs_relink";
      return "候補を復元しました";
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(LocalHistoryPage)));
    const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
    assert.ok(button("一時停止"));
    failure = "アクセス権を確認してください";
    await act(async () => button("一覧を更新").click());
    assert.ok(!button("一時停止"));
    assert.ok(!button("履歴の管理情報を修復…"));
    assert.match(document.body.textContent, /独立救出/);
    assert.doesNotMatch(document.body.textContent, /確認中/);
    failure = "[履歴修復] 追跡設定が見つかりません";
    await act(async () => button("再確認").click());
    window.confirm = async () => false;
    await act(async () => button("履歴の管理情報を修復…").click());
    assert.equal(repairs, 0);
    window.confirm = async () => true;
    await act(async () => button("履歴の管理情報を修復…").click());
    assert.equal(repairs, 1);
    assert.match(document.body.textContent, /候補を復元しました/);
    assert.ok(button("再紐付け・救出…"));
    assert.ok(!button("一時停止"));
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("independent rescue streams stores and verified points, preserves the selected store on refresh", async () => {
  setupDom();
  const server = await createHistoryTestServer();
  const { createElement, act } = await import("react");
  let root;
  try {
    const { createRoot } = await import("react-dom/client");
    const { LocalHistoryRecovery } = await server.ssrLoadModule("/src/components/LocalHistoryRecovery.tsx");
    const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const stores = ["A", "B"].map((name) => ({ storeId: name, displayName: name, storePath: name, livePoints: 2 }));
    let finishScan, finishCheck;
    api.localHistoryRecoveryStatus = async () => ({ supported: true });
    api.localHistoryRecoveryStores = async (send) => {
      send([1, 2, stores[0]]);
      return new Promise((resolve) => { finishScan = () => resolve({ stores, unreadableStores: [] }); });
    };
    api.localHistoryRecoveryPoints = async (path, verify, send) => {
      const point = (n, status = "unverified") => ({ pointId: path + n, generation: n, status });
      if (!verify) return { points: [point(2), point(1)], incompleteExports: [] };
      send([1, 2, point(2, "verified")]);
      return new Promise((resolve) => {
        finishCheck = () => resolve({ points: [point(2, "verified"), point(1, "missing")], incompleteExports: [] });
      });
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(ContextMenuProvider, null, createElement(LocalHistoryRecovery))));
    const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent.startsWith(name));
    assert.match(document.body.textContent, /保存先を確認中　1 \/ 2 件/);
    assert.match(document.body.textContent, /A2/);
    await act(async () => finishScan());
    await act(async () => button("B（").click());
    await act(async () => button("全時点を検証").click());
    assert.match(document.body.textContent, /検証済み　1 \/ 2 時点/);
    assert.match(document.body.textContent, /復元可/);
    await act(async () => finishCheck());
    assert.match(document.body.textContent, /破損・不足/);
    await act(async () => button("一覧を更新").click());
    await act(async () => finishScan());
    assert.match(document.body.textContent, /B2/);
    assert.doesNotMatch(document.body.textContent, /A2|破損・不足/);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("working backups stay outside history counts and diffs and can be restored or kept explicitly", async () => {
  const window = setupDom();
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });
  const server = await createHistoryTestServer();
  let root;
  const { createElement, act } = await import("react");
  try {
    const { createRoot } = await import("react-dom/client");
    const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { LocalHistoryTimeline } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const point = (generation, reason = "working_backup") => ({
      generation, reason, pointId: "id" + generation, status: "unverified", protected: false,
      capturedAt: "2026-12-22T0" + generation + ":00:00Z",
    });
    const points = [point(7), point(6, "on_exit"), point(5), point(4), point(3), point(2), point(1, "initial")];
    const comparisons = [];
    let kept = null;
    api.localHistoryPoints = async () => ({ points: [...points], incompleteExports: [] });
    api.localHistoryDiff = async (store, from, to) => {
      comparisons.push([from, to]);
      return { highlights: [], products: [], entries: [] };
    };
    api.localHistoryPromoteBackup = async (store, id) => {
      kept = [store, id];
      points[0] = point(7, "saved_backup");
    };
    root = createRoot(document.getElementById("root"));
    const render = (tracked = true) => act(async () => root.render(createElement(ContextMenuProvider, null,
      createElement(LocalHistoryTimeline, {
        projectName: "Sample", projectPath: "D:/Sample", storePath: "D:/Store",
        trackedRecord: tracked ? { trackingId: "sample", state: "active", storePath: "D:/Store" } : null,
      }))));
    await render();
    const card = () => document.querySelector('section[aria-label="作業中のバックアップ"]');
    const button = (name) => [...card().querySelectorAll("button")].find((b) => b.textContent === name);
    assert.match(document.body.textContent, /履歴 2 件/);
    assert.deepEqual(comparisons, [["id1", "id6"]]);
    assert.equal(card().querySelectorAll("time").length, 5);
    const { formatHistoryDate } = await server.ssrLoadModule("/src/localHistory.ts");
    assert.equal(card().querySelector("time").textContent, formatHistoryDate(points[0].capturedAt));
    assert.equal(card().querySelector("details").hasAttribute("open"), false);
    const rows = [...card().querySelectorAll(".lhv-backup-row")];
    const changes = (row) => [...row.querySelectorAll("button")].find((b) => b.textContent === "変更点を見る");
    await act(async () => changes(rows.at(-1)).click());
    assert.deepEqual(comparisons.at(-1), ["id1", "id2"], "the oldest backup must not compare backwards from the later exit");
    await act(async () => changes(rows[0]).click());
    assert.deepEqual(comparisons.at(-1), ["id6", "id7"], "a normal point between backups is the nearest predecessor");
    await act(async () => changes(rows[1]).click());
    assert.deepEqual(comparisons.at(-1), ["id4", "id5"], "adjacent backups compare in generation order");
    await act(async () => button("別フォルダへ復元…").click());
    assert.match(document.body.textContent, /作業中のバックアップから/);
    assert.equal(kept, null);
    await act(async () => [...document.querySelectorAll("#local-history-restore-dialog button")]
      .find((b) => b.textContent === "閉じる").click());
    await act(async () => button("履歴に残す").click());
    assert.deepEqual(kept, ["D:/Store", "id7"]);
    assert.match(document.body.textContent, /履歴 3 件/);
    assert.deepEqual(comparisons.at(-1), ["id6", "id7"]);
    assert.equal(card().querySelectorAll("time").length, 4);
    await render(false);
    assert.equal(card(), null, "an untracked path must not be associated with old backups");
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("abnormal close prompts only for a verified working backup and links to that project", async () => {
  setupDom();
  const server = await createHistoryTestServer();
  let root;
  const { createElement, act } = await import("react");
  try {
    const { createRoot } = await import("react-dom/client");
    const { BackupRecoveryNotice } = await server.ssrLoadModule("/src/components/BackupRecoveryNotice.tsx");
    const { parseRoute } = await server.ssrLoadModule("/src/App.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const make = (id, state = "active", pending = true) => ({
      trackingId: id, displayName: id, storePath: "D:/" + id, state, backupRecoveryPending: pending, backupRecoveryId: "work",
    });
    const tracked = [make("clean", "active", false), make("paused", "paused"), make("damaged"), make("ok")];
    api.localHistoryTrackedProjects = async () => ({ projects: tracked });
    const examined = [];
    api.localHistoryDescribe = async (store, pointId) => {
      examined.push([store, pointId]);
      return {
        pointId, reason: "working_backup", status: store === "D:/ok" ? "verified" : "missing",
        available: store === "D:/ok", capturedAt: "2026-12-22T01:00:00Z",
      };
    };
    let dismissed = null;
    api.localHistoryDismissBackupRecovery = async (id, backup) => {
      dismissed = [id, backup];
      tracked.find((item) => item.trackingId === id).backupRecoveryPending = false;
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(BackupRecoveryNotice, { onError: assert.fail })));
    assert.deepEqual(examined, [["D:/damaged", "work"], ["D:/ok", "work"]]);
    assert.match(document.body.textContent, /「ok」の自動バックアップ（.*）を復元できます/);
    const link = document.querySelector(".banner a").getAttribute("href");
    assert.deepEqual(parseRoute(link), { page: "local-history", focus: "ok" });
    assert.equal(dismissed, null);
    await act(async () => document.querySelector(".banner button").click());
    assert.deepEqual(dismissed, ["ok", "work"]);
    assert.equal(document.querySelector(".banner"), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("crash recovery verifies only session edits, keeps capture order and dismisses the primary request", async () => {
  setupDom();
  const server = await createHistoryTestServer();
  let root;
  const { createElement, act } = await import("react");
  try {
    const { createRoot } = await import("react-dom/client");
    const { BackupRecoveryNotice } = await server.ssrLoadModule("/src/components/BackupRecoveryNotice.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { formatHistoryDate } = await server.ssrLoadModule("/src/localHistory.ts");
    const project = {
      trackingId: "sample", displayName: "Sample", storePath: "D:/Store", state: "active",
      backupRecoveryPending: true, backupRecoveryId: "B", backupRecoveryIds: ["B", "A"],
    };
    const point = (pointId, reason, minute) => ({
      pointId, reason, status: "verified", available: true, capturedAt: "2026-12-22T01:0" + minute + ":00Z",
    });
    const points = { A: point("A", "working_backup", 0), B: point("B", "saved_backup", 1), disk: point("disk", "on_resume", 2) };
    const queried = [];
    api.localHistoryTrackedProjects = async () => ({ projects: [project] });
    api.localHistoryDescribe = async (_, id) => {
      queried.push(id);
      if (!points[id]) throw new Error("missing");
      return points[id];
    };
    let dismissed;
    api.localHistoryDismissBackupRecovery = async (...args) => {
      dismissed = args;
      project.backupRecoveryPending = false;
    };
    root = createRoot(document.getElementById("root"));
    let key = 0;
    const render = async () => {
      queried.length = 0;
      await act(async () => root.render(createElement(BackupRecoveryNotice, { key: ++key, onError: assert.fail })));
      return document.body.textContent;
    };
    assert.match(await render(), /手動で残した履歴/);
    assert.ok(document.body.textContent.includes(formatHistoryDate(points.B.capturedAt)));
    assert.deepEqual(queried, ["B"]);
    points.A.reason = "saved_backup"; // promoted after B was captured
    await render();
    assert.deepEqual(queried, ["B"]);
    points.A.reason = "working_backup";
    points.B.reason = "manual";
    assert.match(await render(), /手動で残した履歴/);
    points.B.reason = "unsaved_material";
    assert.match(await render(), /未保存のマテリアル/);
    points.B = { ...points.B, status: "missing", available: false };
    assert.match(await render(), /直近の記録を確認できませんでした。以前の自動バックアップ/);
    assert.deepEqual(queried, ["B", "A"]);
    project.backupRecoveryIds = ["B", "disk", "A"];
    delete points.B;
    assert.match(await render(), /以前の自動バックアップ/);
    assert.deepEqual(queried, ["B", "disk", "A"]);
    project.backupRecoveryIds = ["B"];
    assert.equal(await render(), "", "an unrelated old A must not be offered");
    project.backupRecoveryId = "A";
    project.backupRecoveryIds = ["A"];
    project.backupRecoveryIncomplete = true;
    assert.match(await render(), /以前の自動バックアップ/);
    project.backupRecoveryId = "B";
    project.backupRecoveryIds = ["B", "A"];
    await render();
    await act(async () => document.querySelector(".banner button").click());
    assert.deepEqual(dismissed, ["sample", "B"]);
    assert.equal(document.querySelector(".banner"), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("the recovery card opens the verified edit, and a backup warning clears independently", async () => {
  const window = setupDom();
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });
  const server = await createHistoryTestServer();
  let root;
  const { createElement, act } = await import("react");
  try {
    const { createRoot } = await import("react-dom/client");
    const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { LocalHistoryTimeline } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { formatHistoryDate } = await server.ssrLoadModule("/src/localHistory.ts");
    const point = (pointId, generation, reason) => ({
      pointId, generation, reason, status: "unverified", available: false,
      capturedAt: "2026-12-22T01:0" + generation + ":00Z",
    });
    const points = [point("disk", 3, "on_resume"), point("B", 2, "saved_backup"), point("A", 1, "working_backup")];
    api.localHistoryPoints = async () => ({ points, incompleteExports: [] });
    api.localHistoryDiff = async () => ({ highlights: [], products: [], entries: [] });
    let missing = false;
    api.localHistoryDescribe = async (_, id) => {
      const failed = id === "B" && missing;
      return { ...points.find((pt) => pt.pointId === id), status: failed ? "missing" : "verified", available: !failed };
    };
    const project = {
      trackingId: "sample", displayName: "Sample", storePath: "D:/Store", state: "active",
      backupRecoveryPending: true, backupRecoveryId: "B", backupRecoveryIds: ["B", "A"],
      backupWarning: "新規シーンを保存してください。", lastBackupAt: points[2].capturedAt,
      lastCapturedAt: points[0].capturedAt, lastReason: "on_resume", lastError: "別のエラー",
    };
    root = createRoot(document.getElementById("root"));
    const render = () => act(async () => root.render(createElement(ContextMenuProvider, null,
      createElement(LocalHistoryTimeline, {
        projectName: "Sample", projectPath: "D:/Sample", storePath: project.storePath, trackedRecord: { ...project },
      }))));
    const card = () => document.querySelector('section[aria-label="前回の復元候補"]');
    const backups = () => document.querySelector('section[aria-label="作業中のバックアップ"]');
    await render();
    assert.match(card().textContent, /手動で残した履歴/);
    assert.doesNotMatch(backups().textContent, /復元候補/);
    assert.doesNotMatch(backups().textContent, /変更点を見る/, "the first generation has no comparison base");
    assert.match(document.body.textContent, /新規シーンを保存してください/);
    assert.ok(document.body.textContent.includes("最後に成功したバックアップ　" + formatHistoryDate(project.lastBackupAt)));
    await act(async () => card().querySelector("button").click());
    assert.match(document.querySelector("#local-history-restore-dialog").textContent, /世代 2/);
    await act(async () => [...document.querySelectorAll("#local-history-restore-dialog button")]
      .find((b) => b.textContent === "閉じる").click());
    missing = true;
    project.backupWarning = null;
    await render();
    assert.match(card().textContent, /以前の自動バックアップ/);
    assert.match(backups().textContent, /復元候補/);
    assert.doesNotMatch(document.body.textContent, /新規シーンを保存してください/);
    assert.match(document.body.textContent, /別のエラー/);
    project.backupRecoveryPending = false;
    await render();
    assert.equal(card(), null);
    assert.doesNotMatch(backups().textContent, /復元候補/);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

for (const recovery of [false, true]) {
  test(`${recovery ? "independent rescue" : "timeline"} reports progress and allows interrupting a resumed export`, async () => {
    const window = setupDom();
    window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
    window.getSelection = () => ({ toString: () => "" });
    const server = await createHistoryTestServer();
    const { createElement, act } = await import("react");
    let root;
    try {
      const { createRoot } = await import("react-dom/client");
      const { ContextMenuProvider } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
      const { LocalHistoryRecovery } = await server.ssrLoadModule("/src/components/LocalHistoryRecovery.tsx");
      const { LocalHistoryTimeline } = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
      const { api } = await server.ssrLoadModule("/src/api.ts");
      const { emitPreviewProgress } = await server.ssrLoadModule("/src/preview/api.ts");
      const storePath = "D:/Store";
      const point = { pointId: "point1", generation: 1, status: "verified", reason: "manual", capturedAt: "2026-12-22T01:00:00Z" };
      const stage = { exportId: "resume1", pointId: point.pointId, destination: "D:/Out", status: "incomplete" };
      let completed = false;
      api.localHistoryRecoveryStatus = async () => ({ supported: true });
      api.localHistoryRecoveryStores = async () => ({
        stores: [{ storeId: "A", storePath, displayName: "Sample", livePoints: 1 }], unreadableStores: [],
      });
      api.localHistoryRecoveryPoints = api.localHistoryPoints = async () => ({
        points: [point], incompleteExports: completed ? [] : [stage],
      });
      const requests = [], cancellations = [];
      let interrupt;
      api[recovery ? "localHistoryRecoveryResumeExport" : "localHistoryResumeExport"] = async (...args) => {
        requests.push(args);
        if (requests.length === 1) return new Promise((_, reject) => { interrupt = reject; });
        completed = true;
        return "";
      };
      api.localHistoryCancelJob = async (key) => {
        cancellations.push(key);
        interrupt(new Error("復元を中断しました"));
        return true;
      };
      root = createRoot(document.getElementById("root"));
      const view = recovery ? createElement(LocalHistoryRecovery) : createElement(LocalHistoryTimeline, {
        projectName: "Sample", projectPath: "D:/Sample", storePath,
        trackedRecord: { trackingId: "sample", state: "active", storePath },
      });
      await act(async () => root.render(createElement(ContextMenuProvider, null, view)));
      const button = (label) => [...document.querySelectorAll("button")].find((b) => b.textContent === label);
      await act(async () => button("続きから復元").click());
      const key = recovery ? "recovery-export:resume1" : "export:resume1";
      assert.deepEqual(requests, [[storePath, stage.exportId, key]]);
      assert.ok(button("処理を中断"));
      assert.ok(button("取り消す").disabled);
      await act(async () => emitPreviewProgress({
        job: "local-history-export", message: "復元しています", current: 3, total: 12, state: "running",
      }));
      assert.match(document.body.textContent, /復元しています　3 \/ 12/);
      assert.equal(document.querySelector('[role="progressbar"][aria-label="復元しています"]')?.getAttribute("aria-valuenow"), "25");
      await act(async () => button("処理を中断").click());
      assert.deepEqual(cancellations, [key]);
      assert.equal(button("処理を中断"), undefined);
      assert.doesNotMatch(document.body.textContent, /復元しています/);
      await act(async () => button("続きから復元").click());
      assert.equal(requests.length, 2);
      assert.equal(button("続きから復元"), undefined);
      assert.equal(button("処理を中断"), undefined);
    } finally {
      if (root) await act(async () => root.unmount());
      await server.close();
    }
  });
}
