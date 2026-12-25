// 拡張の画面の振る舞い（設定ページのカード直下の結果、サイドパネルの絞り込み、「取得」の戻り）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { parseHTML } from "linkedom";

const ticks = async (count = 10) => {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function load(context, files) {
  context.VrcLibManStorage = context.chrome?.storage;
  for (const file of files) runInContext(readFileSync(`extension/${file}`, "utf8"), context, { filename: file });
}

async function optionsHarness({ connection = { status: 200, hasToken: true }, fakeTimers = false, sendImpl = null, stored = {} } = {}) {
  const { window } = parseHTML(readFileSync("extension/options.html", "utf8"));
  // linkedom の <select> は .value を持たないため、ブラウザ相当の選択状態を補う。
  for (const select of window.document.querySelectorAll("select")) {
    let selectedValue = select.querySelector("option")?.getAttribute("value") ?? "";
    Object.defineProperty(select, "value", {
      configurable: true,
      get: () => selectedValue,
      set: (next) => {
        const value = String(next);
        if ([...select.querySelectorAll("option")].some((opt) => opt.getAttribute("value") === value)) {
          selectedValue = value;
        }
      },
    });
  }
  const local = { pairingToken: "ABCD-2345", routeDownloads: false, autoPurchase: true, showBadges: true, followPageAvatar: true, ...stored };
  let now = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const trackedTimers = new Set();
  let visibility = "visible";
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => visibility });
  class FakeDate extends Date {
    static now() { return now; }
  }
  const vmSetTimeout = fakeTimers
    ? (fn, ms) => { const id = nextTimer++; timers.set(id, { at: now + Math.max(0, ms ?? 0), fn }); return id; }
    : (fn, ms) => {
        const id = setTimeout(() => { trackedTimers.delete(id); fn(); }, ms);
        trackedTimers.add(id);
        return id;
      };
  const vmClearTimeout = fakeTimers
    ? (id) => { timers.delete(id); }
    : (id) => { trackedTimers.delete(id); clearTimeout(id); };
  const context = createContext({
    document: window.document,
    Node: window.Node,
    window: { confirm: () => true },
    URL,
    Date: fakeTimers ? FakeDate : Date,
    setTimeout: vmSetTimeout,
    clearTimeout: vmClearTimeout,
    chrome: {
      runtime: {
        getManifest: () => ({ version: "0.0.0" }),
        // 実際の chrome と同じく、答えは次のタスクで返す（イベントの配信が終わってから）。
        sendMessage: (message) => new Promise((resolve) => setTimeout(() => {
          if (sendImpl) resolve(sendImpl(message));
          else resolve(message.type === "connection" ? connection : { ok: true, enabled: message.enabled });
        }, 0)),
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: async (defaults) => ({ ...defaults, ...local }),
          set: (values) => new Promise((resolve) => setTimeout(() => resolve(Object.assign(local, values)), 0)),
        },
      },
      tabs: { query: async () => [] },
    },
  });
  load(context, ["shared.js", "request-policy.js", "ui.js", "options.js"]);
  await ticks();
  const document = window.document;
  const cardOf = (selector) => document.querySelector(selector).closest(".card");
  return {
    window,
    document,
    local,
    cardNote: (selector) => cardOf(selector).querySelector(".card-status")?.textContent ?? null,
    notes: () => [...document.querySelectorAll(".card-status")].map((note) => note.textContent),
    click: (selector) => document.querySelector(selector).dispatchEvent(new window.Event("click")),
    change: (selector, checked) => {
      document.querySelector(selector).checked = checked;
      document.querySelector(selector).dispatchEvent(new window.Event("change"));
    },
    advance: async (ms) => {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await ticks();
      }
      now = until;
    },
    setVisibility: (next) => {
      visibility = next;
      document.dispatchEvent(new window.Event("visibilitychange"));
    },
    cleanup: () => {
      for (const id of trackedTimers) clearTimeout(id);
      trackedTimers.clear();
      timers.clear();
    },
  };
}

test("the settings page puts each result under the card that was used, after the awaited work", async () => {
  const h = await optionsHarness();
  try {
    h.document.querySelector("#token").value = "WXYZ-6789";
    h.click("#save-token");
    await ticks();
    assert.equal(h.local.pairingToken, "WXYZ-6789");
    assert.equal(h.cardNote("#save-token"), "ペアリングコードを保存し、VRCLibMan に接続しました");
    assert.equal(h.document.querySelector("#save-token").textContent, "接続する");
    // 次の操作の結果は、そのカードの下だけに出る（前のカードの結果は消える）。
    h.change("#auto-purchase", false);
    await ticks();
    assert.equal(h.local.autoPurchase, false);
    assert.equal(h.cardNote("#auto-purchase"), "購入の自動登録と自動再送をオフにしました");
    assert.deepEqual(h.notes(), ["購入の自動登録と自動再送をオフにしました"]);
    h.change("#route-downloads", true);
    await ticks();
    assert.equal(h.cardNote("#route-downloads"), "ダウンロードしたファイルを自動整理します");
    h.change("#follow-page-avatar", false);
    await ticks();
    assert.equal(h.cardNote("#follow-page-avatar"), "ページを移っても、選んだアバターのままにします");
    // 上の帯も同じ文を出す。
    assert.equal(h.document.querySelector("#status").textContent, "ページを移っても、選んだアバターのままにします");
  } finally {
    h.cleanup();
  }
});

