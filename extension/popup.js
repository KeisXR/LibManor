// ポップアップ。接続の状態と、開いているページでできる主な操作だけを出す。
// 長い読み込みはサービスワーカーと offscreen 文書が受け持つので、閉じても続く。
const shared = globalThis.VrcLibManShared;
const vault = globalThis.VrcLibManStorage;
const companion = globalThis.VrcLibManCompanion;
const ui = globalThis.VrcLibManUi;
const cards = globalThis.VrcLibManPageCards;
const { h } = ui;

const main = document.querySelector("#main");
const linkChip = document.querySelector("#link-chip");
const routeInput = document.querySelector("#route-downloads");
const pendingButton = document.querySelector("#pending");
const pendingCount = document.querySelector("#pending-count");
document.querySelector("#open-panel").replaceChildren(ui.icon("panel"), h("span", { text: "サイドパネル" }));
document.querySelector("#open-settings").replaceChildren(ui.icon("settings"));

const state = {
  tab: null,
  kind: "other",
  products: null,
  pageStale: false,
  statuses: new Map(),
  detail: null,
  connection: undefined,
  stored: { ...shared.DEFAULTS, pendingDeliveries: [], downloadIntents: [], importHistory: [], extensionUpdate: null },
  job: null,
  message: "",
  tone: "",
  filesMessage: "",
  filesTone: "",
  filesMessageId: "",
  busyDownloads: new Set(),
  startedDownloads: new Set(),
  openingFileId: "",
  pairingDraft: null,
  busy: false,
};

function send(message) {
  return chrome.runtime.sendMessage(message).catch((error) => ({ error: error.message || String(error) }));
}

function hasToken() {
  return shared.isPaired(state.stored);
}

