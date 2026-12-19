import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

async function withModules(paths, run) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    await run(...(await Promise.all(paths.map((path) => server.ssrLoadModule(path)))));
  } finally {
    await server.close();
  }
}

test("B1: productRoute follows the destination Rust returns and preferredUnityInstance picks the linked project", async () => {
  await withModules(["/src/productNavigation.ts", "/src/unityOpen.ts"], ({ productRoute }, { preferredUnityInstance }) => {
    // 行き先の規則は Rust（purchases::library_link）。画面は返ってきた行き先を URL にするだけ。
    assert.equal(productRoute("100", { kind: "avatar", avatarId: "lime" }), "#/avatar/lime");
    assert.equal(productRoute("200", { kind: "world", avatarId: null }), "#/worlds/item/200");
    assert.equal(productRoute("300", { kind: "asset", avatarId: null }), "#/assets/item/300");
    // 行き先が無い（除外中・分類未定・本体が決まらない）商品は商品の管理で開く。
    assert.equal(productRoute("400", null), "#/import/item/400");
    assert.equal(productRoute("500", { kind: "avatar", avatarId: null }), "#/import/item/500");

    const instances = [
      { window: "w-1", project: "OtherProject", version: "2022.3.22f1" },
      { window: "w-2", project: "LimeOutfit", version: "2022.3.22f1" },
    ];
    const projects = [
      { id: "p1", name: "LimeOutfit", version: "2022.3.22f1", state: "ok" },
    ];
    assert.equal(preferredUnityInstance(instances, projects), "w-2");
    assert.equal(preferredUnityInstance(instances, []), null);
  });

  const dialog = readFileSync("src/components/UnityOpenDialog.tsx", "utf8");
  assert.match(dialog, /step:\s*"launching"/, "launching wait step keeps selection");
  assert.match(dialog, /結び付けたプロジェクト/, "matching project badge");
  assert.match(dialog, /unity-open-need-link/, "missing dependency links to product");

  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  assert.match(detail, /const unityPath = savedPath \?\? remoteOpenPath/, "immediate & remote Unity open");

  const projectDetail = readFileSync("src/pages/ProjectDetailPage.tsx", "utf8");
  assert.match(projectDetail, /フォルダを表示/);
  assert.match(projectDetail, /optgroup label="所持アバター"/);
  assert.match(projectDetail, /optgroup label="未所持アバター"/);
});

test("B2: pathBreadcrumbs, purchasesHref year preservation, and search folding work as expected", async () => {
  await withModules(
    ["/src/fileBrowser.ts", "/src/purchases.ts", "/src/searchUtils.ts"],
    ({ pathBreadcrumbs }, { purchasesHref }, { foldSearchText, matchesSearch, productHaystack }) => {
      assert.deepEqual(pathBreadcrumbs("C:\\Users\\Me\\Assets"), [
        { label: "C:\\", path: "C:\\" },
        { label: "Users", path: "C:\\Users" },
        { label: "Me", path: "C:\\Users\\Me" },
        { label: "Assets", path: "C:\\Users\\Me\\Assets" },
      ]);
      assert.deepEqual(pathBreadcrumbs("\\\\nas\\share\\vrc\\lime"), [
        { label: "\\\\nas\\share", path: "\\\\nas\\share" },
        { label: "vrc", path: "\\\\nas\\share\\vrc" },
        { label: "lime", path: "\\\\nas\\share\\vrc\\lime" },
      ]);
      assert.deepEqual(pathBreadcrumbs("/home/user/assets"), [
        { label: "/", path: "/" },
        { label: "home", path: "/home" },
        { label: "user", path: "/home/user" },
        { label: "assets", path: "/home/user/assets" },
      ]);

      assert.equal(purchasesHref("history", "avatar:lime", 2025), "#/purchases/group/avatar%3Alime?year=2025");
      assert.equal(purchasesHref("history", undefined, 2025), "#/purchases?year=2025");
      assert.equal(purchasesHref("summary"), "#/purchases/summary");

      assert.equal(foldSearchText("らいむ ＶＲＣ"), "ライム vrc");
      assert.equal(matchesSearch("ライム対応 衣装セット VRC", "らいむ ｖｒｃ"), true);
      assert.equal(matchesSearch("ライム対応 衣装セット", "しなの"), false);

      const haystack = productHaystack({
        title: "春ワンピ",
        shop: "テスト店",
        boothId: "123",
        descriptionSnippet: "",
        variations: [],
        downloads: [],
        localFiles: [],
        compatibleAvatars: [{ id: "lime", displayName: "ライム" }],
      });
      assert.equal(matchesSearch(haystack, "らいむ"), true);
    },
  );
});

