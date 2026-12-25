import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// Dummy data only. No real product names, folders, or paths.
async function withDom(run) {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL("http://127.0.0.1:1420/#/");
  let focused = null;
  const origFocus = window.HTMLElement.prototype.focus;
  window.HTMLElement.prototype.focus = function focus() {
    focused = this;
    if (origFocus) origFocus.call(this);
  };
  Object.defineProperty(window.document, "activeElement", {
    configurable: true,
    get: () => focused,
  });
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "Event",
    "KeyboardEvent",
    "CustomEvent",
    "EventTarget",
    "Node",
  ]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    // listenProgress や openLocal が動的に preview/api.ts を読むため、server.close() と競合しないよう先に読み込む。
    await server.ssrLoadModule("/src/preview/api.ts");
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.getElementById("root"));
    try {
      await run({ server, act, createElement, root, window, getFocused: () => focused });
    } finally {
      await act(async () => {
        root.render(null);
      });
    }
  } finally {
    await server.close();
  }
}

const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const buttonNamed = (text) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === text);
const click = (window, node) =>
  node.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));

test("M3: archived results stay separate from approval, comparison is explicit, stale replies are discarded", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { FileInspection } = await server.ssrLoadModule("/src/components/FileInspection.tsx");
    const calls = [], cancelled = [];
    const entry = (name, id) => ({
      id, checked: 1234567890, comparable: true, changes: null,
      report: { name, size: 128, action: "review", level: "notice", coverage: "complete", avScan: "disabled", reason: "",
        findings: [{ kind: "editor_script", count: 1, review: true, paths: ["Assets/Editor/A.cs"], label: "エディター" }] },
    });
    const previous = entry("before.unitypackage", "a".repeat(64));
    const current = entry("now\u202e.unitypackage", "b".repeat(64));
    const page = { state: "ready", total: 1, freshness: "changed", checked: 1234567890, previous: [previous], items: [current] };
    let resolveLate;
    api.inspectionDetails = async (path, id, baseline) => {
      calls.push({ path, id, baseline });
      if (id || path === "/old.zip") return new Promise(resolve => { resolveLate = resolve; });
      return baseline ? { ...page, items: [{ ...current, changes: ["DLL を追加 ・ 1 件"] }] } : page;
    };
    api.cancelInspection = async id => cancelled.push(id);
    let picked;
    const props = { onSaved: () => {}, onChoose: value => { picked = value; }, onClose: () => {}, revision: 0 };
    const render = async (path, baseline = null) => act(async () => {
      root.render(createElement(FileInspection, { ...props, key: path, path, baseline }));
    });
    await render("/old.zip");
    await render("/new.zip");
    await act(async () => resolveLate({ ...page, items: [entry("stale", "c")] }));
    assert.ok(calls.every(call => call.id === null));
    assert.match(document.body.textContent, /前回からファイルが変わって/);
    assert.match(document.body.textContent, /now\.unitypackage/);
    assert.doesNotMatch(document.body.textContent, /stale|\u202e|DLL を追加|Unityで開く/);
    await act(async () => click(window, buttonNamed("比較元にする")));
    assert.equal(picked.id, previous.id);
    await render("/new.zip", picked);
    assert.match(document.body.textContent, /DLL を追加/);
    await act(async () => click(window, buttonNamed("もう一度検査")));
    const id = calls.at(-1).id;
    assert.match(id, /^[0-9a-f-]{36}$/);
    await act(async () => root.render(null));
    assert.deepEqual(cancelled, [id]);
    await act(async () => resolveLate(page));
  });
});

test("M3: bulk inspection counts packages separately from unreadable archives and stops before the next file", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { BulkInspection } = await server.ssrLoadModule("/src/components/FileInspection.tsx");
    const paths = ["/a.zip", "/b.zip"];
    const calls = [];
    api.inspectionDetails = async (path, id) => {
      calls.push([path, id]);
      return path === paths[0] ? { state: "ready", total: 2, items: [
        { report: { action: "review", coverage: "complete" } },
        { report: { action: "stop", coverage: "partial" } },
      ] } : { state: "unlisted", total: 0, items: [] };
    };
    await act(async () => root.render(createElement(BulkInspection, { paths, onSaved: () => {} })));
    await act(async () => click(window, buttonNamed("表示中の 2 ファイルを静的検査")));
    assert.match(document.body.textContent, /対象 2 件 ・ 完了 1 件 ・ 未完了 1 件 ・ 要確認 1 件 ・ 停止 1 件 ・ 件数不明 1 ファイル/);
    assert.notEqual(calls[0][1], calls[1][1]);
    let reject;
    api.inspectionDetails = async path => {
      calls.push([path]);
      return new Promise((_, fail) => { reject = fail; });
    };
    api.cancelInspection = async () => reject(new Error("中止"));
    await act(async () => click(window, buttonNamed("表示中の 2 ファイルを静的検査")));
    await act(async () => click(window, buttonNamed("一括検査を中止")));
    assert.equal(calls.length, 3);
    assert.match(document.body.textContent, /中止（0 \/ 2 ファイル）/);
  });
});

