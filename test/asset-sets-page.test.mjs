import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

const PRODUCT_MIME = "application/x-vrclibman-product";
const PRODUCT_TITLE_MIME = "application/x-vrclibman-product-title";
const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

function makeItem(overrides) {
  return {
    boothId: "1001",
    title: "春色セーラー衣装",
    shop: "アトリエ海",
    url: "https://booth.pm/ja/items/1001",
    descriptionSnippet: "",
    thumbnailUrl: null,
    thumbnailPath: null,
    category: "outfit",
    genre: "outfit",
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
    ...overrides,
  };
}

function makeAvatar(overrides) {
  return {
    id: "manuka",
    displayName: "マヌカ",
    baseBody: null,
    baseBodyName: null,
    aliases: [],
    isBuiltin: true,
    isPlaceholder: false,
    owned: true,
    thumbnailPath: null,
    thumbnailUrl: null,
    outfitCount: 3,
    hairCount: 1,
    gimmickCount: 2,
    genericCount: 1,
    ...overrides,
  };
}

function setupDom() {
  const { window } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  window.location = new URL("http://127.0.0.1:1420/#/sets");
  window.history = {
    replaceState: (_state, _title, url) => {
      if (url) window.location.hash = url;
    },
  };
  window.confirm = () => true;
  window.innerHeight = 800;
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "Event",
    "CustomEvent",
    "EventTarget",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: window[name],
      });
    }
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test" },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

function createHarnessPlugin() {
  const VIRTUAL_SETS = "\0virtual:asset-sets-harness";
  const VIRTUAL_DIALOG = "\0virtual:tauri-dialog-harness";
  const VIRTUAL_RIGHT_PANEL = "\0virtual:right-panel-harness";
  const VIRTUAL_PRODUCT_NAV = "\0virtual:product-nav-harness";
  return {
    name: "asset-sets-test-harness",
    enforce: "pre",
    resolveId(source) {
      if (source === "../assetSets" || source.endsWith("/src/assetSets")) {
        return VIRTUAL_SETS;
      }
      if (source === "@tauri-apps/plugin-dialog") {
        return VIRTUAL_DIALOG;
      }
      if (source === "../components/RightPanel" || source.endsWith("/src/components/RightPanel")) {
        return VIRTUAL_RIGHT_PANEL;
      }
      if (source === "../productNavigation" || source.endsWith("/src/productNavigation")) {
        return VIRTUAL_PRODUCT_NAV;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_SETS) {
        return `
          import { createElement } from "react";
          export function useAssetSets() {
            return globalThis.__testAssetSetsController ?? null;
          }
          export function SetCover({ set, size, className }) {
            const style = size != null ? { width: size + "px", height: size + "px" } : { width: "100%", height: "100%" };
            return createElement("div", {
              className: "test-set-cover" + (className ? " " + className : ""),
              "data-cover-set": set.id,
              "data-cover-path": set.coverPath ?? "",
              "data-cover-size": size != null ? String(size) : "auto",
              style,
            });
          }
        `;
      }
      if (id === VIRTUAL_DIALOG) {
        return `
          export async function open(options) {
            if (typeof globalThis.__testDialogOpen !== "function") {
              throw new Error("dialog unavailable");
            }
            return globalThis.__testDialogOpen(options);
          }
        `;
      }
      if (id === VIRTUAL_RIGHT_PANEL) {
        return `
          export function useRightPanelPreviewOptional() {
            return globalThis.__testRightPanelPreview ?? null;
          }
        `;
      }
      if (id === VIRTUAL_PRODUCT_NAV) {
        return `
          export async function openProductByBoothId(boothId, fail) {
            if (typeof globalThis.__testOpenProduct === "function") {
              return globalThis.__testOpenProduct(boothId, fail);
            }
          }
        `;
      }
      return null;
    },
  };
}

