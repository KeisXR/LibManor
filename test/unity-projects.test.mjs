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

const project = (extra = {}) => ({
  id: "a1b2c3d4e5f60001",
  name: "Plum-Main",
  path: "D:\\ALCOM\\Plum-Main",
  state: "ok",
  version: "2022.3.22f1",
  kind: "avatar",
  packages: [],
  source: "alcom",
  hidden: false,
  running: "closed",
  editorAvailable: true,
  avatars: [{ id: "plum", name: "プラム" }],
  modified: null,
  ...extra,
});

test("projects are filtered by name, path and avatar, and hidden ones stay out", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ filterProjects, linkableProjects }) => {
    const list = [
      project(),
      project({ id: "2", name: "ChillWorld", path: "D:\\ALCOM\\ChillWorld", kind: "world", avatars: [] }),
      project({ id: "3", name: "Backup", hidden: true, avatars: [] }),
    ];
    assert.deepEqual(filterProjects(list, "", false).map((item) => item.id), ["a1b2c3d4e5f60001", "2"]);
    assert.deepEqual(filterProjects(list, "", true).length, 3);
    assert.deepEqual(filterProjects(list, "プラム", false).map((item) => item.name), ["Plum-Main"]);
    assert.deepEqual(filterProjects(list, "alcom chill", false).map((item) => item.name), ["ChillWorld"]);
    // ワールドのプロジェクトはアバターの候補に出さない。
    assert.deepEqual(linkableProjects(list, "plum"), []);
    const lime = project({ id: "4", name: "Lime", avatars: [] });
    assert.deepEqual(linkableProjects([...list, lime], "plum").map((item) => item.id), ["4"]);
  });
});

test("the row note tells why a project cannot open", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ projectStateNote, canOpenProject, modifiedLabel }) => {
    assert.equal(projectStateNote(project()), null);
    assert.equal(projectStateNote(project({ state: "missing" })), "フォルダが見つかりません");
    assert.equal(projectStateNote(project({ state: "timeout" })), "確認できません");
    assert.equal(projectStateNote(project({ running: "open" })), "開いています");
    assert.equal(projectStateNote(project({ editorAvailable: false })), "Unity 2022.3.22f1 が見つかりません");
    // 版の合う Unity が無くても押せる。押したときに Rust が理由を返す。
    assert.equal(canOpenProject(project({ editorAvailable: false })), true);
    assert.equal(canOpenProject(project({ state: "missing" })), false);
    const now = Date.UTC(2026, 10, 27, 12) ;
    assert.equal(modifiedLabel(null, now), "");
    assert.equal(modifiedLabel(now / 1000 - 60, now), "今日");
    assert.equal(modifiedLabel(now / 1000 - 86400 * 3, now), "3 日前");
  });
});

