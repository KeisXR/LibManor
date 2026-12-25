// 拡張専用ページとワーカーのみで読み込む。BOOTH のページには復号機能も鍵も渡さない。
globalThis.VrcLibManStorage = (() => {
  const raw = chrome.storage.local;
  const marker = "__libmanorVaultV1";
  const encoder = new TextEncoder();
  // 公開の版情報と単純な動作設定のみ平文。今後追加する項目も既定で保護する。
  const plain = new Set([
    "autoPurchase", "showBadges", "followPageAvatar", "routeDownloads", "boothIntervalMs",
    "panelOwnedOnly", "panelCompatibleOnly", "extensionUpdate", "reloadedFor", "lastVersionCheck",
  ]);
  const failure = "保存データを保護または読み込みできません。拡張機能を削除せず、空き容量を確認しブラウザを再起動してください。";
  function report() {
    if (typeof document !== "undefined" && document.body && !document.getElementById("storage-error")) {
      const message = document.createElement("p");
      message.id = "storage-error";
      message.setAttribute("role", "alert");
      message.textContent = failure;
      document.body.prepend(message);
    }
    return new Error(failure);
  }

  // CryptoKey を構造化複製で保存し、鍵のバイト列をエクスポートしない。
  async function profileKey(existing) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("libmanor-storage", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("keys");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const key = await new Promise((resolve, reject) => {
        const request = db.transaction("keys").objectStore("keys").get("v1");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (key) return key;
      if (existing) throw new Error("Missing storage key");
      const created = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      await new Promise((resolve, reject) => {
        const tx = db.transaction("keys", "readwrite", { durability: "strict" });
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
        tx.objectStore("keys").add(created, "v1");
      });
      return created;
    } finally {
      db.close();
    }
  }

  function params(name, iv) {
    return { name: "AES-GCM", iv, additionalData: encoder.encode("libmanor:v1:" + name) };
  }
  function base64(bytes) {
    let str = "";
    for (let i = 0; i < bytes.length; i += 8192) str += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(str);
  }
  async function seal(key, name, value) {
    if (value === undefined) throw new Error('Undefined storage value');
    if (plain.has(name)) return value;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(params(name, iv), key, encoder.encode(JSON.stringify(value)));
    return { v: 1, iv: base64(iv), data: base64(new Uint8Array(data)) };
  }
  async function open(key, name, value) {
    if (plain.has(name)) return value;
    if (value?.v !== 1) throw new Error("Invalid storage format");
    const bytes = str => Uint8Array.from(atob(str), c => c.charCodeAt(0));
    const data = await crypto.subtle.decrypt(params(name, bytes(value.iv)), key, bytes(value.data));
    return JSON.parse(new TextDecoder().decode(data));
  }
  async function transform(key, values, operation) {
    const entries = await Promise.all(Object.entries(values).map(async ([name, value]) =>
      [name, await operation(key, name, value)]));
    return Object.fromEntries(entries);
  }

  // ワーカーと各画面で初期化を直列化。旧形式の全項目と確認用の印を一度の set で置き換える。
  async function prepare() {
    await raw.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    return navigator.locks.request("libmanor-storage-v1", async () => {
      const saved = await raw.get(marker);
      if (Object.hasOwn(saved, marker)) {
        const key = await profileKey(true);
        if (await open(key, marker, saved[marker]) !== 1) throw new Error("Invalid storage key");
        return key;
      }
      const values = await raw.get(null);
      if (Object.values(values).some(v => v?.v === 1 && v.iv && v.data)) throw new Error("Missing storage marker");
      const key = await profileKey(false);
      await raw.set(await transform(key, { ...values, [marker]: 1 }, seal));
      return key;
    });
  }
  let ready;
  function getKey() {
    return ready ??= prepare().catch(() => { ready = null; throw report(); });
  }
  // 暗号化の所要時間で、同じ画面からの連続した設定変更が逆転しないようにする。
  let writes = Promise.resolve();
  const local = {
    async get(defaults) {
      try {
        const key = await getKey();
        await writes;
        const names = typeof defaults === "string" ? [defaults] : Object.keys(defaults);
        const values = await transform(key, await raw.get(names), open);
        return typeof defaults === "string" ? values : { ...defaults, ...values };
      } catch { throw report(); }
    },
    set(values) {
      const snapshot = structuredClone(values);
      const next = writes.then(async () => {
        const key = await getKey();
        await raw.set(await transform(key, snapshot, seal));
      }).catch(() => { throw report(); });
      writes = next.catch(() => {});
      return next;
    },
  };
  const onChanged = {
    addListener(listener) {
      let queue = Promise.resolve();
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return listener(changes, area);
        // 既存データの移行自体は値の変更ではない。古い平文を画面へ配らない。
        if (changes[marker]) return;
        queue = queue.then(async () => {
          const key = await getKey();
          const result = {};
          for (const [name, change] of Object.entries(changes)) {
            result[name] = change.newValue === undefined ? {} : { newValue: await open(key, name, change.newValue) };
          }
          return listener(result, area);
        }).catch(report);
      });
    },
  };
  return { local, onChanged };
})();
