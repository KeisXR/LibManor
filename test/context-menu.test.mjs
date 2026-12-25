import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function setupDom() {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.innerWidth = 1024;
  window.innerHeight = 768;
  window.getComputedStyle = () => ({ getPropertyValue: () => "36px" });
  window.getSelection = () => ({ toString: () => "" });
  let activeEl = window.document.body;
  Object.defineProperty(window.document, "activeElement", {
    configurable: true,
    get: () => activeEl,
  });
  window.HTMLElement.prototype.focus = function focus() {
    activeEl = this;
  };
  for (const name of [
    "window",
    "document",
    "HTMLElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "Element",
    "Node",
    "Event",
    "MouseEvent",
    "PointerEvent",
    "KeyboardEvent",
    "CustomEvent",
    "EventTarget",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
    }
  }
  if (typeof globalThis.PointerEvent === "undefined") {
    globalThis.PointerEvent = window.Event;
  }
  if (typeof globalThis.MouseEvent === "undefined") {
    globalThis.MouseEvent = window.Event;
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("contextMenuPlacement: normalizeMenuItems, clampContextMenu, placeSubmenu, isNativeContextMenuTarget", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const placement = await server.ssrLoadModule("/src/contextMenuPlacement.ts");
    const keyboard = await server.ssrLoadModule("/src/keyboard.ts");

    const normalized = placement.normalizeMenuItems([
      { kind: "separator" },
      false,
      null,
      { label: "開く" },
      { kind: "separator" },
      { kind: "separator" },
      { label: "空サブ", children: [false, { kind: "separator" }] },
      { label: "削除", danger: true },
      { kind: "separator" },
    ]);
    assert.deepEqual(
      normalized.map((item) => (item.kind === "separator" ? "---" : item.label)),
      ["開く", "---", "削除"],
    );

    const flipped = placement.clampContextMenu(
      { x: 980, y: 740 },
      { width: 200, height: 180 },
      { width: 1024, height: 768, topInset: 36, margin: 8 },
    );
    assert.equal(flipped.left, 780);
    assert.equal(flipped.top, 560);
    assert.equal(flipped.opensUp, true);

    const topClamped = placement.clampContextMenu(
      { x: 10, y: 12 },
      { width: 200, height: 120 },
      { width: 1024, height: 768, topInset: 36, margin: 8 },
    );
    assert.equal(topClamped.top, 44);
    assert.equal(topClamped.opensUp, false);

    const subLeft = placement.placeSubmenu(
      { left: 820, right: 1000, top: 200, bottom: 230 },
      { width: 200, height: 160 },
      { width: 1024, height: 768, topInset: 36 },
    );
    assert.equal(subLeft.left, 616);

    const { window } = parseHTML(
      '<!doctype html><html><body><div data-tauri-drag-region><span id="drag"></span></div><input id="txt" type="text"><input id="chk" type="checkbox"><textarea id="ta"></textarea><div id="ed" contenteditable="true"></div><article id="card"></article></body></html>',
    );
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("txt"), { selectionText: "" }), true);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("ta"), { selectionText: "" }), true);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("ed"), { selectionText: "" }), true);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("drag"), { selectionText: "" }), true);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("chk"), { selectionText: "" }), false);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("card"), { selectionText: "" }), false);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("card"), { selectionText: "選択中" }), true);
    assert.equal(placement.isNativeContextMenuTarget(window.document.getElementById("card"), { selectionText: "", shiftKey: true, isDev: true }), true);

    assert.equal(keyboard.menuKeyTarget("ArrowDown", 0, 3), 1);
    assert.equal(keyboard.menuKeyTarget("ArrowDown", 2, 3), 0);
    assert.equal(keyboard.menuKeyTarget("ArrowUp", 0, 3), 2);
    assert.equal(keyboard.menuKeyTarget("Home", 2, 3), 0);
    assert.equal(keyboard.menuKeyTarget("End", 0, 3), 2);
    assert.equal(keyboard.findTypeaheadIndex(["開く", "コピー", "削除"], "コ", 0), 1);
  } finally {
    await server.close();
  }
});