test("extension options expose only Normal (recommended) and Fast without concrete seconds, and migrate legacy intervals", async () => {
  for (const legacy of [500, 250, "unknown"]) {
    const h = await optionsHarness({ stored: { boothIntervalMs: legacy } });
    try {
      const select = h.document.querySelector("#booth-interval");
      const options = [...select.querySelectorAll("option")].map((opt) => ({ value: opt.value, text: opt.textContent }));
      assert.deepEqual(options, [
        { value: "1000", text: "通常" },
        { value: "750", text: "高速" },
      ]);
      const cardText = select.closest(".setrow").textContent;
      assert.match(cardText, /「通常」をおすすめします。「高速」にすると BOOTH へのアクセス頻度が上がります。/);
      assert.doesNotMatch(cardText, /\d+(?:\.\d+)?\s*(?:秒|ms)/, "no concrete seconds in setting UI");
      assert.equal(select.value, "1000", `legacy ${legacy} selects normal`);
      assert.equal(h.local.boothIntervalMs, 1000, `legacy ${legacy} persists as 1000`);
    } finally {
      h.cleanup();
    }
  }

  // 750ms はそのまま維持され、切り替え通知にも具体的な秒数を出さない。
  const hFast = await optionsHarness({ stored: { boothIntervalMs: 750 } });
  try {
    const select = hFast.document.querySelector("#booth-interval");
    assert.equal(select.value, "750");
    assert.equal(hFast.local.boothIntervalMs, 750);
    select.value = "1000";
    select.dispatchEvent(new hFast.window.Event("change"));
    await ticks();
    assert.equal(hFast.local.boothIntervalMs, 1000);
    assert.equal(hFast.cardNote("#booth-interval"), "BOOTH へのアクセス速度を「通常」にしました");
    assert.doesNotMatch(hFast.cardNote("#booth-interval"), /\d+(?:\.\d+)?\s*(?:秒|ms)/);
    select.value = "750";
    select.dispatchEvent(new hFast.window.Event("change"));
    await ticks();
    assert.equal(hFast.local.boothIntervalMs, 750);
    assert.equal(hFast.cardNote("#booth-interval"), "BOOTH へのアクセス速度を「高速」にしました");
    assert.doesNotMatch(hFast.cardNote("#booth-interval"), /\d+(?:\.\d+)?\s*(?:秒|ms)/);
  } finally {
    hFast.cleanup();
  }
});

test("a connection that cannot be confirmed is not reported as confirmed", async () => {
  const h = await optionsHarness({ connection: { status: 401, hasToken: true } });
  try {
    h.click("#save-token");
    await ticks();
    const note = h.cardNote("#save-token");
    assert.ok(note, "the pairing card shows the result");
    assert.doesNotMatch(note, /確認しました|接続しました/);
  } finally {
    h.cleanup();
  }
});

test("the settings page auto-dismisses good notices after 3s, pauses on hover/focus/hidden, and keeps warn notices", async () => {
  const h = await optionsHarness({ fakeTimers: true });
  try {
    const statusBar = h.document.querySelector("#status-bar");
    const closeBtn = h.document.querySelector("#status-close");
    const fire = (el, type, init = {}) => {
      const event = new h.window.Event(type, { bubbles: true });
      Object.assign(event, init);
      el.dispatchEvent(event);
    };

    // 通常の成功通知は 3000ms で上の帯とカード直下の両方が消える。
    h.change("#auto-purchase", false);
    await ticks();
    assert.equal(statusBar.hidden, false);
    assert.equal(h.cardNote("#auto-purchase"), "購入の自動登録と自動再送をオフにしました");
    await h.advance(2999);
    assert.equal(statusBar.hidden, false);
    assert.equal(h.cardNote("#auto-purchase"), "購入の自動登録と自動再送をオフにしました");
    await h.advance(1);
    assert.equal(statusBar.hidden, true);
    assert.deepEqual(h.notes(), []);

    // ホバー中・フォーカス中は止まり、離れると最低 1500ms 残る。
    h.change("#show-badges", false);
    await ticks();
    await h.advance(2500);
    fire(statusBar, "mouseenter");
    await h.advance(10_000);
    assert.equal(statusBar.hidden, false, "hover keeps status bar visible");
    fire(closeBtn, "focusin", { relatedTarget: null });
    fire(statusBar, "mouseleave");
    await h.advance(10_000);
    assert.equal(statusBar.hidden, false, "focus keeps status bar visible after mouse leaves");
    fire(closeBtn, "focusout", { relatedTarget: h.document.body });
    await h.advance(1499);
    assert.equal(statusBar.hidden, false, "leaving gives at least 1500ms");
    await h.advance(1);
    assert.equal(statusBar.hidden, true);

    // タブが非表示の間は進まず、戻ってから残り時間だけ進む。
    h.setVisibility("hidden");
    h.change("#follow-page-avatar", false);
    await ticks();
    await h.advance(60_000);
    assert.equal(statusBar.hidden, false, "hidden tab pauses countdown");
    h.setVisibility("visible");
    await h.advance(2999);
    assert.equal(statusBar.hidden, false);
    await h.advance(1);
    assert.equal(statusBar.hidden, true);

    // 連続で操作しても古いタイマーが新しい通知を消さない。
    h.change("#auto-purchase", true);
    await ticks();
    await h.advance(2500);
    h.change("#follow-page-avatar", true);
    await ticks();
    await h.advance(500);
    assert.equal(statusBar.hidden, false, "old timer does not clear new notice");
    assert.equal(h.document.querySelector("#status").textContent, "見ている商品の対応アバターを先頭に出して選びます");
    await h.advance(2499);
    assert.equal(statusBar.hidden, false);
    await h.advance(1);
    assert.equal(statusBar.hidden, true);

    // 手動「閉じる」で消せる。
    h.change("#route-downloads", true);
    await ticks();
    assert.equal(statusBar.hidden, false);
    h.click("#status-close");
    assert.equal(statusBar.hidden, true);
    assert.deepEqual(h.notes(), []);
  } finally {
    h.cleanup();
  }

  // warn 通知は時間経過では消えず、閉じるまで残る。
  const hWarn = await optionsHarness({ connection: { status: 401, hasToken: true }, fakeTimers: true });
  try {
    hWarn.click("#save-token");
    await ticks();
    assert.equal(hWarn.document.querySelector("#status-bar").hidden, false);
    assert.ok(hWarn.cardNote("#save-token"));
    await hWarn.advance(10 * 60_000);
    assert.equal(hWarn.document.querySelector("#status-bar").hidden, false, "warn notice persists");
    assert.ok(hWarn.cardNote("#save-token"));
    hWarn.click("#status-close");
    assert.equal(hWarn.document.querySelector("#status-bar").hidden, true);
    assert.deepEqual(hWarn.notes(), []);
  } finally {
    hWarn.cleanup();
  }
});

