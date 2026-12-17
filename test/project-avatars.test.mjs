import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
  };
}

test("project avatars pure helpers cover priority, scale, disambiguation, recapture and chunking", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  try {
    const mod = await server.ssrLoadModule("/src/projectAvatars.ts");
    const {
      annotateSavedAvatars,
      applyPortraitUpdates,
      chunkPortraitIds,
      collectVisiblePortraitIds,
      describeRecaptureState,
      filterDraftItems,
      filterSavedAvatars,
      resolveAvatarPortrait,
      splitDraftItems,
    } = mod;

    // 1. サムネイル解決の優先順位: 手動 > 自動 > その子と判断できる BOOTH 画像（1体のみ代替可） > プレースホルダー
    const avatarsById = new Map([
      ["plum", { thumbnailPath: null, thumbnailUrl: "https://booth.pximg.net/plum.png" }],
      ["manuka", { thumbnailPath: null, thumbnailUrl: "https://booth.pximg.net/manuka.png" }],
    ]);
    // テストは非 Tauri なので mediaSrc(path, null) は null を返す点に注意し、Tauri モードでの解決も確認する
    const prevTauri = globalThis.window;
    globalThis.window = { __TAURI_INTERNALS__: { convertFileSrc: (p) => `asset://localhost/${encodeURIComponent(p)}` } };
    try {
      const manual = resolveAvatarPortrait(
        { portraitId: "p1", portraitPath: "C:/thumbs/manual.png", portraitManual: true },
        { projectAvatars: [{ id: "plum", name: "プラム" }], avatarsById, cacheVersion: 2 },
      );
      assert.equal(manual.source, "manual");
      assert.equal(manual.isFallback, false);
      assert.match(manual.src, /manual\.png\?v=2$/);

      const auto = resolveAvatarPortrait(
        { portraitId: "p1", portraitPath: "C:/thumbs/auto.png", portraitManual: false },
        { projectAvatars: [{ id: "plum", name: "プラム" }], avatarsById, cacheVersion: 1 },
      );
      assert.equal(auto.source, "auto");
      assert.equal(auto.isFallback, false);
      assert.match(auto.src, /auto\.png\?v=1$/);
    } finally {
      globalThis.window = prevTauri;
    }

    // 未調査でプロジェクト紐付けが 1 体だけなら BOOTH 代替画像を使う
    const boothSingle = resolveAvatarPortrait(
      { portraitId: "p2", portraitPath: null, portraitManual: false },
      { projectAvatars: [{ id: "plum", name: "プラム" }], avatarsById },
    );
    assert.equal(boothSingle.source, "booth");
    assert.equal(boothSingle.isFallback, true);
    assert.equal(boothSingle.src, "https://booth.pximg.net/plum.png");

    // プロジェクト紐付けが 2 体あるときは未調査の個体に勝手に流用しない
    const boothMulti = resolveAvatarPortrait(
      { portraitId: "p2", portraitPath: null, portraitManual: false },
      { projectAvatars: [{ id: "plum", name: "プラム" }, { id: "manuka", name: "マヌカ" }], avatarsById },
    );
    assert.equal(boothMulti.source, "placeholder");
    assert.equal(boothMulti.src, null);

    // 調査結果でその子の avatarId が特定できた場合は 2 体プロジェクトでも BOOTH 画像を使う
    const boothInspected = resolveAvatarPortrait(
      { portraitId: "p2", portraitPath: null, portraitManual: false },
      {
        projectAvatars: [{ id: "plum", name: "プラム" }, { id: "manuka", name: "マヌカ" }],
        avatarsById,
        inspectedDraft: { avatarId: "manuka" },
      },
    );
    assert.equal(boothInspected.source, "booth");
    assert.equal(boothInspected.src, "https://booth.pximg.net/manuka.png");

    // 調査して本体を特定できなかった（avatarId: null）場合は 1 体プロジェクトでも推測流用しない
    const boothUnknownAfterInspect = resolveAvatarPortrait(
      { portraitId: "p2", portraitPath: null, portraitManual: false },
      {
        projectAvatars: [{ id: "plum", name: "プラム" }],
        avatarsById,
        inspectedDraft: { avatarId: null },
      },
    );
    assert.equal(boothUnknownAfterInspect.source, "placeholder");
    assert.equal(boothUnknownAfterInspect.src, null);

    // 2. シーンと Prefab の並び・同名ファイル区別・同一シーン内の同名個体区別
    const annotated = annotateSavedAvatars([
      { key: "pf", name: "Salt", source: "Assets/Avatars/Salt.prefab", kind: "prefab", active: true },
      { key: "s1", name: "Salt", source: "Assets/Scenes/A/Main.unity", kind: "scene", active: true },
      { key: "s2", name: "Salt", source: "Assets/Scenes/A/Main.unity", kind: "scene", active: false },
      { key: "s3", name: "Salt", source: "Assets/Scenes/B/Main.unity", kind: "scene", active: true },
    ]);
    assert.deepEqual(annotated.map((x) => x.avatar.key), ["s1", "s2", "s3", "pf"]);
    assert.equal(annotated[0].displaySource, "A/Main.unity");
    assert.equal(annotated[0].duplicateIndex, 1);
    assert.equal(annotated[0].duplicateTotal, 2);
    assert.equal(annotated[1].duplicateIndex, 2);
    assert.equal(annotated[2].displaySource, "B/Main.unity");
    assert.equal(annotated[2].duplicateIndex, 0);
    assert.equal(annotated[3].displaySource, "Salt.prefab");

    // 絞り込み（NFKC・非表示・種類）
    assert.equal(filterSavedAvatars(annotated, { query: "非表示", kind: "all", showInactive: true }).length, 1);
    assert.equal(filterSavedAvatars(annotated, { query: "", kind: "all", showInactive: false }).length, 3);
    assert.equal(filterSavedAvatars(annotated, { query: "ＳＡＬＴ", kind: "prefab", showInactive: true }).length, 1);

    // 3. 1024 件上限の分割と表示優先収集
    const manyIds = Array.from({ length: 2100 }, (_, i) => `id-${i}`);
    const chunks = chunkPortraitIds([...manyIds, "id-0", "", null, undefined]);
    assert.deepEqual(chunks.map((c) => c.length), [1024, 1024, 52]);
    const polled = collectVisiblePortraitIds(
      manyIds.map((portraitId) => ({ portraitId })),
      { portraitId: "selected-first" },
    );
    assert.equal(polled.length, 1024);
    assert.equal(polled[0], "selected-first");

    // 4. 再撮影条件の判定
    const sceneOnlineAuto = describeRecaptureState(
      { kind: "scene", source: "Assets/Scenes/Main.unity", portraitId: "p1", portraitManual: false, portraitOnline: true },
      true,
    );
    assert.equal(sceneOnlineAuto.showButton, true);
    assert.equal(sceneOnlineAuto.canRecapture, true);

    const sceneOnlineManual = describeRecaptureState(
      { kind: "scene", source: "Assets/Scenes/Main.unity", portraitId: "p1", portraitManual: true, portraitOnline: true },
      true,
    );
    assert.equal(sceneOnlineManual.showButton, true);
    assert.equal(sceneOnlineManual.canRecapture, false);
    assert.equal(sceneOnlineManual.needsClearManual, true);
    assert.match(sceneOnlineManual.hint, /手動画像を解除/);

    const sceneOffline = describeRecaptureState(
      { kind: "scene", source: "Assets/Scenes/Main.unity", portraitId: "p1", portraitManual: false, portraitOnline: false },
      true,
    );
    assert.equal(sceneOffline.showButton, false);
    assert.equal(sceneOffline.canRecapture, false);
    assert.match(sceneOffline.hint, /Main\.unity/);

    const prefabOnline = describeRecaptureState(
      { kind: "prefab", source: "Assets/Avatars/Salt.prefab", portraitId: "p2", portraitManual: false, portraitOnline: true },
      true,
    );
    assert.equal(prefabOnline.showButton, false);
    assert.equal(prefabOnline.canRecapture, false);

    const noBridge = describeRecaptureState(
      { kind: "scene", source: "Assets/Scenes/Main.unity", portraitId: "p1", portraitManual: false, portraitOnline: true },
      false,
    );
    assert.equal(noBridge.showButton, false);
    assert.equal(noBridge.canRecapture, false);

    // 5. applyPortraitUpdates の変更検知
    const updated = applyPortraitUpdates(
      [{ key: "a", name: "A", source: "s", kind: "scene", active: true, portraitId: "p1", portraitPath: null, portraitManual: false, portraitOnline: false }],
      [{ portraitId: "p1", portraitPath: "/tmp/a.png", portraitManual: false, portraitOnline: true }],
    );
    assert.deepEqual(updated.changedPortraitIds, ["p1"]);
    assert.equal(updated.avatars[0].portraitOnline, true);
    assert.equal(updated.avatars[0].portraitPath, "/tmp/a.png");

    // 6. splitDraftItems & filterDraftItems
    const split = splitDraftItems({
      id: "d1", name: "Salt", projectId: "p", projectName: "P", avatarId: "salt",
      items: [
        { boothId: "1", title: "本体", selected: false, body: true, reason: "本体", files: [], evidence: [] },
        { boothId: "2", title: "ワンピース", selected: true, body: false, reason: "一致", files: ["dress.zip"], evidence: ["Mesh"] },
        { boothId: "3", title: "古い靴", selected: false, body: false, reason: "非表示", files: [], evidence: [] },
      ],
      tools: [], warnings: [], unmatched: 0,
    });
    assert.deepEqual(split.body.map((x) => x.boothId), ["1"]);
    assert.deepEqual(split.confirmed.map((x) => x.boothId), ["2"]);
    assert.deepEqual(split.candidates.map((x) => x.boothId), ["3"]);
    assert.equal(filterDraftItems(split.confirmed, "dress").length, 1);
    assert.equal(filterDraftItems(split.confirmed, "none").length, 0);
  } finally {
    await server.close();
  }
});

