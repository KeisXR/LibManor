import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

/**
 * Virtual replacement for `../assetSets` so right-panel tests can drive `SetController`
 * directly against the `src/assetSetTypes.ts` contract regardless of backend setup.
 */
const VIRTUAL_ASSET_SETS_ID = "\0virtual:test-asset-sets";
const VIRTUAL_ASSET_SETS_CODE = `
import { createContext, createElement, useContext } from "react";
const Ctx = createContext(null);
export function TestAssetSetsProvider({ value, children }) {
  return createElement(Ctx.Provider, { value }, children);
}
export function useAssetSets() {
  return useContext(Ctx);
}
export function SetCover({ set, size = 40, className = "" }) {
  return createElement("span", {
    className: ["test-set-cover", className].filter(Boolean).join(" "),
    "data-set-cover": set.id,
    "data-cover-size": String(size),
  }, set.name.slice(0, 1));
}
`;

function testAssetSetsPlugin() {
  return {
    name: "test-asset-sets-mock",
    enforce: "pre",
    resolveId(source) {
      if (source === "../assetSets" || source === "./assetSets" || source === "/src/assetSets" || source === "/src/assetSets.tsx") {
        return VIRTUAL_ASSET_SETS_ID;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_ASSET_SETS_ID) return VIRTUAL_ASSET_SETS_CODE;
      return null;
    },
  };
}

function makeItem(boothId, title, genre = "outfit", shop = "Test Shop") {
  return {
    boothId,
    title,
    shop,
    url: `https://booth.pm/ja/items/${boothId}`,
    descriptionSnippet: "",
    thumbnailUrl: null,
    thumbnailPath: null,
    category: "outfit",
    genre,
    classificationPinned: false,
    isGeneric: false,
    confidence: 1,
    viaBaseBody: false,
    localFiles: [],
    localFileCount: 0,
    variations: [],
    downloads: [],
    isFree: false,
    isAdult: false,
    unpublished: false,
    purchased: true,
    purchaseUnverified: false,
    remoteConfigured: false,
    remoteChecked: false,
    remoteReachable: false,
    purchasedEditions: { mode: "auto", avatarIds: [] },
    editionUnset: false,
  };
}

function makeSampleData() {
  const items = {
    "101": makeItem("101", "セーラーワンピース", "outfit", "atelier umi"),
    "102": makeItem("102", "シルキーボブ", "hair", "melt hair"),
    "103": makeItem("103", "いつものライト", "gimmick", "Light Lab"),
    "104": makeItem("104", "サテンのリボン", "accessory", "Fleur"),
  };
  const avatars = [
    {
      id: "av-manuka",
      displayName: "マヌカ",
      baseBody: null,
      baseBodyName: null,
      aliases: [],
      isBuiltin: false,
      isPlaceholder: false,
      owned: true,
      thumbnailPath: null,
      thumbnailUrl: null,
      outfitCount: 2,
      hairCount: 1,
      gimmickCount: 1,
      genericCount: 0,
    },
  ];
  const sets = [
    {
      id: "set-spring",
      name: "マヌカ 春改変",
      avatarIds: ["av-manuka"],
      pinned: true,
      coverPath: null,
      created: 200,
      updated: 200,
      entries: [
        { boothId: "101", files: ["SailorDress_Manuka.unitypackage"] },
      ],
      folders: [
        {
          id: "folder-gimmick",
          name: "いつものギミック",
          parentId: "set-gimmick-parent",
          pending: 2,
          entries: [
            { boothId: "103", files: ["Light_v2.unitypackage"] },
          ],
        },
      ],
    },
    {
      id: "set-winter",
      name: "冬のお出かけ",
      avatarIds: [],
      pinned: false,
      coverPath: null,
      created: 100,
      updated: 100,
      entries: [
        { boothId: "102", files: [] },
      ],
      folders: [],
    },
  ];
  return { items, avatars, sets };
}

