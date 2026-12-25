// BOOTH のページに入るスクリプト。商品の読み取り、アプリに登録済みの商品への印と絞り込み、
// ダウンロード欄の「VRCLibMan で取得」を受け持つ。表示は閉じた Shadow DOM に入れ、文字は textContent で出す。
// ペアリングコードとアプリの応答はページ側に置かない（サービスワーカー経由で、必要な項目だけを受け取る）。
(function () {
  const api = globalThis.VrcLibManCompanion;
  const extract = globalThis.VrcLibManExtract;
  if (!api || !extract || !api.boothUrl(location.href)) return;
  const APP_NAME = (() => {
    try {
      const name = typeof chrome !== "undefined" ? chrome.runtime?.getManifest?.()?.name : "";
      if (typeof name === "string" && name.trim()) return name.trim();
    } catch {
      // Fall back to the legacy name when getManifest is unavailable in tests.
    }
    return "VRCLibMan";
  })();

  const STYLE = `
    :host {
      all: initial;
      display: block;
      color-scheme: light dark;
      --surface: #ffffff;
      --surface-secondary: #f7f7f9;
      --badge-bg: #f2f3f6;
      --text: #20222b;
      --text-secondary: #686c78;
      --text-note: #4e525d;
      --good: #2f6f4e;
      --warn: #8a6a12;
      --line: #e1e3e9;
      --hover: #eef0f3;
      --icon-hover: #f4f5f8;
      --line-accent: #a6361f;
      --shadow: 0 4px 16px rgba(0, 0, 0, 0.06);
      /* 背景を持たない印（.chip・.status）は BOOTH のページ地（白）に直接載るので、ダークでも変えない。 */
      --on-page-secondary: #686c78;
      --on-page-good: #2f6f4e;
      --on-page-warn: #8a6a12;
      font: 12px/1.5 -apple-system, system-ui, "Segoe UI", "Yu Gothic UI", "Hiragino Sans", "Noto Sans JP", "Meiryo", sans-serif;
      color: var(--text);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --surface: #1c1c1f;
        --surface-secondary: #26262b;
        --badge-bg: #26262b;
        --text: #f3f3f5;
        --text-secondary: #9b9ba6;
        --text-note: #c4c4cc;
        --good: #8fceab;
        --warn: #e2c36a;
        --line: #2e2e34;
        --hover: #2f2f37;
        --icon-hover: #2a2a30;
        --line-accent: #d97757;
        --shadow: 0 4px 16px rgba(0, 0, 0, 0.36);
      }
    }
    :host([data-inline]) { display: inline-flex; vertical-align: middle; margin-left: 8px; }
    .wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 6px 0 2px; }
    .chip { display: inline-flex; align-items: center; border: 1px solid currentColor; border-radius: 9999px; padding: 0 7px; font-size: 11px; line-height: 1.7; white-space: nowrap; color: var(--on-page-secondary); }
    .chip.good { color: var(--on-page-good); }
    .chip.warn { color: var(--on-page-warn); }
    .badge { display: inline-flex; align-items: center; border-radius: 9999px; background: var(--badge-bg); color: var(--text-note); padding: 0 7px; font-size: 11px; line-height: 1.85; white-space: nowrap; }
    .btn { font: inherit; font-size: 12px; color: var(--text); background: var(--surface-secondary); border: 0; box-shadow: inset 0 0 0 1px var(--line); border-radius: 10px; padding: 3px 10px; white-space: nowrap; cursor: pointer; }
    .btn.btn-open { font-size: 11px; padding: 1px 8px; }
    .btn:hover { background: var(--hover); }
    .btn:disabled { opacity: 0.45; cursor: default; }
    .btn:focus-visible, .icon:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
    .status { font-size: 11.5px; color: var(--on-page-warn); margin-left: 6px; }
    .status.good { color: var(--on-page-good); }
    .hint { font-size: 11px; color: var(--on-page-secondary); }
    .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; background: var(--surface); color: var(--text); border-radius: 12px; box-shadow: var(--shadow), inset 0 0 0 1px var(--line); padding: 6px 8px 6px 10px; margin: 12px 0; font-size: 13px; }
    .bar label { color: var(--text-note); font-size: 12px; }
    .bar-note { color: var(--text-secondary); font-size: 11.5px; }
    .bar .grow { flex: 1; min-width: 0; font-size: 12px; color: var(--text-note); }
    .bar svg.mark { width: 20px; height: 20px; flex: none; }
    select { font: inherit; color: var(--text); background: var(--surface-secondary); border: 0; box-shadow: inset 0 0 0 1px var(--line); border-radius: 10px; padding: 5px 10px; }
    select:focus-visible { outline: 2px solid var(--line-accent); outline-offset: 2px; }
    .icon { width: 28px; height: 28px; display: inline-grid; place-items: center; border: 0; border-radius: 9999px; background: transparent; color: var(--text-secondary); cursor: pointer; padding: 0; }
    .icon:hover { background: var(--icon-hover); color: var(--text); }
    .icon svg { width: 16px; height: 16px; }
  `;
  const SVG = "http://www.w3.org/2000/svg";
  const modified = (event) => !event.isTrusted || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;

  function send(message) {
    return chrome.runtime.sendMessage(message);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function host(inline) {
    const node = document.createElement("span");
    node.setAttribute("data-vrclibman", "");
    if (inline) node.setAttribute("data-inline", "");
    const root = node.attachShadow({ mode: "closed" });
    root.append(el("style", "", STYLE));
    return { node, root };
  }

  function svg(parts, className) {
    const node = document.createElementNS(SVG, "svg");
    node.setAttribute("viewBox", "0 0 24 24");
    node.setAttribute("aria-hidden", "true");
    if (className) node.setAttribute("class", className);
    for (const [tag, attrs] of parts) {
      const part = document.createElementNS(SVG, tag);
      for (const [key, value] of Object.entries(attrs)) part.setAttribute(key, String(value));
      node.append(part);
    }
    return node;
  }

  function svgEl(tag, attrs, children = []) {
    const node = document.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    for (const child of children) node.append(child);
    return node;
  }

  // ブランドのマーク（LibManor は public/libmanor.svg、旧版は public/vrclibman.svg と同じ形）。
  function brandMark() {
    if (APP_NAME === "LibManor") {
      return svgEl("svg", { viewBox: "0 0 120 120", "aria-hidden": "true", class: "mark" }, [
        svgEl("defs", {}, [
          svgEl("linearGradient", { id: "lm-mark-left", x1: "0%", y1: "0%", x2: "100%", y2: "20%" }, [
            svgEl("stop", { offset: "0%", "stop-color": "#577de4" }),
            svgEl("stop", { offset: "100%", "stop-color": "#4765ca" }),
          ]),
          svgEl("linearGradient", { id: "lm-mark-right", x1: "0%", y1: "0%", x2: "100%", y2: "100%" }, [
            svgEl("stop", { offset: "0%", "stop-color": "#7391ed" }),
            svgEl("stop", { offset: "100%", "stop-color": "#5272d7" }),
          ]),
        ]),
        svgEl("g", { transform: "translate(0 1)" }, [
          svgEl("g", { transform: "matrix(1 .5 0 1 10 35)" }, [
            svgEl("path", { fill: "url(#lm-mark-left)", d: "M0 0H16V37H48V54H0Z" }),
          ]),
          svgEl("g", { transform: "matrix(1 -.5 0 1 62 59)" }, [
            svgEl("path", { fill: "url(#lm-mark-right)", d: "M0 54V0H14L24 16 34 0H48V54H34V25L24 41 14 25V54Z" }),
          ]),
          svgEl("path", { fill: "#536fef", d: "M60 4 110 29 60 54 10 29Z" }),
        ]),
      ]);
    }
    return svg([
      ["rect", { x: 0.75, y: 0.75, width: 22.5, height: 22.5, rx: 4.9, fill: "#20222b" }],
      ["rect", { x: 5.25, y: 4.9, width: 11.6, height: 12.75, rx: 1.5, fill: "none", stroke: "#fff", "stroke-width": 0.95 }],
      ["rect", { x: 7.1, y: 7.1, width: 11.6, height: 12.75, rx: 1.5, fill: "#fff" }],
      ["path", { d: "m9.85 11.05 3.1 4.7 3.1-4.7", fill: "none", stroke: "#20222b", "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round" }],
    ], "mark");
  }

  function refreshIcon() {
    return svg([
      ["path", { d: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round" }],
      ["path", { d: "M19.5 4.5v4h-4", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }],
    ]);
  }

  // ---- ページの読み取り ----

  function pageNotes() {
    try {
      return (extract.extractPage(document, location.href) || [])
        .filter((product) => product && product.boothId)
        .map((product) => ({
          boothId: String(product.boothId),
          isFree: product.isFree === true,
          isAdult: product.isAdult === true,
          title: String(product.title || "").slice(0, 300),
        }));
    } catch {
      return [];
    }
  }

  // ダウンロードの完了通知に題と無料の印を付けるためのメモ。サービスワーカーが保存する。
  function rememberPage() {
    if (!pageState.paired) return;
    const notes = pageNotes();
    if (notes.length) send({ type: "page-notes", notes }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (!message || message.type !== "extract-page") return undefined;
    try {
      const products = extract.extractPage(document, location.href);
      rememberPage();
      respond({ products });
    } catch (error) {
      respond({ error: String(error) });
    }
    return true;
  });

  // ---- 状態 ----

  let pageState = { paired: false, routeDownloads: false, showBadges: true };
  let statuses = new Map();
  let connected = false;
  let selected = "";
  const activeDownloads = new Set();
  const startingDownloads = new Set();
  const files = new Map();
  const badges = new Map();
  let bar = null;
  let lastHref = location.href;

  async function loadPageState() {
    try {
      const next = await send({ type: "page-state" });
      pageState = { paired: false, routeDownloads: false, showBadges: true, ...(next || {}) };
    } catch {
      pageState = { paired: false, routeDownloads: false, showBadges: false };
    }
    activeDownloads.clear();
    if (Array.isArray(pageState.activeDownloads)) {
      for (const id of pageState.activeDownloads) activeDownloads.add(String(id));
    }
  }

  function downloadIdOf(anchor) {
    const value = anchor?.getAttribute("href") || anchor?.getAttribute("data-href");
    if (!value) return "";
    try {
      return api.downloadId(new URL(value, location.href).href);
    } catch {
      return "";
    }
  }

  function productIdOf(link) {
    const url = api.boothUrl(link.href);
    return (url && /\/items\/(\d{4,12})(?:\/|$)/.exec(url.pathname)?.[1]) || "";
  }

  // 商品カード。カードの中の商品リンクが 1 種類の ID だけを指すものを数える。
  const CARD_SELECTOR = ".item-card, article, .bg-white, div.item";
  const NOT_CARD = ".recent_viewed_items_wrapper, .container, nav, header, footer";

  function idsIn(node) {
    return new Set([...node.querySelectorAll('a[href*="/items/"]')].map(productIdOf).filter(Boolean));
  }

  // ショップのトップ（div.item）や欲しいものリスト（div.relative の入れ物）のように、決まった印の無いカード。
  // リンクから上がり、商品 ID が 1 種類のままの一番外側の枠で、親が別の商品も並べているものをカードにする。
  function looseCard(link) {
    let best = null;
    for (let node = link.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
      if (node === document.body || node === document.documentElement) break;
      if (node.matches(NOT_CARD) || node.matches("main, ul, ol")) break;
      if (idsIn(node).size !== 1) break;
      best = node;
      const parent = node.parentElement;
      if (parent && parent !== document.body && idsIn(parent).size > 1) break;
    }
    if (!best || !best.querySelector("img")) return null;
    const parent = best.parentElement;
    if (!parent || idsIn(parent).size <= 1) return null;
    return best;
  }

  function itemPage() {
    return /\/items\/\d{4,12}/.test(location.pathname) && !location.pathname.includes("/library");
  }

  // 商品ページの見出し。ショップのサブドメインでは先頭の h1（h1.booth-title）がショップ名なので使わない。
  function itemHeading() {
    for (const node of document.querySelectorAll("h1, h2")) {
      if (node.closest(".booth-title, .item-card, #more_items, nav, footer")) continue;
      if (node.matches(".shop-name") || node.querySelector(".shop-name")) continue;
      if (!node.textContent.trim()) continue;
      return node;
    }
    return null;
  }

  function cards() {
    const rows = [];
    const onItemPage = itemPage();
    for (const link of document.querySelectorAll('a[href*="/items/"]')) {
      const id = productIdOf(link);
      if (!id) continue;
      if (link.closest("nav, footer")) continue;
      let card = link.closest(CARD_SELECTOR);
      if (card && (card.matches(NOT_CARD) || idsIn(card).size !== 1)) card = null;
      if (!card && !onItemPage) card = looseCard(link);
      if (!card || card === document.body || card === document.documentElement || rows.some((row) => row.card === card || row.card.contains(card) || card.contains(row.card))) continue;
      rows.push({ id, card, after: false });
    }
    if (extract.extractItem && onItemPage) {
      const id = /\/items\/(\d{4,12})/.exec(location.pathname)?.[1];
      const heading = itemHeading();
      if (id && heading && !rows.some((row) => row.card === heading)) rows.push({ id, card: heading, after: true });
    }
    return rows;
  }

  // ---- 商品の印と絞り込み ----

  function libraryPage() {
    return extract.isLibraryUrl(location.href);
  }

  function registerButton(id, status) {
    const button = el("button", "btn", `${APP_NAME} に登録`);
    button.type = "button";
    button.title = "アプリで分類を確認して登録します";
    button.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      button.disabled = true;
      status.className = "status";
      status.textContent = `${APP_NAME} を開いています…`;
      try {
        const result = await send({ type: "import-product", boothId: id });
        status.textContent = result?.error || `${APP_NAME} へ送りました`;
        status.className = result?.error ? "status" : "status good";
        if (!result?.error) refresh();
      } catch {
        status.textContent = "拡張機能を更新した場合はページを再読み込みしてください";
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function openInAppButton(boothId, status) {
    const button = el("button", "btn btn-open", "アプリで開く");
    button.type = "button";
    button.addEventListener("click", async (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      button.disabled = true;
      if (status) {
        status.className = "status";
        status.textContent = "";
      }
      try {
        const result = await send({ type: "open-in-app", boothId: String(boothId) });
        if (status) {
          status.textContent = result?.error || `${APP_NAME} で開きました`;
          status.className = result?.error ? "status" : "status good";
        }
      } catch {
        if (status) {
          status.textContent = "拡張機能を更新した場合はページを再読み込みしてください";
          status.className = "status";
        }
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function paintCard(info, row) {
    const wrap = el("div", "wrap");
    if (row?.registered) {
      for (const mark of api.chips(row)) wrap.append(el("span", mark.tone ? `chip ${mark.tone}` : "chip", mark.text));
      for (const name of api.avatarNames(row)) wrap.append(el("span", "badge", name));
      const status = el("span", "status");
      wrap.append(openInAppButton(info.id, status), status);
    } else if (libraryPage() && row) {
      const status = el("span", "status");
      const hint = el("span", "hint", "アプリで分類を確認して登録します");
      wrap.append(el("span", "chip warn", "未登録"), registerButton(info.id, status), hint, status);
    }
    info.body.replaceChildren(...(wrap.childElementCount ? [wrap] : []));
    info.host.node.hidden = wrap.childElementCount === 0;
  }

  function avatarsOnPage() {
    const names = new Map();
    for (const row of statuses.values()) for (const avatar of row.avatars || []) names.set(avatar.id, avatar.name);
    return names;
  }

  // 横並び（行方向の flex、複数列の grid）の親に足すと列が 1 つ増え、BOOTH の画面が崩れる。
  function stacksVertically(node) {
    const style = getComputedStyle(node);
    if (style.display.includes("flex")) return style.flexDirection.startsWith("column");
    if (style.display.includes("grid")) return style.gridTemplateColumns.trim().split(/\s+/).length <= 1;
    return true;
  }

  // 帯は一覧のすぐ上に置く。一覧の外に置けないとき（購入ライブラリでは一覧の親が絞り込み欄との横並び）は、
  // 一覧の中の先頭の商品の前に置く。どちらもだめなら、縦に積む親が見つかるまでさかのぼる。
  function barAnchor(card) {
    const list = card.parentElement;
    if (!list) return card;
    if (list.parentElement && stacksVertically(list.parentElement)) return list;
    if (stacksVertically(list)) return card;
    for (let node = list.parentElement; node && node.parentElement && node.parentElement !== document.documentElement; node = node.parentElement) {
      if (stacksVertically(node.parentElement)) return node;
    }
    return card;
  }

  function placeBar(rows) {
    const listed = rows.filter((row) => !row.after);
    const names = avatarsOnPage();
    const wanted = pageState.showBadges && connected && listed.length >= 2 && names.size > 0;
    if (!wanted) {
      bar?.node.remove();
      bar = null;
      selected = "";
      return;
    }
    if (!bar) {
      const made = host(false);
      const box = el("div", "bar");
      const label = el("label", "", "所持アバターで絞り込む");
      const select = document.createElement("select");
      select.id = "vrclibman-avatar";
      label.htmlFor = select.id;
      const status = el("span", "grow");
      status.setAttribute("role", "status");
      const note = el("span", "bar-note", "対応が分かる商品だけを絞り込みます。未登録や対応が分からない商品はそのまま表示します");
      const again = el("button", "icon");
      again.type = "button";
      again.setAttribute("aria-label", "状態を更新");
      again.title = "状態を更新";
      again.append(refreshIcon());
      again.addEventListener("click", () => refresh());
      select.addEventListener("change", () => {
        selected = select.value;
        applyFilter();
      });
      box.append(brandMark(), label, select, status, note, again);
      made.root.append(box);
      bar = { ...made, select, status };
    }
    const anchor = barAnchor(listed[0].card);
    if (bar.node.nextSibling !== anchor) anchor.parentElement?.insertBefore(bar.node, anchor);
    const options = [new Option("すべて表示", "")];
    for (const [id, name] of names) options.push(new Option(name, id));
    bar.select.replaceChildren(...options);
    if (!names.has(selected)) selected = "";
    bar.select.value = selected;
  }

  function applyFilter() {
    let hidden = 0;
    for (const [card, info] of badges) {
      if (!card.isConnected) {
        badges.delete(card);
        continue;
      }
      if (info.after) continue;
      // Hide only cards with confirmed compatibility; unknown products stay visible.
      const row = statuses.get(info.id);
      const filtered = Boolean(selected) && (row?.avatars?.length || 0) > 0 && !api.matches(row, selected);
      card.hidden = filtered || info.wasHidden;
      if (filtered) hidden += 1;
    }
    if (bar) bar.status.textContent = hidden ? `${hidden} 件を非表示` : "";
  }

  function clearBadges() {
    for (const [card, info] of badges) {
      card.hidden = info.wasHidden;
      info.host.node.remove();
    }
    badges.clear();
    bar?.node.remove();
    bar = null;
    selected = "";
  }

  function clearFiles() {
    for (const info of files.values()) info.host.node.remove();
    files.clear();
  }

  // ---- ダウンロード欄 ----

  function paintFile(anchor, info) {
    const row = statuses.get(info.productId);
    const parts = [];
    if (connected && api.saved(row, info.id)) {
      parts.push(el("span", "chip good", "保存記録あり"), openInAppButton(info.productId, info.status));
    } else if (pageState.routeDownloads) {
      const inFlight = startingDownloads.has(info.id) || activeDownloads.has(info.id);
      const button = el("button", "btn", inFlight ? "取得中…" : `${APP_NAME} で取得`);
      button.type = "button";
      button.disabled = inFlight;
      button.addEventListener("click", async (event) => {
        if (!event.isTrusted) return;
        if (startingDownloads.has(info.id) || activeDownloads.has(info.id)) return;
        startingDownloads.add(info.id);
        info.status.className = "status";
        info.status.textContent = "";
        paintFile(anchor, info);
        try {
          const result = await send({ type: "start-download", downloadableId: info.id });
          if (result?.ok) activeDownloads.add(info.id);
          info.status.textContent = result?.ok ? "取得を始めました" : result?.error || "取得を開始できません";
          info.status.className = result?.ok ? "status good" : "status";
        } catch {
          info.status.textContent = "拡張機能を更新した場合はページを再読み込みしてください";
        } finally {
          startingDownloads.delete(info.id);
          paintFile(anchor, info);
        }
      });
      parts.push(button);
    }
    info.body.replaceChildren(...parts, info.status);
    info.host.node.hidden = parts.length === 0 && !info.status.textContent;
  }

  function decorateFiles() {
    if (!pageState.paired) return;
    let products = [];
    try {
      products = extract.extractPage(document, location.href);
    } catch {
      products = [];
    }
    for (const anchor of document.querySelectorAll("a[href], [data-href]")) {
      if (files.has(anchor)) continue;
      const id = downloadIdOf(anchor);
      if (!id) continue;
      const selection = api.choose(products, id);
      if (!selection || !api.isAsset(selection.file.filename)) continue;
      const made = host(true);
      const body = el("span", "wrap");
      const status = el("span", "status");
      status.setAttribute("role", "status");
      made.root.append(body);
      const info = { id, productId: String(selection.product.boothId), host: made, body, status };
      files.set(anchor, info);
      anchor.after(made.node);
      paintFile(anchor, info);
    }
  }

  function showFileStatus(anchor, text, good) {
    const info = files.get(anchor);
    if (!info) return;
    info.status.textContent = text;
    info.status.className = good ? "status good" : "status";
    info.host.node.hidden = false;
  }

  // ---- 状態の照会 ----

  let busy = false;
  let again = false;
  let generation = 0;

  async function refresh() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    const gen = ++generation;
    try {
      await loadPageState();
      if (!pageState.paired) {
        connected = false;
        statuses = new Map();
        activeDownloads.clear();
        startingDownloads.clear();
        clearBadges();
        clearFiles();
        return;
      }
      // 注文の手動操作は extract-page で応答する。自動登録オフの閲覧だけでは照会しない。
      if (pageState.autoPurchase !== true &&
          /^https:\/\/(?:checkout|accounts)\.booth\.pm\/orders(?:[/?#]|$)/.test(location.href)) {
        clearBadges();
        clearFiles();
        return;
      }
      decorateFiles();
      if (lastNoted !== location.href) {
        lastNoted = location.href;
        rememberPage();
      }
      const rows = cards();
      const ids = [...new Set([...rows.map((row) => row.id), ...[...files.values()].map((info) => info.productId)])];
      const next = new Map();
      try {
        for (let index = 0; index < ids.length; index += 100) {
          const result = await send({ type: "product-status", ids: ids.slice(index, index + 100) });
          if (result?.error || !Array.isArray(result?.products)) throw new Error("unreachable");
          for (const row of result.products) next.set(row.boothId, row);
        }
        connected = true;
      } catch {
        // Never keep an old state as if it were current.
        connected = false;
      }
      if (gen !== generation) return;
      statuses = connected ? next : new Map();
      if (!connected || !pageState.showBadges) {
        clearBadges();
      } else {
        for (const { id, card, after } of rows) {
          const old = badges.get(card);
          if (old?.id === id) continue;
          if (old) {
            old.host.node.remove();
            card.hidden = old.wasHidden;
          }
          const made = host(false);
          const body = el("div");
          made.root.append(body);
          if (after) card.after(made.node);
          else card.append(made.node);
          badges.set(card, { id, after, host: made, body, wasHidden: card.hidden });
        }
        for (const [card, info] of badges) {
          if (card.isConnected) paintCard(info, statuses.get(info.id));
        }
        placeBar(rows);
        applyFilter();
      }
      for (const [anchor, info] of files) {
        if (anchor.isConnected) paintFile(anchor, info);
        else files.delete(anchor);
      }
    } finally {
      busy = false;
      if (again) {
        again = false;
        refresh();
      }
    }
  }

  // ---- 本人のクリック ----

  // Observe the original click; do not cancel, replace, or repeat the download.
  document.addEventListener("click", (event) => {
    if (modified(event) || !pageState.paired) return;
    const anchor = event.target.closest?.("a[href], [data-href]");
    const id = downloadIdOf(anchor);
    if (!id) return;
    send({ type: "remember-download", downloadableId: id }).catch(() => {});
    showFileStatus(anchor, `${APP_NAME} を開いています…`);
    send({ type: "import-download", downloadableId: id })
      .then((result) => showFileStatus(anchor, result?.error || `${APP_NAME} へ送りました`, !result?.error))
      .catch(() => showFileStatus(anchor, "拡張機能を更新した場合はページを再読み込みしてください"));
  }, true);

  let timer;
  let lastNoted = "";
  let signature = "";
  const observer = new MutationObserver((records) => {
    if (records.every((record) => [...record.addedNodes, ...record.removedNodes].every((node) => node.nodeType === 1 && node.hasAttribute?.("data-vrclibman")))) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const urlChanged = location.href !== lastHref;
      if (urlChanged) {
        lastHref = location.href;
      }
      const rows = cards();
      const next = rows.map((row) => row.id).join(",");
      const unseenFile = [...document.querySelectorAll('a[href*="/downloadables/"], [data-href*="/downloadables/"]')].some((anchor) => !files.has(anchor));
      if (urlChanged || next !== signature || unseenFile || rows.some((row) => !badges.has(row.card) && pageState.showBadges && connected)) {
        signature = next;
        refresh();
      }
    }, 400);
  });
  observer.observe(document.body, { subtree: true, childList: true });
  window.addEventListener("popstate", () => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      refresh();
    }
  });
  window.addEventListener("focus", () => refresh());

  refresh();
})();