test("ContextMenuProvider opens on contextmenu & Shift+F10, matches BROWSER_PANEL_COVER_SELECTOR, supports submenu & Escape", async () => {
  const window = setupDom();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  try {
    const { ContextMenuProvider, contextMenuProps, useContextMenu } = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
    const { BROWSER_PANEL_COVER_SELECTOR } = await server.ssrLoadModule("/src/browserPanel.ts");

    const calls = [];
    function Target() {
      const menu = useContextMenu();
      const props = contextMenuProps(
        menu,
        () => [
          { label: "プレビューで見る", onSelect: () => calls.push("preview") },
          {
            label: "ジャンルを変更",
            children: [
              { label: "衣装", checked: true, onSelect: () => calls.push("outfit") },
              { label: "髪", checked: false, onSelect: () => calls.push("hair") },
            ],
          },
          { kind: "separator" },
          { label: "削除", danger: true, restoreFocus: false, onSelect: () => calls.push("delete") },
        ],
        { label: "テストメニュー" },
      );
      return createElement(
        "div",
        { id: "card", tabIndex: 0, ...props },
        createElement("input", { id: "inner-input", type: "text" }),
      );
    }

    const container = window.document.getElementById("root");
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(ContextMenuProvider, null, createElement(Target)));
    });

    const card = window.document.getElementById("card");
    const input = window.document.getElementById("inner-input");

    // 入力欄上の右クリックではカスタムメニューを開かず、標準メニューも抑止しない
    await act(async () => {
      const evt = new window.Event("contextmenu", { bubbles: true, cancelable: true });
      evt.clientX = 100;
      evt.clientY = 120;
      input.dispatchEvent(evt);
      assert.equal(evt.defaultPrevented, false, "native menu should remain allowed on text input");
    });
    assert.equal(window.document.querySelector(".context-menu"), null);

    // 対象外の余白右クリックではカスタムメニューを開かず、WebView 標準メニューも抑止する
    await act(async () => {
      const evt = new window.Event("contextmenu", { bubbles: true, cancelable: true });
      evt.clientX = 10;
      evt.clientY = 10;
      container.dispatchEvent(evt);
      assert.equal(evt.defaultPrevented, true, "browser default context menu should be suppressed on blank space");
    });
    assert.equal(window.document.querySelector(".context-menu"), null);

    // カード右クリックで開き、ネイティブ WebView 覆い隠しセレクタに一致する
    await act(async () => {
      const evt = new window.Event("contextmenu", { bubbles: true, cancelable: true });
      evt.clientX = 120;
      evt.clientY = 140;
      card.dispatchEvent(evt);
    });
    const menuEl = window.document.querySelector(".context-menu");
    assert.ok(menuEl, "context menu should be mounted");
    assert.equal(menuEl.getAttribute("role"), "menu");
    assert.ok(menuEl.matches(BROWSER_PANEL_COVER_SELECTOR), "must match BROWSER_PANEL_COVER_SELECTOR");

    const keyEvent = (key, extra = {}) =>
      Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, shiftKey: false, ...extra });

    // キーボード ArrowDown -> ArrowRight でサブメニュー展開、クリック実行で閉じる
    await act(async () => {
      menuEl.dispatchEvent(keyEvent("ArrowDown"));
    });
    await act(async () => {
      menuEl.dispatchEvent(keyEvent("ArrowRight"));
    });
    const subEl = window.document.querySelector(".context-submenu");
    assert.ok(subEl, "submenu should open on ArrowRight");
    assert.equal(subEl.querySelectorAll('[role="menuitemcheckbox"]').length, 2);

    await act(async () => {
      subEl.querySelectorAll("button")[1].click();
    });
    assert.deepEqual(calls, ["hair"]);
    assert.equal(window.document.querySelector(".context-menu"), null);

    // Shift+F10 でキーボード起動し、Escape で閉じる
    await act(async () => {
      card.focus();
      card.dispatchEvent(keyEvent("F10", { shiftKey: true }));
    });
    assert.ok(window.document.querySelector(".context-menu"), "should open on Shift+F10");

    await act(async () => {
      window.document.dispatchEvent(keyEvent("Escape"));
    });
    assert.equal(window.document.querySelector(".context-menu"), null);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("extension manifest and background.js register contextMenus without adding host_permissions", async () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
  assert.equal(manifest.version, pkg.version);
  assert.ok(manifest.permissions.includes("contextMenus"));
  assert.deepEqual(manifest.host_permissions, [
    "https://*.booth.pm/*",
    "http://127.0.0.1:17321/*",
  ]);

  const created = [];
  const sessionWrites = [];
  const sidePanelOpens = [];
  let clickListener = null;
  let installedListener = null;

  const chrome = {
    runtime: {
      id: "ljogdbanapchdibbojckfaifjceffigj",
      lastError: null,
      getManifest: () => manifest,
      getURL: (p) => `chrome-extension://test/${p}`,
      onInstalled: { addListener: (fn) => { installedListener = fn; } },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} },
      sendMessage: async () => {},
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {}, setAccessLevel: async () => {} },
      session: {
        get: async () => ({}),
        set: async (obj) => { sessionWrites.push(obj); },
        remove: async () => {},
      },
      onChanged: { addListener: () => {} },
    },
    contextMenus: {
      removeAll: (cb) => { if (cb) cb(); return Promise.resolve(); },
      create: (opts, cb) => { created.push(opts); if (cb) cb(); },
      onClicked: { addListener: (fn) => { clickListener = fn; } },
    },
    sidePanel: {
      setPanelBehavior: async () => {},
      open: async (opts) => { sidePanelOpens.push(opts); },
    },
    tabs: {
      query: async () => [],
      create: async () => ({ id: 1 }),
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
      onActivated: { addListener: () => {} },
    },
    downloads: {
      onCreated: { addListener: () => {} },
      onChanged: { addListener: () => {} },
      onDeterminingFilename: { addListener: () => {} },
      search: async () => [],
    },
    alarms: {
      create: () => {},
      clear: async () => true,
      onAlarm: { addListener: () => {} },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {},
    },
  };

  const sandbox = {
    chrome,
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    crypto: globalThis.crypto,
    fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
    importScripts: () => {},
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  const sharedCode = readFileSync("extension/shared.js", "utf8");
  const companionCode = readFileSync("extension/companion.js", "utf8");
  const bgCode = readFileSync("extension/background.js", "utf8");
  vm.createContext(sandbox);
  vm.runInContext(sharedCode, sandbox);
  vm.runInContext(companionCode, sandbox);
  sandbox.VrcLibManStorage = sandbox.chrome.storage;
  vm.runInContext(bgCode, sandbox);

  assert.ok(typeof clickListener === "function", "contextMenus.onClicked listener should be registered");
  assert.ok(typeof installedListener === "function", "onInstalled listener should be registered");
  installedListener();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const ids = created.map((c) => c.id);
  assert.ok(ids.includes("libmanor-search-selection"));
  assert.ok(ids.includes("libmanor-open-booth-link"));
  assert.ok(ids.includes("libmanor-open-booth-item"));
  assert.ok(ids.includes("libmanor-check-booth-link"));
  assert.ok(ids.includes("libmanor-check-booth-item"));
  assert.ok(ids.includes("libmanor-import-booth-page"));
  const openLinkSpec = created.find((c) => c.id === "libmanor-open-booth-link");
  assert.deepEqual([...openLinkSpec.contexts], ["link"]);
  assert.equal(openLinkSpec.documentUrlPatterns, undefined, "link menu should appear on BOOTH list pages and other sites too");

  // 選択テキスト右クリック -> storage.session + sidePanel.open
  await clickListener({ menuItemId: "libmanor-search-selection", selectionText: "  マヌカ  " }, { id: 10, windowId: 7 });
  assert.ok(sessionWrites.some((w) => w.panelView === "library" && w.panelSearch === "マヌカ"));
  assert.ok(sidePanelOpens.some((o) => o.windowId === 7));
});

