// VRCLibMan のサービスワーカー。設定・状態の保存、アプリへの送信、ファイル取得の追跡を受け持つ。
// BOOTH のページを読む長い処理は offscreen 文書（offscreen.js）で動かし、ここでは結果だけを扱う。
// Cookie やパスワードは読み出さず、アプリにもページにも渡さない。ペアリングコードと接続鍵はページへのメッセージに載せない。
importScripts("secure-storage.js", "shared.js", "request-policy.js", "download-route.js", "companion.js");

const shared = globalThis.VrcLibManShared;
const vault = globalThis.VrcLibManStorage;
const policy = globalThis.VrcLibManRequestPolicy;
const companion = globalThis.VrcLibManCompanion;
const route = globalThis.VrcLibManRoute;
const OFFSCREEN = "offscreen.html";
const EXTENSION_PAGES = ["popup.html", "sidepanel.html", "options.html"];
const SOURCES = { page: "current-page", library: "library", "library-new": "library-update" };

// chrome.storage.local holds the connection key (or a code not yet exchanged) and the queues. By default the scripts this extension
// runs inside BOOTH pages could read it too. They never use it, so only our own pages may.
try {
  chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" })?.catch?.(() => {});
} catch {}

// Serialize storage mutations across events; persist everything needed after worker shutdown.
let serial = Promise.resolve();
function exclusive(run) {
  const next = serial.then(run, run);
  serial = next.catch(() => {});
  return next;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function version() {
  return chrome.runtime.getManifest().version;
}
function normalized(token) {
  return shared.normalizeToken(token);
}
function bare(url) {
  return String(url || "").split("#")[0].split("?")[0];
}
// 末尾の / の有無だけが違う URL は同じページとして比べる。
function samePage(left, right) {
  return bare(left).replace(/\/+$/, "") === bare(right).replace(/\/+$/, "");
}
async function settings() {
  return vault.local.get({
    ...shared.DEFAULTS,
    routeDownloadsDirty: false,
    routeDownloadsDirtyToken: "",
    lastRouteRev: 0,
    lastRouteInstance: "",
    bridgeClientId: "",
    pendingDeliveries: [],
    downloadIntents: [],
    downloadLog: [],
    importHistory: [],
    checkoutSeen: [],
  });
}

// ツールバーアイコンのバッジを更新する（ジョブ実行中は "..."、未送信通知があれば件数）。
async function updateActionBadge() {
  if (!chrome.action?.setBadgeText) return;
  try {
    const job = await readJob();
    if (job?.state === "running") {
      await chrome.action.setBadgeText({ text: "..." });
      await chrome.action.setBadgeBackgroundColor?.({ color: "#a6361f" });
      return;
    }
    const { pendingDeliveries } = await vault.local.get({ pendingDeliveries: [] });
    const count = Array.isArray(pendingDeliveries) ? pendingDeliveries.length : 0;
    if (count > 0) {
      await chrome.action.setBadgeText({ text: count > 99 ? "99+" : String(count) });
      await chrome.action.setBadgeBackgroundColor?.({ color: "#8a6a12" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    // テスト環境などで chrome.action が使えないときは無視する。
  }
}

// ---- アプリとの通信 ----

let lastSeenWrite = 0;
function noteSeen(status) {
  const now = Date.now();
  if (now - lastSeenWrite < 30000) return;
  lastSeenWrite = now;
  vault.local.set({ lastConnection: { at: new Date(now).toISOString(), status } }).catch(() => {});
}

// ---- 接続鍵（ペアリングコードは 1 回だけ送る） ----
//
// 17321 番は、アプリが止まっている間に別のプロセスが開けられる。そこでコードは `POST /pair` に 1 回だけ送り、
// 受け取った 128 ビットの接続鍵を Bearer にする。鍵を送る前には毎回 `/extension/hello` で受信口に証明させ
// （`shared.createVerifier`、結果は数秒だけ使う）、合わなければ鍵を付けた要求を送らない。
// `/pair` の無い古いアプリ（404）には、まだ一度も鍵を受け取っていない間だけ、今までどおりコードを送る。
const verifier = shared.createVerifier({ fetch: (...args) => fetch(...args), crypto });
// 古いアプリが `/pair` を 404 で断ったとき、この時刻まではコードで送り、過ぎたら `/pair` を試し直す
// （サービスワーカーが起き直したときも試し直す）。
const PAIR_RETRY_MS = 10 * 60 * 1000;
let legacyUntil = 0;

function linkState() {
  return vault.local.get({ pairingToken: "", extensionKey: "", connectionId: "", extensionKeyObtained: false });
}

// コードを鍵に替える。{ from, id } / "legacy"（古いアプリ）/ null（つながらない）/ HTTP の状態 / UNVERIFIED。
async function exchangeCode(stored, timeoutMs) {
  let response;
  try {
    response = await fetch(`${shared.LOCAL_BASE}/pair`, {
      method: "POST",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
      headers: shared.localHeaders(stored.pairingToken, version(), false),
    });
  } catch {
    return null;
  }
  if (response.status === 404) return stored.extensionKeyObtained ? shared.UNVERIFIED : "legacy";
  if (!response.ok) return response.status;
  const data = await response.json().catch(() => null);
  if (!shared.validKey(data?.key)) return shared.UNVERIFIED;
  const id = await shared.connectionId(crypto.subtle, data.key);
  // そのコードのときに記録した未送信の通知と取得の対応は、この鍵の接続のものとして引き継ぐ。
  const from = normalized(stored.pairingToken);
  const current = await vault.local.get({
    pendingDeliveries: [],
    downloadIntents: [],
    pairingToken: "",
    routeDownloadsDirty: false,
    routeDownloadsDirtyToken: "",
  });
  // 送っている間に別のコードが入力されたら、この鍵は使わない（次の確認で新しいコードを替える）。
  if (normalized(current.pairingToken) !== from) return null;
  const retag = (row) => (row.token === from ? { ...row, token: id } : row);
  const dirtyTokenPatch = current.routeDownloadsDirty && current.routeDownloadsDirtyToken === from
    ? { routeDownloadsDirtyToken: id }
    : {};
  await vault.local.set({
    extensionKey: data.key,
    connectionId: id,
    extensionKeyObtained: true,
    pairingToken: "",
    pendingDeliveries: current.pendingDeliveries.map(retag),
    downloadIntents: current.downloadIntents.map(retag),
    ...dirtyTokenPatch,
  });
  return { from, id };
}

// Bearer に載せる値を決める。{ token, key } か、送れないときは { status }（null はつながらない）。
async function authorize(timeoutMs = 4000) {
  let exchange;
  let stored = await linkState();
  if (!stored.extensionKey && stored.pairingToken && Date.now() >= legacyUntil) {
    const result = await exchangeCode(stored, timeoutMs);
    if (result === "legacy") legacyUntil = Date.now() + PAIR_RETRY_MS;
    else if (result?.id) exchange = result;
    else return { status: result };
    stored = await linkState();
  }
  if (stored.extensionKey) {
    const checked = await verifier.verify(stored.extensionKey);
    if (checked === "ok") return { token: stored.extensionKey, key: true, exchange };
    return { status: checked === "unreachable" ? null : checked === "busy" ? 503 : shared.UNVERIFIED };
  }
  if (stored.pairingToken && !stored.extensionKeyObtained) return { token: stored.pairingToken, key: false };
  return { status: "unpaired" };
}

// 確かめたあとの 401 は、アプリでコードを作り直して鍵が無効になったということ。鍵を捨てて入力を待つ。
async function dropKey(key) {
  verifier.forget();
  const stored = await vault.local.get({ extensionKey: "" });
  if (stored.extensionKey === key) await vault.local.set({ extensionKey: "", connectionId: "" });
}

// 鍵を付けた要求がつながらなかったか 401 なら、確かめた結果は使わない。確かめた相手が答えた 404 などでは
// 捨てない（捨てると要求のたびに hello が飛び、受信口の hello の上限に当たる）。
async function afterKeyRequest(auth, status) {
  if (!auth.key) return;
  if (status === null) verifier.forget();
  if (status === 401) await dropKey(auth.token);
}

function linkError(status) {
  if (status === null) {
    const failure = new Error(`アプリに接続できません。${shared.APP_NAME} を起動してください`);
    failure.unreachable = true;
    return failure;
  }
  if (status === "unpaired") return new Error("アプリとの接続を設定してください");
  const failure = connectError(status);
  failure.status = status;
  return failure;
}

// Chrome は、ホスト権限で送る拡張の GET に Origin を付けない。アプリは Origin で拡張を見分けるので、
// 読み取りも POST で送る（本文なし）。
async function appRequest(path, { body, timeoutMs, destination, automaticPurchase = false } = {}) {
  const auth = await authorize();
  if (!auth.token) throw linkError(auth.status);
  // hello を待つ間の切断・接続先変更・自動登録の解除を送信直前に再確認する。
  if (destination) {
    const current = await vault.local.get(shared.DEFAULTS);
    if (automaticPurchase && current.autoPurchase !== true) throw new Error("購入の自動登録はオフです");
    // 同じ通知で商品登録と完了報告の2回送る場合も、この交換だけは後続に引き継ぐ。
    if (auth.exchange && auth.exchange.from === destination.identity) destination.identity = auth.exchange.id;
    if (!destination.identity || shared.connectionIdentity(current) !== destination.identity ||
        (current.extensionKey || current.pairingToken) !== auth.token) {
      throw new Error("接続が変わりました。記録から送信先を確認してください");
    }
  }
  let response;
  try {
    response = await fetch(`${shared.LOCAL_BASE}${path}`, {
      method: "POST",
      credentials: "omit",
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      headers: shared.localHeaders(auth.token, version(), body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    await afterKeyRequest(auth, null);
    const failure = new Error(`アプリに接続できません。${shared.APP_NAME} を起動してください`);
    // A timeout may mean the app received the request; only a refused connection is safe to retry.
    failure.unreachable = !["TimeoutError", "AbortError"].includes(error?.name);
    throw failure;
  }
  await afterKeyRequest(auth, response.status);
  if (response.ok) noteSeen(response.status);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failure = new Error(data.error || `アプリへ送れませんでした（エラー ${response.status}）`);
    failure.status = response.status;
    throw failure;
  }
  return data;
}

// The last /health body. The app reports there which extension version it placed in its folder.
let lastHealth = null;
// 受信口の状態。数値は HTTP の状態、null はつながらない（またはペアリングしていない）、UNVERIFIED は確かめられない。
async function probe(timeoutMs = 1500) {
  const auth = await authorize(Math.max(timeoutMs, 1500));
  if (!auth.token) return auth.status === "unpaired" ? null : auth.status;
  try {
    const response = await fetch(`${shared.LOCAL_BASE}/health`, {
      method: "POST",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
      headers: shared.localHeaders(auth.token, version(), false),
    });
    await afterKeyRequest(auth, response.status);
    if (response.ok) {
      noteSeen(response.status);
      lastHealth = await response.json().catch(() => ({}));
    }
    return response.status;
  } catch {
    await afterKeyRequest(auth, null);
    return null;
  }
}

// ---- アプリが用意したフォルダの新しい版へ読み込み直す ----

const VERSION_CHECK_MS = 10 * 60 * 1000;

function compareVersions(left, right) {
  const a = String(left).split(".").map(Number);
  const b = String(right).split(".").map(Number);
  for (let index = 0; index < 4; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

// An unpacked extension reloads from its own folder. If that folder is not the app's, the version stays
// the same after one reload; then we stop and tell the user where to load it from, instead of looping.
async function browserUpdates() {
  if (await shared.usesFolderUpdates()) return false;
  const old = await vault.local.get({ extensionUpdate: null, reloadedFor: "" });
  if (old.extensionUpdate || old.reloadedFor) await vault.local.set({ extensionUpdate: null, reloadedFor: "" });
  return true;
}

async function applyUpdate(latest, { reload }) {
  if (await browserUpdates()) return { managed: true };
  const own = version();
  if (typeof latest !== "string" || !/^\d+(\.\d+){0,3}$/.test(latest) || compareVersions(latest, own) <= 0) {
    await vault.local.set({ extensionUpdate: null });
    return { current: true };
  }
  const { reloadedFor } = await vault.local.get({ reloadedFor: "" });
  if (reloadedFor === latest) {
    await vault.local.set({ extensionUpdate: { version: latest, stuck: true } });
    return { stuck: true };
  }
  const job = await readJob();
  if (!reload || job?.state === "running") {
    await vault.local.set({ extensionUpdate: { version: latest, stuck: false } });
    return { pending: true };
  }
  await vault.local.set({ reloadedFor: latest, extensionUpdate: { version: latest, stuck: false } });
  chrome.runtime.reload();
  return { reloading: true };
}

async function checkForUpdate({ force = false } = {}) {
  if (await browserUpdates()) return null;
  const stored = await vault.local.get({ pairingToken: "", extensionKey: "", lastVersionCheck: 0 });
  if (!shared.isPaired(stored)) return null;
  if (!force && Date.now() - stored.lastVersionCheck < VERSION_CHECK_MS) return null;
  await vault.local.set({ lastVersionCheck: Date.now() });
  if (!reachable(await probe())) return null;
  return applyUpdate(lastHealth?.extension, { reload: true });
}

function reachable(status) {
  return typeof status === "number" && status >= 200 && status < 300;
}

function connectError(status) {
  if (status === null) return new Error(`アプリに接続できません。${shared.APP_NAME} を起動してもう一度お試しください`);
  return new Error(shared.connectionState(status, true).message || `アプリとの接続を確認してください（エラー ${status}）`);
}

// 起動しているアプリにはそのまま送る。届かないときだけ vrclibman://import でアプリを起こし、
// 読み取りの /health だけを待つ。送信そのものは繰り返さない。
async function ensureApp({ active = false, keepOnFail = false } = {}) {
  let status = await probe();
  if (status !== null) return status;
  let wake = null;
  try {
    wake = await chrome.tabs.create({ url: shared.WAKE_URL, active });
  } catch {
    // The scheme may be unregistered; the health checks below still decide.
  }
  const started = Date.now();
  while (status === null && Date.now() - started < shared.WAKE_WAIT_MS) {
    await sleep(500);
    status = await probe(1000);
  }
  // Keep a visible launch tab after a failure so the browser's launch prompt can still be accepted.
  if (wake?.id != null && (status !== null || !keepOnFail)) chrome.tabs.remove(wake.id).catch(() => {});
  return status;
}

// ---- offscreen 文書 ----

let creating = null;
async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN)],
  });
  return contexts.length > 0;
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: OFFSCREEN,
        reasons: ["DOM_PARSER", "BLOBS"],
        justification: "BOOTH のページを読み取り、保存用の JSON を作るため",
      })
      .catch((error) => {
        if (!/single offscreen/i.test(error?.message || "")) throw error;
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}
async function toOffscreen(message) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await chrome.runtime.sendMessage({ target: "offscreen", ...message });
    } catch (error) {
      if (attempt >= 4) throw error;
      await sleep(100);
    }
  }
}
async function offscreenRunning(id) {
  if (!(await hasOffscreen())) return false;
  const answer = await toOffscreen({ type: "status" }).catch(() => null);
  return Boolean(answer?.active) && (!id || answer.active === id);
}
function closeOffscreenLater() {
  setTimeout(async () => {
    const job = await readJob();
    if (job?.state === "running") return;
    if (await hasOffscreen()) chrome.offscreen.closeDocument().catch(() => {});
  }, 5 * 60 * 1000);
}

