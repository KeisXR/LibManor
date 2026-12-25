// 本人が開いた購入完了ページ・購入履歴・注文詳細のページだけを読み、サービスワーカーへ渡す。
// ページの移動はしない。購入完了ページは購入完了の見出しと注文番号が一致したときの専用データだけを読む。
// ポップアップ・サイドパネルの「この購入を登録」「この注文だけを送る」には、同じ読み取りの結果を返す。
(function () {
  const href = location.href;
  let url;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return;
  const send = (message) => chrome.runtime.sendMessage(message).catch(() => {});
  const path = url.pathname.replace(/\/+$/, "");
  // 末尾の / を除いた URL。購入完了ページの読み取り（auto-register.js）は / で終わらない形だけを受ける。
  const plain = new URL(href);
  plain.pathname = path || "/";
  const checkoutId = url.hostname === "checkout.booth.pm" ? /^\/orders\/(\d{4,12})$/.exec(path)?.[1] || "" : "";
  const detailId = url.hostname === "accounts.booth.pm" ? /^\/orders\/(\d{4,12})$/.exec(path)?.[1] || "" : "";

  function readCheckout() {
    const auto = globalThis.VrcLibManAuto;
    if (!checkoutId || !auto) return [];
    return auto.checkout(document, plain.href);
  }

  function readDetail() {
    const purchases = globalThis.VrcLibManPurchases;
    if (!detailId || !purchases) return null;
    return purchases.orderDetail(document, href);
  }

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type === "manual-checkout") {
      if (!checkoutId) return undefined;
      respond({ href, orderId: checkoutId, products: readCheckout() });
      return undefined;
    }
    if (message?.type === "manual-order-detail") {
      if (!detailId) return undefined;
      respond({ href, detail: readDetail() });
      return undefined;
    }
    return undefined;
  });

  // 手動の応答は上で登録し、自動登録が有効になるまでは注文の DOM を解析しない。
  send({ type: "page-state" }).then((state) => {
    if (state?.paired && state.autoPurchase === true && location.href === href) registerPage();
  }).catch(() => {});

  function registerPage() {
    if (url.hostname === "checkout.booth.pm") {
      const products = readCheckout();
      if (products.length) send({ type: "checkout", href, orderId: checkoutId, products });
      return;
    }
    const purchases = globalThis.VrcLibManPurchases;
    if (url.hostname !== "accounts.booth.pm" || !purchases) return;
    if (path === "/orders") {
      const listed = purchases.orderList(document, href);
      if (listed.orders.length) send({ type: "orders-page", kind: "list", href, orders: listed.orders });
    } else if (detailId) {
      const detail = readDetail();
      if (detail) send({ type: "orders-page", kind: "detail", href, detail });
    }
  }
})();