test("the not-running message is recognised", async () => {
  await withModules(["/src/unityOpen.ts"], async ({ isUnityNotRunning }) => {
    assert.equal(isUnityNotRunning("Unity が起動していません。設定した Unity でプロジェクトを開いてから、もう一度押してください"), true);
    assert.equal(isUnityNotRunning("起動中の Unity は、設定した Unity と別のバージョンです。"), false);
  });
  // Rust の文言と同じであることを確かめる。
  const rust = readFileSync(new URL("../src-tauri/src/unity_import.rs", import.meta.url), "utf8");
  assert.match(rust, /EDITOR_NOT_RUNNING: &str =\s*"Unity が起動していません/);
});

test("the preview keeps ALCOM projects and lets links change", async () => {
  await withModules(["/src/preview/unityProjects.ts"], async ({ previewUnityProjectDispatch }) => {
    const context = {
      avatarName: (id) => ({ plum: "プラム", lime: "ライム", manuka: "マヌカ" })[id],
      productAvatarIds: (boothId) => (boothId === "7770415" ? ["plum"] : []),
      productIsWorld: (boothId) => boothId === "1969082",
    };
    const call = (command, args = {}) => previewUnityProjectDispatch(command, args, context)?.value;
    const list = call("unity_projects");
    assert.equal(list.alcomFound, true);
    const lime = list.projects.find((item) => item.name === "Lime-Test");
    assert.throws(() => call("remove_unity_project", { projectId: lime.id }), /隠してください/);
    const linked = call("link_unity_project_avatar", { projectId: lime.id, avatarId: "lime", linked: true });
    assert.deepEqual(linked.projects.find((item) => item.id === lime.id).avatars, [{ id: "lime", name: "ライム" }]);
    assert.deepEqual(call("product_unity_projects", { boothId: "7770415" }).map((item) => item.name), ["Plum-Main"]);
    // ワールドの商品には、結び付けなしでワールドのプロジェクトが候補になる。
    assert.deepEqual(call("product_unity_projects", { boothId: "1969082" }).map((item) => item.name), ["ChillWorld"]);
    assert.deepEqual(call("product_unity_projects", { boothId: "9999" }), []);
    assert.equal(call("open_unity_project", { projectId: list.projects[0].id }).alreadyOpen, true);
    const old = list.projects.find((item) => item.name === "Manuka-Old");
    assert.throws(() => call("open_unity_project", { projectId: old.id }), /2019\.4\.31f1/);
    assert.equal(previewUnityProjectDispatch("list_avatars", {}, context), undefined);
  });
});

test("project contents are grouped and missing products are not listed", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ projectSections, projectProductHref, scannedLabel, needsScan }) => {
    const product = (boothId, verdict, extra = {}) => ({
      boothId,
      title: `商品${boothId}`,
      thumbnailPath: null,
      thumbnailUrl: null,
      category: "outfit",
      link: { kind: "asset", avatarId: null },
      verdict,
      packages: [],
      ...extra,
    });
    const sections = projectSections({
      scannedAt: 1,
      complete: true,
      stale: false,
      products: [product("2", "installed"), product("1", "installed"), product("3", "missing"), product("4", "partial"), product("5", "bundled"), product("6", "unknown")],
    });
    assert.deepEqual(sections.installed.map((item) => item.boothId), ["1", "2"]);
    assert.deepEqual([sections.partial.length, sections.bundled.length, sections.unknown.length], [1, 1, 1]);
    assert.equal(Object.values(sections).flat().some((item) => item.verdict === "missing"), false);
    assert.equal(projectProductHref(product("9", "installed")), "#/assets/item/9");
    assert.equal(projectProductHref(product("9", "installed", { link: { kind: "world", avatarId: null } })), "#/worlds/item/9");
    assert.equal(projectProductHref(product("9", "installed", { link: { kind: "avatar", avatarId: "plum" } })), "#/avatar/plum");
    assert.equal(projectProductHref(product("9", "installed", { link: null })), null);
    const now = Date.UTC(2026, 10, 27, 12);
    assert.equal(scannedLabel(null, now), "まだスキャンしていません");
    assert.equal(scannedLabel(now / 1000 - 300, now), "5 分前にスキャンしました");
    assert.equal(needsScan(null), true);
    assert.equal(needsScan({ scannedAt: null, complete: false, stale: false, products: [] }), true);
    assert.equal(needsScan({ scannedAt: 1, complete: true, stale: true, products: [] }), true);
    assert.equal(needsScan({ scannedAt: 1, complete: true, stale: false, products: [] }), false);
  });
});

test("the preview scans a project once asked and reports where a product is", async () => {
  await withModules(["/src/preview/unityProjects.ts"], async ({ previewUnityProjectDispatch }) => {
    const context = {
      avatarName: (id) => ({ plum: "プラム" })[id],
      productAvatarIds: () => [],
      productIsWorld: () => false,
      productRef: (boothId) => ({ "8901001": { title: "見本のワールド小物", thumbnailUrl: null, category: "world" } })[boothId],
    };
    const call = (command, args = {}) => previewUnityProjectDispatch(command, args, context)?.value;
    const world = "a1b2c3d4e5f60003";
    assert.equal(call("unity_project_contents", { projectId: world }).scannedAt, null);
    assert.deepEqual(call("product_unity_installs", { boothId: "8901001" }), []);
    const scanned = call("scan_unity_project", { projectId: world });
    assert.equal(scanned.products[0].link.kind, "world");
    assert.deepEqual(call("product_unity_installs", { boothId: "8901001" }), [{ projectId: world, name: "ChillWorld", verdict: "installed" }]);
  });
});