test("Phase 2: proceed-only auto-launches with UUID requestId and confirmed:false", async () => {
  await withDom(async ({ server, act, createElement, root }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const prepareCalls = [];
    const launchCalls = [];
    const notices = [];
    const failures = [];
    api.unityPackages = async () => ({
      path: "C:\\Lib\\1\\Dress.unitypackage",
      kind: "package",
      truncated: false,
      packages: [{ entry: "", name: "Dress.unitypackage", size: 1024 }],
    });
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async (path, entries, boothId, mode, target, requestId) => {
      prepareCalls.push({ path, entries, boothId, mode, target, requestId });
      return {
        operationId: "op-clean",
        packages: [{ name: "Dress.unitypackage", size: 1024, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
      };
    };
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, target) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target });
      return { launched: indices.length, waiting: false };
    };
    api.cancelUnityPackages = async () => {};

    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.open({ path: "C:\\Lib\\1\\Dress.unitypackage", boothId: "1" });
      await wait();
    });

    assert.equal(failures.length, 0);
    assert.equal(prepareCalls.length, 1);
    assert.match(prepareCalls[0].requestId, /^[0-9a-f-]{36}$/i);
    assert.equal(prepareCalls[0].mode, "unity");
    assert.deepEqual(launchCalls, [
      { operationId: "op-clean", indices: [0], confirmed: false, mode: "unity", target: null },
    ]);
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(notices.length, 1);
    api.prepareUnityPackages = async () => ({ operationId: "op-editor", skipReview: true, packages: [{
      name: "Editor.unitypackage", size: 12, action: "review", level: "notice", coverage: "complete",
      avScan: "notDetected", reason: "", findings: [{ kind: "editor_script", label: "Editor", count: 1, paths: [], review: true }],
    }] });
    await act(async () => {
      await unity.open({ path: "C:/Lib/1/Editor.unitypackage", boothId: "1" });
      await wait();
    });
    assert.deepEqual(launchCalls[1], { operationId: "op-editor", indices: [0], confirmed: false, mode: "unity", target: null });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
  });
});

test("M2: first code finding offers Windows scan once without blocking auto-launch or opting in", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const writes = [], notices = [], launches = [];
    const path = "C:/Lib/1/Example.unitypackage";
    const pkg = { name: "Example.unitypackage", size: 24, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] };
    Object.defineProperty(window, "localStorage", {
      configurable: true, value: {
        getItem: () => null,
        setItem: (key, value) => writes.push([key, value]),
      },
    });
    api.unityPackages = async () => ({ path, kind: "package", truncated: false, packages: [{ entry: "", name: pkg.name, size: 24 }] });
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async () => ({ operationId: "op-example", packages: [pkg] });
    api.launchUnityPackages = async (...args) => {
      launches.push(args);
      return { launched: 1, waiting: false };
    };
    api.updateSettings = () => assert.fail("an informational hint must never enable scanning");
    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (...args) => notices.push(args), fail: (message) => assert.fail(message) });
      return unity.dialog;
    }
    await act(async () => { root.render(createElement(Host)); });
    const open = () => act(async () => { await unity.open({ path }); });
    await open();
    pkg.findings = [{ kind: "csharp_script", label: "C#", count: 1, paths: ["Assets/Example.cs"], review: false }];
    pkg.avScan = "unsupported";
    await open();
    pkg.avScan = "notDetected";
    await open();
    assert.deepEqual(writes, []);
    pkg.avScan = "disabled";
    await open();
    await open();
    assert.equal(launches.length, 5);
    assert.equal(notices.length, 5);
    assert.equal(notices.filter(([message]) => message.includes("追加検査")).length, 1);
    assert.equal(notices[3][1].label, "追加検査の設定");
    assert.match(notices[3][0], /設定の「セキュリティ」/);
    assert.deepEqual(writes, [["vrclibman.unity.windowsAvHintSeen", "1"]]);
    assert.equal(document.querySelector(".unity-open-overlay"), null);
  });
});