// ---- 読み込みジョブ（進み具合は storage.session に置き、画面はその変化を見る） ----

async function readJob() {
  return (await chrome.storage.session.get({ job: null })).job;
}
async function writeJob(job) {
  await chrome.storage.session.set({ job });
  updateActionBadge().catch(() => {});
}
// Progress and results arrive as separate messages; one queue keeps a late progress note from reviving a finished job.
let jobSerial = Promise.resolve();
function jobLock(run) {
  const next = jobSerial.then(run, run);
  jobSerial = next.catch(() => {});
  return next;
}
function updateJob(id, change) {
  return jobLock(async () => {
    const job = await readJob();
    if (!job || job.id !== id) return null;
    const next = change(job);
    if (next) await writeJob(next);
    return next;
  });
}
function finishJob(id, patch) {
  return updateJob(id, (job) => ({ ...job, ...patch, finishedAt: new Date().toISOString() }));
}
async function addHistory(entry) {
  const { importHistory } = await vault.local.get({ importHistory: [] });
  await vault.local.set({
    importHistory: [{ at: new Date().toISOString(), ...entry }, ...importHistory].slice(0, 20),
  });
}

async function readTabProducts(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "extract-page" });
    if (response?.error) throw new Error(response.error);
    if (Array.isArray(response?.products)) return response.products;
  } catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["extract.js"] });
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.VrcLibManExtract.extractPage(document, location.href),
    });
    return Array.isArray(result?.result) ? result.result : [];
  }
  return [];
}

function dedupe(products) {
  const seen = new Set();
  return (products || []).filter((product) => {
    const id = String(product?.boothId || "");
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function fileHasRealName(filename, downloadableId) {
  const name = String(filename || "").trim();
  if (!name) return false;
  const id = String(downloadableId || "").trim();
  if (id && name === id) return false;
  return !/^\d{4,12}$/.test(name);
}

function countProductFiles(products) {
  let files = 0;
  let namedFiles = 0;
  let unnamedFiles = 0;
  for (const product of Array.isArray(products) ? products : []) {
    for (const file of Array.isArray(product?.downloads) ? product.downloads : []) {
      files += 1;
      if (fileHasRealName(file?.filename, file?.downloadableId)) namedFiles += 1;
      else unnamedFiles += 1;
    }
  }
  return { files, namedFiles, unnamedFiles };
}

async function startJob(message) {
  const kind = message.kind;
  const bridgeCommandId = message.bridgeCommandId ? String(message.bridgeCommandId) : "";
  if (bridgeCommandId) activeBridgeCommands.add(bridgeCommandId);
  let handoffToOffscreen = false;
  let cancelledDuringStart = false;
  let caughtError = null;
  let jobId = "";
  try {
    if (!shared.JOB_LABELS[kind]) throw new Error("この操作には対応していません");
    const current = await readJob();
    if (current?.state === "running" && (await offscreenRunning(current.id))) {
      throw new Error("ほかの読み込みを実行中です。終わるか中止してから、もう一度押してください");
    }
    const stored = await settings();
    const job = { id: crypto.randomUUID(), kind, intervalMs: policy.normalizeIntervalMs(stored.boothIntervalMs), version: version() };
    jobId = job.id;
    const view = {
      id: job.id,
      kind,
      label: shared.JOB_LABELS[kind],
      state: "running",
      line: "準備しています",
      current: 0,
      total: 0,
      count: 0,
      startedAt: new Date().toISOString(),
      ...(bridgeCommandId ? { bridgeCommandId } : {}),
    };
    await jobLock(() => writeJob(view));
    const isStillRunning = async () => {
      const latest = await readJob();
      return Boolean(latest && latest.id === job.id && latest.state === "running");
    };
    if (kind === "page") {
      const tab = await chrome.tabs.get(message.tabId);
      if (!companion.boothUrl(tab.url)) throw new Error("BOOTH の商品ページかライブラリを開いてから実行してください");
      job.products = dedupe(await readTabProducts(tab.id));
      if (job.products.length === 0) throw new Error("このページから商品を見つけられませんでした");
    } else if (kind === "library-new" || kind === "purchases" || kind === "purchases-full") {
      if (!shared.isPaired(stored)) throw new Error("この操作にはアプリとの接続が必要です。ポップアップまたは設定でペアリングコードを保存してください");
      const status = await ensureApp();
      if (!(await isStillRunning())) {
        cancelledDuringStart = true;
        return { ok: true, id: job.id, cancelled: true };
      }
      if (!reachable(status)) throw connectError(status);
      if (kind === "library-new") {
        const data = await appRequest("/known-ids", { timeoutMs: 8000 });
        if (!(await isStillRunning())) {
          cancelledDuringStart = true;
          return { ok: true, id: job.id, cancelled: true };
        }
        job.knownIds = (Array.isArray(data.ids) ? data.ids : []).map(String);
        if (data.files && typeof data.files === "object" && !Array.isArray(data.files)) {
          job.knownFiles = data.files;
        }
      } else {
        const state = await appRequest("/purchases/state", { timeoutMs: 8000 });
        if (!(await isStillRunning())) {
          cancelledDuringStart = true;
          return { ok: true, id: job.id, cancelled: true };
        }
        job.complete = state.complete === true;
        // 見えない文書には鍵もコードも渡さない。アプリへの送信はここ（walk-app）が代わりに行う。
        job.app = true;
      }
    }
    if (!(await isStillRunning())) {
      cancelledDuringStart = true;
      return { ok: true, id: job.id, cancelled: true };
    }
    await ensureOffscreen();
    if (!(await isStillRunning())) {
      cancelledDuringStart = true;
      return { ok: true, id: job.id, cancelled: true };
    }
    const answer = await toOffscreen({ type: "walk", job });
    if (answer?.error) throw new Error(answer.error);
    handoffToOffscreen = true;
    return { ok: true, id: job.id };
  } catch (error) {
    caughtError = error;
    if (jobId) {
      const latest = await readJob();
      if (latest && latest.id === jobId && latest.state === "running") {
        await finishJob(jobId, { state: "error", line: error.message });
      }
    }
    throw error;
  } finally {
    if (bridgeCommandId && !handoffToOffscreen) {
      if (cancelledDuringStart) {
        await reportBridgeResult({ commandId: bridgeCommandId, ok: false, cancelled: true });
      } else if (caughtError) {
        await reportBridgeResult({
          commandId: bridgeCommandId,
          ok: false,
          error: caughtError?.message || "読み込みを開始できませんでした",
        });
      } else {
        activeBridgeCommands.delete(bridgeCommandId);
      }
    }
  }
}

async function cancelJob() {
  const job = await readJob();
  if (!job || job.state !== "running") return { ok: true };
  if (await hasOffscreen()) {
    const answer = await toOffscreen({ type: "walk-cancel", id: job.id }).catch(() => null);
    if (answer?.ok) {
      await updateJob(job.id, (current) => current.state === "running" ? { ...current, line: "中止しています。読んだところまでは残します" } : null);
      return { ok: true };
    }
  }
  await finishJob(job.id, { state: "cancelled", line: "中止しました" });
  if (job.bridgeCommandId) {
    await reportBridgeResult({ commandId: job.bridgeCommandId, ok: false, cancelled: true });
  }
  return { ok: true };
}

// The worker can restart while nothing runs in the offscreen document; never show a dead job as running.
async function recoverJob() {
  const job = await readJob();
  if (job?.state !== "running") return;
  if (Date.now() - Date.parse(job.startedAt) < 20000) return;
  if (await offscreenRunning(job.id)) return;
  await finishJob(job.id, { state: "error", line: "読み込みが中断しました。もう一度実行してください" });
  if (job.bridgeCommandId) {
    reportBridgeResult({
      commandId: job.bridgeCommandId,
      ok: false,
      error: "読み込みが中断しました。もう一度実行してください",
    }).catch(() => {});
  }
}

async function onProgress(message) {
  const updated = await updateJob(message.id, (job) => job.state !== "running" ? null : {
    ...job,
    line: message.line ?? job.line,
    current: message.current ?? job.current,
    total: message.total ?? job.total,
    count: message.count ?? job.count,
  });
  if (updated?.bridgeCommandId) {
    bridgeReport({
      commandId: updated.bridgeCommandId,
      kind: "progress",
      current: Number(updated.current) || 0,
      total: Number(updated.total) || 0,
      message: String(updated.line || ""),
    }).catch(() => {});
  }
}

function sentText(report, count) {
  const parts = [`商品情報を ${count} 件送りました。追加 ${report.inserted ?? 0} 件、更新 ${report.updated ?? 0} 件`];
  if (report.skipped) parts.push(`読み込めなかった商品 ${report.skipped} 件`);
  if (Array.isArray(report.warnings)) parts.push(...report.warnings.slice(0, 3));
  return parts.join("。");
}

async function saveJson(payload) {
  await ensureOffscreen();
  const answer = await toOffscreen({ type: "blob-url", json: JSON.stringify(payload, null, 2) });
  if (!answer?.url) throw new Error("商品情報をファイルに保存できませんでした");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  await chrome.downloads.download({ url: answer.url, filename: `vrclibman-booth-${stamp}.json`, saveAs: true });
  closeOffscreenLater();
}

// 商品情報をアプリへ送る。届かなければアプリを起こして 1 回だけ送り直し、それでも届かなければ JSON を保存する。
async function deliver(products, source, { complete = false } = {}) {
  const stored = await settings();
  const payload = {
    format: "vrclibman.booth-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    source,
    ...(complete ? { complete: true } : {}),
    products,
  };
  if (!shared.isPaired(stored)) {
    await saveJson(payload);
    return { text: "ペアリングコードが未入力なので、商品情報をファイルに保存しました", saved: true };
  }
  const send = async () => {
    const report = await appRequest("/import", { body: payload });
    return { text: sentText(report, products.length), report };
  };
  try {
    return await send();
  } catch (error) {
    if (!error.unreachable) throw error;
  }
  if (reachable(await ensureApp())) {
    try {
      return await send();
    } catch (error) {
      if (!error.unreachable) throw error;
    }
  }
  await saveJson(payload);
  return { text: "アプリに接続できませんでした。商品情報をファイルに保存したので、アプリのインポート画面（「管理・詳細」タブの「JSON ファイルから読み込む」）へドロップしてください", saved: true };
}

async function onResult(message) {
  const job = await readJob();
  if (!job || job.id !== message.id) return;
  closeOffscreenLater();
  if (message.kind === "purchases" || message.kind === "purchases-full") {
    const result = message.purchases || {};
    const base = `購入履歴 ${result.pages || 0} ページ、新しい注文 ${result.added || 0} 件、詳細 ${result.details || 0} 件`;
    const read = Boolean(result.pages || result.details);
    const line = result.cancelled
      ? (read ? `中止しました。${base}` : "中止しました")
      : result.notice
        ? (read ? `${base}。${result.notice}` : result.notice)
        : base;
    if (result.pages || result.details) {
      await addHistory({ kind: message.kind, pages: result.pages || 0, added: result.added || 0, details: result.details || 0, note: result.notice || "" });
    }
    await finishJob(job.id, { state: result.cancelled ? "cancelled" : result.notice ? "error" : "done", line });
    if (job.bridgeCommandId) {
      const hardError = !result.cancelled && !read && Boolean(result.notice);
      await reportBridgeResult({
        commandId: job.bridgeCommandId,
        ok: !result.cancelled && !hardError,
        cancelled: Boolean(result.cancelled),
        notice: hardError ? "" : (result.notice || ""),
        ...(hardError ? { error: result.notice } : {}),
        pages: Number(result.pages) || 0,
        added: Number(result.added) || 0,
        removed: Number(result.removed) || 0,
        details: Number(result.details) || 0,
        skippedDetails: Number(result.skippedDetails) || 0,
      });
    }
    return;
  }
  const products = Array.isArray(message.products) ? message.products : [];
  if (products.length === 0) {
    const empty = job.kind === "page"
      ? "このページから商品を見つけられませんでした"
      : job.kind === "library-new" && message.stopped
        ? "新しい購入はありません"
        : "ライブラリから商品を見つけられませんでした";
    const line = message.cancelled ? "中止しました" : message.error || [empty, message.notice].filter(Boolean).join("。");
    if (!message.cancelled && !message.error) await addHistory({ kind: job.kind, products: 0, pages: message.pages || 0 });
    await finishJob(job.id, { state: message.cancelled ? "cancelled" : message.error ? "error" : "done", line });
    if (job.bridgeCommandId) {
      await reportBridgeResult({
        commandId: job.bridgeCommandId,
        ok: !message.cancelled && !message.error,
        cancelled: Boolean(message.cancelled),
        notice: message.notice || "",
        ...(message.error ? { error: message.error } : {}),
        pages: Number(message.pages) || 0,
        products: 0,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        files: 0,
        namedFiles: 0,
        unnamedFiles: 0,
        stoppedEarly: Boolean(message.stopped),
      });
    }
    return;
  }
  await updateJob(job.id, (current) => current.state === "running" ? { ...current, line: "アプリへ送っています" } : null);
  try {
    const sent = await deliver(products, SOURCES[job.kind] || "current-page", { complete: message.complete === true });
    const notes = [];
    if (job.kind !== "page" && message.pages) notes.push(`${message.pages} ページを確認`);
    if (job.kind === "library-new" && message.stopped) notes.push("前に取り込んだ商品まで来たので、そこで止めました");
    if (message.cancelled) notes.push("中止したので、読んだところまでを送りました");
    if (message.error) notes.push(message.error);
    if (message.notice) notes.push(message.notice);
    const report = sent.report || {};
    const extractedCounts = countProductFiles(products);
    const hasReportDownloads = typeof report.downloads === "number" && Number.isFinite(report.downloads);
    const files = hasReportDownloads ? Math.max(0, Math.floor(report.downloads)) : extractedCounts.files;
    const unnamedFiles = typeof report.unnamedDownloads === "number" && Number.isFinite(report.unnamedDownloads)
      ? Math.max(0, Math.min(files, Math.floor(report.unnamedDownloads)))
      : extractedCounts.unnamedFiles;
    const namedFiles = Math.max(0, files - unnamedFiles);
    await addHistory({
      kind: job.kind,
      products: products.length,
      inserted: report.inserted ?? 0,
      updated: report.updated ?? 0,
      unchanged: report.unchanged ?? 0,
      pages: message.pages || 0,
      complete: message.complete === true && !sent.saved,
      saved: Boolean(sent.saved),
      note: message.error || message.notice || "",
    });
    await finishJob(job.id, {
      state: message.error ? "error" : message.cancelled ? "cancelled" : "done",
      line: [sent.text, ...notes].join("。"),
    });
    if (job.bridgeCommandId) {
      await reportBridgeResult({
        commandId: job.bridgeCommandId,
        ok: !message.error && !message.cancelled && !sent.saved,
        cancelled: Boolean(message.cancelled),
        notice: message.notice || "",
        ...(message.error ? { error: message.error } : sent.saved ? { error: sent.text } : {}),
        pages: Number(message.pages) || 0,
        products: products.length,
        inserted: Number(report.inserted) || 0,
        updated: Number(report.updated) || 0,
        unchanged: Number(report.unchanged) || 0,
        files,
        namedFiles,
        unnamedFiles,
        stoppedEarly: Boolean(message.stopped),
      });
    }
  } catch (error) {
    await finishJob(job.id, { state: "error", line: error.message });
    if (job.bridgeCommandId) {
      await reportBridgeResult({
        commandId: job.bridgeCommandId,
        ok: false,
        error: error.message || "商品情報をアプリへ送れませんでした",
      });
    }
  }
}

// ---- ページからの登録（ダウンロードリンク、「VRCLibMan に登録」） ----

async function importSelected(tabId, pick) {
  const tab = await chrome.tabs.get(tabId);
  if (!companion.boothUrl(tab.url)) throw new Error("BOOTHのページを開いてください");
  const stored = await settings();
  if (!shared.isPaired(stored)) throw new Error("拡張機能のポップアップまたは設定でペアリングコードを保存してください");
  const response = await chrome.tabs.sendMessage(tabId, { type: "extract-page" });
  const product = pick(response?.products);
  if (!product) throw new Error("どの商品のファイルか確認できません。ページを再読み込みしてください");
  // The protocol carries no product data or credentials; the authenticated HTTP request does.
  const status = await ensureApp({ active: true, keepOnFail: true });
  if (!reachable(status)) throw connectError(status);
  // Never replay an import after an ambiguous response. Retry only read-only health checks.
  await appRequest("/import-download", { body: product, timeoutMs: 8000 });
  return { ok: true };
}

// ---- 購入完了ページと購入履歴のページ ----

function cleanCheckout(message, sender) {
  const url = companion.boothUrl(message?.href);
  const orderId = String(message?.orderId || "");
  if (!url || url.hostname !== "checkout.booth.pm" || url.pathname.replace(/\/+$/, "") !== `/orders/${orderId}` || !/^\d{4,12}$/.test(orderId)) return null;
  if (!samePage(sender.url, message.href)) return null;
  const products = (Array.isArray(message.products) ? message.products : [])
    .filter((product) => /^\d{4,12}$/.test(String(product?.boothId || "")) && String(product?.title || "").trim())
    .slice(0, 50)
    .map((product) => ({
      boothId: String(product.boothId),
      title: String(product.title).slice(0, 1000),
      shop: String(product.shop || "").slice(0, 300),
    }));
  return products.length ? { href: bare(url.href), orderId, products } : null;
}

async function queueCheckout(message, sender) {
  const checkout = cleanCheckout(message, sender);
  if (!checkout) return { ok: false };
  const stored = await settings();
  if (stored.autoPurchase !== true || !shared.isPaired(stored)) return { ok: true, skipped: true };
  if (stored.checkoutSeen.includes(checkout.orderId)) return { ok: true, skipped: true };
  const id = `checkout-${checkout.orderId}`;
  await vault.local.set({
    checkoutSeen: [checkout.orderId, ...stored.checkoutSeen].slice(0, 200),
    pendingDeliveries: [...stored.pendingDeliveries.filter((row) => row.id !== id), {
      id,
      kind: "checkout",
      token: shared.connectionIdentity(stored),
      checkout,
    }],
  });
  updateActionBadge().catch(() => {});
  return { ok: true };
}

// 購入完了ページからの自動追加取得（注文詳細・購入ライブラリ）は行わない。
// 利用者が明示的に「購入履歴を読み込む」「購入したファイルを読み込む」を実行したときだけ取得する。

// 購入履歴の読み込み（見えない文書）からの、アプリへの送信。経路は購入履歴の 4 つだけで、走っている
// 購入履歴の読み込みのものだけを受ける。
const WALK_APP_PATHS = ["/purchases/list", "/purchases/pending", "/purchases/detail", "/purchases/finish"];
async function walkApp(message) {
  const job = await readJob();
  if (!job || job.id !== message.id || job.state !== "running" || (job.kind !== "purchases" && job.kind !== "purchases-full") || !WALK_APP_PATHS.includes(message.path)) {
    throw new Error("この操作には対応していません");
  }
  try {
    return { ok: true, data: await appRequest(message.path, { body: message.body, timeoutMs: 15000 }) };
  } catch (error) {
    throw new Error(error.unreachable ? "アプリに接続できなくなったため、ここまでで止めました" : error.message);
  }
}

// 購入履歴のページから届いたものは、購入完了ページ（cleanCheckout）と同じく形と量を確かめてから送る。
// 送り元は accounts.booth.pm の購入履歴の一覧か注文 1 件の詳細だけ。値は purchase-extract.js が作る形に限る。
const ORDER_STATES = ["confirmed", "cancelled", "pending", "unknown"];
const ORDERED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/;
function cleanText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}
function cleanYen(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function cleanOrderedAt(value) {
  return typeof value === "string" && ORDERED_AT.test(value) ? value : null;
}
function cleanListedOrder(order) {
  const orderId = String(order?.orderId ?? "");
  if (!/^\d{4,12}$/.test(orderId) || !ORDER_STATES.includes(order?.state)) return null;
  return { orderId, state: order.state, orderedAt: cleanOrderedAt(order.orderedAt), title: cleanText(order.title, 1000) };
}
function cleanOrderItem(item) {
  const boothId = String(item?.boothId ?? "");
  const name = cleanText(item?.name, 1000);
  if (!/^\d{4,12}$/.test(boothId) || !name.trim()) return null;
  const quantity = Number.isSafeInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 9999 ? item.quantity : 1;
  return { boothId, name, shop: cleanText(item.shop, 1000), priceYen: cleanYen(item.priceYen), boostYen: cleanYen(item.boostYen), quantity };
}
function cleanOrdersPage(message, sender) {
  const url = companion.boothUrl(message?.href);
  if (!url || url.hostname !== "accounts.booth.pm" || bare(sender.url) !== bare(message.href)) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (message.kind === "list") {
    if (path !== "/orders") return null;
    const orders = (Array.isArray(message.orders) ? message.orders : []).slice(0, 100).map(cleanListedOrder).filter(Boolean);
    return orders.length ? { path: "/purchases/list", body: { href: bare(url.href), orders, passive: true } } : null;
  }
  if (message.kind === "detail") {
    const orderId = /^\/orders\/(\d{4,12})$/.exec(path)?.[1];
    const detail = message.detail;
    if (!orderId || !detail || typeof detail !== "object" || String(detail.orderId ?? "") !== orderId) return null;
    if (!ORDER_STATES.includes(detail.state)) return null;
    const items = (Array.isArray(detail.items) ? detail.items : []).slice(0, 200).map(cleanOrderItem).filter(Boolean);
    const clean = {
      orderId,
      state: detail.state,
      orderedAt: cleanOrderedAt(detail.orderedAt),
      totalYen: cleanYen(detail.totalYen),
      gift: detail.gift === true,
      items,
    };
    if (!clean.orderedAt && items.length === 0) return null;
    return { path: "/purchases/detail", body: { href: bare(url.href), detail: clean } };
  }
  return null;
}

function needToken(stored) {
  if (!shared.isPaired(stored)) throw new Error("この操作にはアプリとの接続が必要です。ポップアップまたは設定でペアリングコードを保存してください");
}

async function askTab(tabId, type) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type });
  } catch {
    throw new Error("ページを読めませんでした。ページを再読み込みしてから、もう一度押してください");
  }
}

