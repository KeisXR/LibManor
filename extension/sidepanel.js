// サイドパネル。「ライブラリ」は開いているページのカードと、アバターとジャンルで並べた登録済みの商品。
// 「記録」は取得したファイル、アプリへの未送信、最近の取り込み。読み込みの進み具合はどちらにも出す。
const shared = globalThis.VrcLibManShared;
const vault = globalThis.VrcLibManStorage;
const companion = globalThis.VrcLibManCompanion;
const ui = globalThis.VrcLibManUi;
const cards = globalThis.VrcLibManPageCards;
const { h } = ui;
const cardSlot = document.querySelector("#cards");
const librarySlot = document.querySelector("#panel-library");
const logSlot = document.querySelector("#panel-log");
const linkChip = document.querySelector("#link-chip");
const footer = document.querySelector("#footer");
const routeInput = document.querySelector("#route-downloads");
const routeStatus = document.querySelector("#route-status");
const viewButtons = { library: document.querySelector("#view-library"), log: document.querySelector("#view-log") };
document.querySelector("#open-settings").replaceChildren(ui.icon("settings"));
document.querySelector("#open-settings").addEventListener("click", () => chrome.runtime.openOptionsPage());

const ROUTE_HINT = "下の「ダウンロードを自動整理」をオンにすると、ここから取得できます。";
const LIBRARY_STALE_MS = 60 * 1000;

const state = {
  stored: {
    ...shared.DEFAULTS,
    pendingDeliveries: [],
    downloadIntents: [],
    downloadLog: [],
    importHistory: [],
    deliveryError: "",
    panelScope: "",
    panelOwnedOnly: false,
    panelCompatibleOnly: false,
    extensionUpdate: null,
  },
  job: null,
  connection: undefined,
  progress: new Map(),
  note: "",
  downloadNote: "",
  view: "library",
  // 開いているページ。ポップアップと同じカード（pagecards.js）に渡す。
  tab: null,
  kind: "other",
  pageKey: "",
  products: null,
  pageStale: false,
  statuses: new Map(),
  detail: null,
  busy: false,
  message: "",
  tone: "",
  filesMessage: "",
  filesTone: "",
  filesMessageId: "",
  busyDownloads: new Set(),
  startedDownloads: new Set(),
  openingFileId: "",
  pairingDraft: null,
  routeMessage: "",
  routeTone: "",
};
let poller = null;
let pageGeneration = 0;
let libraryTimer = null;
let routeTimer = null;

function clearRouteTimer() {
  if (routeTimer !== null && typeof clearTimeout === "function") clearTimeout(routeTimer);
  routeTimer = null;
}

function send(message) {
  return chrome.runtime.sendMessage(message).catch((error) => ({ error: error.message || String(error) }));
}

function link() {
  return shared.connectionState(state.connection === undefined ? undefined : state.connection?.status ?? null, shared.isPaired(state.stored));
}

function running() {
  return state.job?.state === "running";
}

function say(text, tone = "", target = "item") {
  const isFiles = target === "files" || target?.target === "files";
  if (isFiles) {
    state.filesMessage = text || "";
    state.filesTone = tone;
    state.filesMessageId = target?.fileId ? String(target.fileId) : "";
    state.message = "";
    state.tone = "";
  } else {
    state.message = text || "";
    state.tone = tone;
    state.filesMessage = "";
    state.filesTone = "";
    state.filesMessageId = "";
  }
  render();
}

function setDownloadState(id, mode) {
  const key = String(id);
  if (mode === "busy") state.busyDownloads.add(key);
  else state.busyDownloads.delete(key);
  if (mode === "started") state.startedDownloads.add(key);
  else if (mode === "idle") state.startedDownloads.delete(key);
  render();
}

function setOpening(id, active) {
  state.openingFileId = active ? String(id) : "";
  render();
}

// 一覧の商品を開く。BOOTH を見ているタブはそのタブで移り、ほかのページを見ているときは新しいタブで開く。
// Ctrl / ⌘ / Shift / 中クリックは、今のタブを動かさずに後ろのタブで開く。
function openItem(url, event) {
  if (!url) return;
  const aside = event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
  if (!aside && state.tab?.id != null && shared.boothUrl(state.tab.url)) chrome.tabs.update(state.tab.id, { url });
  else chrome.tabs.create({ url, active: !aside });
}