test("M0: rejects incomplete listings and keeps the single Unity target on a zero-send retry", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const target = { window: "123", pid: 45 };
    const list = {
      path: "C:/Lib/1/pack.zip", kind: "zip", truncated: true,
      packages: [{ entry: "衣".repeat(500) + "/A.unitypackage", name: "A.unitypackage", size: 10 }],
    };
    const failures = [], launches = [], checks = [], prepares = [], cancelled = [];
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false });
    api.unityInstances = async () => [target];
    api.unityPackageCheck = async (...args) => { checks.push(args); return null; };
    api.prepareUnityPackages = async (...args) => {
      prepares.push(args);
      return {
        operationId: "same-operation",
        packages: [{ name: "A.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
      };
    };
    api.cancelUnityPackages = async (id) => { cancelled.push(id); };
    api.launchUnityPackages = async (...args) => {
      launches.push(args);
      return launches.length === 1 ? { launched: 0, waiting: true } : { launched: 1, waiting: false };
    };
    let unity;
    function Host() {
      unity = useUnityOpen({ notify() {}, fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => { root.render(createElement(Host)); });
    const pick = { path: list.path, entry: list.packages[0].entry };
    await act(async () => {
      await unity.open({ path: list.path });
      await unity.open(pick);
      await unity.open({ ...pick, mode: "system" });
    });
    assert.equal(failures.length, 3);
    assert.equal(prepares.length, 0);
    list.truncated = false;
    await act(async () => {
      await unity.open(pick);
      await unity.open(pick); // React の再描画よりも前に同じフックへ再入
    });
    assert.equal(checks.length, 1);
    assert.deepEqual(checks[0][3], target);
    assert.equal(prepares.length, 1);
    assert.deepEqual(prepares[0][1], [pick.entry]);
    assert.deepEqual(prepares[0][4], target);
    assert.match(document.body.textContent, /Unity が処理中です/);
    api.unityInstances = async () => [{ window: "999", pid: 88 }];
    await act(async () => { click(window, buttonNamed("もう一度渡す")); });
    assert.deepEqual(launches, Array(2).fill(["same-operation", [0], false, "unity", target]));
    assert.equal(cancelled.length, 0);
    assert.equal(document.querySelector(".unity-open-overlay"), null);
  });
});

test("M0: back while checking invalidates the late result and restores the exact entries", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const entries = ["音\u061C楽", "素\u2028材"].map((name) => name + ".unitypackage");
    const list = {
      path: "C:/Lib/1/pack.zip", kind: "zip", truncated: false,
      packages: entries.map((entry) => ({ entry, name: entry, size: 1 })),
    };
    let resolveCheck, unity;
    const checks = [], prepares = [];
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async (_path, values) => {
      checks.push(values);
      return new Promise((resolve) => { resolveCheck = resolve; });
    };
    api.prepareUnityPackages = async (...args) => { prepares.push(args); };
    function Host() {
      unity = useUnityOpen({ notify() {}, fail: (m) => assert.fail(m) });
      return unity.dialog;
    }
    await act(async () => { root.render(createElement(Host)); });
    await act(async () => { await unity.open({ path: list.path }); });
    assert.doesNotMatch(document.body.innerHTML, /[\u061C\u2028]/);
    await act(async () => { click(window, buttonNamed("すべて選択")); });
    await act(async () => { click(window, buttonNamed("Unity に渡す 2 件")); });
    assert.deepEqual(checks, [entries]);
    assert.equal(buttonNamed("すべて選択"), undefined);
    await act(async () => { click(window, buttonNamed("戻る")); });
    await act(async () => { resolveCheck(null); });
    assert.equal(prepares.length, 0);
    assert.ok(buttonNamed("Unity に渡す 2 件"));
    await act(async () => { click(window, buttonNamed("Unity に渡す 2 件")); });
    await act(async () => { click(window, buttonNamed("中止")); });
    await act(async () => { resolveCheck(null); });
    assert.equal(prepares.length, 0);
    assert.equal(document.querySelector(".unity-open-overlay"), null);
  });
});