test("sidepanel auto-dismisses successful route-downloads status after 3s and keeps errors", async () => {
  const { window } = parseHTML(readFileSync("extension/sidepanel.html", "utf8"));
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const stored = { pairingToken: "ABCD-2345", routeDownloads: false, pendingDeliveries: [], downloadIntents: [], importHistory: [] };
  let nextTimer = 1;
  const timers = new Map();
  let nextReply = { ok: true, enabled: true };
  const context = createContext({
    document: window.document,
    Node: window.Node,
    window,
    URL,
    Date,
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    chrome: {
      runtime: {
        getManifest: () => ({ version: "0.9.8" }),
        getURL: (p) => `chrome-extension://test/${p}`,
        openOptionsPage() {},
        sendMessage: (msg) => new Promise((resolve) => setTimeout(() => resolve(msg.type === "connection" ? { hasToken: true, status: 200 } : nextReply), 0)),
      },
      storage: {
        onChanged: { addListener() {} },
        local: { get: async (d) => ({ ...d, ...stored }), set: async (v) => Object.assign(stored, v) },
        session: { get: async () => ({ job: null, panelView: "" }), remove: async () => {} },
      },
      tabs: { query: async () => [], onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
      downloads: { search: async () => [] },
    },
  });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "library.js", "sidepanel.js"]);
  await ticks(20);
  const routeInput = window.document.querySelector("#route-downloads");
  const routeStatus = window.document.querySelector("#route-status");

  routeInput.checked = true;
  routeInput.dispatchEvent(new window.Event("change"));
  await ticks(10);
  assert.equal(routeStatus.hidden, false);
  assert.equal(routeStatus.textContent, "ダウンロードしたファイルを自動整理します");
  const routeTimers = [...timers.entries()].filter(([, t]) => t.ms === 3000);
  assert.equal(routeTimers.length, 1);
  timers.delete(routeTimers[0][0]);
  routeTimers[0][1].fn();
  assert.equal(routeStatus.hidden, true);
  assert.equal(routeStatus.textContent, "");

  nextReply = { ok: false, enabled: false, error: "アプリに接続できません" };
  routeInput.checked = true;
  routeInput.dispatchEvent(new window.Event("change"));
  await ticks(10);
  assert.equal(routeStatus.hidden, false);
  assert.equal(routeStatus.textContent, "アプリに接続できません");
  assert.equal([...timers.values()].filter((t) => t.ms === 3000).length, 0, "warn route status does not schedule auto-dismiss");
});

function libraryHarness(catalog) {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const scopes = [];
  const context = createContext({
    document: window.document,
    Node: window.Node,
    URL,
    Date,
    setTimeout,
    ResizeObserver: class { observe() {} },
    IntersectionObserver: class { observe() {} unobserve() {} },
  });
  load(context, ["shared.js", "ui.js", "library.js"]);
  const send = async (message) => {
    if (message.type === "library-avatars") {
      return catalog ?? { avatars: [{ id: "lime", displayName: "ライム", itemCount: 1 }, { id: "plum", displayName: "プラム", itemCount: 1 }], assetCount: 1, worldCount: 0 };
    }
    if (message.type === "library-items") {
      return { sections: [{ key: "outfit", label: "衣装", items: [{ boothId: "111111", title: `${message.avatar || message.kind}のワンピース`, shop: "店" }] }] };
    }
    return {};
  };
  const library = context.VrcLibManLibrary.create({ send, getToken: async () => "", openItem() {}, onScope: (scope) => scopes.push(scope), getSavedScope: () => "avatar:lime" });
  window.document.body.append(library.node);
  const input = library.node.querySelector('input[type="search"]');
  return {
    library,
    input,
    scopes,
    type: (text) => {
      input.value = text;
      input.dispatchEvent(new window.Event("input"));
    },
    press: (name) => [...library.node.querySelectorAll("button.av")].find((button) => button.title === name).dispatchEvent(new window.Event("click")),
    buttons: () => [...library.node.querySelectorAll(".sections button")].map((button) => button.textContent),
  };
}

test("owned avatars and compatible products filter independently, including after a refresh", async () => {
  const catalog = {
    avatars: [{ id: "lime", displayName: "ライム", owned: false }, { id: "plum", displayName: "プラム", owned: true }],
    compatibleAssetIds: ["111111"],
  };
  const h = libraryHarness(catalog);
  const { library } = h;
  const names = () => [...library.node.querySelectorAll(".rail-scroll .av")].map((b) => b.title);
  library.setReachable(true);
  await ticks();
  h.type("ワンピ");
  library.setFilters(true, false);
  await ticks();
  assert.deepEqual(names(), ["プラム"]);
  assert.equal(library.state.scope, "avatar:plum");
  library.setPage({ productId: "222222", avatarIds: ["lime"] });
  assert.equal(library.state.scope, "avatar:plum");
  assert.equal(h.input.value, "ワンピ");
  library.setFilters(false, true);
  assert.equal(h.input.value, "ワンピ");
  h.press("すべて");
  await ticks();
  assert.equal(names().length, 2);
  assert.equal(h.input.value, "");
  h.type("ワンピ");
  assert.ok(library.node.querySelector(".tile"));
  catalog.compatibleAssetIds = [];
  catalog.avatars[1].owned = false;
  library.setFilters(true, true);
  await library.refresh();
  assert.deepEqual(names(), []);
  assert.equal(library.state.scope, "kind:asset");
  assert.deepEqual(h.buttons(), ["絞り込みを外す"]);
  assert.equal(library.node.querySelector(".tile"), null);
  library.node.querySelector(".empty-state button").dispatchEvent(new h.input.ownerDocument.defaultView.Event("click"));
  assert.equal(library.state.compatibleOnly, false);
  assert.equal(library.state.ownedOnly, true);
  assert.ok(library.node.querySelector(".genre"));
  library.setFilters(true, true);
  h.press("ワールド");
  await ticks();
  assert.ok(library.node.querySelector(".genre"));
  assert.equal(library.node.querySelector("#compatible-assets-only").closest(".lib-filter").hidden, true);
});

test("the side panel keeps the filter text when the page moves the selection, and clears it when the person switches", async () => {
  const h = libraryHarness();
  h.library.setReachable(true);
  await ticks();
  assert.equal(h.library.state.scope, "avatar:lime");
  assert.ok([...h.library.node.querySelectorAll(".lib-filter")].every((row) => row.hidden), "old app without ownership data");
  h.type("ワンピ");
  // BOOTH の別の商品へ移り、自動でプラムに切り替わっても、打っている文字は残る。
  h.library.setPage({ productId: "222222", avatarIds: ["plum"] });
  await ticks();
  assert.equal(h.library.state.scope, "avatar:plum");
  assert.equal(h.input.value, "ワンピ");
  assert.equal(h.library.state.filter, "ワンピ");
  assert.deepEqual(h.scopes, [], "an automatic switch is not saved as the person's choice");
  // 合う商品が無いときは「絞り込みを外す」を出し、押すと外れる。
  h.type("無い語");
  assert.deepEqual(h.buttons(), ["絞り込みを外す"]);
  h.library.node.querySelector(".sections button").dispatchEvent(new h.input.ownerDocument.defaultView.Event("click"));
  assert.equal(h.input.value, "");
  // 本人が選び直したときは、前の絞り込みを外す。
  h.type("ワンピ");
  h.press("すべて");
  await ticks();
  assert.equal(h.library.state.scope, "kind:asset");
  assert.equal(h.input.value, "");
  assert.equal(h.library.state.filter, "");
  assert.deepEqual(h.scopes, ["kind:asset"]);
});