// サムネイルはこの画面から受信口へ直接読む。接続鍵を送る前に、サービスワーカーと同じく
// `/extension/hello` で受信口を確かめる。確かめられなければ何も送らない。
const thumbVerifier = shared.createVerifier({ fetch: (...args) => fetch(...args), crypto: globalThis.crypto });
async function thumbToken() {
  const stored = state.stored;
  if (stored.extensionKey) {
    return (await thumbVerifier.verify(stored.extensionKey)) === "ok" ? stored.extensionKey : "";
  }
  // 鍵をまだ一度も受け取っていない間（`/pair` の無い古いアプリ）だけ、今までどおりコードを使う。
  return stored.pairingToken && !stored.extensionKeyObtained ? stored.pairingToken : "";
}

const library = globalThis.VrcLibManLibrary.create({
  send,
  getToken: thumbToken,
  onThumbFailed: () => thumbVerifier.forget(),
  openItem,
  onScope: (scope) => vault.local.set({ panelScope: scope }),
  getSavedScope: () => state.stored.panelScope,
  onFilters: (patch) => vault.local.set(patch),
  openLibrary: () => chrome.tabs.create({ url: shared.LIBRARY_URL }),
  getRouteDownloads: () => state.stored.routeDownloads === true,
  getDownloadIntents: () => state.stored.downloadIntents || [],
});
librarySlot.replaceChildren(library.node);

// 取り込みやダウンロードの記録が変わったら、少し待ってから一覧と印を読み直す。
function libraryChanged() {
  clearTimeout(libraryTimer);
  libraryTimer = setTimeout(() => {
    library.refresh();
    refreshStatuses();
  }, 600);
}

async function startJob(kind) {
  if (state.busy) return;
  state.busy = true;
  say("");
  const result = await send({ type: "job-start", kind, tabId: state.tab?.id });
  state.busy = false;
  if (result?.error) say(result.error, "warn");
  else render();
}

// 開いているページだけで済む操作（この注文だけを送る、この購入を登録）。
async function manual(type) {
  if (state.busy) return null;
  state.busy = true;
  say("送っています…");
  const result = await send({ type, tabId: state.tab?.id });
  state.busy = false;
  say(result?.ok ? result.text || "送りました" : result?.error || "送れませんでした", result?.ok ? "good" : "warn");
  return result;
}

const act = {
  startJob,
  manual,
  send,
  say,
  openUrl: (url) => chrome.tabs.create({ url }),
  reloadPage: () => chrome.tabs.reload(state.tab.id),
  message: () => (state.message ? h("p", { class: `note ${state.tone}`, role: "status", text: state.message }) : null),
  fileMessage: () => (state.filesMessage ? h("p", { class: `note ${state.filesTone}`, role: "status", text: state.filesMessage }) : null),
  setDownloadState,
  setOpening,
};

// ---- 開いているページ ----

function boothBar(view) {
  return h("section", { class: "booth-bar" },
    h("div", { class: "booth-bar-head" },
      h("span", { class: "note grow", text: "BOOTH のログイン状態で商品を読み、同じ PC のアプリに送ります。購入履歴には注文番号・日時・金額（BOOST 含む）も含まれます。" }),
      h("button", { class: "btn secondary small", type: "button", text: "購入ライブラリを開く", on: { click: () => act.openUrl(shared.LIBRARY_URL) } }),
    ),
    h("div", { class: "booth-bar-actions" },
      h("button", { class: "btn primary small", type: "button", text: "新しい購入を送る", disabled: view.busy, on: { click: () => act.startJob("library-new") } }),
      h("button", { class: "btn secondary small", type: "button", text: "すべて読み込む", disabled: view.busy, on: { click: () => act.startJob("library") } }),
      h("button", { class: "btn secondary small", type: "button", text: "購入履歴を読み込む", disabled: view.busy, on: { click: () => act.startJob("purchases") } }),
    ),
    act.message(),
  );
}

