import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

test("the app connects saved sets, pinned editing, undo, navigation, and panel restoration", async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://127.0.0.1:1420/?session=stored#/sets");
  window.history = { replaceState: (_, __, url) => { if (url) window.location.hash = url; } };
  window.confirm = () => true;
  // linkedom has no native dialog implementation.
  window.HTMLElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  window.HTMLElement.prototype.close = function () { this.removeAttribute("open"); };
  window.HTMLElement.prototype.scrollTo = function ({ top }) { this.scrollTop = top; };
  for (const name of ["window","document","location","Element","HTMLElement","HTMLInputElement","Event","CustomEvent","EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const root = createRoot(document.getElementById("root"));
  const delay = () => new Promise(resolve => setTimeout(resolve, 10));
  const find = selector => document.querySelector(selector);
  const button = (selector, text) => [...document.querySelectorAll(selector + " button")].find(b => b.textContent.trim() === text);
  async function wait(check) {
    for (let i = 0; i < 300; i++) {
      if (check()) return;
      await act(delay);
    }
    assert.fail(String(check) + " — " + document.body.textContent.slice(0, 600));
  }
  async function click(node) {
    assert.ok(node);
    await act(async () => {
      node.dispatchEvent(new Event("click", { bubbles: true }));
      await delay();
    });
  }
  const route = hash => act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new Event("hashchange"));
    await delay();
  });
  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { syncRows } = await server.ssrLoadModule("/src/assetSets.tsx");
    const row = files => files ? { boothId: "p", files } : null;
    const diff = { changes: [
      { boothId: "new", child: null, parent: row([]), base: null },
      { boothId: "file", child: row(["c"]), parent: row(["p"]), base: row(["b"]) },
      { boothId: "remove", child: row([]), parent: null, base: row([]) },
    ] };
    assert.deepEqual(syncRows(diff, true).map(r => [r.safe, r.overwrite, r.conflict]),
      [[true, false, false], [false, true, true], [false, false, false]]);
    assert.deepEqual(syncRows(diff, false).map(r => r.safe), [false, false, false]);
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    for (let n = 0; n < 298; n++) {
      await api.changeAssetSet({ type: "create", name: "衣装 " + n, avatarIds: [] });
    }
    const { id: child } = await api.changeAssetSet({ type: "create", name: "ライム改変", avatarIds: ["lime"] });
    const { id } = await api.changeAssetSet({ type: "create", name: "基本メイク", avatarIds: [] });
    await api.changeAssetSet({ type: "fork", setId: child, parentId: id });
    await api.changeAssetSet({ type: "pin", setId: id });
    const saved = async key => (await api.assetSets()).find(s => s.id === key);
    await act(async () => root.render(createElement(App)));
    await wait(() => find(".as-tile-name"));
    assert.equal(document.querySelectorAll(".as-tile-name").length, 300);
    assert.equal(find(".as-tile-name").textContent, "基本メイク");
    await route("#/sets/" + id);
    await wait(() => button(".as-hero-actions", "商品を追加"));
    assert.equal(find(".set-indicator"), null);
    const wasOpen = !!find(".right-panel");
    await click(button(".as-hero-actions", "商品を追加"));
    await route("#/assets");
    await wait(() => find(".asset-set-pinned") && find(".set-quick-btn"));
    const card = find(".set-quick-btn").closest(".item");
    const values = new Map();
    const transfer = {
      get types() { return [...values.keys()]; },
      setData: (key, value) => values.set(key, value),
      getData: key => values.get(key) ?? "",
    };
    async function drag(node, type) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: transfer });
      await act(async () => { node.dispatchEvent(event); await delay(); });
      return event;
    }
    await drag(card, "dragstart");
    const draggedTitle = transfer.getData("application/x-vrclibman-product-title");
    assert.ok(draggedTitle);
    const pane = find(".asset-set-pinned");
    assert.equal((await drag(pane, "dragover")).defaultPrevented, true);
    await drag(pane, "drop");
    await drag(card, "dragend");
    await wait(() => find(".asset-set-pinned .asset-set-row"));
    assert.ok(find('.set-indicator [role="status"]').textContent.includes(draggedTitle));
    await click(button(".set-indicator", "元に戻す"));
    await wait(() => !find(".asset-set-pinned .asset-set-row"));
    assert.deepEqual((await saved(id)).entries, []);
    await click(find(".set-quick-btn"));
    await wait(() => find(".asset-set-pinned .asset-set-row"));
    assert.equal((await saved(id)).entries.length, 1);
    await click(button(".set-indicator", "元に戻す"));
    await wait(() => !find(".asset-set-pinned .asset-set-row"));
    assert.deepEqual((await saved(id)).entries, []);
    await click(find(".set-quick-btn"));
    await route("#/sets");
    await wait(() => find(".set-indicator") && find(".as-tile-name"));
    await click(button(".set-indicator", "完了"));
    await wait(() => !find(".asset-set-pinned") && !find(".set-indicator"));
    assert.equal(!!find(".right-panel"), wasOpen);
    assert.equal((await saved(id)).entries.length, 1);
    assert.deepEqual((await saved(child)).folders[0].entries, [], "no automatic propagation");
    assert.equal((await saved(child)).folders[0].pending, 1);
    assert.ok(find(".as-tile-pending"));
    await route("#/sets/" + child);
    await wait(() => button("main", "差分・同期"));
    await click(button("main", "差分・同期"));
    await wait(() => find(".set-dialog input[type=checkbox]"));
    assert.ok(!find(".set-dialog input[type=checkbox]").checked);
    await click(button(".set-dialog", "親に反映する"));
    assert.match(find(".set-sync-remove").textContent, /親セットから外す/);
    assert.match(find(".set-sync-warn").textContent, /親セットだけで変更/);
    assert.ok(find(".set-sync-select button").disabled);
    assert.ok(find(".set-dialog footer button").disabled);
    await click(button(".set-dialog", "親から取り込む"));
    await click(find(".set-sync-select button"));
    assert.equal(find(".set-dialog input[type=checkbox]").checked, true);
    await click(button(".set-dialog", "選択解除"));
    assert.equal(find(".set-dialog input[type=checkbox]").checked, false);
    await click(find(".set-sync-select button"));
    await wait(() => !find(".set-dialog footer button").disabled);
    await click(find(".set-dialog footer button"));
    await wait(() => !find(".set-dialog"));
    const folder = (await saved(child)).folders[0];
    assert.deepEqual(folder.entries, (await saved(id)).entries);
    assert.equal(folder.pending, 0);
    await click(button("main", "外す"));
    await wait(() => button(".banner", "元に戻す"));
    assert.deepEqual((await saved(child)).folders[0].entries, []);
    await click(button(".banner", "元に戻す"));
    assert.deepEqual((await saved(child)).folders[0].entries, folder.entries);

    await route("#/assets/outfit");
    await wait(() => find(".asset-row"));
    const rows = () => [...document.querySelectorAll(".asset-row")];
    assert.ok(rows().length >= 2);
    assert.ok(!find(".grid-view"));
    await click(rows()[0]);
    await wait(() => find(".asset-inspector"));
    await click(rows()[1].querySelector('input[type="checkbox"]'));
    await wait(() => find(".asset-summary h2")?.textContent === "2件選択中");
    await click(find('[aria-label="グリッド"]'));
    assert.equal(find(".grid-view").querySelectorAll(".asset-row.selected").length, 2);
    await click(find(".asset-add"));
    await wait(() => find(".asset-batch"));
    const add = find(".asset-batch footer button:last-child");
    assert.ok(!add.disabled);
    const selectedSet = find(".asset-batch option:nth-child(2)").textContent;
    assert.equal(selectedSet, "基本メイク");
    const before = (await saved(id)).entries.length;
    const count = Number.parseInt(add.textContent);
    await click(add);
    await wait(() => button(".asset-batch", "一覧に戻る"));
    assert.equal((await saved(id)).entries.length, before + count);
    await click(button(".asset-batch", "固定を解除"));
    await wait(() => button(".asset-batch", "セットを固定"));
    assert.equal(find('.asset-favorites a[href="#/sets/' + id + '"]'), null);
    await click(button(".asset-batch", "セットを固定"));
    await wait(() => find('.asset-favorites a[href="#/sets/' + id + '"]'));
    await click(button(".asset-batch", "一覧に戻る"));
    await route("#/sets/" + id);
    await wait(() => find(".as-hero-actions"));
    await route("#/assets/outfit");
    await wait(() => find(".grid-view")?.querySelectorAll(".asset-row.selected").length === 2);
    await click(find(".asset-add"));
    await wait(() => find(".asset-batch"));
    assert.ok(find(".asset-batch footer button:last-child").disabled, "duplicates cannot overwrite file selections");
  } finally {
    await act(async () => root.unmount());
    await server.close();
  }
});