function link() {
  return shared.connectionState(state.connection === undefined ? undefined : state.connection?.status ?? null, hasToken());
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

async function loadStored() {
  state.stored = await vault.local.get({
    ...shared.DEFAULTS,
    pendingDeliveries: [],
    downloadIntents: [],
    importHistory: [],
    extensionUpdate: null,
  });
  state.job = (await chrome.storage.session.get({ job: null })).job;
}

async function refreshConnection() {
  state.connection = await send({ type: "connection" });
  if (state.connection?.error) state.connection = { status: null };
  render();
  await refreshStatuses();
}

async function readPage() {
  if (!state.tab?.id || !shared.readsProducts(state.kind)) return;
  try {
    const response = await chrome.tabs.sendMessage(state.tab.id, { type: "extract-page" });
    state.products = Array.isArray(response?.products) ? response.products : [];
    state.pageStale = false;
  } catch {
    // 拡張を入れる前・更新する前に開いたタブには、拡張のスクリプトが入っていない。
    state.products = [];
    state.pageStale = true;
  }
  render();
  await refreshStatuses();
}

async function refreshStatuses() {
  if (!shared.readsProducts(state.kind) || !state.products?.length || !link().reachable) return;
  const ids = [...new Set(state.products.map((product) => String(product.boothId)))].slice(0, 100);
  const result = await send({ type: "product-status", ids });
  if (Array.isArray(result?.products)) {
    state.statuses = new Map(result.products.map((row) => [row.boothId, row]));
    render();
  }
  if (state.kind !== "item") return;
  const detail = await send({ type: "library-product", id: ids[0] });
  if (detail && !detail.error && detail.boothId) {
    state.detail = detail;
    render();
  }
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

function openUrl(url) {
  chrome.tabs.create({ url });
  window.close();
}

// view が "log" のときは、サイドパネルの「記録」（ダウンロード・未送信・最近の取り込み）を出して開く。
async function openPanel(view) {
  // 待たずに書く。サイドパネルは本人の操作の直後にしか開けない。
  if (view === "log") chrome.storage.session.set({ panelView: "log" }).catch(() => {});
  try {
    if (chrome.sidePanel?.open && state.tab?.windowId != null) {
      await chrome.sidePanel.open({ windowId: state.tab.windowId });
      window.close();
      return;
    }
  } catch {
    // サイドパネルを開けないブラウザでは、同じ画面をタブで開く。
  }
  openUrl(chrome.runtime.getURL("sidepanel.html"));
}

function recentLine() {
  const job = state.job;
  if (!job || job.state === "running" || !job.finishedAt) return null;
  if (Date.now() - Date.parse(job.finishedAt) > 15 * 60 * 1000) return null;
  return h("p", { class: `note ${job.state === "done" ? "" : "warn"}`, role: "status", text: job.line });
}

function messageLine() {
  if (!state.message) return recentLine();
  return h("p", { class: `note ${state.tone}`, role: "status", text: state.message });
}

function fileMessageLine() {
  if (!state.filesMessage) return null;
  return h("p", { class: `note ${state.filesTone}`, role: "status", text: state.filesMessage });
}

function pairingCard() {
  return cards.pairingCard(state, link(), {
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
    message: messageLine,
  });
}

function jobCard() {
  const job = state.job;
  const counts = job.total > 0 ? `${job.current} / ${job.total}` : "";
  return h("section", { class: "card" },
    h("span", { class: "sec", text: "実行中" }),
    h("span", { class: "title", text: job.label }),
    h("div", { class: "row note num" }, h("span", { class: "grow", text: job.line }), job.count ? h("span", { text: `${job.count} 件` }) : null),
    ui.track(job.current, job.total, `${job.label} ${counts}`),
    h("p", { class: "note", text: "ポップアップを閉じても続きます。" }),
    h("div", { class: "row" },
      h("button", { class: "btn secondary grow", type: "button", text: "サイドパネルで見る", on: { click: () => openPanel() } }),
      h("button", { class: "btn danger", type: "button", text: "中止", on: { click: () => send({ type: "job-cancel" }) } }),
    ),
  );
}

function reloadPage() {
  chrome.tabs.reload(state.tab.id);
  window.close();
}

// カードは pagecards.js（サイドパネルと共通）。ここは操作の渡し方だけを決める。
const act = {
  startJob,
  manual,
  send,
  say,
  openUrl,
  reloadPage,
  message: messageLine,
  fileMessage: fileMessageLine,
  setDownloadState,
  setOpening,
};
const ROUTE_HINT = "下の「ダウンロードを自動整理」をオンにすると、ここから取得できます。";

function jsonButton() {
  if (!shared.readsProducts(state.kind) || !state.products?.length) return null;
  return h("button", {
    class: "btn secondary block",
    type: "button",
    text: "このページの商品情報をファイルに保存",
    on: {
      click: async () => {
        const result = await send({ type: "save-page-json", tabId: state.tab.id });
        say(result?.ok ? `商品 ${result.count} 件の情報をファイルに保存しました。アプリのインポート画面（「管理・詳細」タブの「JSON ファイルから読み込む」）へドロップしてください` : result?.error, result?.ok ? "good" : "warn");
      },
    },
  });
}

function render() {
  const prevFilesScroll = main.querySelector(".files")?.scrollTop ?? 0;
  const status = link();
  linkChip.textContent = status.label;
  linkChip.className = status.tone ? `chip ${status.tone}` : "chip";
  routeInput.checked = state.stored.routeDownloads === true;
  const pending = (state.stored.pendingDeliveries || []).length;
  pendingButton.hidden = pending === 0;
  pendingCount.textContent = String(pending);
  document.querySelector("#footer").hidden = !status.paired;
  document.querySelector("#open-panel").hidden = !status.paired;
  const parts = [];
  if (!status.paired) {
    parts.push(pairingCard(), jsonButton());
  } else {
    if (state.folderUpdates) parts.push(cards.updateCard(state.stored.extensionUpdate, send, say, "ポップアップ"));
    if (running()) parts.push(jobCard());
    else if (state.kind === "item") parts.push(cards.itemCard(state, act, cards.purchaseLines(state, act)));
    else if (state.kind === "library") parts.push(cards.libraryCard(state, act, cards.pageCountLine(state)));
    else if (shared.isOrdersKind(state.kind)) parts.push(cards.ordersCard(state, act));
    else if (state.kind === "checkout") parts.push(cards.checkoutCard(state, act));
    else parts.push(cards.otherCard(state, act));
    // ペアリング済みでもアプリ未起動（オフライン）のときは、8 秒待たずにすぐ JSON 保存できる。
    if (!running() && state.connection !== undefined && !status.reachable) {
      parts.push(jsonButton());
    }
    if (state.kind === "item" || state.kind === "library" || state.kind === "order-detail") parts.push(cards.filesCard(state, act, ROUTE_HINT));
  }
  main.replaceChildren(...parts.filter(Boolean));
  const nextFiles = main.querySelector(".files");
  if (nextFiles && prevFilesScroll > 0) nextFiles.scrollTop = prevFilesScroll;
}

routeInput.addEventListener("change", async () => {
  const result = await send({ type: "set-route", enabled: routeInput.checked });
  if (result?.error) say(result.error, "warn");
  else if (result?.note) say(result.note);
  else say(result?.enabled ? "ダウンロードしたファイルを自動整理します" : "自動整理をオフにしました");
});
pendingButton.addEventListener("click", () => openPanel("log"));
document.querySelector("#open-panel").addEventListener("click", () => openPanel());
document.querySelector("#open-settings").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

vault.onChanged.addListener(async (changes, area) => {
  if (area === "session" && changes.job) state.job = changes.job.newValue || null;
  if (area === "local") {
    for (const [key, change] of Object.entries(changes)) state.stored[key] = change.newValue;
    if (changes.downloadIntents) cards.forgetEndedDownloads(state.startedDownloads, changes.downloadIntents.newValue);
  }
  render();
});

async function init() {
  state.folderUpdates = await shared.usesFolderUpdates();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab || null;
  state.kind = shared.pageKind(tab?.url || "");
  await loadStored();
  render();
  await Promise.all([refreshConnection(), readPage()]);
}

globalThis.popupUnderTest = { state, render, refreshConnection, startJob, init };
init();