// 手動送信・再閲覧で送れた注文を次のアラームで再送しない。呼び出し元は exclusive 内。
async function forgetDeliveredOrder(id, identity) {
  const current = await settings();
  const pendingDeliveries = current.pendingDeliveries.filter(row => (row.orderKey || row.id) !== id || row.token !== identity);
  if (pendingDeliveries.length !== current.pendingDeliveries.length) {
    await vault.local.set({ pendingDeliveries });
  }
}

// 本人が押した「この購入を登録」。自動登録の設定に関わらず、開いている購入完了ページの 1 件だけを送る。
async function manualCheckout(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = companion.boothUrl(tab.url);
  if (!url || url.hostname !== "checkout.booth.pm") throw new Error("購入完了ページを開いてから実行してください");
  const stored = await settings();
  needToken(stored);
  const page = await askTab(tabId, "manual-checkout");
  const checkout = cleanCheckout(page || {}, { url: tab.url });
  if (!checkout) throw new Error("このページから購入した商品を読めませんでした。購入完了ページで押してください");
  const status = await ensureApp();
  if (!reachable(status)) throw connectError(status);
  const destination = { identity: shared.connectionIdentity(await linkState()) };
  const result = await appRequest("/purchases/checkout", { body: checkout, timeoutMs: 8000, destination });
  await forgetDeliveredOrder(`checkout-${checkout.orderId}`, destination.identity);
  const current = await settings();
  if (!current.checkoutSeen.includes(checkout.orderId)) {
    await vault.local.set({ checkoutSeen: [checkout.orderId, ...current.checkoutSeen].slice(0, 200) });
  }
  await addHistory({ kind: "manual-checkout", products: checkout.products.length, inserted: result.registered || 0 });
  return { ok: true, text: `購入を登録しました（商品 ${checkout.products.length} 件）` };
}

// 本人が押した「この注文だけを送る」。開いている注文の詳細を購入履歴へ送り、ページにダウンロードのある
// 商品があれば、その商品情報（商品 ID・名前・ショップ・ファイル名）も送る。贈ったギフトの商品は送らない。
async function manualOrderDetail(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = companion.boothUrl(tab.url);
  const orderId = url && url.hostname === "accounts.booth.pm" ? /^\/orders\/(\d{4,12})\/?$/.exec(url.pathname)?.[1] : "";
  if (!orderId) throw new Error("注文の詳細を開いてから実行してください");
  const stored = await settings();
  needToken(stored);
  const page = await askTab(tabId, "manual-order-detail");
  // 自動で送るときと同じく、注文番号・状態・商品・金額の形を確かめたものだけを送る。
  const cleaned = page?.detail && String(page.detail.orderId) === orderId
    ? cleanOrdersPage({ kind: "detail", href: page.href, detail: page.detail }, { url: tab.url })
    : null;
  if (!cleaned) {
    throw new Error("この注文の詳細を読めませんでした。BOOTH のページ構造が変わった可能性があります");
  }
  const status = await ensureApp();
  if (!reachable(status)) throw connectError(status);
  const destination = { identity: shared.connectionIdentity(await linkState()) };
  await appRequest(cleaned.path, { body: cleaned.body, timeoutMs: 8000, destination });
  await forgetDeliveredOrder(`orders-detail-${orderId}`, destination.identity);
  const parts = ["この注文を購入履歴に送りました"];
  let products = [];
  if (cleaned.body.detail.gift !== true) {
    products = dedupe(await readTabProducts(tabId).catch(() => [])).filter((product) => (product.downloads || []).length > 0);
  }
  let report = {};
  if (products.length > 0) {
    const sent = await deliver(products, "current-page");
    report = sent.report || {};
    parts.push(sent.text);
  }
  await addHistory({ kind: "manual-order-detail", products: products.length, inserted: report.inserted ?? 0, updated: report.updated ?? 0 });
  return { ok: true, text: parts.join("。") };
}

async function ordersPage(message, sender) {
  const stored = await settings();
  if (stored.autoPurchase !== true || !shared.isPaired(stored)) return { ok: true };
  const destination = { identity: shared.connectionIdentity(stored) };
  const page = cleanOrdersPage(message, sender);
  if (!page) return { ok: false };
  const job = await readJob();
  if (job?.state === "running" && (job.kind === "purchases" || job.kind === "purchases-full")) return { ok: true };
  const { path, body } = page;
  const id = message.kind === "detail"
    ? `orders-detail-${body.detail.orderId}`
    : `orders-list-${body.orders[0].orderId}`;
  try {
    await appRequest(path, { body, timeoutMs: 8000, destination, automaticPurchase: true });
    await forgetDeliveredOrder(id, destination.identity);
  } catch (error) {
    if (error?.unreachable) {
      const current = await settings();
      if (current.autoPurchase !== true || !destination.identity || shared.connectionIdentity(current) !== destination.identity) return { ok: true };
      const previous = current.pendingDeliveries.find(row =>
        (row.orderKey || row.id) === id && row.token === destination.identity);
      const conflict = current.pendingDeliveries.some(row => row.id === id);
      // 他の接続で同じページを開いても、その保留分を置き換えない。
      const entry = {
        id: previous?.id || (conflict ? crypto.randomUUID() : id),
        orderKey: id,
        kind: "orders-page",
        token: destination.identity,
        path,
        body,
        lastError: error.message,
      };
      await vault.local.set({
        pendingDeliveries: [...current.pendingDeliveries.filter(row => row.id !== entry.id), entry],
      });
      updateActionBadge().catch(() => {});
    }
  }
  return { ok: true };
}