test("the side panel retries transient thumbnail failures, keeps avatar initials until loaded, and avoids flickering on re-render", async () => {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const observed = new Set();
  let observerCallback = null;
  let blobSeq = 0;
  class TestURL extends URL {
    static createObjectURL() { return `blob:thumb-${++blobSeq}`; }
    static revokeObjectURL() {}
  }
  const fetchCounts = new Map();
  const responses = new Map([
    ["100001", async () => ({ ok: false, status: 502 })],
    ["100002", async () => ({ ok: false, status: 404 })],
    ["200001", async () => { throw new Error("network down"); }],
  ]);
  const context = createContext({
    document: window.document,
    Node: window.Node,
    URL: TestURL,
    Date,
    setTimeout,
    AbortSignal,
    chrome: { runtime: { getManifest: () => ({ version: "0.9.8" }) } },
    fetch: async (_url, options) => {
      const { id } = JSON.parse(options.body);
      fetchCounts.set(id, (fetchCounts.get(id) || 0) + 1);
      return responses.get(id)();
    },
    ResizeObserver: class { observe() {} },
    IntersectionObserver: class {
      constructor(cb) { observerCallback = cb; }
      observe(el) { observed.add(el); }
      unobserve(el) { observed.delete(el); }
    },
  });
  load(context, ["shared.js", "ui.js", "library.js"]);
  const send = async (message) => {
    if (message.type === "library-avatars") {
      return {
        avatars: [
          { id: "lime", displayName: "ライム", thumbnailId: "100001", itemCount: 1 },
          { id: "plum", displayName: "プラム", thumbnailId: "100002", itemCount: 1 },
        ],
        assetCount: 1,
        worldCount: 0,
      };
    }
    if (message.type === "library-items") {
      return {
        sections: [{
          key: "outfit",
          label: "衣装",
          items: [{ boothId: "200001", title: "衣装", shop: "店", hasThumbnail: true }],
        }],
      };
    }
    return {};
  };
  const library = context.VrcLibManLibrary.create({
    send,
    getToken: () => "ABCD-2345",
    openItem() {},
    onScope() {},
    getSavedScope: () => "avatar:lime",
  });
  window.document.body.append(library.node);
  const flushObserver = () => {
    const targets = [...observed];
    if (targets.length && observerCallback) observerCallback(targets.map((target) => ({ target, isIntersecting: true })));
  };
  const faceOf = (name) => [...library.node.querySelectorAll("button.av")].find((button) => button.title === name).querySelector(".face");
  const press = (name) => [...library.node.querySelectorAll("button.av")].find((button) => button.title === name).dispatchEvent(new window.Event("click"));

  library.setReachable(true);
  await ticks();
  // Before images resolve, avatar faces show their initial.
  assert.equal(faceOf("ライム").textContent, "ラ");
  assert.equal(faceOf("プラム").textContent, "プ");
  flushObserver();
  await ticks();
  assert.equal(fetchCounts.get("100001"), 1);
  assert.equal(fetchCounts.get("100002"), 1);
  assert.equal(fetchCounts.get("200001"), 1);
  assert.equal(faceOf("ライム").textContent, "ラ");
  assert.equal(faceOf("ライム").querySelector("img"), null);
  assert.equal(faceOf("プラム").textContent, "プ");
  assert.equal(library.node.querySelector(".tile .thumb img"), null);

  // Recover upstream: 502 and network error retry on the next render, while 404 stays cached until refresh().
  responses.set("100001", async () => ({ ok: true, status: 200, blob: async () => ({ type: "image/png" }) }));
  responses.set("100002", async () => ({ ok: true, status: 200, blob: async () => ({ type: "image/png" }) }));
  responses.set("200001", async () => ({ ok: true, status: 200, blob: async () => ({ type: "image/jpeg" }) }));
  press("プラム");
  await ticks();
  flushObserver();
  await ticks();
  assert.equal(fetchCounts.get("100001"), 2);
  assert.equal(fetchCounts.get("200001"), 2);
  assert.equal(fetchCounts.get("100002"), 1);
  assert.match(faceOf("ライム").querySelector("img").src, /^blob:/);
  assert.equal(faceOf("ライム").textContent, "");
  assert.equal(faceOf("プラム").textContent, "プ");
  assert.match(library.node.querySelector(".tile .thumb img").src, /^blob:/);

  // Switching back keeps the cached avatar face synchronously with no flash back to the initial.
  press("ライム");
  assert.match(faceOf("ライム").querySelector("img").src, /^blob:/);
  assert.equal(faceOf("ライム").textContent, "");
  await ticks();
  flushObserver();
  await ticks();
  assert.equal(fetchCounts.get("100001"), 2);
  assert.equal(fetchCounts.get("200001"), 2);

  // Refresh clears 404 entries so missing thumbnails can be fetched again.
  await library.refresh();
  flushObserver();
  await ticks();
  assert.equal(fetchCounts.get("100002"), 2);
  assert.match(faceOf("プラム").querySelector("img").src, /^blob:/);
  assert.equal(fetchCounts.get("100001"), 2);
  assert.equal(fetchCounts.get("200001"), 2);
});

test("a file button returns from 「取得中」 to 「取得」 when the browser drops the download", async () => {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  const context = createContext({ document: window.document, Node: window.Node, URL, Date, setTimeout });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js"]);
  const cards = context.VrcLibManPageCards;
  const product = { boothId: "123456", title: "見本", downloads: [{ downloadableId: "555555", filename: "a.zip", variation: "" }] };
  const view = (startedDownloads, downloadIntents, busyDownloads = new Set()) => ({
    tab: { id: 1 },
    products: [product],
    statuses: new Map(),
    stored: { routeDownloads: true, downloadIntents },
    startedDownloads,
    busyDownloads,
  });
  const act = { send: async () => ({ ok: true }), say() {}, setDownloadState() {}, fileMessage: () => null };
  const label = (v) => cards.filesCard(v, act, "").querySelector("button").textContent;
  assert.equal(label(view(new Set(), [])), "取得");
  assert.equal(label(view(new Set(), [], new Set(["555555"]))), "取得を始めています…");
  const started = new Set(["555555"]);
  const intents = [{ id: "i", file: { downloadableId: "555555" } }];
  assert.equal(label(view(started, intents)), "取得中");
  // 記録があるあいだは「取得中」のまま。
  cards.forgetEndedDownloads(started, intents);
  assert.equal(label(view(started, intents)), "取得中");
  // ブラウザで取り消すと background が記録を消す。画面も「取得」に戻る。
  cards.forgetEndedDownloads(started, []);
  assert.equal(started.size, 0);
  assert.equal(label(view(started, [])), "取得");
});