test("B3: maintenance flows, knowledgeJump, and sidebar grouping are wired", async () => {
  await withModules(["/src/knowledgeJump.ts"], ({ openKnowledgeEditor, consumePendingKnowledgeJump }) => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    globalThis.window = {
      location: { hash: "#/" },
      dispatchEvent() {},
      addEventListener() {},
      removeEventListener() {},
      setTimeout() { return 0; },
      clearTimeout() {},
    };
    globalThis.document = { getElementById: () => null };
    try {
      openKnowledgeEditor({ avatarId: "lime" });
      assert.deepEqual(consumePendingKnowledgeJump(), { avatarId: "lime" });
      assert.equal(consumePendingKnowledgeJump(), null);
      openKnowledgeEditor({ query: "シフォン" });
      assert.deepEqual(consumePendingKnowledgeJump(), { query: "シフォン" });
    } finally {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  });

  const exclusions = readFileSync("src/components/ProductExclusions.tsx", "utf8");
  assert.match(exclusions, /確認対象に追加する/);
  assert.match(exclusions, /!editingProduct\?\.excluded/);

  const importPage = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(importPage, /setManageFilter\("all"\)/);
  assert.match(importPage, /ライブラリのフォルダを変える/);
  assert.match(importPage, /id="import-thumbnails"/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /nav-sep/);
  assert.match(app, /!sidebarSearchVisible \? navItems : navItems\.filter\(\(item\) => item\.icon !== "search"\)/);
});

test("B4: setup wizard runs four initial-setting steps before landing on ImportPage and expands extension steps", async () => {
  await withModules(["/src/pages/SetupWizard.tsx"], ({ SETUP_STEPS, setupStepLabel }) => {
    assert.deepEqual([...SETUP_STEPS], ["extension", "storage", "security", "presence"]);
    assert.equal(setupStepLabel("storage"), "初回セットアップ · 2 / 4");
    assert.equal(setupStepLabel("security"), "初回セットアップ · 3 / 4");
    assert.equal(setupStepLabel("presence"), "初回セットアップ · 4 / 4");
  });

  const boothSettings = readFileSync("src/components/BoothImportSettings.tsx", "utf8");
  assert.match(boothSettings, /<ExtensionInstructions collapsible=\{false\} \/>/);
  assert.match(boothSettings, /\{!requireChoice && \(/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /notify\(landing\.message, undefined, \{ persist: true \}\)/);
});

test("B5: viewState persistence, unified filterProjects, and conditional appSearchIndex entries", async () => {
  await withModules(
    ["/src/viewState.ts", "/src/unityProjects.ts", "/src/appSearchIndex.ts"],
    (
      { readViewState, writeViewState, readScrollTop, writeScrollTop, clearViewState },
      { filterProjects },
      { APP_SEARCH_ENTRIES, appEntryNote, appEntryTargets },
    ) => {
      clearViewState();
      assert.deepEqual(readViewState("avatars", { query: "", grouped: true }), { query: "", grouped: true });
      writeViewState("avatars", { query: "ライム", grouped: false });
      assert.deepEqual(readViewState("avatars", { query: "", grouped: true }), { query: "ライム", grouped: false });
      writeScrollTop("#/projects", 420);
      assert.equal(readScrollTop("#/projects"), 420);
      clearViewState();
      assert.equal(readScrollTop("#/projects"), 0);

      const projects = [
        { id: "p1", name: "ライム衣装プロジェクト", path: "C:\\VRC\\Lime", kind: "avatar", hidden: false, avatars: [{ id: "lime", name: "ライム" }] },
      ];
      assert.equal(filterProjects(projects, "らいむ ｖｒｃ", false, "all").length, 1);

      const filesEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "panel:files");
      assert.equal(filesEntry?.panelTab, "files");

      const bridgeEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "setting:settings-unity-bridge-folder");
      assert.ok(bridgeEntry);
      assert.match(appEntryNote(bridgeEntry, { builtinBrowser: false, extension: true, unityBridge: false }) ?? "", /Unity の中から使う/);
      assert.deepEqual(appEntryTargets(bridgeEntry, { builtinBrowser: false, extension: true, unityBridge: false }), { target: "settings-unity-bridge" });

      const mcpEntry = APP_SEARCH_ENTRIES.find((e) => e.key === "setting:settings-ai-agent-config");
      assert.ok(mcpEntry);
      assert.match(appEntryNote(mcpEntry, { builtinBrowser: false, extension: true, mcpEnabled: false }) ?? "", /AI エージェント連携/);
      assert.deepEqual(appEntryTargets(mcpEntry, { builtinBrowser: false, extension: true, mcpEnabled: false }), { target: "settings-ai-agent" });
    },
  );

  const settingsNav = readFileSync("src/components/SettingsNav.tsx", "utf8");
  assert.match(settingsNav, /settings-rail-search-btn/);

  const agentPerms = readFileSync("src/pages/AgentPermissionsPage.tsx", "utf8");
  assert.match(agentPerms, /nav\?\.bar/);
});