// ---- 取得の追跡と、アプリへの未送信通知 ----

async function markLog(notificationId, state, message) {
  if (!notificationId) return;
  const { downloadLog } = await vault.local.get({ downloadLog: [] });
  if (!downloadLog.some((row) => row.id === notificationId)) return;
  await vault.local.set({
    downloadLog: downloadLog.map((row) => row.id === notificationId ? { ...row, state, message, at: new Date().toISOString() } : row),
  });
}

async function addDownloadErrorLog(id, filename, variation, boothId, message) {
  const { downloadLog } = await vault.local.get({ downloadLog: [] });
  const filtered = downloadLog.filter((row) => row.id !== id);
  await vault.local.set({
    downloadLog: [{
      id,
      filename: filename || "ダウンロードしたファイル",
      variation: variation || "",
      boothId: boothId || "",
      state: "error",
      message,
      at: new Date().toISOString(),
    }, ...filtered].slice(0, 30),
  });
}

// アプリが内容を受け付けなかった送信（4xx。認証・時間切れ・回数制限は除く）。送り直しても通らないので、
// 1 分ごとの自動の送り直しから外し、サイドパネルで本人が「再送」か「取り消す」を選ぶ。
function permanentRejection(error) {
  const status = Number(error?.status);
  return status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
}

function isNonDownloadEntry(entry) {
  return entry.kind === "checkout" || entry.kind === "order-detail" || entry.kind === "orders-page";
}

async function flush({ ids = null, includePermanent = false } = {}) {
  const stored = await settings();
  if (!shared.isPaired(stored)) return;
  let failure = "";
  // 通知は記録したときの接続（鍵から作った印、古い経路ではコード）にだけ送る。別の接続のものは保留する。
  const identity = shared.connectionIdentity(stored);
  const destination = { identity };
  for (const entry of stored.pendingDeliveries) {
    if (entry.kind === "order-detail") {
      // 以前の版で残った注文詳細の自動再取得は BOOTH へ取りに行かず未送信から外す。
      const current = await settings();
      await vault.local.set({ pendingDeliveries: current.pendingDeliveries.filter((row) => row.id !== entry.id) });
      continue;
    }
    if (entry.token !== identity) continue;
    if (ids && !ids.includes(entry.id)) continue;
    // 「再送」で個別に選んだ注文だけは自動登録オフでも送れる。一括再試行は対象外。
    const automaticPurchase = isNonDownloadEntry(entry) && !ids;
    if (automaticPurchase && stored.autoPurchase !== true) continue;
    if (entry.permanentError && !includePermanent) continue;
    const delivery = { timeoutMs: 8000, destination, automaticPurchase };
    try {
      if (entry.kind === "checkout") {
        const result = await appRequest("/purchases/checkout", { body: entry.checkout, ...delivery });
        await addHistory({ kind: "checkout", products: entry.checkout.products.length, inserted: result.registered || 0 });
      } else if (entry.kind === "orders-page") {
        if (!["/purchases/list", "/purchases/detail"].includes(entry.path)) throw new Error("送信先が不正です");
        await appRequest(entry.path, { body: entry.body, ...delivery });
      } else {
        if (entry.product) {
          await appRequest("/import", { body: { format: "vrclibman.booth-export", version: 1, products: [entry.product] }, ...delivery });
        }
        await appRequest("/download-finished", { body: entry.notice, ...delivery });
        if (entry.notice?.bridgeCommandId) {
          activeBridgeCommands.delete(String(entry.notice.bridgeCommandId));
        }
        await markLog(entry.notice?.notificationId, "done", "ライブラリに移しました");
      }
      const current = await settings();
      await vault.local.set({ pendingDeliveries: current.pendingDeliveries.filter((row) => row.id !== entry.id) });
    } catch (error) {
      failure ||= error.message;
      const current = await settings();
      const permanent = permanentRejection(error);
      await vault.local.set({
        pendingDeliveries: current.pendingDeliveries.map((row) => {
          if (row.id !== entry.id) return row;
          const next = { ...row, lastError: error.message };
          if (permanent) next.permanentError = error.message;
          else delete next.permanentError;
          return next;
        }),
      });
      if (!isNonDownloadEntry(entry)) await markLog(entry.notice?.notificationId, "pending", error.message);
    }
  }
  await vault.local.set({ deliveryError: failure });
  updateActionBadge().catch(() => {});
}

// サイドパネルの「再送」。アプリが断った記録も、本人が押したときは 1 回送り直す。
// forceCurrent が true のときは、前の接続の記録も現在の接続へ付け替えて再送する。
async function retryDelivery(id, { forceCurrent = false } = {}) {
  const key = String(id || "");
  const stored = await settings();
  const target = stored.pendingDeliveries.find((row) => row.id === key);
  if (!target) return { ok: true };
  if (forceCurrent && shared.isPaired(stored)) {
    const identity = shared.connectionIdentity(stored);
    if (target.token !== identity) {
      await vault.local.set({
        pendingDeliveries: stored.pendingDeliveries.map((row) => row.id === key ? { ...row, token: identity } : row),
      });
    }
  }
  await flush({ ids: [key], includePermanent: true });
  const current = await settings();
  const left = current.pendingDeliveries.find((row) => row.id === key);
  return left ? { ok: false, error: left.permanentError || left.lastError || "送れませんでした" } : { ok: true };
}

// サイドパネルの「取り消す」。送らずに未送信の記録から外す（ファイルや商品はそのまま）。
async function dismissDelivery(id) {
  const key = String(id || "");
  const stored = await settings();
  const entry = stored.pendingDeliveries.find((row) => row.id === key);
  if (!entry) return { ok: true };
  await vault.local.set({ pendingDeliveries: stored.pendingDeliveries.filter((row) => row.id !== key) });
  if (!isNonDownloadEntry(entry)) await markLog(entry.notice?.notificationId, "error", "送らずに取り消しました");
  if (entry.notice?.bridgeCommandId) {
    reportBridgeResult({
      commandId: entry.notice.bridgeCommandId,
      ok: false,
      errorKind: "cancelled",
      error: "送らずに取り消しました",
    }).catch(() => {});
  }
  updateActionBadge().catch(() => {});
  return { ok: true };
}

async function queueNotice(notice, intent, downloadId) {
  const stored = await settings();
  const profile = await vault.local.get({ deliveryProfile: "" });
  const namespace = profile.deliveryProfile || crypto.randomUUID();
  if (!profile.deliveryProfile) await vault.local.set({ deliveryProfile: namespace });
  const id = `${namespace}-${downloadId}`;
  const skipImport = Boolean(intent?.bridgeCommandId || intent?.recordedOnly);
  if (!stored.pendingDeliveries.some((row) => row.id === id)) {
    await vault.local.set({
      pendingDeliveries: [...stored.pendingDeliveries, {
        id,
        token: intent?.token || shared.connectionIdentity(stored),
        product: skipImport ? undefined : intent?.product,
        notice: {
          ...notice,
          variation: intent?.file.variation || "",
          ...(intent ? { downloadableId: intent.file.downloadableId } : {}),
          ...(intent?.bridgeCommandId ? { bridgeCommandId: intent.bridgeCommandId } : {}),
          notificationId: id,
        },
      }],
    });
  }
  if (!stored.downloadLog.some((row) => row.id === id)) {
    await vault.local.set({
      downloadLog: [{
        id,
        filename: notice.filename,
        variation: intent?.file.variation || "",
        boothId: notice.boothId,
        state: "pending",
        message: "アプリへ通知しています",
        at: new Date().toISOString(),
      }, ...stored.downloadLog].slice(0, 30),
    });
  }
  // Remove an intent only once its completed notice is durable.
  if (intent) await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.id !== intent.id) });
  updateActionBadge().catch(() => {});
}

const UNROUTED_MAX = 50;
const UNROUTED_MESSAGE = "保存先の決定が先だったため、ブラウザのダウンロードフォルダへ保存されました（自動整理の対象外）";
const unroutedBoothDownloads = new Map();

async function persistUnroutedDownloads() {
  try {
    await chrome.storage.session.set({ unroutedBoothDownloads: [...unroutedBoothDownloads.values()].slice(-UNROUTED_MAX) });
  } catch {
    // テスト環境などで session 書き込みに失敗してもメモリ保持で継続する。
  }
}

async function loadUnroutedDownloads() {
  if (unroutedBoothDownloads.size > 0) return;
  try {
    const stored = await chrome.storage.session.get({ unroutedBoothDownloads: [] });
    for (const row of Array.isArray(stored.unroutedBoothDownloads) ? stored.unroutedBoothDownloads : []) {
      if (row && row.downloadId != null) unroutedBoothDownloads.set(row.downloadId, row);
    }
  } catch {
    // 無視する。
  }
}

async function recordUnroutedBoothDownload(entry) {
  await loadUnroutedDownloads();
  unroutedBoothDownloads.delete(entry.downloadId);
  unroutedBoothDownloads.set(entry.downloadId, entry);
  while (unroutedBoothDownloads.size > UNROUTED_MAX) {
    const oldestKey = unroutedBoothDownloads.keys().next().value;
    unroutedBoothDownloads.delete(oldestKey);
  }
  await persistUnroutedDownloads();
}

async function findUnroutedByDownloadId(downloadId) {
  await loadUnroutedDownloads();
  return unroutedBoothDownloads.get(downloadId) || null;
}

async function findUnroutedByDownloadableId(downloadableId) {
  await loadUnroutedDownloads();
  const id = String(downloadableId || "");
  if (!id) return null;
  const now = Date.now();
  let matched = null;
  for (const row of unroutedBoothDownloads.values()) {
    if (row.downloadableId !== id) continue;
    const started = Date.parse(row.startedAt || "");
    if (Number.isFinite(started) && now - started > UNBOUND_INTENT_MS) continue;
    matched = row;
  }
  return matched;
}

async function upsertUnroutedLog(entry, meta = {}) {
  if (!entry || entry.downloadId == null) return;
  const logId = `unrouted-${entry.downloadId}`;
  const { downloadLog } = await vault.local.get({ downloadLog: [] });
  const existing = downloadLog.find((row) => row.id === logId);
  const nextRow = {
    id: logId,
    status: "unrouted",
    state: "unrouted",
    downloadId: entry.downloadId,
    downloadableId: entry.downloadableId || existing?.downloadableId || "",
    filename: meta.filename || existing?.filename || entry.filename || "ダウンロードしたファイル",
    variation: meta.variation || existing?.variation || "",
    title: meta.title || existing?.title || "",
    boothId: meta.boothId || existing?.boothId || "",
    message: UNROUTED_MESSAGE,
    at: new Date().toISOString(),
  };
  await vault.local.set({
    downloadLog: [nextRow, ...downloadLog.filter((row) => row.id !== logId)].slice(0, 30),
  });
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  let settled = false;
  const finish = (decision) => {
    if (!settled) {
      settled = true;
      decision ? suggest(decision) : suggest();
    }
  };
  if (!companion.boothUrl(item.url)) {
    suggest();
    return;
  }
  settings().then((stored) => {
    if (!shared.isPaired(stored)) return finish(null);
    const id = companion.downloadId(item.url);
    const intents = stored.downloadIntents.filter((row) => row.file.downloadableId === id && (row.downloadId == null || row.downloadId === item.id));
    if (intents.length === 1) {
      const intent = intents[0];
      const explicitName = companion.hasExplicitExtension(intent.file.filename);
      if (explicitName) {
        finish({ filename: `VRCLibMan/${intent.product.boothId}/${intent.file.filename}`, conflictAction: "uniquify" });
        exclusive(async () => {
          const current = await settings();
          await vault.local.set({
            downloadIntents: current.downloadIntents.map((row) => row.id === intent.id ? { ...row, downloadId: item.id } : row),
          });
        }).catch(() => {});
      } else {
        const actualName = route.safeDownloadName(item.filename || item.finalUrl || "");
        if (actualName && companion.isAsset(actualName)) {
          finish({ filename: `VRCLibMan/${intent.product.boothId}/${actualName}`, conflictAction: "uniquify" });
          exclusive(async () => {
            const current = await settings();
            await vault.local.set({
              downloadIntents: current.downloadIntents.map((row) => row.id === intent.id
                ? { ...row, downloadId: item.id, file: { ...row.file, filename: actualName } }
                : row),
            });
          }).catch(() => {});
        } else {
          // 仮ファイル名で開始したが、実ファイル名が許可形式でないため自動整理フォルダには配置しない。
          finish(null);
          exclusive(async () => {
            const current = await settings();
            await vault.local.set({
              downloadIntents: current.downloadIntents.map((row) => row.id === intent.id
                ? { ...row, downloadId: item.id, unsupportedActualName: actualName || String(item.filename || "") }
                : row),
            });
          }).catch(() => {});
        }
      }
    } else {
      const decision = route.decideFilename(item, stored.routeDownloads);
      finish(decision);
      if (!decision && stored.routeDownloads === true && shared.isPaired(stored) && id) {
        const candidateName = route.safeDownloadName(item.filename || "");
        if (!candidateName || companion.isAllowedDownloadName(candidateName)) {
          exclusive(() => recordUnroutedBoothDownload({
            downloadId: item.id,
            downloadableId: id,
            filename: candidateName || String(item.filename || ""),
            url: String(item.url || ""),
            startedAt: item.startTime || new Date().toISOString(),
          })).catch(() => {});
        }
      }
    }
  }).catch(() => finish(null));
  return true;
});