test("badges follow one linked project, and installed avatar bodies suggest a link", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ installMarks, markProjectId, bodySuggestions }) => {
    const product = (boothId, verdict, link = { kind: "asset", avatarId: null }) => ({
      boothId, title: `商品${boothId}`, thumbnailPath: null, thumbnailUrl: null, category: "outfit", link, verdict, packages: [],
    });
    const contents = {
      scannedAt: 1,
      complete: true,
      stale: false,
      products: [
        product("1", "installed"),
        product("2", "partial"),
        product("3", "missing"),
        product("4", "bundled"),
        product("5", "installed", { kind: "avatar", avatarId: "plum" }),
        product("6", "installed", { kind: "avatar", avatarId: "lime" }),
      ],
    };
    assert.deepEqual([...installMarks(contents).entries()], [["1", "installed"], ["2", "partial"], ["5", "installed"], ["6", "installed"]]);
    // 調べていなければ印を出さない（入っていないとは言わない）。
    assert.equal(installMarks({ ...contents, scannedAt: null }).size, 0);
    // 調べたあとに索引が変わった（古い）結果からも出さない。
    assert.equal(installMarks({ ...contents, stale: true }).size, 0);
    assert.equal(installMarks(null).size, 0);
    const a = project({ id: "a" });
    const b = project({ id: "b" });
    assert.equal(markProjectId([a, b], null), "a");
    assert.equal(markProjectId([a, b], "b"), "b");
    assert.equal(markProjectId([a], "b"), "a");
    assert.equal(markProjectId([], "b"), null);
    // プラムは結び付け済み、ライムはまだ。
    assert.deepEqual(bodySuggestions(contents, project()).map((item) => item.boothId), ["6"]);
    assert.deepEqual(bodySuggestions(null, project()), []);
    // 古い結果からは言わない。
    assert.deepEqual(bodySuggestions({ ...contents, stale: true }, project()), []);
  });
});

test("the preview suggests missing compatible assets and warns before a second hand-off", async () => {
  await withModules(["/src/preview/unityProjects.ts"], async ({ previewUnityProjectDispatch }) => {
    const context = {
      avatarName: (id) => ({ plum: "プラム" })[id],
      productAvatarIds: () => [],
      productIsWorld: () => false,
      productRef: () => undefined,
      itemView: (boothId) => ({ boothId, title: `見本${boothId}` }),
    };
    const call = (command, args = {}) => previewUnityProjectDispatch(command, args, context)?.value;
    const suggestions = call("unity_project_suggestions", { projectId: "a1b2c3d4e5f60001" });
    assert.equal(suggestions.scanned, true);
    assert.deepEqual(suggestions.items.map((item) => item.boothId), ["8800130"]);
    // 調べていないプロジェクトには候補を出さない。
    assert.deepEqual(call("unity_project_suggestions", { projectId: "a1b2c3d4e5f60002" }), { scanned: false, items: [] });
    const check = (boothId, entries = [""]) =>
      call("unity_package_check", { path: "C:\\Assets\\x.zip", entries, boothId, target: null });
    assert.equal(check("7770415").projectName, "Plum-Main");
    assert.equal(check("7770415").installed, true);
    assert.equal(check("8800120"), null);
    // 段階 3: 足りないもの（見本は Avatar Optimizer）と、要らない同梱版（選んだものだけ）。
    assert.deepEqual(check("8800130").missing.map((need) => need.package), ["com.anatawa12.avatar-optimizer"]);
    assert.equal(check("8800130").installed, false);
    assert.deepEqual(
      check("8800120", ["eye_base/Sample_Eye_Base.unitypackage", "eye_base/lilToon_1.4.0.unitypackage"]).bundled,
      [{ entry: "eye_base/lilToon_1.4.0.unitypackage", name: "lilToon" }],
    );
  });
});