test("assetSetPanel pure helpers: drag MIME + title, stable created ordering, pending badges, CSS tokens, and editing snapshot/restore", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const helper = await server.ssrLoadModule("/src/assetSetPanel.ts");
    const panel = await server.ssrLoadModule("/src/rightPanel.ts");
    const { items, avatars, sets } = makeSampleData();

    // Drag MIME reading (ID + title) and local putEntryIfMissing removed
    assert.equal(helper.PRODUCT_DRAG_MIME, "application/x-vrclibman-product");
    assert.equal(helper.PRODUCT_TITLE_DRAG_MIME, "application/x-vrclibman-product-title");
    assert.equal(helper.putEntryIfMissing, undefined, "local putEntryIfMissing removed in favor of controller.drop");
    assert.equal(helper.hasProductDrag({ types: ["text/plain", "application/x-vrclibman-product"] }), true);
    assert.equal(helper.hasProductDrag({ types: ["text/plain"] }), false);
    for (const [proposed, expected] of [["move", "move"], ["copy", "copy"], ["none", "copy"]]) {
      const dt = { dropEffect: proposed };
      helper.acceptProductDrop(dt);
      assert.equal(dt.dropEffect, expected, "keep the native WebView drag operation");
    }
    assert.equal(helper.readDraggedProductId({ getData: (t) => (t === helper.PRODUCT_DRAG_MIME ? " 104 " : "999") }), "104");
    assert.equal(helper.readDraggedProductId({ getData: () => "" }), null);
    assert.equal(
      helper.readDraggedProductTitle({
        getData: (t) => (t === helper.PRODUCT_TITLE_DRAG_MIME ? " サテンのリボン " : "ignored"),
      }),
      "サテンのリボン",
    );
    assert.equal(helper.readDraggedProductTitle({ getData: () => "   " }), undefined);
    assert.equal(helper.readDraggedProductTitle(null), undefined);

    // Incoming parent pending counts
    assert.equal(helper.folderPendingCount(sets[0].folders[0]), 2);
    assert.equal(helper.folderPendingCount({ id: "f", name: "x", parentId: null, entries: [] }), 0);
    assert.equal(helper.setPendingCount(sets[0]), 2);
    assert.equal(helper.setPendingCount(sets[1]), 0);

    // Stable set browse ordering: pinned first, then created desc (ignoring updated), then name, then id
    const ordered = helper.sortSetsForBrowse([
      { id: "set-b", name: "同じ名前", avatarIds: [], pinned: false, coverPath: null, created: 50, updated: 9999, entries: [], folders: [] },
      { id: "set-a", name: "同じ名前", avatarIds: [], pinned: false, coverPath: null, created: 50, updated: 1, entries: [], folders: [] },
      { id: "set-new", name: "新しいセット", avatarIds: [], pinned: false, coverPath: null, created: 300, updated: 10, entries: [], folders: [] },
      { id: "set-pin-old", name: "ピン古", avatarIds: [], pinned: true, coverPath: null, created: 10, updated: 99999, entries: [], folders: [] },
      { id: "set-pin-new", name: "ピン新", avatarIds: [], pinned: true, coverPath: null, created: 500, updated: 5, entries: [], folders: [] },
    ]);
    assert.deepEqual(
      ordered.map((s) => s.id),
      ["set-pin-new", "set-pin-old", "set-new", "set-a", "set-b"],
      "sortSetsForBrowse uses pinned -> created desc -> name -> id without jumping on updated",
    );

    // CSS rule: assetSetPanel.css uses neutral tokens, never --line-accent or --line-selection
    const panelCss = readFileSync("src/assetSetPanel.css", "utf8");
    assert.doesNotMatch(panelCss, /--line-accent|--line-selection/, "assetSetPanel.css must use neutral tokens");
    assert.match(panelCss, /--selection-outline/, "assetSetPanel.css uses --selection-outline for drop highlights");

    // Filtering & grouping
    assert.equal(helper.setAvatarSummary(sets[0], avatars), "マヌカ");
    assert.equal(helper.setAvatarSummary(sets[1], avatars), "汎用");
    assert.deepEqual(
      helper.filterSets(sets, avatars, items, "いつものライト").map((s) => s.id),
      ["set-spring"],
    );
    assert.deepEqual(
      helper.filterSets(sets, avatars, items, "汎用").map((s) => s.id),
      ["set-winter"],
    );

    // Split ratio clamping
    assert.equal(helper.clampSplitRatio(0.1), helper.SET_SPLIT_RATIO.min);
    assert.equal(helper.clampSplitRatio(0.95), helper.SET_SPLIT_RATIO.max);
    assert.equal(helper.clampSplitRatio(Number.NaN), helper.SET_SPLIT_RATIO.default);

    // Editing start / unpin / finish planning
    const onlySets = panel.parseRightPanelTabs('{"tabs":["sets"],"active":0}');
    const started = helper.planEditingStart(true, onlySets, {});
    assert.equal(started.snapshot.wasOpen, true);
    assert.equal(started.snapshot.previousActiveId, onlySets.activeId);
    assert.ok(started.snapshot.addedPreviewId, "auto-adds preview when only sets tab existed");
    assert.equal(panel.activeTab(started.nextTabs)?.kind, "preview");

    const unpinned = helper.planUnpinEditing(started.nextTabs, {});
    assert.equal(panel.activeTab(unpinned)?.kind, "sets");

    const finished = helper.planEditingFinish(unpinned, started.snapshot);
    assert.equal(finished.nextOpen, true);
    assert.deepEqual(finished.nextTabs.tabs.map((t) => t.kind), ["sets"]);
    assert.equal(finished.nextTabs.activeId, onlySets.activeId);

    // Starting from a closed panel on files keeps files and restores closed state on finish
    const onFiles = panel.parseRightPanelTabs('{"tabs":["files"],"active":0}');
    const startedClosed = helper.planEditingStart(false, onFiles, {});
    assert.equal(startedClosed.snapshot.wasOpen, false);
    assert.equal(startedClosed.snapshot.addedPreviewId, null);
    assert.equal(panel.activeTab(startedClosed.nextTabs)?.kind, "files");
    const finishedClosed = helper.planEditingFinish(startedClosed.nextTabs, startedClosed.snapshot);
    assert.equal(finishedClosed.nextOpen, false);
    assert.equal(panel.activeTab(finishedClosed.nextTabs)?.kind, "files");
  } finally {
    await server.close();
  }
});