test("projectAvatars.css follows the accent rule and 4:3 portrait framing", () => {
  const css = readFileSync(new URL("../src/projectAvatars.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /var\(--line-(?:accent|selection)\)/, "朱のアクセントは styles.css の集約ブロックのみ");
  assert.doesNotMatch(css, /font-weight:\s*(?:650|700)\b/, "太字は 600 まで");
  assert.doesNotMatch(css, /overscroll-behavior|overflow(?:-y)?\s*:\s*(?:auto|scroll)|max-height\s*:/);
  assert.match(css, /\.pa-thumb\s*\{[^}]*aspect-ratio:\s*4\s*\/\s*3/s);
  assert.match(css, /\.pa-detail-portrait\s*\{[^}]*aspect-ratio:\s*4\s*\/\s*3/s);
});

test("ProjectAvatars and ProjectDetailPage UI flows, concurrency, StrictMode and bridge guidance", async (t) => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://localhost/#/projects/p1");
  window.localStorage = createStorage();
  window.sessionStorage = createStorage();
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
    "localStorage",
    "sessionStorage",
  ]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const { act, createElement: el, StrictMode, useState } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const server = await createServer({ server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom" });
  const delay = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = (fn) => act(async () => { fn(); await delay(); });
  const find = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const button = (text) => all("button").find((b) => b.textContent.trim() === text);
  const click = (node) => run(() => {
    assert.ok(node && !node.disabled, `enabled button expected, got ${node?.textContent}`);
    node.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  });
  const change = (node, value) => run(() => {
    assert.ok(node, "input exists");
    const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
    node[key].onChange({ target: { value, checked: Boolean(value) } });
  });

  try {
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { AssetSetsProvider } = await server.ssrLoadModule("/src/assetSets.tsx");
    const { ProjectAvatars: Roster } = await server.ssrLoadModule("/src/components/ProjectAvatars.tsx");
    let returnToRoster;
    function ProjectAvatars(props) {
      const [selectedKey, onSelect] = useState(null);
      returnToRoster = () => onSelect(null);
      return el(Roster, { ...props, selectedKey, onSelect });
    }
    const { ProjectDetailPage } = await server.ssrLoadModule("/src/pages/ProjectDetailPage.tsx");
    const { clearSavedAvatarsCache } = await server.ssrLoadModule("/src/projectAvatars.ts");

    const baseProject = {
      id: "p1",
      name: "Salt-Origin",
      path: "D:/Projects/Salt-Origin",
      state: "ok",
      version: "2022.3.22f1",
      kind: "avatar",
      packages: [],
      source: "alcom",
      hidden: false,
      running: "open",
      editorAvailable: true,
      avatars: [{ id: "salt", name: "ソルト" }],
      modified: null,
      bridgeInstalled: false,
      bridgeNeedsRepair: false,
    };
    const avatarCards = [
      { id: "salt", displayName: "ソルト", aliases: [], owned: true, thumbnailPath: null, thumbnailUrl: "https://booth.pximg.net/salt.png" },
    ];
    const avatarsById = new Map(avatarCards.map((c) => [c.id, c]));
    const contents = {
      scannedAt: 100,
      complete: true,
      stale: false,
      products: [
        {
          boothId: "100",
          title: "セーラーワンピース",
          thumbnailPath: null,
          thumbnailUrl: "https://booth.pximg.net/dress.png",
          category: "outfit",
          link: { kind: "asset", avatarId: null },
          verdict: "installed",
          packages: [],
          adjusted: 0,
        },
      ],
    };

    const notices = [];
    const errors = [];
    const shell = {
      revision: 0,
      notify: (msg) => notices.push(msg),
      fail: (msg) => errors.push(msg),
    };

    let pendingDrafts = [];
    api.assetSets = async () => [];
    api.avatars = async () => avatarCards;
    api.assetSetItems = async () => [];
    api.pendingAvatarSets = async () => [...pendingDrafts];
    api.dismissAvatarSet = async (id) => {
      pendingDrafts = pendingDrafts.filter((d) => d.id !== id);
    };
    api.unityProjectContents = async () => contents;
    api.unityProjectSuggestions = async () => ({ scanned: true, items: [] });

    await t.test("installed assets open directly without scanning avatars or nesting scroll panes", async () => {
      let lists = 0;
      api.listSavedAvatars = async () => { lists++; return { avatars: [], warnings: [] }; };
      api.unityProjects = async () => ({ projects: [baseProject], alcomFound: true, alcomPath: "" });
      await run(() => root.render(el(ShellProvider, { value: shell }, el(ProjectDetailPage, { id: "p1", view: "assets" }))));
      assert.equal(lists, 0);
      assert.equal(find(".pa-section"), null);
      assert.match(find(".project-products").textContent, /セーラーワンピース/);
      assert.equal(find(".project-detail-nav [aria-current]").getAttribute("href"), "#/projects/p1/assets");
      const search = find('[aria-label="導入済みアセットを絞り込む"]');
      await change(search, "一致しない商品");
      assert.equal(find(".project-product"), null);
      await change(search, "セーラー");
      assert.equal(all(".project-product").length, 1);
      await run(() => root.render(null));
    });

    await t.test("selecting a saved avatar replaces the project header and retains the filtered roster on return", async () => {
      let lists = 0;
      const avatars = ["Spring", "Summer"].map((name) => ({
        name, key: "row/" + name, source: "Assets/Main.unity", kind: "scene", active: true,
      }));
      api.listSavedAvatars = async () => { lists++; return { avatars, warnings: [] }; };
      api.unityProjects = async () => ({ projects: [baseProject], alcomFound: true, alcomPath: "" });
      api.inspectSavedAvatar = async () => ({
        items: [{ boothId: "100", title: "セーラーワンピース", selected: true, body: false,
          reason: "Prefab", files: ["onepiece.zip"], evidence: ["Assets/Dress.prefab"] }],
        tools: [], unmatched: 0, warnings: [],
      });
      const render = (avatarKey) => run(() => root.render(el(ShellProvider, { value: shell },
        el(ProjectDetailPage, { id: "p1", avatarKey }))));
      await render();
      await change(find('[aria-label="改変アバターを検索"]'), "Summer");
      assert.equal(all(".pa-card").length, 1);
      await click(find(".pa-card"));
      assert.equal(window.location.hash, "#/projects/p1/avatar/row%2FSummer");
      await render("row/Summer");
      assert.equal(find(".page-head"), null);
      assert.equal(find(".pa-grid"), null);
      assert.equal(find(".project-roster-return").getAttribute("href"), "#/projects/p1");
      assert.ok(find('.project-detail-nav a[href="#/projects/p1/assets"]'));
      assert.equal(find(".pa-detail h1").textContent, "Summer");
      assert.equal(find(".pa-evidence").hasAttribute("open"), false);
      assert.match(find(".pa-evidence").textContent, /onepiece.zip.*Assets\/Dress.prefab/);
      window.location.hash = find(".project-roster-return").getAttribute("href");
      await render();
      assert.equal(find('[aria-label="改変アバターを検索"]').value, "Summer");
      assert.equal(all(".pa-card").length, 1);
      assert.equal(lists, 1);
      await run(() => root.render(null));
    });

    await t.test("extensionless browsing, inspection race guard, manual portrait, and save to My Set", async () => {
      clearSavedAvatarsCache();
      notices.length = 0;
      errors.length = 0;
      const sampleAvatars = [
        { key: "k-salt-1", name: "Salt", source: "Assets/Scenes/Main.unity", kind: "scene", active: true, portraitId: "pid-1", portraitPath: null, portraitManual: false, portraitOnline: false },
        { key: "k-salt-2", name: "Salt", source: "Assets/Scenes/Main.unity", kind: "scene", active: false, portraitId: "pid-2", portraitPath: null, portraitManual: false, portraitOnline: false },
        { key: "k-prefab", name: "Salt_Base", source: "Assets/Avatars/Salt_Base.prefab", kind: "prefab", active: true, portraitId: "pid-3", portraitPath: null, portraitManual: false, portraitOnline: false },
      ];
      let listCalls = 0;
      api.listSavedAvatars = async () => {
        listCalls += 1;
        return { avatars: sampleAvatars, warnings: ["1件の古いファイルを確認できませんでした"] };
      };

      // A を先にクリックし、応答前に B に切り替えたとき A の遅延応答を捨てる
      let resolveFirst;
      api.inspectSavedAvatar = (projectId, avatarKey) => {
        if (avatarKey === "k-salt-1") {
          return new Promise((resolve) => {
            resolveFirst = () =>
              resolve({
                id: "ro-1", name: "Salt", projectId, projectName: "Salt-Origin", avatarId: "salt",
                items: [{ boothId: "999", title: "古い応答の商品", selected: true, body: false, reason: "遅れて届いた", files: [], evidence: [] }],
                tools: [], warnings: [], unmatched: 0,
              });
          });
        }
        return Promise.resolve({
          id: "ro-2", name: "Salt_Base", projectId, projectName: "Salt-Origin", avatarId: "salt",
          items: [
            { boothId: "50", title: "ソルト本体", selected: false, body: true, reason: "アバター本体", files: [], evidence: [] },
            { boothId: "100", title: "セーラーワンピース", selected: true, body: false, reason: "衣装の Prefab が一致", files: ["SailorDress.zip"], evidence: ["DressMesh"] },
            { boothId: "101", title: "古いコート", selected: false, body: false, reason: "非表示で切り替えを確認できず", files: [], evidence: [] },
          ],
          tools: [{ kind: "faceEmo", name: "FaceEmo", relation: "both", boothId: null }],
          warnings: [],
          unmatched: 3,
          unmatchedByKind: { prefab: 1, clip: 2 },
        });
      };

      const portraitCalls = [];
      api.setAvatarPortrait = async (projectId, portraitId, sourcePath) => {
        portraitCalls.push([projectId, portraitId, sourcePath]);
        return {
          portraitId,
          portraitPath: sourcePath,
          portraitManual: sourcePath !== null,
          portraitOnline: false,
        };
      };
      api.requestAvatarPortrait = async () => {
        throw new Error("拡張なしでは呼ばれない");
      };
      let prepareCalls = 0;
      api.prepareSavedAvatarSet = async (projectId, avatarKey) => {
        prepareCalls += 1;
        pendingDrafts = [{
          id: "draft-99",
          name: "Salt_Base",
          projectId,
          projectName: "Salt-Origin",
          avatarId: "salt",
          savedSource: "Assets/Avatars/Salt_Base.prefab",
          items: [{ boothId: "100", title: "セーラーワンピース", selected: true, body: false, reason: "一致", files: [], evidence: [] }],
          tools: [],
          warnings: [],
          unmatched: 0,
        }];
        window.dispatchEvent(new Event("avatar-set-pending"));
        return "draft-99";
      };

      await run(() =>
        root.render(
          el(
            StrictMode,
            null,
            el(
              ShellProvider,
              { value: shell },
              el(
                AssetSetsProvider,
                null,
                el(ProjectAvatars, {
                  project: baseProject,
                  contents,
                  avatarsById,
                  chooseThumbnail: async () => "C:/Pictures/custom.png",
                  pollIntervalMs: 0,
                }),
              ),
            ),
          ),
        ),
      );

      // StrictMode でも listSavedAvatars は 1 回だけ
      assert.equal(listCalls, 1);
      assert.equal(all(".pa-card").length, 3);
      // 同名個体 #1 / #2 と 非表示バッジ、BOOTH 代替画像が表示される
      assert.match(all(".pa-card")[0].textContent, /Salt.*#1/);
      assert.match(all(".pa-card")[0].title, /BOOTH 画像（代替）/);
      assert.ok(find(".pa-grid.is-compact"));
      assert.match(all(".pa-card")[1].textContent, /Salt.*#2.*非表示/);
      assert.match(all(".pa-card")[2].textContent, /Salt_Base.*prefab/i);
      assert.deepEqual(all(".pa-group").map(section => section.getAttribute("aria-label")), ["シーン", "Prefab"]);

      // A を選んでからすぐ B に切り替え、A の遅延応答が B を上書きしないことを確認
      await click(all(".pa-card")[0]);
      assert.equal(find(".pa-grid"), null);
      await run(returnToRoster);
      await click(all(".pa-card")[2]);
      await run(() => resolveFirst());
      assert.match(find(".pa-detail").textContent, /セーラーワンピース/);
      assert.doesNotMatch(find(".pa-detail").textContent, /古い応答の商品/);
      // 本体と使用商品が分かれている
      assert.match(find(".pa-body-strip").textContent, /本体.*ソルト/);
      // ほかの候補タブと使用ツールタブ
      await click(all('[role="tab"]').find((el) => el.textContent.includes("ほかの候補")));
      assert.match(find(".pa-detail-body").textContent, /古いコート/);
      await click(all('[role="tab"]').find((el) => el.textContent.includes("使用ツール")));
      assert.match(find(".pa-detail-body").textContent, /FaceEmo.*この子向けの設定と出力があります/);
      assert.match(find(".pa-detail-body").textContent, /一括 Import には含めません/);

      // 拡張なしでは再撮影ボタンが出ず、手動画像の設定・解除ができる
      assert.equal(button("再撮影"), undefined);
      await click(button("画像を設定…"));
      assert.deepEqual(portraitCalls[0], ["p1", "pid-3", "C:/Pictures/custom.png"]);
      assert.ok(button("手動画像を解除"));
      await click(button("手動画像を解除"));
      assert.deepEqual(portraitCalls[1], ["p1", "pid-3", null]);

      // 「マイセットに保存」で既存の AvatarSetReview が開く
      const saveBtn = button("マイセットに保存");
      await run(() => { saveBtn.click(); saveBtn.click(); });
      assert.equal(prepareCalls, 1);
      assert.ok(find(".avatar-set-review"), "既存の受信確認ダイアログが開く");
      await click(find(".avatar-set-review footer .secondary"));
      await run(returnToRoster);
      assert.equal(all(".pa-card").length, 3);
      assert.equal(listCalls, 1, "アバターを選んで戻ってもスキャンを繰り返さない");
      assert.ok(!find(".pa-detail"));
    });

    await t.test("extension installed: recapture condition, portrait event without rescan, StrictMode unlisten", async () => {
      clearSavedAvatarsCache();
      notices.length = 0;
      errors.length = 0;
      const bridgeProject = { ...baseProject, bridgeInstalled: true };
      const avatars = [
        { key: "online-auto", name: "OnlineAuto", source: "Assets/Scenes/Open.unity", kind: "scene", active: true, portraitId: "po-1", portraitPath: null, portraitManual: false, portraitOnline: true },
        { key: "online-manual", name: "OnlineManual", source: "Assets/Scenes/Open.unity", kind: "scene", active: true, portraitId: "po-2", portraitPath: "C:/m.png", portraitManual: true, portraitOnline: true },
        { key: "offline-scene", name: "OfflineScene", source: "Assets/Scenes/Closed.unity", kind: "scene", active: true, portraitId: "po-3", portraitPath: null, portraitManual: false, portraitOnline: false },
      ];
      let listCalls = 0;
      api.listSavedAvatars = async () => { listCalls += 1; return { avatars, warnings: [] }; };
      api.inspectSavedAvatar = async (projectId, key) => ({
        id: "ro-" + key, name: key, projectId, projectName: bridgeProject.name, avatarId: null,
        items: [], tools: [], warnings: [], unmatched: 0,
      });

      const requested = [];
      api.requestAvatarPortrait = async (projectId, portraitId) => {
        requested.push([projectId, portraitId]);
      };
      const portraitFetches = [];
      api.avatarPortraits = async (projectId, ids) => {
        portraitFetches.push([projectId, ids]);
        return [{ portraitId: "po-1", portraitPath: "C:/auto.png", portraitManual: false, portraitOnline: true }];
      };

      // StrictMode で最初のマウントがアンマウントされた後に解決する async listener の解除確認
      let listenerCalls = 0;
      let activeCallback = null;
      let cleanedUp = 0;
      const onPortraitChanged = (cb) => {
        const myCall = ++listenerCalls;
        return new Promise((resolve) => {
          setTimeout(() => {
            if (myCall === listenerCalls) activeCallback = cb;
            resolve(() => { cleanedUp += 1; });
          }, 1);
        });
      };

      await run(() =>
        root.render(
          el(
            StrictMode,
            null,
            el(
              ShellProvider,
              { value: shell },
              el(ProjectAvatars, {
                project: bridgeProject,
                contents,
                avatarsById,
                onPortraitChanged,
                pollIntervalMs: 0,
              }),
            ),
          ),
        ),
      );
      await delay(20);
      // StrictMode の 1 回目のリスナーは遅延解決後に即解除されている
      assert.equal(cleanedUp, 1);
      assert.equal(listCalls, 1);

      // 対象シーンが Unity で開いていて自動画像 → 再撮影ボタンが有効
      await click(all(".pa-card")[0]);
      assert.equal(button("再撮影").disabled, false);
      await click(button("再撮影"));
      assert.deepEqual(requested, [["p1", "po-1"]]);

      // 手動画像設定中は再撮影不可で解除を促す
      await run(returnToRoster);
      await click(all(".pa-card")[1]);
      assert.equal(button("再撮影").disabled, true);
      assert.match(find(".pa-portrait-hint").textContent, /手動画像を解除/);

      // オフラインのシーンは再撮影ボタンを出さず条件を明示
      await run(returnToRoster);
      await click(all(".pa-card")[2]);
      assert.equal(button("再撮影"), undefined);
      assert.match(find(".pa-portrait-hint").textContent, /Closed\.unity/);

      // 別プロジェクトのイベントは無視し、同一プロジェクトのイベントだけ avatarPortraits を呼ぶ（再スキャンしない）
      await run(() => activeCallback("other-project"));
      assert.equal(portraitFetches.length, 0);
      await run(() => activeCallback("p1", "po-1"));
      assert.equal(portraitFetches.length, 1);
      assert.deepEqual(portraitFetches[0], ["p1", ["po-1"]], "更新された個体だけを取得する");
      assert.equal(listCalls, 1, "画像更新イベントでは listSavedAvatars を呼び直さない");

      await run(() => root.render(null));
      assert.equal(cleanedUp, 2, "アンマウント時にリスナーが確実に解除される");
    });

    await t.test("large list pagination, inline error without shell.fail, and persistent bridge hint dismissal", async () => {
      clearSavedAvatarsCache();
      errors.length = 0;
      window.localStorage.clear();
      window.sessionStorage.clear();

      let shouldFail = true;
      const many = Array.from({ length: 60 }, (_, i) => ({
        key: `k-${i}`,
        name: `Avatar ${i}`,
        source: `Assets/Scenes/S${i % 3}.unity`,
        kind: "scene",
        active: true,
        portraitId: `pid-${i}`,
      }));
      api.unityProjects = async () => ({ projects: [baseProject], alcomFound: true, alcomPath: "" });
      api.listSavedAvatars = async () => {
        if (shouldFail) throw new Error("シーンの読み取りに失敗しました");
        return { avatars: many, warnings: [] };
      };

      await run(() =>
        root.render(
          el(
            ShellProvider,
            { value: shell },
            el(AssetSetsProvider, null, el(ProjectDetailPage, { id: "p1" })),
          ),
        ),
      );

      // 一覧取得エラーはセクション内に表示し、shell.fail は呼ばない（古いテストとの互換も保つ）
      assert.equal(errors.length, 0);
      assert.match(find(".pa-state[role=alert]").textContent, /シーンの読み取りに失敗しました/);

      shouldFail = false;
      await click(button("もう一度読み込む"));
      assert.equal(all(".pa-card").length, 24);
      await click(button("さらに表示（残り 36体）"));
      assert.equal(all(".pa-card").length, 48);

      assert.equal(find(".project-bridge-banner"), null);
      assert.equal(find(".project-products"), null);
      assert.ok(find('a[href="#/projects/p1/assets"]'));
      await run(() => root.render(el(ShellProvider, { value: shell },
        el(AssetSetsProvider, null, el(ProjectDetailPage, { id: "p1", view: "manage" })))));
      assert.equal(find(".pa-grid"), null);
      // UnityBridgePrompt を閉じると localStorage に記録され、再マウントしても再掲されないが後で開ける
      assert.ok(find(".project-bridge-banner"));
      await click(find(".project-bridge-banner button.secondary"));
      assert.equal(find(".project-bridge-banner"), null);
      assert.ok(button("Unity 拡張の導入案内を表示"));

      await run(() => root.render(null));
      await run(() =>
        root.render(
          el(
            ShellProvider,
            { value: shell },
            el(AssetSetsProvider, null, el(ProjectDetailPage, { id: "p1", view: "manage" })),
          ),
        ),
      );
      assert.equal(find(".project-bridge-banner"), null, "閉じた導入案内は再掲しない");
      await click(button("Unity 拡張の導入案内を表示"));
      assert.ok(find(".project-bridge-banner"), "後から導入案内へ再アクセスできる");
    });

    await t.test("stale poll cannot overwrite manual portrait, same-path recapture bumps version, and project switch drops stale list", async () => {
      clearSavedAvatarsCache();
      notices.length = 0;
      errors.length = 0;
      const bridgeProject = { ...baseProject, bridgeInstalled: true };
      const p2 = { ...bridgeProject, id: "p2", name: "Second-Project" };

      let resolveP1List;
      api.listSavedAvatars = (pid) => {
        if (pid === "p1") return new Promise((resolve) => { resolveP1List = resolve; });
        return Promise.resolve({
          avatars: [{
            key: "k-p2", name: "P2Avatar", source: "Assets/Scenes/P2.unity", kind: "scene", active: true,
            portraitId: "pid-p2", portraitPath: "/samples/dress.svg", portraitManual: false, portraitOnline: true,
          }],
          warnings: [],
        });
      };
      api.inspectSavedAvatar = async (projectId, key) => ({
        id: "ro-" + key, name: key, projectId, projectName: "Second-Project", avatarId: null,
        items: [], tools: [], warnings: [], unmatched: 0,
      });

      let resolvePoll;
      let portraitChangedCb = null;
      api.avatarPortraits = () => new Promise((resolve) => { resolvePoll = resolve; });
      api.setAvatarPortrait = async (_pid, portraitId, sourcePath) => ({
        portraitId, portraitPath: sourcePath, portraitManual: sourcePath !== null, portraitOnline: true,
      });

      // p1 を読み込み中に p2 へ切り替えたとき、p1 の遅延応答が p2 を上書きしない
      await run(() =>
        root.render(
          el(ShellProvider, { value: shell },
            el(ProjectAvatars, {
              project: bridgeProject, contents, avatarsById,
              chooseThumbnail: async () => "/samples/jacket.svg",
              onPortraitChanged: async (cb) => { portraitChangedCb = cb; return () => {}; },
              pollIntervalMs: 0,
            }),
          ),
        ),
      );
      await run(() =>
        root.render(
          el(ShellProvider, { value: shell },
            el(ProjectAvatars, {
              project: p2, contents, avatarsById,
              chooseThumbnail: async () => "/samples/jacket.svg",
              onPortraitChanged: async (cb) => { portraitChangedCb = cb; return () => {}; },
              pollIntervalMs: 0,
            }),
          ),
        ),
      );
      await run(() => resolveP1List({
        avatars: [{ key: "stale-p1", name: "StaleP1", source: "Assets/Scenes/Old.unity", kind: "scene", active: true }],
        warnings: [],
      }));
      assert.equal(all(".pa-card").length, 1);
      assert.match(all(".pa-card")[0].textContent, /P2Avatar/);

      // 同じパス上書きの再撮影通知で ?v= が進み画像が再読み込みされる
      await click(all(".pa-card")[0]);
      const imgBefore = find(".pa-detail-portrait img")?.getAttribute("src");
      assert.equal(imgBefore, "/samples/dress.svg");
      await run(() => portraitChangedCb("p2", "pid-p2"));
      await run(() => resolvePoll([{
        portraitId: "pid-p2", portraitPath: "/samples/dress.svg", portraitManual: false, portraitOnline: true,
      }]));
      const imgAfterRecapture = find(".pa-detail-portrait img")?.getAttribute("src");
      assert.match(imgAfterRecapture, /^\/samples\/dress\.svg\?v=\d+$/);

      // ポーリング中に手動画像を設定したとき、遅れて戻ったポーリング結果が手動画像を上書きしない
      await run(() => portraitChangedCb("p2"));
      await click(button("画像を設定…"));
      assert.match(find(".pa-detail-portrait img")?.getAttribute("src") ?? "", /^\/samples\/jacket\.svg/);
      await run(() => resolvePoll([{
        portraitId: "pid-p2", portraitPath: "/samples/dress.svg", portraitManual: false, portraitOnline: true,
      }]));
      assert.match(find(".pa-detail-portrait img")?.getAttribute("src") ?? "", /^\/samples\/jacket\.svg/, "古いポーリング結果で手動画像を上書きしない");
      assert.ok(button("手動画像を解除"));
    });
  } finally {
    await act(async () => root.unmount());
    await server.close();
  }
});