test("the screen listens to the event name the Rust side sends, and drops late scan results", () => {
  const rust = readFileSync(new URL("../src-tauri/src/unity_index_jobs.rs", import.meta.url), "utf8");
  const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
  const name = rust.match(/CHANGED_EVENT: &str = "([^"]+)"/)?.[1];
  assert.equal(name, "unity-index-changed");
  assert.ok(api.includes(`listen("${name}"`));
  // 調べている間に別のプロジェクトへ移ったとき、前のプロジェクトの結果を表示しない。
  const page = readFileSync(new URL("../src/pages/ProjectDetailPage.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(shown\.current === id\) setContents\(value\)/);
});

test("the sidebar, route and search index know the projects page", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(app, /href: "#\/projects", label: "プロジェクト", icon: "projects"/);
  assert.match(app, /<ProjectDetailPage .*view=\{route\.projectView\} avatarKey=\{route\.projectAvatarKey\}/);
  assert.match(app, /parts\[0\] === "projects" && parts\[1\]/);
  const index = readFileSync(new URL("../src/appSearchIndex.ts", import.meta.url), "utf8");
  assert.match(index, /key: "nav:projects".*href: "#\/projects"/);
});

test("missing packages and VPM names read as the dialog and the detail page show them", async () => {
  await withModules(["/src/unityOpen.ts", "/src/unityProjects.ts"], async (open, projects) => {
    assert.deepEqual(
      open.missingNeedsText([
        { kind: "vpm", name: "lilToon", package: "jp.lilxyzw.liltoon" },
        { kind: "product", name: "見本の本体", boothId: "1" },
        { kind: "vpm", name: "Modular Avatar", package: "nadena.dev.modular-avatar" },
        { kind: "vpmVersion", name: "VRCFury", package: "com.vrcfury.vrcfury" },
      ]),
      { packages: "lilToon、Modular Avatar", versions: "VRCFury", products: "「見本の本体」" },
    );
    assert.deepEqual(open.missingNeedsText([]), { packages: "", versions: "", products: "" });
    assert.equal(projects.vpmPackageLabel("jp.lilxyzw.liltoon", { "jp.lilxyzw.liltoon": "lilToon" }), "lilToon（jp.lilxyzw.liltoon）");
    assert.equal(projects.vpmPackageLabel("com.example.tool", {}), "com.example.tool");
    assert.equal(projects.vpmPackageLabel("com.example.tool", undefined), "com.example.tool");
  });
});

