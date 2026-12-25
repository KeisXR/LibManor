import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';
import { parseHTML } from 'linkedom';
const require = createRequire(import.meta.url);
const { checkout, chooseDownload } = require('../extension/auto-register.js');
const href = 'https://checkout.booth.pm/orders/123456?uuid=example';
function page(items, { event = 'purchased', title = 'ご注文が完了しました', order = '123456' } = {}) {
  return parseHTML(`<html><head><meta name="xrcloud:event" content="${event}"></head><body>
    <h2 class="page-header__title">${title}</h2><div data-tracking="order" data-order-id="${order}"></div>
    ${items}<aside><a href="https://booth.pm/ja/items/999999">おすすめ商品</a></aside></body></html>`).document;
}
const item = (id, name = '見本の衣装') => `<div data-tracking="item" data-product-id="${id}" data-product-name="${name}" data-product-variant="456789"></div>`;
test('confirmed checkout extracts its own product, excluding recommendations', () => {
  const result = checkout(page(item('123456')), href);
  assert.equal(result.length, 1); assert.equal(result[0].boothId, '123456');
});
test('multiple purchased items and variations deduplicate by product', () => {
  const result = checkout(page(item('123456') + item('234567', '見本の髪') + item('123456')), href);
  assert.deepEqual(result.map(p => p.boothId), ['123456', '234567']);
});
test('pending payment, a mismatched order, missing metadata and other origins do not register', () => {
  for (const options of [{event:'pending'}, {title:'お支払い待ち'}, {order:'111111'}]) assert.deepEqual(checkout(page(item('123456'), options), href), []);
  assert.deepEqual(checkout(page(''), href), []);
  for (const url of ['http://checkout.booth.pm/orders/123456','https://booth.pm/orders/123456','https://checkout.booth.pm.evil.test/orders/123456','https://checkout.booth.pm/orders/123456/other']) assert.deepEqual(checkout(page(item('123456')), url), []);
});
test('invalid records are rejected', () => {
  assert.deepEqual(checkout(page(item('../1234') + item('1234', '')), href), []);
});
test('download requires a unique exact downloadable id; names and recommendations are insufficient', () => {
  const product = {boothId:'123456', downloads:[{downloadableId:'555555',filename:'sample.zip',variation:'通常'}]};
  assert.equal(chooseDownload([product], '555555').variation, '通常');
  assert.equal(chooseDownload([product], '666666'), null);
  assert.equal(chooseDownload([product, product], '555555'), null);
  assert.equal(chooseDownload([product], '../555555'), null);
});

// orders-page.js をページの見本で動かす。auto-register.js と purchase-extract.js は本物を読む。
function ordersPage(url, document, state = { paired: true, autoPurchase: true }) {
  const sent = [];
  let listener;
  const context = createContext({
    URL, document, location: { href: url },
    chrome: { runtime: { sendMessage: async (message) => { if (message.type === "page-state") return state; sent.push(message); }, onMessage: { addListener: (fn) => { listener = fn; } } } },
  });
  context.globalThis = context;
  for (const file of ['auto-register.js', 'purchase-extract.js', 'orders-page.js']) runInContext(readFileSync(`extension/${file}`, 'utf8'), context, { filename: file });
  const ask = (type) => { let reply; listener({ type }, {}, (value) => { reply = value; }); return reply; };
  return { sent, ask };
}

test('a checkout URL ending in a slash is still read, and the popup can ask for it by hand', async () => {
  const url = 'https://checkout.booth.pm/orders/123456/';
  const run = ordersPage(url, page(item('123456')));
  await new Promise(setImmediate);
  assert.equal(run.sent.length, 1);
  assert.equal(run.sent[0].type, 'checkout');
  assert.equal(run.sent[0].orderId, '123456');
  assert.deepEqual([...run.sent[0].products].map((p) => p.boothId), ['123456']);
  const manual = run.ask('manual-checkout');
  assert.equal(manual.href, url);
  assert.equal(manual.orderId, '123456');
  assert.deepEqual([...manual.products].map((p) => p.boothId), ['123456']);
  assert.equal(run.ask('manual-order-detail'), undefined, 'a checkout page does not answer as an order detail');
  // 購入完了でないページは、手で頼んでも商品を返さない。
  assert.equal(ordersPage(url, page(item('123456'), { event: 'pending' })).ask('manual-checkout').products.length, 0);
});

test('an order detail page answers the single-order request with its own detail only', () => {
  const html = `<html><body><div class="manage-page-body"><div class="sheet"><div><span class="badge order-state completed">発送完了</span></div>
    <div class="l-row"><div>注文日時</div><div>2026/09/13 08:26:39</div><div>注文番号</div><div>87614554</div><div>お支払方法</div><div>見本の支払方法</div></div></div>
    <div class="l-order-detail-by-shop"><div class="sheet"><a href="https://sample.booth.pm/items/1234567">見本の衣装</a><div>¥ 2,000</div></div></div></div></body></html>`;
  const url = 'https://accounts.booth.pm/orders/87614554/';
  const run = ordersPage(url, parseHTML(html).document);
  const reply = run.ask('manual-order-detail');
  assert.equal(reply.href, url);
  assert.equal(reply.detail.orderId, '87614554');
  assert.deepEqual([...reply.detail.items].map((row) => row.boothId), ['1234567']);
  assert.equal(JSON.stringify(reply).includes('見本の支払方法'), false);
  assert.equal(run.ask('manual-checkout'), undefined);
});

test('without pairing and opt-in, the checkout DOM is not inspected automatically', async () => {
  for (const state of [{paired:true}, {paired:false, autoPurchase:true}, {paired:true, autoPurchase:false}]) {
    let reads = 0;
    const doc = new Proxy({}, {get() { reads++; throw Error("unexpected read"); }});
    const run = ordersPage('https://checkout.booth.pm/orders/123456', doc, state);
    await new Promise(setImmediate);
    assert.equal(reads, 0);
    assert.deepEqual(run.sent, []);
  }
});