test("the popup's 「取得」 shows 「取得中」 until the browser drops the download, then can be pressed again", async () => {
  const { window } = parseHTML(readFileSync("extension/popup.html", "utf8"));
  const product = { boothId: "123456", title: "見本", downloads: [{ downloadableId: "555555", filename: "a.zip", variation: "" }] };
  const local = { pairingToken: "ABCD-2345", routeDownloads: true, pendingDeliveries: [], importHistory: [], downloadIntents: [] };
  const listeners = [];
  const context = createContext({
    document: window.document,
    Node: window.Node,
    window: { close() {} },
    URL,
    Date,
    setTimeout,
    chrome: {
      runtime: {
        getURL: (path) => `chrome-extension://test/${path}`,
        openOptionsPage() {},
        async sendMessage(message) {
          if (message.type === "connection") return { hasToken: true, status: 200 };
          if (message.type === "product-status") return { products: [{ boothId: "123456", registered: true, avatars: [] }] };
          if (message.type === "start-download") {
            // background は記録を置いてから答える。
            local.downloadIntents = [{ id: "i", file: { downloadableId: message.downloadableId } }];
            return { ok: true };
          }
          return { ok: true };
        },
      },
      storage: {
        onChanged: { addListener: (listener) => listeners.push(listener) },
        local: { get: async (defaults) => ({ ...defaults, ...local }), set: async (values) => Object.assign(local, values) },
        session: { get: async () => ({ job: null }) },
      },
      tabs: { query: async () => [{ id: 1, url: "https://booth.pm/ja/items/123456", windowId: 1 }], sendMessage: async () => ({ products: [product] }), reload() {}, create() {} },
    },
  });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "popup.js"]);
  await ticks(20);
  const fileButton = () => window.document.querySelector('[data-card="files"] button');
  assert.equal(fileButton().textContent, "取得");
  fileButton().dispatchEvent(new window.Event("click"));
  await ticks();
  for (const listener of listeners) listener({ downloadIntents: { newValue: local.downloadIntents } }, "local");
  assert.equal(fileButton().textContent, "取得中");
  assert.equal(fileButton().disabled, true);
  // ブラウザで取得を取り消すと、background が記録を消す。ボタンは「取得」に戻り、また押せる。
  local.downloadIntents = [];
  for (const listener of listeners) listener({ downloadIntents: { newValue: [] } }, "local");
  await ticks();
  assert.equal(fileButton().textContent, "取得");
  assert.equal(fileButton().disabled, false);
});