/** linkedom の画面を用意し、React を act の中で描く。各テストの終わりにサーバーを閉じる。 */
async function withDom(hash, run) {
  const { window } = parseHTML("<!doctype html><html><body><div id=\"root\"></div></body></html>");
  window.location = new URL(`http://127.0.0.1:1420/${hash}`);
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test", clipboard: { writeText: async () => {} } } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.getElementById("root"));
    try {
      await run({ server, act, createElement, root, window });
    } finally {
      await act(async () => { root.render(null); });
    }
  } finally {
    await server.close();
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const buttonNamed = (text) => [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === text);
const click = (window, node) => node.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));

test("B6: the search result 「ファイル（右パネル）」 opens the files tab in the right panel", async () => {
  await withDom("#/search", async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { RightPanelProvider, useRightPanel } = await server.ssrLoadModule("/src/components/RightPanel.tsx");
    const { SearchPage } = await server.ssrLoadModule("/src/pages/SearchPage.tsx");
    api.avatars = async () => [];
    api.productsByGenre = async () => ({ items: [], counts: {}, total: 0 });
    api.searchProductIds = async () => [];
    api.unityProjects = async () => ({ projects: [] });
    api.integrationStatus = async () => ({ mode: "extension" });
    api.unityBridgeStatus = async () => ({ enabled: false });
    api.mcpStatus = async () => ({ enabled: false });
    api.settings = async () => ({ rightPanelTabs: JSON.stringify({ tabs: ["preview"], active: 0 }) });
    api.updateSettings = async () => ({});

    const opened = [];
    let panelOpen = false;
    const shellPanel = {
      open: false,
      maximized: false,
      floating: false,
      width: 320,
      gates: {},
      fail(message) { throw new Error(message); },
      setOpen(next) { opened.push(next); panelOpen = next; },
      toggle() {},
      close() {},
      setMaximized() {},
      setFloating() {},
      resize() {},
      commitWidth() {},
      resetWidth() {},
      widenForPage() {},
    };
    let activeKind = null;
    function Probe() {
      const panel = useRightPanel();
      activeKind = panel.active?.kind ?? null;
      return null;
    }
    const shell = {
      revision: 0,
      refresh() {},
      notify() {},
      fail(message) { throw new Error(message); },
      builtinBrowser: false,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "ファイル",
      setSearchQuery() {},
      sidebarSearchVisible: true,
    };
    await act(async () => {
      root.render(
        createElement(RightPanelProvider, { value: shellPanel },
          createElement(ShellProvider, { value: shell }, createElement(SearchPage)),
          createElement(Probe)),
      );
      await wait(20);
    });
    await act(async () => { await wait(20); });
    assert.equal(activeKind, "preview", "the panel starts on the preview tab");

    const link = [...document.querySelectorAll(".app-search-link")].find((node) => node.textContent.includes("ファイル（右パネル）"));
    assert.ok(link, "the panel entry is listed");
    const before = window.location.hash;
    await act(async () => {
      click(window, link);
      await wait(10);
    });
    assert.deepEqual(opened, [true], "the closed panel is opened");
    assert.equal(panelOpen, true);
    assert.equal(activeKind, "files", "the files tab is selected");
    assert.equal(window.location.hash, before, "the page does not move");
  });
});

