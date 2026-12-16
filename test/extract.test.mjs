import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { parseHTML } from "linkedom";

const require = createRequire(import.meta.url);
const {
  extractPage,
  trimDescription,
  cardImage,
  detailFromItemJson,
  mergeDetail,
  libraryLastPage,
  libraryLastPageInfo,
  libraryPageUrl,
  dedupeProducts,
  mergeProduct,
  extractOrderDetail,
  takeUntilKnown,
  isLibraryUrl,
  quietHtml,
  noteIfUnpublished,
  diagnose,
  UNAVAILABLE_TEXT,
} = require("../extension/extract.js");

const ITEM_HTML = `<!doctype html>
<html lang="ja"><head>
  <script type="application/ld+json">
    {"@type":"Product","name":"短い紹介だけの名前","brand":{"@type":"Brand","name":"こまど"},
     "image":"https://booth.pximg.net/c/72x72_a/sample/i/4876459/thumb.jpg",
     "description":"JSON-LD の短い紹介"}
  </script>
  <meta property="og:image" content="https://booth.pximg.net/c/72x72_a/sample/i/4876459/thumb.jpg" />
</head><body>
  <h2>ライム -Lime- / オリジナル3Dモデル</h2>
  <section class="shop__text">
    <h2>商品説明</h2>
    <p class="js-autolink">短い紹介です。</p>
    <h2>素体について</h2>
    <p class="js-autolink">ライム、プラム、シフォン、ショコラは共通素体です。衣装を着せ替えできます。</p>
  </section>
  <section class="shop__text">
    <h2>利用規約</h2>
    <p>再配布はできません。</p>
  </section>
  <div class="item-card">
    <a href="/ja/items/9990001">おすすめの別商品</a>
    <img src="https://booth.pximg.net/c/72x72/other.jpg" alt="別商品" />
  </div>
</body></html>`;

const LIBRARY_HTML = `<!doctype html>
<html><body>
  <div id="list">
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/5058077">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/manuka.jpg" />
      </a>
      <a class="text-text-default" href="https://booth.pm/items/5058077">オリジナル3Dモデル「マヌカ」</a>
      <span class="text-text-gray600">STUDIO JINGO</span>
      <a href="https://booth.pm/downloads/5058077/file">manuka.zip</a>
    </div>
    <div class="bg-white">
      <img class="l-library-item-thumbnail" alt="しなの" src="https://booth.pximg.net/c/72x72/shinano.jpg" />
      <a href="/ja/items/6106863">しなの</a>
      <a class="item-card__shop-name-anchor" href="/shops/1">ポンデロニウム研究所</a>
    </div>
    <div class="bg-white">
      <a href="/ja/items/4876459">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/lime.jpg" />
        ライム
      </a>
    </div>
  </div>
  <a href="/ja/items/1111111">おすすめに紛れたリンク</a>
</body></html>`;

