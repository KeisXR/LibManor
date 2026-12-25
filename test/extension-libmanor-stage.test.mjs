import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { parseHTML } from "linkedom";
import { LIBMANOR_ICON_MAP, stageExtension } from "../scripts/stage-extension.mjs";
import { previewConfig } from "../scripts/build-libmanor-preview.mjs";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("Preview has its own installation, data, wake URL and no live update endpoint", (t) => {
  const config = previewConfig();
  assert.equal(config.productName, "LibManor Preview");
  assert.equal(config.app.windows[0].title, config.productName);
  assert.equal(config.mainBinaryName, "LibManorPreview");
  assert.equal(config.identifier, "app.libmanor.preview");
  assert.equal(config.bundle.windows.nsis.installerHooks, undefined);
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  assert.deepEqual(config.plugins.updater, { pubkey: "", endpoints: [] });
  assert.deepEqual(config.plugins["deep-link"].desktop.schemes, ["libmanor-preview"]);
  assert.equal(config.bundle.resources["../dist-artifacts/bundled-extension/"], null);
  assert.equal(config.bundle.resources["../dist-artifacts/preview-extension/"], "extension/");
  assert.match(config.build.beforeBuildCommand, /--channel preview --dest dist-artifacts\/preview-extension/);
  const work = mkdtempSync(join(tmpdir(), "libmanor-preview-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dest = join(work, "extension");
  stageExtension({ source: join(REPO_ROOT, "extension"), dest, channel: "preview" });
  assert.match(readFileSync(join(dest, "shared.js"), "utf8"), /libmanor-preview:\/\/import/);
  assert.match(readFileSync(join(REPO_ROOT, "extension/shared.js"), "utf8"), /vrclibman:\/\/import/);
  const previewManifest = readJson(join(dest, "manifest.json"));
  assert.equal(previewManifest.name, "LibManor");
  assert.equal(previewManifest.action.default_title, "LibManor");
  assert.match(previewManifest.description, /LibManor/);
  assert.doesNotMatch(previewManifest.description, /VRCLibMan/);
  for (const file of ["popup.html", "sidepanel.html", "offscreen.html"]) {
    const html = readFileSync(join(dest, file), "utf8");
    assert.match(html, /<title>LibManor<\/title>/, file);
    assert.doesNotMatch(html, /VRCLibMan/, file);
  }
  const previewOptions = readFileSync(join(dest, "options.html"), "utf8");
  assert.match(previewOptions, /<title>LibManor の設定<\/title>/);
  assert.match(previewOptions, /ダウンロードフォルダの VRCLibMan\/商品ID を経由して/);
  assert.equal(previewOptions.replace("VRCLibMan/商品ID", "").includes("VRCLibMan"), false);
  const previewCtx = createContext({
    URL,
    Date,
    chrome: { runtime: { getManifest: () => previewManifest } },
  });
  runInContext(readFileSync(join(dest, "shared.js"), "utf8"), previewCtx, { filename: "shared.js" });
  assert.equal(previewCtx.VrcLibManShared.APP_NAME, "LibManor");
  assert.equal(previewCtx.VrcLibManShared.WAKE_URL, "libmanor-preview://import");
});

function makeIconsFixture(root) {
  const dir = join(root, "libmanor-icons");
  mkdirSync(dir, { recursive: true });
  for (const name of Object.keys(LIBMANOR_ICON_MAP)) {
    writeFileSync(join(dir, name), Buffer.from(`fake-png-${name}`));
  }
  return dir;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("legacy and bridge channels keep VRCLibMan name, icons, and HTML", (t) => {
  const work = mkdtempSync(join(tmpdir(), "vrclibman-ext-stage-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const sourceManifest = readJson(join(REPO_ROOT, "extension/manifest.json"));
  const sourceIcons = Object.fromEntries(
    Object.values(LIBMANOR_ICON_MAP).map((rel) => [rel, readFileSync(join(REPO_ROOT, "extension", rel))]),
  );

  for (const channel of ["legacy", "bridge"]) {
    const dest = join(work, `stage-${channel}`);
    const result = stageExtension({
      source: join(REPO_ROOT, "extension"),
      dest,
      channel,
    });
    assert.equal(result.channel, channel);
    const manifest = readJson(join(dest, "manifest.json"));
    assert.equal(manifest.name, "VRCLibMan");
    assert.equal(manifest.action.default_title, "VRCLibMan");
    assert.equal(manifest.description, sourceManifest.description);
    assert.equal(manifest.key, sourceManifest.key);
    assert.equal(manifest.version, sourceManifest.version);
    for (const [rel, expected] of Object.entries(sourceIcons)) {
      assert.deepEqual(readFileSync(join(dest, rel)), expected, `${channel}: ${rel}`);
    }
    assert.match(readFileSync(join(dest, "popup.html"), "utf8"), /<title>VRCLibMan<\/title>/);
    assert.match(readFileSync(join(dest, "sidepanel.html"), "utf8"), /<span class="name">VRCLibMan<\/span>/);
    assert.match(readFileSync(join(dest, "options.html"), "utf8"), /<title>VRCLibMan の設定<\/title>/);
  }
});

test("libmanor channel stages LibManor branding and icons while preserving protocol and source files", (t) => {
  const work = mkdtempSync(join(tmpdir(), "libmanor-ext-stage-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const iconsDir = join(REPO_ROOT, "src-tauri/icons/libmanor");
  const dest = join(work, "stage");
  const sourceManifestBefore = readFileSync(join(REPO_ROOT, "extension/manifest.json"), "utf8");
  stageExtension({
    source: join(REPO_ROOT, "extension"),
    dest,
    channel: "libmanor",
    iconsDir,
  });

  // 元の extension/ ソースは書き換えない。
  assert.equal(readFileSync(join(REPO_ROOT, "extension/manifest.json"), "utf8"), sourceManifestBefore);

  const sourceManifest = JSON.parse(sourceManifestBefore);
  const manifest = readJson(join(dest, "manifest.json"));
  assert.equal(manifest.name, "LibManor");
  assert.equal(manifest.action.default_title, "LibManor");
  assert.match(manifest.description, /LibManor/);
  assert.doesNotMatch(manifest.description, /VRCLibMan/);
  // 拡張 ID（key）・版・権限・ホスト権限・スクリプト構成は維持する。
  assert.equal(manifest.key, sourceManifest.key);
  assert.equal(manifest.version, sourceManifest.version);
  assert.deepEqual(manifest.permissions, sourceManifest.permissions);
  assert.deepEqual(manifest.host_permissions, sourceManifest.host_permissions);
  assert.deepEqual(manifest.content_scripts, sourceManifest.content_scripts);

  // PNG アイコンは src-tauri/icons/libmanor の 4 サイズを流用する。
  for (const [srcName, destRel] of Object.entries(LIBMANOR_ICON_MAP)) {
    assert.deepEqual(
      readFileSync(join(dest, destRel)),
      readFileSync(join(iconsDir, srcName)),
      `${srcName} -> ${destRel}`,
    );
  }

  // HTML の表示名は LibManor に切り替え、ダウンロード中継フォルダの表記だけは VRCLibMan/商品ID を維持する。
  for (const file of ["popup.html", "sidepanel.html", "offscreen.html"]) {
    const html = readFileSync(join(dest, file), "utf8");
    assert.match(html, /<title>LibManor<\/title>/, file);
    assert.doesNotMatch(html, /VRCLibMan/, file);
  }
  const optionsHtml = readFileSync(join(dest, "options.html"), "utf8");
  assert.match(optionsHtml, /<title>LibManor の設定<\/title>/);
  assert.match(optionsHtml, /<span class="name">LibManor の設定<\/span>/);
  assert.match(optionsHtml, /「LibManor に登録」/);
  assert.match(optionsHtml, /ダウンロードフォルダの VRCLibMan\/商品ID を経由して/);
  assert.equal(optionsHtml.replace("VRCLibMan/商品ID", "").includes("VRCLibMan"), false);

});

test("staged LibManor runtime shows LibManor strings and logo while keeping protocol constants intact", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "libmanor-ext-runtime-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dest = join(work, "stage");
  const iconsDir = makeIconsFixture(work);
  stageExtension({
    source: join(REPO_ROOT, "extension"),
    dest,
    channel: "libmanor",
    iconsDir,
  });
  const manifest = readJson(join(dest, "manifest.json"));

  // shared.js / pagecards.js: 表示名は LibManor、通信ヘッダー・URL スキーム・証明ラベルは従来どおり。
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  const sharedCtx = createContext({
    document: window.document,
    Node: window.Node,
    URL,
    Date,
    chrome: { runtime: { getManifest: () => manifest } },
  });
  for (const file of ["shared.js", "companion.js", "ui.js", "pagecards.js"]) {
    runInContext(readFileSync(join(dest, file), "utf8"), sharedCtx, { filename: file });
  }
  const shared = sharedCtx.VrcLibManShared;
  assert.equal(shared.APP_NAME, "LibManor");
  assert.equal(shared.WAKE_URL, "vrclibman://import");
  assert.equal(shared.PROOF_LABEL, "vrclibman-extension-server-proof-v1");
  assert.deepEqual({ ...shared.localHeaders("TOKEN", manifest.version, false) }, {
    Authorization: "Bearer TOKEN",
    "X-VRCLibMan-Extension-Version": manifest.version,
  });
  assert.match(shared.NOT_APP_MESSAGE, /LibManor/);
  assert.doesNotMatch(shared.NOT_APP_MESSAGE, /VRCLibMan/);
  assert.match(shared.connectionState(null, false).message, /^LibManor の/);
  assert.match(shared.connectionState(503, true).message, /^LibManor が/);
  const pairing = sharedCtx.VrcLibManPageCards.pairingCard(
    { stored: {} },
    shared.connectionState(null, false),
  );
  assert.match(pairing.textContent, /LibManor に接続する/);
  const other = sharedCtx.VrcLibManPageCards.otherCard({ kind: "other" }, { openUrl() {}, message: () => null });
  assert.match(other.textContent, /同じ PC の LibManor へ送ります/);
  assert.match(other.textContent, /注文番号・日時・金額/);

  // content.js: LibManor のボタン文言と SVG マークを出しつつ、data-vrclibman / vrclibman-avatar を維持する。
  const page = parseHTML(`<!doctype html><html><body><ul id="grid">
    <li class="item-card"><a href="https://booth.pm/ja/items/123456">衣装A</a><a href="https://booth.pm/downloadables/555555">ダウンロード</a></li>
    <li class="item-card"><a href="https://booth.pm/ja/items/234567">衣装B</a></li>
  </ul></body></html>`);
  const roots = [];
  const origAttach = page.window.Element.prototype.attachShadow;
  page.window.Element.prototype.attachShadow = function (opts) {
    const r = origAttach.call(this, opts);
    roots.push(r);
    return r;
  };
  const contentCtx = createContext({
    document: page.window.document,
    window: page.window,
    URL,
    setTimeout,
    clearTimeout,
    Option: page.window.Option || class {},
    location: new URL("https://accounts.booth.pm/library"),
    getComputedStyle: () => ({ display: "block", flexDirection: "row", gridTemplateColumns: "" }),
    MutationObserver: class { observe() {} },
    chrome: {
      runtime: {
        getManifest: () => manifest,
        onMessage: { addListener() {} },
        sendMessage: async (message) => {
          if (message.type === "page-state") return { paired: true, routeDownloads: true, showBadges: true };
          if (message.type === "product-status") {
            return {
              products: [
                { boothId: "123456", registered: true, avatars: [{ id: "a", name: "見本A", viaBaseBody: false }] },
                { boothId: "234567", registered: false, avatars: [] },
              ],
            };
          }
          return { ok: true };
        },
      },
    },
  });
  contentCtx.globalThis = contentCtx;
  contentCtx.addEventListener = () => {};
  for (const file of ["extract.js", "companion.js"]) {
    runInContext(readFileSync(join(dest, file), "utf8"), contentCtx, { filename: file });
  }
  contentCtx.VrcLibManExtract.extractPage = () => [{
    boothId: "123456",
    title: "衣装A",
    downloads: [{ downloadableId: "555555", filename: "sample.zip", variation: "見本A用" }],
  }];
  runInContext(readFileSync(join(dest, "content.js"), "utf8"), contentCtx, { filename: "content.js" });
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 0));
  const allButtons = roots.flatMap((r) => [...r.querySelectorAll("button")].map((b) => b.textContent));
  assert.ok(allButtons.includes("LibManor に登録"), `buttons: ${allButtons.join(", ")}`);
  assert.ok(allButtons.includes("LibManor で取得"), `buttons: ${allButtons.join(", ")}`);
  const barRoot = roots.find((r) => r.querySelector("#vrclibman-avatar"));
  assert.ok(barRoot, "keeps #vrclibman-avatar select id");
  assert.ok(page.window.document.querySelector("[data-vrclibman]"), "keeps data-vrclibman attribute");
  const markSvg = barRoot.querySelector("svg.mark");
  assert.equal(markSvg.getAttribute("viewBox"), "0 0 120 120");
  assert.ok(markSvg.querySelector('path[fill="#536fef"]'), "renders LibManor brand mark");
  const appIcon = parseHTML(readFileSync(join(REPO_ROOT, "public/libmanor.svg"), "utf8")).document;
  const sideColors = (root) => Array.from(root.querySelectorAll("stop"), (stop) => stop.getAttribute("stop-color"));
  assert.deepEqual(sideColors(markSvg), sideColors(appIcon), "matches the app icon's side colors");

  // download-route.js は従来どおり VRCLibMan/<id>/ へ保存する。
  const routeCtx = createContext({ URL });
  runInContext(readFileSync(join(dest, "download-route.js"), "utf8"), routeCtx, { filename: "download-route.js" });
  assert.equal(
    routeCtx.VrcLibManRoute.decideFilename(
      { url: "https://booth.pm/downloadables/555555", referrer: "https://booth.pm/ja/items/123456", filename: "a.zip" },
      true,
    ).filename,
    "VRCLibMan/123456/a.zip",
  );
});

test("stage-extension rejects unknown channels, missing icons, and overlapping destinations", (t) => {
  const work = mkdtempSync(join(tmpdir(), "libmanor-ext-err-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  assert.throws(
    () => stageExtension({ source: join(REPO_ROOT, "extension"), dest: join(work, "a"), channel: "typo" }),
    /LIBMANOR_CHANNEL/,
  );
  assert.throws(
    () => stageExtension({
      source: join(REPO_ROOT, "extension"),
      dest: join(work, "b"),
      channel: "libmanor",
      iconsDir: join(work, "missing-icons"),

    }),
    /アイコン/,
  );
  assert.throws(
    () => stageExtension({ source: join(REPO_ROOT, "extension"), dest: join(REPO_ROOT, "extension"), channel: "legacy" }),
    /重ならない/,
  );
  const cli = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts/stage-extension.mjs"), "--dest", join(work, "cli"), "--channel", "invalid"],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /LIBMANOR_CHANNEL/);
});

test("release workflow passes LIBMANOR_CHANNEL to both extension zip and bundled Tauri build", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  assert.match(workflow, /stage-extension\.mjs --channel "\$\{LIBMANOR_CHANNEL\}" --dest "\$\{stage\}"/);
  const cfg = readJson(join(REPO_ROOT, "src-tauri/tauri.conf.json"));
  const { scripts } = readJson(join(REPO_ROOT, "package.json"));
  assert.equal(cfg.build.beforeBuildCommand, "npm run build");
  assert.match(scripts.build, /^npm run stage:libmanor && /);
  assert.match(cfg.build.beforeDevCommand, /^npm run stage:libmanor && /);
  assert.match(scripts["stage:libmanor"], /stage-extension\.mjs --channel libmanor --dest dist-artifacts\/bundled-extension && /);
  assert.equal(cfg.bundle.resources["../extension/"], undefined);
  assert.equal(cfg.bundle.resources["../dist-artifacts/bundled-extension/"], "extension/");
});