function pageCards() {
  const view = { ...state, busy: state.busy || running() };
  if (state.kind === "item") return [cards.itemCard(view, act, cards.purchaseLines(view, act)), cards.filesCard(view, act, ROUTE_HINT)];
  if (state.kind === "library") return [cards.libraryCard(view, act, cards.pageCountLine(view)), cards.filesCard(view, act, ROUTE_HINT)];
  if (state.kind === "order-detail") return [cards.ordersCard(view, act), cards.filesCard(view, act, ROUTE_HINT)];
  if (shared.isOrdersKind(state.kind)) return [cards.ordersCard(view, act)];
  if (state.kind === "checkout") return [cards.checkoutCard(view, act)];
  return [boothBar(view)];
}

async function readPage(tab, generation) {
  // 読み込みが終わった直後は、ページ側の準備が少し遅れることがある。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { type: "extract-page" });
      return { products: Array.isArray(response?.products) ? response.products : [], stale: false };
    } catch {
      if (tab.status !== "complete") return null;
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (generation !== pageGeneration) return null;
    }
  }
  // 拡張を入れる前・更新する前に開いたタブには、拡張のスクリプトが入っていない。
  return { products: [], stale: true };
}

// 今のウィンドウで見ているタブに合わせる。タブの切り替え、ページの移動、ウィンドウへのフォーカスで呼ぶ。
async function syncPage() {
  const generation = ++pageGeneration;
  const [found] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (generation !== pageGeneration) return;
  // この画面をタブで開いているとき（サイドパネルの無いブラウザ）は、見ているページが無い。
  const tab = found && !String(found.url || "").startsWith(chrome.runtime.getURL("")) ? found : null;
  const key = tab ? `${tab.id}:${tab.url || ""}` : "";
  state.tab = tab;
  state.kind = shared.pageKind(tab?.url || "");
  if (key !== state.pageKey) {
    state.pageKey = key;
    state.products = null;
    state.pageStale = false;
    state.statuses = new Map();
    state.detail = null;
    state.message = "";
    state.tone = "";
    state.filesMessage = "";
    state.filesTone = "";
    state.filesMessageId = "";
    state.busyDownloads.clear();
    state.startedDownloads.clear();
    state.openingFileId = "";
  }
  render();
  if (!shared.readsProducts(state.kind)) {
    library.setPage({ productId: "", avatarIds: [] });
    return;
  }
  const page = await readPage(tab, generation);
  if (generation !== pageGeneration || !page) return;
  state.products = page.products;
  state.pageStale = page.stale;
  render();
  await refreshStatuses();
}

// 登録・所持・保存記録と対応アバター、購入の記録をアプリに尋ねる。答えが古いページのものなら捨てる。
async function refreshStatuses() {
  const generation = pageGeneration;
  if (!shared.readsProducts(state.kind) || !state.products?.length || !link().reachable) return;
  const ids = [...new Set(state.products.map((product) => String(product.boothId)))].slice(0, 100);
  const result = await send({ type: "product-status", ids });
  if (generation !== pageGeneration) return;
  if (Array.isArray(result?.products)) state.statuses = new Map(result.products.map((row) => [row.boothId, row]));
  if (state.kind !== "item") {
    library.setPage({ productId: "", avatarIds: [] });
    render();
    return;
  }
  const id = ids[0];
  // 直接の対応を先に、共通素体からの対応を後に。
  const avatars = [...(state.statuses.get(id)?.avatars || [])].sort((a, b) => Number(a.viaBaseBody) - Number(b.viaBaseBody));
  library.setPage({ productId: id, avatarIds: avatars.map((avatar) => avatar.id) });
  render();
  const detail = await send({ type: "library-product", id });
  if (generation !== pageGeneration) return;
  state.detail = detail && !detail.error ? detail : null;
  render();
}

// ---- 読み込みの進み具合 ----

function jobSection() {
  const job = state.job;
  if (!job) return [];
  if (job.state === "running") {
    return [
      h("span", { class: "sec", text: "実行中" }),
      h("section", { class: "card" },
        h("span", { class: "title", text: job.label }),
        h("div", { class: "row note num" },
          h("span", { class: "grow", text: job.line }),
          job.count ? h("span", { text: `${job.count} 件` }) : null,
        ),
        ui.track(job.current, job.total, job.label),
        h("div", { class: "row" },
          h("p", { class: "note grow", text: "中止しても、読んだところまでは保存します。" }),
          h("button", { class: "btn danger small", type: "button", text: "中止", on: { click: () => send({ type: "job-cancel" }) } }),
        ),
      ),
    ];
  }
  // 成功した読み込みは「最近の取り込み」に出る。止まった・中止したものだけ理由を残す。
  if (job.state === "done" || !job.finishedAt || Date.now() - Date.parse(job.finishedAt) > 60 * 60 * 1000) return [];
  const label = job.state === "cancelled" ? "中止" : "途中で止まりました";
  return [
    h("span", { class: "sec", text: "最後の読み込み" }),
    h("section", { class: "card" },
      h("div", { class: "row" }, h("span", { class: "title grow", text: shared.HISTORY_LABELS[job.kind] || "読み込み" }), ui.chip(label, ui.jobTone(job.state))),
      h("p", { class: "note", role: "status", text: job.line }),
    ),
  ];
}

