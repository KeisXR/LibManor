import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { DOMParser } from "linkedom";

const require = createRequire(import.meta.url);
const { createWalker, createBoothGate, LOGIN_NOTICE, DETAIL_UNREADABLE, TRUNCATED_NOTICE, PURCHASES_TRUNCATED_NOTICE } = require("../extension/walker.js");
const realExtract = require("../extension/extract.js");
const policy = require("../extension/request-policy.js");
const shared = require("../extension/shared.js");

const LIBRARY = "https://accounts.booth.pm/library";
const GIFTS = "https://accounts.booth.pm/library/gifts";
const FREE = "https://accounts.booth.pm/library/free_downloads";
const product = (boothId, description = "説明".repeat(150)) => ({ boothId, title: `架空の服 ${boothId}`, url: `https://booth.pm/ja/items/${boothId}`, shop: "架空の工房", descriptionSnippet: description });

// BOOTH の応答の見本。pages[url] = { products, lastPage, status, landed, retryAfter }
function harness({ pages = {}, items = {}, orders = {}, app = {}, cancelAfter = Infinity, extractOverrides = {}, intervalMs = 1000 } = {}) {
  const requests = [];
  const appCalls = [];
  const progress = [];
  const sleeps = [];
  const served = new Map();
  let clock = 0;
  let reads = 0;
  const response = (url, entry) => ({
    ok: (entry.status ?? 200) === 200,
    status: entry.status ?? 200,
    url: entry.landed ?? url,
    headers: { get: (name) => (name.toLowerCase() === "retry-after" ? entry.retryAfter ?? null : null) },
    text: async () => `<html><body data-url="${url}">${entry.lastPage ? `<a href="?page=${entry.lastPage}">last</a>` : ""}</body></html>`,
    json: async () => entry.json ?? {},
  });
  const extract = {
    ...realExtract,
    extractPage: (doc, href) => structuredClone(served.get(href)?.products || []),
    ...extractOverrides,
  };
  const purchases = {
    orderList: (doc, href) => structuredClone(orders[href] || { orders: [], lastPage: 1 }),
    orderDetail: (doc, href) => structuredClone(orders[href] || null),
  };
  const walker = createWalker({
    fetch: async (url, options) => {
      requests.push({ url, credentials: options.credentials });
      reads += 1;
      const queue = pages[url] || items[url] || orders[url] || { status: 404 };
      const entry = Array.isArray(queue) ? queue.shift() : queue;
      served.set(entry.landed ?? url, entry);
      return response(url, entry);
    },
    DOMParser,
    extract,
    purchases,
    policy,
    shared,
    intervalMs,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    isCancelled: () => reads >= cancelAfter,
    progress: (info) => progress.push(info),
    app: async (path, body) => {
      appCalls.push({ path, body });
      const reply = app[path];
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(body) : reply || {};
    },
  });
  return { walker, requests, appCalls, progress, sleeps };
}

test("a full library walk reads every section page by page with the login and marks the list complete", async () => {
  const h = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [product("9001"), product("9002", "短い")], lastPage: 2 },
      [`${LIBRARY}?page=2`]: { products: [product("9003")] },
      [`${GIFTS}?page=1`]: { products: [] },
      [`${FREE}?page=1`]: { products: [product("9001"), product("9004")] },
    },
    items: {
      "https://booth.pm/ja/items/9002": { status: 403 },
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.complete, true);
  assert.equal(walked.error, undefined);
  assert.equal(walked.pages, 4);
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001", "9002", "9003", "9004"]);
  assert.deepEqual(h.requests.map((row) => row.url), [
    `${LIBRARY}?page=1`, `${LIBRARY}?page=2`, `${GIFTS}?page=1`, `${FREE}?page=1`,
  ]);
  assert.ok(h.requests.every((row) => row.credentials === "include"));
  assert.deepEqual(h.sleeps, [1000, 1000, 1000], "one request per interval, never in parallel");
  assert.equal(h.progress[0].line, "購入ライブラリ 1 ページ目");
  assert.ok(h.progress.some((row) => row.line === "購入ライブラリ 2 / 2 ページ" && row.total === 2));

  await h.walker.enrich(walked.products);
  const detailRequests = h.requests.slice(4);
  assert.deepEqual(detailRequests, [
    { url: "https://booth.pm/ja/items/9001.json", credentials: "omit" },
    { url: "https://booth.pm/ja/items/9002", credentials: "omit" },
    { url: "https://booth.pm/ja/items/9003.json", credentials: "omit" },
    { url: "https://booth.pm/ja/items/9004.json", credentials: "omit" },
  ], "a long description skips the page but still reads the category; a 403 page is not retried as JSON");
});