function isAgeGateUrl(href) {
  try {
    const url = new URL(String(href || ""));
    const path = url.pathname.toLowerCase();
    const query = url.search.toLowerCase();
    if (/age[_-]?verif|adult[_-]?confirm|confirm[_-]?age/i.test(path) || /age[_-]?verif|adult[_-]?confirm/i.test(query)) return true;
    const bounded = /(?:^|[^a-z0-9])r-?18(?:[^a-z0-9]|$)/i;
    return bounded.test(path) || bounded.test(query);
  } catch {
    return false;
  }
}

function downloadErrorKind(item) {
  const err = String(item?.error || "");
  if (err === "SERVER_BAD_CONTENT") return "gone";
  if (err === "USER_CANCELED") return "cancelled";
  if (err === "SERVER_UNAUTHORIZED" || err === "SERVER_FORBIDDEN") return "login";
  return "failed";
}

async function handleDownload(item, { skipFlush = false } = {}) {
  if (!companion.boothUrl(item?.url)) return;
  if (item?.state === "interrupted") {
    const stored = await settings();
    const intent = stored.downloadIntents.find((row) => row.downloadId === item.id);
    if (intent) {
      // 再開できる中断は取得中の行（サイドパネル）が知らせる。再開できないときだけ記録に失敗として残す。
      // `deliveryError` はアプリへの送信の失敗だけに使う（ここで書くと、送るものが無いあいだ消えずに残るため）。
      if (!item.canResume) {
        stopBridgeDownloadMonitor(item.id);
        await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.downloadId !== item.id) });
        await addDownloadErrorLog(
          `interrupted-${item.id}`,
          intent.file.filename,
          intent.file.variation,
          intent.product.boothId,
          "取得が中止されました。必要ならファイルを選び直してください。",
        );
        if (intent.bridgeCommandId) {
          await reportBridgeResult({
            commandId: intent.bridgeCommandId,
            ok: false,
            errorKind: downloadErrorKind(item),
          });
        }
      }
    }
    return;
  }
  if (!item || item.state !== "complete") return;
  const stored = await settings();
  const intent = stored.downloadIntents.find((row) => row.downloadId === item.id);
  if (intent?.bridgeCommandId) stopBridgeDownloadMonitor(item.id);
  if (/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(item.mime || "")) {
    if (intent) {
      await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.id !== intent.id) });
    }
    const notice = route.completionNotice(item);
    if (intent || (notice && stored.routeDownloads && shared.isPaired(stored))) {
      await addDownloadErrorLog(
        `html-${item.id}`,
        intent?.file.filename || notice?.filename || "ダウンロードしたファイル",
        intent?.file.variation || "",
        intent?.product.boothId || notice?.boothId || "",
        "ファイルの代わりにログイン画面などが届きました。BOOTH にログインしているか確認してください。",
      );
    }
    if (intent?.bridgeCommandId) {
      await reportBridgeResult({
        commandId: intent.bridgeCommandId,
        ok: false,
        errorKind: isAgeGateUrl(item.finalUrl) ? "age_gate" : "login",
      });
    }
    return;
  }
  if (intent) {
    const actualName = route.safeDownloadName(item.filename || "");
    if (!actualName || !companion.isAsset(actualName)) {
      await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.id !== intent.id) });
      await addDownloadErrorLog(
        `unsupported-${item.id}`,
        actualName || intent.file.filename || "ダウンロードしたファイル",
        intent.file.variation || "",
        intent.product.boothId || "",
        "このファイル形式は自動整理の対象外です。ブラウザのダウンロードフォルダを確認してください。",
      );
      if (intent.bridgeCommandId) {
        await reportBridgeResult({
          commandId: intent.bridgeCommandId,
          ok: false,
          errorKind: "unsupported",
          error: "このファイル形式は自動整理の対象外です",
        });
      }
      return;
    }
  }
  let notice = route.completionNotice(item);
  if (!notice || (!intent && (!stored.routeDownloads || !shared.isPaired(stored)))) {
    if (intent?.bridgeCommandId) {
      await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.id !== intent.id) });
      await reportBridgeResult({
        commandId: intent.bridgeCommandId,
        ok: false,
        errorKind: "failed",
        error: "ダウンロードしたファイルを確認できませんでした",
      });
    } else if (!intent && stored.routeDownloads && shared.isPaired(stored)) {
      const unrouted = await findUnroutedByDownloadId(item.id);
      if (unrouted) {
        const actualName = route.safeDownloadName(item.filename || "") || unrouted.filename;
        if (!actualName || companion.isAsset(actualName)) {
          await upsertUnroutedLog(unrouted, { filename: actualName });
        }
      }
    }
    return;
  }
  // Staged product ID must agree with the exact clicked file's product.
  if (intent && intent.product.boothId !== notice.boothId) {
    if (intent.bridgeCommandId) {
      await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.id !== intent.id) });
      await reportBridgeResult({
        commandId: intent.bridgeCommandId,
        ok: false,
        errorKind: "failed",
        error: "ダウンロードした商品のIDが一致しませんでした",
      });
    }
    return;
  }
  if (!intent) {
    const session = await chrome.storage.session.get({ pageNotes: [] });
    const note = session.pageNotes.find((row) => row.boothId === notice.boothId);
    if (note) notice = { ...notice, title: note.title || "", ...(note.isFree ? { isFree: true } : {}), ...(note.isAdult ? { isAdult: true } : {}) };
  }
  if (intent?.bridgeCommandId) {
    bridgeReport({
      commandId: intent.bridgeCommandId,
      kind: "download-progress",
      phase: "moving",
      message: "ライブラリへ移しています",
    }).catch(() => {});
  }
  await queueNotice({ ...notice, startedAt: item.startTime || intent?.startedAt || "" }, intent, item.id);
  if (!skipFlush) await flush();
}

chrome.downloads.onChanged.addListener((delta) => {
  if (["complete", "interrupted"].includes(delta.state?.current)) {
    exclusive(async () => {
      const [item] = await chrome.downloads.search({ id: delta.id });
      await handleDownload(item);
    }).catch(() => {});
  }
});

async function reconcile({ includePermanent = false } = {}) {
  await pruneIntents({ flushNow: false });
  const stored = await settings();
  for (const intent of stored.downloadIntents) {
    const items = intent.downloadId == null
      ? await chrome.downloads.search({ url: intent.url, startedAfter: intent.startedAt, limit: 10 })
      : await chrome.downloads.search({ id: intent.downloadId });
    // Never infer a mapping when several downloads match a recovered intent.
    if (items.length === 1) {
      if (intent.downloadId == null) {
        const current = await settings();
        await vault.local.set({ downloadIntents: current.downloadIntents.map((row) => row.id === intent.id ? { ...row, downloadId: items[0].id } : row) });
      }
      await handleDownload(items[0]);
    }
  }
  await flush({ includePermanent });
}

// 取得の記録の後片付け。ダウンロードに結び付かないまま 5 分たった記録と、ブラウザの一覧から消えた・
// 取得中でなくなったダウンロードの記録を消す（残ると同じファイルを「取得中」として二度と取得できない）。
// 再開できる中断だけは残す。完了したものは handleDownload が先に知らせを残してから消す。
const UNBOUND_INTENT_MS = 5 * 60 * 1000;
async function pruneIntents({ flushNow = true } = {}) {
  const stored = await settings();
  const now = Date.now();
  const stale = new Set();
  let queued = false;
  for (const intent of stored.downloadIntents) {
    if (intent.downloadId == null) {
      const started = Date.parse(intent.startedAt || "");
      if (!Number.isFinite(started) || now - started > UNBOUND_INTENT_MS) stale.add(intent.id);
      continue;
    }
    const [item] = await chrome.downloads.search({ id: intent.downloadId }).catch(() => [null]);
    if (item?.state === "in_progress") continue;
    // 再開できる中断は、ブラウザのダウンロード画面で再開できるので、取得中の行として残す。
    if (item?.state === "interrupted" && item.canResume) continue;
    // 完了・再開できない中断は、先に知らせや失敗の記録を残す（残せないもの、ID が合わないものも記録は消す）。
    if (item?.state === "complete" || item?.state === "interrupted") {
      await handleDownload(item, { skipFlush: true }).catch(() => {});
      if (item.state === "complete") queued = true;
    }
    stale.add(intent.id);
  }
  if (stale.size > 0) {
    const current = await settings();
    await vault.local.set({ downloadIntents: current.downloadIntents.filter((row) => !stale.has(row.id)) });
  }
  if (flushNow && queued) await flush().catch(() => {});
}

chrome.downloads.onErased?.addListener((downloadId) => {
  exclusive(async () => {
    const stored = await settings();
    const removed = stored.downloadIntents.filter((row) => row.downloadId === downloadId);
    if (removed.length === 0) return;
    stopBridgeDownloadMonitor(downloadId);
    await vault.local.set({ downloadIntents: stored.downloadIntents.filter((row) => row.downloadId !== downloadId) });
    for (const intent of removed) {
      if (intent.bridgeCommandId) {
        reportBridgeResult({ commandId: intent.bridgeCommandId, ok: false, errorKind: "cancelled" }).catch(() => {});
      }
    }
  }).catch(() => {});
});

function eligibleFile(selected) {
  return selected && /^\d{4,12}$/.test(selected.product.boothId)
    && route.safeDownloadName(selected.file.filename) === selected.file.filename
    && companion.isAllowedDownloadName(selected.file.filename);
}

// ページ起点・サイドパネル起点・アプリ起点のすべてで共通の重複ダウンロード判定。
async function hasActiveDownload(stored, { downloadableId, boothId = "", variation = "", filename = "" }) {
  const id = String(downloadableId || "").trim();
  const cleanBoothId = String(boothId || "").trim();
  const cleanVariation = String(variation || "");
  const cleanFilename = String(filename || "").trim();
  const intents = Array.isArray(stored.downloadIntents) ? stored.downloadIntents : [];
  if (intents.some((row) => {
    if (id && row?.file?.downloadableId === id) return true;
    if (cleanBoothId && cleanFilename
      && String(row?.product?.boothId || "") === cleanBoothId
      && String(row?.file?.variation || "") === cleanVariation
      && String(row?.file?.filename || "") === cleanFilename) {
      return true;
    }
    return false;
  })) {
    return true;
  }
  if (id) {
    const url = `https://booth.pm/downloadables/${id}`;
    try {
      const active = await chrome.downloads.search({ url, state: "in_progress" });
      if (Array.isArray(active) && active.some((row) => row?.state === "in_progress" && companion.downloadId(row.url) === id)) {
        return true;
      }
    } catch {
      // 検索失敗時は intents 判定の結果を使う。
    }
  }
  return false;
}

function downloadOptionsFor(url, boothId, safeName) {
  if (companion.hasExplicitExtension(safeName)) {
    return { url, filename: `VRCLibMan/${boothId}/${safeName}`, conflictAction: "uniquify" };
  }
  // 数字だけの仮ファイル名など拡張子が無いときはサーバーの実ファイル名を受け取り、onDeterminingFilename で検査・配置する。
  return { url, conflictAction: "uniquify" };
}

// Reachable only from an explicit file button: our popup, or a trusted click on our button in the page.
async function startDownload(tabId, downloadableId) {
  const tab = await chrome.tabs.get(tabId);
  if (!companion.boothUrl(tab.url)) throw new Error("BOOTHの商品ページかライブラリを開いてください");
  const response = await chrome.tabs.sendMessage(tab.id, { type: "extract-page" });
  const selected = companion.choose(response?.products, downloadableId);
  if (!selected) throw new Error("どのファイルか確認できません。ページを再読み込みしてください");
  if (!eligibleFile(selected)) throw new Error("このファイルはここからは取得できません");
  const { product, file } = selected;
  await pruneIntents();
  const stored = await settings();
  if (!shared.isPaired(stored) || !stored.routeDownloads) throw new Error("アプリとの接続と「ダウンロードを自動整理」を設定してください");
  if (await hasActiveDownload(stored, {
    downloadableId: file.downloadableId,
    boothId: product.boothId,
    variation: file.variation || "",
    filename: file.filename,
  })) {
    throw new Error("このファイルはすでにダウンロード中です。ブラウザのダウンロード一覧を確認してください");
  }
  const url = `https://booth.pm/downloadables/${file.downloadableId}`;
  const intent = { id: crypto.randomUUID(), token: shared.connectionIdentity(stored), product, file, url, startedAt: new Date().toISOString() };
  await vault.local.set({ downloadIntents: [...stored.downloadIntents, intent] });
  let id;
  try {
    id = await chrome.downloads.download(downloadOptionsFor(url, product.boothId, file.filename));
  } catch {
    await vault.local.set({ downloadIntents: stored.downloadIntents });
    throw new Error("取得を開始できません。BOOTHへのログイン状態を確認してください");
  }
  const current = await settings();
  await vault.local.set({ downloadIntents: current.downloadIntents.map((row) => row.id === intent.id ? { ...row, downloadId: id } : row) });
  return { ok: true };
}