test("context-menu CSS subtracts --titlebar-height from max-height", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const start = css.lastIndexOf(".context-menu {");
  assert.ok(start >= 0);
  const block = css.slice(start, css.indexOf("}", start));
  assert.match(block, /max-height:\s*calc\(100vh - var\(--titlebar-height,\s*0px\) - 16px\)/);
});

test("extension library applySearch finds assets, worlds, and avatar bodies across scopes", async () => {
  const { window } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  const sandbox = {
    window,
    document: window.document,
    Node: window.Node,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    ResizeObserver: window.ResizeObserver,
    IntersectionObserver: window.IntersectionObserver,
    URL,
    chrome: { runtime: { getManifest: () => ({ version: "2.0.0" }) } },
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync("extension/shared.js", "utf8"), sandbox);
  vm.runInContext(readFileSync("extension/ui.js", "utf8"), sandbox);
  vm.runInContext(readFileSync("extension/library.js", "utf8"), sandbox);

  const mockSections = {
    "kind:asset": [{ key: "outfit", label: "衣装", items: [{ boothId: "10001", title: "テスト衣装", shop: "ShopA" }] }],
    "kind:world": [{ key: "world", label: "ワールド", items: [{ boothId: "20002", title: "テストワールド", shop: "ShopW" }] }],
    "avatar:manuka": [{ key: "avatar", label: "アバター本体", items: [{ boothId: "30003", title: "マヌカ本体", shop: "ShopM" }] }],
  };
  const send = async (msg) => {
    if (msg.type === "library-avatars") {
      return {
        avatars: [{ id: "manuka", displayName: "マヌカ", owned: true, thumbnailId: "30003" }],
        compatibleAssetIds: ["10001"],
        assetCount: 1,
        worldCount: 1,
      };
    }
    if (msg.type === "library-items") {
      const key = msg.avatar ? `avatar:${msg.avatar}` : `kind:${msg.kind}`;
      return { sections: mockSections[key] || [] };
    }
    if (msg.type === "product-status") {
      if (msg.ids?.includes("30003")) {
        return { products: [{ boothId: "30003", registered: true, owned: true, avatars: [{ id: "manuka", name: "マヌカ", viaBaseBody: false }] }] };
      }
      return { products: [] };
    }
    return {};
  };

  const lib = sandbox.VrcLibManLibrary.create({
    send,
    getToken: async () => "",
    onThumbFailed: () => {},
    openItem: () => {},
    onScope: () => {},
    getSavedScope: () => "kind:asset",
    openLibrary: () => {},
    onFilters: () => {},
    getRouteDownloads: () => false,
    getDownloadIntents: () => [],
  });
  window.document.getElementById("host").appendChild(lib.node);
  lib.setReachable(true);
  await new Promise((resolve) => setTimeout(resolve, 20));

  // ワールド ID で検索すると自動で kind:world に切り替わりヒットする
  await lib.applySearch("20002");
  assert.equal(lib.state.scope, "kind:world");
  assert.ok(lib.node.textContent.includes("テストワールド"));

  // アバター本体 ID で検索すると product-status 経由で avatar:manuka に切り替わりヒットする
  await lib.applySearch("30003");
  assert.equal(lib.state.scope, "avatar:manuka");
  assert.ok(lib.node.textContent.includes("マヌカ本体"));

  // 通常アセット ID で検索すると kind:asset に切り替わりヒットする
  await lib.applySearch("10001");
  assert.equal(lib.state.scope, "kind:asset");
  assert.ok(lib.node.textContent.includes("テスト衣装"));
});
