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

const stats = (extra) => ({ products: 0, ownedAvatars: 0, unextracted: 0, unlinkedFiles: 0, registeredFiles: 0, ...extra });

test("finishing setup lands on the screen that fits the library", async () => {
  await withModules(["/src/pages/SetupWizard.tsx"], ({ setupLanding }) => {
    assert.deepEqual(
      [setupLanding(stats({}), false).hash, setupLanding(stats({}), false).section],
      ["#/import", "import-booth"],
      "no products yet: back to reading BOOTH",
    );
    assert.equal(setupLanding(null, false).hash, "#/import");
    const unsorted = setupLanding(stats({ products: 5, unextracted: 2 }), false);
    assert.deepEqual([unsorted.hash, unsorted.section], ["#/import", "import-classification"]);
    assert.match(unsorted.message, /未分類の商品が 2 件/);
    // 分類中なら、終わった商品から一覧に出るので探す画面へ移る。
    const running = setupLanding(stats({ products: 5, unextracted: 2, ownedAvatars: 1 }), true);
    assert.equal(running.hash, "#/");
    assert.match(running.message, /分類を続けています/);
    assert.equal(setupLanding(stats({ products: 5, ownedAvatars: 1 }), false).hash, "#/");
    assert.equal(setupLanding(stats({ products: 5 }), false).hash, "#/assets", "no avatar body: browse assets");
  });
});

test("setup intro introduces the three-step flow without a floating guide bar", () => {
  const wizard = readFileSync("src/pages/SetupWizard.tsx", "utf8");
  assert.match(wizard, /setup-flow-grid/);
  assert.doesNotMatch(wizard, /setup-guide/, "floating guide is replaced by ImportPage first-run steps");
  const css = readFileSync("src/styles.css", "utf8");
  assert.match(css, /\.setup-flow-grid\s*\{/);
  assert.doesNotMatch(css, /\.setup-guide\s*\{/);
});

test("a card download explains missing settings instead of failing", async () => {
  await withModules(["/src/downloads.ts"], ({ downloadBlocker }) => {
    const ready = { builtinBrowser: true, routeDownloads: true, libraryFolder: "C:\\Assets" };
    assert.equal(downloadBlocker(ready), null);
    assert.match(downloadBlocker({ ...ready, routeDownloads: false }), /ダウンロードを自動整理」をオンに/);
    assert.match(downloadBlocker({ ...ready, routeDownloads: false, libraryFolder: "  " }), /ライブラリのフォルダを選んで/);
    assert.equal(downloadBlocker({ ...ready, builtinBrowser: false }), null);
    assert.match(downloadBlocker({ ...ready, builtinBrowser: false }, { extensionConnected: false }), /拡張機能/);
  });
});

test("a heading anchor scrolls its whole card into view", async () => {
  await withModules(["/src/anchorScroll.ts"], ({ anchorTarget }) => {
    const { document } = parseHTML(
      '<main><section class="settings-section" id="settings-library"><header><h2 id="settings-head">1</h2></header><div id="settings-app-update"></div></section><section class="import-card"><h2 id="import-booth">BOOTH</h2></section></main>',
    );
    const settingsCard = document.querySelector(".settings-section");
    const importCard = document.querySelector(".import-card");
    assert.equal(anchorTarget(document.getElementById("settings-head")), settingsCard, "settings card top is not cut off");
    assert.equal(anchorTarget(document.getElementById("import-booth")), importCard, "import card top is not cut off");
    assert.equal(anchorTarget(settingsCard), settingsCard);
    assert.equal(anchorTarget(document.getElementById("settings-app-update")).id, "settings-app-update", "a block inside a card stays itself");
  });
});

test("links into settings go to their section, not the top of the page", () => {
  for (const file of ["src/pages/ImportPage.tsx", "src/pages/PurchasesPage.tsx", "src/App.tsx", "src/components/UnityOpenDialog.tsx"]) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /href="#\/settings"/, `${file} uses SettingsLink`);
    assert.doesNotMatch(source, /hash = "#\/settings"/, `${file} uses openSettingsSection`);
  }
});

test("purchase guide stays concise, avoids concrete seconds, and matches the active import mode", () => {
  const source = readFileSync("src/pages/PurchasesPage.tsx", "utf8");
  const start = source.indexOf("function PurchaseGuide(");
  const end = source.indexOf("function LabelPicker(", start);
  const guide = source.slice(start, end);
  assert.match(guide, /購入履歴の読み込みは任意です。.*読み込まなくても、ほかの機能は使えます。/);
  assert.match(guide, /購入履歴と、未取得の注文詳細を順番に読み込み/);
  assert.match(guide, /途中で中止しても、次回は続きから再開できます。/);
  assert.match(guide, /注文番号・日時・金額・商品名・ショップ名・ギフトかどうかを端末内に保存します。支払方法・住所・ギフト用URLは保存しません。/);
  assert.match(guide, /内蔵ブラウザ/);
  assert.match(guide, /拡張機能/);
  assert.doesNotMatch(guide, /\d+(?:\.\d+)?\s*(?:秒|ms)/, "purchase guide omits concrete seconds");
});