test("M1: inspect shows scope and findings in risk order, blocks stop and requires opt-in for high", async () => {
  await withDom(async ({ server, act, createElement, root, window, getFocused }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const launchCalls = [];
    const cancelled = [];
    const notices = [];
    const list = {
      path: "C:\\Lib\\1\\pack.zip",
      kind: "zip",
      truncated: false,
      packages: [
        { entry: "pack/Dress.unitypackage", name: "Dress.unitypackage", size: 100 },
        { entry: "pack/Setup.unitypackage", name: "Setup.unitypackage", size: 200 },
        { entry: "pack/Broken.unitypackage", name: "Broken.unitypackage", size: 300 },
      ],
    };
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async () => ({
      operationId: "op-mixed",
      packages: [
        { name: "Dress.unitypackage", size: 100, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        {
          name: "Setup.unitypackage",
          size: 200,
          action: "review", level: "high", coverage: "complete", avScan: "disabled",
          reason: "エディター用スクリプトと DLL が含まれます",
          findings: [
            {
              kind: "editor_script",
              label: "エディター用スクリプト",
              count: 2,
              paths: ["Assets/Setup/Editor/Setup.cs", "Assets/Setup/Editor/Menu.cs"],
              review: true,
            },
            {
              kind: "dll",
              label: "DLL",
              count: 1,
              paths: ["Assets/Setup/Plugins/Helper.dll"],
              review: true,
            },
          ],
        },
        {
          name: "Broken.unitypackage",
          size: 300,
          action: "stop", level: "high", coverage: "partial", avScan: "disabled",
          reason: "配置先を一意に確認できないため、このパッケージは渡せません",
          findings: [{ kind: "path", label: "重複した配置先", count: 1, paths: ["Assets/Repeat.cs"], review: true }],
        },
      ],
    });
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, target) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target });
      return { launched: indices.length, waiting: false };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelled.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => { throw new Error(m); } });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.open({ path: list.path, boothId: "1" });
    });
    // Select all 3 packages in choose step and click send.
    await act(async () => {
      click(window, buttonNamed("すべて選択"));
    });
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 3 件"));
      await wait();
    });

    // Must stop at inspect screen; never auto-launch!
    assert.equal(launchCalls.length, 0);
    const text = document.body.textContent;
    assert.match(text, /DLL・ネイティブプラグインの内部は静的解析の対象外です/);
    assert.match(text, /要確認 ・ エディター用スクリプト 2 件/);
    assert.match(text, /Assets\/Setup\/Editor\/Setup\.cs/);
    assert.match(text, /Assets\/Setup\/Plugins\/Helper\.dll/);
    const grouped = [...document.querySelectorAll(".unity-inspect-details > details")];
    const editor = grouped.find(d => d.textContent.includes("Setup.cs"));
    assert.equal(editor.hasAttribute("open"), false);
    assert.match(editor.querySelector("summary").textContent, /要確認/);
    assert.ok(!grouped.some(d => d.textContent.includes("Helper.dll")));
    // linkedom には summary の既定の開閉動作がない。展開状態で選択操作を続ける。
    editor.setAttribute("open", "");
    assert.equal(launchCalls.length, 0);
    assert.match(text, /渡せません/);
    assert.match(text, /高リスク/);
    assert.match(text, /検査範囲に未確認の部分あり/);
    assert.match(text, /追加検査 オフ/);
    assert.match(text, /Windows のセキュリティ製品による追加検査をオンにできます/);
    assert.match(text, /重複した配置先/);

    // Focus must land on the safe "中止" button.
    assert.equal(getFocused()?.textContent?.trim(), "中止");
    const scrollBody = document.querySelector(".unity-inspect-body");
    assert.ok(scrollBody.contains(document.querySelector(".unity-inspect-list")));
    assert.equal(scrollBody.contains(getFocused()), false);
    assert.equal(scrollBody.contains(document.querySelector("#unity-open-title")), false);

    const boxes = [...document.querySelectorAll('.unity-inspect-list input[type="checkbox"]')];
    assert.equal(boxes.length, 3);
    assert.deepEqual([...document.querySelectorAll(".unity-inspect-list .download-name")].map((el) => el.textContent),
      ["Broken.unitypackage", "Setup.unitypackage", "Dress.unitypackage"]);
    assert.equal(boxes[0].checked, false);
    assert.equal(boxes[0].disabled, true);
    assert.equal(boxes[1].checked, false);
    assert.equal(boxes[1].disabled, false);
    assert.equal(boxes[2].checked, true);
    assert.equal(boxes[2].disabled, false);

    // The last displayed row is selected. Its original index is 0.
    assert.ok(buttonNamed("Unity に渡す 1 件"));
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 1 件"));
      await wait();
    });
    assert.deepEqual(launchCalls, [
      { operationId: "op-mixed", indices: [0], confirmed: false, mode: "unity", target: null },
    ]);

    // Open again and confirm WITH review selected -> confirmed:true and indices:[0, 1] (no stop index 2).
    launchCalls.length = 0;
    await act(async () => {
      await unity.open({ path: list.path, boothId: "1" });
    });
    await act(async () => {
      click(window, buttonNamed("すべて選択"));
    });
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 3 件"));
      await wait();
    });
    assert.doesNotMatch(document.body.textContent, /追加検査をオンにできます/);
    await act(async () => {
      click(window, document.querySelectorAll('.unity-inspect-list input[type="checkbox"]')[1]);
    });
    await act(async () => {
      click(window, buttonNamed("内容を確認して Unity に渡す 2 件"));
      await wait();
    });
    assert.deepEqual(launchCalls, [
      { operationId: "op-mixed", indices: [0, 1], confirmed: true, mode: "unity", target: null },
    ]);
    assert.equal(cancelled.length, 0);
  });
});

