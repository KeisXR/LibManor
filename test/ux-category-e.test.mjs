import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function setupDom(url = "http://localhost:1420/") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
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

test("E-1: AssetUpdates pauses polling when hidden, reloads on re-show, and avoids O(N*M) nested scan", () => {
  const src = readFileSync("src/components/AssetUpdates.tsx", "utf8");
  assert.match(src, /document\.visibilityState === "hidden"/);
  assert.match(src, /addEventListener\("visibilitychange"/);
  assert.match(src, /new Set\(\(status\?\.rows \?\? \[\]\)\.map\(\(r\) => r\.boothId\)\)/);
  assert.match(src, /if \(hidden\) return \[\];/);
  assert.doesNotMatch(src, /!status\?\.rows\.some\(\(r\) => r\.boothId === p\.boothId\)/);
});

test("E-1: SettingsPage limits remoteSyncStatus polling to settings-library and visible tab", () => {
  const src = readFileSync("src/pages/SettingsPage.tsx", "utf8");
  assert.match(src, /if \(!remoteAutoSync \|\| activeCategory !== "settings-library"\) return;/);
  // 走り直すたびに前の同期結果を消す（カテゴリへ戻った直後に古い結果を出さない）。
  assert.match(src, /setRemoteSync\(null\);\r?\n\s*if \(!remoteAutoSync/);
  assert.match(src, /addEventListener\("visibilitychange"/);
});

test("E-1: ProductExclusions defers managedProducts() while ImportPage details is closed", async () => {
  const window = setupDom("http://localhost:1420/#/import");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { ProductExclusions } = await server.ssrLoadModule("/src/components/ProductExclusions.tsx");
    let calls = 0;
    const orig = api.managedProducts;
    api.managedProducts = async () => {
      calls += 1;
      return Array.from({ length: 120 }, (_, i) => ({
        boothId: String(1000 + i),
        title: `商品 ${i + 1}`,
        shop: "Shop",
        category: "outfit",
        excluded: false,
      }));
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
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(ProductExclusions, { active: false })));
      await tick();
    });
    assert.equal(calls, 0, "closed details must not call api.managedProducts()");

    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(ProductExclusions, { active: true })));
      await tick();
    });
    assert.equal(calls, 1, "opening loads managedProducts()");
    assert.equal(document.querySelectorAll(".exclusion-list li").length, 100, "starts with 100 items");
    const more = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("さらに表示 残り 20 件"));
    assert.ok(more, "shows load-more button with remaining count");
    await act(async () => {
      more.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".exclusion-list li").length, 120, "clicking load-more shows remaining items");
    api.managedProducts = orig;
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("E-1 & E-2 & E-4 & E-5: KnowledgeEditor uses useMemo/useDeferredValue, load-more, tab keys, Ctrl+S, and stacked scroll", async () => {
  const src = readFileSync("src/components/KnowledgeEditor.tsx", "utf8");
  assert.match(src, /useDeferredValue/);
  assert.match(src, /tabKeyTarget/);
  assert.match(src, /event\.key\.toLowerCase\(\) !== "s"/);
  assert.match(src, /querySelector\("\.knowledge-browser"\)/);
  assert.doesNotMatch(src, /width <= 800/, "stacking follows the real layout, not a width guess");

  const window = setupDom();
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { KnowledgeEditor } = await server.ssrLoadModule("/src/components/KnowledgeEditor.tsx");
    let savedName = null;
    const origSave = api.saveAvatar;
    api.saveAvatar = async (payload) => {
      savedName = payload.displayName;
      return payload.id || "saved-1";
    };
    const knowledge = {
      avatars: Array.from({ length: 225 }, (_, i) => ({
        id: `av-${i}`,
        displayName: `アバター ${i + 1}`,
        baseBody: null,
        aliases: [],
        notes: "",
        isBuiltin: true,
        owned: i === 0,
      })),
      baseBodies: [{ id: "b1", displayName: "素体A", note: "" }],
    };
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(KnowledgeEditor, { knowledge, onChanged() {}, notify() {}, fail(m) { throw new Error(m); } }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".knowledge-list button:not(.knowledge-more)").length, 200);
    const more = document.querySelector(".knowledge-more");
    assert.ok(more && more.textContent.includes("さらに表示 残り 25 件"));
    await act(async () => {
      more.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(document.querySelectorAll(".knowledge-list button:not(.knowledge-more)").length, 225);

    // ArrowRight on tablist switches to bodies tab
    const avatarsTab = document.getElementById("knowledge-tab-avatars");
    const bodiesTab = document.getElementById("knowledge-tab-bodies");
    assert.equal(avatarsTab.getAttribute("tabindex"), "0");
    assert.equal(bodiesTab.getAttribute("tabindex"), "-1");
    const keyDown = (el, init) => {
      const ev = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), init);
      el.dispatchEvent(ev);
    };
    await act(async () => {
      keyDown(avatarsTab, { key: "ArrowRight" });
      await tick();
    });
    assert.equal(bodiesTab.getAttribute("aria-selected"), "true");
    assert.equal(bodiesTab.getAttribute("tabindex"), "0");
    // Home switches back to avatars
    await act(async () => {
      keyDown(bodiesTab, { key: "Home" });
      await tick();
    });
    assert.equal(avatarsTab.getAttribute("aria-selected"), "true");

    // Ctrl+S saves when dirty/new displayName is present
    const input = document.querySelector(".knowledge-editor .field input");
    assert.ok(input, "displayName input exists");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(input, "新規テストアバター");
      const propsKey = Object.keys(input).find((name) => name.startsWith("__reactProps$"));
      const onChange = propsKey ? input[propsKey].onChange : null;
      if (onChange) onChange({ target: input, currentTarget: input });
      else input.dispatchEvent(new window.Event("input", { bubbles: true }));
      await tick();
    });
    await act(async () => {
      keyDown(input, { key: "s", ctrlKey: true });
      await tick();
    });
    assert.equal(savedName, "新規テストアバター");
    api.saveAvatar = origSave;
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("E-2: SearchPage and AvatarDetailPage use useProgressiveCount, and AddAvatarItem / UnityOpenDialog / ImportPage add list controls", () => {
  const search = readFileSync("src/pages/SearchPage.tsx", "utf8");
  assert.match(search, /useProgressiveCount/);
  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  assert.match(detail, /useProgressiveCount/);
  assert.match(detail, /さらに表示 <span className="label-detail">残り \{remaining\} 件/);
  const unity = readFileSync("src/components/UnityOpenDialog.tsx", "utf8");
  assert.match(unity, /パッケージ名で検索/);
  assert.match(unity, /すべて選択/);
  assert.match(unity, /選択を解除/);
  assert.doesNotMatch(unity, /すべてインポート|選んだものをインポート|>\s*インポート\{/);
  assert.match(unity, /Unity に渡す\{chosen\.length/);
  assert.match(unity, /絞り込んだ \$\{filteredEntries\.length\} 件を選択/);
  assert.match(unity, /検索で隠れている選択済みのパッケージが/);
  const imp = readFileSync("src/components/ExistingImportPanel.tsx", "utf8");
  assert.match(imp, /formatBytes\(entry\.size\)/);
  assert.doesNotMatch(imp, /entry\.size\.toLocaleString\(\)\s*\}\s*bytes/);
  assert.doesNotMatch(imp, /表示中をすべて選択|すべて取り込まない/);
  // 結び付けられるものだけを前に出し、登録済み・候補なしは「対象外」に畳む。
  assert.match(imp, /selectMatchedExisting\(existingPreview\.entries, groups\.matched/);
  assert.match(imp, /新しく結び付けるファイルはありませんでした/);
  assert.match(imp, /<details className="settings-details existing-others">/);
});

test("E-3: rightPanel tab cap aligns canAddTab/canAddWebTab with openTab and carries web loading state", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const panel = await server.ssrLoadModule("/src/rightPanel.ts");
    let state = panel.parseRightPanelTabs('{"tabs":["preview"],"active":0}');
    for (let i = 1; i <= 11; i++) {
      state = panel.focusWebTab(state, `booth-tab-${i}`, `Page ${i}`);
    }
    assert.equal(state.tabs.length, panel.RIGHT_PANEL_MAX_TABS);
    // Singleton already present can still be focused, new fixed kind or web tab cannot be added.
    assert.equal(panel.canAddTab(state, "preview", { builtinBrowser: true }), true);
    assert.equal(panel.canAddTab(state, "files", { builtinBrowser: true }), false);
    assert.equal(panel.canAddWebTab(state, { builtinBrowser: true }), false);
    assert.equal(panel.openTab(state, "files", { builtinBrowser: true }), state, "openTab matches canAddTab at limit");
    assert.equal(panel.panelTabCount(state, { builtinBrowser: true }), 12);

    const merged = panel.mergePanelWebTabs(state, [
      { tabId: "booth-tab-1", title: "Page 1", loading: true },
    ]);
    assert.equal(merged.tabs.find((t) => t.tabId === "booth-tab-1")?.loading, true);
    const done = panel.mergePanelWebTabs(merged, [
      { tabId: "booth-tab-1", title: "Page 1", loading: false },
    ]);
    assert.equal(done.tabs.find((t) => t.tabId === "booth-tab-1")?.loading, false);
  } finally {
    await server.close();
  }

  const rp = readFileSync("src/components/RightPanel.tsx", "utf8");
  assert.match(rp, /onAuxClick/);
  assert.match(rp, /event\.button !== 1 \|\| !isWeb/, "middle click closes web tabs only");
  assert.match(rp, /タブは\$\{RIGHT_PANEL_MAX_TABS\}個まで開けます。ほかのタブを閉じてから追加してください/);
  assert.doesNotMatch(rp, /最大 \$\{RIGHT_PANEL_MAX_TABS\} 件|上限（/);
  assert.match(rp, /browser-tab-loading/);
  assert.match(rp, /right-panel-detach-hint/);
  assert.match(rp, /right-panel-tab-index/);
});