// ---- 記録 ----

function downloadRows() {
  const rows = [];
  for (const intent of state.stored.downloadIntents || []) {
    const item = state.progress.get(intent.downloadId);
    const total = Number(item?.totalBytes) > 0 ? Number(item.totalBytes) : 0;
    const received = Number(item?.bytesReceived) || 0;
    const bytes = total
      ? `${shared.formatBytes(received)} / ${shared.formatBytes(total)}（${Math.round((received / total) * 100)}%）`
      : "";
    const detail = item?.state === "interrupted"
      ? ["中断しました。ブラウザのダウンロード画面で再開できます", bytes].filter(Boolean).join("・")
      : bytes || "取得しています";
    rows.push(h("div", { class: "item" },
      h("div", { class: "file" },
        h("b", { text: intent.file.filename, title: intent.file.filename }),
        h("span", { class: "num", text: [intent.file.variation, detail].filter(Boolean).join("・") }),
        ui.track(received, total, `${intent.file.filename} の取得`),
      ),
    ));
  }
  for (const entry of (state.stored.downloadLog || []).slice(0, 10)) {
    const unrouted = entry.status === "unrouted" || entry.state === "unrouted";
    const done = !unrouted && (entry.state === "done" || entry.status === "done");
    const failed = !unrouted && (entry.state === "error" || entry.status === "error");
    if (unrouted) {
      const reason = [entry.variation, entry.message || "自動整理の対象外のため通常のダウンロードフォルダへ保存されました"].filter(Boolean).join("・");
      const showButton = entry.downloadId != null
        ? h("button", {
          class: "btn secondary small",
          type: "button",
          text: "保存場所を表示",
          "data-action": "show-browser-download",
          on: {
            click: async () => {
              state.downloadNote = "";
              const result = await send({ type: "show-browser-download", downloadId: entry.downloadId });
              state.downloadNote = result?.ok ? "" : result?.error || "保存場所を開けませんでした";
              render();
            },
          },
        })
        : null;
      rows.push(h("div", { class: "item local-file-row", "data-download-status": "unrouted" },
        h("div", { class: "file" },
          h("b", { text: entry.filename, title: entry.filename }),
          h("span", { class: "file-sub-note warn", text: reason }),
        ),
        h("div", { class: "log-actions" },
          ui.chip("通常保存", "warn"),
          showButton,
        ),
      ));
      continue;
    }
    rows.push(h("div", { class: "item" },
      h("div", { class: "file" },
        h("b", { text: entry.filename, title: entry.filename }),
        h("span", { class: done ? "" : "warn", text: [entry.variation, entry.message].filter(Boolean).join("・") }),
      ),
      ui.chip(done ? "完了" : failed ? "失敗" : "送信待ち", done ? "good" : "warn"),
    ));
  }
  return rows;
}

// 1 件ずつの「再送」「取り消す」。アプリが受け付けなかった記録（permanentError）は自動では送り直さない。
async function deliveryAction(type, id, extra = {}) {
  const result = await send({ type, id, ...extra });
  state.note = result?.error || "";
  render();
}

