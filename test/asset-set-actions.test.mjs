import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

const delay = () => new Promise((resolve) => setTimeout(resolve, 15));

const ASSET_SETS_VIRTUAL = "\0test-asset-sets";
const assetSetsTestPlugin = {
  name: "test-asset-sets-provider",
  enforce: "pre",
  resolveId(source) {
    if (
      source === "../assetSets" ||
      source === "./assetSets" ||
      source === "/src/assetSets" ||
      source === "/src/assetSets.ts" ||
      source === "/src/assetSets.tsx"
    ) {
      return ASSET_SETS_VIRTUAL;
    }
    return null;
  },
  load(id) {
    if (id !== ASSET_SETS_VIRTUAL) return null;
    return `
      import { createContext, useContext } from "react";
      const Ctx = createContext(null);
      export const TestAssetSetsProvider = Ctx.Provider;
      export function useAssetSets() { return useContext(Ctx); }
      export function SetCover() { return null; }
    `;
  },
};

function makeItem(overrides = {}) {
  return {
    boothId: "5001001",
    title: "サテンのリボン",
    shop: "Fleur",
    url: "https://booth.pm/ja/items/5001001",
    thumbnailUrl: null,
    thumbnailPath: null,
    category: "accessory",
    genre: "accessory",
    classificationPinned: false,
    editionUnset: false,
    unpublished: false,
    isFree: false,
    isAdult: false,
    viaBaseBody: false,
    isGeneric: false,
    descriptionSnippet: null,
    compatibleAvatars: [],
    variations: [],
    downloads: [],
    localFiles: [],
    localFileCount: 0,
    remoteConfigured: false,
    remoteChecked: false,
    remoteReachable: false,
    ...overrides,
  };
}

function makeSet(overrides = {}) {
  return {
    id: "set-1",
    name: "海辺の休日",
    avatarIds: ["manuka"],
    pinned: false,
    coverPath: null,
    created: 100,
    updated: 100,
    entries: [],
    folders: [],
    ...overrides,
  };
}

function makeDataTransfer() {
  const store = new Map();
  return {
    effectAllowed: "none",
    dropEffect: "none",
    types: [],
    setData(type, value) {
      store.set(type, String(value));
      this.types = [...store.keys()];
    },
    getData(type) {
      return store.get(type) ?? "";
    },
    _store: store,
  };
}

function dispatchDrag(window, node, type, dataTransfer) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  node.dispatchEvent(event);
  return event;
}