test("BOOTH page marks keep light-page colors and neutral chip backgrounds in dark mode", () => {
  const content = readFileSync("extension/content.js", "utf8");
  const style = content.slice(content.indexOf("const STYLE = `"), content.indexOf("`;", content.indexOf("const STYLE = `")));
  const dark = style.slice(style.indexOf("@media (prefers-color-scheme: dark)"));
  const darkBlock = dark.slice(0, dark.indexOf("\n    }\n") + 6);
  // ページ地に直接載る色は、ダークの塊で書き換えない。
  assert.doesNotMatch(darkBlock, /--on-page-/);
  assert.match(style, /\.chip \{[^}]*background: #f4f4f6/);
  assert.doesNotMatch(style, /\.chip(?:\.warn)? \{[^}]*(?:border:|--on-page-warn)/);
  for (const rule of [".chip {", ".chip.good {", ".status {", ".status.good {"]) {
    const line = style.split("\n").find((row) => row.trim().startsWith(rule));
    assert.ok(line, rule);
    assert.match(line, /color: var\(--on-page-/, rule);
  }
});

test("page kinds separate the order list, an order detail and a checkout page", () => {
  const context = createContext({ URL });
  load(context, ["shared.js"]);
  const shared = context.VrcLibManShared;
  const cases = {
    "https://accounts.booth.pm/orders": "orders",
    "https://accounts.booth.pm/orders/": "orders",
    "https://accounts.booth.pm/orders?page=3": "orders",
    "https://accounts.booth.pm/orders/90000001": "order-detail",
    "https://accounts.booth.pm/orders/90000001/": "order-detail",
    "https://checkout.booth.pm/orders/90000001": "checkout",
    "https://checkout.booth.pm/orders/90000001/": "checkout",
    "https://checkout.booth.pm/cart": "booth",
    "https://accounts.booth.pm/library/gifts": "library",
    "https://booth.pm/ja/items/123456": "item",
    "https://example.com/orders/90000001": "other",
  };
  for (const [href, kind] of Object.entries(cases)) assert.equal(shared.pageKind(href), kind, href);
  assert.equal(shared.isOrdersKind("orders") && shared.isOrdersKind("order-detail") && !shared.isOrdersKind("checkout"), true);
  assert.equal(shared.readsProducts("order-detail") && shared.readsProducts("library") && !shared.readsProducts("orders"), true);
  for (const kind of ["purchases-full", "manual-checkout", "manual-order-detail"]) assert.ok(shared.HISTORY_LABELS[kind], kind);
  assert.ok(shared.JOB_LABELS["purchases-full"]);
});

test("page cards offer this-page sending, a full re-read, one order and one checkout", async () => {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  const context = createContext({ document: window.document, Node: window.Node, URL, Date, setTimeout });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js"]);
  const cards = context.VrcLibManPageCards;
  const jobs = [];
  const sent = [];
  const said = [];
  const act = {
    startJob: (kind) => jobs.push(kind),
    send: async (message) => { sent.push(message); return { ok: true, text: "送りました" }; },
    say: (text, tone) => said.push([text, tone]),
    openUrl() {},
    message: () => null,
  };
  const base = { busy: false, stored: { importHistory: [] }, statuses: new Map(), products: [] };
  const buttons = (node) => Object.fromEntries([...node.querySelectorAll("button")].map((button) => [button.textContent, button]));

  const library = buttons(cards.libraryCard({ ...base, kind: "library", tab: { id: 1, url: "https://accounts.booth.pm/library" } }, act));
  library["このページだけを送る"].dispatchEvent(new window.Event("click"));
  assert.deepEqual(jobs, ["page"]);

  const list = buttons(cards.ordersCard({ ...base, kind: "orders", tab: { id: 1 } }, act));
  assert.equal(list["この注文だけを送る"], undefined, "the order list has no single-order button");
  list["最初から読み直す"].dispatchEvent(new window.Event("click"));
  assert.deepEqual(jobs, ["page", "purchases-full"]);

  const detailCard = cards.ordersCard({ ...base, kind: "order-detail", tab: { id: 7 } }, act);
  assert.equal(detailCard.querySelector(".title").textContent, "注文の詳細");
  const detail = buttons(detailCard);
  assert.ok(detail["購入履歴を読み込む"] && detail["最初から読み直す"], "an order detail keeps the purchase-history controls");
  detail["この注文だけを送る"].dispatchEvent(new window.Event("click"));
  await ticks();
  assert.deepEqual({ ...sent.at(-1) }, { type: "manual-order-detail", tabId: 7 });
  assert.deepEqual([...said.at(-1)], ["送りました", "good"]);

  const checkout = buttons(cards.checkoutCard({ ...base, kind: "checkout", tab: { id: 8 } }, act));
  checkout["この購入を登録"].dispatchEvent(new window.Event("click"));
  await ticks();
  assert.deepEqual({ ...sent.at(-1) }, { type: "manual-checkout", tabId: 8 });
  // 画面の act.manual があれば、それに任せる。
  const manual = [];
  buttons(cards.checkoutCard({ ...base, kind: "checkout", tab: { id: 8 } }, { ...act, manual: (type) => manual.push(type) }))["この購入を登録"].dispatchEvent(new window.Event("click"));
  assert.deepEqual([...manual], ["manual-checkout"]);
});

test("the popup on an order detail shows the order card and its files; on a checkout, the register button", async () => {
  const product = { boothId: "123456", title: "見本", downloads: [{ downloadableId: "555555", filename: "a.zip", variation: "" }] };
  async function popupAt(url) {
    const { window } = parseHTML(readFileSync("extension/popup.html", "utf8"));
    const local = { pairingToken: "ABCD-2345", routeDownloads: true, pendingDeliveries: [], importHistory: [], downloadIntents: [] };
    const context = createContext({
      document: window.document, Node: window.Node, window: { close() {} }, URL, Date, setTimeout,
      chrome: {
        runtime: {
          getURL: (path) => `chrome-extension://test/${path}`,
          openOptionsPage() {},
          async sendMessage(message) {
            if (message.type === "connection") return { hasToken: true, status: 200 };
            if (message.type === "product-status") return { products: [] };
            return { ok: true };
          },
        },
        storage: {
          onChanged: { addListener() {} },
          local: { get: async (defaults) => ({ ...defaults, ...local }), set: async (values) => Object.assign(local, values) },
          session: { get: async () => ({ job: null }) },
        },
        tabs: { query: async () => [{ id: 1, url, windowId: 1 }], sendMessage: async () => ({ products: [product] }), reload() {}, create() {} },
      },
    });
    load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "popup.js"]);
    await ticks(20);
    return window.document;
  }
  const detail = await popupAt("https://accounts.booth.pm/orders/90000001");
  const labels = [...detail.querySelectorAll("#main button")].map((button) => button.textContent);
  assert.ok(labels.includes("この注文だけを送る"));
  assert.ok(labels.includes("最初から読み直す"));
  assert.ok(detail.querySelector('[data-card="files"]'), "files found on the order detail can be fetched one by one");
  const checkout = await popupAt("https://checkout.booth.pm/orders/90000001/");
  assert.ok([...checkout.querySelectorAll("#main button")].some((button) => button.textContent === "この購入を登録"));
});

test("the side panel shows a refused delivery with its reason, and resends or dismisses one entry", async () => {
  const { window } = parseHTML(readFileSync("extension/sidepanel.html", "utf8"));
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const stored = {
    pairingToken: "ABCD-2345", routeDownloads: false, downloadIntents: [], importHistory: [],
    pendingDeliveries: [
      { id: "bad", token: "ABCD2345", notice: { filename: "bad.zip" }, lastError: "アプリが受け付けませんでした（エラー 400）", permanentError: "アプリが受け付けませんでした（エラー 400）" },
      { id: "wait", token: "ABCD2345", notice: { filename: "wait.zip" }, lastError: "アプリに接続できません" },
    ],
  };
  const sent = [];
  const context = createContext({
    document: window.document, Node: window.Node, window, URL, Date, setTimeout, clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    chrome: {
      runtime: {
        getManifest: () => ({ version: "0.9.9" }),
        getURL: (p) => `chrome-extension://test/${p}`,
        openOptionsPage() {},
        sendMessage: async (msg) => { sent.push(msg); return msg.type === "connection" ? { hasToken: true, status: 200 } : { ok: true }; },
      },
      storage: {
        onChanged: { addListener() {} },
        local: { get: async (d) => ({ ...d, ...stored }), set: async (v) => Object.assign(stored, v) },
        session: { get: async () => ({ job: null, panelView: "log" }), remove: async () => {} },
      },
      tabs: { query: async () => [], onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
      downloads: { search: async () => [] },
    },
  });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "library.js", "sidepanel.js"]);
  await ticks(20);
  const row = (id) => window.document.querySelector(`[data-delivery="${id}"]`);
  assert.match(row("bad").textContent, /受け付けませんでした.*自動では再送しません/);
  assert.match(row("wait").textContent, /アプリに接続できません/);
  row("bad").querySelector('[data-action="retry-delivery"]').dispatchEvent(new window.Event("click"));
  row("wait").querySelector('[data-action="dismiss-delivery"]').dispatchEvent(new window.Event("click"));
  await ticks();
  assert.deepEqual(sent.filter((m) => m.type.endsWith("-delivery")).map((m) => [m.type, m.id]), [["retry-delivery", "bad"], ["dismiss-delivery", "wait"]]);
});