// 記録済み商品からの 1 件取得（アプリ起点・サイドパネル起点の共通処理）。
// 仮の商品で `/import` を送らず、既存の分類や取得元を保ったまま `/download-finished` のみ送る。
async function startRecordedDownload({
  boothId: rawBoothId,
  downloadableId: rawDownloadableId,
  filename: rawFilename,
  variation: rawVariation = "",
  title: rawTitle = "",
  bridgeCommandId = "",
  requireRoute = false,
} = {}) {
  const boothId = String(rawBoothId || "").trim();
  const downloadableId = String(rawDownloadableId || "").trim();
  const variation = String(rawVariation || "");
  const title = String(rawTitle || "").slice(0, 300);
  const safeName = route.safeDownloadName(rawFilename || "");
  if (!/^\d{4,12}$/.test(boothId) || !/^\d{4,12}$/.test(downloadableId)) {
    return { ok: false, errorKind: "failed", error: "ダウンロード対象の指定が不正です" };
  }
  if (!safeName || !companion.isAllowedDownloadName(safeName)) {
    return { ok: false, errorKind: "unsupported", error: "このファイルはここからは取得できません" };
  }
  await pruneIntents();
  const stored = await settings();
  if (!shared.isPaired(stored)) {
    return { ok: false, errorKind: "failed", error: "アプリとの接続を設定してください" };
  }
  if (requireRoute && !stored.routeDownloads) {
    return { ok: false, errorKind: "failed", error: "アプリとの接続と「ダウンロードを自動整理」を設定してください" };
  }
  if (await hasActiveDownload(stored, { downloadableId, boothId, variation, filename: safeName })) {
    return { ok: false, errorKind: "duplicate", error: "このファイルはダウンロード中です" };
  }
  const url = `https://booth.pm/downloadables/${downloadableId}`;
  const intent = {
    id: crypto.randomUUID(),
    token: shared.connectionIdentity(stored),
    recordedOnly: true,
    ...(bridgeCommandId ? { bridgeCommandId } : {}),
    product: { boothId, title: title || `item ${boothId}` },
    file: { downloadableId, filename: safeName, variation },
    url,
    startedAt: new Date().toISOString(),
  };
  await vault.local.set({ downloadIntents: [...stored.downloadIntents, intent] });
  let downloadId;
  try {
    downloadId = await chrome.downloads.download(downloadOptionsFor(url, boothId, safeName));
  } catch {
    const current = await settings();
    await vault.local.set({ downloadIntents: current.downloadIntents.filter((row) => row.id !== intent.id) });
    return { ok: false, errorKind: "failed", error: "取得を開始できません。BOOTH へのログイン状態を確認してください" };
  }
  const current = await settings();
  await vault.local.set({
    downloadIntents: current.downloadIntents.map((row) => row.id === intent.id ? { ...row, downloadId } : row),
  });
  if (bridgeCommandId) startBridgeDownloadMonitor(downloadId, bridgeCommandId);
  return { ok: true, downloadId };
}

async function showBrowserDownload(downloadId) {
  const id = Number(downloadId);
  if (!Number.isInteger(id) || id < 0) return { ok: false, error: "ダウンロード ID が不正です" };
  if (typeof chrome.downloads?.show !== "function") {
    return { ok: false, error: "ブラウザのダウンロード場所を開けません" };
  }
  try {
    await chrome.downloads.show(id);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || "保存場所を開けませんでした" };
  }
}

async function rememberDownload(tabId, downloadableId) {
  let stored = await settings();
  if (!stored.routeDownloads || !shared.isPaired(stored)) return { ok: true };
  await pruneIntents();
  stored = await settings();
  const result = await chrome.tabs.sendMessage(tabId, { type: "extract-page" });
  const selected = companion.choose(result?.products, downloadableId);
  if (!eligibleFile(selected)) return { ok: true };
  const unrouted = await findUnroutedByDownloadableId(downloadableId);
  if (unrouted) {
    await upsertUnroutedLog(unrouted, {
      boothId: selected.product.boothId,
      title: selected.product.title || "",
      variation: selected.file.variation || "",
      filename: unrouted.filename || selected.file.filename,
    });
    return { ok: true };
  }
  if (stored.downloadIntents.some((row) => row.file.downloadableId === downloadableId)) return { ok: true };
  const intent = { id: crypto.randomUUID(), token: shared.connectionIdentity(stored), ...selected, url: `https://booth.pm/downloadables/${downloadableId}`, startedAt: new Date().toISOString() };
  await vault.local.set({ downloadIntents: [...stored.downloadIntents, intent] });
  return { ok: true };
}

async function rememberNotes(notes) {
  if (!shared.isPaired(await linkState())) return;
  const clean = (Array.isArray(notes) ? notes : [])
    .filter((note) => /^\d{4,12}$/.test(String(note?.boothId || "")))
    .slice(0, 40)
    .map((note) => ({
      boothId: String(note.boothId),
      isFree: note.isFree === true,
      isAdult: note.isAdult === true,
      title: String(note.title || "").slice(0, 300),
    }));
  if (clean.length === 0) return;
  const { pageNotes } = await chrome.storage.session.get({ pageNotes: [] });
  const map = new Map(pageNotes.map((row) => [row.boothId, row]));
  for (const note of clean) {
    map.delete(note.boothId);
    map.set(note.boothId, note);
  }
  await chrome.storage.session.set({ pageNotes: [...map.values()].slice(-40) });
}

// ---- 双方向ブリッジ（アプリからの指示受信・変更通知・進捗報告） ----

const BRIDGE_POLL_WAIT_MS = 20000;
const BRIDGE_BACKOFF_STEPS = [3000, 10000, 30000];
const bridgeSessionId = crypto.randomUUID();
let cachedBridgeClientId = "";
let bridgeRunning = false;
let bridgeBackoffIndex = 0;
let bridgeRetryTimer = null;
let bridgeLibraryRev = null;
let bridgePurchasesRev = null;
let routeCursor = null;
let routeWriteCount = 0;
let activeConnectionIdentity = "";
const activeBridgeCommands = new Set();
const reportedBridgeResults = new Set();
const bridgeDownloadMonitors = new Map();

function isRouteWriteInFlight() {
  return routeWriteCount > 0;
}

async function getBridgeClientId() {
  if (cachedBridgeClientId) return cachedBridgeClientId;
  try {
    const stored = await vault.local.get({ bridgeClientId: "" });
    const existing = typeof stored.bridgeClientId === "string" ? stored.bridgeClientId.trim() : "";
    if (existing && existing.length <= 64 && /^[A-Za-z0-9._-]+$/.test(existing)) {
      cachedBridgeClientId = existing;
      return existing;
    }
    const generated = crypto.randomUUID();
    cachedBridgeClientId = generated;
    await vault.local.set({ bridgeClientId: generated });
    return generated;
  } catch {
    if (!cachedBridgeClientId) cachedBridgeClientId = crypto.randomUUID();
    return cachedBridgeClientId;
  }
}

async function collectActiveBridgeCommandIds(stored) {
  const ids = new Set();
  for (const id of activeBridgeCommands) {
    if (id) ids.add(String(id));
  }
  const job = await readJob().catch(() => null);
  if (job?.state === "running" && job.bridgeCommandId) {
    ids.add(String(job.bridgeCommandId));
  }
  for (const row of Array.isArray(stored?.downloadIntents) ? stored.downloadIntents : []) {
    if (row?.bridgeCommandId) ids.add(String(row.bridgeCommandId));
  }
  for (const row of Array.isArray(stored?.pendingDeliveries) ? stored.pendingDeliveries : []) {
    if (row?.notice?.bridgeCommandId) ids.add(String(row.notice.bridgeCommandId));
  }
  return [...ids].slice(0, 64);
}

async function bridgeReport(payload) {
  const commandId = payload?.commandId ? String(payload.commandId) : "";
  if (payload?.kind === "result" && commandId) {
    activeBridgeCommands.delete(commandId);
  }
  try {
    const clientId = await getBridgeClientId();
    const body = clientId ? { ...payload, clientId } : payload;
    await appRequest("/extension/bridge/report", { body, timeoutMs: 8000 });
  } catch {
    // 報告の失敗でメイン処理やジョブを落とさない。
  }
}

async function reportBridgeResult(payload) {
  const commandId = payload?.commandId ? String(payload.commandId) : "";
  if (!commandId) return;
  if (reportedBridgeResults.has(commandId)) return;
  reportedBridgeResults.add(commandId);
  if (reportedBridgeResults.size > 200) {
    const oldest = reportedBridgeResults.values().next().value;
    reportedBridgeResults.delete(oldest);
  }
  activeBridgeCommands.delete(commandId);
  await bridgeReport({ ...payload, commandId, kind: "result" });
}

function broadcastBridgeChanged(libraryRev, purchasesRev, routeDownloads) {
  try {
    chrome.runtime.sendMessage({
      type: "bridge-changed",
      libraryRev,
      purchasesRev,
      routeDownloads,
    })?.catch?.(() => {});
  } catch {
    // 受信側（サイドパネル等）が開いていないときは無視する。
  }
}

function stopBridgeDownloadMonitor(downloadId) {
  const timer = bridgeDownloadMonitors.get(downloadId);
  if (timer != null) {
    clearTimeout(timer);
    bridgeDownloadMonitors.delete(downloadId);
  }
}

