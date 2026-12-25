import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// Dummy data only. No real product names, folders, or paths.
async function withDom(run) {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL("http://127.0.0.1:1420/#/sets/set-demo");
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

const wait = (ms = 12) => new Promise((resolve) => setTimeout(resolve, ms));
const buttonNamed = (text) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === text);
const buttonContaining = (text) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent.includes(text));
const click = (window, node) => {
  assert.ok(node, "click target must exist");
  node.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
};
const setInput = (node, value) => {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, "value").set;
  setter.call(node, value);
  const propsKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  node[propsKey].onChange({ target: node, currentTarget: node });
};

test("assetSetImport pure helpers: normalization, send order, deduplication, metadata, dependency merge, stopped messages", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const mod = await server.ssrLoadModule("/src/assetSetImport.ts");
    const {
      assetSetImportEntryKey,
      buildAssetSetPreparePayload,
      extractSetMetadata,
      hasAmbiguousCandidates,
      hasDuplicateEntryNames,
      mergeSetPackageChecks,
      normalizeAssetSetImportPlan,
      recommendedSelection,
      stoppedBatchMessage,
      summarizeAssetSetPlan,
    } = mod;

    // Unknown status fails safe to "review" with selected forced to false; duplicate entry within a file is deduplicated.
    const plan = normalizeAssetSetImportPlan({
      projectName: "SampleProj",
      items: [
        {
          boothId: "1001",
          title: "サンプル衣装",
          status: "ready",
          reason: "未導入",
          files: [
            {
              path: "C:\\Lib\\1001\\dress.zip",
              pathKey: "c:/lib/1001/dress.zip",
              name: "dress.zip",
              entries: [
                { entry: "v1/Dress.unitypackage", name: "Dress.unitypackage", selected: true },
                { entry: "v1/Dress.unitypackage", name: "Dress.unitypackage", selected: false },
                { entry: "v2/Dress.unitypackage", name: "Dress.unitypackage", selected: false },
              ],
            },
          ],
        },
        {
          boothId: "1002",
          title: "未知状態の商品",
          status: "future_unknown_status",
          reason: "",
          files: [
            {
              path: "C:\\Lib\\1002\\item.unitypackage",
              name: "item.unitypackage",
              entries: [{ entry: "", name: "item.unitypackage", selected: true }],
            },
          ],
        },
        {
          boothId: "1003",
          title: "重複ファイル参照",
          status: "ready",
          reason: "",
          files: [
            {
              path: "c:/lib/1001/dress.zip",
              pathKey: "c:/lib/1001/dress.zip",
              name: "dress.zip",
              entries: [{ entry: "v1/Dress.unitypackage", name: "Dress.unitypackage", selected: true }],
            },
          ],
        },
      ],
    });
    assert.ok(plan);
    assert.equal(plan.projectName, "SampleProj");
    assert.equal(plan.items[0].files[0].entries.length, 2);
    assert.equal(plan.items[1].status, "review");
    assert.equal(plan.items[1].files[0].entries[0].selected, false);
    assert.equal(hasDuplicateEntryNames(plan.items[0]), true);
    assert.equal(hasAmbiguousCandidates(plan.items[0]), true);

    assert.equal(normalizeAssetSetImportPlan({ items: "bad" }), null);

    const rec = recommendedSelection(plan);
    assert.equal(rec.has(assetSetImportEntryKey(0, 0, 0)), true);
    assert.equal(rec.has(assetSetImportEntryKey(1, 0, 0)), false);
    assert.equal(rec.has(assetSetImportEntryKey(2, 0, 0)), true);

    const summary = summarizeAssetSetPlan(plan);
    assert.deepEqual(summary.counts, { ready: 2, review: 1, unknown: 0, installed: 0, missing: 0 });
    assert.equal(summary.selectablePackages, 4);
    assert.equal(summary.recommendedPackages, 2);

    // Selecting both item 0 entry 0 and item 2 entry 0 (same path+entry ignoring case/slash) deduplicates!
    const allSel = new Set([
      assetSetImportEntryKey(0, 0, 0),
      assetSetImportEntryKey(1, 0, 0),
      assetSetImportEntryKey(2, 0, 0),
    ]);
    const payload = buildAssetSetPreparePayload(plan, allSel);
    assert.equal(payload.duplicateCount, 1);
    assert.equal(payload.packageCount, 2);
    assert.equal(payload.productCount, 2);
    assert.deepEqual(payload.files, [
      { boothId: "1001", path: "C:\\Lib\\1001\\dress.zip", entries: ["v1/Dress.unitypackage"] },
      { boothId: "1002", path: "C:\\Lib\\1002\\item.unitypackage", entries: [""] },
    ]);
    assert.equal(payload.orderByKey.get(assetSetImportEntryKey(0, 0, 0)), 1);
    assert.equal(payload.orderByKey.get(assetSetImportEntryKey(1, 0, 0)), 2);
    assert.equal(payload.orderByKey.get(assetSetImportEntryKey(2, 0, 0)), 1);

    // A case-sensitive volume can have both names. Keep both exact paths in the request.
    const paths = ["/library/1001/Avatar.unitypackage", "/library/1001/avatar.unitypackage"];
    const distinct = normalizeAssetSetImportPlan({
      projectName: null,
      items: paths.map((path, i) => ({
        ...plan.items[i], files: [{ path, pathKey: path, name: path.split("/").pop(),
          entries: [{ entry: "", name: "Avatar", selected: true }] }],
      })),
    });
    assert.ok(distinct);
    const chosen = new Set(paths.map((_, i) => assetSetImportEntryKey(i, 0, 0)));
    assert.deepEqual(buildAssetSetPreparePayload(distinct, chosen).files.map(f => f.path), paths);

    // extractSetMetadata detects recorded files and duplicates across root + folders
    const meta = extractSetMetadata({
      id: "s1",
      name: "テスト",
      avatarIds: ["manuka"],
      pinned: false,
      coverPath: null,
      updated: 1,
      entries: [
        { boothId: "1001", files: ["dress.zip"] },
        { boothId: "1002", files: [] },
      ],
      folders: [
        {
          id: "f1",
          name: "共通",
          parentId: null,
          entries: [{ boothId: "1001", files: ["dress_extra.zip"] }],
        },
      ],
    });
    assert.deepEqual(meta.duplicateBoothIds, ["1001"]);
    assert.deepEqual(meta.recordedFilesByBoothId["1001"], ["dress.zip", "dress_extra.zip"]);

    // mergeSetPackageChecks merges missing needs & bundled entries across multiple files
    const merged = mergeSetPackageChecks(
      [
        {
          file: payload.files[0],
          check: {
            projectId: "p1",
            projectName: "SampleProj",
            installed: false,
            missing: [{ kind: "vpm", name: "Modular Avatar", package: "nadena.dev.modular-avatar" }],
            bundled: [{ entry: "v1/Dress.unitypackage", name: "lilToon" }],
          },
        },
        {
          file: payload.files[1],
          check: {
            projectId: "p1",
            projectName: "SampleProj",
            installed: false,
            missing: [
              { kind: "vpm", name: "Modular Avatar", package: "nadena.dev.modular-avatar" },
              { kind: "product", name: "前提アセット", boothId: "9001" },
            ],
            bundled: [],
          },
        },
      ],
      payload.packageMeta,
      "SampleProj",
    );
    assert.ok(merged);
    assert.equal(merged.missing.length, 2);
    assert.equal(merged.bundled.length, 1);
    assert.equal(merged.bundled[0].owner, "lilToon");
    assert.equal(merged.bundled[0].key, assetSetImportEntryKey(0, 0, 0));

    assert.match(stoppedBatchMessage("failed", 1, 3), /残りの受け渡しを停止.*3 件中 1 件目まで渡し、残り 2 件は未送信/);
    assert.match(stoppedBatchMessage("manual_cancel", 2, 4), /4 件中 2 件を渡し済み、残り 2 件は未送信/);
  } finally {
    await server.close();
  }
});