test("the dialog asks the stage 3 check, and the old install check is gone", () => {
  const dialog = readFileSync(new URL("../src/components/UnityOpenDialog.tsx", import.meta.url), "utf8");
  const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.match(dialog, /api\.unityPackageCheck\(/);
  assert.doesNotMatch(dialog, /unityInstallCheck/);
  assert.match(lib, /commands::unity_package_check,/);
  assert.doesNotMatch(lib, /unity_install_check/);
});

test("project rows open the detail page with a 中身を見る button, not by clicking the name", async () => {
  await withModules(["/src/unityProjects.ts"], ({ projectDetailHref }) => {
    assert.equal(projectDetailHref("a b"), "#/projects/a%20b");
  });
  for (const file of ["../src/pages/ProjectsPage.tsx", "../src/components/UnityProjects.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /中身を見る/, file);
    assert.doesNotMatch(source, /href=\{`#\/projects\//, file);
  }
});

test("version notes say older or different only from what Rust decided, and count materials apart", async () => {
  await withModules(["/src/unityProjects.ts"], ({ versionLines }) => {
    assert.deepEqual(versionLines({ adjusted: 0 }), { note: null, adjusted: null });
    const older = versionLines({ version: { kind: "older", newer: "Outfit_v2.zip" }, adjusted: 0 });
    assert.match(older.note, /古いバージョン/);
    assert.match(older.note, /Outfit_v2\.zip/);
    // 手元に版が 1 つだけなら、古い版か改変かを決めつけない。
    const single = versionLines({ version: { kind: "differs", files: 3, versions: 1 }, adjusted: 0 });
    assert.match(single.note, /3 個/);
    assert.match(single.note, /古いバージョンか、改変した可能性/);
    const many = versionLines({ version: { kind: "differs", files: 1, versions: 2 }, adjusted: 0 });
    assert.match(many.note, /どのバージョンとも違う/);
    // マテリアルの違いは改変と言わずに数だけ。
    const adjusted = versionLines({ adjusted: 4 }).adjusted;
    assert.match(adjusted, /4 個/);
    assert.doesNotMatch(adjusted, /改変/);
  });
});

test("projects detect whether the VRCLibMan Unity bridge package is installed", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ hasUnityBridgePackage, UNITY_BRIDGE_PACKAGE }) => {
    assert.equal(UNITY_BRIDGE_PACKAGE, "app.vrclibman.unity");
    assert.equal(hasUnityBridgePackage({ packages: [] }), false);
    assert.equal(hasUnityBridgePackage({ bridgeInstalled: true, packages: [] }), true);
    assert.equal(hasUnityBridgePackage({ bridgeNeedsRepair: true, packages: [] }), true);
    assert.equal(
      hasUnityBridgePackage({ packages: [{ name: "app.vrclibman.unity", version: "0.9.3" }] }),
      true,
    );
  });
  await withModules(["/src/preview/unityProjects.ts"], async ({ previewUnityProjectDispatch }) => {
    const context = { avatarName: () => undefined, productAvatarIds: () => [], productIsWorld: () => false };
    const call = (command, args = {}) => previewUnityProjectDispatch(command, args, context)?.value;
    const before = call("unity_projects").projects.find((item) => item.name === "Lime-Test");
    assert.equal(before.bridgeInstalled, false);
    const after = call("install_unity_bridge_to_project", { projectId: before.id }).projects.find(
      (item) => item.id === before.id,
    );
    assert.equal(after.bridgeInstalled, true);
    const bulk = call("install_unity_bridge_to_all_projects");
    assert.ok(bulk.added >= 1);
    assert.deepEqual(bulk.failed, []);
    assert.equal(
      bulk.list.projects.filter((item) => !item.hidden && item.state === "ok").every((item) => item.bridgeInstalled),
      true,
    );
  });
});

test("projects support kind filter, grouping, view mode default and thumbnail fallback", async () => {
  await withModules(["/src/unityProjects.ts"], async ({ filterProjects, groupProjects, normalizeProjectsView, resolveProjectThumb }) => {
    const list = [
      project({ id: "p1", name: "Plum-Open", running: "open", avatars: [{ id: "plum", name: "プラム" }] }),
      project({ id: "p2", name: "Plum-Sub", running: "closed", avatars: [{ id: "plum", name: "プラム" }] }),
      project({ id: "p3", name: "ChillWorld", kind: "world", avatars: [] }),
      project({ id: "p4", name: "Sandbox", kind: "avatar", avatars: [] }),
    ];
    assert.deepEqual(filterProjects(list, "", false, "avatar").map((item) => item.id), ["p1", "p2", "p4"]);
    assert.deepEqual(filterProjects(list, "", false, "world").map((item) => item.id), ["p3"]);
    assert.equal(normalizeProjectsView(undefined), "list");
    assert.equal(normalizeProjectsView("card"), "card");
    assert.equal(normalizeProjectsView("other"), "list");

    const recentGroups = groupProjects(list, "recent");
    assert.deepEqual(recentGroups.map((g) => [g.title, g.items.map((i) => i.id)]), [
      ["いま開いているプロジェクト", ["p1"]],
      ["そのほかのプロジェクト", ["p2", "p3", "p4"]],
    ]);
    const avatarGroups = groupProjects(list, "avatar");
    assert.deepEqual(avatarGroups.map((g) => g.title), ["プラム", "アバター未設定", "ワールド"]);

    const avatarsById = new Map([
      ["plum", { thumbnailPath: null, thumbnailUrl: "https://booth.pximg.net/c/150x150/plum.png" }],
    ]);
    assert.equal(resolveProjectThumb({ avatars: [{ id: "plum", name: "プラム" }] }, avatarsById).source, "avatar");
    assert.equal(resolveProjectThumb({ avatars: [] }, avatarsById).source, "none");
  });
});

test("the projects screen listens to the unity-projects-changed event name Rust emits", () => {
  const rust = readFileSync(new URL("../src-tauri/src/unity_bridge.rs", import.meta.url), "utf8");
  const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
  const name = rust.match(/PROJECTS_CHANGED_EVENT: &str = "([^"]+)"/)?.[1];
  assert.equal(name, "unity-projects-changed");
  assert.ok(api.includes(`listen("${name}"`));
});
test("background sync progress reads only running unity-project-sync / unity-index jobs and matches Rust names", async () => {
  const rust = readFileSync(new URL("../src-tauri/src/unity_index_jobs.rs", import.meta.url), "utf8");
  const indexJob = rust.match(/const JOB: &str = "([^"]+)"/)?.[1];
  const syncJob = rust.match(/const PROJECT_SYNC_JOB: &str = "([^"]+)"/)?.[1];
  assert.equal(indexJob, "unity-index");
  assert.equal(syncJob, "unity-project-sync");
  await withModules(["/src/unityProjects.ts"], ({ backgroundSyncProgress }) => {
    assert.equal(backgroundSyncProgress(undefined), null);
    assert.equal(backgroundSyncProgress({ jobs: {}, seq: 0 }), null);
    const entry = (job, state) => ({ job, current: 1, total: 3, message: `${job} 1 / 3`, state, background: true, seq: 1, endedAt: state === "running" ? null : 10 });
    assert.equal(backgroundSyncProgress({ jobs: { [syncJob]: entry(syncJob, "done") }, seq: 1 }), null);
    assert.equal(backgroundSyncProgress({ jobs: { scan: entry("scan", "running") }, seq: 1 }), null);
    assert.equal(backgroundSyncProgress({ jobs: { [indexJob]: entry(indexJob, "running") }, seq: 1 })?.job, indexJob);
    // プロジェクト照合が走っていれば、索引作りよりそちらを優先して見せる。
    assert.equal(
      backgroundSyncProgress({
        jobs: { [indexJob]: entry(indexJob, "running"), [syncJob]: entry(syncJob, "running") },
        seq: 2,
      })?.job,
      syncJob,
    );
  });
});

test("a moved Unity bridge is repaired only on individual confirmation, never through bulk installation", async () => {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL("http://localhost:1420/#/projects");
  for (const key of ["window", "document", "location", "HTMLElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: window[key] });
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const moved = project({ bridgeInstalled: true, bridgeNeedsRepair: true });
  const projects = [
    moved,
    project({ id: "other", name: "Other", packages: [{ name: "app.vrclibman.unity", version: "1.0.0" }] }),
    project({ id: "new1", name: "New One" }),
    project({ id: "new2", name: "New Two" }),
  ];
  const list = { projects, alcomFound: true, alcomPath: "" };
  const requests = [];
  const prompts = [];
  const notices = [];
  const errors = [];
  const shell = { notify: (msg) => notices.push(msg), fail: (msg) => errors.push(msg) };
  let allow = false;
  let failRepair = true;
  window.confirm = async (msg) => {
    prompts.push(msg);
    return allow;
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    async invoke(command, args) {
      switch (command) {
        case "plugin:event|listen":
        case "plugin:event|unlisten": return 1;
        case "get_settings":
        case "update_settings": return {};
        case "unity_projects": return list;
        case "list_avatars": return [];
        case "unity_project_contents": return { scannedAt: 1, complete: true, products: [] };
        case "unity_project_suggestions": return { items: [] };
        case "install_unity_bridge_to_project":
          requests.push(args);
          if (args.repair && failRepair) throw new Error("参照先が変更されています");
          return {
            ...list,
            projects: projects.map((p) => p.id === args.projectId ? { ...p, bridgeInstalled: true, bridgeNeedsRepair: false } : p),
          };
        default: throw new Error(command);
      }
    },
  };
  await withModules(
    ["/src/App.tsx", "/src/pages/ProjectsPage.tsx", "/src/pages/ProjectDetailPage.tsx"],
    async ({ ShellProvider, parseRoute }, { ProjectsPage }, { ProjectDetailPage }) => {
      assert.deepEqual(parseRoute("#/projects/a%20b/assets"), {page:"projects", id:"a b", projectView:"assets"});
      assert.deepEqual(parseRoute("#/projects/a%20b/avatar/row%2F1"), {page:"projects", id:"a b", projectAvatarKey:"row/1"});
      const inspectLinks = selector => {
        const links = document.querySelectorAll(selector + " .project-installed-link");
        assert.equal(links.length, projects.length);
        assert.ok([...links].every(link => parseRoute(link.getAttribute("href")).projectView === "assets"));
      };
      const root = createRoot(document.getElementById("root"));
      const show = (page) => act(async () => root.render(createElement(ShellProvider, { value: shell }, page)));
      const button = (label) => [...document.querySelectorAll("button")].find((el) => el.textContent === label);
      const click = (el) => act(async () => el.click());
      const label = "Unity 拡張の参照を修復";
      try {
        await show(createElement(ProjectsPage));
        inspectLinks(".project-row");
        assert.equal(document.querySelectorAll(".project-row .badge.attention").length, 1);
        assert.deepEqual([...document.querySelectorAll(".project-bridge-select option")].map((el) => el.value), ["new1", "new2"]);
        assert.ok(button("すべてに追加（2 件）"));
        await click(button("カード"));
        inspectLinks(".project-card");
        assert.equal(document.querySelectorAll(".project-card .badge.attention").length, 1);
        await click(document.querySelector('[aria-label="Other の操作"]'));
        assert.ok(!button(label) && !button("Unity エディタ拡張を追加"));
        await click(document.querySelector('[aria-label="Plum-Main の操作"]'));
        await click(button(label));
        assert.equal(requests.length, 0);
        assert.match(prompts[0], /Plum-Main.*Packages\/manifest\.json.*参照先だけをこの PC/);
        assert.match(prompts[0], /「Unity の中から使う」をオン/);
        assert.match(prompts[0], /別の PC.*再設定/);

        await show(createElement(ProjectDetailPage, { id: "other", view: "manage" }));
        assert.match(document.body.textContent, /VPM で追加済み.*ALCOM や VCC/);
        assert.ok(button("Unity 拡張の更新手順を確認"));
        assert.ok(!button(label) && !button("このプロジェクトに追加"));
        assert.deepEqual(requests, []);
        await show(createElement(ProjectDetailPage, { id: moved.id, view: "manage" }));
        assert.match(document.querySelector(".project-bridge-banner").textContent, /別の環境/);
        assert.ok(!button("このプロジェクトに追加"));
        await click(button(label));
        assert.deepEqual(requests, []);
        allow = true;
        await click(button(label));
        assert.equal(prompts[2], prompts[0]);
        assert.deepEqual(requests, [{ projectId: moved.id, repair: true }]);
        assert.deepEqual(errors, ["参照先が変更されています"]);
        assert.deepEqual(notices, []);
        assert.equal(button(label).disabled, false);
        failRepair = false;
        await click(button(label));
        assert.deepEqual(requests[1], { projectId: moved.id, repair: true });
        assert.match(notices[0], /参照を修復しました/);
        assert.equal(document.querySelector(".project-bridge-banner"), null);
        await show(createElement(ProjectDetailPage, { id: "new1", view: "manage" }));
        await click(button("このプロジェクトに追加"));
        assert.deepEqual(requests[2], { projectId: "new1" });
        assert.equal(errors.length, 1);
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
});