test("the category comes from the public JSON, because the page leaves its category and tag lists empty", async () => {
  const json = { id: 9001, name: "架空の服 9001", category: { id: 208, name: "3D衣装", parent: { name: "3Dモデル" } }, tags: [{ name: "VRChat" }], description: "導入" };
  const h = harness({
    items: {
      "https://booth.pm/ja/items/9001": { products: [] },
      "https://booth.pm/ja/items/9001.json": { json },
      "https://booth.pm/ja/items/9002.json": { json: { ...json, id: 9002, is_adult: true } },
    },
  });
  const short = { ...product("9001", "短い"), shop: "" };
  const known = { ...product("9003"), category: { name: "3D衣装" } };
  const adult = { ...product("9004"), isAdult: true };
  const adultByJson = product("9002");
  const products = [short, known, adult, adultByJson];
  await h.walker.enrich(products);
  assert.deepEqual(h.requests.map((row) => row.url), [
    "https://booth.pm/ja/items/9001",
    "https://booth.pm/ja/items/9001.json",
    "https://booth.pm/ja/items/9002.json",
  ], "a product that already has a category and an age-restricted product are not read again");
  assert.ok(h.requests.every((row) => row.credentials === "omit"));
  assert.deepEqual(short.category, { id: 208, name: "3D衣装", parent: { name: "3Dモデル" } });
  assert.deepEqual(short.tags, ["VRChat"]);
  assert.equal(adultByJson.category, undefined, "an age-restricted answer keeps no category");
  assert.equal(adultByJson.descriptionSnippet, "", "nor its description");
  assert.deepEqual(h.sleeps, [1000, 1000], "the JSON reads keep the same interval");
});

test("new purchases stop a list once a page ends with unchanged known products and keep added files and trailing new items", async () => {
  const unchanged = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [product("9005"), product("9001")], lastPage: 9 },
      [`${GIFTS}?page=1`]: { products: [product("9006")] },
      [`${FREE}?page=1`]: { products: [product("9002")] },
    },
  });
  const walked = await unchanged.walker.walkLibrary({ knownIds: new Set(["9001", "9002"]) });
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9005", "9006"]);
  assert.equal(walked.stopped, true);
  assert.equal(walked.complete, false);
  assert.equal(unchanged.requests.length, 3, "later pages of a stopped list are not read");

  // 2026-12-18 例 1: 既知 9001 に追加 ZIP があり、後ろに新規 9002 が並ぶページでは 9000 / 9001 / 9002 をすべて拾う。
  const withAddedAndTrailing = harness({
    pages: {
      [`${LIBRARY}?page=1`]: {
        products: [
          { ...product("9000"), downloads: [{ filename: "a.zip", downloadableId: "1000" }] },
          {
            ...product("9001"),
            downloads: [
              { filename: "old.zip", downloadableId: "1001" },
              { filename: "extra.zip", downloadableId: "1002" },
            ],
          },
          { ...product("9002"), downloads: [{ filename: "c.zip", downloadableId: "1003" }] },
        ],
        lastPage: 2,
      },
      [`${LIBRARY}?page=2`]: {
        products: [{ ...product("9003"), downloads: [{ filename: "done.zip", downloadableId: "1004" }] }],
        lastPage: 2,
      },
      [`${GIFTS}?page=1`]: { products: [] },
      [`${FREE}?page=1`]: { products: [] },
    },
  });
  const walked2 = await withAddedAndTrailing.walker.walkLibrary({
    knownIds: new Set(["9001", "9003"]),
    knownFiles: { "9001": ["id:1001"], "9003": ["id:1004"] },
  });
  assert.deepEqual(walked2.products.map((row) => row.boothId), ["9000", "9001", "9002"]);
  assert.equal(walked2.stopped, true);
  assert.equal(walked2.complete, false);
});

test("a redirect to the sign-in page stops the walk and keeps what was read", async () => {
  const h = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [product("9001")], lastPage: 3 },
      [`${LIBRARY}?page=2`]: { landed: "https://accounts.booth.pm/users/sign_in" },
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.error, LOGIN_NOTICE);
  assert.equal(walked.complete, false);
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001"]);
  assert.equal(h.requests.length, 2);
});