test("product card asset set integration: pure helpers, CSS rules, quick toggle, menu, drag tray, and AvatarDetailPage", async (t) => {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL("http://127.0.0.1:1420/");
  window.innerWidth = 1200;
  window.innerHeight = 800;
  for (const name of [
    "window",
    "document",
    "location",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "Event",
    "CustomEvent",
    "EventTarget",
    "Node",
  ]) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: window[name],
    });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { act, createElement: h } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({
    plugins: [assetSetsTestPlugin],
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });

  let root;
  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { DownloadsProvider } = await server.ssrLoadModule("/src/useDownloads.tsx");
    const { EMPTY_DOWNLOADS } = await server.ssrLoadModule("/src/downloads.ts");
    const { TestAssetSetsProvider } = await server.ssrLoadModule("../assetSets");
    const {
      PRODUCT_DRAG_MIME,
      PRODUCT_TITLE_DRAG_MIME,
      computeDropTrayStyle,
      dropTrayLimitForWidth,
      isInSetTarget,
      resolveSetTarget,
      selectDropTrayDestinations,
    } = await server.ssrLoadModule("/src/components/AssetSetActions.tsx");
    const { AvatarDetailPage, ItemCard } = await server.ssrLoadModule("/src/pages/AvatarDetailPage.tsx");

    await t.test("pure target matching distinguishes exact root vs folder", () => {
      const sets = [
        makeSet({
          id: "s1",
          name: "マヌカ 春改変",
          entries: [{ boothId: "root-only", files: ["a.unitypackage"] }],
          folders: [
            { id: "f1", name: "いつものギミック", parentId: "p1", entries: [{ boothId: "folder-1", files: [] }] },
            { id: "f2", name: "いつもの表情", parentId: "p2", entries: [{ boothId: "folder-2", files: [] }] },
          ],
        }),
      ];

      assert.equal(isInSetTarget(sets, { setId: "s1" }, "root-only"), true);
      assert.equal(isInSetTarget(sets, { setId: "s1" }, "folder-1"), false);
      assert.equal(isInSetTarget(sets, { setId: "s1", folderId: "f1" }, "folder-1"), true);
      assert.equal(isInSetTarget(sets, { setId: "s1", folderId: "f1" }, "root-only"), false);
      assert.equal(isInSetTarget(sets, { setId: "s1", folderId: "f1" }, "folder-2"), false);
      assert.equal(isInSetTarget(sets, { setId: "s1", folderId: "missing" }, "folder-1"), false);
      assert.equal(resolveSetTarget(sets, { setId: "missing" }), null);
    });

    await t.test("drop tray destination ordering puts editing first without duplicates, respects avatar & pinned & created desc (not updated), and scales with width", () => {
      const avatars = [
        { id: "manuka", displayName: "マヌカ" },
        { id: "shinano", displayName: "しなの" },
        { id: "suzu", displayName: "スズ" },
      ];
      const sets = [
        makeSet({ id: "s-edit", name: "編集セット", avatarIds: ["shinano"], created: 10, updated: 10, folders: [{ id: "f-gimmick", name: "ギミック", parentId: "p", entries: [] }] }),
        makeSet({ id: "s-manuka-pin", name: "マヌカ春", avatarIds: ["manuka"], pinned: true, created: 40, updated: 40 }),
        makeSet({ id: "s-manuka-rec", name: "マヌカ冬", avatarIds: ["manuka"], pinned: false, created: 50, updated: 50 }),
        makeSet({ id: "s-generic-pin", name: "いつもの小物", avatarIds: [], pinned: true, created: 60, updated: 60 }),
        makeSet({ id: "s-shinano-rec", name: "しなの最新", avatarIds: ["shinano"], pinned: false, created: 200, updated: 200 }),
        makeSet({ id: "s-shinano-old", name: "しなの旧", avatarIds: ["shinano"], pinned: false, created: 20, updated: 99999 }),
      ];
      const item = makeItem({ compatibleAvatars: [{ id: "manuka", displayName: "マヌカ" }] });

      // On AvatarDetailPage for manuka, editing folder of s-edit
      const onAvatar = selectDropTrayDestinations({
        sets,
        avatars,
        editing: { setId: "s-edit", folderId: "f-gimmick" },
        item,
        avatarId: "manuka",
        limit: 4,
      });
      assert.deepEqual(
        onAvatar.map((d) => d.target),
        [
          { setId: "s-edit", folderId: "f-gimmick" },
          { setId: "s-manuka-pin" },
          { setId: "s-generic-pin" },
          { setId: "s-manuka-rec" },
        ],
      );
      assert.equal(onAvatar[0].isEditing, true);
      assert.equal(onAvatar[0].name, "編集セット / ギミック");
      assert.equal(onAvatar.filter((d) => d.target.setId === "s-edit").length, 1, "editing set is not duplicated");

      // On general list (no avatarId): pinned first, then compatible avatar, then created desc (ignoring updated=99999!)
      const onGeneral = selectDropTrayDestinations({
        sets,
        avatars,
        editing: null,
        item,
        avatarId: null,
        limit: 4,
      });
      assert.deepEqual(
        onGeneral.map((d) => d.target.setId),
        ["s-manuka-pin", "s-generic-pin", "s-manuka-rec", "s-shinano-rec"],
      );

      // Equal or missing created falls back stably by name then ID (ignoring updated)
      const tied = selectDropTrayDestinations({
        sets: [
          makeSet({ id: "s-2", name: "同じ", avatarIds: [], created: undefined, updated: 999 }),
          makeSet({ id: "s-1", name: "同じ", avatarIds: [], created: undefined, updated: 1 }),
        ],
        avatars,
        editing: null,
        item,
        avatarId: null,
        limit: 4,
      });
      assert.deepEqual(tied.map((d) => d.target.setId), ["s-1", "s-2"]);

      assert.equal(dropTrayLimitForWidth(380), 2);
      assert.equal(dropTrayLimitForWidth(560), 3);
      assert.equal(dropTrayLimitForWidth(900), 4);
    });

    await t.test("computeDropTrayStyle stays inside .main bounds and never overlaps right panel or narrow edges", () => {
      // Main column from x=212..712 (width 500), right panel occupies 712..1200
      const docked = computeDropTrayStyle({ left: 212, width: 500, bottom: 800 }, { width: 1200, height: 800 });
      assert.ok(docked);
      const left = parseInt(String(docked.left), 10);
      const width = parseInt(String(docked.width), 10);
      assert.ok(left >= 212, `left ${left} stays inside main column`);
      assert.ok(left + width <= 712, `right edge ${left + width} does not overlap right panel at 712`);

      const narrow = computeDropTrayStyle({ left: 60, width: 300, bottom: 640 }, { width: 360, height: 640 });
      assert.ok(narrow);
      const nLeft = parseInt(String(narrow.left), 10);
      const nWidth = parseInt(String(narrow.width), 10);
      assert.ok(nLeft >= 8 && nLeft + nWidth <= 352);

      assert.equal(computeDropTrayStyle(null, { width: 1200, height: 800 }), undefined);
    });

    await t.test("CSS defines .set-drop-tray, high-contrast --good added check, narrow breakpoints, reduced motion, and respects accent-block rule", () => {
      const css = readFileSync("src/assetSetActions.css", "utf8");
      assert.match(css, /\.set-drop-tray\b/);
      assert.match(css, /\.set-quick-btn\.is-in[\s\S]*?color:\s*var\(--good\)/, "added check button uses --good on neutral surface");
      assert.match(css, /@media\s*\(max-width:\s*640px\)/);
      assert.match(css, /@media\s*\(max-width:\s*480px\)/);
      assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
      assert.doesNotMatch(css, /--line-accent|--line-selection/, "accent variables stay only in src/styles.css accent block");
    });

    const notices = [];
    const shell = {
      revision: 1,
      refresh: () => {},
      notify: (msg) => notices.push(msg),
      fail: () => {},
      builtinBrowser: false,
      refreshAccount: () => {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery: () => {},
    };

    const downloads = {
      board: EMPTY_DOWNLOADS,
      active: 0,
      start: () => {},
      clearFinished: () => {},
      clearFailed: () => {},
      removeEntry: () => {},
      reveal: () => {},
      vanished: [],
      updateVanished: () => {},
      dismissVanished: () => {},
    };

    const renderWith = async (controller, element) => {
      if (!root) root = createRoot(document.getElementById("root"));
      await act(async () => {
        root.render(
          h(
            ShellProvider,
            { value: shell },
            h(
              DownloadsProvider,
              { value: downloads },
              h(TestAssetSetsProvider, { value: controller }, element),
            ),
          ),
        );
        await delay();
      });
    };

    const click = async (node) => {
      assert.ok(node, "click target exists");
      await act(async () => {
        node.dispatchEvent(new window.Event("click", { bubbles: true }));
        await delay();
      });
    };

    await t.test("optional provider (null): ItemCard preserves existing nonmovable/movable behavior", async () => {
      const item = makeItem();
      const dragCalls = [];
      await renderWith(null, h(ItemCard, { item, movable: false }));
      const card = document.querySelector(".item");
      assert.equal(card.getAttribute("draggable"), "false");
      assert.equal(card.querySelector(".set-quick-btn"), null);
      await click(card.querySelector(".product-actions-trigger"));
      const menuLabels = [...card.querySelectorAll('[role="menuitem"]')].map((n) => n.textContent);
      assert.ok(!menuLabels.includes("セットに追加") && !menuLabels.includes("別のセットに追加"));

      await renderWith(null, h(ItemCard, { item, movable: true, onDragChange: (id) => dragCalls.push(id) }));
      const movableCard = document.querySelector(".item");
      assert.equal(movableCard.getAttribute("draggable"), "true");
      const dt = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, movableCard, "dragstart", dt);
        await delay();
      });
      assert.equal(dt.effectAllowed, "move");
      assert.equal(dt.getData("text/plain"), item.boothId);
      assert.equal(dt.getData(PRODUCT_DRAG_MIME), "");
      assert.equal(document.querySelector(".set-drop-tray"), null);
      assert.deepEqual(dragCalls, [item.boothId]);
      await act(async () => {
        dispatchDrag(window, movableCard, "dragend", dt);
        await delay();
      });
      assert.deepEqual(dragCalls, [item.boothId, null]);
    });

    await t.test("editing quick add/remove matches exact root or folder and preserves Space selection", async () => {
      const rootItem = makeItem({ boothId: "b-root", title: "直下の服" });
      const folderItem = makeItem({ boothId: "b-folder", title: "フォルダのギミック" });
      const toggles = [];
      const selects = [];
      const baseSet = makeSet({
        id: "s1",
        name: "マヌカ 春改変",
        entries: [{ boothId: "b-root", files: [] }],
        folders: [{ id: "f1", name: "いつものギミック", parentId: "p1", entries: [{ boothId: "b-folder", files: [] }] }],
      });
      const makeController = (editing) => ({
        sets: [baseSet],
        items: { "b-root": rootItem, "b-folder": folderItem },
        avatars: [{ id: "manuka", displayName: "マヌカ" }],
        editing,
        start: () => {},
        finish: () => {},
        dispatch: async () => null,
        drop: async () => false,
        remove: () => {},
        choose: () => {},
        toggle: (it, target) => toggles.push({ boothId: it.boothId, target }),
        form: () => {},
        sync: () => {},
      });

      // Editing root: b-root is in, b-folder is NOT in root
      await renderWith(
        makeController({ setId: "s1" }),
        h("div", null,
          h(ItemCard, { item: rootItem, selectable: true, onSelect: () => selects.push("b-root") }),
          h(ItemCard, { item: folderItem, selectable: true, onSelect: () => selects.push("b-folder") }),
        ),
      );
      const cards = [...document.querySelectorAll(".item")];
      const rootBtn = cards[0].querySelector(".set-quick-btn");
      const folderBtn = cards[1].querySelector(".set-quick-btn");
      assert.equal(rootBtn.getAttribute("aria-pressed"), "true");
      assert.match(rootBtn.textContent, /追加済み/);
      assert.equal(folderBtn.getAttribute("aria-pressed"), "false");
      assert.match(folderBtn.textContent, /追加/);

      await click(folderBtn);
      assert.deepEqual(toggles, [{ boothId: "b-folder", target: { setId: "s1" } }]);
      assert.deepEqual(selects, [], "clicking quick button must not trigger preview onSelect");

      // Preserve Space key on card for preview selection
      await act(async () => {
        const space = new window.Event("keydown", { bubbles: true, cancelable: true });
        Object.defineProperty(space, "key", { value: " " });
        cards[0].dispatchEvent(space);
        await delay();
      });
      assert.deepEqual(selects, ["b-root"]);

      // Space on quick button does not trigger card selection
      await act(async () => {
        const space = new window.Event("keydown", { bubbles: true, cancelable: true });
        Object.defineProperty(space, "key", { value: " " });
        rootBtn.dispatchEvent(space);
        await delay();
      });
      assert.deepEqual(selects, ["b-root"]);

      // Editing folder f1: b-folder is in, b-root is NOT in f1
      toggles.length = 0;
      await renderWith(
        makeController({ setId: "s1", folderId: "f1" }),
        h("div", null,
          h(ItemCard, { item: rootItem }),
          h(ItemCard, { item: folderItem }),
        ),
      );
      const folderCards = [...document.querySelectorAll(".item")];
      assert.equal(folderCards[0].querySelector(".set-quick-btn").getAttribute("aria-pressed"), "false");
      assert.equal(folderCards[1].querySelector(".set-quick-btn").getAttribute("aria-pressed"), "true");
      await click(folderCards[1].querySelector(".set-quick-btn"));
      assert.deepEqual(toggles, [{ boothId: "b-folder", target: { setId: "s1", folderId: "f1" } }]);
    });

    await t.test("... menu enables one-off choose(item) both outside and during editing", async () => {
      const item = makeItem({ boothId: "b-menu", title: "メニュー商品" });
      const chosen = [];
      const makeController = (editing) => ({
        sets: [makeSet({ id: "s1", name: "春改変" })],
        items: { "b-menu": item },
        avatars: [],
        editing,
        start: () => {},
        finish: () => {},
        dispatch: async () => null,
        drop: async () => false,
        remove: () => {},
        choose: (it) => chosen.push(it.boothId),
        toggle: () => {},
        form: () => {},
        sync: () => {},
      });

      // Not editing
      await renderWith(makeController(null), h(ItemCard, { item }));
      const card = document.querySelector(".item");
      assert.equal(card.querySelector(".set-quick-btn"), null, "no quick button when not editing");
      await click(card.querySelector(".product-actions-trigger"));
      const addItem = [...card.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "セットに追加");
      assert.ok(addItem, "shows セットに追加 in ... menu");
      await click(addItem);
      assert.deepEqual(chosen, ["b-menu"]);
      assert.equal(card.querySelector('.product-actions-panel[role="menu"]'), null, "menu closes after choosing");

      // During editing
      chosen.length = 0;
      await renderWith(makeController({ setId: "s1" }), h(ItemCard, { item }));
      const editCard = document.querySelector(".item");
      await click(editCard.querySelector(".product-actions-trigger"));
      const otherItem = [...editCard.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "別のセットに追加");
      assert.ok(otherItem, "shows 別のセットに追加 in ... menu during edit");
      await click(otherItem);
      assert.deepEqual(chosen, ["b-menu"]);
    });

    await t.test("dragging nonmovable and movable items sets ID + title MIME + copyMove and routes tray drops via controller.drop without duplicate notices", async () => {
      const item = makeItem({ boothId: "b-drag", title: "ドラッグ衣装" });
      const toggles = [];
      const drops = [];
      const chosen = [];
      const dragCalls = [];
      notices.length = 0;
      const controller = {
        sets: [
          makeSet({ id: "s-edit", name: "編集セット", avatarIds: ["manuka"], entries: [{ boothId: "b-drag", files: [] }], created: 10, updated: 10 }),
          makeSet({ id: "s-pin", name: "ピン留めセット", avatarIds: [], pinned: true, created: 50, updated: 50 }),
        ],
        items: { "b-drag": item },
        avatars: [{ id: "manuka", displayName: "マヌカ" }],
        editing: { setId: "s-edit" },
        start: () => {},
        finish: () => {},
        dispatch: async () => null,
        drop: async (target, boothId, title) => {
          drops.push({ target, boothId, title });
          return !isInSetTarget(controller.sets, target, boothId);
        },
        remove: () => {},
        choose: (it) => chosen.push(it.boothId),
        toggle: (it, target) => toggles.push({ boothId: it.boothId, target }),
        form: () => {},
        sync: () => {},
      };

      // Nonmovable item (e.g. avatar detail): sets x-vrclibman-product + title MIME (no text/plain!)
      await renderWith(controller, h(ItemCard, { item, movable: false, setAvatarId: "manuka", onDragChange: (id) => dragCalls.push(id) }));
      const card = document.querySelector(".item");
      assert.equal(card.getAttribute("draggable"), "true");

      // Interactive control drag is still blocked
      const blockedDt = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, card.querySelector(".set-quick-btn"), "dragstart", blockedDt);
        await delay();
      });
      assert.equal(blockedDt._store.size, 0);
      assert.equal(document.querySelector(".set-drop-tray"), null);

      const dt = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, card, "dragstart", dt);
        await delay();
      });
      assert.equal(dt.effectAllowed, "copyMove");
      assert.equal(dt.getData(PRODUCT_DRAG_MIME), "b-drag");
      assert.equal(dt.getData(PRODUCT_TITLE_DRAG_MIME), "ドラッグ衣装");
      assert.equal(dt.getData("text/plain"), "", "nonmovable card must not set text/plain so genre drops cannot trigger");
      assert.deepEqual(dragCalls, [], "nonmovable card must not call genre onDragChange");

      const tray = document.querySelector(".set-drop-tray");
      assert.ok(tray, ".set-drop-tray appears while dragging");
      const targets = [...tray.querySelectorAll(".set-drop-target")];
      assert.equal(targets[0].getAttribute("data-set-drop"), "s-edit", "editing set is first");
      assert.equal(targets[1].getAttribute("data-set-drop"), "s-pin", "pinned set is second");
      assert.equal(targets[2].getAttribute("data-set-drop"), "choose", "new/other choose tile is last");
      assert.match(targets[2].textContent, /新規セット・ほか/, "standardized choose/new label");

      // Drop onto non-included set -> routes via controller.drop with title
      await act(async () => {
        dispatchDrag(window, targets[1], "dragover", dt);
        dispatchDrag(window, targets[1], "drop", dt);
        await delay();
      });
      assert.equal(dt.dropEffect, "copy");
      assert.deepEqual(drops, [{ target: { setId: "s-pin" }, boothId: "b-drag", title: "ドラッグ衣装" }]);
      assert.deepEqual(toggles, [], "tray drops route via controller.drop, not toggle");
      assert.equal(document.querySelector(".set-drop-tray"), null, "tray hides after drop");

      // Drop onto already-included set -> routes via controller.drop (never toggles/removes, no duplicate shell notice)
      drops.length = 0;
      toggles.length = 0;
      notices.length = 0;
      const dt2 = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, card, "dragstart", dt2);
        await delay();
      });
      const editTarget = document.querySelector('.set-drop-tray [data-set-drop="s-edit"]');
      await act(async () => {
        dispatchDrag(window, editTarget, "drop", dt2);
        await delay();
      });
      assert.deepEqual(toggles, [], "dropping on already-included set does not toggle/remove");
      assert.deepEqual(drops, [{ target: { setId: "s-edit" }, boothId: "b-drag", title: "ドラッグ衣装" }]);
      assert.deepEqual(notices, [], "tray does not emit duplicate local notice; controller.drop owns shared notice");

      // Drop onto choose tile -> opens chooser (includes new)
      const dt3 = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, card, "dragstart", dt3);
        await delay();
      });
      const chooseTarget = document.querySelector('.set-drop-tray [data-set-drop="choose"]');
      await act(async () => {
        dispatchDrag(window, chooseTarget, "drop", dt3);
        await delay();
      });
      assert.deepEqual(chosen, ["b-drag"]);

      // Movable item (Assets/Worlds): sets x-vrclibman-product, title MIME, AND text/plain + calls onDragChange
      await renderWith(controller, h(ItemCard, { item, movable: true, onDragChange: (id) => dragCalls.push(id) }));
      const movableCard = document.querySelector(".item");
      const dt4 = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, movableCard, "dragstart", dt4);
        await delay();
      });
      assert.equal(dt4.effectAllowed, "copyMove");
      assert.equal(dt4.getData(PRODUCT_DRAG_MIME), "b-drag");
      assert.equal(dt4.getData(PRODUCT_TITLE_DRAG_MIME), "ドラッグ衣装");
      assert.equal(dt4.getData("text/plain"), "b-drag");
      assert.deepEqual(dragCalls, ["b-drag"]);
      assert.ok(document.querySelector(".set-drop-tray"));
      await act(async () => {
        dispatchDrag(window, movableCard, "dragend", dt4);
        await delay();
      });
      assert.deepEqual(dragCalls, ["b-drag", null]);
      assert.equal(document.querySelector(".set-drop-tray"), null);

      // Empty sets: choose tile uses standardized 新規セット label
      await renderWith({ ...controller, sets: [], editing: null }, h(ItemCard, { item, movable: false }));
      const emptyCard = document.querySelector(".item");
      const dt5 = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, emptyCard, "dragstart", dt5);
        await delay();
      });
      const emptyChoose = document.querySelector('.set-drop-tray [data-set-drop="choose"]');
      assert.equal(emptyChoose.querySelector(".set-drop-target-name").textContent, "新規セット");
      await act(async () => {
        dispatchDrag(window, emptyCard, "dragend", dt5);
        await delay();
      });
    });

    await t.test("AvatarDetailPage mounts AvatarSetStrip and wires avatarId into draggable item cards", async () => {
      const controller = {
        sets: [
          makeSet({ id: "s-lime", name: "ライム春服", avatarIds: ["lime"], pinned: false, updated: 20 }),
          makeSet({ id: "s-other", name: "他アバター最新", avatarIds: ["other"], pinned: false, updated: 999 }),
        ],
        items: {},
        avatars: [{ id: "lime", displayName: "ライム" }],
        editing: null,
        start: () => {},
        finish: () => {},
        dispatch: async () => null,
        drop: async () => false,
        remove: () => {},
        choose: () => {},
        toggle: () => {},
        form: () => {},
        sync: () => {},
      };
      await renderWith(controller, h(AvatarDetailPage, { id: "lime" }));
      for (let i = 0; i < 40; i++) {
        if (document.querySelector(".avatar-detail .item") || document.querySelector(".item")) break;
        await act(delay);
      }
      assert.ok(document.body.textContent.includes("ライム春服"), "AvatarSetStrip renders sets for this avatar");
      const card = document.querySelector(".item");
      assert.ok(card, "AvatarDetailPage renders ItemCard");
      assert.equal(card.getAttribute("draggable"), "true");
      const dt = makeDataTransfer();
      await act(async () => {
        dispatchDrag(window, card, "dragstart", dt);
        await delay();
      });
      const firstDrop = document.querySelector(".set-drop-tray .set-drop-target");
      assert.equal(firstDrop?.getAttribute("data-set-drop"), "s-lime", "avatar detail drag prioritizes current avatar's set");
      await act(async () => {
        dispatchDrag(window, card, "dragend", dt);
        await delay();
      });
    });
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});