// content.js をページの見本で動かし、印を付けるカードとして数えた商品 ID を見る。
async function contentAt(url, html) {
  const { window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const sent = [];
  const context = createContext({
    document: window.document, window, URL, setTimeout, clearTimeout, Option: window.Option || class {},
    location: new URL(url),
    getComputedStyle: () => ({ display: "block", flexDirection: "row", gridTemplateColumns: "" }),
    MutationObserver: class { observe() {} },
    chrome: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (message) => {
          sent.push(message);
          if (message.type === "page-state") return { paired: true, routeDownloads: false, showBadges: true };
          if (message.type === "product-status") return { products: message.ids.map((boothId) => ({ boothId, registered: true, avatars: [] })) };
          return { ok: true };
        },
      },
    },
  });
  context.globalThis = context;
  context.addEventListener = () => {};
  load(context, ["extract.js", "companion.js", "content.js"]);
  await ticks(20);
  const asked = sent.filter((m) => m.type === "product-status").flatMap((m) => m.ids);
  return { asked, document: window.document };
}

test("on a shop item page the mark goes after the item title, not the shop name heading", async () => {
  const { asked, document } = await contentAt("https://sample.booth.pm/items/424242", `
    <h1 class="booth-title"><a class="shop-name" href="/">架空工房</a></h1>
    <main><h2 class="item-name">架空の服</h2>
    <div id="more_items"><div class="item-card"><a href="/items/999901"><img src="a.jpg">別</a></div></div></main>`);
  assert.ok(asked.includes("424242"));
  const mark = document.querySelector("h2.item-name").nextElementSibling;
  assert.ok(mark && mark.hasAttribute("data-vrclibman"), "the mark follows the item title");
  assert.equal(document.querySelector(".booth-title").nextElementSibling?.hasAttribute("data-vrclibman") ?? false, false);
});

test("shop top and wish list cards are each counted once, and a list holding many products is never one card", async () => {
  const { asked, document } = await contentAt("https://sample.booth.pm/", `
    <div class="container"><ul class="market-items">
      <li><div class="item"><a href="https://sample.booth.pm/items/700001"><img src="a.jpg"></a><a href="https://sample.booth.pm/items/700001">服A</a></div></li>
      <li><div class="item"><a href="https://sample.booth.pm/items/700002"><img src="b.jpg"></a><a href="https://sample.booth.pm/items/700002">服B</a></div></li>
    </ul>
    <div class="grid"><div class="relative"><div class="relative"><a href="https://booth.pm/ja/items/700003"><img src="c.jpg"></a></div><a href="https://booth.pm/ja/items/700003">服C</a></div>
      <div class="relative"><div class="relative"><a href="https://booth.pm/ja/items/700004"><img src="d.jpg"></a></div><a href="https://booth.pm/ja/items/700004">服D</a></div></div>
    <nav><a href="https://sample.booth.pm/items/700009"><img src="n.jpg"></a></nav></div>`);
  assert.deepEqual([...new Set(asked)].sort(), ["700001", "700002", "700003", "700004"]);
  const marked = [...document.querySelectorAll("[data-vrclibman]")].map((node) => node.parentElement);
  assert.equal(marked.length, 4, "one mark per product card");
  for (const card of marked) {
    const ids = new Set([...card.querySelectorAll('a[href*="/items/"]')].map((a) => /items\/(\d+)/.exec(a.getAttribute("href"))[1]));
    assert.equal(ids.size, 1);
  }
  assert.equal(document.querySelector(".grid").querySelector(":scope > [data-vrclibman]"), null);
});

test("the side panel sends the key for thumbnails only to a listener that proves it", async () => {
  const { webcrypto, createHmac } = await import("node:crypto");
  const KEY = "0123456789abcdef0123456789abcdef";
  const proof = (key, nonce) => createHmac("sha256", key).update(Buffer.concat([Buffer.from("vrclibman-extension-server-proof-v1"), Buffer.from(nonce, "hex")])).digest("hex");
  async function panel(stored, answerKey) {
    const { window } = parseHTML(readFileSync("extension/sidepanel.html", "utf8"));
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const fetched = [];
    const context = createContext({
      document: window.document, Node: window.Node, window, URL, Date, AbortSignal, crypto: webcrypto,
      setTimeout, clearTimeout,
      ResizeObserver: class { observe() {} disconnect() {} },
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      fetch: async (url, request) => {
        fetched.push({ url, auth: request.headers?.Authorization });
        const { nonce } = JSON.parse(request.body || "{}");
        return { ok: true, status: 200, async json() { return { proof: proof(answerKey, nonce) }; } };
      },
      chrome: {
        runtime: {
          getManifest: () => ({ version: "0.9.8" }),
          getURL: (p) => `chrome-extension://test/${p}`,
          openOptionsPage() {},
          sendMessage: async (msg) => (msg.type === "connection" ? { hasToken: true, status: 200 } : {}),
        },
        storage: {
          onChanged: { addListener() {} },
          local: { get: async (d) => ({ ...d, ...stored }), set: async () => {} },
          session: { get: async () => ({ job: null, panelView: "" }), remove: async () => {} },
        },
        tabs: { query: async () => [], onActivated: { addListener() {} }, onUpdated: { addListener() {} } },
        downloads: { search: async () => [] },
      },
    });
    load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "library.js", "sidepanel.js"]);
    await ticks(20);
    fetched.length = 0;
    return { token: () => context.sidePanelUnderTest.thumbToken(), fetched };
  }
  const good = await panel({ extensionKey: KEY, extensionKeyObtained: true }, KEY);
  assert.equal(await good.token(), KEY);
  assert.deepEqual(good.fetched.map((row) => [row.url, row.auth]), [["http://127.0.0.1:17321/extension/hello", undefined]]);
  const fake = await panel({ extensionKey: KEY, extensionKeyObtained: true }, "fedcba9876543210fedcba9876543210");
  assert.equal(await fake.token(), "", "an unproven listener gets no key");
  assert.ok(fake.fetched.every((row) => row.auth === undefined));
  const legacy = await panel({ pairingToken: "ABCD-2345" }, KEY);
  assert.equal(await legacy.token(), "ABCD-2345", "before any key, the code is used as before");
  const after = await panel({ pairingToken: "ABCD-2345", extensionKeyObtained: true }, KEY);
  assert.equal(await after.token(), "", "after a key was obtained, the code is never used as a bearer");
});