test("429 waits for Retry-After once, and a second refusal stops with what was read", async () => {
  const h = harness({
    pages: {
      [`${LIBRARY}?page=1`]: [{ status: 429, retryAfter: "2" }, { products: [product("9001")], lastPage: 2 }],
      [`${LIBRARY}?page=2`]: [{ status: 503 }, { status: 429, retryAfter: "1" }],
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.match(walked.error, /アクセス制限が続いている/);
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001"]);
  assert.ok(h.sleeps.reduce((sum, ms) => sum + ms, 0) >= 2000, "the requested wait is honoured");
  assert.ok(h.progress.some((row) => /2 秒待って一度だけ再試行/.test(row.line)));
  const long = harness({ pages: { [`${LIBRARY}?page=1`]: { status: 429, retryAfter: "120" } } });
  assert.match((await long.walker.walkLibrary()).error, /長い待機時間/);
  assert.equal(long.requests.length, 1);
});

test("cancel stops before the next request and returns the products already read", async () => {
  const h = harness({
    cancelAfter: 1,
    pages: {
      [`${LIBRARY}?page=1`]: { products: [product("9001")], lastPage: 5 },
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.cancelled, true);
  assert.equal(walked.error, "");
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001"]);
  assert.equal(h.requests.length, 1);
});

const ORDERS = "https://accounts.booth.pm/orders";
const order = (orderId) => ({ orderId, state: "confirmed", orderedAt: "2026-11-02T09:30:20+09:00", title: "見本" });
const detail = (orderId) => ({ orderId, state: "confirmed", items: [{ boothId: "123456", name: "見本" }] });

test("the purchase history stops at a page with nothing new once it was read to the end, then reads missing details", async () => {
  const h = harness({
    orders: {
      [ORDERS]: { orders: [order("90000003"), order("90000002")], lastPage: 5 },
      [`${ORDERS}?page=2`]: { orders: [order("90000001")] },
      [`${ORDERS}/90000003`]: detail("90000003"),
    },
    app: {
      "/purchases/list": (body) => ({ added: body.orders.length === 2 ? 1 : 0, removed: 0, news: body.orders.length === 2 }),
      "/purchases/pending": { ids: ["90000003"] },
      "/purchases/detail": { removed: false },
      "/purchases/finish": { ok: true },
    },
  });
  const result = await h.walker.walkPurchases({ complete: true });
  assert.equal(result.notice, "");
  assert.equal(result.pages, 2);
  assert.equal(result.added, 1);
  assert.equal(result.details, 1);
  assert.equal(result.listComplete, true);
  assert.deepEqual(h.requests.map((row) => row.url), [ORDERS, `${ORDERS}?page=2`, `${ORDERS}/90000003`]);
  assert.ok(h.requests.every((row) => row.credentials === "include"));
  assert.deepEqual(h.appCalls.map((row) => row.path), ["/purchases/list", "/purchases/list", "/purchases/pending", "/purchases/detail", "/purchases/finish"]);
  assert.equal(h.appCalls[0].body.href, ORDERS);
  assert.equal(typeof h.appCalls[0].body.walkId, "string");
  assert.ok(h.appCalls[0].body.walkId.length > 0);
  assert.equal(h.appCalls[3].body.href, `${ORDERS}/90000003`);
  assert.deepEqual(h.appCalls.at(-1).body, { listComplete: true, walkId: h.appCalls[0].body.walkId });
  assert.ok(h.progress.some((row) => row.line === "注文の詳細 1 / 1"));
});

test("the first purchase history read goes to the last page even without new orders", async () => {
  const h = harness({
    orders: {
      [ORDERS]: { orders: [order("90000002")], lastPage: 2 },
      [`${ORDERS}?page=2`]: { orders: [order("90000001")] },
    },
    app: { "/purchases/list": { added: 0, news: false }, "/purchases/pending": { ids: [] } },
  });
  const result = await h.walker.walkPurchases({ complete: false });
  assert.equal(result.pages, 2);
  assert.equal(result.listComplete, true);
});

test("a login page, a mismatched detail or a stopped app ends the purchase history with a reason", async () => {
  const login = harness({ orders: { [ORDERS]: { landed: "https://accounts.booth.pm/users/sign_in" } } });
  const stopped = await login.walker.walkPurchases();
  assert.equal(stopped.notice, LOGIN_NOTICE);
  assert.equal(stopped.pages, 0);
  assert.equal(login.appCalls.length, 0, "nothing read, nothing finished");

  const mismatch = harness({
    orders: { [ORDERS]: { orders: [order("90000003")] }, [`${ORDERS}/90000003`]: detail("90000009") },
    app: { "/purchases/list": { added: 1, news: true }, "/purchases/pending": { ids: ["90000003"] } },
  });
  const unreadable = await mismatch.walker.walkPurchases();
  assert.ok(unreadable.notice.startsWith(DETAIL_UNREADABLE));
  assert.equal(unreadable.skippedDetails, 1);
  assert.equal(unreadable.listComplete, true);
  assert.equal(mismatch.appCalls.at(-1).path, "/purchases/finish");
  assert.equal(mismatch.appCalls.at(-1).body.listComplete, true);
  assert.equal(mismatch.appCalls.at(-1).body.walkId, mismatch.appCalls[0].body.walkId);

  const offline = harness({
    orders: { [ORDERS]: { orders: [order("90000003")], lastPage: 2 } },
    app: { "/purchases/list": new Error("アプリに接続できなくなったため、ここまでで止めました") },
  });
  assert.match((await offline.walker.walkPurchases()).notice, /アプリに接続できなくなった/);
});

test("the order of a checkout is read once and only when the page matches", async () => {
  const h = harness({ orders: { [`${ORDERS}/90000003`]: detail("90000003") } });
  assert.deepEqual(await h.walker.readOrderDetail("90000003"), { href: `${ORDERS}/90000003`, detail: detail("90000003") });
  assert.equal(await h.walker.readOrderDetail("../1"), null);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.sleeps, []);
});

test("a library list longer than 200 pages is clamped, read up to page 200 and never reported complete", async () => {
  const pages = {};
  for (let page = 1; page <= 200; page += 1) pages[`${LIBRARY}?page=${page}`] = { products: page === 1 ? [product("9001")] : [] };
  pages[`${GIFTS}?page=1`] = { products: [] };
  pages[`${FREE}?page=1`] = { products: [] };
  // ページ送りは 210 ページ目まで見せるが、200 で丸めて「その先がある」と返す。
  const h = harness({
    pages,
    extractOverrides: {
      libraryLastPageInfo: (doc, href) => (href.startsWith(`${LIBRARY}?`) ? { lastPage: 200, truncated: true } : { lastPage: 1, truncated: false }),
      extractPage: (doc, href) => (href === `${LIBRARY}?page=1` ? [product("9001")] : href === `${LIBRARY}?page=2` ? [product("9002")] : []),
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.complete, false, "a clamped list is not a complete file list");
  assert.equal(walked.truncated, true);
  assert.equal(walked.notice, TRUNCATED_NOTICE);
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001", "9002"]);
  // 3 ページ目が空なので、そこで止まる。200 ページを超えて読むことはない。
  assert.ok(h.requests.every((row) => !/page=20[1-9]/.test(row.url)));
});

test("a sliding pager raises the last page on later pages too", async () => {
  const h = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [product("9001")], lastPage: 2 },
      [`${LIBRARY}?page=2`]: { products: [product("9002")], lastPage: 3 },
      [`${LIBRARY}?page=3`]: { products: [product("9003")], lastPage: 3 },
      [`${GIFTS}?page=1`]: { products: [] },
      [`${FREE}?page=1`]: { products: [] },
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.complete, true);
  assert.deepEqual(walked.products.map((row) => row.boothId), ["9001", "9002", "9003"]);
});

test("the same product in two lists is merged, not dropped, and a later gift does not mark a purchase", async () => {
  const bought = { ...product("9001"), downloads: [{ filename: "a.zip", sizeBytes: null, variation: "通常", downloadableId: "1" }], variations: [{ name: "通常", owned: true }] };
  const gifted = { ...product("9001"), receivedGift: true, downloads: [{ filename: "b.zip", sizeBytes: null, variation: "Quest", downloadableId: "2" }], variations: [{ name: "Quest", owned: true }] };
  const h = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [bought] },
      [`${GIFTS}?page=1`]: { products: [gifted] },
      [`${FREE}?page=1`]: { products: [] },
    },
  });
  const walked = await h.walker.walkLibrary();
  assert.equal(walked.products.length, 1);
  assert.deepEqual(walked.products[0].downloads.map((row) => row.downloadableId), ["1", "2"]);
  assert.deepEqual(walked.products[0].variations.map((row) => row.name), ["通常", "Quest"]);
  assert.equal(walked.products[0].receivedGift, undefined);
});