test("item page returns only the main product and keeps the body note", () => {
  const { document } = parseHTML(ITEM_HTML);
  const products = extractPage(document, "https://booth.pm/ja/items/4876459");
  assert.equal(products.length, 1);
  assert.equal(products[0].boothId, "4876459");
  assert.equal(products[0].title, "ライム -Lime- / オリジナル3Dモデル");
  assert.equal(products[0].shop, "こまど");
  assert.match(products[0].descriptionSnippet, /共通素体/);
  assert.equal(products[0].descriptionSnippet.includes("おすすめの別商品"), false);
  assert.match(products[0].thumbnailUrl, /\/c\/150x150\//);
});

test("shop subdomain item page does not take the shop header as the title", () => {
  const html = `<!doctype html><body>
    <h1 class="booth-title"><a class="head-image-anchor" href="/"><div class="shop-name"><span class="shop-name-label display_title">架空ショップ</span></div></a></h1>
    <h2 class="font-bold leading-[32px] m-0 text-[24px] break-all">架空のメニュー整理ツール</h2>
    <section class="shop__text"><h2>使い方</h2><p>インポートするだけです。</p></section>
    <div class="js-more-items desktop:hidden">
      <div id="more_items_phone"><a class="more-item"><h2 class="item-name">モバイルおすすめ別商品</h2></a></div>
    </div>
    <div id="more_items"><h2 class="item-name">おすすめの別商品</h2></div>
  </body>`;
  const { document } = parseHTML(html);
  const products = extractPage(document, "https://sample.booth.pm/items/9322268");
  assert.equal(products.length, 1);
  assert.equal(products[0].title, "架空のメニュー整理ツール");
  assert.equal(products[0].shop, "架空ショップ");
});

test("item page skips an unmarked heading that matches the JSON-LD shop name", () => {
  const html = `<!doctype html><head>
    <script type="application/ld+json">
      {"@type":"Product","name":"本来の商品名","brand":{"@type":"Brand","name":"架空ショップ名"}}
    </script>
  </head><body>
    <h1>架空ショップ名</h1>
    <h2>本来の商品名</h2>
  </body>`;
  const { document } = parseHTML(html);
  const products = extractPage(document, "https://sample.booth.pm/items/9325259");
  assert.equal(products.length, 1);
  assert.equal(products[0].title, "本来の商品名");
  assert.equal(products[0].shop, "架空ショップ名");
});

test("library page uses item thumbnails and ignores stray links", () => {
  const { document } = parseHTML(LIBRARY_HTML);
  const products = extractPage(document, "https://booth.pm/library");
  assert.deepEqual(products.map((product) => product.boothId), ["5058077", "6106863", "4876459"]);
  assert.equal(products[0].title, "オリジナル3Dモデル「マヌカ」");
  assert.equal(products[0].shop, "STUDIO JINGO");
  assert.equal(products[1].shop, "ポンデロニウム研究所");
});

test("item page without shop sections still reads the description and shop", () => {
  const html = `<!doctype html><body>
    <h2>部屋着サンプル</h2>
    <div class="shop-name">サンプル工房</div>
    <div class="js-market-item-detail-description description"><p>ライム対応の衣装です。</p></div>
    <div class="item-card"><span class="shop-name">別の店</span><a href="/ja/items/9990001">別商品</a></div>
  </body>`;
  const { document } = parseHTML(html);
  const products = extractPage(document, "https://booth.pm/ja/items/1001");
  assert.equal(products.length, 1);
  assert.equal(products[0].shop, "サンプル工房");
  assert.match(products[0].descriptionSnippet, /ライム対応/);
  assert.equal(products[0].descriptionSnippet.includes("別商品"), false);
});

test("item json fills an empty shop and description without replacing the title", () => {
  const product = {
    boothId: "1001",
    title: "部屋着サンプル (Full set)",
    shop: "",
    descriptionSnippet: "",
    thumbnailUrl: "https://booth.pximg.net/c/150x150/sample.jpg",
  };
  const detail = detailFromItemJson(
    {
      id: 1001,
      name: "部屋着サンプル",
      description: "対応アバター\nライム_ver1.00",
      shop: { name: "サンプル工房" },
      url: "https://booth.pm/ja/items/1001",
    },
    "1001",
  );
  mergeDetail(product, detail);
  assert.equal(product.title, "部屋着サンプル (Full set)");
  assert.equal(product.shop, "サンプル工房");
  assert.match(product.descriptionSnippet, /ライム_ver1\.00/);
  assert.equal(product.thumbnailUrl, "https://booth.pximg.net/c/150x150/sample.jpg");
});

test("library pager reports the last page and drops ids already seen", () => {
  const html = `<!doctype html><body>
    <a href="?page=2">2</a>
    <a href="/library?page=3">3</a>
    <a class="last-page" href="https://accounts.booth.pm/library?page=12">最後</a>
  </body>`;
  const { document } = parseHTML(html);
  assert.equal(libraryLastPage(document, "https://accounts.booth.pm/library"), 12);
  assert.equal(
    libraryPageUrl("https://accounts.booth.pm/library?page=4", 1),
    "https://accounts.booth.pm/library?page=1",
  );
  assert.equal(isLibraryUrl("https://accounts.booth.pm/library?page=2"), true);
  assert.equal(isLibraryUrl("https://booth.pm/ja/items/1001"), false);
  const unique = dedupeProducts([
    { boothId: "1001", title: "先" },
    { boothId: "1001", title: "後" },
    { boothId: "1002", title: "次" },
  ]);
  assert.deepEqual(unique.map((product) => product.title), ["先", "次"]);
  assert.equal(quietHtml('<link rel="preload" as="script" href="https://example.test/a.js"><script src="https://example.test/a.js"></script><p>本文</p>').includes("script"), false);
});

test("a product missing from both the page and json is marked unpublished", () => {
  const product = { boothId: "1001", title: "消えた商品", shop: "工房", descriptionSnippet: "" };
  noteIfUnpublished(product, 404, 404);
  assert.equal(product.descriptionSnippet, UNAVAILABLE_TEXT);
  assert.equal(product.unavailable, "not-found");
  const kept = { boothId: "1002", title: "残っている", shop: "工房", descriptionSnippet: "説明があります" };
  noteIfUnpublished(kept, 404, 404);
  assert.equal(kept.descriptionSnippet, "説明があります");
  assert.equal(kept.unavailable, undefined);
  const hidden = { boothId: "1003", title: "ダミー非公開", shop: "ダミー工房", descriptionSnippet: "", unpublished: true };
  noteIfUnpublished(hidden, 404, 404);
  assert.equal(hidden.descriptionSnippet, "");
  assert.equal(hidden.unavailable, undefined);
  assert.equal(hidden.unpublished, true);
});

test("gifts tab marks products as received gifts and the library does not", () => {
  const html = `<!doctype html><body>
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/424242">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/dummy/items/424242/i/dummy.jpg" />
      </a>
      <a class="text-text-default" href="https://booth.pm/items/424242">ダミー衣装</a>
    </div>
  </body>`;
  const gifts = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library/gifts?page=1");
  assert.equal(gifts.length, 1);
  assert.equal(gifts[0].receivedGift, true);
  const library = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library?page=1");
  assert.equal(library[0].receivedGift, undefined);
});

test("free downloads tab marks null isFree and keeps unpublished cards", () => {
  const page1 = `<!doctype html><body>
    <div class="bg-white">
      <img class="l-library-item-thumbnail" alt="ダミー衣装" src="https://booth.pximg.net/c/72x72/dummy/items/424242/i/dummy.jpg" />
      <span class="badge">非公開</span>
      <span class="text-text-default">ダミー衣装</span>
      <span class="text-text-gray600">ダミー工房</span>
    </div>
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/515151">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/dummy/items/515151/i/dummy.jpg" />
      </a>
      <a class="text-text-default" href="https://booth.pm/items/515151">ダミー通常</a>
    </div>
    <div class="bg-white">
      <img class="l-library-item-thumbnail" alt="ダミー不明" src="https://booth.pximg.net/c/72x72/dummy/plain.jpg" />
      <span>非公開</span>
      <span class="text-text-default">ダミー不明</span>
    </div>
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/616161">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/dummy/items/616161/i/dummy.jpg" />
      </a>
      <a class="text-text-default" href="https://booth.pm/items/616161">ダミー有料表示</a>
      <span class="price">¥100</span>
    </div>
    <a href="?page=2">2</a>
  </body>`;
  const first = parseHTML(page1);
  assert.equal(libraryLastPage(first.document, "https://accounts.booth.pm/library/free_downloads?page=1"), 2);
  const products = extractPage(first.document, "https://accounts.booth.pm/library/free_downloads?page=1");
  assert.deepEqual(products.map((product) => product.boothId), ["424242", "515151", "616161"]);
  assert.equal(products[0].title, "ダミー衣装");
  assert.equal(products[0].shop, "ダミー工房");
  assert.equal(products[0].isFree, true);
  assert.equal(products[0].unpublished, true);
  assert.match(products[0].thumbnailUrl, /\/items\/424242\//);
  assert.match(products[0].url, /\/items\/424242$/);
  assert.equal(products[1].title, "ダミー通常");
  assert.equal(products[1].isFree, true);
  assert.equal(products[1].unpublished, false);
  assert.equal(products[2].isFree, false);
  assert.equal(products[2].unpublished, false);

  const page2 = `<!doctype html><body>
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/737373">
        <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/dummy/items/737373/i/dummy.jpg" />
      </a>
      <span class="text-text-default">ダミー二ページ</span>
    </div>
  </body>`;
  const second = extractPage(parseHTML(page2).document, "https://accounts.booth.pm/library/free_downloads?page=2");
  assert.equal(second.length, 1);
  assert.equal(second[0].boothId, "737373");
  assert.equal(second[0].isFree, true);
  assert.equal(second[0].unpublished, false);

  const attributed = `<!doctype html><body>
    <div class="bg-white" data-product-id="808080">
      <span class="badge">非公開</span>
      <span class="text-text-default">ダミー属性</span>
    </div>
  </body>`;
  const fromAttr = extractPage(parseHTML(attributed).document, "https://accounts.booth.pm/library/free_downloads");
  assert.equal(fromAttr.length, 1);
  assert.equal(fromAttr[0].boothId, "808080");
  assert.equal(fromAttr[0].unpublished, true);
  assert.equal(fromAttr[0].isFree, true);

  const library = extractPage(first.document, "https://accounts.booth.pm/library?page=1");
  assert.equal(library[0].unpublished, true);
  assert.equal(library[0].isFree, undefined);
  assert.equal(library[1].isFree, undefined);
  const gifts = extractPage(first.document, "https://accounts.booth.pm/library/gifts");
  assert.equal(gifts[0].isFree, undefined);
  assert.equal(gifts[0].unpublished, true);
});

test("only a linked library card clears a previous unpublished flag", () => {
  const url = "https://accounts.booth.pm/library";
  const card = '<article><a href="/items/424242"><img class="l-library-item-thumbnail" alt="衣装"></a></article>';
  const read = (html, href = url) => extractPage(parseHTML(`<!doctype html><html><body>${html}</body></html>`).document, href);
  const [shown] = read(card);
  assert.equal(shown.unpublished, false);
  assert.equal(read(card, "https://accounts.booth.pm/")[0].unpublished, undefined);
  assert.deepEqual(read(card.replace('href="/items/424242"', "")), []);
  const hidden = card.replace("</article>", "<span>非公開</span></article>");
  assert.equal(read(card + hidden)[0].unpublished, true);
  assert.equal(read(hidden + card)[0].unpublished, true);
  assert.equal(mergeProduct({ boothId: shown.boothId }, shown).unpublished, false);
});

test("other booth pages export nothing", () => {
  const { document } = parseHTML("<html><body><a href='/ja/items/4876459'>ライム</a></body></html>");
  assert.deepEqual(extractPage(document, "https://booth.pm/ja"), []);
});

test("long descriptions keep compatibility notes and drop terms", () => {
  const filler = "一般的な紹介です。".repeat(1200);
  const text = `${filler}\n\n利用規約\n長い規約です。\n\n素体について\nライム対応の衣装です。`;
  const trimmed = trimDescription(text);
  assert.ok(trimmed.length <= 8000);
  assert.match(trimmed, /ライム対応/);
  assert.equal(trimmed.includes("利用規約"), false);
});

test("update mode keeps newer purchases and stops at a known id", () => {
  const page = [
    { boothId: "9003", title: "新しい服" },
    { boothId: "9002", title: "その次" },
    { boothId: "9001", title: "インポート済み" },
    { boothId: "9000", title: "もっと古い" },
  ];
  const stopped = takeUntilKnown(page, new Set(["9001"]));
  assert.deepEqual(stopped.products.map((item) => item.boothId), ["9003", "9002"]);
  assert.equal(stopped.stopped, true);
  const open = takeUntilKnown(page, new Set(["8999"]));
  assert.equal(open.stopped, false);
  assert.equal(open.products.length, 4);
  const full = takeUntilKnown(page, null);
  assert.equal(full.stopped, false);
  assert.equal(full.products.length, 4);
});

test("item page records purchased variations and leaves the others unpurchased", () => {
  const html = `<!doctype html><body>
    <h2>架空の服</h2>
    <span class="price">無料</span>
    <span data-adult="true"></span>
    <div data-variation="通常">
      <span class="variation-name">通常</span>
      <a href="https://booth.pm/downloads/424242/file" download="body.unitypackage" data-size="12">body.unitypackage</a>
    </div>
    <div class="variation-item" data-owned="false">
      <span class="variation-name">特典</span>
    </div>
    <div class="item-card"><a href="/ja/items/9990001" download="other.unitypackage">other.unitypackage</a></div>
  </body>`;
  const { document } = parseHTML(html);
  const products = extractPage(document, "https://booth.pm/ja/items/424242");
  assert.equal(products.length, 1);
  assert.equal(products[0].isFree, true);
  assert.equal(products[0].isAdult, true);
  assert.deepEqual(
    products[0].variations.map((row) => [row.name, row.owned]),
    [["通常", true], ["特典", false]],
  );
  assert.deepEqual(products[0].downloads, [
    { filename: "body.unitypackage", sizeBytes: 12, variation: "通常" },
  ]);
});

test("library cards treat listed variations as purchased and keep download names", () => {
  const { document } = parseHTML(LIBRARY_HTML);
  const products = extractPage(document, "https://booth.pm/library");
  assert.deepEqual(products[0].downloads, [
    { filename: "manuka.zip", sizeBytes: null, variation: "" },
  ]);
  assert.equal(products[0].isFree, undefined);
  const html = `<!doctype html><body>
    <div class="bg-white">
      <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/a.jpg" />
      <a href="/ja/items/424242">架空の服</a>
      <span class="variation-name">通常</span>
      <span class="price">¥1,200</span>
    </div>
  </body>`;
  const priced = extractPage(parseHTML(html).document, "https://booth.pm/library");
  assert.deepEqual(priced[0].variations, [{ name: "通常", owned: true }]);
  assert.equal(priced[0].isFree, false);
});

test("library and gift pages keep downloadable ids and names beside the download link", () => {
  const html = `<!doctype html><body>
    <div class="mb-16 bg-white">
      <div class="gap-8 border-b pb-16">
        <a href="https://booth.pm/ja/items/424242">
          <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/a.jpg" />
        </a>
        <div>
          <a class="text-text-default" href="https://booth.pm/items/424242">架空の服</a>
          <div class="text-text-gray600">架空工房</div>
        </div>
      </div>
      <div class="mt-16">
        <div class="flex items-center justify-between">
          <div>
            <div>通常</div>
            <div class="flex min-w-0">
              <div class="truncate"><span>avatar_body</span></div>
              <div class="shrink-0">.unitypackage</div>
            </div>
          </div>
          <a href="https://booth.pm/downloadables/2336025">ダウンロード</a>
        </div>
        <div class="flex items-center justify-between">
          <div class="min-w-0" title="bonus_pack.zip">
            <div class="truncate">bonus_pack…</div>
          </div>
          <a href="https://booth.pm/downloadables/2336026"><span>ダウンロード</span></a>
        </div>
        <div class="flex items-center justify-between">
          <div>eye_texture.zip (12.4MB)</div>
          <a href="https://booth.pm/downloadables/2336027">ダウンロード</a>
        </div>
        <div class="flex items-center justify-between">
          <a href="https://booth.pm/downloadables/2336028">ダウンロード</a>
        </div>
      </div>
    </div>
  </body>`;
  const { document } = parseHTML(html);
  const library = extractPage(document, "https://accounts.booth.pm/library");
  const gifts = extractPage(document, "https://accounts.booth.pm/library/gifts");
  assert.equal(library.length, 1);
  assert.equal(gifts.length, 1);
  assert.deepEqual(library[0].downloads, [
    { filename: "avatar_body.unitypackage", sizeBytes: null, variation: "通常", downloadableId: "2336025" },
    { filename: "bonus_pack.zip", sizeBytes: null, variation: "", downloadableId: "2336026" },
    { filename: "eye_texture.zip", sizeBytes: null, variation: "", downloadableId: "2336027" },
    { filename: "2336028", sizeBytes: null, variation: "", downloadableId: "2336028" },
  ]);
  assert.deepEqual(library[0].variations, [{ name: "通常", owned: true }]);
  const report = diagnose(document, "https://accounts.booth.pm/library");
  const encoded = JSON.stringify(report);
  assert.equal(encoded.includes("架空の服"), false);
  assert.equal(encoded.includes("avatar_body"), false);
  assert.equal(encoded.includes("bonus_pack"), false);
  assert.equal(encoded.includes("eye_texture"), false);
  assert.equal(report.productCount, 1);
  assert.equal(report.variationCount, 1);
  assert.equal(report.filenameCount, 3);
  assert.equal(report.missingFilenameCount, 1);
  assert.ok(report.downloadLinkCount >= 4);
  assert.equal(report.selectorHits["img.l-library-item-thumbnail"], 1);
  assert.equal(report.selectorHits["a[href*='downloadables']"], 4);
  assert.equal(report.hrefShapes["https://booth.pm/downloadables/#"], 4);
});

test("item download rows use the title and nearby text, not the download label", () => {
  const html = `<!doctype html><body>
    <h2>架空の服</h2>
    <ul class="variations" id="variations">
      <li class="variation-item">
        <div>ダウンロード商品</div>
        <div class="variation-price">¥ 0</div>
        <a title="outfit_body.unitypackage" href="https://booth.pm/downloadables/2336025?variation_id=6076989">
          <span class="cmd-label">無料ダウンロード</span>
          <div>outfit_body</div>
          <div>.unitypackage</div>
        </a>
        <div class="js-download-free-button" data-dropdown-items='[{"text":"アプリでDL","deeplinkDownloadableUrl":"https://booth.pm/downloadables/2336025/deeplink?client=booth-library-manager&amp;variation_id=6076989","fallbackUrl":"https://booth.pm/announcements/1"}]'></div>
      </li>
    </ul>
  </body>`;
  const { document } = parseHTML(html);
  const products = extractPage(document, "https://booth.pm/ja/items/424242");
  assert.equal(products.length, 1);
  assert.equal(products[0].isFree, true);
  assert.deepEqual(products[0].downloads, [
    { filename: "outfit_body.unitypackage", sizeBytes: null, variation: "", downloadableId: "2336025" },
  ]);
  assert.deepEqual(products[0].variations, []);
  const report = diagnose(document, "https://booth.pm/ja/items/424242");
  const encoded = JSON.stringify(report);
  assert.equal(encoded.includes("架空の服"), false);
  assert.equal(encoded.includes("outfit_body"), false);
  assert.equal(report.hrefShapes["https://booth.pm/downloadables/#?variation_id=#"], 1);
  assert.equal(
    report.hrefShapes["https://booth.pm/downloadables/#/deeplink?client=#&variation_id=#"],
    1,
  );
});

test("item json fills a missing filename for the same downloadable id and records price flags", () => {
  const product = {
    boothId: "424242",
    title: "架空の服",
    shop: "",
    descriptionSnippet: "",
    downloads: [{ filename: "2336025", sizeBytes: null, variation: "", downloadableId: "2336025" }],
    variations: [],
  };
  const detail = detailFromItemJson({
    id: 424242,
    name: "架空の服",
    description: "説明",
    price: "¥ 0",
    is_adult: false,
    shop: { name: "架空工房" },
    variations: [{
      name: null,
      status: "free_download",
      price: 0,
      downloadable: {
        musics: [],
        no_musics: [{
          name: "outfit_body.unitypackage",
          file_name: "outfit_body",
          file_extension: ".unitypackage",
          url: "https://booth.pm/downloadables/2336025?variation_id=1",
        }],
      },
    }],
  }, "424242");
  mergeDetail(product, detail);
  assert.equal(product.isFree, true);
  assert.equal(product.isAdult, false);
  assert.equal(product.shop, "架空工房");
  assert.deepEqual(product.downloads, [
    { filename: "outfit_body.unitypackage", sizeBytes: null, variation: "", downloadableId: "2336025" },
  ]);
  const paid = detailFromItemJson({
    id: 1001,
    name: "有料の服",
    price: "¥ 6,000",
    is_adult: false,
    variations: [{ name: "特典", status: "addable_to_cart", downloadable: { no_musics: [], musics: [] } }],
  }, "1001");
  assert.equal(paid.isFree, false);
  assert.equal(paid.isAdult, false);
  assert.deepEqual(paid.downloads, []);
  assert.deepEqual(paid.variations, []);
});

test("card images use a pximg size the CDN serves", () => {
  assert.equal(
    cardImage("https://booth.pximg.net/abcdef/i/4876459/base.jpg"),
    "https://booth.pximg.net/c/150x150/abcdef/i/4876459/base.jpg",
  );
  assert.equal(
    cardImage("https://booth.pximg.net/c/72x72_a2_g5/abcdef/i/4876459/base.jpg"),
    "https://booth.pximg.net/c/150x150/abcdef/i/4876459/base.jpg",
  );
});

test("category and tags stay on public items and are dropped for adult json", () => {
  const detail = detailFromItemJson({
    id: 424242,
    name: "架空の道具",
    description: "ダミー説明",
    category: { id: 215, name: "3Dツール・システム", parent: { name: "3Dモデル" } },
    tags: [{ name: "VRChat" }, { name: "ダミー" }],
    is_adult: false,
  }, "424242");
  assert.equal(detail.category.id, 215);
  assert.equal(detail.category.name, "3Dツール・システム");
  assert.equal(detail.category.parent.name, "3Dモデル");
  assert.deepEqual(detail.tags, ["VRChat", "ダミー"]);
  const product = { boothId: "424242", title: "架空の道具", shop: "", descriptionSnippet: "" };
  mergeDetail(product, detail);
  assert.equal(product.category.id, 215);
  assert.deepEqual(product.tags, ["VRChat", "ダミー"]);

  const adult = detailFromItemJson({
    id: 424243,
    name: "架空の制限商品",
    description: "残してはいけない本文",
    is_adult: true,
    category: { id: 209, name: "3D衣装", parent: { name: "3Dモデル" } },
    tags: ["衣装"],
  }, "424243");
  assert.equal(adult.descriptionSnippet, "");
  assert.equal(adult.category, undefined);
  assert.equal(adult.tags, undefined);
  assert.equal(adult.isAdult, true);
  const kept = {
    boothId: "424243",
    title: "架空の制限商品",
    descriptionSnippet: "残してはいけない本文",
    category: { id: 209, name: "3D衣装" },
    tags: ["衣装"],
  };
  mergeDetail(kept, adult);
  assert.equal(kept.descriptionSnippet, "");
  assert.equal(kept.category, undefined);
  assert.equal(kept.tags, undefined);

  const html = `<!doctype html><body>
    <h1>架空の服</h1>
    <div id="js-item-category-breadcrumbs">
      <a href="/browse/3d">3Dモデル</a>
      <a href="/browse/outfit" data-category-id="209">3D衣装</a>
    </div>
    <ul id="js-item-tag-list"><li><a href="/tags/dummy">ダミー</a></li></ul>
    <div class="item-card">
      <a href="/browse/world">3D環境・ワールド</a>
      <a href="/tags/furniture">家具</a>
    </div>
  </body>`;
  const { document } = parseHTML(html);
  const page = extractPage(document, "https://booth.pm/ja/items/424244");
  assert.equal(page.length, 1);
  assert.equal(page[0].category.id, 209);
  assert.equal(page[0].category.name, "3D衣装");
  assert.equal(page[0].category.parent.name, "3Dモデル");
  assert.deepEqual(page[0].tags, ["ダミー"]);
});

test("version numbers and sizes are not file extensions", () => {
  const html = `<!doctype html><body>
    <div class="mb-16 bg-white">
      <a href="https://booth.pm/ja/items/424242"><img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/a.jpg" /></a>
      <a class="text-text-default" href="https://booth.pm/items/424242">架空の服</a>
      <div class="mt-16">
        <div class="flex items-center justify-between">
          <div>
            <div class="flex min-w-0">
              <div class="truncate"><span>avatar_v1.2</span></div>
              <div class="shrink-0">.unitypackage</div>
            </div>
            <div>12.4MB</div>
            <div>v1.0</div>
          </div>
          <a href="https://booth.pm/downloadables/2336031">ダウンロード</a>
        </div>
        <div class="flex items-center justify-between">
          <div><span>1.0GB</span><span>34.2KB</span><span>body_v2.0.zip</span></div>
          <a href="https://booth.pm/downloadables/2336032">ダウンロード</a>
        </div>
      </div>
    </div>
  </body>`;
  const products = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library");
  assert.deepEqual(products[0].downloads, [
    { filename: "avatar_v1.2.unitypackage", sizeBytes: null, variation: "", downloadableId: "2336031" },
    { filename: "body_v2.0.zip", sizeBytes: null, variation: "", downloadableId: "2336032" },
  ]);
  assert.deepEqual(products[0].variations, [], "a filename stem, a size or a version is never a variation");
});

test("a free download link that holds the filename in a child element keeps it", () => {
  const html = `<!doctype html><body>
    <h2>架空のシェーダー</h2>
    <ul class="variations">
      <li class="variation-item">
        <div class="variation-name">通常版 / Normal</div>
        <div class="variation-price">¥ 0</div>
        <a href="https://booth.pm/downloadables/2336040">無料ダウンロード<span>Xiexes-Unity-Shaders-3.5.1.zip</span> (34.2 MB)</a>
      </li>
      <li class="variation-item">
        <div class="variation-name">PC/Quest</div>
        <div class="variation-price">¥ 0</div>
        <a href="https://booth.pm/downloadables/2336041">無料ダウンロード<span>quest_pack.zip</span></a>
      </li>
    </ul>
  </body>`;
  const products = extractPage(parseHTML(html).document, "https://booth.pm/ja/items/424243");
  assert.deepEqual(products[0].downloads, [
    { filename: "Xiexes-Unity-Shaders-3.5.1.zip", sizeBytes: null, variation: "通常版 / Normal", downloadableId: "2336040" },
    { filename: "quest_pack.zip", sizeBytes: null, variation: "PC/Quest", downloadableId: "2336041" },
  ]);
  assert.deepEqual(products[0].variations.map((row) => row.name), ["通常版 / Normal", "PC/Quest"]);
});

test("a filename stem before its extension is not taken as the variation", () => {
  const html = `<!doctype html><body>
    <div class="bg-white">
      <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/a.jpg" />
      <a href="/ja/items/424244">架空の髪</a>
      <div class="flex items-center justify-between">
        <div class="flex min-w-0">
          <div class="truncate"><span>avatar_body</span></div>
          <div class="shrink-0">.unitypackage</div>
        </div>
        <a href="https://booth.pm/downloadables/2336050">ダウンロード</a>
      </div>
    </div>
  </body>`;
  const products = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library");
  assert.deepEqual(products[0].downloads, [
    { filename: "avatar_body.unitypackage", sizeBytes: null, variation: "", downloadableId: "2336050" },
  ]);
  assert.deepEqual(products[0].variations, []);
});

// 今の BOOTH の購入ライブラリのカードの形（ダウンロードは data-href の div）。商品名・ショップ名・ファイル名は架空のもの。
const LIVE_LIBRARY_HTML = `<!doctype html><body><main><div class="container">
  <div class="mb-16 bg-white p-16 desktop:rounded-8 desktop:py-24 desktop:px-40">
    <div class="flex gap-16 desktop:gap-24">
      <a target="_blank" href="https://booth.pm/ja/items/5000001"><img class="l-library-item-thumbnail" alt="架空の衣装" src="https://booth.pximg.net/c/72x72_a2_g5/abc/i/5000001/thumb.jpg" /></a>
      <div class="flex-1 min-w-0">
        <a target="_blank" href="https://booth.pm/ja/items/5000001"><div class="text-text-default font-bold typography-16 break-all">架空の衣装【3アバター対応】</div></a>
        <a target="_blank" href="https://sample.booth.pm/"><div class="text-text-gray600 typography-14 break-all">架空工房</div></a>
      </div>
    </div>
    <div class="mt-16 desktop:mt-24">
      <div class="typography-14 font-bold">通常版 / Normal</div>
      <div class="mt-8 flex items-center justify-between gap-8">
        <div class="min-w-0 flex-1"><div class="typography-14 !break-all">outfit_full_v1.2.zip</div></div>
        <div class="js-download-button flex items-center" data-href="https://booth.pm/downloadables/6000001"><button type="button" class="btn">ダウンロード</button></div>
      </div>
    </div>
  </div>
  <div class="mb-16 bg-white p-16">
    <div class="flex gap-16">
      <a target="_blank" href="https://booth.pm/ja/items/5000002"><img class="l-library-item-thumbnail" alt="架空の髪" src="https://booth.pximg.net/c/72x72_a2_g5/abc/i/5000002/thumb.jpg" /></a>
      <div class="flex-1 min-w-0">
        <a target="_blank" href="https://booth.pm/ja/items/5000002"><div class="text-text-default font-bold">架空の髪</div></a>
        <a target="_blank" href="https://sample2.booth.pm/"><div class="text-text-gray600">架空の髪屋</div></a>
      </div>
    </div>
    <div class="mt-16">
      <div class="typography-14 font-bold">PC/Quest</div>
      <div class="mt-8 flex items-center justify-between gap-8">
        <div class="min-w-0 flex-1"><div class="typography-14">hair_pc.unitypackage</div></div>
        <div class="js-download-button" data-href="https://booth.pm/downloadables/6000002"><button type="button">ダウンロード</button></div>
      </div>
      <div class="mt-8 flex items-center justify-between gap-8">
        <div class="min-w-0 flex-1"><div class="typography-14">hair_quest.unitypackage</div></div>
        <div class="js-download-button" data-href="https://booth.pm/downloadables/6000003"><button type="button">ダウンロード</button></div>
      </div>
    </div>
  </div>
  <div class="mb-16 bg-white p-16">
    <div class="flex gap-16">
      <a target="_blank" href="https://booth.pm/ja/items/5000001"><img class="l-library-item-thumbnail" alt="架空の衣装" src="https://booth.pximg.net/c/72x72_a2_g5/abc/i/5000001/thumb.jpg" /></a>
      <div class="flex-1 min-w-0"><a href="https://booth.pm/ja/items/5000001"><div class="text-text-default">架空の衣装【3アバター対応】</div></a></div>
    </div>
    <div class="mt-16">
      <div class="typography-14 font-bold">Quest版</div>
      <div class="mt-8 flex items-center justify-between gap-8">
        <div class="min-w-0 flex-1"><div class="typography-14">outfit_quest.zip</div></div>
        <div class="js-download-button" data-href="https://booth.pm/downloadables/6000004"><button type="button">ダウンロード</button></div>
      </div>
    </div>
  </div>
</div></main></body>`;

test("live library cards with data-href download buttons keep ids, names and variations, and merge a repeated product", () => {
  const products = extractPage(parseHTML(LIVE_LIBRARY_HTML).document, "https://accounts.booth.pm/library");
  assert.deepEqual(products.map((row) => row.boothId), ["5000001", "5000002"], "the repeated card is merged, not dropped");
  const [outfit, hair] = products;
  assert.equal(outfit.title, "架空の衣装【3アバター対応】");
  assert.equal(outfit.shop, "架空工房");
  assert.deepEqual(outfit.downloads, [
    { filename: "outfit_full_v1.2.zip", sizeBytes: null, variation: "通常版 / Normal", downloadableId: "6000001" },
    { filename: "outfit_quest.zip", sizeBytes: null, variation: "Quest版", downloadableId: "6000004" },
  ]);
  assert.deepEqual(outfit.variations, [{ name: "通常版 / Normal", owned: true }, { name: "Quest版", owned: true }]);
  assert.deepEqual(hair.downloads.map((row) => [row.downloadableId, row.filename]), [
    ["6000002", "hair_pc.unitypackage"],
    ["6000003", "hair_quest.unitypackage"],
  ]);
});

test("merging the same product keeps the first list's gift mark and fills only what is missing", () => {
  const bought = { boothId: "1001", title: "先", shop: "", variations: [{ name: "通常", owned: false }], downloads: [{ filename: "1", sizeBytes: null, variation: "", downloadableId: "1" }] };
  const gift = { boothId: "1001", title: "後", shop: "工房", receivedGift: true, isFree: false, variations: [{ name: "通常", owned: true }, { name: "Quest", owned: true }], downloads: [{ filename: "a.zip", sizeBytes: 5, variation: "通常", downloadableId: "1" }] };
  const merged = dedupeProducts([bought, gift]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, "先");
  assert.equal(merged[0].shop, "工房");
  assert.equal(merged[0].isFree, false);
  assert.equal(merged[0].receivedGift, undefined, "a purchase read first never becomes a received gift");
  assert.deepEqual(merged[0].variations, [{ name: "通常", owned: true }, { name: "Quest", owned: true }]);
  assert.deepEqual(merged[0].downloads, [{ filename: "a.zip", sizeBytes: 5, variation: "通常", downloadableId: "1" }]);
  const giftFirst = mergeProduct({ boothId: "1002", title: "x", receivedGift: true, downloads: [], variations: [] }, { boothId: "1002", title: "x", downloads: [], variations: [] });
  assert.equal(giftFirst.receivedGift, true);
  const adult = mergeProduct({ boothId: "1003", title: "x", descriptionSnippet: "本文", tags: ["a"], downloads: [], variations: [] }, { boothId: "1003", title: "x", isAdult: true });
  assert.equal(adult.isAdult, true);
  assert.equal(adult.descriptionSnippet, "");
  assert.equal(adult.tags, undefined);
});

test("library pages past 200 are clamped to 200 and reported as truncated", () => {
  const html = `<!doctype html><body><a href="?page=2">2</a><a href="?page=5">5</a><a href="?page=210">210</a></body>`;
  const { document } = parseHTML(html);
  assert.equal(libraryLastPage(document, "https://accounts.booth.pm/library"), 200);
  assert.deepEqual(libraryLastPageInfo(document, "https://accounts.booth.pm/library"), { lastPage: 200, truncated: true });
  const short = parseHTML(`<!doctype html><body><a href="?page=2">2</a><a href="?page=0">0</a></body>`).document;
  assert.deepEqual(libraryLastPageInfo(short, "https://accounts.booth.pm/library"), { lastPage: 2, truncated: false });
});

test("without library thumbnails, a card never grows into the whole list", () => {
  const html = `<!doctype html><body><div id="page"><ul>
    <li><img src="https://booth.pximg.net/c/72x72/a.jpg" alt="服A" /><a href="/ja/items/7000001">服A</a>
      <div><div>a_body.zip</div><a href="https://booth.pm/downloadables/8000001">ダウンロード</a></div></li>
    <li><img src="https://booth.pximg.net/c/72x72/b.jpg" alt="服B" /><a href="/ja/items/7000002">服B</a>
      <div><div>b_body.zip</div><a href="https://booth.pm/downloadables/8000002">ダウンロード</a></div></li>
  </ul></div></body>`;
  const products = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library/free_downloads");
  assert.deepEqual(products.map((row) => [row.boothId, row.downloads.map((file) => file.downloadableId)]), [
    ["7000001", ["8000001"]],
    ["7000002", ["8000002"]],
  ]);
});

test("an order detail page gives only each product's id, name, shop, picture and files", () => {
  const sheet = (id, name, file, downloadable) => `<div class="sheet sheet--p400"><div class="flex"><div class="u-mr-500"><a href="https://sample.booth.pm/items/${id}"><img src="https://booth.pximg.net/c/72x72/${id}.jpg"></a></div>
    <div class="flex-[1]"><div class="text-14"><b><a class="nav" href="https://sample.booth.pm/items/${id}">${name}</a></b></div>
      <div class="u-tpg-caption1">¥ 2,000</div>
      <div class="u-tpg-caption1"><span class="particulars-heading">BOOST</span>¥ 300</div>
      <div class="u-tpg-caption1">数量: 1</div></div></div>
    <div class="list"><div class="legacy-list-item"><div class="legacy-list-item__center"><div><b>${file}</b></div>
      <div class="js-download-button" data-href="https://booth.pm/downloadables/${downloadable}" data-test="downloadable"><button>ダウンロード</button></div></div></div></div></div>`;
  const html = `<html><body><div class="manage-page-body"><div class="container static-width">
    <div class="sheet"><div class="l-row text-14">
      <div>注文番号</div><div>87614554</div>
      <div>お支払方法</div><div>見本の支払方法</div>
      <div>お支払金額</div><div>¥ 2,300</div>
      <div>お届け先</div><div>見本県見本市 1-2-3 見本 太郎 090-0000-0000</div>
      <div>ギフト用URL</div><div><input value="https://booth.pm/gifts/secret-token-123"></div>
    </div></div>
    <div class="l-order-detail-by-shop"><div class="l-order-detail-sheet-group-header"><b><a class="nav" title="見本ショップ" href="https://sample.booth.pm/">見本ショップ</a></b></div>
      <div class="sheet-group"><div class="sheet sheet--p400"><b>ダウンロード商品</b><a href="https://sample.booth.pm/conversations/new">ショップにメッセージを送る</a></div>
      ${sheet("1234567", "見本の衣装 (フルセット)", "outfit_v1.0.zip", "7654321")}
      ${sheet("1234568", "見本の髪", "hair.unitypackage", "7654322")}</div></div>
  </div></div></body></html>`;
  const { document } = parseHTML(html);
  for (const href of ["https://accounts.booth.pm/orders/87614554", "https://accounts.booth.pm/orders/87614554/"]) {
    const products = extractPage(document, href);
    assert.deepEqual(products, [
      { boothId: "1234567", title: "見本の衣装 (フルセット)", shop: "見本ショップ", descriptionSnippet: "", url: "https://booth.pm/ja/items/1234567", thumbnailUrl: "https://booth.pximg.net/c/150x150/1234567.jpg", variations: [], downloads: [{ filename: "outfit_v1.0.zip", sizeBytes: null, variation: "", downloadableId: "7654321" }] },
      { boothId: "1234568", title: "見本の髪", shop: "見本ショップ", descriptionSnippet: "", url: "https://booth.pm/ja/items/1234568", thumbnailUrl: "https://booth.pximg.net/c/150x150/1234568.jpg", variations: [], downloads: [{ filename: "hair.unitypackage", sizeBytes: null, variation: "", downloadableId: "7654322" }] },
    ], href);
    const encoded = JSON.stringify(products);
    for (const secret of ["見本の支払方法", "2,300", "2,000", "300", "secret-token", "見本 太郎", "090-0000", "見本県"]) {
      assert.equal(encoded.includes(secret), false, secret);
    }
  }
  assert.deepEqual(extractOrderDetail(document, "https://accounts.booth.pm/orders"), []);
  assert.deepEqual(extractOrderDetail(document, "https://booth.pm/orders/87614554"), []);
});

test("card images keep only https BOOTH and pximg hosts", () => {
  assert.equal(cardImage("https://booth.pm/static/a.png"), "https://booth.pm/static/a.png");
  assert.equal(cardImage("https://s2.booth.pm/a.png"), "https://s2.booth.pm/a.png");
  assert.equal(cardImage("https://pximg.net/abc.jpg"), "https://pximg.net/c/150x150/abc.jpg");
  for (const raw of [
    "https://evil.example/items/1234567/a.jpg",
    "https://evilpximg.net/a.jpg",
    "https://booth.pm.evil.test/a.jpg",
    "http://booth.pximg.net/a.jpg",
    "https://user@booth.pximg.net/a.jpg",
    "https://booth.pximg.net:8443/a.jpg",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "/relative/a.jpg",
  ]) {
    assert.equal(cardImage(raw), null, raw);
  }
});

test("a library card linking to another site does not make that site the product URL", () => {
  const html = `<!doctype html><body>
    <div class="bg-white">
      <a href="https://evil.example/items/1234567">
        <img class="l-library-item-thumbnail" alt="罠" src="https://evil.example/items/1234567/a.jpg" />
      </a>
      <a class="text-text-default" href="https://evil.example/items/1234567">罠の商品</a>
    </div>
    <div class="bg-white">
      <a href="https://booth.pm/ja/items/2345678">
        <img class="l-library-item-thumbnail" alt="" src="https://evil.example/thumb.jpg" />
      </a>
      <a class="text-text-default" href="https://booth.pm/items/2345678">本物の商品</a>
    </div>
  </body>`;
  const products = extractPage(parseHTML(html).document, "https://accounts.booth.pm/library");
  assert.deepEqual(products.map((product) => product.boothId), ["2345678"]);
  assert.equal(products[0].url, "https://booth.pm/ja/items/2345678");
  assert.equal(products[0].thumbnailUrl, null);
  // Whatever the source, a product's URL is a BOOTH address for its own ID.
  const fromJson = detailFromItemJson({ id: 2345678, name: "見本", url: "https://evil.example/items/2345678" }, "2345678");
  assert.equal(fromJson.url, "https://booth.pm/ja/items/2345678");
  const shop = detailFromItemJson({ id: 2345678, name: "見本", url: "https://shop.booth.pm/items/2345678" }, "2345678");
  assert.equal(shop.url, "https://shop.booth.pm/items/2345678");
  const otherId = detailFromItemJson({ id: 2345678, name: "見本", url: "https://booth.pm/ja/items/9999999" }, "2345678");
  assert.equal(otherId.url, "https://booth.pm/ja/items/2345678");
});

test("a downloadables link written in the seller's description is not a file of this product", () => {
  const html = `<!doctype html><body>
    <h2>架空の服</h2>
    <section class="shop__text">
      <h2>商品説明</h2>
      <p class="js-autolink">おまけはこちら <a href="https://booth.pm/downloadables/7777777">bonus.zip ダウンロード</a></p>
    </section>
    <div class="js-market-item-detail-description description">
      <p>別の配布 <a href="https://booth.pm/downloadables/7777778" download="other.zip">other.zip</a></p>
    </div>
    <ul class="variations">
      <li class="variation-item">
        <div class="variation-name">通常</div>
        <a title="outfit_body.unitypackage" href="https://booth.pm/downloadables/2336025">ダウンロード</a>
      </li>
    </ul>
  </body>`;
  const [product] = extractPage(parseHTML(html).document, "https://booth.pm/ja/items/424242");
  assert.deepEqual(product.downloads.map((file) => file.downloadableId), ["2336025"]);
  assert.equal(product.downloads[0].filename, "outfit_body.unitypackage");
  assert.match(product.descriptionSnippet, /おまけはこちら/, "the description itself is still read");
});