test("B7: scroll restore waits for the page to grow and stops once it can reach the saved spot", async () => {
  await withModules(["/src/viewState.ts"], async ({ restoreScrollTop }) => {
    // 一覧がまだ届かず短いページ。高さが足りるまで当て直し、届いたら保存した位置へ戻す。
    const pane = { scrollTop: 0, scrollHeight: 600, clientHeight: 500 };
    let settled = 0;
    restoreScrollTop(pane, 1200, { intervalMs: 5, timeoutMs: 1000, onSettled: () => settled++ });
    assert.equal(pane.scrollTop, 100, "the short page is scrolled as far as it goes");
    assert.equal(settled, 0, "the restore keeps waiting");
    await wait(20);
    pane.scrollHeight = 3000;
    await wait(20);
    assert.equal(pane.scrollTop, 1200, "the saved position comes back once the list is in");
    assert.equal(settled, 1);

    // 高さが足りないまま時間が来たら、行ける一番下で止める。
    const short = { scrollTop: 0, scrollHeight: 700, clientHeight: 500 };
    let shortSettled = 0;
    restoreScrollTop(short, 900, { intervalMs: 5, timeoutMs: 20, onSettled: () => shortSettled++ });
    await wait(60);
    assert.equal(short.scrollTop, 200);
    assert.equal(shortSettled, 1);

    // 利用者が動かしたら（返り値を呼んだら）、そこでやめて当て直さない。
    const user = { scrollTop: 0, scrollHeight: 600, clientHeight: 500 };
    let userSettled = 0;
    const stop = restoreScrollTop(user, 1200, { intervalMs: 5, timeoutMs: 1000, onSettled: () => userSettled++ });
    stop();
    stop();
    user.scrollTop = 40;
    user.scrollHeight = 3000;
    await wait(20);
    assert.equal(user.scrollTop, 40, "a cancelled restore leaves the user's position");
    assert.equal(userSettled, 1, "onSettled runs once");
  });
});

test("B8: the preview's product destination follows the same rule as Rust", async () => {
  await withModules(["/src/preview/api.ts"], async ({ dispatch }) => {
    assert.deepEqual(await dispatch("product_library_link", { boothId: "8800101" }), { kind: "asset", avatarId: null });
    assert.deepEqual(await dispatch("product_library_link", { boothId: "4876459" }), { kind: "avatar", avatarId: "lime" });
    assert.equal(await dispatch("product_library_link", { boothId: "0000000" }), null, "a product outside the library has none");
    await dispatch("set_product_excluded", { boothId: "8800101", excluded: true });
    try {
      assert.equal(await dispatch("product_library_link", { boothId: "8800101" }), null, "an excluded product has none");
    } finally {
      await dispatch("set_product_excluded", { boothId: "8800101", excluded: false });
    }
  });
});