function pendingRows() {
  const token = shared.connectionIdentity(state.stored);
  return (state.stored.pendingDeliveries || []).map((entry) => {
    const name = entry.kind === "checkout"
      ? `購入完了ページ（商品 ${entry.checkout?.products?.length || 0} 件）`
      : entry.kind === "order-detail"
        ? `注文の詳細（#${entry.orderId || ""}）`
        : entry.kind === "orders-page"
          ? (entry.path === "/purchases/detail" ? `注文の詳細（#${entry.body?.detail?.orderId || ""}）` : "購入履歴のページ")
          : entry.notice?.filename || "ダウンロードしたファイル";
    const otherToken = entry.token !== token;
    const paused = (entry.kind === "checkout" || entry.kind === "orders-page") && state.stored.autoPurchase !== true;
    const reason = otherToken
      ? "前のペアリングコードのときの記録です。別の接続先へ自動では送りません"
      : paused
        ? "購入の自動登録はオフです。この記録だけ再送するか、取り消せます"
        : entry.permanentError
          ? `アプリが受け付けませんでした：${entry.permanentError}。自動では送り直しません`
          : entry.lastError || state.stored.deliveryError || "アプリの起動を待っています";
    return h("div", { class: "item", "data-delivery": entry.id },
      h("div", { class: "file" }, h("b", { text: name, title: name }), h("span", { class: entry.permanentError ? "warn" : "", text: reason })),
      h("div", { class: "row" },
        otherToken
          ? h("button", {
            class: "btn secondary small",
            type: "button",
            text: "今の接続で再送",
            "data-action": "retry-delivery-current",
            on: {
              click: () => {
                if (typeof window?.confirm === "function" && !window.confirm("前のペアリングコードのときの記録を、現在接続しているアプリへ送りますか？")) return;
                deliveryAction("retry-delivery", entry.id, { forceCurrent: true });
              },
            },
          })
          : h("button", { class: "btn secondary small", type: "button", text: "再送", "data-action": "retry-delivery", on: { click: () => deliveryAction("retry-delivery", entry.id) } }),
        h("button", { class: "btn secondary small", type: "button", text: "取り消す", "data-action": "dismiss-delivery", on: { click: () => deliveryAction("dismiss-delivery", entry.id) } }),
      ),
    );
  });
}

function historyRows() {
  return (state.stored.importHistory || []).slice(0, 8).map((entry) => {
    const label = shared.HISTORY_LABELS[entry.kind] || "取り込み";
    let counts;
    if (entry.kind === "purchases" || entry.kind === "purchases-full") counts = `${entry.pages || 0} ページ、新しい注文 ${entry.added || 0} 件、詳細 ${entry.details || 0} 件`;
    else if (entry.kind === "checkout" || entry.kind === "manual-checkout") counts = `商品 ${entry.products || 0} 件`;
    else if (entry.kind === "manual-order-detail") counts = entry.products ? `注文 1 件、商品 ${entry.products} 件` : "注文 1 件";
    else if (entry.saved) counts = `${entry.products || 0} 件の情報をファイルに保存`;
    else counts = [entry.pages ? `${entry.pages} ページ` : "", `追加 ${entry.inserted ?? 0} 件、更新 ${entry.updated ?? 0} 件`].filter(Boolean).join("、");
    return h("div", { class: "item" },
      h("div", { class: "file" }, h("b", { text: label }), h("span", { class: "num", text: `${shared.formatTime(entry.at)}・${counts}` })),
      entry.complete ? ui.chip("完了", "good") : null,
    );
  });
}

function logParts() {
  const parts = [];
  const downloads = downloadRows();
  const pending = pendingRows();
  if (downloads.length) {
    parts.push(
      h("span", { class: "sec", text: "ダウンロード" }),
      h("section", { class: "card" },
        h("div", { class: "list" }, downloads),
        state.downloadNote ? h("p", { class: "note warn", role: "status", text: state.downloadNote }) : null,
      ),
    );
  }
  if (pending.length) {
    parts.push(
      h("span", { class: "sec num", text: `アプリへ未送信 ${pending.length} 件` }),
      h("section", { class: "card" },
        h("div", { class: "list" }, pending),
        h("button", {
          class: "btn secondary block",
          type: "button",
          text: "アプリへ送り直す",
          on: {
            click: async () => {
              const result = await send({ type: "retry-deliveries" });
              state.note = result?.error || "";
              render();
            },
          },
        }),
        state.note ? h("p", { class: "note warn", role: "status", text: state.note }) : null,
      ),
    );
  }
  const history = historyRows();
  if (history.length) parts.push(h("span", { class: "sec", text: "最近の取り込み" }), h("section", { class: "card" }, h("div", { class: "list" }, history)));
  if (parts.length === 0) parts.push(h("p", { class: "note", text: "まだ記録はありません。商品情報を送ったりファイルを取得したりすると、ここに結果が出ます。" }));
  return parts;
}