test("UX proposals: panel file drawer redownload vs open, non-BOOTH walk entry, auto-follow zero search to all assets, and unrouted log", async () => {
  const { window } = parseHTML(readFileSync("extension/sidepanel.html", "utf8"));
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const sent = [];
  let activeTab = { id: 10, url: "https://example.com/", status: "complete" };
  let tabActivatedListener = null;
  const context = createContext({
    document: window.document,
    Node: window.Node,
    window,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    chrome: {
      runtime: {
        getManifest: () => ({ version: "1.2.0", name: "LibManor" }),
        getURL: (p) => `chrome-extension://test/${p}`,
        openOptionsPage() {},
        onMessage: { addListener() {} },
        sendMessage: async (msg) => {
          sent.push(msg);
          if (msg.type === "connection") return { hasToken: true, status: 200 };
          if (msg.type === "library-avatars") {
            return {
              avatars: [
                { id: "av1", displayName: "アバターA", itemCount: 1, owned: true },
                { id: "av2", displayName: "アバターB", itemCount: 1, owned: true },
              ],
              compatibleAssetIds: ["2001", "2002"],
              assetCount: 2,
              worldCount: 0,
            };
          }
          if (msg.type === "library-items") {
            if (msg.avatar === "av2") {
              return { sections: [{ key: "outfit", label: "衣装", items: [{ boothId: "2002", title: "別アイテム", shop: "店B", hasThumbnail: false }] }] };
            }
            return { sections: [{ key: "outfit", label: "衣装", items: [{ boothId: "2001", title: "探したい服", shop: "店A", hasThumbnail: false }] }] };
          }
          if (msg.type === "library-product") {
            return {
              boothId: msg.id,
              historyRead: true,
              orderCount: 0,
              orders: [],
              appLink: true,
              edition: null,
              localFiles: [
                { fileId: "pf:1", filename: "present.zip", variation: "通常", size: 100, exists: true, canUnityOpen: true },
                { fileId: "pf:2", filename: "missing.zip", variation: "通常", size: 200, exists: false, canUnityOpen: false },
              ],
              downloadFiles: [
                { fileId: "pf:1", variation: "通常", filename: "present.zip", size: 100, downloadableId: "111111", ambiguous: false, saved: true, exists: true, supported: true, placeholderName: false, canUnityOpen: true },
                { fileId: "pf:2", variation: "通常", filename: "missing.zip", size: 200, downloadableId: "222222", ambiguous: false, saved: true, exists: false, supported: true, placeholderName: false, canUnityOpen: false },
                { fileId: null, variation: "通常", filename: "555555", size: null, downloadableId: "555555", ambiguous: false, saved: false, exists: false, supported: true, placeholderName: true, canUnityOpen: false },
              ],
            };
          }
          if (msg.type === "product-status") {
            return { products: [{ boothId: "2002", registered: true, owned: true, avatars: [{ id: "av2", name: "アバターB", viaBaseBody: false }] }] };
          }
          return { ok: true };
        },
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: async (d) => ({
            ...d,
            pairingToken: "ABCD-2345",
            routeDownloads: true,
            followPageAvatar: true,
            downloadLog: [
              { id: "log-1", status: "unrouted", state: "unrouted", downloadId: 99, filename: "sample.zip", message: "保存先の決定が先だったため、ブラウザのダウンロードフォルダへ保存されました（自動整理の対象外）", at: "2026-12-19T00:00:00Z" },
            ],
          }),
          set: async () => {},
        },
        session: { get: async () => ({ job: null, panelView: "" }), remove: async () => {} },
      },
      tabs: {
        query: async () => [activeTab],
        sendMessage: async () => ({
          products: [{
            boothId: "2002",
            title: "別アイテム",
            downloads: [1, 2, 3, 4, 5].map((n) => ({ filename: `f${n}.zip`, downloadableId: `90000${n}`, variation: "" })),
          }],
        }),
        onActivated: { addListener(fn) { tabActivatedListener = fn; } },
        onUpdated: { addListener() {} },
      },
      downloads: { search: async () => [] },
    },
  });
  load(context, ["shared.js", "companion.js", "ui.js", "pagecards.js", "library.js", "sidepanel.js"]);
  await ticks(30);
  const doc = window.document;

  // 1) BOOTH 外タブでも「新しい購入を送る」「購入履歴を読み込む」を直接押せる。
  const nonBoothButtons = [...doc.querySelectorAll("#cards button")].map((b) => b.textContent);
  assert.ok(nonBoothButtons.includes("新しい購入を送る"), "non-BOOTH tab offers library-new");
  assert.ok(nonBoothButtons.includes("購入履歴を読み込む"), "non-BOOTH tab offers purchases");

  // 2) サイドパネルのタイルからファイルドロワーを開き、実体ありは開く/Unity、実体なしは再取得、未取得は取得を区別。
  const filesBtn = doc.querySelector('button[data-action="product-files"]');
  assert.ok(filesBtn, "tile has file drawer button");
  filesBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  await ticks(20);
  const drawer = doc.querySelector('[data-drawer="product-files"]');
  assert.ok(drawer, "product file drawer opens");
  assert.match(drawer.textContent, /保存先を開く/);
  assert.match(drawer.textContent, /Unity で開く/);
  assert.match(drawer.textContent, /ファイル名が未確認/);
  const redownloadBtn = drawer.querySelector('button[data-action="redownload-recorded"]');
  assert.ok(redownloadBtn, "missing physical file offers redownload");
  redownloadBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  await ticks(10);
  assert.ok(sent.some((m) => m.type === "start-recorded-download" && m.downloadableId === "222222"));

  // 3) 検索中に別アバター商品へ移動（自動追従）→ 0 件時に範囲表示＆「検索語を残して「すべて」で探す」が出る。
  const searchInput = doc.querySelector('input[type="search"]');
  searchInput.value = "探したい服";
  searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await ticks(10);
  activeTab = { id: 11, url: "https://booth.pm/ja/items/2002", status: "complete" };
  tabActivatedListener?.({ tabId: 11 });
  await ticks(30);
  assert.ok(doc.querySelector("details.files-fold"), "many page files (>4) render inside collapsible details");
  const allBtn = doc.querySelector('button[data-action="search-all-assets"]');
  assert.ok(allBtn, "auto-follow 0-hit offers search-all-assets button");
  assert.match(doc.querySelector(".sections").textContent, /アバターB/);
  allBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  await ticks(20);
  assert.equal(searchInput.value, "探したい服", "search query is preserved when switching to all assets");

  // 4) 記録タブで通常保存（unrouted）と保存場所表示ボタンが出る。
  doc.querySelector("#view-log").dispatchEvent(new window.Event("click", { bubbles: true }));
  await ticks(10);
  const showLocBtn = [...doc.querySelectorAll("#panel-log button")].find((b) => b.textContent.includes("保存場所を表示"));
  assert.ok(showLocBtn, "unrouted log entry shows reveal button");
  showLocBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
  await ticks(10);
  assert.ok(sent.some((m) => m.type === "show-browser-download" && m.downloadId === 99));
});