test("reading the purchase history from the start ignores the earlier complete mark", async () => {
  const orders = {
    [ORDERS]: { orders: [order("90000003")], lastPage: 3 },
    [`${ORDERS}?page=2`]: { orders: [order("90000002")] },
    [`${ORDERS}?page=3`]: { orders: [order("90000001")] },
  };
  const app = { "/purchases/list": { added: 0, news: false }, "/purchases/pending": { ids: [] } };
  const quick = harness({ orders, app });
  assert.equal((await quick.walker.walkPurchases({ complete: true })).pages, 1, "an ordinary read stops at a page with nothing new");
  const full = harness({ orders, app });
  const result = await full.walker.walkPurchases({ complete: true, forceFull: true });
  assert.equal(result.pages, 3);
  assert.equal(result.listComplete, true);
});

test("a purchase history longer than 200 pages is clamped and only incomplete when stopped at 200", async () => {
  const orders = {};
  for (let page = 1; page <= 200; page += 1) {
    const url = page === 1 ? ORDERS : `${ORDERS}?page=${page}`;
    orders[url] = { orders: [order(String(90000000 + page))], lastPage: 200, truncated: true };
  }
  const h = harness({
    orders,
    app: { "/purchases/list": { added: 1, news: true }, "/purchases/pending": { ids: [] } },
  });
  const result = await h.walker.walkPurchases();
  assert.equal(result.pages, 200);
  assert.equal(result.truncated, true);
  assert.equal(result.listComplete, false);
  assert.match(result.notice, /200 ページ/);
  assert.ok(result.notice.includes(PURCHASES_TRUNCATED_NOTICE));
  assert.equal(h.appCalls.at(-1).path, "/purchases/finish");
  assert.equal(h.appCalls.at(-1).body.listComplete, false);
  assert.equal(h.appCalls.at(-1).body.walkId, h.appCalls[0].body.walkId);

  // 200 ページ超の履歴でも、既読分で止まれた差分読み込みなら listComplete は true を保つ。
  const quick = harness({
    orders: { [ORDERS]: { orders: [order("90000003")], lastPage: 200, truncated: true } },
    app: { "/purchases/list": { added: 0, news: false }, "/purchases/pending": { ids: [] } },
  });
  const incremental = await quick.walker.walkPurchases({ complete: true });
  assert.equal(incremental.pages, 1);
  assert.equal(incremental.listComplete, true);
});