function makeFixtureController() {
  const calls = {
    dispatches: [],
    starts: [],
    finishes: 0,
    forms: [],
    syncs: [],
    removes: [],
    drops: [],
    renameFolders: [],
  };

  const avatars = [
    makeAvatar({ id: "manuka", displayName: "マヌカ" }),
    makeAvatar({ id: "shinano", displayName: "しなの" }),
  ];

  const items = {
    "1001": makeItem({
      boothId: "1001",
      title: "春色セーラー衣装",
      shop: "アトリエ海",
      genre: "outfit",
      localFiles: [
        { path: "C:/Lib/1001/manuka_v2.unitypackage", filename: "manuka_v2.unitypackage", isDir: false, size: 1024, matchScore: 1 },
      ],
      localFileCount: 1,
      downloads: [
        { variation: "マヌカ対応版", filename: "manuka_v2.unitypackage", sizeBytes: 1024, state: "local", localPath: "C:/Lib/1001/manuka_v2.unitypackage", remotePath: null },
        { variation: "しなの対応版", filename: "shinano_v2.unitypackage", sizeBytes: 2048, state: "missing", localPath: null, remotePath: null },
        { variation: "共通テクスチャ", filename: "textures_remote.zip", sizeBytes: 512, state: "remote", localPath: null, remotePath: "Z:/1001/textures_remote.zip" },
      ],
    }),
    "1002": makeItem({
      boothId: "1002",
      title: "シルキーボブ髪型",
      shop: "melt hair",
      genre: "hair",
    }),
    "2001": makeItem({
      boothId: "2001",
      title: "定番ライトギミック",
      shop: "GadgetLab",
      genre: "gimmick",
    }),
    "2002": makeItem({
      boothId: "2002",
      title: "ふんわり表情セット",
      shop: "FaceStudio",
      genre: "expression_animation",
    }),
    "3001": makeItem({
      boothId: "3001",
      title: "星屑ピアス",
      shop: "Fleur",
      genre: "accessory",
    }),
  };

  const sets = [
    {
      id: "set-spring",
      name: "マヌカ 春改変",
      avatarIds: ["manuka"],
      pinned: true,
      coverPath: "C:/covers/spring.png",
      created: 100,
      updated: 200,
      entries: [
        { boothId: "1001", files: ["manuka_v2.unitypackage"] },
        { boothId: "9999", files: ["removed_old.unitypackage"] },
      ],
      folders: [
        {
          id: "folder-gimmick",
          name: "いつものギミック",
          parentId: "set-gimmick",
          pending: 2,
          entries: [{ boothId: "2001", files: [] }],
        },
        {
          id: "folder-face",
          name: "いつもの表情",
          parentId: "set-face",
          pending: 1,
          entries: [{ boothId: "2002", files: [] }],
        },
        {
          id: "folder-deleted-parent",
          name: "消えた親のフォルダ",
          parentId: null,
          parentDeleted: true,
          pending: 5,
          entries: [{ boothId: "3001", files: [] }],
        },
        {
          id: "folder-detached",
          name: "昔の基本メイク",
          parentId: null,
          entries: [{ boothId: "3001", files: [] }],
        },
      ],
    },
    {
      id: "set-shinano",
      name: "しなの 冬コーデ",
      avatarIds: ["shinano"],
      pinned: false,
      coverPath: null,
      created: 250,
      updated: 350,
      entries: [{ boothId: "1002", files: [] }],
      folders: [],
    },
    {
      id: "set-pair",
      name: "マヌカ・しなの おそろい",
      avatarIds: ["manuka", "shinano"],
      pinned: false,
      coverPath: null,
      created: 300,
      updated: 180,
      entries: [{ boothId: "1001", files: [] }],
      folders: [],
    },
    {
      id: "set-gimmick",
      name: "いつものギミック",
      avatarIds: [],
      pinned: true,
      coverPath: null,
      created: 400,
      updated: 150,
      entries: [{ boothId: "2001", files: [] }],
      folders: [],
    },
    {
      id: "set-face",
      name: "いつもの表情",
      avatarIds: [],
      pinned: false,
      coverPath: null,
      // Legacy set without created; higher updated than set-makeup, alphabetically after set-makeup
      updated: 999,
      entries: [{ boothId: "2002", files: [] }],
      folders: [],
    },
    {
      id: "set-makeup",
      name: "あ基本メイク",
      avatarIds: [],
      pinned: false,
      coverPath: null,
      // Legacy set without created; lower updated than set-face, alphabetically before set-face
      updated: 90,
      entries: [{ boothId: "3001", files: [] }],
      folders: [],
    },
  ];

  const controller = {
    sets,
    items,
    avatars,
    editing: null,
    start(target) {
      calls.starts.push(target);
      controller.editing = target;
    },
    finish() {
      calls.finishes += 1;
      controller.editing = null;
    },
    async dispatch(action) {
      calls.dispatches.push(action);
      if (action.type === "duplicate") return "set-copy-1";
      if (action.type === "delete") return action.setId;
      if (action.type === "fork") return "folder-new";
      return "setId" in action ? action.setId : "created-1";
    },
    choose() {},
    remove(target, entry) {
      calls.removes.push({ target, entry });
    },
    async drop(target, boothId, title) {
      calls.drops.push({ target, boothId, title });
      return true;
    },
    renameFolder(setId, folderId) {
      calls.renameFolders.push({ setId, folderId });
    },
    toggle() {},
    form(options) {
      calls.forms.push(options);
    },
    sync(setId, folderId) {
      calls.syncs.push({ setId, folderId });
    },
  };

  return { controller, calls };
}