test("set import UI: shows all 5 statuses, target switching discards stale plans, filters & send order work", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");

    const instances = [
      { window: "w-1", pid: 101, project: "ManukaProject", scene: "Main", version: "2022.3.22f1", editorPath: "Unity.exe" },
      { window: "w-2", pid: 202, project: "OtherProject", scene: "Sub", version: "2022.3.22f1", editorPath: "Unity.exe" },
    ];
    const planCalls = [];
    let resolveSlowPlan;

    api.unityInstances = async () => instances;
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false, editors: [] });
    api.unityProjects = async () => ({
      projects: [
        {
          id: "p-manuka",
          name: "ManukaProject",
          path: "C:\\Unity\\ManukaProject",
          state: "ok",
          version: "2022.3.22f1",
          kind: "avatar",
          packages: [],
          source: "alcom",
          hidden: false,
          running: "open",
          editorAvailable: true,
          avatars: [{ id: "manuka", name: "マヌカ" }],
          modified: 100,
        },
      ],
      alcomFound: true,
      alcomPath: "",
    });
    api.planAssetSetImport = async (setId, target) => {
      planCalls.push({ setId, target });
      if (target?.window === "w-2" && planCalls.length === 2) {
        return new Promise((resolve) => {
          resolveSlowPlan = resolve;
        });
      }
      return {
        projectName: target?.window === "w-1" ? "ManukaProject" : "OtherProject",
        items: [
          {
            boothId: "1001",
            title: "未導入ドレス",
            status: "ready",
            reason: "未導入の送信候補です",
            files: [
              {
                path: "C:\\Lib\\1001\\dress_manuka.zip",
                name: "dress_manuka.zip",
                entries: [{ entry: "Dress/Manuka.unitypackage", name: "Manuka.unitypackage", selected: true }],
              },
            ],
          },
          {
            boothId: "1002",
            title: "複数候補の髪",
            status: "review",
            reason: "複数の対応版があるため確認してください",
            files: [
              {
                path: "C:\\Lib\\1002\\hair.zip",
                name: "hair.zip",
                entries: [
                  { entry: "Manuka/Hair.unitypackage", name: "Hair.unitypackage", selected: false },
                  { entry: "Shinano/Hair.unitypackage", name: "Hair.unitypackage", selected: false },
                ],
              },
            ],
          },
          {
            boothId: "1003",
            title: "判定不能ギミック",
            status: "unknown",
            reason: "固有ファイルが無いため判定できません",
            files: [
              {
                path: "C:\\Lib\\1003\\gimmick.unitypackage",
                name: "gimmick.unitypackage",
                entries: [{ entry: "", name: "gimmick.unitypackage", selected: false }],
              },
            ],
          },
          {
            boothId: "1004",
            title: "導入済みアクセ",
            status: "installed",
            reason: "すでに導入済みです",
            files: [
              {
                path: "C:\\Lib\\1004\\acc.unitypackage",
                name: "acc.unitypackage",
                entries: [{ entry: "", name: "acc.unitypackage", selected: false }],
              },
            ],
          },
          {
            boothId: "1005",
            title: "未取得の小物",
            status: "missing",
            reason: "手元にファイルがありません",
            files: [],
          },
        ],
      };
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify() {}, fail: (m) => assert.fail(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.openSet({
        setId: "set-spring",
        setName: "マヌカ春改変",
        avatarIds: ["manuka"],
        recordedFilesByBoothId: { "1001": ["dress_manuka.zip"] },
        duplicateBoothIds: ["1001"],
      });
      await wait();
    });

    // Preferred linked project ManukaProject (w-1) is auto-selected!
    assert.deepEqual(planCalls[0], { setId: "set-spring", target: { window: "w-1", pid: 101 } });
    const text = document.body.textContent;
    assert.match(text, /マイセットを Unity に渡す/);
    assert.match(text, /ManukaProject/);
    assert.match(text, /紐づけたプロジェクト/);
    assert.match(text, /送信候補 1/);
    assert.match(text, /要確認 1/);
    assert.match(text, /判定不能 1/);
    assert.match(text, /導入済み 1/);
    assert.match(text, /未取得 1/);
    assert.match(text, /指定ファイル/);
    assert.match(text, /重複を集約/);
    assert.match(text, /Manuka\/Hair\.unitypackage/);
    assert.match(text, /Shinano\/Hair\.unitypackage/);
    assert.match(text, /未取得ファイルの自動ダウンロードは行いません/);
    assert.match(text, /選択中: 1商品・1パッケージ/);

    // Installed item is collapsed by default.
    const installedDetails = document.querySelector('[data-booth-id="1004"] details');
    assert.ok(installedDetails);
    assert.equal(installedDetails.hasAttribute("open"), false);

    // Filter to "要確認 1" -> shows hidden selected package notice!
    await act(async () => {
      click(window, buttonNamed("要確認 1"));
    });
    assert.match(document.body.textContent, /絞り込みで表示していない選択済みのパッケージが 1 件あります/);

    // Back to "すべて 5", check Hair (#2), then verify send order and 推奨を選択 / 選択を解除
    await act(async () => {
      click(window, buttonNamed("すべて 5"));
    });
    const reviewBox = document.querySelector('[data-booth-id="1002"] input[type="checkbox"]');
    await act(async () => {
      click(window, reviewBox);
    });
    assert.match(document.body.textContent, /選択中: 2商品・2パッケージ/);
    assert.match(document.body.textContent, /#1/);
    assert.match(document.body.textContent, /#2/);

    await act(async () => {
      click(window, buttonNamed("選択を解除"));
    });
    assert.match(document.body.textContent, /選択中: 0商品・0パッケージ/);
    assert.equal(buttonContaining("検査して Unity に渡す").disabled, true);

    await act(async () => {
      click(window, buttonNamed("推奨を選択（1）"));
    });
    assert.match(document.body.textContent, /選択中: 1商品・1パッケージ/);

    // Search filters items
    const searchInput = document.querySelector('input[aria-label="商品名・ファイル名で検索"]');
    await act(async () => {
      setInput(searchInput, "未取得");
    });
    assert.equal(document.querySelectorAll(".unity-set-item").length, 1);
    await act(async () => {
      setInput(searchInput, "");
    });

    // Switch target to w-2 (slow), then cancel dialog -> stale slow plan must NOT reopen!
    const radios = [...document.querySelectorAll('input[name="unity-set-target"]')];
    assert.equal(radios.length, 2);
    await act(async () => {
      click(window, radios[1]);
      await wait();
    });
    assert.deepEqual(planCalls[1], { setId: "set-spring", target: { window: "w-2", pid: 202 } });
    await act(async () => {
      click(window, buttonNamed("キャンセル"));
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    await act(async () => {
      resolveSlowPlan({ projectName: "OtherProject", items: [] });
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
  });
});

test("set import flow: dependency review -> prepare_asset_set_import -> inspect (no bypass) -> sequential handoff keeping target & mode='unity'", async () => {
  await withDom(async ({ server, act, createElement, root, window, getFocused }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");

    const target = { window: "win-42", pid: 4242 };
    const prepareCalls = [];
    const launchCalls = [];
    const statusCalls = [];
    const cancelCalls = [];
    const notices = [];
    const failures = [];

    api.unityInstances = async () => [
      { window: target.window, pid: target.pid, project: "AvatarProj", scene: "Main", version: "2022.3.22f1", editorPath: "Unity.exe" },
    ];
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false, editors: [] });
    api.unityProjects = async () => ({ projects: [], alcomFound: false, alcomPath: "" });
    api.planAssetSetImport = async () => ({
      projectName: "AvatarProj",
      items: [
        {
          boothId: "1001",
          title: "ドレス\u202E一式",
          status: "ready",
          reason: "未導入",
          files: [
            {
              path: "C:\\Lib\\1001\\pack.zip",
              name: "pack.zip",
              entries: [
                { entry: "Main.unitypackage", name: "Main.unitypackage", selected: true },
                { entry: "lilToon.unitypackage", name: "lilToon.unitypackage", selected: true },
              ],
            },
          ],
        },
        {
          boothId: "1002",
          title: "ギミック単体",
          status: "ready",
          reason: "未導入",
          files: [
            {
              path: "C:\\Lib\\1002\\Gimmick.unitypackage",
              name: "Gimmick.unitypackage",
              entries: [{ entry: "", name: "Gimmick.unitypackage", selected: true }],
            },
          ],
        },
        {
          boothId: "1003",
          title: "破損パッケージ",
          status: "ready",
          reason: "未導入",
          files: [
            {
              path: "C:\\Lib\\1003\\Broken.unitypackage",
              name: "Broken.unitypackage",
              entries: [{ entry: "", name: "Broken.unitypackage", selected: true }],
            },
          ],
        },
      ],
    });
    api.unityPackageCheck = async (path) => {
      if (path.includes("1001")) {
        return {
          projectId: "p1",
          projectName: "AvatarProj",
          installed: false,
          missing: [{ kind: "vpm", name: "Modular Avatar", package: "nadena.dev.modular-avatar" }],
          bundled: [{ entry: "lilToon.unitypackage", name: "lilToon" }],
        };
      }
      return null;
    };
    api.prepareAssetSetImport = async (setId, t, requestId, files) => {
      prepareCalls.push({ setId, target: t, requestId, files });
      return {
        operationId: "op-set-1",
        packages: [
          {
            name: "Main.unitypackage",
            size: 1000,
            action: "proceed",
            level: "info",
            coverage: "complete",
            avScan: "disabled",
            reason: "",
            findings: [],
          },
          {
            name: "Gimmick.unitypackage",
            size: 2000,
            action: "review",
            level: "high",
            coverage: "complete",
            avScan: "disabled",
            reason: "DLL が含まれます",
            findings: [{ kind: "dll", label: "DLL", count: 1, paths: ["Assets/Gimmick/Core.dll"], review: true }],
          },
          {
            name: "Broken.unitypackage",
            size: 3000,
            action: "stop",
            level: "high",
            coverage: "partial",
            avScan: "disabled",
            reason: "配置先を確認できないため渡せません",
            findings: [],
          },
        ],
      };
    };
    let resolveStatus;
    api.unityImportStatus = async (operationId, nextIndex) => {
      statusCalls.push([operationId, nextIndex]);
      return new Promise((resolve) => {
        resolveStatus = resolve;
      });
    };
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, t) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target: t });
      return { launched: 1, waiting: indices.length > 1 };
    };
    api.cancelUnityPackages = async (requestId) => {
      cancelCalls.push(requestId);
    };

    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });
    await act(async () => {
      await unity.openSet({ setId: "set-1", setName: "春セット", avatarIds: [] });
      await wait();
    });

    // Start import -> enters setReview (dependency check) because of Modular Avatar + bundled lilToon
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（4件）"));
      await wait();
    });
    assert.match(document.body.textContent, /AvatarProj に渡す前に/);
    assert.match(document.body.textContent, /Modular Avatar/);
    assert.match(document.body.textContent, /lilToon/);
    // Bundled lilToon is unchecked by default -> 3 packages kept
    assert.ok(buttonNamed("検査して Unity に渡す（3件）"));

    // Click 戻る -> returns to setPlan with all 4 selections preserved!
    await act(async () => {
      click(window, buttonNamed("戻る"));
    });
    assert.match(document.body.textContent, /選択中: 3商品・4パッケージ/);

    // Proceed again -> setReview -> prepare_asset_set_import
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（4件）"));
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（3件）"));
      await wait();
    });

    assert.equal(prepareCalls.length, 1);
    assert.equal(prepareCalls[0].setId, "set-1");
    assert.deepEqual(prepareCalls[0].target, target);
    assert.match(prepareCalls[0].requestId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(prepareCalls[0].files, [
      { boothId: "1001", path: "C:\\Lib\\1001\\pack.zip", entries: ["Main.unitypackage"] },
      { boothId: "1002", path: "C:\\Lib\\1002\\Gimmick.unitypackage", entries: [""] },
      { boothId: "1003", path: "C:\\Lib\\1003\\Broken.unitypackage", entries: [""] },
    ]);

    // Must stop at inspect screen; never auto-launch!
    assert.equal(launchCalls.length, 0);
    assert.equal(getFocused()?.textContent?.trim(), "中止");
    assert.doesNotMatch(document.body.innerHTML, /\u202E/);
    assert.match(document.body.textContent, /ドレス一式/);
    assert.match(document.body.textContent, /Assets\/Gimmick\/Core\.dll/);

    // Boxes are in risk display order: [Broken (stop, disabled), Gimmick (high, unchecked), Main (proceed, checked)]
    const boxes = [...document.querySelectorAll('.unity-inspect-list input[type="checkbox"]')];
    assert.equal(boxes.length, 3);
    assert.equal(boxes[0].disabled, true);
    assert.equal(boxes[1].checked, false);
    assert.equal(boxes[2].checked, true);

    // Check high-risk Gimmick and confirm -> sends [0, 1] with confirmed:true, mode:"unity", original target!
    await act(async () => {
      click(window, boxes[1]);
    });
    await act(async () => {
      click(window, buttonNamed("内容を確認して Unity に渡す（2件）"));
      await wait();
    });
    assert.deepEqual(launchCalls, [
      { operationId: "op-set-1", indices: [0, 1], confirmed: true, mode: "unity", target },
    ]);
    assert.deepEqual(statusCalls, [["op-set-1", 1]]);

    // Even if running instances change mid-batch, sequential handoff MUST preserve original target!
    api.unityInstances = async () => [
      { window: "win-999", pid: 9999, project: "Another", scene: "", version: "", editorPath: "" },
    ];
    // Simulate manual fallback -> requires explicit button press
    await act(async () => {
      resolveStatus("manual");
      await wait();
    });
    assert.match(document.body.textContent, /ここでキャンセルすると残りは渡さず停止します/);
    assert.ok(buttonNamed("Import の完了を確認して次へ"));

    await act(async () => {
      click(window, buttonNamed("Import の完了を確認して次へ"));
      await wait();
    });
    assert.deepEqual(launchCalls[1], {
      operationId: "op-set-1",
      indices: [1],
      confirmed: true,
      mode: "unity",
      target,
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(failures.length, 0);
    assert.equal(cancelCalls.length, 0);
    assert.equal(notices.length, 1);
  });
});