test("missing list container or 3 consecutive unreadable details stop the purchase walk", async () => {
  const noContainer = harness({
    orders: { [ORDERS]: { orders: [], lastPage: 1, hasContainer: false } },
  });
  const listStopped = await noContainer.walker.walkPurchases();
  assert.match(listStopped.notice, /購入履歴の一覧を読めませんでした/);
  assert.equal(listStopped.listComplete, false);
  assert.equal(noContainer.appCalls.length, 0);

  const threeSkips = harness({
    orders: {
      [ORDERS]: { orders: [order("90000001")] },
      [`${ORDERS}/90000001`]: detail("90000009"),
      [`${ORDERS}/90000002`]: { orderId: "" },
      [`${ORDERS}/90000003`]: detail("90000008"),
      [`${ORDERS}/90000004`]: detail("90000004"),
    },
    app: {
      "/purchases/list": { added: 1, news: true },
      "/purchases/pending": { ids: ["90000001", "90000002", "90000003", "90000004"] },
      "/purchases/detail": { removed: false },
    },
  });
  const stopped = await threeSkips.walker.walkPurchases();
  assert.equal(stopped.details, 0);
  assert.equal(stopped.skippedDetails, 3);
  assert.ok(stopped.notice.startsWith(DETAIL_UNREADABLE));
  assert.match(stopped.notice, /3 件続けて読めなかったため止めました/);
  assert.equal(threeSkips.appCalls.filter((row) => row.path === "/purchases/detail").length, 0);
});

