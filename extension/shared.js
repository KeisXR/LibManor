// 拡張のどの画面からも使う定数と小さな関数。商品や所持の判断はここに置かない（アプリの Rust が持つ）。
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.VrcLibManShared = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  function resolveAppName() {
    try {
      const name = typeof chrome !== "undefined" ? chrome.runtime?.getManifest?.()?.name : "";
      if (typeof name === "string" && name.trim()) return name.trim();
    } catch {
      // Fall back to the legacy name when getManifest is unavailable in tests.
    }
    return "VRCLibMan";
  }
  const APP_NAME = resolveAppName();
  const LOCAL_PORT = 17321;
  const LOCAL_BASE = `http://127.0.0.1:${LOCAL_PORT}`;
  const WAKE_URL = "vrclibman://import";
  const WAKE_WAIT_MS = 8000;
  const LIBRARY_URL = "https://accounts.booth.pm/library";
  const ORDERS_URL = "https://accounts.booth.pm/orders";
  const LIBRARY_SECTIONS = [
    { url: "https://accounts.booth.pm/library", label: "購入ライブラリ" },
    { url: "https://accounts.booth.pm/library/gifts", label: "ギフト" },
    { url: "https://accounts.booth.pm/library/free_downloads", label: "無料ダウンロード" },
  ];
  // 旧版も利用者がスイッチを操作したときだけ autoPurchase を保存する。
  const DEFAULTS = {
    // 入力されたペアリングコード。アプリから接続鍵を受け取ったら消す（以後コードは送らない）。
    pairingToken: "",
    // アプリが `POST /pair` で渡す接続鍵（16 進数 32 文字）。送る前に毎回 `/extension/hello` で受信口を確かめる。
    extensionKey: "",
    // 未送信の通知を「どの接続のものか」で分ける印（鍵から作る。鍵そのものではない）。
    connectionId: "",
    // 一度でも鍵を受け取ったか。受け取ったあとは、コードを Bearer にして送る古い経路に戻らない。
    extensionKeyObtained: false,
    routeDownloads: false,
    boothIntervalMs: 1000,
    autoPurchase: false,
    showBadges: true,
    // サイドパネルで、見ている商品に対応する所持アバターを先頭に出して選ぶ。
    followPageAvatar: true,
  };
  const JOB_LABELS = {
    page: "このページを送信中",
    library: "購入ライブラリを読み込み中",
    "library-new": "新しい購入を確認中",
    purchases: "購入履歴を読み込み中",
    "purchases-full": "購入履歴を最初から読み直し中",
  };
  const HISTORY_LABELS = {
    page: "このページ",
    library: "すべて読み込み",
    "library-new": "新しい購入",
    purchases: "購入履歴",
    "purchases-full": "購入履歴（最初から）",
    checkout: "購入完了ページ",
    "manual-checkout": "購入完了ページ（手動）",
    "manual-order-detail": "注文の詳細",
  };

  function normalizeToken(value) {
    return String(value || "").replace(/[\s-]/g, "").toUpperCase();
  }

  function displayToken(value) {
    const token = normalizeToken(value);
    return token.length === 8 ? `${token.slice(0, 4)}-${token.slice(4)}` : token;
  }

  function localHeaders(token, version, json) {
    const headers = {
      Authorization: `Bearer ${token}`,
      "X-VRCLibMan-Extension-Version": version,
    };
    if (json) headers["Content-Type"] = "application/json";
    return headers;
  }

  function boothUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && !url.port && /(^|\.)booth\.pm$/.test(url.hostname)
        ? url
        : null;
    } catch {
      return null;
    }
  }

  // 開いているページの種類。ポップアップが出す操作を決めるだけに使う。
  // "orders" は購入履歴の一覧、"order-detail" は注文 1 件の詳細、"checkout" は購入完了ページ。
  function pageKind(href) {
    const url = boothUrl(href);
    if (!url) return "other";
    const path = url.pathname.replace(/\/+$/, "");
    if (url.hostname === "accounts.booth.pm") {
      if (path === "/library" || path.startsWith("/library/")) return "library";
      if (path === "/orders") return "orders";
      if (/^\/orders\/\d{4,12}$/.test(path)) return "order-detail";
      return "booth";
    }
    if (url.hostname === "checkout.booth.pm") return /^\/orders\/\d{4,12}$/.test(path) ? "checkout" : "booth";
    if (/\/items\/\d{4,12}$/.test(path)) return "item";
    return "booth";
  }

  function librarySectionLabel(href) {
    const url = boothUrl(href);
    const path = url ? url.pathname.replace(/\/+$/, "") : "";
    const section = LIBRARY_SECTIONS.find((row) => new URL(row.url).pathname === path);
    return section ? section.label : "購入ライブラリ";
  }

  // 商品 ID と注文番号は数字だけを受け、BOOTH の決まった場所の URL にする。
  function itemUrl(id) {
    return /^\d{4,12}$/.test(String(id)) ? `https://booth.pm/ja/items/${id}` : "";
  }

  function orderUrl(id) {
    return /^\d{4,12}$/.test(String(id)) ? `${ORDERS_URL}/${id}` : "";
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  // 「今日 18:02」「昨日 21:15」「11/12 9:00」の形。
  function formatTime(value, now = new Date()) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const time = `${date.getHours()}:${pad(date.getMinutes())}`;
    const day = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (day(date) === day(now)) return `今日 ${time}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (day(date) === day(yesterday)) return `昨日 ${time}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
  }

  // 注文の日時（2026-03-14T21:30:00+09:00）の日付だけ。「2026/3/14」の形。
  function formatDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
    return match ? `${match[1]}/${Number(match[2])}/${Number(match[3])}` : "";
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (value === null || value === undefined || value === "" || !Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  // ---- アプリとの接続（ペアリングコード → 接続鍵、受信口が本物かの確かめ） ----
  //
  // 17321 番は、アプリが止まっている間に同じ PC の別のプロセスが開けられる。拡張はコードを 1 回だけ
  // `POST /pair` に送って 128 ビットの接続鍵を受け取り、以後は鍵を送る前に毎回 `POST /extension/hello` で
  // nonce を送って `HMAC-SHA256(鍵, PROOF_LABEL || nonce)` を返させ、合ったときだけ鍵を送る。

  const PROOF_LABEL = "vrclibman-extension-server-proof-v1";
  const CONNECTION_LABEL = "vrclibman-extension-connection-v1";
  // 確かめた結果を使う時間。Unity の拡張（3 秒）と同じく短くし、失敗したら捨てる。
  const VERIFIED_MS = 5000;
  const HELLO_TIMEOUT_MS = 3000;
  // 受信口を確かめられなかったときの状態（`connectionState` に渡す）。
  const UNVERIFIED = "unverified";
  const NOT_APP_MESSAGE = `127.0.0.1:17321 で応答しているのは ${APP_NAME} ではない可能性があります。${APP_NAME} を起動し直してください`;

  function validKey(value) {
    return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
  }

  // 配布 ZIP には開発用 key を入れない。展開してテストした場合も更新はブラウザに任せる。
  async function usesFolderUpdates() {
    try {
      return Boolean(chrome.runtime.getManifest().key) &&
        (await chrome.management.getSelf()).installType === "development";
    } catch {
      return false;
    }
  }

  function isPaired(stored) {
    return Boolean(stored?.extensionKey || stored?.pairingToken);
  }

  // 未送信の通知に付ける「どの接続のものか」。鍵があれば鍵から作った印、無ければ古い経路のコード。
  function connectionIdentity(stored) {
    return stored?.extensionKey ? String(stored.connectionId || "") : normalizeToken(stored?.pairingToken);
  }

  function ascii(text) {
    return Uint8Array.from(String(text), (char) => char.charCodeAt(0) & 0xff);
  }

  function hexBytes(bytes) {
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function joined(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  async function serverProof(subtle, key, nonce) {
    const imported = await subtle.importKey("raw", ascii(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hexBytes(await subtle.sign("HMAC", imported, joined([ascii(PROOF_LABEL), nonce])));
  }

  async function connectionId(subtle, key) {
    const digest = await subtle.digest("SHA-256", joined([ascii(CONNECTION_LABEL), ascii(key)]));
    return `key:${hexBytes(digest).slice(0, 32)}`;
  }

  // 長さと全文字を比べ、途中で止めない。
  function sameText(left, right) {
    const a = String(left);
    const b = String(right);
    let diff = a.length ^ b.length;
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      diff |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
    }
    return diff === 0;
  }

  // 受信口が鍵を知っているかを確かめる。結果は "ok" / "unreachable"（つながらない）/ "busy"（429・503）/
  // UNVERIFIED（404・証明が無い・合わない）。相手の本文の文はどこにも出さない。
  function createVerifier({ fetch, crypto, now = () => Date.now(), ttlMs = VERIFIED_MS }) {
    let verified = null;
    function forget() {
      verified = null;
    }
    async function verify(key) {
      if (!validKey(key)) {
        forget();
        return UNVERIFIED;
      }
      const at = now();
      if (verified && verified.key === key && at >= verified.at && at - verified.at < ttlMs) return "ok";
      forget();
      const nonce = crypto.getRandomValues(new Uint8Array(32));
      let response;
      try {
        response = await fetch(`${LOCAL_BASE}/extension/hello`, {
          method: "POST",
          credentials: "omit",
          signal: AbortSignal.timeout(HELLO_TIMEOUT_MS),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nonce: hexBytes(nonce) }),
        });
      } catch {
        return "unreachable";
      }
      if (response.status === 429 || response.status === 503) return "busy";
      if (!response.ok) return UNVERIFIED;
      const data = await response.json().catch(() => null);
      const proof = typeof data?.proof === "string" ? data.proof : "";
      if (!sameText(proof, await serverProof(crypto.subtle, key, nonce))) return UNVERIFIED;
      verified = { key, at: now() };
      return "ok";
    }
    return { verify, forget };
  }

  // 受信口の応答から、接続の印と説明を決める。過去の通信から今の接続は断定しない。
  function connectionState(status, hasToken) {
    if (!hasToken) {
      return { tone: "warn", label: "未接続", message: `${APP_NAME} の「設定 → BOOTH」（またはインポート画面の「管理・詳細」）に出るペアリングコードを貼ります。`, paired: false };
    }
    if (status === undefined) return { tone: "", label: "確認中", message: "", paired: true };
    if (status === UNVERIFIED) {
      // 本物のアプリでも、コードを作り直したあとは確かめに失敗する（見分けられない）ので、入力欄も出す。
      return { tone: "warn", label: "未確認", message: `${NOT_APP_MESSAGE}。アプリでペアリングコードを作り直した場合は、新しいコードを入力してください。`, paired: false };
    }
    if (status >= 200 && status < 300) return { tone: "good", label: "接続中", message: "", paired: true, reachable: true };
    if (status === 401) {
      return { tone: "warn", label: "未接続", message: "コードが一致しません。アプリの設定からコピーし直してください。", paired: false };
    }
    if (status === 403) {
      return { tone: "warn", label: "未接続", message: "この拡張機能は接続を許可されていません。アプリでコードを作り直してください。", paired: false };
    }
    if (status === 429) {
      return { tone: "warn", label: "待機中", message: "ペアリングコードの間違いが続いたため、しばらく接続できません。30 秒ほど待ってから確認してください。", paired: true };
    }
    if (status === 503) {
      return { tone: "warn", label: "待機中", message: `${APP_NAME} が混み合っています。少し待ってから確認してください。`, paired: true };
    }
    return { tone: "warn", label: "アプリ未起動", message: "送るときにアプリを起動します。", paired: true };
  }

  // 購入履歴の操作（読み込み・最初から読み直す）を出すページ。
  function isOrdersKind(kind) {
    return kind === "orders" || kind === "order-detail";
  }

  // 開いているページから商品を読むページ（商品ページ、購入ライブラリ、注文の詳細）。
  function readsProducts(kind) {
    return kind === "item" || kind === "library" || kind === "order-detail";
  }

  return {
    APP_NAME,
    LOCAL_PORT,
    LOCAL_BASE,
    WAKE_URL,
    WAKE_WAIT_MS,
    LIBRARY_URL,
    ORDERS_URL,
    LIBRARY_SECTIONS,
    DEFAULTS,
    JOB_LABELS,
    HISTORY_LABELS,
    normalizeToken,
    displayToken,
    localHeaders,
    boothUrl,
    pageKind,
    isOrdersKind,
    readsProducts,
    librarySectionLabel,
    itemUrl,
    orderUrl,
    formatTime,
    formatDate,
    formatBytes,
    connectionState,
    PROOF_LABEL,
    UNVERIFIED,
    NOT_APP_MESSAGE,
    validKey,
    isPaired,
    usesFolderUpdates,
    connectionIdentity,
    serverProof,
    connectionId,
    sameText,
    createVerifier,
  };
});