test("B9: only one 「Unityで開く」 dialog runs at a time, and closing while a project opens does not bring it back", async () => {
  await withDom("#/", async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { useUnityOpen } = await server.ssrLoadModule("/src/components/UnityOpenDialog.tsx");
    const zip = (entries) => ({ path: "C:/Lib/1/pack.zip", kind: "zip", truncated: false, packages: entries.map((entry) => ({ entry, name: entry, size: 10 })) });
    let list = zip(["A.unitypackage", "B.unitypackage"]);
    api.unityPackages = async () => list;
    api.unityEditors = async () => ({ selectedPath: "C:/Unity/Unity.exe", selectedMissing: false, editors: [] });
    api.unityInstances = async () => [];
    api.unityPackageCheck = async () => { throw new Error("no check"); };
    api.prepareUnityPackages = async () => ({
      operationId: "op-b9",
      packages: [{ name: "A.unitypackage", size: 10, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
    });
    api.cancelUnityPackages = async () => {};
    api.launchUnityPackages = async () => { throw new Error("Unity が起動していません"); };
    api.productUnityProjects = async () => [{ id: "p1", name: "LimeOutfit", path: "C:/VRC/Lime", version: "2022.3.22f1", state: "ok", running: "closed" }];
    let finishOpen;
    api.openUnityProject = () => new Promise((resolve) => { finishOpen = resolve; });

    const hooks = {};
    function Opener({ name }) {
      const unity = useUnityOpen({ notify() {}, fail() {} });
      hooks[name] = unity;
      return unity.dialog;
    }
    await act(async () => {
      root.render(createElement("div", null, createElement(Opener, { name: "app" }), createElement(Opener, { name: "row" })));
    });
    const dialogs = () => document.querySelectorAll(".unity-open-overlay").length;

    await act(async () => { await hooks.app.open({ path: list.path, boothId: "1" }); });
    assert.equal(dialogs(), 1, "the first opener shows its dialog");
    await act(async () => { await hooks.row.open({ path: list.path, boothId: "1" }); });
    assert.equal(dialogs(), 1, "a second opener does not stack another dialog");
    await act(async () => { click(window, buttonNamed("キャンセル")); });
    assert.equal(dialogs(), 0);

    // 前の流れを閉じたら、ほかの場所からまた始められる。
    list = zip(["A.unitypackage"]);
    await act(async () => {
      await hooks.row.open({ path: list.path, boothId: "1" });
      await wait(10);
    });
    assert.ok(document.body.textContent.includes("Unity が起動していません"), "the not-running step lists projects to open");
    await act(async () => { click(window, buttonNamed("開く")); });
    assert.ok(buttonNamed("起動しています…"), "the pressed project shows it is starting");
    await act(async () => { click(window, buttonNamed("キャンセル")); });
    assert.equal(dialogs(), 0, "cancel closes while the project starts");
    await act(async () => {
      finishOpen({ alreadyOpen: false });
      await wait(10);
    });
    assert.equal(dialogs(), 0, "the dialog does not come back when the project finishes opening");
  });
});

test("B10: changing the year of a purchase history opened from an address writes the address too", async () => {
  await withDom("#/purchases?year=2025", async ({ server, act, createElement, root, window }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { PurchasesPage } = await server.ssrLoadModule("/src/pages/PurchasesPage.tsx");
    // 進捗の購読などは見本（preview）へ回る。先に読み込んでおき、終わったあとに取りに行かせない。
    await server.ssrLoadModule("/src/preview/api.ts");
    const requests = [];
    const status = { orders: 3, items: 3, pendingDetails: 0, complete: true, lastReadAt: null, showPrices: false, running: false };
    api.purchaseStatus = async () => status;
    api.purchaseHistory = async (request) => {
      requests.push(request);
      return { orders: [], total: 0, offset: 0, limit: 50, labels: [], groups: [], years: [2025, 2024], status };
    };
    const shell = {
      revision: 0,
      refresh() {},
      notify() {},
      fail(message) { throw new Error(message); },
      builtinBrowser: false,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery() {},
    };
    const render = async (year) => {
      await act(async () => {
        root.render(createElement(ShellProvider, { value: shell }, createElement(PurchasesPage, { view: "history", year })));
        await wait(20);
      });
      await act(async () => { await wait(10); });
    };
    await render(2025);
    assert.equal(requests.at(-1).year, 2025, "the year in the address filters the history");
    const yearSelect = [...document.querySelectorAll("select")].find((node) => node.textContent.includes("2025年"));
    assert.ok(yearSelect, "the year filter is open when the address names a year");
    await act(async () => {
      Object.defineProperty(yearSelect, "value", { configurable: true, value: "" });
      yearSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
      await wait(10);
    });
    assert.equal(window.location.hash, "#/purchases", "「すべて」 removes the year from the address");
    // 商品へ移って戻ると、アドレスから絞り込みを作り直す。年は残っていない。
    await render(undefined);
    assert.equal(requests.at(-1).year, null, "the history is no longer limited to 2025");
  });
});

test("B11: the search page checks remote files only after typing stops, and only for the first results", async () => {
  await withDom("#/search", async ({ server, act, createElement, root }) => {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { SearchPage, SEARCH_PROBE_LIMIT, SEARCH_PROBE_DELAY_MS } = await server.ssrLoadModule("/src/pages/SearchPage.tsx");
    const { DownloadsProvider } = await server.ssrLoadModule("/src/useDownloads.tsx");
    const downloads = { board: { entries: [] }, active: 0, start() {}, vanished: [], updateVanished() {}, dismissVanished() {} };
    const items = Array.from({ length: SEARCH_PROBE_LIMIT + 20 }, (_, index) => ({
      boothId: String(9000000 + index),
      title: `ワンピース ${index}`,
      shop: "テスト店",
      url: "",
      descriptionSnippet: "",
      thumbnailUrl: null,
      thumbnailPath: null,
      category: "outfit",
      genre: null,
      classificationPinned: false,
      isGeneric: false,
      confidence: null,
      viaBaseBody: false,
      localFiles: [],
      localFileCount: 0,
      variations: [],
      downloads: [{ variation: "", filename: `pack${index}.zip`, sizeBytes: 10, state: "missing", localPath: null, remotePath: null }],
      remoteConfigured: true,
      remoteChecked: false,
      isFree: false,
      isAdult: false,
    }));
    api.avatars = async () => [];
    api.productsByGenre = async (kind) => (kind === "asset" ? { items, counts: {}, total: items.length } : { items: [], counts: {}, total: 0 });
    api.searchProductIds = async () => [];
    api.unityProjects = async () => ({ projects: [] });
    api.integrationStatus = async () => ({ mode: "extension" });
    api.unityBridgeStatus = async () => ({ enabled: false });
    api.mcpStatus = async () => ({ enabled: false });
    const probed = [];
    api.probeRemoteProducts = async (ids) => {
      probed.push(ids);
      return [];
    };
    const render = async (searchQuery, settle) => {
      const shell = {
        revision: 0,
        refresh() {},
        notify() {},
        fail(message) { throw new Error(message); },
        builtinBrowser: false,
        refreshAccount() {},
        workInProgress: false,
        searchQuery,
        setSearchQuery() {},
        sidebarSearchVisible: true,
      };
      await act(async () => {
        root.render(
          createElement(ShellProvider, { value: shell }, createElement(DownloadsProvider, { value: downloads }, createElement(SearchPage))),
        );
        await wait(settle);
      });
    };
    // 1 文字ずつ打つ間は確かめない。
    await render("ワ", 30);
    await render("ワン", 30);
    await render("ワンピ", 30);
    assert.equal(probed.length, 0, "no remote check while typing");
    await render("ワンピ", SEARCH_PROBE_DELAY_MS + 100);
    assert.equal(probed.length, 1, "one check after typing stops");
    assert.equal(probed[0].length, SEARCH_PROBE_LIMIT, "only the first results are checked");
    assert.equal(document.querySelectorAll(".search-group .stack > *").length, items.length, "every hit is still listed");
  });
});

test("B12: 「未ダウンロード」 leaves out products without file information", async () => {
  await withModules(["/src/pages/AvatarDetailPage.tsx"], ({ matchesItemStatus }) => {
    const file = (state) => ({ variation: "", filename: `${state}.zip`, sizeBytes: 1, state, localPath: null, remotePath: null });
    const item = (downloads, localFileCount = 0) => ({ boothId: "1", downloads, localFileCount });
    const none = () => false;
    assert.equal(matchesItemStatus(item([file("missing")]), "missing", none, null), true);
    assert.equal(matchesItemStatus(item([]), "missing", none, null), false, "no file information is not 「未ダウンロード」");
    assert.equal(matchesItemStatus(item([file("remote")]), "missing", none, null), false);
    assert.equal(matchesItemStatus(item([file("missing")]), "local", () => true, null), true, "a file received in this session counts as local");
    assert.equal(matchesItemStatus(item([file("remote")]), "remote", none, null), true);
    assert.equal(matchesItemStatus(item([file("remote")], 1), "remote", none, null), false);
    assert.equal(matchesItemStatus(item([]), "notInstalled", none, new Map([["1", "installed"]])), false);
    assert.equal(matchesItemStatus(item([]), "notInstalled", none, new Map()), true);
  });
});