test("one unreadable order detail is skipped and the rest are still read", async () => {
  const h = harness({
    orders: {
      [ORDERS]: { orders: [order("90000003")] },
      [`${ORDERS}/90000001`]: detail("90000001"),
      [`${ORDERS}/90000002`]: detail("90000009"),
      [`${ORDERS}/90000003`]: detail("90000003"),
    },
    app: {
      "/purchases/list": { added: 1, news: true },
      "/purchases/pending": { ids: ["90000001", "90000002", "90000003"] },
      "/purchases/detail": { removed: false },
    },
  });
  const result = await h.walker.walkPurchases();
  assert.equal(result.details, 2);
  assert.equal(result.skippedDetails, 1);
  assert.match(result.notice, /1 件/);
  assert.deepEqual(h.appCalls.filter((row) => row.path === "/purchases/detail").map((row) => row.body.detail.orderId), ["90000001", "90000003"]);
  // ログイン切れは 1 件だけの失敗ではないので、そこで止める。
  const login = harness({
    orders: {
      [ORDERS]: { orders: [order("90000003")] },
      [`${ORDERS}/90000001`]: { landed: "https://accounts.booth.pm/users/sign_in" },
      [`${ORDERS}/90000003`]: detail("90000003"),
    },
    app: { "/purchases/list": { added: 1, news: true }, "/purchases/pending": { ids: ["90000001", "90000003"] } },
  });
  const stopped = await login.walker.walkPurchases();
  assert.equal(stopped.notice, LOGIN_NOTICE);
  assert.equal(stopped.details, 0);
});

// offscreen.js を見本の chrome で動かす。止まった一覧のあとに説明の補完で BOOTH へ読みに行かない。
async function offscreenRun(walked) {
  const reports = [];
  let enriched = 0;
  let listener;
  const context = createContext({
    URL,
    Blob,
    setTimeout,
    DOMParser,
    fetch: async () => { throw new Error("no network in this test"); },
    chrome: {
      runtime: {
        id: "ext",
        onMessage: { addListener: (fn) => { listener = fn; } },
        sendMessage: async (message) => { reports.push(message); },
      },
    },
  });
  context.globalThis = context;
  runInContext(readFileSync("extension/shared.js", "utf8"), context);
  context.VrcLibManWalker = {
    createWalker: () => ({
      walkLibrary: async () => walked,
      enrich: async () => { enriched += 1; },
    }),
  };
  runInContext(readFileSync("extension/offscreen.js", "utf8"), context);
  listener({ target: "offscreen", type: "walk", job: { id: "j", kind: "library" } }, { id: "ext" }, () => {});
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  return { reports, enriched };
}

test("after the walk stops on 429 / 503, a lost login or a network error, no description is fetched", async () => {
  const stopped = await offscreenRun({ products: [product("9001", "短い")], pages: 1, complete: false, stopped: false, error: "BOOTH のアクセス制限が続いているため、ここまでで止めました" });
  assert.equal(stopped.enriched, 0);
  const result = stopped.reports.find((row) => row.type === "walk-result");
  assert.match(result.error, /アクセス制限/);
  assert.equal(result.products.length, 1, "what was read is still sent");
  const fine = await offscreenRun({ products: [product("9001", "短い")], pages: 1, complete: true, stopped: false });
  assert.equal(fine.enriched, 1);
  const clamped = await offscreenRun({ products: [product("9001")], pages: 200, complete: false, stopped: false, notice: TRUNCATED_NOTICE });
  assert.equal(clamped.enriched, 1, "a clamped list is not an error");
  assert.equal(clamped.reports.find((row) => row.type === "walk-result").notice, TRUNCATED_NOTICE);
});

test("extension purchase walk resumes page-2 unfinished detail on the next run when complete is held false", async () => {
  const seen = new Set();
  const detailed = new Set();
  let failDetail2 = true;
  let lastWalkOrders = new Set();

  const stateComplete = () => {
    for (const id of lastWalkOrders) {
      if (!detailed.has(id)) return false;
    }
    return seen.size > 0;
  };

  const runOnce = async () => {
    const walkOrders = new Set();
    const h = harness({
      orders: {
        [ORDERS]: { orders: [order("90000002")], lastPage: 2 },
        [`${ORDERS}?page=2`]: { orders: [order("90000001")] },
        [`${ORDERS}/90000002`]: detail("90000002"),
        [`${ORDERS}/90000001`]: failDetail2 ? detail("99999999") : detail("90000001"),
      },
      app: {
        "/purchases/list": (body) => {
          let added = 0;
          for (const row of body.orders) {
            walkOrders.add(row.orderId);
            if (!seen.has(row.orderId)) {
              seen.add(row.orderId);
              added += 1;
            }
          }
          return { added, removed: 0, news: added > 0 };
        },
        "/purchases/pending": () => ({
          ids: [...walkOrders].filter((id) => !detailed.has(id)),
        }),
        "/purchases/detail": (body) => {
          detailed.add(body.detail.orderId);
          return { removed: false };
        },
        "/purchases/finish": () => {
          lastWalkOrders = walkOrders;
          return { ok: true };
        },
      },
    });
    return h.walker.walkPurchases({ complete: stateComplete() });
  };

  const first = await runOnce();
  assert.equal(first.pages, 2);
  assert.equal(first.details, 1);
  assert.equal(first.skippedDetails, 1);
  assert.ok(first.notice.startsWith(DETAIL_UNREADABLE));
  assert.equal(stateComplete(), false, "unfinished page-2 detail keeps complete=false");

  failDetail2 = false;
  const second = await runOnce();
  assert.equal(second.pages, 2, "second run must not early-stop on page 1 while page 2 has an unfinished detail");
  assert.equal(second.details, 1, "second run recovers the missing page-2 order detail");
  assert.equal(second.notice, "");
  assert.equal(stateComplete(), true);
});