test("Phase 2: wait/resume sends only remaining unsent indices, and closing waiting cancels", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const launchCalls = [];
    const cancelled = [];
    const notices = [];
    const list = {
      path: "C:\\Lib\\1\\pack.zip",
      kind: "zip",
      truncated: false,
      packages: [
        { entry: "a.unitypackage", name: "A.unitypackage", size: 10 },
        { entry: "b.unitypackage", name: "B.unitypackage", size: 20 },
        { entry: "c.unitypackage", name: "C.unitypackage", size: 30 },
        { entry: "d.unitypackage", name: "D.unitypackage", size: 40 },
      ],
    };
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async () => ({
      operationId: "op-wait",
      packages: [
        { name: "A.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        { name: "B.unitypackage", size: 20, action: "review", level: "notice", coverage: "complete", avScan: "disabled", reason: "要確認", findings: [{ kind: "dll", label: "DLL", count: 1, paths: ["Assets/B.dll"], review: true }] },
        { name: "C.unitypackage", size: 30, action: "stop", level: "high", coverage: "partial", avScan: "disabled", reason: "停止", findings: [] },
        { name: "D.unitypackage", size: 40, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
      ],
    });
    api.unityImportStatus = async () => "manual";
    let callNum = 0;
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, target) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target });
      callNum += 1;
      return callNum === 1 ? { launched: 1, waiting: true } : { launched: indices.length, waiting: false };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelled.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => { throw new Error(m); } });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.open({ path: list.path, boothId: "1" });
    });
    await act(async () => {
      click(window, buttonNamed("すべて選択"));
    });
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 4 件"));
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("内容を確認して Unity に渡す 3 件"));
      await wait();
    });

    // First call sent [0, 1, 3]; 1 launched -> waiting screen lists B and D only (not A or C).
    assert.deepEqual(launchCalls[0].indices, [0, 1, 3]);
    assert.equal(launchCalls[0].confirmed, true);
    const waitText = document.body.textContent;
    assert.match(waitText, /Import の完了を待っています/);
    assert.match(waitText, /B\.unitypackage/);
    assert.match(waitText, /D\.unitypackage/);
    assert.doesNotMatch(waitText, /C\.unitypackage/);

    // Resume sends ONLY remaining [1, 3].
    await act(async () => {
      click(window, buttonNamed("Import の完了を確認して次へ"));
      await wait();
    });
    assert.deepEqual(launchCalls[1], {
      operationId: "op-wait",
      indices: [1, 3],
      confirmed: true,
      mode: "unity",
      target: null,
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(cancelled.length, 0);
    assert.equal(notices.length, 1);

    // Now test cancelling from waiting screen calls cancel_unity_packages.
    callNum = 0;
    await act(async () => {
      await unity.open({ path: list.path, boothId: "1" });
    });
    await act(async () => {
      click(window, buttonNamed("すべて選択"));
    });
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 4 件"));
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("内容を確認して Unity に渡す 3 件"));
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("キャンセル"));
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(cancelled.length, 1);
  });
});

