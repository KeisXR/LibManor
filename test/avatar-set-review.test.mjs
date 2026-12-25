import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

function draft(id, changes = {}) {
  const product = (boothId, title, reason, selected = true, body = false) => ({
    boothId, title, reason, selected, body, files: [], evidence: [],
  });
  return {
    id, name: "春の衣装 " + id, projectName: "テスト用プロジェクト", projectId: "project/A",
    avatarId: "spring",
    items: [
      product("1", "アバター本体", "この子の元の Prefab", false, true),
      { ...product("2", "ジャケット", "衣装の Prefab が一致"), files: ["jacket.zip"], fileHint: "素材の識別子とサイズから版を推定", evidence: ["メッシュ", "マテリアル"] },
      product("3", "帽子", "着せ替えでオン"),
      product("4", "古い靴", "非表示", false),
    ],
    tools: [
      { name: "FaceEmo", kind: "faceEmo", relation: "both", boothId: "5" },
      { name: "テスト用", kind: "other", relation: "output", boothId: null },
    ],
    warnings: [], unmatched: 0, ...changes,
  };
}

test("Unity avatar set review and set provider", async t => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://localhost/#/sets");
  window.history = { replaceState: (_, __, url) => { if (url) window.location.hash = url; } };
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "HTMLSelectElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement: el } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  const delay = () => new Promise(resolve => setTimeout(resolve, 5));
  const find = selector => document.querySelector(selector);
  const review = () => find(".avatar-set-review");
  const apply = () => find(".avatar-set-review footer .primary");
  const control = id => find(`.avatar-set-review input[aria-label$="${id}"]`);
  const button = text => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === text);
  const run = fn => act(async () => { fn(); await delay(); });
  const click = node => run(() => {
    assert.ok(node && !node.disabled, "enabled button");
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  });
  // linkedom doesn't synthesize a React change event from input/checkbox clicks.
  const change = (node, value) => run(() => {
    assert.ok(node, "input exists");
    const key = Object.keys(node).find(k => k.startsWith("__reactProps$"));
    node[key].onChange({ target: { value } });
  });
  const wake = () => run(() => window.dispatchEvent(new Event("avatar-set-pending")));
  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { AssetSetsProvider, useAssetSets } = await server.ssrLoadModule("/src/assetSets.tsx");
    const { AssetSetsPage } = await server.ssrLoadModule("/src/pages/AssetSetsPage.tsx");
    const { ProjectDetailPage } = await server.ssrLoadModule("/src/pages/ProjectDetailPage.tsx");
    const { extractSetMetadata } = await server.ssrLoadModule("/src/assetSetImport.ts");
    await t.test("preview hands a saved avatar to the normal review queue and creates a set", async () => {
      const id = "a1b2c3d4e5f60002";
      const { avatars } = await api.listSavedAvatars(id);
      assert.ok(avatars.some(a => !a.active));
      const prefab = avatars.find(a => a.kind === "prefab");
      const preview = await api.inspectSavedAvatar(id, prefab.key);
      assert.equal(preview.savedSource, prefab.source);
      assert.ok(preview.items.length > 0);
      assert.deepEqual(await api.pendingAvatarSets(), []);
      const portraits = await api.avatarPortraits(id, avatars.map(a => a.portraitId));
      assert.equal(portraits.length, avatars.length);
      assert.ok(portraits.every(p => !p.portraitOnline && !p.portraitManual));
      const key = await api.prepareSavedAvatarSet(id, prefab.key);
      const row = (await api.pendingAvatarSets()).find(d => d.id === key);
      assert.equal(row.savedSource, prefab.source);
      assert.equal(row.avatarId, "lime");
      const mutation = await api.createAvatarSet({
        id: key, avatarId: row.avatarId, name: row.name,
        boothIds: row.items.filter(a => a.selected).map(a => a.boothId), toolKinds: [],
      });
      assert.ok(mutation.changed[0].entries.length);
      assert.deepEqual(await api.pendingAvatarSets(), []);
      await assert.rejects(api.prepareSavedAvatarSet(id, "bad-key"), /見つかりません/);
    });
    const saved = [], dismissed = [], failed = [], imports = [];
    const shell = {
      revision: 0, notify: () => {}, fail: message => failed.push(message),
      openSetInUnity: info => imports.push(info),
    };
    const original = {
      id: "before", name: "元のセット", avatarIds: [], entries: [], folders: [], updated: 1, pinned: false,
    };
    let pending = [draft("first")];
    let controller;
    api.assetSets = async () => [original];
    api.avatars = async () => [{ id: "spring", displayName: "春", aliases: [] }, { id: "winter", displayName: "冬", aliases: [] }];
    api.assetSetItems = async ids => draft("sample").items.filter(row => ids.includes(row.boothId))
      .map(row => ({ ...row, downloads: [], localFiles: [] }));
    const fetch = api.pendingAvatarSets = async () => [...pending];
    api.dismissAvatarSet = async id => {
      dismissed.push(id);
      pending = pending.filter(d => d.id !== id);
    };
    const create = api.createAvatarSet = async selection => {
      const d = pending.find(d => d.id === selection.id);
      assert.ok(d);
      saved.push(selection);
      pending = pending.filter(row => row !== d);
      const set = {
        ...original, id: "set/" + selection.id, name: selection.name,
        avatarIds: selection.avatarId ? [selection.avatarId] : [],
        entries: d.items.filter(item => selection.boothIds.includes(item.boothId))
          .map(({ boothId, files }) => ({ boothId, files })),
        tools: d.tools.filter(tool => selection.toolKinds.includes(tool.kind)),
      };
      return { id: set.id, changed: [set], deleted: null };
    };
    function Page({ id }) {
      controller = useAssetSets();
      return el(AssetSetsPage, { id });
    }
    const render = id => run(() => root.render(el(ShellProvider, { value: shell },
      el(AssetSetsProvider, null, el(Page, { id })))));

    await t.test("restore on mount, preserve selection on new arrivals, save once and leave current editing untouched", async () => {
      await render();
      assert.equal(apply().textContent, "2商品で作成");
      assert.equal(control("アバター本体").checked, false);
      assert.equal(control("帽子").checked, true);
      assert.equal(control("古い靴").checked, false);
      assert.match(review().textContent, /jacket.zip/);
      assert.match(review().textContent, /サイズから版を推定/);
      assert.match(find(".avatar-set-evidence").textContent, /メッシュ/);
      const toolInputs = document.querySelectorAll(".avatar-set-extra > label input");
      assert.deepEqual([...toolInputs].map(i => i.checked), [true, false]);
      await change(toolInputs[0]);
      assert.equal(apply().textContent, "2商品で作成");
      await change(toolInputs[0]);
      await change(find(".avatar-set-fields input"), "　ジャケットだけ　");
      await change(find(".avatar-set-fields select"), "winter");
      await change(control("帽子"));
      assert.equal(apply().textContent, "1商品で作成");
      await run(() => controller.start({ setId: "before" }));
      pending.unshift(draft("second", { avatarId: null }));
      await wake();
      assert.equal(find(".avatar-set-fields input").value, "　ジャケットだけ　");
      assert.match(find(".avatar-set-source").textContent, /first.*ほかに 1件/);
      await run(() => { apply().click(); apply().click(); });
      assert.deepEqual(saved, [{ id: "first", name: "ジャケットだけ", avatarId: "winter", boothIds: ["2"], toolKinds: ["faceEmo"] }]);
      assert.equal(location.hash, "#/sets/set%2Ffirst");
      assert.deepEqual(controller.editing, { setId: "before" });
      assert.equal(controller.sets.find(set => set.id === "before"), original);
      assert.match(find(".avatar-set-source").textContent, /second/);
      assert.ok(apply().disabled, "unknown avatar must explicitly choose a target or generic");
      await change(find(".avatar-set-fields select"), "__generic__");
      await change(control("アバター本体"));
      await change(control("古い靴"));
      await click(apply());
      assert.deepEqual(saved[1].boothIds, ["1", "2", "3", "4"]);
      assert.equal(saved[1].avatarId, null);
      assert.equal(review(), null);
    });

    await t.test("tools appear in the saved detail and never enter bulk Import", async () => {
      await render("set/first");
      assert.match(find(".avatar-set-tools").textContent, /FaceEmo/);
      assert.match(find(".as-hero-meta-row").textContent, /商品 1点.*使用ツール 1件/);
      assert.equal(document.querySelectorAll(".as-entry-list .as-entry-row").length, 1);
      await click(button("Unity に渡す"));
      const set = controller.sets.find(s => s.id === "set/first");
      assert.deepEqual(extractSetMetadata(set).recordedFilesByBoothId, { "2": ["jacket.zip"] });
      assert.equal(imports[0].setId, set.id);
      assert.ok(!("tools" in imports[0]));
      await render();
      await click(button("Unity から作成"));
      assert.match(find(".avatar-set-guide").textContent, /Hierarchy/);
    });

    await t.test("wait for another dialog to close and let Escape discard only the current draft", async () => {
      await run(() => controller.form());
      pending = [draft("wait")];
      await wake();
      assert.equal(review(), null);
      assert.ok(find(".set-dialog-form"));
      await click(find(".set-dialog-form header button"));
      assert.ok(review());
      await run(() => review().dispatchEvent(new Event("cancel", { cancelable: true })));
      assert.deepEqual(dismissed, ["wait"]);
      const modal = document.createElement("div");
      modal.setAttribute("aria-modal", "true");
      document.body.append(modal);
      pending = [draft("after-import")];
      await wake();
      assert.equal(review(), null);
      await run(() => modal.remove());
      assert.ok(review());
      await click(button("キャンセル"));
      assert.equal(review(), null);
    });

    await t.test("ambiguous candidates, rescan, retries and expiry", async () => {
      pending = [draft("partial", { items: [draft("x").items[3]], warnings: ["一部のファイルを調べ直してください"],
        unmatched: 96, unmatchedByKind: { prefab: 5, clip: 86, controller: 5 } })];
      await wake();
      const details = find("details.avatar-set-notice");
      assert.ok(!details.hasAttribute("open"));
      assert.equal(details.querySelector("summary").textContent, "商品が見つからないとき");
      assert.match(details.textContent, /Prefab 5件/);
      assert.match(details.textContent, /アニメーションクリップ 86件、コントローラー 5件/);
      assert.doesNotMatch(review().textContent, /96件|メッシュ 0件/);
      assert.match(find(".avatar-set-notice .warn-text").textContent, /調べ直して/);
      assert.ok(find(".avatar-set-extra").hasAttribute("open"));
      assert.ok(apply().disabled);
      await change(control("古い靴"));
      api.createAvatarSet = async () => { throw new Error("商品が変更されました"); };
      await click(apply());
      assert.match(find(".avatar-set-review [role=alert]").textContent, /商品が変更/);
      assert.equal(control("古い靴").checked, true);
      pending = [];
      await click(apply());
      assert.equal(review(), null);
      assert.deepEqual(failed, ["商品が変更されました"]);
      api.createAvatarSet = create;
      pending = [draft("empty", { items: [] })];
      await wake();
      assert.ok(find("details.avatar-set-notice").hasAttribute("open"));
      assert.ok(apply().disabled);
      await click(button("確認を閉じて導入済みアセットへ"));
      assert.equal(location.hash, "#/projects/project%2FA/assets");
      assert.equal(dismissed.at(-1), "empty");
      assert.equal(saved.length, 2);
    });

    await t.test("late list response cannot replace newer results, and large lists render in pages", async () => {
      let resolve;
      api.pendingAvatarSets = () => new Promise(done => { resolve = done; });
      await wake();
      api.pendingAvatarSets = fetch;
      const many = Array.from({ length: 300 }, (_, n) => ({
        ...draft("x").items[1], boothId: String(1000 + n), title: "サンプル " + n, files: [`case-${n}.zip`],
      }));
      pending = [draft("new", { items: many })];
      await wake();
      await run(() => resolve([draft("old")]));
      assert.equal(apply().textContent, "300商品で作成");
      assert.equal(document.querySelectorAll(".avatar-set-candidates > li").length, 40);
      await click(button("さらに表示 残り 260 点"));
      assert.equal(document.querySelectorAll(".avatar-set-candidates > li").length, 80);
      await change(find(".avatar-set-review input[type=search]"), "CASE-299.zip");
      assert.match(review().textContent, /299点を選択/);
      assert.equal(document.querySelectorAll(".avatar-set-candidates > li").length, 1);
      await click(button("キャンセル"));
    });

    await t.test("a failed cancel closes the review without looping and reports the error", async () => {
      const dismiss = api.dismissAvatarSet;
      api.dismissAvatarSet = async () => { throw new Error("取り消しに失敗しました"); };
      pending = [draft("dismiss-error")];
      await wake();
      await click(button("キャンセル"));
      assert.equal(review(), null);
      assert.equal(failed.at(-1), "取り消しに失敗しました");
      pending = [];
      api.dismissAvatarSet = dismiss;
    });

    const firstProject = {
      id: "one", name: "アバターの改変", path: "D:/Works/Spring", kind: "avatar", avatars: [],
      packages: [], state: "ok", running: "closed", modified: null, bridgeInstalled: false, editorAvailable: false,
    };
    const secondProject = { ...firstProject, id: "two", name: "冬服", path: "D:/Winter" };
    const models = [
      { key: "p", name: "モデル", source: "Assets/Models/素体.prefab", kind: "prefab", active: true },
      { key: "s", name: "冬服", source: "Assets/Scenes/室内.unity", kind: "scene", active: true },
      { key: "h", name: "春服", source: "Assets/Scenes/室内.unity", kind: "scene", active: false },
    ];
    const picker = () => find(".saved-avatar-picker");
    const query = () => find(".saved-avatar-picker input[type=search]");
    const pick = text => [...document.querySelectorAll(".saved-picker-row")].find(row => row.textContent.includes(text));
    await t.test("project picker searches, ignores stale responses, shows warnings and retries", async () => {
      let rejectList = true, resolve;
      api.unityProjects = async () => {
        if (rejectList) throw new Error("一覧を読めません");
        return { projects: [firstProject, secondProject, { ...firstProject, id: "hide", hidden: true }] };
      };
      api.listSavedAvatars = projectId => projectId === "one"
        ? new Promise(done => { resolve = done; })
        : Promise.reject(new Error("シーンを読めません"));
      await render();
      await click(button("保存済みアバターから"));
      assert.match(picker().textContent, /一覧を読めません/);
      rejectList = false;
      await click(button("もう一度読み込む"));
      assert.equal(document.querySelectorAll(".saved-picker-row").length, 2);
      await change(query(), "ＳＰＲＩＮＧ");
      assert.equal(document.querySelectorAll(".saved-picker-row").length, 1);
      await click(pick("改変"));
      assert.match(picker().textContent, /探しています/);
      await click(button("プロジェクト選択へ"));
      assert.equal(query().value, "ＳＰＲＩＮＧ");
      await change(query(), "冬");
      await click(pick("冬服"));
      assert.match(picker().textContent, /シーンを読めません/);
      api.listSavedAvatars = async () => ({ avatars: [], warnings: ["読み取れない形式"] });
      await click(button("もう一度読み込む"));
      assert.match(picker().textContent, /読み取れない形式/);
      assert.match(picker().textContent, /見つかりませんでした/);
      await run(() => resolve({ avatars: models, warnings: [] }));
      assert.ok(!pick("春服"));
      api.listSavedAvatars = async () => ({
        avatars: [...models, ...Array.from({ length: 100 }, (_, i) => ({ ...models[0], key: String(i), name: "例 " + i }))],
        warnings: [],
      });
      await click(button("再読み込み"));
      assert.equal(document.querySelectorAll(".saved-picker-row").length, 50);
      await click(button("さらに表示 残り 53 件"));
      assert.equal(document.querySelectorAll(".saved-picker-row").length, 100);
      await change(query(), "例 99");
      assert.equal(document.querySelectorAll(".saved-picker-row").length, 1);
      await click(pick("例 99"));
      assert.equal(button("商品を確認").disabled, false);
      await change(query(), "該当なし");
      assert.equal(button("商品を確認").disabled, true);
      await click(button("絞り込みを解除"));
      await click(button("キャンセル"));
      assert.equal(picker(), null);
    });

    await t.test("the project detail opens saved avatars with no extension or editor and prioritizes the chosen review", async () => {
      const calls = [];
      api.unityProjectContents = async () => ({ scannedAt: 1, stale: false, complete: true, products: [] });
      api.listSavedAvatars = async id => { calls.push(id); return { avatars: models, warnings: [] }; };
      let attempts = 0;
      api.prepareSavedAvatarSet = async (id, key) => {
        calls.push([id, key]);
        if (!attempts++) throw new Error("ファイルが更新されました");
        pending = [draft("editor"), draft("offline", { savedSource: models[2].source, unmatched: 1 })];
        window.dispatchEvent(new Event("avatar-set-pending"));
        return "offline";
      };
      await run(() => root.render(el(ShellProvider, { value: shell },
        el(AssetSetsProvider, null, el(ProjectDetailPage, { id: firstProject.id, view: "manage" })))));
      await click(button("アバターからセット作成"));
      assert.deepEqual(calls, ["one"]);
      assert.equal(document.querySelectorAll(".saved-picker-group").length, 2);
      assert.match(find(".saved-picker-group").textContent, /室内\.unity.*冬服.*春服.*非表示/);
      await click(button("Prefab 1"));
      assert.ok(pick("モデル") && !pick("冬服"));
      await click(button("シーン 2"));
      await change(query(), "非表示 室内");
      assert.ok(pick("春服") && !pick("冬服"));
      await click(pick("春服"));
      await click(button("商品を確認"));
      assert.match(picker().textContent, /ファイルが更新されました/);
      const submit = button("商品を確認");
      await run(() => { submit.click(); submit.click(); });
      assert.deepEqual(calls, ["one", ["one", "h"], ["one", "h"]]);
      assert.equal(picker(), null);
      assert.match(review().textContent, /保存済みアバター.*offline.*室内\.unity/);
      assert.doesNotMatch(review().textContent, /Unity から|エディタ拡張/);
      await click(apply());
      assert.equal(saved.at(-1).id, "offline");
      assert.match(location.hash, /sets\/set%2Foffline/);
      assert.match(find(".avatar-set-source").textContent, /editor/);
      await click(find(".avatar-set-review footer .secondary"));
    });

    await t.test("cancel while matching dismisses only the matching draft, never creating a set", async () => {
      const before = saved.length;
      let finish;
      api.prepareSavedAvatarSet = () => new Promise(done => { finish = done; });
      await render();
      await click(button("保存済みアバターから"));
      await click(pick("改変"));
      await click(pick("モデル"));
      await click(button("商品を確認"));
      assert.ok(button("商品を確認").disabled);
      await run(() => picker().dispatchEvent(new Event("cancel", { cancelable: true })));
      assert.match(picker().textContent, /取り消しています/);
      pending = [draft("separate"), draft("discard", { savedSource: models[0].source })];
      await wake();
      assert.equal(review(), null);
      await run(() => finish("discard"));
      assert.equal(dismissed.at(-1), "discard");
      assert.equal(saved.length, before);
      assert.match(find(".avatar-set-source").textContent, /separate/);
      await click(find(".avatar-set-review footer .secondary"));
    });

    await t.test("Tauri event registration, receive and cleanup", { timeout: 10000 }, async () => {
      await run(() => root.render(null));
      mockIPC(() => undefined, { shouldMockEvents: true });
      let reads = 0;
      const subscribed = new Promise(resolve => {
        api.pendingAvatarSets = () => { reads++; resolve(); return fetch(); };
      });
      await render();
      await act(() => subscribed);
      assert.equal(reads, 1);
      pending = [draft("event")];
      await act(async () => { await emit("avatar-set-pending"); await delay(); });
      assert.match(find(".avatar-set-source").textContent, /event/);
      await run(() => root.render(null));
      assert.equal(window.__TAURI_INTERNALS__.callbacks.size, 0);
      assert.equal(reads, 2);
    });
  } finally {
    await act(async () => root.unmount());
    await server.close();
    if (window.__TAURI_INTERNALS__) clearMocks();
  }
});
