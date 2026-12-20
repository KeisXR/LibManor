import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

async function withModules(paths, run) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    await run(...(await Promise.all(paths.map((path) => server.ssrLoadModule(path)))));
  } finally {
    await server.close();
  }
}

test("setup screens share one step count", async () => {
  await withModules(["/src/pages/SetupWizard.tsx"], ({ setupStepLabel, SETUP_STEPS }) => {
    assert.equal(SETUP_STEPS.length, 4);
    assert.equal(setupStepLabel("extension"), "初回セットアップ · 1 / 4");
    assert.equal(setupStepLabel("storage"), "初回セットアップ · 2 / 4");
    assert.equal(setupStepLabel("presence"), "初回セットアップ · 4 / 4");
  });
  const wizard = readFileSync("src/pages/SetupWizard.tsx", "utf8");
  assert.doesNotMatch(wizard, /使い方ガイド · \{current\.index\} \/ 5/, "no separate count of five");
});

test("the asset update log points to the settings when nothing is watched", async () => {
  await withModules(["/src/pages/AssetUpdateLogPage.tsx"], ({ assetUpdateEmptyText }) => {
    assert.equal(assetUpdateEmptyText(null).needsTargets, true);
    assert.equal(assetUpdateEmptyText({ rows: [{ enabled: false }] }).needsTargets, true);
    const watched = assetUpdateEmptyText({ rows: [{ enabled: true }, { enabled: true }] });
    assert.equal(watched.needsTargets, false);
    assert.match(watched.text, /確認対象 2 件/);
  });
  const page = readFileSync("src/pages/AssetUpdateLogPage.tsx", "utf8");
  assert.doesNotMatch(page, /以前の候補は上の一覧で確認できます/);
  assert.match(page, /<SettingsLink section="settings-asset-updates">/);
});

test("settings use the words people look for, and the old names still find them", () => {
  const nav = readFileSync("src/settingsNav.ts", "utf8");
  assert.match(nav, /label: "一般"/);
  assert.match(nav, /label: "ライブラリ"/);
  assert.match(nav, /label: "AI エージェント"/);
  assert.match(nav, /label: "アプリ情報"/);
  const settings = readFileSync("src/pages/SettingsPage.tsx", "utf8");
  assert.match(settings, /id="settings-help"/, "the guide and setup live under アプリ情報");
  assert.match(settings, /アバター詳細・分類の編集・プレビュー/, "the link-target help names where it applies");
  assert.doesNotMatch(settings, /アバター詳細と確認の商品リンク/);
  const updates = readFileSync("src/components/AssetUpdates.tsx", "utf8");
  assert.doesNotMatch(updates, /許可した商品|許可を解除/, "確認対象, not 許可");
  const index = readFileSync("src/appSearchIndex.ts", "utf8");
  for (const old of ["更新設定", "バージョン情報", "アプリ情報とデータ", "ヒーロー"]) assert.match(index, new RegExp(`"${old}"`), `old name kept as a keyword: ${old}`);
});

test("the extension comes first as recommended and is confirmed in the app, not with an OS dialog", async () => {
  await withModules(["/src/importMethods.ts"], ({ BUILTIN_BROWSER_CONFIRM, IMPORT_METHODS, IMPORT_COMPARISON, switchNotes }) => {
    assert.deepEqual(BUILTIN_BROWSER_CONFIRM.map((group) => group.title), ["保存するもの", "使う場面", "しないこと", "注意"]);
    assert.deepEqual(IMPORT_METHODS.map((method) => method.mode), ["extension", "browser", "both"], "keep the comparison column order with extension first");
    assert.deepEqual(
      IMPORT_METHODS.map((method) => method.name),
      ["拡張機能（推奨）", "内蔵ブラウザ（代替手段）", "両方（上級者向け）"],
    );
    assert.match(IMPORT_METHODS[0].summary, /アプリ本体に BOOTH のログイン状態を保存しません/);
    for (const row of IMPORT_COMPARISON.flatMap((group) => group.rows)) {
      for (const mode of ["extension", "browser", "both"]) assert.equal(typeof row[mode].can, "boolean", row.label);
    }
    const titles = (from, to) => switchNotes(from, to).map((group) => group.title);
    // 内蔵ブラウザを使い始めるときだけ確認を出す。初回セットアップ（null）も、保存値の拡張機能からと同じ。
    assert.deepEqual(titles(null, "browser"), ["保存するもの", "使う場面", "しないこと", "注意"]);
    // 拡張機能を使い始めるときも注意を出す。内蔵ブラウザの注意と一緒になるときは 1 つだけ。
    assert.deepEqual(titles(null, "extension"), ["このあとすること", "注意"]);
    assert.deepEqual(titles(null, "both").filter((title) => title === "注意").length, 1);
    assert.deepEqual(titles("browser", "extension"), ["このあとすること", "内蔵ブラウザについて", "注意"]);
    assert.deepEqual(titles("extension", "both"), ["保存するもの", "使う場面", "しないこと", "注意"]);
    assert.deepEqual(titles("browser", "both"), ["このあとすること", "注意"]);
    assert.deepEqual(titles("both", "extension"), ["内蔵ブラウザについて"]);
    assert.deepEqual(titles("both", "browser"), ["拡張機能について"]);
  });
  const source = readFileSync("src/components/ImportMethodWizard.tsx", "utf8");
  assert.match(source, /useState<BoothImportMode>\(current \?\? "extension"\)/, "initial setup selects extension by default");
  assert.doesNotMatch(source, /window\.confirm/);
});

test("the import screen keeps product management on its own and shows the pairing code", () => {
  const page = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(page, /<h2 id="import-manage">商品の管理<\/h2>/);
  assert.ok(page.indexOf('id="import-exclusions"') > page.indexOf('id="import-existing-files"'), "management comes after the numbered steps");
  assert.match(page, /未分類の商品を見る/);
  assert.match(page, /id="import-pairing-code"/);
});

test("row actions read as buttons on product cards and purchase orders", () => {
  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  const row = detail.slice(detail.indexOf("function DownloadRow({"), detail.indexOf("\n}\n", detail.indexOf("function DownloadRow({")));
  assert.equal((row.match(/className="button secondary"/g) ?? []).length, 6, "every file-row action is a secondary button");
  const purchases = readFileSync("src/pages/PurchasesPage.tsx", "utf8");
  const menuStart = purchases.indexOf("purchase-order-menu");
  const menu = purchases.slice(menuStart, purchases.indexOf("</details>", menuStart));
  assert.match(menu, /purchase-gift-select/, "the gift choice is folded into the order menu");
  const css = readFileSync("src/styles.css", "utf8");
  assert.match(css, /\.purchase-order-menu > summary \{ list-style: none; display: inline-grid; place-items: center; width: 32px; height: 32px; padding: 0; border-radius: var\(--radius-sm\)/);
});