test("Unity handoff: wait for the matching completion, stop on failure/cancellation, ignore late receipts", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const sent = [], errors = [], cancelled = [], checks = [], notices = [];
    const packages = ["A", "B", "C"].map(label => ({
      entry: label + ".unitypackage", name: label + ".unitypackage", size: 100,
    }));
    api.unityPackages = async () => ({ path: "pack.zip", kind: "zip", packages, truncated: false });
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async () => ({ operationId: "batch", packages: packages.map(pkg =>
      ({ ...pkg, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] })) });
    api.launchUnityPackages = async (id, indices) => {
      sent.push(indices);
      return { launched: 1, waiting: indices.length > 1 };
    };
    api.cancelUnityPackages = async id => cancelled.push(id);
    let respond;
    api.unityImportStatus = async (id, next) => {
      checks.push([id, next]);
      return new Promise(resolve => { respond = resolve; });
    };
    let unity;
    function Host() {
      unity = useUnityOpen({ notify: m => notices.push(m), fail: m => errors.push(m) });
      return unity.dialog;
    }
    await act(async () => { root.render(createElement(Host)); });
    const start = async () => {
      sent.length = 0;
      await act(async () => { await unity.open({ path: "pack.zip" }); });
      await act(async () => { click(window, buttonNamed("すべて選択")); });
      await act(async () => { click(window, buttonNamed("Unity に渡す 3 件")); await wait(); });
      assert.deepEqual(sent, [[0, 1, 2]]);
      assert.deepEqual(checks.at(-1), ["batch", 1]);
    };
    await start();
    await act(async () => { respond("pending"); });
    assert.match(document.body.textContent, /完了通知/);
    assert.equal(buttonNamed("Import の完了を確認して次へ"), undefined);
    assert.equal(sent.length, 1);
    await act(async () => { respond("completed"); });
    assert.deepEqual(sent, [[0, 1, 2], [1, 2]]);
    assert.deepEqual(checks.at(-1), ["batch", 2]);
    await act(async () => { respond("completed"); });
    assert.deepEqual(sent, [[0, 1, 2], [1, 2], [2]]);
    assert.equal(notices.length, 1);
    for (const result of ["failed", "cancelled"]) {
      await start();
      await act(async () => { respond(result); });
      assert.equal(sent.length, 1);
      assert.match(errors.at(-1), /残りの受け渡しを停止/);
    }
    await start();
    await act(async () => { click(window, buttonNamed("キャンセル")); });
    await act(async () => { respond("completed"); });
    assert.equal(sent.length, 1);
    assert.equal(errors.length, 2);
    assert.equal(cancelled.length, 3);
    assert.equal(notices.length, 1);
  });
});

test("Phase 2: cancelling during prepare discards stale response and never launches", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const cancelled = [];
    const launchCalls = [];
    let resolvePrepare;
    let firstRequestId = null;

    api.unityPackages = async () => ({
      path: "C:\\Lib\\1\\A.unitypackage",
      kind: "package",
      truncated: false,
      packages: [{ entry: "", name: "A.unitypackage", size: 100 }],
    });
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = (_path, _entries, _boothId, _mode, _target, requestId) => {
      firstRequestId = requestId;
      return new Promise((resolve) => {
        resolvePrepare = resolve;
      });
    };
    api.launchUnityPackages = async (...args) => {
      launchCalls.push(args);
      return { launched: 1, waiting: false };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelled.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify() {}, fail() {} });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });

    const openPromise = act(async () => {
      void unity.open({ path: "C:\\Lib\\1\\A.unitypackage", boothId: "1" });
      await wait(15);
    });
    await openPromise;

    assert.ok(buttonNamed("中止"), "preparing dialog exposes 中止 button");
    await act(async () => {
      click(window, buttonNamed("中止"));
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(cancelled[0], firstRequestId);

    // Late resolution of stale prepare must NOT launch and must NOT reopen dialog.
    await act(async () => {
      resolvePrepare({
        operationId: "op-stale",
        packages: [{ name: "A.unitypackage", size: 100, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
      });
      await wait(15);
    });
    assert.equal(launchCalls.length, 0);
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.ok(cancelled.length >= 2, "stale resolution defensively cancels its requestId");
  });
});