test("AssetSetsPage list, detail, AvatarSetStrip, drag-drop, files, and dialogs", async (t) => {
  const window = setupDom();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    ssr: { noExternal: ["@tauri-apps/plugin-dialog"] },
    plugins: [createHarnessPlugin()],
  });
  let root;

  const render = async (element) => {
    await act(async () => {
      root.render(element);
      await delay();
    });
  };

  const click = async (node) => {
    assert.ok(node, "click target should exist");
    assert.ok(!node.disabled, `click target should be enabled: ${node.textContent}`);
    await act(async () => {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      await delay();
    });
  };

  const setInput = async (node, value) => {
    assert.ok(node, "input target should exist");
    await act(async () => {
      const proto = node.tagName === "SELECT" ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(node, value);
      const propsKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
      const onChange = propsKey ? node[propsKey].onChange : null;
      assert.ok(onChange, "react onChange handler exists");
      onChange({ target: node, currentTarget: node });
      await delay();
    });
  };

  const toggleCheckbox = async (node) => {
    assert.ok(node, "checkbox target should exist");
    await act(async () => {
      node.checked = !node.checked;
      const propsKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };

  const dropProduct = async (target, boothId, title) => {
    assert.ok(target, "drop target should exist");
    const event = new window.Event("drop", { bubbles: true, cancelable: true });
    event.dataTransfer = {
      types: title ? [PRODUCT_MIME, PRODUCT_TITLE_MIME] : [PRODUCT_MIME],
      getData: (mime) => {
        if (mime === PRODUCT_MIME) return boothId;
        if (mime === PRODUCT_TITLE_MIME) return title ?? "";
        return "";
      },
      dropEffect: "none",
    };
    await act(async () => {
      target.dispatchEvent(event);
      await delay();
    });
  };

  const buttonByText = (label, scope = document) =>
    [...scope.querySelectorAll("button")].find((btn) => btn.textContent.trim() === label);

  try {
    const mod = await server.ssrLoadModule("/src/pages/AssetSetsPage.tsx");
    const { AssetSetsPage, AvatarSetStrip } = mod;
    const { clearViewState } = await server.ssrLoadModule("/src/viewState.ts");
    root = createRoot(document.getElementById("root"));

    await t.test("renders nothing safely when controller is null", async () => {
      globalThis.__testAssetSetsController = null;
      await render(createElement(AssetSetsPage, {}));
      assert.equal(document.getElementById("root").textContent, "");
      await render(createElement(AvatarSetStrip, { avatarId: "manuka" }));
      assert.equal(document.getElementById("root").textContent, "");
    });

    await t.test("list view uses マイセット/新規セット, stable All ordering, incoming badges, search, tabs, and controller.drop", async () => {
      clearViewState();
      const { controller, calls } = makeFixtureController();
      globalThis.__testAssetSetsController = controller;
      window.location.hash = "#/sets";

      // Empty state uses standardized マイセット and 新規セット labels
      const emptyController = { ...controller, sets: [] };
      globalThis.__testAssetSetsController = emptyController;
      await render(createElement(AssetSetsPage, {}));
      assert.equal(document.querySelector("h1").textContent, "マイセット");
      assert.ok(document.querySelector(".as-empty"));
      assert.ok(buttonByText("新規セット", document.querySelector(".as-empty")), "empty CTA uses 新規セット");

      globalThis.__testAssetSetsController = controller;
      await render(createElement(AssetSetsPage, {}));
      assert.equal(document.querySelector('[data-testid="sets-count"]').textContent, "6");
      assert.ok(document.querySelector(".as-grid"), "defaults to grid view");
      assert.equal(document.querySelector(".as-list"), null);

      // All tab stable order: pinned first -> created desc -> name+id (legacy missing created never falls back to updated)
      // Pinned: set-gimmick (created 400), set-spring (created 100)
      // Unpinned: set-pair (created 300, updated 180), set-shinano (created 250, updated 350),
      //           then legacy missing created by name: set-makeup ("あ基本メイク", updated 90) before set-face ("いつもの表情", updated 999)
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-gimmick", "set-spring", "set-pair", "set-shinano", "set-makeup", "set-face"],
      );

      // Incoming pending badge on grid card sums linked folders only (2 + 1 = 3, ignores parentDeleted 5)
      const springGridTile = document.querySelector('[data-set-id="set-spring"]');
      const gridPending = springGridTile.querySelector(".as-pending-badge");
      assert.ok(gridPending, "grid card shows incoming badge");
      assert.equal(gridPending.textContent.trim(), "派生元の更新 3 件");
      assert.equal(gridPending.dataset.pendingCount, "3");
      assert.equal(document.querySelector('[data-set-id="set-shinano"] .as-pending-badge'), null);

      // Switch to list view and verify incoming badge on list row + drop via controller.drop
      await click(document.querySelector('button[aria-label="リストで見る"]'));
      assert.ok(document.querySelector(".as-list"), "switches to list view");
      assert.equal(document.querySelector('button[aria-label="リストで見る"]').getAttribute("aria-pressed"), "true");
      const springListRow = document.querySelector('.as-list-row[data-set-id="set-spring"]');
      const listPending = springListRow.querySelector(".as-pending-badge");
      assert.ok(listPending, "list card shows incoming badge");
      assert.equal(listPending.textContent.trim(), "派生元の更新 3 件");

      await dropProduct(springListRow, "3001", "星屑ピアス");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "3001",
        title: "星屑ピアス",
      });

      await click(document.querySelector('button[aria-label="表紙で見る"]'));
      assert.ok(document.querySelector(".as-grid"), "switches back to grid view");

      // Search by item title inside root AND derived folder
      const search = document.querySelector('input[aria-label="セット名・商品名で検索"]');
      await setInput(search, "シルキーボブ");
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-shinano"],
      );
      await setInput(search, "星屑ピアス");
      const starMatches = [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId);
      assert.ok(starMatches.includes("set-spring"), "matches item inside derived folder");
      assert.ok(starMatches.includes("set-makeup"), "matches item inside generic root");
      await setInput(search, "");

      // Tabs: pinned (stable order), recent (by updated desc), generic (stable order)
      await click([...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("ピン留め")));
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-gimmick", "set-spring"],
      );

      await click([...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("最近使った")));
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-face", "set-shinano", "set-spring", "set-pair", "set-gimmick", "set-makeup"],
      );

      await click([...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.includes("汎用")));
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-gimmick", "set-makeup", "set-face"],
      );
      assert.equal(document.querySelector('select[aria-label="対象アバター"]'), null, "generic tab hides avatar filter");

      // Route props: avatarId & generic
      await render(createElement(AssetSetsPage, { avatarId: "manuka" }));
      assert.deepEqual(
        [...document.querySelectorAll("[data-set-id]")].map((n) => n.dataset.setId),
        ["set-spring", "set-pair"],
      );
      await click(buttonByText("新規セット"));
      assert.deepEqual(calls.forms.at(-1), { avatarId: "manuka" });

      await render(createElement(AssetSetsPage, { generic: true }));
      assert.equal(document.querySelectorAll("[data-set-id]").length, 3);

      // Reset to all and test drop on grid set tile
      await render(createElement(AssetSetsPage, {}));
      const springTile = document.querySelector('[data-set-id="set-spring"]');
      await dropProduct(springTile, "3001", "星屑ピアス");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "3001",
        title: "星屑ピアス",
      });
      // Drop without title passes undefined
      await dropProduct(springTile, "1002");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "1002",
        title: undefined,
      });

      // Pin button dispatches pin
      await click(springTile.querySelector('button[aria-label="マヌカ 春改変のピン留めを外す"]'));
      assert.deepEqual(calls.dispatches.at(-1), { type: "pin", setId: "set-spring" });

      // Overflow menu actions on tile: rename, duplicate, reset cover, delete with confirm
      const openMenu = async () => {
        await click(springTile.querySelector('button[aria-label="マヌカ 春改変の操作"]'));
        const menu = springTile.querySelector('[role="menu"]');
        assert.ok(menu, "overflow menu opens");
        return menu;
      };
      let menu = await openMenu();
      await click(buttonByText("名前・対象を変更", menu));
      assert.deepEqual(calls.forms.at(-1), { setId: "set-spring" });

      menu = await openMenu();
      await click(buttonByText("商品画像を表紙に戻す", menu));
      assert.deepEqual(calls.dispatches.at(-1), { type: "cover", setId: "set-spring", path: null });

      menu = await openMenu();
      await click(buttonByText("複製", menu));
      assert.deepEqual(calls.dispatches.at(-1), { type: "duplicate", setId: "set-spring" });
      assert.equal(window.location.hash, "#/sets/set-copy-1");

      menu = await openMenu();
      window.confirm = () => false;
      const beforeDel = calls.dispatches.length;
      await click(buttonByText("セットを削除", menu));
      assert.equal(calls.dispatches.length, beforeDel, "cancelled delete in menu does not dispatch");
      window.confirm = () => true;
    });

    await t.test("AvatarSetStrip renders single compact row when both sections are empty, and lanes with controller.drop when populated", async () => {
      const { controller, calls } = makeFixtureController();

      // Empty both dedicated and generic -> single compact row
      globalThis.__testAssetSetsController = { ...controller, sets: [] };
      await render(createElement(AvatarSetStrip, { avatarId: "manuka" }));
      const compactRow = document.querySelector(".as-strip-empty-row");
      assert.ok(compactRow, "renders single compact row when both sections are empty");
      assert.equal(document.querySelectorAll(".as-strip-block").length, 0, "does not render two empty blocks");
      assert.ok(compactRow.textContent.includes("マイセット"));
      await click(buttonByText("新規セット", compactRow));
      assert.deepEqual(calls.forms.at(-1), { avatarId: "manuka" });
      await click(buttonByText("汎用セットを作成", compactRow));
      assert.equal(calls.forms.at(-1), undefined);

      // Populated lanes
      globalThis.__testAssetSetsController = controller;
      await render(createElement(AvatarSetStrip, { avatarId: "manuka" }));
      const text = document.body.textContent;
      assert.ok(text.includes("マヌカのセット"), "shows avatar name in dedicated strip");
      assert.ok(text.includes("汎用セット"), "shows generic strip");

      const seeAllLinks = [...document.querySelectorAll("a.as-strip-see-all")].map((a) => a.getAttribute("href"));
      assert.deepEqual(seeAllLinks, ["#/sets?avatar=manuka", "#/sets?generic=1"]);

      await click(document.querySelector('button[aria-label="マヌカのセットを新規作成"]'));
      assert.deepEqual(calls.forms.at(-1), { avatarId: "manuka" });

      await click(document.querySelector('button[aria-label="汎用セットを新規作成"]'));
      assert.equal(calls.forms.at(-1), undefined);

      // Drop on strip mini-card uses controller.drop with title
      const stripSpring = document.querySelector('.as-strip-card[data-set-id="set-spring"]');
      assert.equal(stripSpring.getAttribute("href"), "#/sets/set-spring");
      assert.ok(stripSpring.textContent.includes("派生元の更新 3 件"), "strip card shows incoming update count");
      await dropProduct(stripSpring, "1002", "シルキーボブ髪型");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "1002",
        title: "シルキーボブ髪型",
      });
    });

    await t.test("detail view handles no auto-touch, hero popover, root dedup, folder menu/collapse/parentDeleted, controller.remove, preview/nav, multi-target nav, and SetDialogFrame", async () => {
      const { controller, calls } = makeFixtureController();
      globalThis.__testAssetSetsController = controller;
      globalThis.__testRightPanelPreview = null;
      const openedProducts = [];
      globalThis.__testOpenProduct = async (boothId) => {
        openedProducts.push(boothId);
      };
      window.location.hash = "#/sets/set-spring";
      window.confirm = () => true;

      await render(createElement(AssetSetsPage, { id: "set-spring" }));

      // No automatic touch on read
      assert.equal(calls.dispatches.filter((d) => d.type === "touch").length, 0, "does not auto-touch on read");

      // Back link label uses マイセット一覧
      assert.ok(document.querySelector("a.back-link").textContent.includes("マイセット一覧"));

      // Root section has NO duplicate 直下に追加 button
      const rootSection = document.querySelector('[data-section="root"]');
      assert.ok(rootSection);
      assert.equal(buttonByText("直下に追加", rootSection), undefined, "direct-add duplicate removed from root section");

      // Hero keeps primary add, fork, pin, and moves management actions into ⋯ popover without duplicates
      const hero = document.querySelector("header.as-hero");
      assert.ok(buttonByText("商品を追加", hero));
      assert.ok(buttonByText("派生フォルダを追加", hero));
      assert.equal(buttonByText("名前・対象を変更", hero), undefined, "management action moved out of hero bar");
      assert.equal(buttonByText("複製", hero), undefined, "duplicate moved out of hero bar");
      assert.equal(buttonByText("表紙画像を選ぶ", hero), undefined, "cover action moved out of hero bar");
      assert.equal(buttonByText("削除", hero), undefined, "delete moved out of hero bar");

      const openHeroMenu = async () => {
        const trigger = hero.querySelector('button[aria-label="マヌカ 春改変の操作"]');
        assert.ok(trigger, "hero ⋯ menu trigger exists");
        assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
        await click(trigger);
        const menu = hero.querySelector('[role="menu"]');
        assert.ok(menu, "hero ⋯ menu opens");
        return menu;
      };

      let heroMenu = await openHeroMenu();
      const heroMenuLabels = [...heroMenu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent.trim());
      assert.equal(heroMenuLabels.includes("商品を追加"), false, "no duplicate add action in detail hero menu");
      assert.equal(heroMenuLabels.some((l) => l.includes("ピン留め")), false, "no duplicate pin action in detail hero menu");
      assert.ok(heroMenuLabels.includes("名前・対象を変更"));
      assert.ok(heroMenuLabels.includes("複製"));
      assert.ok(heroMenuLabels.includes("表紙画像を選ぶ"));
      assert.ok(heroMenuLabels.includes("商品画像を表紙に戻す"));
      assert.ok(heroMenuLabels.includes("セットを削除"));

      // Hero menu: rename, cover choose, cover reset, duplicate, delete
      await click(buttonByText("名前・対象を変更", heroMenu));
      assert.deepEqual(calls.forms.at(-1), { setId: "set-spring" });

      let dialogArgs = null;
      globalThis.__testDialogOpen = async (opts) => {
        dialogArgs = opts;
        return "C:/Pictures/custom-cover.webp";
      };
      heroMenu = await openHeroMenu();
      await click(buttonByText("表紙画像を選ぶ", heroMenu));
      assert.deepEqual(dialogArgs.filters, [{ name: "画像", extensions: ["png", "jpg", "jpeg", "webp"] }]);
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "cover",
        setId: "set-spring",
        path: "C:/Pictures/custom-cover.webp",
      });

      heroMenu = await openHeroMenu();
      await click(buttonByText("商品画像を表紙に戻す", heroMenu));
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "cover",
        setId: "set-spring",
        path: null,
      });

      heroMenu = await openHeroMenu();
      await click(buttonByText("複製", heroMenu));
      assert.deepEqual(calls.dispatches.at(-1), { type: "duplicate", setId: "set-spring" });
      assert.equal(window.location.hash, "#/sets/set-copy-1");

      heroMenu = await openHeroMenu();
      window.confirm = () => false;
      const beforeDelete = calls.dispatches.length;
      await click(buttonByText("セットを削除", heroMenu));
      assert.equal(calls.dispatches.length, beforeDelete);

      heroMenu = await openHeroMenu();
      window.confirm = () => true;
      await click(buttonByText("セットを削除", heroMenu));
      assert.deepEqual(calls.dispatches.at(-1), { type: "delete", setId: "set-spring" });
      assert.equal(window.location.hash, "#/sets");

      // Missing item 9999 is displayed and NOT deleted
      const missingRow = document.querySelector('[data-booth-id="9999"]');
      assert.ok(missingRow, "missing item is rendered");
      assert.ok(missingRow.classList.contains("is-missing"));
      assert.ok(missingRow.textContent.includes("ライブラリにありません"));
      assert.ok(missingRow.textContent.includes("removed_old.unitypackage"));
      assert.equal(calls.removes.length, 0);

      // Product navigation without right-panel preview: clear title="商品ページを開く" and calls openProductByBoothId
      const row1001 = document.querySelector('[data-booth-id="1001"]');
      const titleBtn1001 = row1001.querySelector("button.as-entry-title-btn");
      assert.equal(titleBtn1001.getAttribute("title"), "商品ページを開く");
      await click(titleBtn1001);
      assert.deepEqual(openedProducts, ["1001"]);

      // File selection for entry 1001 combines localFiles + downloads filenames
      await click(row1001.querySelector("button.as-file-toggle"));
      const checkboxes = [...row1001.querySelectorAll('.as-file-picker input[type="checkbox"]')];
      assert.equal(checkboxes.length, 3, "lists deduplicated localFiles + downloads filenames");
      assert.equal(checkboxes[0].checked, true, "pre-recorded filename is checked");
      await toggleCheckbox(checkboxes[1]);
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "put",
        setId: "set-spring",
        entry: { boothId: "1001", files: ["manuka_v2.unitypackage", "shinano_v2.unitypackage"] },
      });
      await click(buttonByText("指定を解除", row1001));
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "put",
        setId: "set-spring",
        entry: { boothId: "1001", files: [] },
      });

      // Entry removal uses controller.remove immediately with neutral secondary button and NO confirmation
      const removeBtn1001 = buttonByText("外す", row1001);
      assert.ok(removeBtn1001.classList.contains("secondary"), "外す button is neutral secondary");
      assert.equal(removeBtn1001.classList.contains("danger"), false, "外す button is not danger");
      window.confirm = () => false;
      await click(removeBtn1001);
      assert.deepEqual(calls.removes.at(-1), {
        target: { setId: "set-spring" },
        entry: { boothId: "1001", files: ["manuka_v2.unitypackage"] },
      });
      window.confirm = () => true;

      // Derived folders: broad collapse hit area, pending badges, natural parentDeleted vs detached, ⋯ menu
      assert.equal(document.querySelectorAll("[data-folder-id]").length, 4);
      const gimmickFolder = document.querySelector('[data-folder-id="folder-gimmick"]');
      const gimmickToggle = gimmickFolder.querySelector("button.as-folder-toggle-bar");
      assert.ok(gimmickToggle, "broad folder collapse button exists");
      assert.ok(gimmickToggle.textContent.includes("いつものギミック"), "folder title is inside broad collapse button");
      assert.ok(gimmickToggle.textContent.includes("派生元の更新 2 件"), "folder heading shows incoming pending badge");
      assert.equal(gimmickToggle.getAttribute("aria-expanded"), "true");
      await click(gimmickToggle);
      assert.equal(gimmickToggle.getAttribute("aria-expanded"), "false");
      assert.equal(gimmickFolder.querySelector(".as-entry-list"), null, "collapsing hides folder entries");
      await click(gimmickToggle);
      assert.equal(gimmickToggle.getAttribute("aria-expanded"), "true");
      assert.ok(gimmickFolder.querySelector(".as-entry-list"), "expanding restores folder entries");

      // Destructive/unlink actions are NOT on the folder header bar; they live in ⋯ menu
      assert.equal(buttonByText("切り離す", gimmickFolder), undefined);
      assert.equal(buttonByText("フォルダを削除", gimmickFolder), undefined);

      // Sync button works on linked folder
      await click(buttonByText("差分・同期", gimmickFolder));
      assert.deepEqual(calls.syncs.at(-1), { setId: "set-spring", folderId: "folder-gimmick" });

      // Folder ⋯ menu: renameFolder, detach, removeFolder
      const openFolderMenu = async (scope, label) => {
        await click(scope.querySelector(`button[aria-label="${label}"]`));
        const menu = scope.querySelector('[role="menu"]');
        assert.ok(menu, "folder ⋯ menu opens");
        return menu;
      };
      let folderMenu = await openFolderMenu(gimmickFolder, "いつものギミックの操作");
      await click(buttonByText("フォルダ名を変更", folderMenu));
      assert.deepEqual(calls.renameFolders.at(-1), { setId: "set-spring", folderId: "folder-gimmick" });

      folderMenu = await openFolderMenu(gimmickFolder, "いつものギミックの操作");
      await click(buttonByText("切り離す", folderMenu));
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "detach",
        setId: "set-spring",
        folderId: "folder-gimmick",
      });

      folderMenu = await openFolderMenu(gimmickFolder, "いつものギミックの操作");
      const removeFolderBtn = buttonByText("フォルダを削除", folderMenu);
      assert.ok(removeFolderBtn.classList.contains("danger"));
      await click(removeFolderBtn);
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "removeFolder",
        setId: "set-spring",
        folderId: "folder-gimmick",
      });

      // parentDeleted vs detached display naturally and omit sync + detach
      const deletedParentFolder = document.querySelector('[data-folder-id="folder-deleted-parent"]');
      assert.ok(deletedParentFolder.textContent.includes("派生元のセットは削除されました"));
      assert.equal(deletedParentFolder.querySelector(".as-pending-badge"), null, "parentDeleted does not show pending badge");
      assert.equal(buttonByText("差分・同期", deletedParentFolder), undefined);
      const deletedParentMenu = await openFolderMenu(deletedParentFolder, "消えた親のフォルダの操作");
      assert.equal(buttonByText("切り離す", deletedParentMenu), undefined);
      assert.ok(buttonByText("フォルダ名を変更", deletedParentMenu));
      assert.ok(buttonByText("フォルダを削除", deletedParentMenu));

      const detachedFolder = document.querySelector('[data-folder-id="folder-detached"]');
      assert.ok(detachedFolder.textContent.includes("派生元から切り離し済み"));
      assert.equal(buttonByText("差分・同期", detachedFolder), undefined);

      // Drop onto folder and root use controller.drop with title
      await dropProduct(gimmickFolder, "3001", "星屑ピアス");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring", folderId: "folder-gimmick" },
        boothId: "3001",
        title: "星屑ピアス",
      });

      await dropProduct(rootSection, "1002", "シルキーボブ髪型");
      assert.deepEqual(calls.drops.at(-1), {
        target: { setId: "set-spring" },
        boothId: "1002",
        title: "シルキーボブ髪型",
      });

      // Folder start editing navigates to avatar when single target
      await click(buttonByText("商品を追加", gimmickFolder));
      assert.deepEqual(calls.starts.at(-1), { setId: "set-spring", folderId: "folder-gimmick" });
      assert.equal(window.location.hash, "#/avatar/manuka");

      // While editing a folder of this set, hero retains ability to return to root
      controller.editing = { setId: "set-spring", folderId: "folder-gimmick" };
      await render(createElement(AssetSetsPage, { id: "set-spring" }));
      const returnToRootBtn = buttonByText("直下に商品を追加", document.querySelector("header.as-hero"));
      assert.ok(returnToRootBtn, "hero retains add button to return to root while editing folder");
      await click(returnToRootBtn);
      assert.deepEqual(calls.starts.at(-1), { setId: "set-spring" });
      assert.equal(window.location.hash, "#/avatar/manuka");

      // Active root editing shows 編集を完了 & 続けて選ぶ in hero
      controller.editing = { setId: "set-spring" };
      await render(createElement(AssetSetsPage, { id: "set-spring" }));
      assert.ok(document.querySelector('[data-section="root"]').classList.contains("is-editing"));
      assert.ok(buttonByText("続けて選ぶ", document.querySelector("header.as-hero")));
      await click(buttonByText("編集を完了", document.querySelector("header.as-hero")));
      assert.equal(calls.finishes, 1);

      // Fork picker dialog uses shared SetDialogFrame (native <dialog class="set-dialog as-fork-dialog">)
      await click(buttonByText("派生フォルダを追加"));
      const dialog = document.querySelector("dialog.set-dialog.as-fork-dialog");
      assert.ok(dialog, "fork picker renders native dialog via SetDialogFrame");
      assert.equal(document.querySelector(".preview-overlay"), null, "no legacy preview-overlay");
      const forkButtons = [...dialog.querySelectorAll("button.as-fork-item")];
      assert.equal(
        forkButtons.some((b) => b.textContent.includes("マヌカ 春改変")),
        false,
        "self is excluded from fork picker",
      );
      const alreadyLinked = forkButtons.find((b) => b.textContent.includes("いつものギミック"));
      assert.equal(alreadyLinked.disabled, true, "already linked parent is disabled");
      const makeupBtn = forkButtons.find((b) => b.textContent.includes("あ基本メイク"));
      await click(makeupBtn);
      assert.deepEqual(calls.dispatches.at(-1), {
        type: "fork",
        setId: "set-spring",
        parentId: "set-makeup",
      });
      assert.equal(document.querySelector("dialog.as-fork-dialog"), null, "dialog closes after fork");

      // Right-panel preview active: clicking product title previews item instead of leaving page
      const published = [];
      globalThis.__testRightPanelPreview = {
        previewActive: true,
        publishPreview: (sel) => published.push(sel),
        togglePreview: () => {},
        openFilesAt: () => {},
      };
      await render(createElement(AssetSetsPage, { id: "set-spring" }));
      const previewTitleBtn = document.querySelector('[data-booth-id="1001"] button.as-entry-title-btn');
      assert.equal(previewTitleBtn.getAttribute("title"), "右パネルでプレビュー");
      const openedBeforePreview = openedProducts.length;
      await click(previewTitleBtn);
      assert.equal(openedProducts.length, openedBeforePreview, "does not navigate away when preview is open");
      assert.equal(published.at(-1)?.item?.boothId, "1001", "publishes item to right panel preview");
      assert.ok(document.querySelector('[data-booth-id="1001"]').classList.contains("is-selected"));
      // Explicit open-page icon button still opens product page
      await click(document.querySelector('[data-booth-id="1001"] button[title="商品ページを開く"]'));
      assert.equal(openedProducts.at(-1), "1001");
      globalThis.__testRightPanelPreview = null;

      // Multi-target set (2 avatars) navigates to #/assets, NOT #/avatar/...
      await render(createElement(AssetSetsPage, { id: "set-pair" }));
      await click(buttonByText("商品を追加"));
      assert.deepEqual(calls.starts.at(-1), { setId: "set-pair" });
      assert.equal(window.location.hash, "#/assets", "multi-target set navigates to #/assets");

      // Generic set (0 avatars) navigates to #/assets
      await render(createElement(AssetSetsPage, { id: "set-gimmick" }));
      await click(buttonByText("商品を追加"));
      assert.deepEqual(calls.starts.at(-1), { setId: "set-gimmick" });
      assert.equal(window.location.hash, "#/assets");

      // Not found set shows empty fallback with マイセット一覧
      await render(createElement(AssetSetsPage, { id: "does-not-exist" }));
      assert.ok(document.body.textContent.includes("このセットは見つかりませんでした"));
      assert.ok(document.body.textContent.includes("マイセット一覧へ戻る"));
    });
  } finally {
    if (root) {
      await act(async () => root.unmount());
    }
    delete globalThis.__testAssetSetsController;
    delete globalThis.__testDialogOpen;
    delete globalThis.__testRightPanelPreview;
    delete globalThis.__testOpenProduct;
    await server.close();
  }
});

test("assetSetsPage.css follows design guide token, tab gap, checkbox accent, and accent rules", () => {
  const css = readFileSync("src/assetSetsPage.css", "utf8");
  assert.doesNotMatch(css, /--line-accent|--line-selection/, "accent stays centralized in src/styles.css");
  assert.doesNotMatch(css, /font-weight:\s*(?:650|700)\b/, "uses 400/500/600 weights only");
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /\.as-tabs\s+\.tab\s*\{[^}]*gap:\s*6px/s, "scoped 6px gap on button.tab");
  assert.match(css, /accent-color:\s*var\(--button\)/, "checkbox uses var(--button) accent color");
});
