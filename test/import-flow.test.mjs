import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function setupDom(url = "http://localhost:1420/#/import") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "Element",
    "Event",
    "KeyboardEvent",
    "CustomEvent",
    "EventTarget",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
    }
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function assertUniqueDomIds(scope) {
  const ids = [...scope.querySelectorAll("[id]")].map((node) => node.id).filter(Boolean);
  const seen = new Set();
  const duplicates = [];
  for (const id of ids) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  assert.deepEqual(duplicates, [], `DOM ids must be unique (duplicates: ${duplicates.join(", ")})`);
}

test("importFlow helpers resolve view mode, tab targets, and walk summaries", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const {
      resolveImportViewMode,
      importTargetTab,
      walkResultSummary,
    } = await server.ssrLoadModule("/src/importFlow.ts");

    assert.equal(resolveImportViewMode({ override: null, stickyFirst: false, products: 0 }), "first");
    assert.equal(resolveImportViewMode({ override: null, stickyFirst: true, products: 12 }), "first");
    assert.equal(
      resolveImportViewMode({ override: null, stickyFirst: true, products: 12, focusBoothId: "1001" }),
      "repeat",
    );
    assert.equal(resolveImportViewMode({ override: "repeat", stickyFirst: true, products: 0 }), "repeat");
    assert.equal(resolveImportViewMode({ override: null, stickyFirst: false, products: 12 }), "repeat");

    assert.equal(importTargetTab("import-booth"), "main");
    assert.equal(importTargetTab("import-asset-updates"), "main");
    assert.equal(importTargetTab("import-existing-files"), "main");
    assert.equal(importTargetTab("import-exclusions"), "manage");
    assert.equal(importTargetTab("import-reclassify-all"), "manage");
    assert.equal(importTargetTab("import-pairing-code"), "manage");
    assert.equal(importTargetTab("import-classification"), null);

    assert.equal(
      walkResultSummary({
        pages: 1,
        products: 1,
        files: 1,
        namedFiles: 1,
        unnamedFiles: 0,
        cancelled: false,
        notice: "",
        inserted: 0,
        updated: 0,
        unchanged: 0,
        classifying: false,
        incremental: true,
        stoppedEarly: true,
        scannedFiles: 3,
        linkedFiles: 0,
      }),
      "新しい商品はありませんでした（登録済みまで確認）",
    );
    assert.equal(
      walkResultSummary({
        pages: 2,
        products: 2,
        files: 2,
        namedFiles: 2,
        unnamedFiles: 0,
        cancelled: false,
        notice: "",
        inserted: 1,
        updated: 0,
        unchanged: 1,
        classifying: true,
        incremental: true,
        stoppedEarly: true,
        scannedFiles: 5,
        linkedFiles: 2,
      }),
      "追加 1 件、更新 0 件（登録済みまで確認）、ローカルファイル 2 件を紐づけ。続けて未分類の商品を分類しています",
    );
    assert.equal(
      walkResultSummary({
        pages: 5,
        products: 20,
        files: 20,
        namedFiles: 20,
        unnamedFiles: 0,
        cancelled: false,
        notice: "",
        inserted: 20,
        updated: 0,
        unchanged: 0,
        classifying: true,
        incremental: false,
        stoppedEarly: false,
        scannedFiles: 12,
        linkedFiles: 8,
      }),
      "追加 20 件、更新 0 件、ローカルファイル 8 件を紐づけ。続けて未分類の商品を分類しています",
    );
    assert.equal(
      walkResultSummary({
        pages: 1,
        products: 0,
        files: 0,
        namedFiles: 0,
        unnamedFiles: 0,
        cancelled: true,
        notice: "",
        inserted: 0,
        updated: 0,
        unchanged: 0,
        classifying: false,
      }),
      "中止しました。追加 0 件、更新 0 件",
    );
    assert.match(
      walkResultSummary({
        pages: 1,
        products: 1,
        files: 0,
        namedFiles: 0,
        unnamedFiles: 0,
        cancelled: false,
        notice: "レート制限",
        inserted: 1,
        updated: 0,
        unchanged: 0,
        classifying: false,
      }),
      /追加 1 件、更新 0 件。レート制限/,
    );
  } finally {
    await server.close();
  }
});