test("Phase 2: existing dependency review flows into independent inspection screen, and back cancels pending op", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const cancelled = [];
    const launchCalls = [];
    const list = {
      path: "C:\\Lib\\1\\pack.zip",
      kind: "zip",
      truncated: false,
      packages: [
        { entry: "pack/Main.unitypackage", name: "Main.unitypackage", size: 100 },
        { entry: "pack/lilToon.unitypackage", name: "lilToon.unitypackage", size: 200 },
      ],
    };
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => ({
      projectId: "p1",
      projectName: "MyAvatarProject",
      installed: false,
      missing: [{ kind: "vpm", name: "Modular Avatar" }],
      bundled: [{ entry: "pack/lilToon.unitypackage", name: "lilToon" }],
    });
    api.prepareUnityPackages = async (_path, entries) => ({
      operationId: "op-after-dep",
      packages: entries.map((entry) => ({
        name: entry.split("/").pop(),
        size: 100,
        action: "review", level: "notice", coverage: "complete", avScan: "disabled",
        reason: "エディター用スクリプトが含まれます",
        findings: [{ kind: "editor_script", label: "エディター用スクリプト", count: 1, paths: ["Assets/Editor/A.cs"], review: true }],
      })),
    });
    api.launchUnityPackages = async (operationId, indices, confirmed) => {
      launchCalls.push({ operationId, indices, confirmed });
      return { launched: indices.length, waiting: false };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelled.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify() {}, fail: (m) => { throw new Error(m); } });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.open({ path: list.path, boothId: "1" });
    });
    await act(async () => {
      click(window, buttonNamed("すべて選択"));
    });
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 2 件"));
      await wait();
    });

    // Step 1: existing dependency check screen appears first.
    assert.match(document.body.textContent, /MyAvatarProject に渡す前に/);
    assert.match(document.body.textContent, /Modular Avatar/);
    // Continue from dependency review (bundled lilToon was automatically unchecked -> 1 item).
    await act(async () => {
      click(window, buttonNamed("Unity に渡す 1 件"));
      await wait();
    });

    // Step 2: independent inspection screen appears after prepare.
    assert.match(document.body.textContent, /DLL・ネイティブプラグインの内部は静的解析の対象外です/);
    assert.equal(launchCalls.length, 0);

    // Going back to choose cancels the pending operation.
    await act(async () => {
      click(window, buttonNamed("戻る"));
      await wait();
    });
    assert.equal(cancelled.length, 1);
    assert.match(document.body.textContent, /Unity に渡すパッケージ/);
  });
});

test("Phase 2: fail-safe aborts and cancels on malformed prepare or launch responses", async () => {
  await withDom(async ({ server, act, createElement, root }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const failures = [];
    const cancelled = [];
    const launchCalls = [];
    api.unityPackages = async () => ({
      path: "C:\\Lib\\1\\A.unitypackage",
      kind: "package",
      truncated: false,
      packages: [{ entry: "", name: "A.unitypackage", size: 10 }],
    });
    api.unityEditors = async () => ({ selectedPath: "C:\\Unity\\Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => null;
    api.prepareUnityPackages = async () => ({ operationId: "", packages: [] });
    api.launchUnityPackages = async (...args) => {
      launchCalls.push(args);
      return { launched: 0, waiting: false };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelled.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify() {}, fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.open({ path: "C:\\Lib\\1\\A.unitypackage", boothId: "1" });
      await wait();
    });
    assert.equal(launchCalls.length, 0);
    assert.equal(cancelled.length, 1);
    assert.equal(failures.length, 1);

    // Extra reports must not silently create launch indices outside the user's selection.
    api.prepareUnityPackages = async () => ({
      operationId: "op-extra",
      packages: ["A", "B"].map((name) => ({
        name, size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [],
      })),
    });
    await act(async () => { await unity.open({ path: "C:\\Lib\\1\\A.unitypackage", boothId: "1" }); });
    assert.equal(launchCalls.length, 0);
    assert.equal(cancelled.length, 2);
    assert.equal(failures.length, 2);

    // Malformed launch response (launched: 0) must fail safely instead of notifying success.
    failures.length = 0;
    cancelled.length = 0;
    api.prepareUnityPackages = async () => ({
      operationId: "op-bad-launch",
      packages: [{ name: "A.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
    });
    const notices = [];
    function Host2() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host2));
    });
    await act(async () => {
      await unity.open({ path: "C:\\Lib\\1\\A.unitypackage", boothId: "1" });
      await wait();
    });
    assert.equal(notices.length, 0);
    assert.equal(failures.length, 1);
    assert.equal(cancelled.length, 1);
  });
});

