// 設定ページ。変更はその場で chrome.storage.local に保存する。自動整理はアプリ側の設定とそろえる。
const shared = globalThis.VrcLibManShared;
const policy = globalThis.VrcLibManRequestPolicy;
const $ = (selector) => document.querySelector(selector);
const statusBar = $("#status-bar");
const statusLine = $("#status");
const statusClose = $("#status-close");
const tokenInput = $("#token");
const intervalInput = $("#booth-interval");

$("#version").textContent = `バージョン ${chrome.runtime.getManifest().version}`;

function send(message) {
  return chrome.runtime.sendMessage(message).catch((error) => ({ error: error.message || String(error) }));
}

const NOTICE_DURATION_MS = 3000;
const NOTICE_RESUME_MIN_MS = 1500;
let noticeToken = 0;
let noticeTimer = null;
let noticeClock = null;

function clearNoticeTimer() {
  if (noticeTimer !== null && typeof clearTimeout === "function") clearTimeout(noticeTimer);
  noticeTimer = null;
}

function tabHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function clockRemaining(clock, now) {
  if (clock.runningSince === null) return clock.remaining;
  return Math.max(0, clock.remaining - Math.max(0, now - clock.runningSince));
}

function scheduleNotice() {
  clearNoticeTimer();
  const clock = noticeClock;
  if (!clock || clock.runningSince === null || typeof setTimeout !== "function") return;
  const token = clock.token;
  const wait = Math.max(0, clockRemaining(clock, Date.now()));
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    if (!noticeClock || noticeClock.token !== token || noticeClock.runningSince === null) return;
    if (clockRemaining(noticeClock, Date.now()) <= 0) say("");
    else scheduleNotice();
  }, wait);
}

function setNoticeHold(hold, active) {
  if (!noticeClock) return;
  const now = Date.now();
  if (active) {
    if (noticeClock.holds.has(hold)) return;
    noticeClock.remaining = clockRemaining(noticeClock, now);
    noticeClock.runningSince = null;
    noticeClock.holds.add(hold);
    clearNoticeTimer();
    return;
  }
  if (!noticeClock.holds.has(hold)) return;
  noticeClock.holds.delete(hold);
  if (noticeClock.holds.size === 0) {
    noticeClock.remaining = Math.max(noticeClock.remaining, NOTICE_RESUME_MIN_MS);
    noticeClock.runningSince = now;
    scheduleNotice();
  }
}

function clearCardNotes() {
  for (const note of document.querySelectorAll(".card-status")) note.remove();
}

function say(text, tone = "", sourceEl = null) {
  const token = ++noticeToken;
  clearNoticeTimer();
  noticeClock = null;
  clearCardNotes();
  const message = text || "";
  statusLine.textContent = message;
  statusLine.className = tone ? `note ${tone}` : "note";
  if (statusBar) {
    statusBar.className = tone ? `status-bar ${tone}` : "status-bar";
    statusBar.hidden = !message;
  }
  const card = sourceEl?.closest?.(".card");
  if (message && card) {
    const inline = document.createElement("p");
    inline.className = tone ? `note ${tone} card-status` : "note card-status";
    inline.textContent = message;
    card.append(inline);
  }
  if (message && tone !== "warn") {
    const hidden = tabHidden();
    noticeClock = {
      token,
      remaining: NOTICE_DURATION_MS,
      runningSince: hidden ? null : Date.now(),
      holds: new Set(hidden ? ["inactive"] : []),
    };
    scheduleNotice();
  }
}

if (statusClose) {
  statusClose.addEventListener("click", () => say(""));
}
if (statusBar && typeof statusBar.addEventListener === "function") {
  statusBar.addEventListener("mouseenter", () => setNoticeHold("hover", true));
  statusBar.addEventListener("mouseleave", () => setNoticeHold("hover", false));
  statusBar.addEventListener("focusin", () => setNoticeHold("focus", true));
  statusBar.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (!next || !statusBar.contains(next)) setNoticeHold("focus", false);
  });
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => setNoticeHold("inactive", tabHidden()));
}

function showConnection(result, stored) {
  const status = shared.connectionState(result === undefined ? undefined : result?.status ?? null, shared.isPaired(stored));
  $("#link-chip").textContent = status.label;
  $("#link-chip").className = status.tone ? `chip ${status.tone}` : "chip";
  const seen = stored.lastConnection?.at && stored.lastConnection.status >= 200 && stored.lastConnection.status < 300
    ? `最後の通信：${shared.formatTime(stored.lastConnection.at)}`
    : "";
  $("#link-note").textContent = [status.message, seen].filter(Boolean).join(" ");
  return status;
}

