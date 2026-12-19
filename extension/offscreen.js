// サービスワーカーには DOM が無いので、BOOTH のページを読む長い処理はこの見えない文書で動かす。
// ポップアップを閉じても続く。進み具合と結果はサービスワーカーへ送り、保存と送信はあちらが受け持つ。
const shared = globalThis.VrcLibManShared;
let active = null;
let sharedBoothGate = null;

function getSharedBoothGate(intervalMs) {
  if (!sharedBoothGate && typeof globalThis.VrcLibManWalker?.createBoothGate === "function") {
    sharedBoothGate = globalThis.VrcLibManWalker.createBoothGate({
      policy: globalThis.VrcLibManRequestPolicy,
      intervalMs,
    });
  }
  return sharedBoothGate;
}

function report(message) {
  return chrome.runtime.sendMessage({ source: "offscreen", ...message }).catch(() => {});
}

// アプリへの送信はサービスワーカーに頼む（walk-app）。この文書は接続鍵もペアリングコードも持たない。
// 受信口が本物かの確かめ（/extension/hello）と鍵の扱いは background.js の appRequest が行う。
function appRequester(id) {
  return async (path, body) => {
    let answer;
    try {
      answer = await chrome.runtime.sendMessage({ source: "offscreen", type: "walk-app", id, path, body });
    } catch {
      throw new Error("アプリに接続できなくなったため、ここまでで止めました");
    }
    if (!answer?.ok) throw new Error(answer?.error || "アプリが受け付けませんでした");
    return answer.data;
  };
}

function walkerFor(job, state) {
  const boothGate = getSharedBoothGate(job.intervalMs);
  return globalThis.VrcLibManWalker.createWalker({
    fetch: (url, options) => fetch(url, options),
    DOMParser,
    extract: globalThis.VrcLibManExtract,
    purchases: globalThis.VrcLibManPurchases,
    policy: globalThis.VrcLibManRequestPolicy,
    shared,
    intervalMs: job.intervalMs,
    ...(boothGate ? { boothGate } : {}),
    isCancelled: () => state.cancelled,
    progress: (info) => report({ type: "walk-progress", id: job.id, ...info }),
    app: job.app ? appRequester(job.id) : undefined,
  });
}

async function run(job) {
  const state = { id: job.id, cancelled: false };
  active = state;
  const walker = walkerFor(job, state);
  try {
    if (job.kind === "purchases" || job.kind === "purchases-full") {
      const result = await walker.walkPurchases({ complete: job.complete === true, forceFull: job.kind === "purchases-full" });
      await report({ type: "walk-result", id: job.id, kind: job.kind, purchases: result });
      return;
    }
    let products = Array.isArray(job.products) ? job.products : [];
    let pages = 0;
    let complete = false;
    let stopped = false;
    let error = "";
    let wasCancelled = false;
    let notice = "";
    if (job.kind === "library" || job.kind === "library-new") {
      const known = job.kind === "library-new" ? new Set((job.knownIds || []).map(String)) : null;
      const knownFiles = job.kind === "library-new" && job.knownFiles && typeof job.knownFiles === "object" ? job.knownFiles : null;
      const walked = await walker.walkLibrary({ knownIds: known, knownFiles });
      products = walked.products;
      pages = walked.pages;
      complete = walked.complete;
      stopped = walked.stopped;
      error = walked.error || "";
      wasCancelled = Boolean(walked.cancelled);
      notice = walked.notice || "";
    }
    // 429 / 503、ログイン切れ、通信の失敗で止まったときは、説明の補完でも BOOTH へ読みに行かない。
    if (products.length > 0 && !wasCancelled && !error) {
      try {
        await walker.enrich(products);
      } catch (enrichError) {
        if (enrichError.cancelled) wasCancelled = true;
        else error = error || enrichError.message;
      }
    }
    await report({ type: "walk-result", id: job.id, kind: job.kind, products, pages, complete: complete && !error && !wasCancelled, stopped, error, notice, cancelled: wasCancelled });
  } catch (error) {
    await report({ type: "walk-result", id: job.id, kind: job.kind, products: [], error: error.message || String(error) });
  } finally {
    if (active === state) active = null;
  }
}

// 指示はこの拡張のサービスワーカー（background.js）からだけ受ける。BOOTH のページで動くスクリプトも
// 同じ拡張 ID で送れるので、タブから来たものと、拡張の外の URL から来たものは断る。
function fromWorker(sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
  if (sender.url === undefined) return true;
  return typeof sender.url === "string" && sender.url.startsWith(`${location.origin}/`);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== "offscreen" || !fromWorker(sender)) return undefined;
  if (message.type === "walk") {
    if (active) {
      respond({ error: "ほかの読み込みを実行中です" });
      return undefined;
    }
    run(message.job);
    respond({ ok: true });
  } else if (message.type === "walk-cancel") {
    if (active && active.id === message.id) active.cancelled = true;
    respond({ ok: Boolean(active) });
  } else if (message.type === "status") {
    respond({ active: active ? active.id : null });
  } else if (message.type === "order-detail") {
    const state = { cancelled: false };
    walkerFor({ id: "order", intervalMs: message.intervalMs }, state)
      .readOrderDetail(message.orderId)
      .then((value) => respond({ value }), (error) => respond({ error: error.message }));
    return true;
  } else if (message.type === "fetch-purchased-files") {
    const state = { cancelled: false };
    walkerFor({ id: message.id || "purchased-files", intervalMs: message.intervalMs }, state)
      .fetchPurchasedFiles({
        boothIds: message.boothIds,
        maxPages: message.maxPages,
        intervalMs: message.intervalMs,
      })
      .then((value) => respond({ value }), (error) => respond({ error: error.message || String(error) }));
    return true;
  } else if (message.type === "blob-url") {
    const url = URL.createObjectURL(new Blob([message.json], { type: "application/json" }));
    setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
    respond({ url });
  }
  return undefined;
});