test("Phase 2: single .unitypackage via openLocal path inspects with system association mode, and outside-root surfaces guidance", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useOpenLocalFile } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const prepareCalls = [];
    const launchCalls = [];
    const failures = [];
    const notices = [];
    let editorChecked = false;
    api.unityEditors = async () => {
      editorChecked = true;
      return { selectedPath: "", selectedMissing: false, editors: [] };
    };
    api.unityPackages = async (path) => {
      if (path.startsWith("D:\\Outside\\")) {
        throw new Error("ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity で開けます");
      }
      return {
        path,
        kind: "package",
        truncated: false,
        packages: [{ entry: "", name: "Single.unitypackage", size: 512 }],
      };
    };
    api.prepareUnityPackages = async (path, entries, boothId, mode, target, requestId) => {
      prepareCalls.push({ path, entries, boothId, mode, target, requestId });
      return {
        operationId: "op-sys",
        packages: [
          {
            name: "Single.unitypackage",
            size: 512,
            action: "review", level: "notice", coverage: "complete", avScan: "disabled",
            reason: "DLL が含まれます",
            findings: [{ kind: "dll", label: "DLL", count: 1, paths: ["Assets/Tool.dll"], review: true }],
          },
        ],
      };
    };
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, target) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target });
      return { launched: 1, waiting: false };
    };
    api.cancelUnityPackages = async () => {};

    let opener;
    function Host() {
      opener = useOpenLocalFile({ notify: (m) => notices.push(m), fail: (m) => failures.push(m) });
      return opener.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });

    // Inside library: respects OS association (mode: "system"), skips default Unity setup check, still inspects!
    await act(async () => {
      opener.openFile({ path: "C:\\Assets\\1\\Single.unitypackage", isDir: false }, "1");
      await wait(15);
    });
    assert.equal(editorChecked, false, "system association intent skips Unity editor setup check");
    assert.equal(prepareCalls.length, 1);
    assert.equal(prepareCalls[0].mode, "system");
    assert.equal(launchCalls.length, 0);
    assert.match(document.body.textContent, /関連付けで開く前に/);

    await act(async () => {
      click(window, buttonNamed("内容を確認して関連付けで開く"));
      await wait();
    });
    assert.deepEqual(launchCalls, [
      { operationId: "op-sys", indices: [0], confirmed: true, mode: "system", target: null },
    ]);
    assert.equal(notices.length, 1);

    // Outside library: falls back to open_local_path which rejects and guides user instead of opening directly.
    await act(async () => {
      opener.openFile({ path: "D:\\Outside\\External.unitypackage", isDir: false }, null);
      await wait(15);
    });
    assert.equal(failures.length, 1);
    assert.equal(launchCalls.length, 1, "outside-root package was not launched");
  });
});

test("Phase 2: preview API enforces operationId, indices, confirmed, cancel, and open_local_path rules", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const preview = await server.ssrLoadModule("/src/preview/api.ts");
    const prepared = await preview.dispatch("prepare_unity_packages", {
      path: "C:\\Assets\\1000001\\Sample_Outfit_v1.2.zip",
      entries: [
        "Sample_Outfit/Sample_Outfit_v1.2.unitypackage",
        "Sample_Outfit/Sample_Outfit_PhysBone.unitypackage",
      ],
      boothId: "1000001",
      mode: "system",
      target: null,
      requestId: "req-preview-1",
    });
    assert.ok(prepared.operationId);
    assert.equal(prepared.packages.length, 2);
    assert.equal(prepared.packages[0].action, "proceed");
    assert.equal(prepared.packages[1].action, "review");
    assert.equal("path" in prepared.packages[0], false);

    // Launching review without confirmed:true is rejected.
    await assert.rejects(
      () =>
        preview.dispatch("launch_unity_packages", {
          operationId: prepared.operationId,
          indices: [0, 1],
          confirmed: false,
          mode: "system",
          target: null,
        }),
      /確認/,
    );

    // Cancelling invalidates the operationId.
    await preview.dispatch("cancel_unity_packages", { requestId: "req-preview-1" });
    await assert.rejects(
      () =>
        preview.dispatch("launch_unity_packages", {
          operationId: prepared.operationId,
          indices: [0],
          confirmed: false,
          mode: "system",
          target: null,
        }),
      /見つかりません/,
    );

    // open_local_path rejects single .unitypackage.
    await assert.rejects(
      () => preview.dispatch("open_local_path", { path: "C:\\Assets\\Lime\\見本の本体.unitypackage" }),
      /検査/,
    );
  } finally {
    await server.close();
  }
});