async function load() {
  const stored = await chrome.storage.local.get({ ...shared.DEFAULTS, lastConnection: null });
  // 接続鍵を受け取ったあとはコードを持たない。入力し直すと、そのコードで接続し直す。
  tokenInput.value = stored.pairingToken ? shared.displayToken(stored.pairingToken) : "";
  tokenInput.placeholder = stored.extensionKey ? "接続済み" : "XXXX-XXXX";
  intervalInput.value = String(policy.normalizeIntervalMs(stored.boothIntervalMs));
  $("#auto-purchase").checked = stored.autoPurchase !== false;
  $("#route-downloads").checked = stored.routeDownloads === true;
  $("#show-badges").checked = stored.showBadges !== false;
  $("#follow-page-avatar").checked = stored.followPageAvatar !== false;
  return stored;
}

async function checkConnection() {
  showConnection(undefined, await load());
  const result = await send({ type: "connection" });
  const stored = await load();
  return showConnection(result?.error ? { status: null } : result, stored);
}

$("#save-token").addEventListener("click", async (event) => {
  // await のあとは event.currentTarget が null になるので、先に取っておく（カード直下に結果を出すため）。
  const source = event.currentTarget;
  await chrome.storage.local.set({ pairingToken: shared.displayToken(tokenInput.value), extensionKey: "", connectionId: "" });
  say("");
  const status = await checkConnection();
  say(status.reachable ? `ペアリングコードを保存し、${shared.APP_NAME} に接続しました` : status.message || "接続を確かめられませんでした", status.reachable ? "good" : "warn", source);
});
tokenInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") $("#save-token").click();
});

intervalInput.addEventListener("change", async (event) => {
  const source = event.currentTarget;
  const next = policy.normalizeIntervalMs(intervalInput.value);
  const stored = await chrome.storage.local.get({ boothIntervalMs: policy.DEFAULT_INTERVAL_MS });
  const old = policy.normalizeIntervalMs(stored.boothIntervalMs);
  if (next === 250 && old !== 250 &&
      !window.confirm("0.25秒間隔はBOOTHへのアクセス制限やアカウントへの影響が起きる可能性のある高リスク設定です。規約上の安全性は保証されません。この設定を使用しますか？")) {
    intervalInput.value = String(old);
    return;
  }
  await chrome.storage.local.set({ boothIntervalMs: next });
  intervalInput.value = String(next);
  say(`BOOTH へのアクセス間隔を ${next / 1000} 秒にしました`, "good", source);
});

$("#auto-purchase").addEventListener("change", async (event) => {
  const source = event.currentTarget;
  await chrome.storage.local.set({ autoPurchase: source.checked });
  say(source.checked ? "購入完了ページを自動で登録します" : "購入完了ページの自動登録をオフにしました", "good", source);
});

$("#show-badges").addEventListener("change", async (event) => {
  const source = event.currentTarget;
  await chrome.storage.local.set({ showBadges: source.checked });
  say("開いている BOOTH のページは、再読み込みすると反映されます", "good", source);
});

$("#follow-page-avatar").addEventListener("change", async (event) => {
  const source = event.currentTarget;
  await chrome.storage.local.set({ followPageAvatar: source.checked });
  say(source.checked ? "見ている商品の対応アバターを先頭に出して選びます" : "ページを移っても、選んだアバターのままにします", "good", source);
});

$("#route-downloads").addEventListener("change", async (event) => {
  const source = event.currentTarget;
  const result = await send({ type: "set-route", enabled: source.checked });
  source.checked = result?.enabled === true;
  if (result?.error) say(result.error, "warn", source);
  else say(result?.note || (result?.enabled ? "ダウンロードしたファイルを自動整理します" : "自動整理をオフにしました"), result?.note ? "" : "good", source);
});

async function lastBoothTab() {
  const tabs = await chrome.tabs.query({ url: ["https://booth.pm/*", "https://*.booth.pm/*"] });
  return tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

$("#diagnose").addEventListener("click", async (event) => {
  const source = event.currentTarget;
  try {
    const tab = await lastBoothTab();
    if (!tab) throw new Error("BOOTH のページを開いてから、もう一度押してください");
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["extract.js"] });
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => globalThis.VrcLibManExtract.diagnose(document, location.href),
    });
    const diagnosis = { extension: chrome.runtime.getManifest().version, ...(result?.result ?? {}) };
    const text = JSON.stringify(diagnosis, null, 2);
    const box = $("#diagnosis");
    box.hidden = false;
    box.value = text;
    try {
      await navigator.clipboard.writeText(text);
      say("診断情報をコピーしました。商品名やファイル名は含めていません", "good", source);
    } catch {
      say("診断情報を下の欄に出しました。商品名やファイル名は含めていません", "good", source);
    }
  } catch (error) {
    say(error.message || String(error), "warn", source);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.routeDownloads) $("#route-downloads").checked = changes.routeDownloads.newValue === true;
});

checkConnection();