test("ImportPage renders first-run guide at 0 products and switches to incremental/full repeat menu once populated", async () => {
  const window = setupDom("http://localhost:1420/#/import");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  const wait = async (check) => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await act(tick);
    }
    assert.fail(`DOM did not settle: ${document.body.textContent.slice(0, 500)}`);
  };
  const button = (label) => [...document.querySelectorAll("button")].find((node) => node.textContent === label);
  const click = async (node) => {
    assert.ok(node, "click target exists");
    assert.ok(!node.disabled, `button "${node.textContent}" is enabled`);
    await act(async () => {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
  };

  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api, assetUpdates } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { ImportPage } = await server.ssrLoadModule("/src/pages/ImportPage.tsx");

    const origStats = api.stats;
    const origIntegration = api.integrationStatus;
    const origWalk = api.importBoothLibrary;
    const origAccount = api.boothAccount;
    const origAssetStatus = assetUpdates.status;
    const origAssetCheck = assetUpdates.check;

    const walkCalls = [];
    let assetCheckCalls = 0;
    let fakeProducts = 0;
    let fakeComplete = false;
    let fakeWatched = false;

    api.stats = async () => ({
      products: fakeProducts,
      unextracted: 0,
      ownedAvatars: 0,
      files: 0,
      registeredFiles: 0,
    });
    api.integrationStatus = async () => ({
      mode: "both",
      paired: false,
      libraryComplete: fakeComplete,
      expectedExtensionVersion: "0.9.9",
      extensionVersion: null,
      extensionLastSeenAt: null,
      extensionImport: null,
      browserImport: fakeComplete
        ? { at: "2026-10-24T10:00:00Z", products: fakeProducts, inserted: fakeProducts, updated: 0, unchanged: 0 }
        : null,
    });
    api.boothAccount = async () => ({ loggedIn: true, userId: "1", name: "Tester", error: null });
    api.importBoothLibrary = async (incremental = false) => {
      walkCalls.push(Boolean(incremental));
      return {
        pages: 1,
        products: 1,
        files: 1,
        namedFiles: 1,
        unnamedFiles: 0,
        cancelled: false,
        notice: "",
        inserted: incremental ? 1 : 0,
        updated: 0,
        unchanged: 0,
        classifying: false,
        incremental: Boolean(incremental),
        stoppedEarly: Boolean(incremental),
        scannedFiles: incremental ? 2 : 0,
        linkedFiles: 0,
      };
    };
    const makeAssetStatus = () => ({
      running: false,
      autoCheck: false,
      lastRunAt: null,
      progress: null,
      rows: fakeWatched
        ? [{
          boothId: "1001",
          title: "Tracked Outfit",
          url: "https://booth.pm/ja/items/1001",
          thumbnail: "",
          enabled: true,
          lastCheckedAt: null,
          lastError: null,
          changes: [{ kind: "file", file: "v2.zip", detectedAt: "2026-12-01T00:00:00Z" }],
        }]
        : [],
    });
    assetUpdates.status = async () => makeAssetStatus();
    assetUpdates.check = async () => {
      assetCheckCalls += 1;
      return makeAssetStatus();
    };

    const renderPage = async (revision) => {
      const shell = {
        revision,
        refresh() {},
        notify() {},
        fail(message) { throw new Error(message); },
        builtinBrowser: true,
        refreshAccount() {},
        workInProgress: false,
        searchQuery: "",
        setSearchQuery() {},
      };
      await act(async () => {
        root.render(createElement(ShellProvider, { value: shell }, createElement(ImportPage)));
        await tick();
      });
    };

    try {
      root = createRoot(document.getElementById("root"));

      // 1. 0 products -> first-run 2-step guide
      await renderPage(1);
      await wait(() => document.body.textContent.includes("初回のみ BOOTH の全商品を取り込みます"));
      assertUniqueDomIds(document);
      assert.ok(button("すべて取り込んで分類する"));
      await click(button("すべて取り込んで分類する"));
      assert.deepEqual(walkCalls, [false], "first-run walk uses full mode (incremental=false)");

      // Remount cleanly for repeat checks
      await act(async () => {
        root.unmount();
        await tick();
      });
      root = createRoot(document.getElementById("root"));

      // 2. products > 0 & libraryComplete = false -> repeat mode with "すべて取り込む"
      fakeProducts = 12;
      fakeComplete = false;
      walkCalls.length = 0;
      await renderPage(2);
      await wait(() => button("すべて取り込む"));
      assert.equal(button("新しい商品を取り込む"), undefined);
      await click(button("すべて取り込む"));
      assert.deepEqual(walkCalls, [false], "incomplete library runs full walk (incremental=false)");

      // Remount cleanly with libraryComplete = true & watched asset
      await act(async () => {
        root.unmount();
        await tick();
      });
      root = createRoot(document.getElementById("root"));

      fakeComplete = true;
      fakeWatched = true;
      walkCalls.length = 0;
      await renderPage(3);
      await wait(() => button("新しい商品を取り込む"));
      assertUniqueDomIds(document);

      // Incremental primary action
      await click(button("新しい商品を取り込む"));
      assert.deepEqual(walkCalls, [true], "repeat primary button runs incremental walk (incremental=true)");

      // Inline drawer full crawl confirmation
      await click(button("すべて再取得"));
      await wait(() => button("全ページを再取得する"));
      await click(button("全ページを再取得する"));
      assert.deepEqual(walkCalls, [true, false], "full re-fetch drawer invokes importBoothLibrary(false)");

      // Asset update check inside Card 1
      await wait(() => button("更新を確認"));
      await click(button("更新を確認"));
      assert.equal(assetCheckCalls, 1, "asset update check button invokes assetUpdates.check()");

      // Switching tabs keeps main hidden and shows management panel
      const panels = () => [...document.querySelectorAll(".import-tab-panel")];
      assert.equal(panels()[0].hidden, false);
      assert.equal(panels()[1].hidden, true);
      await click(button("管理・詳細"));
      assert.equal(panels()[0].hidden, true);
      assert.equal(panels()[1].hidden, false);

      // 4. Delayed stats load with pending import-booth (0 products) stays on first-run guide,
      //    and pending import-classification (unextracted > 0) opens main tab instead of manage.
      const { selectImportTarget } = await server.ssrLoadModule("/src/importNav.ts");
      await act(async () => {
        root.unmount();
        await tick();
      });
      root = createRoot(document.getElementById("root"));
      fakeProducts = 0;
      selectImportTarget("import-booth");
      await renderPage(4);
      await wait(() => document.body.textContent.includes("初回のみ BOOTH の全商品を取り込みます"));
      assert.ok(button("すべて取り込んで分類する"), "0-product import-booth jump keeps the first-run guide");

      await act(async () => {
        root.unmount();
        await tick();
      });
      root = createRoot(document.getElementById("root"));
      fakeProducts = 5;
      api.stats = async () => ({
        products: 5,
        ownedAvatars: 1,
        unextracted: 2,
        unlinkedFiles: 0,
        registeredFiles: 0,
      });
      selectImportTarget("import-classification");
      await renderPage(5);
      await wait(() => document.body.textContent.includes("未分類の商品が 2 件あります"));
      assert.equal(panels()[0].hidden, false, "classification jump opens main tab when unclassified items exist");
      assert.equal(panels()[1].hidden, true);
    } finally {
      api.stats = origStats;
      api.integrationStatus = origIntegration;
      api.importBoothLibrary = origWalk;
      api.boothAccount = origAccount;
      assetUpdates.status = origAssetStatus;
      assetUpdates.check = origAssetCheck;
    }
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});