test("set import stop states: cancel during prepare, failure/manual cancel mid-batch, and 0 running Unity recovery", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");

    const cancelCalls = [];
    const launchCalls = [];
    const notices = [];
    const failures = [];
    let runningInstances = [];
    let openedProjectIds = [];

    api.unityInstances = async () => runningInstances;
    api.unityEditors = async () => ({ selectedPath: "Unity.exe", selectedMissing: false, editors: [] });
    api.unityProjects = async () => ({
      projects: [
        {
          id: "proj-1",
          name: "AvatarProj",
          path: "C:\\Unity\\AvatarProj",
          state: "ok",
          version: "2022.3.22f1",
          kind: "avatar",
          packages: [],
          source: "alcom",
          hidden: false,
          running: "closed",
          editorAvailable: true,
          avatars: [{ id: "manuka", name: "マヌカ" }],
          modified: 100,
        },
      ],
      alcomFound: true,
      alcomPath: "",
    });
    api.openUnityProject = async (id) => {
      openedProjectIds.push(id);
      return { alreadyOpen: false };
    };
    api.planAssetSetImport = async (_setId, target) => ({
      projectName: target ? "AvatarProj" : null,
      items: [
        {
          boothId: "1",
          title: "商品A",
          status: "ready",
          reason: "",
          files: [{ path: "C:\\Lib\\1\\a.unitypackage", name: "a.unitypackage", entries: [{ entry: "", name: "a.unitypackage", selected: true }] }],
        },
        {
          boothId: "2",
          title: "商品B",
          status: "ready",
          reason: "",
          files: [{ path: "C:\\Lib\\2\\b.unitypackage", name: "b.unitypackage", entries: [{ entry: "", name: "b.unitypackage", selected: true }] }],
        },
      ],
    });
    api.unityPackageCheck = async () => null;
    api.cancelUnityPackages = async (id) => {
      cancelCalls.push(id);
    };

    let resolvePrepare;
    api.prepareAssetSetImport = async (_setId, _target, _requestId) =>
      new Promise((resolve) => {
        resolvePrepare = resolve;
      });
    api.launchUnityPackages = async (operationId, indices, confirmed, mode, target) => {
      launchCalls.push({ operationId, indices, confirmed, mode, target });
      return { launched: 1, waiting: indices.length > 1 };
    };
    api.unityImportStatus = async () => "manual";

    let unity;
    function Host() {
      unity = useUnityOpen({ notify: (m) => notices.push(m), fail: (m) => failures.push(m) });
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement(Host));
    });

    // 1. Open with 0 running Unity -> open candidate project -> refresh instances
    await act(async () => {
      await unity.openSet({ setId: "s-zero", setName: "テストセット", avatarIds: ["manuka"] });
      await wait();
    });
    assert.match(document.body.textContent, /起動中の Unity を確認できませんでした/);
    assert.match(document.body.textContent, /AvatarProj/);
    await act(async () => {
      click(window, buttonNamed("開く"));
      await wait();
    });
    assert.deepEqual(openedProjectIds, ["proj-1"]);
    assert.match(document.body.textContent, /起動が完了したら「起動中を再確認」を押してください/);

    runningInstances = [
      { window: "w-new", pid: 777, project: "AvatarProj", scene: "Main", version: "2022.3.22f1", editorPath: "Unity.exe" },
    ];
    await act(async () => {
      click(window, buttonNamed("起動中を再確認"));
      await wait();
    });
    assert.match(document.body.textContent, /対象プロジェクト: AvatarProj/);

    // 2. Start prepare -> cancel while preparing -> late response discarded
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（2件）"));
      await wait();
    });
    assert.ok(buttonNamed("中止"));
    await act(async () => {
      click(window, buttonNamed("中止"));
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.equal(cancelCalls.length, 1);

    await act(async () => {
      resolvePrepare({
        operationId: "op-late",
        packages: [
          { name: "a.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
          { name: "b.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        ],
      });
      await wait();
    });
    assert.equal(launchCalls.length, 0);
    assert.equal(document.querySelector(".unity-open-overlay"), null);

    // 3. Run clean 2-package batch -> manual cancel on waiting screen -> reports sent/remaining clearly
    api.prepareAssetSetImport = async () => ({
      operationId: "op-two",
      packages: [
        { name: "a.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        { name: "b.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
      ],
    });
    await act(async () => {
      await unity.openSet({ setId: "s-zero", setName: "テストセット", avatarIds: ["manuka"] });
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（2件）"));
      await wait();
    });
    assert.equal(launchCalls.length, 1);
    assert.match(document.body.textContent, /1 \/ 2 件目を渡しました/);
    await act(async () => {
      click(window, buttonNamed("キャンセル"));
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.match(notices.at(-1), /2 件中 1 件を渡し済み、残り 1 件は未送信/);

    // 4. Unity reports "cancelled" mid-batch -> stops immediately with clear state
    api.unityImportStatus = async () => "cancelled";
    await act(async () => {
      await unity.openSet({ setId: "s-zero", setName: "テストセット", avatarIds: ["manuka"] });
      await wait();
    });
    await act(async () => {
      click(window, buttonNamed("検査して Unity に渡す（2件）"));
      await wait();
    });
    assert.equal(document.querySelector(".unity-open-overlay"), null);
    assert.match(failures.at(-1), /残りの受け渡しを停止.*2 件中 1 件目まで渡し、残り 1 件は未送信/);
  });
});

test("preview API supports plan_asset_set_import and prepare_asset_set_import end-to-end with launch_unity_packages", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const preview = await server.ssrLoadModule("/src/preview/api.ts");
    const editors = await preview.dispatch("unity_editors", {});
    await preview.dispatch("set_unity_editor", { path: editors.editors[0].path });
    const created = await preview.dispatch("change_asset_set", {
      action: { type: "create", name: "見本の一括テスト", avatarIds: ["lime"] },
    });
    const setId = created.id;
    for (const boothId of ["8800101", "8800120", "8800130", "4876459", "8800111"]) {
      await preview.dispatch("change_asset_set", {
        action: { type: "put", setId, entry: { boothId, files: [] } },
      });
    }
    const instances = await preview.dispatch("unity_instances", {});
    assert.ok(instances.length >= 2);
    const target = { window: instances[0].window, pid: instances[0].pid };

    const plan = await preview.dispatch("plan_asset_set_import", { setId, target });
    assert.equal(plan.projectName, "見本のアバター改変");
    const byId = Object.fromEntries(plan.items.map((item) => [item.boothId, item]));
    assert.equal(byId["8800101"].status, "installed");
    assert.equal(byId["8800120"].status, "review");
    assert.equal(byId["8800130"].status, "ready");
    assert.equal(byId["4876459"].status, "unknown");
    assert.equal(byId["8800111"].status, "missing");

    const prepared = await preview.dispatch("prepare_asset_set_import", {
      setId,
      target,
      requestId: "req-preview-1",
      files: [
        { boothId: "8800130", path: byId["8800130"].files[0].path, entries: [""] },
        { boothId: "8800120", path: byId["8800120"].files[0].path, entries: [byId["8800120"].files[0].entries[0].entry] },
      ],
    });
    assert.equal(prepared.packages.length, 2);

    const launch1 = await preview.dispatch("launch_unity_packages", {
      operationId: prepared.operationId,
      indices: [0, 1],
      confirmed: false,
      mode: "unity",
      target,
    });
    assert.deepEqual(launch1, { launched: 1, waiting: true });

    const launch2 = await preview.dispatch("launch_unity_packages", {
      operationId: prepared.operationId,
      indices: [1],
      confirmed: false,
      mode: "unity",
      target,
    });
    assert.deepEqual(launch2, { launched: 1, waiting: false });
  } finally {
    await server.close();
  }
});

test("AssetSetsPage detail exposes 'Unity に渡す' button (disabled when empty, opens plan dialog on click)", async () => {
  await withDom(async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { AssetSetsPage } = await server.ssrLoadModule("/src/pages/AssetSetsPage.tsx");
    const { AssetSetsProvider } = await server.ssrLoadModule("/src/assetSets.tsx");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");

    const openedTargets = [];
    const createdEmpty = await api.changeAssetSet({ type: "create", name: "空のセット", avatarIds: [] });
    const createdFull = await api.changeAssetSet({ type: "create", name: "衣装セット", avatarIds: ["lime"] });
    await api.changeAssetSet({
      type: "put",
      setId: createdFull.id,
      entry: { boothId: "8800130", files: ["small_free.unitypackage"] },
    });

    const shellValue = {
      revision: 0,
      refresh() {},
      notify() {},
      fail: (m) => assert.fail(m),
      builtinBrowser: false,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery() {},
      openSetInUnity: async (target) => {
        openedTargets.push(target);
      },
    };

    await act(async () => {
      root.render(
        createElement(
          ShellProvider,
          { value: shellValue },
          createElement(AssetSetsProvider, null, createElement(AssetSetsPage, { id: createdEmpty.id })),
        ),
      );
      await wait(40);
    });
    const emptyBtn = buttonNamed("Unity に渡す");
    assert.ok(emptyBtn, "empty set detail renders Unity に渡す button");
    assert.equal(emptyBtn.disabled, true, "empty set disables Unity に渡す button");

    await act(async () => {
      root.render(
        createElement(
          ShellProvider,
          { value: shellValue },
          createElement(AssetSetsProvider, null, createElement(AssetSetsPage, { id: createdFull.id })),
        ),
      );
      await wait(40);
    });
    const fullBtn = buttonNamed("Unity に渡す");
    assert.ok(fullBtn);
    assert.equal(fullBtn.disabled, false);
    await act(async () => {
      click(window, fullBtn);
      await wait(20);
    });
    assert.equal(openedTargets.length, 1);
    assert.equal(openedTargets[0].setId, createdFull.id);
    assert.equal(openedTargets[0].setName, "衣装セット");
    assert.deepEqual(openedTargets[0].avatarIds, ["lime"]);
    assert.deepEqual(openedTargets[0].recordedFilesByBoothId, { "8800130": ["small_free.unitypackage"] });
  });
});