function startBridgeDownloadMonitor(downloadId, commandId) {
  stopBridgeDownloadMonitor(downloadId);
  const poll = async () => {
    if (!bridgeDownloadMonitors.has(downloadId)) return;
    let item = null;
    try {
      const found = await chrome.downloads.search({ id: downloadId });
      item = found?.[0] || null;
    } catch {
      item = null;
    }
    if (!item || item.state !== "in_progress") {
      stopBridgeDownloadMonitor(downloadId);
      return;
    }
    const received = Number.isFinite(item.bytesReceived) && item.bytesReceived >= 0 ? Math.floor(item.bytesReceived) : undefined;
    const totalBytes = Number.isFinite(item.totalBytes) && item.totalBytes > 0 ? Math.floor(item.totalBytes) : undefined;
    bridgeReport({
      commandId,
      kind: "download-progress",
      phase: "receiving",
      message: "ダウンロード中",
      ...(received !== undefined ? { received } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    }).catch(() => {});
    if (bridgeDownloadMonitors.has(downloadId)) {
      bridgeDownloadMonitors.set(downloadId, setTimeout(poll, 500));
    }
  };
  bridgeDownloadMonitors.set(downloadId, setTimeout(poll, 500));
}

async function handleBridgeFetchPurchasedFiles(cmd) {
  const commandId = String(cmd.id || "");
  if (commandId) activeBridgeCommands.add(commandId);
  const boothId = String(cmd.boothId || "").trim();
  if (!/^\d{4,12}$/.test(boothId)) {
    await reportBridgeResult({ commandId, ok: false, error: "商品IDを読めません" });
    return;
  }
  const stored = await settings();
  try {
    await ensureOffscreen();
    const answer = await toOffscreen({
      type: "fetch-purchased-files",
      id: commandId,
      boothIds: [boothId],
      maxPages: 3,
      intervalMs: policy.normalizeIntervalMs(stored.boothIntervalMs),
    });
    closeOffscreenLater();
    if (answer?.error) {
      await reportBridgeResult({ commandId, ok: false, error: answer.error, errorKind: "failed" });
      return;
    }
    const res = answer?.value || {};
    if (res.error) {
      await reportBridgeResult({
        commandId,
        ok: false,
        error: res.error,
        errorKind: res.errorKind || "failed",
      });
      return;
    }
    const products = Array.isArray(res.products) ? res.products : [];
    let fileCount = 0;
    if (products.length > 0) {
      fileCount = products.reduce((sum, product) => sum + (Array.isArray(product.downloads) ? product.downloads.length : 0), 0);
      await appRequest("/import", {
        body: {
          format: "vrclibman.booth-export",
          version: 1,
          exportedAt: new Date().toISOString(),
          source: "purchased-files",
          complete: false,
          products,
        },
        timeoutMs: 15000,
      });
    }
    await reportBridgeResult({ commandId, ok: true, files: fileCount });
  } catch (error) {
    await reportBridgeResult({
      commandId,
      ok: false,
      error: error?.message || "購入したファイルを確認できませんでした",
      errorKind: "failed",
    });
  } finally {
    if (commandId) activeBridgeCommands.delete(commandId);
  }
}

async function handleBridgeDownloadFile(cmd) {
  const commandId = String(cmd.id || "");
  if (commandId) activeBridgeCommands.add(commandId);
  await exclusive(async () => {
    const result = await startRecordedDownload({
      boothId: cmd.boothId,
      downloadableId: cmd.downloadableId,
      filename: cmd.filename,
      variation: cmd.variation,
      title: cmd.title,
      bridgeCommandId: commandId,
      requireRoute: false,
    });
    if (!result.ok) {
      await reportBridgeResult({
        commandId,
        ok: false,
        errorKind: result.errorKind || "failed",
        ...(result.error ? { error: result.error } : {}),
      });
    }
  });
}

async function handleBridgeCommand(cmd) {
  if (!cmd || typeof cmd.id !== "string" || !cmd.id) return;
  switch (cmd.kind) {
    case "import-library": {
      const kind = cmd.mode === "new" ? "library-new" : "library";
      activeBridgeCommands.add(cmd.id);
      try {
        await startJob({ kind, bridgeCommandId: cmd.id });
      } catch (error) {
        await reportBridgeResult({
          commandId: cmd.id,
          ok: false,
          error: error?.message || "ライブラリの読み込みを開始できませんでした",
        });
      }
      return;
    }
    case "import-purchases": {
      const kind = cmd.forceFull === true ? "purchases-full" : "purchases";
      activeBridgeCommands.add(cmd.id);
      try {
        await startJob({ kind, bridgeCommandId: cmd.id });
      } catch (error) {
        await reportBridgeResult({
          commandId: cmd.id,
          ok: false,
          error: error?.message || "購入履歴の読み込みを開始できませんでした",
        });
      }
      return;
    }
    case "fetch-purchased-files":
      await handleBridgeFetchPurchasedFiles(cmd);
      return;
    case "download-file":
      await handleBridgeDownloadFile(cmd);
      return;
    case "cancel-job": {
      const current = await readJob();
      if (!current || current.state !== "running") return;
      if (!cmd.targetCommandId || current.bridgeCommandId === cmd.targetCommandId) {
        await cancelJob();
      }
      return;
    }
    default:
      return;
  }
}

async function syncConnectionIdentity(stored) {
  const identity = shared.connectionIdentity(stored);
  if (activeConnectionIdentity && identity && activeConnectionIdentity !== identity) {
    routeCursor = null;
    bridgeLibraryRev = null;
    bridgePurchasesRev = null;
    await vault.local.set({ lastRouteRev: 0, lastRouteInstance: "" });
  }
  if (identity) activeConnectionIdentity = identity;
  return identity;
}

// A revision is ordered only within the lifetime of one desktop bridge.
function routePosition(stored) {
  return routeCursor ?? {
    lastRouteInstance: stored.lastRouteInstance || "",
    lastRouteRev: Number(stored.lastRouteRev) || 0,
  };
}

function recordRouteRevision(data, stored) {
  if (!Number.isSafeInteger(data.routeRev) || data.routeRev <= 0) return {};
  const current = routePosition(stored);
  const instance = data.instanceId || "";
  routeCursor = {
    lastRouteInstance: instance,
    lastRouteRev: current.lastRouteInstance === instance
      ? Math.max(current.lastRouteRev, data.routeRev) : data.routeRev,
  };
  return routeCursor;
}

async function applyRemoteRoute(enabled, routeRev, stored, instanceId = "", requestedInstance = routePosition(stored).lastRouteInstance) {
  if (typeof enabled !== "boolean") return stored.routeDownloads === true;
  if (isRouteWriteInFlight()) return stored.routeDownloads === true;
  if (stored.routeDownloadsDirty) {
    return syncDirtyRoute(stored);
  }
  const hasRev = Number.isSafeInteger(routeRev) && routeRev > 0;
  if (hasRev) {
    const current = routePosition(stored);
    // Ignore a delayed response if a newer connection already replaced its instance.
    if (instanceId === current.lastRouteInstance
      ? routeRev <= current.lastRouteRev
      : requestedInstance !== current.lastRouteInstance) {
      return stored.routeDownloads === true;
    }
    const revision = recordRouteRevision({ instanceId, routeRev }, stored);
    await vault.local.set({ routeDownloads: enabled, ...revision });
    return enabled;
  }
  if (stored.routeDownloads !== enabled) {
    await vault.local.set({ routeDownloads: enabled });
  }
  return enabled;
}

async function syncDirtyRoute(stored) {
  if (!stored.routeDownloadsDirty || !shared.isPaired(stored)) return stored.routeDownloads === true;
  const identity = await syncConnectionIdentity(stored);
  const dirtyToken = String(stored.routeDownloadsDirtyToken || "");
  // 別のペアリング先へ切り替わっていたら未同期変更を破棄し、新しい接続先の設定を読む（別接続へ絶対に送らない）。
  if (!dirtyToken || dirtyToken !== identity) {
    routeCursor = null;
    await vault.local.set({
      routeDownloadsDirty: false,
      routeDownloadsDirtyToken: "",
      lastRouteRev: 0, lastRouteInstance: "",
    });
    try {
      const state = await appRequest("/route-downloads/state", { timeoutMs: 4000 });
      const fresh = await settings();
      return await applyRemoteRoute(state.enabled === true, state.routeRev, fresh, state.instanceId);
    } catch {
      return stored.routeDownloads === true;
    }
  }
  routeWriteCount += 1;
  try {
    const data = await appRequest("/route-downloads", { body: { enabled: stored.routeDownloads === true }, timeoutMs: 4000 });
    const enabled = typeof data.enabled === "boolean" ? data.enabled : stored.routeDownloads === true;
    const revPatch = recordRouteRevision(data, stored);
    await vault.local.set({
      routeDownloads: enabled,
      routeDownloadsDirty: false,
      routeDownloadsDirtyToken: "",
      ...revPatch,
    });
    return enabled;
  } catch (error) {
    if (!error.unreachable && error.status !== undefined && error.status !== shared.UNVERIFIED) {
      try {
        const state = await appRequest("/route-downloads/state", { timeoutMs: 4000 });
        const enabled = state.enabled === true;
        const revPatch = recordRouteRevision(state, stored);
        await vault.local.set({
          routeDownloads: enabled,
          routeDownloadsDirty: false,
          routeDownloadsDirtyToken: "",
          ...revPatch,
        });
        return enabled;
      } catch {
        // アプリの状態が読めないときは保留のままにする。
      }
    }
    return stored.routeDownloads === true;
  } finally {
    routeWriteCount = Math.max(0, routeWriteCount - 1);
  }
}

function scheduleBridgeRetry() {
  if (bridgeRetryTimer != null) return;
  const delay = BRIDGE_BACKOFF_STEPS[Math.min(bridgeBackoffIndex, BRIDGE_BACKOFF_STEPS.length - 1)];
  bridgeBackoffIndex = Math.min(bridgeBackoffIndex + 1, BRIDGE_BACKOFF_STEPS.length - 1);
  bridgeRetryTimer = setTimeout(() => {
    bridgeRetryTimer = null;
    startBridgeLoop().catch(() => {});
  }, delay);
}

async function startBridgeLoop() {
  if (bridgeRunning) return;
  if (bridgeRetryTimer != null) {
    clearTimeout(bridgeRetryTimer);
    bridgeRetryTimer = null;
  }
  bridgeRunning = true;
  try {
    for (;;) {
      const stored = await settings();
      if (!shared.isPaired(stored)) break;
      await syncConnectionIdentity(stored);
      const auth = await authorize(4000);
      if (!auth.token) {
        if (auth.status === null || auth.status === 503 || auth.status === 429) {
          scheduleBridgeRetry();
        }
        break;
      }
      const clientId = await getBridgeClientId();
      const activeCommandIds = await collectActiveBridgeCommandIds(stored);
      const { lastRouteRev: currentRouteRev, lastRouteInstance: requestedInstance } = routePosition(stored);
      const pollBody = {
        waitMs: BRIDGE_POLL_WAIT_MS,
        clientId,
        sessionId: bridgeSessionId,
        activeCommandIds,
      };
      if (bridgeLibraryRev != null) pollBody.sinceLibraryRev = bridgeLibraryRev;
      if (bridgePurchasesRev != null) pollBody.sincePurchasesRev = bridgePurchasesRev;
      if (currentRouteRev > 0) pollBody.sinceRouteRev = currentRouteRev;
      let response;
      try {
        response = await fetch(`${shared.LOCAL_BASE}/extension/bridge/poll`, {
          method: "POST",
          credentials: "omit",
          signal: AbortSignal.timeout(BRIDGE_POLL_WAIT_MS + 5000),
          headers: shared.localHeaders(auth.token, version(), true),
          body: JSON.stringify(pollBody),
        });
      } catch (error) {
        await afterKeyRequest(auth, null);
        if (error?.name === "TimeoutError" || error?.name === "AbortError") {
          continue;
        }
        scheduleBridgeRetry();
        break;
      }
      await afterKeyRequest(auth, response.status);
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        break;
      }
      if (!response.ok) {
        scheduleBridgeRetry();
        break;
      }
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.commands)) {
        break;
      }
      bridgeBackoffIndex = 0;
      noteSeen(response.status);
      if (data.superseded === true) {
        break;
      }
      const nextLibRev = typeof data.libraryRev === "number" ? data.libraryRev : null;
      const nextPurRev = typeof data.purchasesRev === "number" ? data.purchasesRev : null;
      const nextRouteRev = typeof data.routeRev === "number" ? data.routeRev : null;
      const latest = await settings();
      const { lastRouteRev: prevRouteRev, lastRouteInstance } = routePosition(latest);
      const revChanged = (data.instanceId || "") !== lastRouteInstance
        || (nextLibRev != null && bridgeLibraryRev != null && nextLibRev !== bridgeLibraryRev)
        || (nextPurRev != null && bridgePurchasesRev != null && nextPurRev !== bridgePurchasesRev)
        || (nextRouteRev != null && prevRouteRev > 0 && nextRouteRev > prevRouteRev);
      if (nextLibRev != null) bridgeLibraryRev = nextLibRev;
      if (nextPurRev != null) bridgePurchasesRev = nextPurRev;
      let effectiveRoute = latest.routeDownloads === true;
      if (typeof data.routeDownloads === "boolean") {
        effectiveRoute = await applyRemoteRoute(data.routeDownloads, nextRouteRev, latest, data.instanceId, requestedInstance);
      }
      if (revChanged) {
        broadcastBridgeChanged(bridgeLibraryRev, bridgePurchasesRev, effectiveRoute);
      }
      for (const cmd of data.commands) {
        handleBridgeCommand(cmd).catch(() => {});
      }
    }
  } finally {
    bridgeRunning = false;
  }
}

function wakeBridge() {
  if (bridgeRetryTimer != null) {
    clearTimeout(bridgeRetryTimer);
    bridgeRetryTimer = null;
  }
  bridgeBackoffIndex = 0;
  startBridgeLoop().catch(() => {});
}

// ---- 設定画面とポップアップ ----

async function connection() {
  const stored = await settings();
  recoverJob().catch(() => {});
  if (!shared.isPaired(stored)) return { hasToken: false, status: null, routeDownloads: stored.routeDownloads };
  await syncConnectionIdentity(stored);
  const status = await probe();
  let routeDownloads = stored.routeDownloads;
  // 確かめたあとの 401 で鍵を捨てたときは、コードの入力を待つ。
  if (!shared.isPaired(await linkState())) return { hasToken: false, status, routeDownloads };
  if (reachable(status)) {
    try {
      const latest = await settings();
      if (latest.routeDownloadsDirty) {
        routeDownloads = await syncDirtyRoute(latest);
      } else if (!isRouteWriteInFlight()) {
        const requestedInstance = routePosition(latest).lastRouteInstance;
        const data = await appRequest("/route-downloads/state", { timeoutMs: 4000 });
        const afterFetch = await settings();
        routeDownloads = await applyRemoteRoute(data.enabled === true, data.routeRev, afterFetch, data.instanceId, requestedInstance);
      }
    } catch {
      // アプリの設定が読めないときは、拡張に保存した値のままにする。
    }
  }
  await vault.local.set({ lastConnection: { at: new Date().toISOString(), status } });
  if (reachable(status)) {
    await applyUpdate(lastHealth?.extension, { reload: false });
    wakeBridge();
  }
  return { hasToken: true, status, routeDownloads };
}

async function setRoute(enabled) {
  routeWriteCount += 1;
  try {
    const before = await settings();
    await syncConnectionIdentity(before);
    const prev = before.routeDownloads === true;
    const identity = shared.connectionIdentity(before);
    await vault.local.set({ routeDownloads: enabled });
    if (!shared.isPaired(before)) return { ok: true, enabled };
    try {
      const data = await appRequest("/route-downloads", { body: { enabled }, timeoutMs: 4000 });
      const next = typeof data.enabled === "boolean" ? data.enabled : enabled;
      const revPatch = recordRouteRevision(data, before);
      await vault.local.set({
        routeDownloads: next,
        routeDownloadsDirty: false,
        routeDownloadsDirtyToken: "",
        ...revPatch,
      });
      return { ok: true, enabled: next };
    } catch (error) {
      if (error.unreachable || error.status === undefined || error.status === shared.UNVERIFIED) {
        await vault.local.set({
          routeDownloadsDirty: true,
          routeDownloadsDirtyToken: identity,
        });
        const note = error.status === shared.UNVERIFIED ? error.message : "アプリに接続できないため、拡張機能側に設定を保存しました";
        return { ok: true, enabled, note };
      }
      await vault.local.set({
        routeDownloads: prev,
        routeDownloadsDirty: false,
        routeDownloadsDirtyToken: "",
      });
      return { ok: false, enabled: prev, error: error.message || "自動整理の設定をアプリへ保存できませんでした" };
    }
  } finally {
    routeWriteCount = Math.max(0, routeWriteCount - 1);
  }
}

async function savePageJson(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!companion.boothUrl(tab.url)) throw new Error("BOOTH の商品ページかライブラリを開いてから実行してください");
  const products = dedupe(await readTabProducts(tab.id));
  if (products.length === 0) throw new Error("このページから商品を見つけられませんでした");
  await saveJson({ format: "vrclibman.booth-export", version: 1, exportedAt: new Date().toISOString(), source: "current-page", products });
  return { ok: true, count: products.length };
}

async function productStatus(ids) {
  const stored = await settings();
  if (!shared.isPaired(stored)) throw new Error("アプリとの接続を設定してください");
  return appRequest("/product-status", { body: { ids }, timeoutMs: 8000 });
}

// BOOTH のページ（content.js）からの照会。商品 ID は数字だけを 100 件まで送り、
// 答えは content.js が印に使う項目だけに絞って返す。
function cleanStatusIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => /^\d{4,12}$/.test(id)))].slice(0, 100);
}
function pageStatusRow(row) {
  const boothId = String(row?.boothId ?? "");
  if (!/^\d{4,12}$/.test(boothId)) return null;
  const avatars = (Array.isArray(row.avatars) ? row.avatars : [])
    .filter((avatar) => avatar && typeof avatar.id === "string" && typeof avatar.name === "string")
    .slice(0, 50)
    .map((avatar) => ({ id: avatar.id.slice(0, 200), name: avatar.name.slice(0, 300), viaBaseBody: avatar.viaBaseBody === true }));
  const savedFiles = (Array.isArray(row.savedFiles) ? row.savedFiles : [])
    .map(String)
    .filter((id) => /^\d{4,12}$/.test(id))
    .slice(0, 500);
  return {
    boothId,
    registered: row.registered === true,
    owned: row.owned === true,
    localRecorded: row.localRecorded === true,
    filesKnown: row.filesKnown === true,
    avatars,
    savedFiles,
  };
}
async function pageProductStatus(ids) {
  const clean = cleanStatusIds(ids);
  if (clean.length === 0) return { products: [] };
  const data = await productStatus(clean);
  const products = (Array.isArray(data?.products) ? data.products : []).map(pageStatusRow).filter(Boolean);
  return { products };
}

// サイドパネルのライブラリ。アバターの並び、アバターやジャンルごとの商品、見ている商品の購入の記録を読む。
async function libraryRequest(path, body) {
  const stored = await settings();
  if (!shared.isPaired(stored)) throw new Error("アプリとの接続を設定してください");
  return appRequest(path, { body, timeoutMs: 15000 });
}

async function openInApp(id) {
  const boothId = String(id || "").trim();
  if (!/^\d{4,12}$/.test(boothId)) throw new Error("商品IDを読めません");
  const stored = await settings();
  if (!shared.isPaired(stored)) throw new Error("アプリとの接続を設定してください");
  try {
    return await appRequest("/library/open", { body: { id: boothId }, timeoutMs: 15000 });
  } catch (error) {
    if (!error.unreachable) throw error;
    const status = await ensureApp({ active: true, keepOnFail: true });
    if (!reachable(status)) throw connectError(status);
    return appRequest("/library/open", { body: { id: boothId }, timeoutMs: 15000 });
  }
}