test("walkPurchases sends walkId to /purchases/pending and walkLibrary marks complete=false on empty page 2+", async () => {
  const h = harness({
    orders: {
      [ORDERS]: { orders: [order("90000010")], lastPage: 1 },
      [`${ORDERS}/90000010`]: detail("90000010"),
    },
    app: {
      "/purchases/list": { added: 1, removed: 0, news: true },
      "/purchases/pending": { ids: ["90000010"] },
      "/purchases/detail": { removed: false },
      "/purchases/finish": { ok: true },
    },
  });
  await h.walker.walkPurchases({ complete: false });
  const listCall = h.appCalls.find((row) => row.path === "/purchases/list");
  const pendingCall = h.appCalls.find((row) => row.path === "/purchases/pending");
  assert.ok(listCall.body.walkId);
  assert.deepEqual(pendingCall.body, { walkId: listCall.body.walkId });

  // Unexpected empty page 2 on a full library walk must hold complete = false.
  const gap = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [{ boothId: "7001", title: "商品1" }], lastPage: 2 },
      [`${LIBRARY}?page=2`]: { products: [], lastPage: 2 },
      [`${GIFTS}?page=1`]: { products: [], lastPage: 1 },
      [`${FREE}?page=1`]: { products: [], lastPage: 1 },
    },
  });
  const walked = await gap.walker.walkLibrary();
  assert.equal(walked.stopped, false);
  assert.equal(walked.complete, false, "unexpected empty page 2+ must not mark extension full walk complete");
  assert.equal(walked.incompleteGap, true);
});

test("walkLibrary handles empty page 1 with lastPage=2, page=2 bounce-back, and dynamic page 3 discovery", async () => {
  // 1. Page 1 empty with lastPage=2 and item on page 2 -> visits page 2, marks incompleteGap=true & complete=false.
  const emptyFirst = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [], lastPage: 2 },
      [`${LIBRARY}?page=2`]: { products: [{ boothId: "7102", title: "2頁の商品" }], lastPage: 2 },
      [`${GIFTS}?page=1`]: { products: [{ boothId: "7103", title: "ギフト" }], lastPage: 1 },
      [`${FREE}?page=1`]: { products: [], lastPage: 1 },
    },
  });
  const res1 = await emptyFirst.walker.walkLibrary();
  assert.equal(res1.stopped, false);
  assert.equal(res1.complete, false);
  assert.equal(res1.incompleteGap, true);
  assert.deepEqual(res1.products.map((p) => p.boothId), ["7102", "7103"]);

  // 2. Page 2 redirects/bounces back to page 1 URL -> incompleteGap=true & complete=false.
  const bounce = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [{ boothId: "7201", title: "1頁の商品" }], lastPage: 2 },
      [`${LIBRARY}?page=2`]: {
        landed: `${LIBRARY}?page=1`,
        products: [{ boothId: "7201", title: "1頁の商品" }],
        lastPage: 2,
      },
      [`${GIFTS}?page=1`]: { products: [], lastPage: 1 },
      [`${FREE}?page=1`]: { products: [], lastPage: 1 },
    },
  });
  const res2 = await bounce.walker.walkLibrary();
  assert.equal(res2.stopped, false);
  assert.equal(res2.complete, false);
  assert.equal(res2.incompleteGap, true);

  // 3. Page 2 discovers page 3 -> walks page 3 and completes cleanly.
  const grow = harness({
    pages: {
      [`${LIBRARY}?page=1`]: { products: [{ boothId: "7301", title: "1頁" }], lastPage: 2 },
      [`${LIBRARY}?page=2`]: { products: [{ boothId: "7302", title: "2頁" }], lastPage: 3 },
      [`${LIBRARY}?page=3`]: { products: [{ boothId: "7303", title: "3頁" }], lastPage: 3 },
      [`${GIFTS}?page=1`]: { products: [], lastPage: 1 },
      [`${FREE}?page=1`]: { products: [], lastPage: 1 },
    },
  });
  const res3 = await grow.walker.walkLibrary();
  assert.equal(res3.stopped, false);
  assert.equal(res3.complete, true);
  assert.equal(res3.incompleteGap, false);
  assert.deepEqual(res3.products.map((p) => p.boothId), ["7301", "7302", "7303"]);
});