// ---- 描画 ----

function setView(view) {
  state.view = view === "log" ? "log" : "library";
  render();
}

function render() {
  const prevFilesScroll = cardSlot.querySelector(".files")?.scrollTop ?? 0;
  const status = link();
  linkChip.textContent = status.label;
  linkChip.className = status.tone ? `chip ${status.tone}` : "chip";
  // 気づいてほしい記録（取得中のファイルと未送信）の件数を「記録」に添える。
  const waiting = (state.stored.downloadIntents || []).length + (state.stored.pendingDeliveries || []).length;
  viewButtons.log.textContent = waiting ? `記録 ${waiting}` : "記録";
  for (const [name, button] of Object.entries(viewButtons)) {
    button.setAttribute("aria-selected", state.view === name ? "true" : "false");
    button.tabIndex = state.view === name ? 0 : -1;
  }
  if (footer) footer.hidden = !status.paired;
  if (routeInput) routeInput.checked = state.stored.routeDownloads === true;
  if (routeStatus) {
    routeStatus.textContent = state.routeMessage || "";
    routeStatus.className = state.routeTone ? `note ${state.routeTone}` : "note";
    routeStatus.hidden = !state.routeMessage;
  }
  const parts = [];
  if (!status.paired) {
    parts.push(cards.pairingCard(state, status, {
      onDraft: (value) => { state.pairingDraft = value; },
      onSave: async (raw) => {
        const value = shared.displayToken(raw);
        state.pairingDraft = null;
        // 入力し直したコードで接続し直す。前の接続鍵は捨て、サービスワーカーが新しいコードを鍵に替える。
        const pairing = { pairingToken: value, extensionKey: "", connectionId: "" };
        await vault.local.set(pairing);
        Object.assign(state.stored, pairing);
        state.connection = undefined;
        say("");
        await refreshConnection();
      },
      onOpenSettings: () => chrome.runtime.openOptionsPage(),
      message: act.message,
    }));
  } else {
    if (state.folderUpdates) parts.push(cards.updateCard(state.stored.extensionUpdate, send, say, "サイドパネル"));
  }
  parts.push(...jobSection());
  if (state.view === "library" && status.paired) parts.push(...pageCards());
  cardSlot.replaceChildren(...parts.filter(Boolean));
  const nextFiles = cardSlot.querySelector(".files");
  if (nextFiles && prevFilesScroll > 0) nextFiles.scrollTop = prevFilesScroll;
  librarySlot.hidden = state.view !== "library" || !status.paired;
  logSlot.hidden = state.view !== "log";
  if (state.view === "log") logSlot.replaceChildren(...logParts());
  schedulePolling();
}

if (routeInput) {
  routeInput.onchange = async () => {
    clearRouteTimer();
    const result = await send({ type: "set-route", enabled: routeInput.checked });
    if (result?.error) {
      state.routeMessage = result.error;
      state.routeTone = "warn";
    } else if (result?.note) {
      state.routeMessage = result.note;
      state.routeTone = "";
    } else {
      state.routeMessage = result?.enabled ? "ダウンロードしたファイルを自動整理します" : "自動整理をオフにしました";
      state.routeTone = "good";
    }
    state.stored.routeDownloads = result?.enabled === true;
    library.syncRouteDownloads();
    render();
    clearRouteTimer();
    if (state.routeMessage && state.routeTone !== "warn" && typeof setTimeout === "function") {
      const timer = setTimeout(() => {
        if (routeTimer !== timer) return;
        routeTimer = null;
        state.routeMessage = "";
        state.routeTone = "";
        render();
      }, 3000);
      routeTimer = timer;
    }
  };
}

async function pollDownloads() {
  const ids = (state.stored.downloadIntents || []).map((row) => row.downloadId).filter((id) => id != null);
  const next = new Map();
  for (const id of ids) {
    const [item] = await chrome.downloads.search({ id }).catch(() => []);
    if (item) next.set(id, item);
  }
  state.progress = next;
  render();
}

function schedulePolling() {
  // 取得中のファイルの進み具合は「記録」を出しているあいだだけ読む。
  const active = state.view === "log" && (state.stored.downloadIntents || []).some((row) => row.downloadId != null);
  if (active && !poller) poller = setInterval(pollDownloads, 1000);
  if (!active && poller) {
    clearInterval(poller);
    poller = null;
  }
}