async function openFileInApp(boothId, fileId, action) {
  const cleanBoothId = String(boothId || "").trim();
  const cleanFileId = String(fileId || "").trim();
  const cleanAction = action === "unity" ? "unity" : action === "reveal" ? "reveal" : "";
  if (!/^\d{4,12}$/.test(cleanBoothId)) throw new Error("商品IDを読めません");
  if (!cleanFileId || cleanFileId.length > 64) throw new Error("ファイルの指定を読めません");
  if (!cleanAction) throw new Error("操作の指定が不正です");
  const stored = await settings();
  if (!shared.isPaired(stored)) throw new Error("アプリとの接続を設定してください");
  const body = { boothId: cleanBoothId, fileId: cleanFileId, action: cleanAction };
  try {
    return await appRequest("/library/open-file", { body, timeoutMs: 15000 });
  } catch (error) {
    if (!error.unreachable) throw error;
    const status = await ensureApp({ active: true, keepOnFail: true });
    if (!reachable(status)) throw connectError(status);
    return appRequest("/library/open-file", { body, timeoutMs: 15000 });
  }
}

async function pageState() {
  const stored = await settings();
  const activeDownloads = [...new Set(
    (stored.downloadIntents || [])
      .map((row) => String(row?.file?.downloadableId || ""))
      .filter((id) => /^\d{4,12}$/.test(id)),
  )];
  return {
    paired: shared.isPaired(stored),
    routeDownloads: stored.routeDownloads === true,
    showBadges: stored.showBadges !== false,
    autoPurchase: stored.autoPurchase === true,
    ...(activeDownloads.length ? { activeDownloads } : {}),
  };
}

// ---- メッセージの受け口。送り元ごとに許す操作を分ける ----

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && EXTENSION_PAGES.some((page) => bare(sender.url) === chrome.runtime.getURL(page));
}
function fromOffscreen(sender) {
  return sender.id === chrome.runtime.id && bare(sender.url) === chrome.runtime.getURL(OFFSCREEN);
}
function fromBooth(sender) {
  return sender.id === chrome.runtime.id && sender.tab?.id != null && Boolean(companion.boothUrl(sender.url));
}

function answer(promise, respond, fallback) {
  promise.then(respond, (error) => respond({ error: fallback || error?.message || String(error) }));
  return true;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.target === "offscreen") return undefined;
  if (fromOffscreen(sender)) {
    if (message.type === "walk-progress") return answer(onProgress(message), respond);
    if (message.type === "walk-result") return answer(onResult(message), respond);
    if (message.type === "walk-app") return answer(walkApp(message), respond);
    return undefined;
  }
  if (fromBooth(sender)) {
    const tabId = sender.tab.id;
    switch (message.type) {
      case "page-notes":
        return answer(exclusive(() => rememberNotes(message.notes)), respond);
      case "page-state":
        return answer(pageState(), respond);
      case "product-status":
        // The token never passes through page messages. The app's answer is reduced to the
        // per-product marks content.js draws (pageStatusRow); nothing else of it reaches the page.
        return answer(exclusive(() => pageProductStatus(message.ids)), respond, "アプリに接続できません");
      case "remember-download":
        return answer(exclusive(() => rememberDownload(tabId, message.downloadableId)), respond, "どのファイルを取得したかを記録できません");
      case "import-download":
        return answer(importSelected(tabId, (products) => companion.choose(products, message.downloadableId)?.product), respond);
      case "import-product":
        return answer(importSelected(tabId, (products) => companion.productById(products, String(message.boothId || ""))), respond);
      case "start-download":
        return answer(exclusive(() => startDownload(tabId, message.downloadableId)), respond);
      case "checkout":
        return answer(exclusive(async () => {
          const result = await queueCheckout(message, sender);
          if (result.ok && !result.skipped) await flush();
          return result;
        }), respond);
      case "orders-page":
        return answer(exclusive(() => ordersPage(message, sender)), respond);
      case "open-in-app":
        // BOOTH ページからは boothId（4..12 桁数字）指定のみ許可する（拡張自身の画面用 { id } 経路は開けない）。
        if (typeof message.boothId !== "string") return undefined;
        return answer(openInApp(message.boothId), respond);
      default:
        return undefined;
    }
  }
  if (fromExtensionPage(sender)) {
    switch (message.type) {
      case "connection":
        return answer(connection(), respond);
      case "job-start":
        return answer(startJob(message), respond);
      case "job-cancel":
        return answer(cancelJob(), respond);
      case "start-download":
        return answer(exclusive(() => startDownload(message.tabId, message.downloadableId)), respond);
      case "start-recorded-download":
        return answer(exclusive(() => startRecordedDownload({
          boothId: message.boothId,
          downloadableId: message.downloadableId,
          filename: message.filename,
          variation: message.variation,
          title: message.title,
          requireRoute: true,
        })), respond);
      case "show-browser-download":
        return answer(showBrowserDownload(message.downloadId), respond);
      case "retry-deliveries":
        return answer(exclusive(() => reconcile({ includePermanent: true })), respond, "再送できませんでした");
      case "retry-delivery":
        return answer(exclusive(() => retryDelivery(message.id, { forceCurrent: message.forceCurrent === true })), respond);
      case "dismiss-delivery":
        return answer(exclusive(() => dismissDelivery(message.id)), respond);
      case "manual-checkout":
        return answer(exclusive(() => manualCheckout(message.tabId)), respond);
      case "manual-order-detail":
        return answer(exclusive(() => manualOrderDetail(message.tabId)), respond);
      case "set-route":
        return answer(setRoute(message.enabled === true), respond);
      case "save-page-json":
        return answer(savePageJson(message.tabId), respond);
      case "reload-extension":
        return answer((async () => {
          if (await browserUpdates()) return { managed: true };
          const job = await readJob();
          if (job?.state === "running") throw new Error("読み込みが終わってから、もう一度押してください");
          const stored = await vault.local.get({ extensionUpdate: null });
          if (!stored.extensionUpdate?.version) return { ok: true };
          return applyUpdate(stored.extensionUpdate.version, { reload: true });
        })(), respond);
      case "product-status":
        return answer(exclusive(() => productStatus(message.ids)), respond, "アプリに接続できません");
      // ライブラリの一覧と購入の記録は拡張自身のページにだけ返す。BOOTH のページへは渡さない。
      case "library-avatars":
        return answer(libraryRequest("/library/avatars"), respond);
      case "library-items":
        return answer(libraryRequest("/library/items", typeof message.avatar === "string"
          ? { avatar: message.avatar }
          : { kind: message.kind === "world" ? "world" : "asset" }), respond);
      case "library-product":
        return answer(libraryRequest("/library/product", { id: String(message.id || "") }), respond);
      // 本人が押した「アプリで開く」。アプリのメイン画面を、登録済みの商品 1 件の場所へ移す。
      case "open-in-app":
        return answer(openInApp(message.id ?? message.boothId), respond);
      // 登録済みの手元ファイルの保存先フォルダまたは「Unity で開く」ダイアログをアプリで開く。
      case "open-file":
        return answer(openFileInApp(message.boothId, message.fileId, message.action), respond);
      default:
        return undefined;
    }
  }
  return undefined;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "bridge-keepalive") {
    wakeBridge();
    return;
  }
  if (alarm.name !== "retry-deliveries") return;
  // Finish pending deliveries first, so a reload never cuts one off midway.
  exclusive(() => reconcile()).catch(() => {}).finally(() => checkForUpdate().catch(() => {}));
});
async function migrateBoothInterval() {
  const stored = await vault.local.get("boothIntervalMs");
  const normalized = policy.normalizeIntervalMs(stored.boothIntervalMs);
  if (stored.boothIntervalMs !== normalized) {
    await vault.local.set({ boothIntervalMs: normalized });
  }
}
// ---- 右クリックメニュー（選択テキストの検索、BOOTH 商品の確認・取り込み） ----
// Cookie は読まない・送らない。選択テキストは storage.session 経由でサイドパネルの検索欄に渡すだけで外部へ送らない。

const CONTEXT_MENU_IDS = {
  SEARCH_SELECTION: "libmanor-search-selection",
  OPEN_BOOTH_LINK: "libmanor-open-booth-link",
  OPEN_BOOTH_ITEM: "libmanor-open-booth-item",
  CHECK_BOOTH_LINK: "libmanor-check-booth-link",
  CHECK_BOOTH_ITEM: "libmanor-check-booth-item",
  IMPORT_BOOTH_PAGE: "libmanor-import-booth-page",
};
const BOOTH_ITEM_PATTERNS = [
  "https://booth.pm/*/items/*",
  "https://*.booth.pm/items/*",
];

function extractBoothItemId(rawUrl) {
  const url = companion.boothUrl(rawUrl);
  if (!url) return "";
  const match = /\/items\/(\d{4,12})(?:\/|$)/.exec(url.pathname);
  return match ? match[1] : "";
}

function openSidePanelFromContextMenu(tab, panelSearch) {
  const search = String(panelSearch || "").trim();
  if (!search) return;
  try {
    chrome.storage?.session?.set?.({ panelView: "library", panelSearch: search })?.catch?.(() => {});
  } catch {}
  // サイドパネルは利用者操作の直後にしか開けないため、storage 書き込みを待たずに開く。
  const fallback = () => {
    try {
      chrome.tabs?.create?.({ url: chrome.runtime.getURL("sidepanel.html") })?.catch?.(() => {});
    } catch {}
  };
  if (chrome.sidePanel?.open && tab?.windowId != null) {
    Promise.resolve(chrome.sidePanel.open({ windowId: tab.windowId })).catch(fallback);
  } else {
    fallback();
  }
}

function registerContextMenus() {
  if (!chrome.contextMenus?.create) return;
  const createSafe = (spec) => {
    try {
      chrome.contextMenus.create(spec, () => {
        void chrome.runtime?.lastError;
      });
    } catch {
      // テスト環境などで contextMenus の一部が未実装のときは無視する。
    }
  };
  createSafe({
    id: CONTEXT_MENU_IDS.SEARCH_SELECTION,
    title: "LibManor で「%s」を検索",
    contexts: ["selection"],
  });
  createSafe({
    id: CONTEXT_MENU_IDS.OPEN_BOOTH_LINK,
    title: "LibManor で開く",
    contexts: ["link"],
    targetUrlPatterns: BOOTH_ITEM_PATTERNS,
  });
  createSafe({
    id: CONTEXT_MENU_IDS.OPEN_BOOTH_ITEM,
    title: "LibManor で開く",
    contexts: ["page"],
    documentUrlPatterns: BOOTH_ITEM_PATTERNS,
  });
  createSafe({
    id: CONTEXT_MENU_IDS.CHECK_BOOTH_LINK,
    title: "LibManor で所持・対応状況を確認",
    contexts: ["link"],
    targetUrlPatterns: BOOTH_ITEM_PATTERNS,
  });
  createSafe({
    id: CONTEXT_MENU_IDS.CHECK_BOOTH_ITEM,
    title: "LibManor で所持・対応状況を確認",
    contexts: ["page"],
    documentUrlPatterns: BOOTH_ITEM_PATTERNS,
  });
  createSafe({
    id: CONTEXT_MENU_IDS.IMPORT_BOOTH_PAGE,
    title: "このページを LibManor に取り込む",
    contexts: ["page"],
    documentUrlPatterns: BOOTH_ITEM_PATTERNS,
  });
}

function setupContextMenus() {
  if (!chrome.contextMenus?.create) return;
  try {
    if (typeof chrome.contextMenus.removeAll === "function") {
      let registered = false;
      const done = () => {
        if (registered) return;
        registered = true;
        void chrome.runtime?.lastError;
        registerContextMenus();
      };
      const maybePromise = chrome.contextMenus.removeAll(done);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(done, done);
      }
      return;
    }
  } catch {
    // removeAll に失敗した場合も登録を試みる。
  }
  registerContextMenus();
}

function handleContextMenuClick(info, tab) {
  switch (info?.menuItemId) {
    case CONTEXT_MENU_IDS.SEARCH_SELECTION: {
      const text = String(info.selectionText || "").trim();
      if (text) openSidePanelFromContextMenu(tab, text);
      return;
    }
    case CONTEXT_MENU_IDS.OPEN_BOOTH_LINK:
    case CONTEXT_MENU_IDS.OPEN_BOOTH_ITEM: {
      const boothId = extractBoothItemId(info.linkUrl || info.pageUrl);
      if (boothId) openInApp(boothId).catch(() => {});
      return;
    }
    case CONTEXT_MENU_IDS.CHECK_BOOTH_LINK:
    case CONTEXT_MENU_IDS.CHECK_BOOTH_ITEM: {
      const boothId = extractBoothItemId(info.linkUrl || info.pageUrl);
      if (boothId) openSidePanelFromContextMenu(tab, boothId);
      return;
    }
    case CONTEXT_MENU_IDS.IMPORT_BOOTH_PAGE: {
      if (tab?.id != null) {
        startJob({ kind: "page", tabId: tab.id }).catch(() => {});
      }
      return;
    }
    default:
      return;
  }
}

chrome.contextMenus?.onClicked?.addListener(handleContextMenuClick);

function initialize() {
  browserUpdates().catch(() => {});
  migrateBoothInterval().catch(() => {});
  setupContextMenus();
  chrome.alarms.create("retry-deliveries", { periodInMinutes: 1 });
  chrome.alarms.create("bridge-keepalive", { periodInMinutes: 0.5 });
  exclusive(() => reconcile()).catch(() => {}).finally(() => checkForUpdate({ force: true }).catch(() => {}));
  recoverJob().catch(() => {});
  updateActionBadge().catch(() => {});
  wakeBridge();
}
chrome.runtime.onStartup.addListener(initialize);
chrome.runtime.onInstalled.addListener(initialize);
chrome.tabs?.onActivated?.addListener(() => wakeBridge());
chrome.tabs?.onUpdated?.addListener((_tabId, change) => {
  if (change.status === "complete") wakeBridge();
});
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId !== chrome.windows?.WINDOW_ID_NONE) wakeBridge();
});
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local") {
    if (changes.pairingToken || changes.extensionKey || changes.connectionId) {
      routeCursor = null;
      bridgeLibraryRev = null;
      bridgePurchasesRev = null;
      wakeBridge();
    }
    if (changes.pendingDeliveries) updateActionBadge().catch(() => {});
  }
  if (area === "session" && changes.job) updateActionBadge().catch(() => {});
});