test("review #1: sharedBoothGate serializes concurrent walkers and propagates 429/503 stop across them", async () => {
  let clock = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gate = createBoothGate({
    policy,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  const makeWalker = (responder) => createWalker({
    fetch: async (url) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return responder(url);
      } finally {
        inFlight -= 1;
      }
    },
    DOMParser,
    extract: { ...realExtract, extractPage: () => [product("1111")] },
    purchases: { orderList: () => ({ orders: [], lastPage: 1 }), orderDetail: () => ({ orderId: "123456" }) },
    policy,
    shared,
    boothGate: gate,
    intervalMs: 1000,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    isCancelled: () => false,
    progress: () => {},
    app: async () => ({}),
  });

  let hits = 0;
  const w1 = makeWalker(() => {
    hits += 1;
    // 2 回連続 429 で停止させる
    return {
      ok: false,
      status: 429,
      url: `${LIBRARY}?page=1`,
      headers: { get: (n) => (n.toLowerCase() === "retry-after" ? "2" : null) },
      text: async () => "<html></html>",
    };
  });
  const w2 = makeWalker((url) => {
    hits += 1;
    return {
      ok: true,
      status: 200,
      url,
      headers: { get: () => null },
      text: async () => "<html></html>",
    };
  });

  const [r1, r2] = await Promise.all([
    w1.fetchPurchasedFiles({ boothIds: ["1111"], maxPages: 1 }),
    w2.fetchPurchasedFiles({ boothIds: ["1111"], maxPages: 1 }),
  ]);
  assert.equal(maxInFlight, 1, "shared gate must never issue parallel BOOTH requests");
  assert.match(r1.error, /アクセス制限/);
  assert.match(r2.error, /アクセス制限/, "second walker respects the shared 429/503 stop without bypassing");
  assert.equal(hits, 2, "w2 does not fire another BOOTH request while stopped");
});

test("walker enforces 1000ms (normal) and 750ms (fast), normalizing legacy 500ms/250ms to 1000ms", async () => {
  for (const [configured, expected] of [[1000, 1000], [750, 750], [500, 1000], [250, 1000], ["invalid", 1000]]) {
    const h = harness({
      intervalMs: configured,
      pages: {
        [`${LIBRARY}?page=1`]: { products: [product("9101")], lastPage: 2 },
        [`${LIBRARY}?page=2`]: { products: [product("9102")] },
        [`${GIFTS}?page=1`]: { products: [] },
        [`${FREE}?page=1`]: { products: [] },
      },
    });
    const walked = await h.walker.walkLibrary();
    assert.equal(walked.complete, true);
    assert.deepEqual(h.sleeps, [expected, expected, expected], `library walk interval for ${configured}`);

    const hp = harness({
      intervalMs: configured,
      orders: {
        [shared.ORDERS_URL]: { orders: [{ orderId: "100001", state: "confirmed" }], lastPage: 2 },
        [`${shared.ORDERS_URL}?page=2`]: { orders: [], lastPage: 2 },
        [`${shared.ORDERS_URL}/100001`]: { orderId: "100001", state: "confirmed", items: [] },
      },
      app: {
        "/purchases/list": { added: 1, removed: 0, news: true },
        "/purchases/pending": { ids: ["100001"] },
        "/purchases/detail": { removed: false },
        "/purchases/finish": { ok: true },
      },
    });
    const purchased = await hp.walker.walkPurchases();
    assert.equal(purchased.details, 1);
    assert.deepEqual(hp.sleeps, [expected, expected], `purchase walk interval for ${configured}`);
  }
});