test("right panel asset sets integration: Sets tab, editing pin/resize/collapse/unpin/finish, drag-drop, and WebView cover safety", async (t) => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://localhost:1420/");
  window.HTMLInputElement.prototype.select = () => {};
  window.HTMLElement.prototype.scrollTo = () => {};
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
    "EventTarget",
    "MutationObserver",
  ]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const boxes = new WeakMap();
  let viewportHeight = 400;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute?.("data-browser-panel-viewport")) return rect(820, 120, 400, viewportHeight);
    if (this.classList?.contains("right-panel")) return rect(800, 0, 420, 760);
    if (this.classList?.contains("right-panel-head")) return rect(800, 0, 420, 48);
    return boxes.get(this) ?? rect(0, 0, 0, 0);
  };

  const { act, createElement, useCallback, useMemo, useState } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    plugins: [testAssetSetsPlugin()],
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  let root;

  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const preview = await server.ssrLoadModule("/src/preview/browser.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { TestAssetSetsProvider } = await server.ssrLoadModule(VIRTUAL_ASSET_SETS_ID);
    const { RightPanelColumn, RightPanelProvider, useRightPanel, useRightPanelState } = await server.ssrLoadModule(
      "/src/components/RightPanel.tsx",
    );

    const settings = {
      ...(await api.settings()),
      previewPane: false,
      rightPanelTabs: '{"tabs":["preview"],"active":0}',
    };
    api.settings = async () => settings;
    api.updateSettings = async (patch) => Object.assign(settings, patch);
    api.cacheProductPreview = async () => null;
    api.productUnityInstalls = async () => [];
    api.listDirectory = async () => ({
      path: "C:\\Lib",
      parent: "C:\\",
      library: "C:\\Lib",
      remote: null,
      insideLibrary: true,
      entries: [],
      truncated: false,
    });

    const failures = [];
    const dispatches = [];
    const drops = [];
    const removes = [];
    const syncs = [];
    const shell = {
      revision: 0,
      refresh() {},
      notify() {},
      fail: (message) => failures.push(message),
      builtinBrowser: true,
      refreshAccount() {},
      workInProgress: false,
    };

    let controllerHandle;
    let panelHandle;
    let dockedFlag = true;
    let rerenderHarness;
    let setSetsHandle;

    function Probe() {
      panelHandle = useRightPanel();
      return null;
    }

    function Harness() {
      const sample = useMemo(() => makeSampleData(), []);
      const [sets, setSets] = useState(sample.sets);
      setSetsHandle = setSets;
      const [editing, setEditing] = useState(null);
      const [, setBump] = useState(0);
      rerenderHarness = () => setBump((n) => n + 1);

      const dispatch = useCallback(async (action) => {
        dispatches.push(action);
        if (action.type === "put") {
          setSets((current) =>
            current.map((set) => {
              if (set.id !== action.setId) return set;
              if (action.folderId) {
                return {
                  ...set,
                  folders: set.folders.map((folder) =>
                    folder.id === action.folderId
                      ? { ...folder, entries: [...folder.entries.filter((e) => e.boothId !== action.entry.boothId), action.entry] }
                      : folder,
                  ),
                };
              }
              return {
                ...set,
                entries: [...set.entries.filter((e) => e.boothId !== action.entry.boothId), action.entry],
              };
            }),
          );
        } else if (action.type === "remove") {
          setSets((current) =>
            current.map((set) => {
              if (set.id !== action.setId) return set;
              if (action.folderId) {
                return {
                  ...set,
                  folders: set.folders.map((folder) =>
                    folder.id === action.folderId
                      ? { ...folder, entries: folder.entries.filter((e) => e.boothId !== action.boothId) }
                      : folder,
                  ),
                };
              }
              return { ...set, entries: set.entries.filter((e) => e.boothId !== action.boothId) };
            }),
          );
        }
        return action.setId ?? null;
      }, []);

      const drop = useCallback(
        async (target, boothId, title) => {
          drops.push({ target, boothId, title });
          let added = false;
          setSets((current) =>
            current.map((set) => {
              if (set.id !== target.setId) return set;
              if (target.folderId) {
                return {
                  ...set,
                  folders: set.folders.map((folder) => {
                    if (folder.id !== target.folderId) return folder;
                    if (folder.entries.some((e) => e.boothId === boothId)) return folder;
                    added = true;
                    return { ...folder, entries: [...folder.entries, { boothId, files: [] }] };
                  }),
                };
              }
              if (set.entries.some((e) => e.boothId === boothId)) return set;
              added = true;
              return { ...set, entries: [...set.entries, { boothId, files: [] }] };
            }),
          );
          return added;
        },
        [],
      );

      const remove = useCallback((target, entry) => {
        removes.push({ target, entry });
        setSets((current) =>
          current.map((set) => {
            if (set.id !== target.setId) return set;
            if (target.folderId) {
              return {
                ...set,
                folders: set.folders.map((folder) =>
                  folder.id === target.folderId
                    ? { ...folder, entries: folder.entries.filter((e) => e.boothId !== entry.boothId) }
                    : folder,
                ),
              };
            }
            return { ...set, entries: set.entries.filter((e) => e.boothId !== entry.boothId) };
          }),
        );
      }, []);

      const controller = useMemo(
        () => ({
          sets,
          items: sample.items,
          avatars: sample.avatars,
          editing,
          start: (target) => setEditing(target),
          finish: () => setEditing(null),
          dispatch,
          drop,
          remove,
          choose: () => {},
          toggle: () => {},
          form: () => {},
          sync: (setId, folderId) => syncs.push({ setId, folderId }),
        }),
        [sets, sample, editing, dispatch, drop, remove],
      );
      controllerHandle = controller;

      const rightPanel = useRightPanelState(shell.fail, { builtinBrowser: true });
      return createElement(
        ShellProvider,
        { value: shell },
        createElement(
          TestAssetSetsProvider,
          { value: controller },
          createElement(
            RightPanelProvider,
            { value: rightPanel },
            createElement(Probe),
            createElement(RightPanelColumn, { panel: rightPanel, docked: dockedFlag, canDock: true, width: 320, maxWidth: 600 }),
          ),
        ),
      );
    }

    const click = async (node) => {
      assert.ok(node && !node.disabled, "clickable button exists");
      await act(async () => {
        node.dispatchEvent(new window.Event("click", { bubbles: true }));
        await tick();
      });
    };
    const wait = async (check, label = "") => {
      for (let i = 0; i < 100; i += 1) {
        if (check()) return;
        await act(tick);
      }
      assert.fail(`Condition did not settle: ${label}`);
    };
    const keydown = async (node, key) => {
      await act(async () => {
        const event = new window.Event("keydown", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "key", { value: key });
        node.dispatchEvent(event);
        await tick();
      });
    };
    const dropProduct = async (node, boothId, draggedTitle) => {
      await act(async () => {
        const types = ["application/x-vrclibman-product"];
        if (draggedTitle) types.push("application/x-vrclibman-product-title");
        const dataTransfer = {
          types,
          dropEffect: "none",
          getData: (type) => {
            if (type === "application/x-vrclibman-product") return boothId;
            if (type === "application/x-vrclibman-product-title") return draggedTitle ?? "";
            return "";
          },
        };
        const over = new window.Event("dragover", { bubbles: true, cancelable: true });
        Object.defineProperty(over, "dataTransfer", { value: dataTransfer });
        node.dispatchEvent(over);
        assert.equal(over.defaultPrevented, true, "product dragover accepted");
        const drop = new window.Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
        node.dispatchEvent(drop);
        await tick();
      });
    };

    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(Harness));
      await tick();
    });

    await t.test("editing null -> target auto-opens closed right panel, pins set at bottom, and finish restores closed state", async () => {
      assert.equal(panelHandle.open, false);
      assert.equal(document.querySelector("#right-panel"), null);

      await act(async () => {
        controllerHandle.start({ setId: "set-spring" });
        await tick();
      });

      assert.equal(panelHandle.open, true, "panel auto-opened");
      assert.equal(panelHandle.setPinned, true, "set pinned at bottom");
      assert.ok(document.querySelector(".right-panel.has-pinned-set"));
      assert.ok(document.querySelector(".asset-set-pinned"));
      assert.ok(document.querySelector(".resize-separator.asset-set-split-separator"));
      assert.equal(document.querySelector(".asset-set-pinned-title").textContent, "マヌカ 春改変");
      assert.equal(document.querySelector(".asset-set-pinned-count").textContent, "1点");
      assert.equal(document.querySelector(".asset-set-kicker-text").textContent, "マヌカ");
      assert.match(document.querySelector(".asset-set-pinned").textContent, /セーラーワンピース/);
      // Collapse chevron uses currentColor stroke and no fill
      const collapseSvg = document.querySelector('[aria-label="セットを折りたたむ"] svg');
      assert.equal(collapseSvg.getAttribute("fill"), "none");
      assert.equal(collapseSvg.getAttribute("stroke"), "currentColor");

      // Resize with keyboard ArrowUp / Home
      const sep = document.querySelector(".asset-set-split-separator");
      const beforeRatio = panelHandle.setSplitRatio;
      await keydown(sep, "ArrowUp");
      assert.ok(panelHandle.setSplitRatio > beforeRatio, "ArrowUp enlarges bottom set pane");
      await keydown(sep, "Home");
      assert.equal(panelHandle.setSplitRatio, 0.45, "Home resets split ratio");

      // Collapse and expand
      await click(document.querySelector('[aria-label="セットを折りたたむ"]'));
      assert.equal(panelHandle.setCollapsed, true);
      assert.equal(document.querySelector(".asset-set-split-separator"), null, "splitter hidden while collapsed");
      assert.ok(document.querySelector(".asset-set-pinned.is-collapsed"));
      await click(document.querySelector('[aria-label="セットを展開"]'));
      assert.equal(panelHandle.setCollapsed, false);
      assert.ok(document.querySelector(".asset-set-split-separator"));

      // Finish restores prior closed state
      const finishBtn = [...document.querySelectorAll(".asset-set-pinned button")].find((b) => b.textContent === "完了");
      await click(finishBtn);
      assert.equal(controllerHandle.editing, null);
      assert.equal(panelHandle.open, false, "finish restores closed panel");
      assert.equal(document.querySelector("#right-panel"), null);
    });

    await t.test("Sets tab via + menu is view-only browse/switch; explicit 商品を追加 starts root or folder editing; browsing another set does not auto-switch", async () => {
      await act(async () => {
        panelHandle.setOpen(true);
        await tick();
      });

      // Add Sets tab via + menu
      await click(document.querySelector('[aria-label="タブを追加"]'));
      const setsMenuItem = [...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "セット");
      assert.ok(setsMenuItem, "Sets item appears in + menu");
      await click(setsMenuItem);
      assert.equal(panelHandle.active?.kind, "sets");
      assert.match(settings.rightPanelTabs, /"sets"/, "sets tab persisted");

      // Incoming parent pending badge appears on browse row
      const springBtn = [...document.querySelectorAll(".asset-set-browse-btn")].find((b) =>
        b.textContent.includes("マヌカ 春改変"),
      );
      assert.match(springBtn.textContent, /派生元の更新 2 件/, "browse row shows incoming parent update badge");
      await click(springBtn);
      assert.equal(controllerHandle.editing, null, "browsing set must not start editing");
      assert.match(document.querySelector(".asset-set-tab").textContent, /いつものギミック/);

      // BackArrowGlyph & ChevronGlyph use currentColor stroke and no fill
      const backBtnInitial = [...document.querySelectorAll(".asset-set-tab-nav button")].find((b) =>
        b.textContent.includes("一覧"),
      );
      const backSvg = backBtnInitial.querySelector("svg");
      assert.equal(backSvg.getAttribute("fill"), "none", "BackArrowGlyph has no fill");
      assert.equal(backSvg.getAttribute("stroke"), "currentColor", "BackArrowGlyph uses currentColor stroke");
      const switchChevron = document.querySelector(".asset-set-switcher button svg");
      assert.equal(switchChevron.getAttribute("fill"), "none", "ChevronGlyph has no fill");
      assert.equal(switchChevron.getAttribute("stroke"), "currentColor", "ChevronGlyph uses currentColor stroke");

      // Folder pending badge in Sets tab opens sync
      const folderSection = document.querySelector('[data-set-target="set-spring:folder-gimmick"]');
      const folderPendingBtn = folderSection.querySelector(".asset-set-pending-badge");
      assert.ok(folderPendingBtn && folderPendingBtn.textContent.includes("変更を確認 2 件"));
      await click(folderPendingBtn);
      assert.deepEqual(syncs.at(-1), { setId: "set-spring", folderId: "folder-gimmick" });

      // Explicit 商品を追加 on folder starts editing that folder; pinned pane makes editing folder PRIMARY
      const folderAddBtn = [...folderSection.querySelectorAll("button")].find((b) => b.textContent === "商品を追加");
      await click(folderAddBtn);
      assert.deepEqual(controllerHandle.editing, { setId: "set-spring", folderId: "folder-gimmick" });
      assert.equal(panelHandle.setPinned, true);
      assert.equal(panelHandle.active?.kind, "preview", "switches upper tab from sets to preview when pinning");
      assert.equal(document.querySelector(".asset-set-pinned-title").textContent, "いつものギミック", "editing folder is primary title in pinned pane");
      assert.equal(document.querySelector(".asset-set-kicker-text").textContent, "マヌカ 春改変", "parent set is secondary context");
      assert.equal(document.querySelector(".asset-set-pinned-count").textContent, "1点", "count stays dedicated and visible");
      assert.match(document.querySelector(".asset-set-pinned").textContent, /いつものライト/);
      const pinnedPendingBtn = document.querySelector(".asset-set-pinned .asset-set-pending-badge");
      assert.ok(pinnedPendingBtn && pinnedPendingBtn.textContent.includes("変更を確認 2 件"));
      assert.match(document.querySelector(".asset-set-target-strip").textContent, /\+2/);

      // While pinned, switching upper tab to Sets viewing editing set itself shows NO redundant banner and NO duplicate 完了 button
      await act(async () => {
        panelHandle.openKind("sets");
        await tick();
      });
      assert.equal(document.querySelector(".asset-set-editing-banner"), null, "no redundant banner when viewing editing set while pinned");
      const finishBtnsWhilePinned = [...document.querySelectorAll("#right-panel button")].filter((b) => b.textContent === "完了");
      assert.equal(finishBtnsWhilePinned.length, 1, "only one 完了 button in right panel while pinned");

      // Unpin to Sets tab keeps editing active, and STILL hides redundant editing banner when viewing editing set itself!
      await click(document.querySelector('[aria-label="固定解除"]'));
      assert.equal(panelHandle.setPinned, false);
      assert.equal(panelHandle.active?.kind, "sets");
      assert.deepEqual(controllerHandle.editing, { setId: "set-spring", folderId: "folder-gimmick" });
      assert.equal(
        document.querySelector(".asset-set-editing-banner"),
        null,
        "never show redundant editing banner when viewing editing set itself even when unpinned",
      );
      const unpinnedSectionFinish = [...document.querySelectorAll('[data-set-target="set-spring:folder-gimmick"] button')].filter(
        (b) => b.textContent === "完了",
      );
      assert.equal(unpinnedSectionFinish.length, 1, "unpinned editing section provides 完了 once");

      // Going back to set list DOES show editing banner
      const backBtn = [...document.querySelectorAll(".asset-set-tab-nav button")].find((b) => b.textContent.includes("一覧"));
      await click(backBtn);
      assert.ok(document.querySelector(".asset-set-editing-banner"), "editing banner shown when browsing set list");

      // Browse another set ("冬のお出かけ") in Sets tab -> MUST NOT auto-switch editing and keeps banner!
      const winterBtn = [...document.querySelectorAll(".asset-set-browse-btn")].find((b) =>
        b.textContent.includes("冬のお出かけ"),
      );
      await click(winterBtn);
      assert.deepEqual(
        controllerHandle.editing,
        { setId: "set-spring", folderId: "folder-gimmick" },
        "browsing another set must not auto-switch editing",
      );
      assert.ok(document.querySelector(".asset-set-editing-banner"), "editing banner shown when browsing a different set");

      // Re-pin from the editing banner
      const rePinBtn = [...document.querySelectorAll(".asset-set-editing-banner button")].find((b) => b.textContent === "下に固定");
      await click(rePinBtn);
      assert.equal(panelHandle.setPinned, true);

      // Closing right panel keeps editing active
      await click(document.querySelector('[aria-label="右パネルを閉じる"]'));
      assert.equal(panelHandle.open, false);
      assert.deepEqual(
        controllerHandle.editing,
        { setId: "set-spring", folderId: "folder-gimmick" },
        "closing panel must keep editing active",
      );

      // Finish restores panel open state (panel was open before editing started) and previous Sets tab
      await act(async () => {
        controllerHandle.finish();
        await tick();
      });
      assert.equal(panelHandle.open, true, "finish restores panel open state");
      assert.equal(panelHandle.setPinned, false);
      assert.equal(panelHandle.active?.kind, "sets", "finish restores previous active tab");
    });

    await t.test("rows preview items, remove via controller.remove with full entry, and drops route via controller.drop with title", async () => {
      // Currently on Sets tab viewing set-winter; switch back to set-spring via switcher menu (role="menu")
      const switchBtn = [...document.querySelectorAll(".asset-set-switcher button")].find((b) =>
        b.textContent.includes("セットを切り替え"),
      );
      await click(switchBtn);
      const menu = document.querySelector('.asset-set-menu-popover[role="menu"]');
      assert.ok(menu, "switcher opens a role=menu popover for WebView cover safety");
      const springOpt = [...menu.querySelectorAll('[role="menuitemradio"]')].find((b) =>
        b.textContent.includes("マヌカ 春改変"),
      );
      await click(springOpt);

      // Drop on root -> routes via controller.drop with dragged title (no direct dispatch)
      dispatches.length = 0;
      drops.length = 0;
      removes.length = 0;
      const rootSection = document.querySelector('[data-set-target="set-spring"]');
      await dropProduct(rootSection, "101", "セーラーワンピース");
      assert.equal(dispatches.length, 0);
      assert.deepEqual(drops.at(-1), { target: { setId: "set-spring" }, boothId: "101", title: "セーラーワンピース" });

      // Drop new boothId "104" with dragged title on root -> routes via controller.drop
      await dropProduct(rootSection, "104", "サテンのリボン（外部ドラッグ）");
      assert.deepEqual(drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "104",
        title: "サテンのリボン（外部ドラッグ）",
      });
      assert.equal(document.querySelector(".asset-set-pinned-notice"), null, "no duplicate local drop notice");

      // Drop new boothId "104" on folder -> routes via controller.drop with folderId and fallback title from items
      const folderSection = document.querySelector('[data-set-target="set-spring:folder-gimmick"]');
      await dropProduct(folderSection, "104");
      assert.deepEqual(drops.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        boothId: "104",
        title: "サテンのリボン",
      });

      // Remove row from folder -> calls controller.remove WITH folderId and full SetEntry (including files!)
      const folderRemove = folderSection.querySelector('[aria-label="いつものライトを外す"]');
      await click(folderRemove);
      assert.deepEqual(removes.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        entry: { boothId: "103", files: ["Light_v2.unitypackage"] },
      });

      // Remove row from root -> calls controller.remove WITHOUT folderId and full SetEntry
      const rootRemove = rootSection.querySelector('[aria-label="サテンのリボンを外す"]');
      await click(rootRemove);
      assert.deepEqual(removes.at(-1), {
        target: { setId: "set-spring" },
        entry: { boothId: "104", files: [] },
      });

      // Click row to preview product -> opens Preview tab with that item
      const rowPick = rootSection.querySelector('[data-booth-id="101"] .asset-set-row-pick');
      await click(rowPick);
      assert.equal(panelHandle.active?.kind, "preview");
      assert.equal(panelHandle.preview?.item?.boothId, "101");
    });

    await t.test("WebView geometry & cover safety when set is pinned under docked browser tab", async () => {
      preview.resetPreviewBrowser();
      await act(async () => {
        preview.previewBrowserAction({ kind: "newTab", hostId: "panel", url: "https://booth.pm/ja/items/101" });
        await tick();
      });
      await act(async () => {
        await tick();
        await tick();
      });
      assert.equal(panelHandle.active?.kind, "web");
      assert.ok(document.querySelector(".browser-panel-viewport"));

      // Pin set under WebView
      viewportHeight = 260;
      await act(async () => {
        controllerHandle.start({ setId: "set-spring" });
        await tick();
      });
      assert.equal(panelHandle.active?.kind, "web", "WebView tab remains active above pinned set");
      assert.equal(panelHandle.setPinned, true);
      await wait(() => preview.previewBrowserPanelArea().area?.height === 260, "WebView viewport updates to split height");
      assert.equal(preview.previewBrowserPanelArea().visible, true);

      // Dragging horizontal splitter hides native WebView until pointerup
      const sep = document.querySelector(".resize-separator.asset-set-split-separator");
      assert.ok(sep);
      await act(async () => {
        const down = new window.Event("pointerdown", { bubbles: true });
        Object.defineProperty(down, "button", { value: 0 });
        Object.defineProperty(down, "pointerId", { value: 1 });
        Object.defineProperty(down, "clientY", { value: 400 });
        sep.dispatchEvent(down);
        await tick();
      });
      await wait(() => preview.previewBrowserPanelArea().visible === false, "native WebView hidden during splitter drag");

      viewportHeight = 320;
      await act(async () => {
        const up = new window.Event("pointerup", { bubbles: true });
        Object.defineProperty(up, "pointerId", { value: 1 });
        Object.defineProperty(up, "clientY", { value: 440 });
        sep.dispatchEvent(up);
        await tick();
      });
      await wait(() => preview.previewBrowserPanelArea().visible === true, "native WebView shown after splitter drag");
      await wait(() => preview.previewBrowserPanelArea().area?.height === 320, "new WebView viewport height reported");

      // Switch root -> folder inside pinned pane via inline pill strip (no native select popup over WebView)
      const folderPill = [...document.querySelectorAll(".asset-set-target-pill")].find((b) =>
        b.textContent.includes("いつものギミック"),
      );
      await click(folderPill);
      assert.deepEqual(controllerHandle.editing, { setId: "set-spring", folderId: "folder-gimmick" });

      // Drop onto the Sets tab in the tab strip routes via controller.drop with dragged title
      const setsTabEl = document.querySelector('[data-tab-kind="sets"]');
      assert.ok(setsTabEl);
      assert.match(setsTabEl.textContent, /セット/, "right panel tab keeps セット label");
      drops.length = 0;
      await dropProduct(setsTabEl, "103", "いつものライト");
      assert.deepEqual(drops.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        boothId: "103",
        title: "いつものライト",
      });
      await dropProduct(setsTabEl, "104", "サテンのリボン");
      assert.deepEqual(drops.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        boothId: "104",
        title: "サテンのリボン",
      });

      // Remove inside pinned pane routes via controller.remove with full SetEntry
      removes.length = 0;
      const pinnedRemove = document.querySelector('.asset-set-pinned [aria-label="サテンのリボンを外す"]');
      await click(pinnedRemove);
      assert.deepEqual(removes.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        entry: { boothId: "104", files: [] },
      });

      // Floating panel does NOT collapse to compact note while set is pinned
      dockedFlag = false;
      await act(async () => {
        panelHandle.openKind("preview");
        panelHandle.publishPreview({ item: null, clear() {} });
        rerenderHarness();
        await tick();
      });
      const floatEl = document.querySelector(".right-panel-float");
      assert.ok(floatEl && !floatEl.classList.contains("compact"), "floating panel stays full size while set is pinned");

      await act(async () => {
        controllerHandle.finish();
        await tick();
      });

      // Empty Sets tab uses standardized 新規セット label
      await act(async () => {
        setSetsHandle([]);
        panelHandle.openKind("sets");
        await tick();
      });
      const emptyCreateBtn = [...document.querySelectorAll(".asset-set-tab button")].find((b) => b.textContent === "新規セット");
      assert.ok(emptyCreateBtn, "empty Sets tab button uses standardized 新規セット label");
      assert.deepEqual(failures, []);
    });
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});