async function refreshConnection() {
  state.connection = await send({ type: "connection" });
  if (state.connection?.error) state.connection = { status: null };
  const reachable = Boolean(link().reachable);
  library.setReachable(reachable);
  render();
  await refreshStatuses();
}

for (const [name, button] of Object.entries(viewButtons)) {
  button.addEventListener("click", () => setView(name));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = name === "library" ? "log" : "library";
    setView(other);
    viewButtons[other].focus();
  });
}

vault.onChanged.addListener((changes, area) => {
  if (area === "session") {
    if (changes.job) state.job = changes.job.newValue || null;
    // コンテキストメニューからの検索・確認要求を受け取る。
    if (changes.panelSearch?.newValue) {
      state.view = "library";
      library.applySearch(changes.panelSearch.newValue);
      chrome.storage.session?.remove?.(["panelView", "panelSearch"])?.catch?.(() => {});
    } else if (changes.panelView?.newValue === "log") {
      // ポップアップの「未送信 N 件」から開いたときは「記録」を出す。
      state.view = "log";
      chrome.storage.session?.remove?.("panelView")?.catch?.(() => {});
    } else if (changes.panelView?.newValue === "library") {
      state.view = "library";
      chrome.storage.session?.remove?.("panelView")?.catch?.(() => {});
    }
  }
  if (area === "local") {
    for (const [key, change] of Object.entries(changes)) state.stored[key] = change.newValue;
    if (changes.downloadIntents) {
      cards.forgetEndedDownloads(state.startedDownloads, changes.downloadIntents.newValue);
      library.syncDownloadIntents(changes.downloadIntents.newValue);
    }
    if (changes.routeDownloads) library.syncRouteDownloads();
    if (changes.followPageAvatar) library.setFollow(changes.followPageAvatar.newValue !== false);
    if (changes.panelOwnedOnly || changes.panelCompatibleOnly) {
      library.setFilters(state.stored.panelOwnedOnly === true, state.stored.panelCompatibleOnly === true);
    }
    if (changes.pairingToken || changes.extensionKey) {
      thumbVerifier.forget();
      refreshConnection();
    }
    if (changes.importHistory || changes.downloadLog) libraryChanged();
  }
  render();
});

chrome.runtime.onMessage?.addListener((message) => {
  if (message?.type !== "bridge-changed") return;
  if (typeof message.routeDownloads === "boolean") {
    state.stored.routeDownloads = message.routeDownloads;
    library.syncRouteDownloads();
  }
  refreshStatuses();
  if (link().reachable) library.refresh();
  render();
});

chrome.tabs.onActivated.addListener(() => syncPage());
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (!change.url && change.status !== "complete") return;
  if (tabId === state.tab?.id || tab?.active) syncPage();
});
window.addEventListener("focus", () => {
  syncPage();
  refreshConnection().then(() => {
    if (link().reachable && Date.now() - library.state.lastRefreshAt > LIBRARY_STALE_MS) library.refresh();
  });
});

async function init() {
  state.folderUpdates = await shared.usesFolderUpdates();
  state.stored = await vault.local.get(state.stored);
  const session = (await chrome.storage.session?.get?.({ job: null, panelView: "", panelSearch: "" })) || { job: null, panelView: "", panelSearch: "" };
  state.job = session.job || null;
  if (session.panelSearch) {
    state.view = "library";
    library.applySearch(session.panelSearch);
    chrome.storage.session?.remove?.(["panelView", "panelSearch"])?.catch?.(() => {});
  } else if (session.panelView === "log") {
    state.view = "log";
    chrome.storage.session?.remove?.("panelView")?.catch?.(() => {});
  } else if (session.panelView === "library") {
    state.view = "library";
    chrome.storage.session?.remove?.("panelView")?.catch?.(() => {});
  }
  library.setFollow(state.stored.followPageAvatar !== false);
  library.setFilters(state.stored.panelOwnedOnly === true, state.stored.panelCompatibleOnly === true);
  render();
  await Promise.all([refreshConnection(), syncPage()]);
  pollDownloads();
}

globalThis.sidePanelUnderTest = { state, render, library, syncPage, refreshConnection, thumbToken };
init();