test("E-4 & E-5: SetupWizard modal ARIA/inert, AgentClients live region, ImportMethodWizard overflow edges, compact floating move", async () => {
  const setup = readFileSync("src/pages/SetupWizard.tsx", "utf8");
  assert.match(setup, /role="dialog"/);
  assert.match(setup, /aria-modal="true"/);
  assert.match(setup, /useModalFocus/);

  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /inert=\{setupBlocking \|\| undefined\}/);

  const agents = readFileSync("src/components/AgentClients.tsx", "utf8");
  assert.doesNotMatch(agents, /<div className="agent-client"[^>]*aria-live/);
  assert.match(agents, /<p className=\{`agent-state[^`]*`\} role="status" aria-live="polite">/);

  const wizard = readFileSync("src/components/ImportMethodWizard.tsx", "utf8");
  assert.match(wizard, /import-compare-wrap/);
  assert.match(wizard, /data-more-end/);

  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const float = await server.ssrLoadModule("/src/floatingPanel.ts");
    const compact = float.compactFloatRect(920, 640);
    const moved = float.moveCompactFloatRect(compact, -120, 80, 920, 640);
    assert.equal(moved.width, 320);
    assert.equal(moved.height, 136, "moving compact floating panel keeps 136px height");
    assert.equal(moved.left, compact.left - 120);
    assert.equal(moved.top, compact.top + 80);

    const layout = await server.ssrLoadModule("/src/uiLayout.ts");
    const narrowMax = layout.computeAppLayout({
      windowWidth: 920,
      railWidth: 232,
      railCollapsed: false,
      genreWidth: 200,
      browseGenre: true,
      panelOpen: true,
      panelMaximized: true,
      panelStoredWidth: 420,
    });
    assert.equal(narrowMax.narrow, true);
    assert.equal(narrowMax.panelMaximized, true, "narrow window can maximize right panel");
    assert.equal(narrowMax.panelDocked, true, "maximized panel occupies main grid column");
  } finally {
    await server.close();
  }
});

test("E-3: the tab limit counts the tabs on the strip on every path, and pages from the browser are kept", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const panel = await server.ssrLoadModule("/src/rightPanel.ts");
    const on = { builtinBrowser: true };
    const off = { builtinBrowser: false };
    let state = panel.parseRightPanelTabs('{"tabs":["preview"],"active":0}');
    for (let i = 1; i <= 11; i++) state = panel.focusWebTab(state, `booth-tab-${i}`, `Page ${i}`);

    // 内蔵ブラウザがオフでページのタブが隠れている間は、見えているタブ（プレビュー 1 個）だけを数える。
    assert.equal(panel.panelTabCount(state, off), 1);
    assert.equal(panel.canAddTab(state, "files", off), true);
    const added = panel.openTab(state, "files", off);
    assert.notEqual(added, state, "openTab adds when the visible strip has room");
    assert.equal(panel.activeTab(added, off)?.kind, "files");
    // オンにすると 13 個見えるので、どの経路でも追加できない。
    assert.equal(panel.panelTabCount(added, on), 13);
    assert.equal(panel.canAddWebTab(added, on), false);
    assert.equal(panel.openTab(added, "files", on).tabs.length, added.tabs.length, "singleton is focused, not added");

    // ブラウザ側から入ってきたページ（「パネルに戻す」など）は上限を超えても捨てない。
    const pages = Array.from({ length: 14 }, (_, i) => ({ tabId: `booth-tab-${i + 1}`, title: `Page ${i + 1}` }));
    const merged = panel.mergePanelWebTabs(state, pages);
    assert.equal(merged.tabs.filter((tab) => tab.kind === "web").length, 14, "every page in the panel keeps a tab");
    assert.equal(panel.panelTabCount(merged, on), 15);
    assert.equal(panel.canAddWebTab(merged, on), false);
    assert.equal(panel.canAddTab(merged, "files", on), false);
    assert.equal(panel.canAddTab(merged, "preview", on), true, "the existing singleton can still be focused");
    // 閉じて 12 個未満になれば、また追加できる。
    let closed = merged;
    for (let i = 1; i <= 4; i++) closed = panel.closeTab(closed, `web-booth-tab-${i}`);
    assert.equal(panel.panelTabCount(closed, on), 11);
    assert.equal(panel.canAddWebTab(closed, on), true);
    assert.equal(panel.canAddTab(closed, "files", on), true);
  } finally {
    await server.close();
  }
});

test("E-2: bulk select on the import check picks matched rows only", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { selectMatchedExisting } = await server.ssrLoadModule("/src/existingImport.ts");
    const choice = (boothId, filename, extra = {}) => ({ boothId, title: `商品 ${boothId}`, variation: "", filename, sizeBytes: 10, registered: false, ...extra });
    const entries = [
      { path: "a.zip", filename: "a.zip", size: 10, status: "matched", choices: [choice("1", "a.zip")] },
      // 同名ファイルが複数の商品にあり、要確認になった行。一括選択では選ばない。
      { path: "b.zip", filename: "b.zip", size: 10, status: "review", choices: [choice("2", "b.zip"), choice("3", "b.zip")] },
      { path: "c.zip", filename: "c.zip", size: 10, status: "unmatched", choices: [] },
      { path: "d.zip", filename: "d.zip", size: 10, status: "registered", choices: [choice("4", "d.zip", { registered: true })] },
      // 一致した行でも、ほかの行が選んだ配布ファイルは重ねて選ばない。
      { path: "copy/a.zip", filename: "a.zip", size: 10, status: "matched", choices: [choice("1", "a.zip")] },
      { path: "e.zip", filename: "e.zip", size: 10, status: "matched", choices: [choice("5", "e.zip")] },
    ];
    const all = selectMatchedExisting(entries, entries, {});
    assert.deepEqual(all, { "a.zip": 0, "e.zip": 0 });
    assert.equal(all["b.zip"], undefined, "a review row is never picked by bulk select");

    // 利用者が要確認の行で選んだ候補はそのまま残し、絞り込みの外の行には触れない。
    const kept = selectMatchedExisting(entries, entries.filter((entry) => entry.status === "matched"), { "b.zip": 1 });
    assert.deepEqual(kept, { "b.zip": 1, "a.zip": 0, "e.zip": 0 });
    const reviewOnly = selectMatchedExisting(entries, entries.filter((entry) => entry.status === "review"), {});
    assert.deepEqual(reviewOnly, {}, "the review filter offers nothing to bulk select");
  } finally {
    await server.close();
  }
});

test("E-4: the first-run setup does not put the first focus on 「セットアップを閉じる」", async () => {
  const window = setupDom();
  // linkedom には focus() と activeElement が無いので、最後に focus() された要素を記録する。
  let active = null;
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => active ?? document.body });
  window.HTMLElement.prototype.focus = function focus() { active = this; };
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { SetupWizard } = await server.ssrLoadModule("/src/pages/SetupWizard.tsx");
    const original = { integrationStatus: api.integrationStatus, completeSetup: api.completeSetup };
    let completed = 0;
    api.integrationStatus = () => new Promise(() => {});
    api.completeSetup = async () => { completed += 1; };
    const shell = { revision: 0, refresh() {}, notify() {}, fail() {}, builtinBrowser: false, refreshAccount() {}, workInProgress: false };
    let dismissed = 0;
    root = createRoot(document.getElementById("root"));
    await act(async () => {
      root.render(createElement(ShellProvider, { value: shell }, createElement(SetupWizard, {
        onDone() { dismissed += 1; },
        onRefresh() {},
        stats: null,
        progress: {},
      })));
      await tick();
    });
    const focused = document.activeElement;
    assert.equal(focused?.tagName, "H1", "the first focus is the heading");
    assert.equal(focused.textContent, "LibManor へようこそ");
    const close = [...document.querySelectorAll("button")].find((button) => button.textContent === "セットアップを閉じる");
    assert.ok(close, "the close button is still there");
    assert.notEqual(focused, close);

    // 起動直後に Enter／Space を押しても、セットアップは終わらない。
    for (const key of ["Enter", " "]) {
      await act(async () => {
        focused.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key }));
        focused.dispatchEvent(Object.assign(new window.Event("keyup", { bubbles: true, cancelable: true }), { key }));
        await tick();
      });
    }
    assert.equal(completed, 0);
    assert.equal(dismissed, 0);

    // 「1 の準備へ進む」で次の手順へ進み、押したボタンが消えたあとも、フォーカスは閉じるボタンではなく見出しに置く。
    const start = [...document.querySelectorAll("button")].find((button) => button.textContent === "1 の準備へ進む");
    await act(async () => {
      start.focus();
      start.dispatchEvent(new window.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(start.isConnected, false, "the pressed button is gone on the next step");
    assert.equal(document.activeElement?.tagName, "H1");
    assert.equal(document.activeElement.textContent, "BOOTH の購入リストをどう取り込みますか？");
    Object.assign(api, original);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});

test("E-2: the import check shows the subfolder even when Rust returns a \\\\?\\ path", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { subfolder } = await server.ssrLoadModule("/src/components/ExistingImportPanel.tsx");
    const root = "C:\\Users\\me\\Downloads";
    assert.equal(subfolder(root, "\\\\?\\C:\\Users\\me\\Downloads\\a.zip"), "", "a file right in the folder");
    assert.equal(subfolder(root, "\\\\?\\C:\\Users\\me\\Downloads\\sub\\deep\\a.zip"), "sub/deep");
    assert.equal(subfolder(root + "\\", "C:\\users\\ME\\downloads\\sub\\a.zip"), "sub", "case and a trailing separator do not matter");
    assert.equal(subfolder("\\\\server\\share\\assets", "\\\\?\\UNC\\server\\share\\assets\\x\\a.zip"), "x");
    assert.equal(subfolder(root, "D:\\other\\a.zip"), "", "nothing is shown for a path outside the folder");
  } finally {
    await server.close();
  }
});
