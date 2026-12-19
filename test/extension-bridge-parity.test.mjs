import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DOMParser, parseHTML } from "linkedom";
import { createServer } from "vite";

const require = createRequire(import.meta.url);
const extract = require("../extension/extract.js");
const policy = require("../extension/request-policy.js");
const shared = require("../extension/shared.js");
const purchases = require("../extension/purchase-extract.js");
const { createWalker } = require("../extension/walker.js");

async function withModules(paths, run) {
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const merged = {};
    for (const p of paths) {
      Object.assign(merged, await server.ssrLoadModule(p));
    }
    return await run(merged);
  } finally {
    await server.close();
  }
}

test("extract.libraryHasMorePages detects next links and ignores disabled or earlier pages", () => {
  assert.equal(typeof extract.libraryHasMorePages, "function");

  const withRelNext = parseHTML(
    '<nav class="pager"><a rel="next" href="/library?page=2">次へ</a></nav>',
  ).document;
  assert.equal(extract.libraryHasMorePages(withRelNext, "https://accounts.booth.pm/library?page=1"), true);

  const withHigherNumber = parseHTML(
    '<nav class="pager"><a href="/library?page=1">1</a><a href="/library?page=2">2</a><a href="/library?page=3">3</a></nav>',
  ).document;
  assert.equal(extract.libraryHasMorePages(withHigherNumber, "https://accounts.booth.pm/library?page=2"), true);
  assert.equal(extract.libraryHasMorePages(withHigherNumber, "https://accounts.booth.pm/library?page=3"), false);

  const disabledNext = parseHTML(
    '<nav class="pager"><a rel="next" aria-disabled="true" href="/library?page=4">次へ</a></nav>',
  ).document;
  assert.equal(extract.libraryHasMorePages(disabledNext, "https://accounts.booth.pm/library?page=3"), false);
});

test("walker.fetchPurchasedFiles walks up to 3 pages serially with credentials include and stops early once found", async () => {
  const calls = [];
  const pageHtml = (id, hasNext) => `<!doctype html><html><body>
    <div class="mb-16 bg-white p-16 sm:p-24">
      <a href="https://booth.pm/ja/items/${id}">商品 ${id}</a>
      <a href="https://booth.pm/downloadables/99${id}">ダウンロード</a>
      <div class="text-14">asset_${id}.zip</div>
    </div>
    ${hasNext ? '<nav><a rel="next" href="/library?page=2">次へ</a></nav>' : ""}
  </body></html>`;

  const walker = createWalker({
    fetch: async (url, init) => {
      calls.push({ url, credentials: init?.credentials });
      if (url.includes("page=2")) {
        return {
          ok: true,
          status: 200,
          url: "https://accounts.booth.pm/library?page=2",
          headers: { get: () => null },
          text: async () => pageHtml("222222", false),
        };
      }
      return {
        ok: true,
        status: 200,
        url: "https://accounts.booth.pm/library",
        headers: { get: () => null },
        text: async () => pageHtml("111111", true),
      };
    },
    DOMParser,
    extract,
    purchases,
    policy,
    shared,
    intervalMs: 1000,
    sleep: async () => {},
    now: () => 0,
    isCancelled: () => false,
    progress: () => {},
    app: async () => ({}),
  });

  const result = await walker.fetchPurchasedFiles({ boothIds: ["222222"], maxPages: 3 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].credentials, "include");
  assert.equal(calls[1].credentials, "include");
  assert.equal(result.products.length, 1);
  assert.equal(result.products[0].boothId, "222222");
  assert.equal(result.error, "");
});

test("extension parity: downloadBlocker, fileCheckKind, and IMPORT_COMPARISON allow extension mode", async () => {
  await withModules(
    ["/src/downloads.ts", "/src/freeFiles.ts", "/src/importMethods.ts"],
    ({ downloadBlocker, fileCheckKind, IMPORT_COMPARISON }) => {
      const extReady = { builtinBrowser: false, routeDownloads: true, libraryFolder: "C:\\Lib" };
      assert.equal(downloadBlocker(extReady, { extensionConnected: true }), null);
      assert.match(
        downloadBlocker(extReady, { extensionConnected: false }) ?? "",
        /拡張機能/,
      );

      const emptyItem = { downloads: [], localFileCount: 0, unpublished: false };
      assert.equal(fileCheckKind(emptyItem, false), "free");
      assert.equal(fileCheckKind({ ...emptyItem, purchased: true }, true), "purchased");
      assert.equal(fileCheckKind({ ...emptyItem, purchaseUnverified: true }, true), null);

      const fileGroup = IMPORT_COMPARISON.find((g) => g.group === "ファイル");
      assert.ok(fileGroup);
      const cardDl = fileGroup.rows.find((r) => r.label.includes("商品カードからダウンロード"));
      const updateCheck = fileGroup.rows.find((r) => r.label.includes("今すぐ確認"));
      assert.equal(cardDl?.extension.can, true);
      assert.equal(updateCheck?.extension.can, true);
    },
  );
});
