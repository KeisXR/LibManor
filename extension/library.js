// サイドパネルのライブラリ。アバターとジャンルで、アプリに登録済みの商品を並べる。
// 並べ方と分け方（どの商品がどのアバター・どのジャンルに出るか）はアプリが決めて返す。
// ここが持つのは、選択・絞り込み・描画と、見ているページのアバターを先頭に出すことだけ。
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  root.VrcLibManLibrary = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  const PAGE = 30;
  const THUMB_PARALLEL = 4;
  const THUMB_KEEP = 600;
  const KINDS = [
    { scope: "kind:asset", label: "すべて", count: "assetCount", icon: "grid" },
    { scope: "kind:world", label: "ワールド", count: "worldCount", icon: "globe" },
  ];

  function fold(text) {
    return String(text || "").normalize("NFKC").toLowerCase();
  }

  // 見ているページの商品に対応するアバターを、ページが返した順で先頭に出す。ほかは元の並びのまま。
  function orderAvatars(avatars, pageIds) {
    const list = Array.isArray(avatars) ? avatars : [];
    const front = (pageIds || []).map((id) => list.find((avatar) => avatar.id === id)).filter(Boolean);
    const seen = new Set(front.map((avatar) => avatar.id));
    return [
      ...front.map((avatar) => ({ ...avatar, onPage: true })),
      ...list.filter((avatar) => !seen.has(avatar.id)).map((avatar) => ({ ...avatar, onPage: false })),
    ];
  }

  // 空白で区切った語をすべて含む商品だけを残す（名前・ショップ・商品 ID）。空になった見出しは落とす。
  function filterSections(sections, text, compatibleIds = null) {
    const terms = fold(text).split(/\s+/).filter(Boolean);
    if (!compatibleIds && terms.length === 0) return sections || [];
    return (sections || [])
      .map((section) => ({
        ...section,
        items: section.items.filter((item) => {
          if (compatibleIds && !compatibleIds.has(item.boothId)) return false;
          if (!terms.length) return true;
          const hay = fold(`${item.title} ${item.shop} ${item.boothId || ""}`);
          return terms.every((term) => hay.includes(term));
        }),
      }))
      .filter((section) => section.items.length > 0);
  }

  // 最初に選ぶ範囲。保存した選択が今も有効ならそれ、無ければ先頭のアバター、アバターが無ければ「すべて」。
  function defaultScope(avatars, saved) {
    const list = Array.isArray(avatars) ? avatars : [];
    if (KINDS.some((kind) => kind.scope === saved)) return saved;
    if (typeof saved === "string" && saved.startsWith("avatar:") && list.some((avatar) => `avatar:${avatar.id}` === saved)) return saved;
    return list.length ? `avatar:${list[0].id}` : KINDS[0].scope;
  }

  // 保存済みのサムネイルを、アプリから認証付きで 1 件ずつ受け取る。BOOTH の画像サーバーへは通信しない。
  // getToken は Bearer に載せる値（受信口を確かめたあとの接続鍵）を返す。空なら送らない。
  function createThumbs(getToken, onFailed) {
    const shared = root.VrcLibManShared;
    const cache = new Map();
    const ready = new Map();
    const missing = new Set();
    const queue = [];
    let active = 0;

    async function fetchOne(id) {
      const token = await getToken();
      if (!token) return { url: null, retryable: true };
      let response;
      try {
        response = await fetch(`${shared.LOCAL_BASE}/library/thumb`, {
          method: "POST",
          credentials: "omit",
          signal: AbortSignal.timeout(15000),
          headers: shared.localHeaders(token, chrome.runtime.getManifest().version, true),
          body: JSON.stringify({ id }),
        });
      } catch {
        onFailed?.();
        return { url: null, retryable: true };
      }
      if (!response.ok) {
        // 404（サムネイルの無い商品）などは確かめた相手の答えなので、確かめ直さない。401 だけ確かめ直す。
        if (response.status === 401) onFailed?.();
        return { url: null, retryable: response.status !== 404 };
      }
      const blob = await response.blob().catch(() => null);
      const url = blob && /^image\/(jpeg|png|webp|gif)$/.test(blob.type) ? URL.createObjectURL(blob) : null;
      return { url, retryable: !url };
    }

    function pump() {
      while (active < THUMB_PARALLEL && queue.length) {
        const run = queue.shift();
        active += 1;
        run().finally(() => {
          active -= 1;
          pump();
        });
      }
    }

    function forget(entry, id) {
      ready.delete(id);
      missing.delete(id);
      entry.then((url) => url && URL.revokeObjectURL(url));
    }

    function peek(id) {
      return ready.get(id) || null;
    }

    function clearMissing() {
      for (const id of missing) cache.delete(id);
      missing.clear();
    }

    function load(id) {
      if (ready.has(id)) return Promise.resolve(ready.get(id));
      if (missing.has(id)) return Promise.resolve(null);
      if (!cache.has(id)) {
        const entry = new Promise((resolve) => {
          queue.push(() =>
            fetchOne(id)
              .catch(() => ({ url: null, retryable: true }))
              .then(({ url, retryable }) => {
                if (cache.get(id) !== entry) {
                  if (url) URL.revokeObjectURL(url);
                  resolve(null);
                  return;
                }
                if (url) {
                  ready.set(id, url);
                  resolve(url);
                  return;
                }
                if (retryable) cache.delete(id);
                else missing.add(id);
                resolve(null);
              })
          );
          pump();
        });
        cache.set(id, entry);
        // 古いものから手放す。表示済みの画像は消えない。
        while (cache.size > THUMB_KEEP) {
          const [oldest, evicted] = cache.entries().next().value;
          cache.delete(oldest);
          forget(evicted, oldest);
        }
      }
      return cache.get(id);
    }

    function clear() {
      for (const [id, entry] of cache.entries()) forget(entry, id);
      cache.clear();
      ready.clear();
      missing.clear();
      queue.length = 0;
    }

    return { load, peek, clearMissing, clear };
  }

  // getSavedScope は一覧を読むたびに呼ぶ。作るときにはまだ保存値を読み込んでいないため。
  function create({ send, getToken, onThumbFailed, openItem, onScope, getSavedScope, openLibrary, onFilters, getRouteDownloads, getDownloadIntents }) {
    const shared = root.VrcLibManShared;
    const ui = root.VrcLibManUi;
    const { h } = ui;
    const thumbs = createThumbs(getToken, onThumbFailed);
    const state = {
      reachable: false,
      lastRefreshAt: 0,
      avatars: null,
      compatibleIds: null,
      ownedOnly: false,
      compatibleOnly: false,
      counts: { assetCount: 0, worldCount: 0 },
      scope: "",
      sections: null,
      loading: false,
      error: "",
      filter: "",
      autoFollowed: false,
      suppressAutoFollow: false,
      pendingSearch: "",
      open: new Map(),
      shown: new Map(),
      follow: true,
      pageProduct: "",
      pageIds: [],
      selectedProduct: null,
      productDetail: null,
      productLoading: false,
      productError: "",
      productMessage: "",
      productTone: "",
      busyDownloads: new Set(),
      startedDownloads: new Set(),
      openingFileId: "",
    };
    let generation = 0;
    let detailGeneration = 0;

    const refreshButton = h("button", { class: "iconbtn", type: "button", "aria-label": "ライブラリを再読み込み", title: "ライブラリを再読み込み", on: { click: () => refresh() } }, ui.icon("refresh"));
    // アバターは横に並べて流し、「すべて」「ワールド」は右端に固定する。左右に続きがあるときはフェードと送りボタンを出す。
    const avatarRail = h("div", { class: "rail-scroll", role: "group", "aria-label": "アバター" });
    const scrollStep = (dir) => {
      const distance = Math.max(128, Math.round(avatarRail.clientWidth * 0.7)) * dir;
      if (typeof avatarRail.scrollBy === "function") avatarRail.scrollBy({ left: distance, behavior: "smooth" });
      else avatarRail.scrollLeft += distance;
    };
    const prevButton = h("button", {
      class: "rail-nav rail-prev",
      type: "button",
      text: "‹",
      "aria-label": "前のアバターへ",
      title: "前のアバターへ",
      hidden: true,
      on: { click: () => scrollStep(-1) },
    });
    const nextButton = h("button", {
      class: "rail-nav rail-next",
      type: "button",
      text: "›",
      "aria-label": "次のアバターへ",
      title: "次のアバターへ",
      hidden: true,
      on: { click: () => scrollStep(1) },
    });
    const railTrack = h("div", { class: "rail-track" }, prevButton, avatarRail, nextButton);
    const kindRail = h("div", { class: "rail-fixed", role: "group", "aria-label": "アバター以外" });
    const rail = h("div", { class: "rail" }, railTrack, kindRail);
    // 縦のホイールでも横へ流せるようにする。流せないときはページのスクロールに任せる。
    avatarRail.addEventListener("wheel", (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const before = avatarRail.scrollLeft;
      avatarRail.scrollLeft += event.deltaY;
      if (avatarRail.scrollLeft !== before) event.preventDefault();
    }, { passive: false });
    // 左右に続きがあるときだけ、端を薄くして送りボタンを出す。
    const markOverflow = () => {
      const hasPrev = avatarRail.scrollLeft > 1;
      const hasMore = avatarRail.scrollWidth - avatarRail.clientWidth - avatarRail.scrollLeft > 1;
      rail.classList.toggle("has-prev", hasPrev);
      rail.classList.toggle("has-more", hasMore);
      prevButton.hidden = !hasPrev;
      nextButton.hidden = !hasMore;
    };
    avatarRail.addEventListener("scroll", markOverflow, { passive: true });
    new ResizeObserver(markOverflow).observe(avatarRail);
    const filterInput = h("input", {
      class: "field",
      type: "search",
      placeholder: "名前・ショップで絞り込む",
      "aria-label": "名前・ショップで絞り込む",
      autocomplete: "off",
      spellcheck: false,
      on: {
        input: (event) => {
          state.filter = event.target.value;
          state.autoFollowed = false;
          if (!state.filter.trim()) state.suppressAutoFollow = false;
          renderList();
        },
      },
    });
    const ownedInput = h("input", {
      type: "checkbox", class: "switch", id: "owned-avatars-only",
      on: { change: () => {
        setFilters(ownedInput.checked, state.compatibleOnly);
        onFilters?.({ panelOwnedOnly: state.ownedOnly });
      } },
    });
    const compatibleInput = h("input", {
      type: "checkbox", class: "switch", id: "compatible-assets-only",
      on: { change: () => {
        setFilters(state.ownedOnly, compatibleInput.checked);
        onFilters?.({ panelCompatibleOnly: state.compatibleOnly });
      } },
    });
    const avatarCount = h("span", { class: "note num" });
    const itemCount = h("span", { class: "note num", role: "status" });
    const avatarFilter = h("div", { class: "lib-filter" },
      h("label", {}, ownedInput, "所持アバターのみ"), avatarCount);
    const itemFilter = h("div", { class: "lib-filter" },
      h("label", { title: "所持アバターの「対応アイテム」にある商品だけを表示します" },
        compatibleInput, "所持アバター対応のみ"), itemCount);
    const tools = h("div", { class: "tools" }, filterInput, refreshButton);
    const productDrawer = h("section", { class: "card product-drawer", hidden: true, "data-drawer": "product-files" });
    const list = h("div", { class: "sections" });
    const node = h("section", { class: "lib", "aria-label": "ライブラリ" }, avatarFilter, rail, tools, itemFilter, productDrawer, list);

    const watcher = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        watcher.unobserve(entry.target);
        showThumb(entry.target);
      }
    }, { rootMargin: "200px" });

    function thumbImage(url) {
      return h("img", { src: url, alt: "", decoding: "async" });
    }

    async function showThumb(holder) {
      const url = await thumbs.load(holder.dataset.thumb);
      if (url && holder.isConnected) holder.replaceChildren(thumbImage(url));
    }

    function thumb(id, has, name = "thumb", fallback = "") {
      if (has && id) {
        const readyUrl = thumbs.peek(id);
        if (readyUrl) return h("span", { class: name, "aria-hidden": "true" }, thumbImage(readyUrl));
      }
      const holder = h("span", { class: name, "aria-hidden": "true", text: fallback || undefined });
      if (has && id) {
        holder.dataset.thumb = id;
        watcher.observe(holder);
      }
      return holder;
    }

    function cell(scope, face, name, meta, onPage) {
      return h("button", {
        class: "av",
        type: "button",
        "aria-pressed": state.scope === scope ? "true" : "false",
        title: name,
        on: { click: () => select(scope, true) },
      },
        face,
        h("span", { class: "av-name", text: name }),
        h("span", { class: onPage ? "av-meta av-page" : "av-meta num", text: meta }),
      );
    }

    function visibleAvatars() {
      const avatars = state.avatars || [];
      return state.ownedOnly && state.compatibleIds ? avatars.filter((avatar) => avatar.owned) : avatars;
    }

    function setFilters(ownedOnly, compatibleOnly) {
      if (state.ownedOnly === ownedOnly && state.compatibleOnly === compatibleOnly) return;
      state.ownedOnly = ownedInput.checked = ownedOnly;
      state.compatibleOnly = compatibleInput.checked = compatibleOnly;
      if (state.avatars) {
        const scope = defaultScope(visibleAvatars(), state.scope);
        if (scope !== state.scope) {
          select(scope, false);
          state.autoFollowed = false;
          return;
        }
        renderRail();
        renderList();
      }
    }

    function currentAvatarName() {
      if (!state.scope.startsWith("avatar:")) return "";
      const id = state.scope.slice("avatar:".length);
      return (state.avatars || []).find((avatar) => avatar.id === id)?.displayName || "";
    }

    // ---- 右クリックメニュー（商品タイル・配布ファイル行） ----

    let activeMenu = null;

    async function copyText(text) {
      const value = String(text || "");
      if (!value) return false;
      const nav = root.navigator || (typeof navigator !== "undefined" ? navigator : null);
      try {
        if (nav?.clipboard?.writeText) {
          await nav.clipboard.writeText(value);
          return true;
        }
      } catch {
        // execCommand フォールバックへ進む。
      }
      try {
        const doc = node.ownerDocument || (typeof document !== "undefined" ? document : null);
        if (doc?.body && typeof doc.createElement === "function" && typeof doc.execCommand === "function") {
          const area = doc.createElement("textarea");
          area.value = value;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          doc.body.append(area);
          area.select();
          const ok = doc.execCommand("copy");
          area.remove();
          return ok;
        }
      } catch {
        // コピーできない環境では静かに失敗する。
      }
      return false;
    }

    function closeContextMenu({ restoreFocus = false } = {}) {
      if (!activeMenu) return;
      const current = activeMenu;
      activeMenu = null;
      current.cleanup();
      current.el.remove();
      if (restoreFocus && current.trigger && current.trigger.isConnected && typeof current.trigger.focus === "function") {
        try { current.trigger.focus(); } catch {}
      }
    }

    function openContextMenu(event, entries, triggerNode) {
      const doc = node.ownerDocument || (typeof document !== "undefined" ? document : null);
      if (!doc?.body) return;
      const items = (entries || []).filter(Boolean);
      const hasAction = items.some((entry) => !entry.separator);
      if (!hasAction) return;
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu();

      const view = doc.defaultView || root;
      const menu = h("div", { class: "sp-context-menu", role: "menu" });
      const buttons = [];
      for (const entry of items) {
        if (entry.separator) {
          if (buttons.length > 0 && menu.lastChild?.getAttribute?.("role") !== "separator") {
            menu.append(h("div", { class: "sp-context-menu-sep", role: "separator" }));
          }
          continue;
        }
        const button = h("button", {
          class: "sp-context-menu-item",
          type: "button",
          role: "menuitem",
          text: entry.label,
          disabled: Boolean(entry.disabled),
          on: {
            click: (clickEvent) => {
              clickEvent.preventDefault();
              clickEvent.stopPropagation();
              closeContextMenu({ restoreFocus: false });
              entry.onSelect?.(clickEvent);
            },
          },
        });
        buttons.push(button);
        menu.append(button);
      }

      menu.style.left = "0px";
      menu.style.top = "0px";
      menu.style.visibility = "hidden";
      doc.body.append(menu);

      const pad = 6;
      const rect = typeof menu.getBoundingClientRect === "function"
        ? menu.getBoundingClientRect()
        : { width: 180, height: 120 };
      const width = rect?.width > 0 ? rect.width : 180;
      const height = rect?.height > 0 ? rect.height : Math.max(40, buttons.length * 32 + 8);
      const vw = view?.innerWidth || 320;
      const vh = view?.innerHeight || 600;
      const rawX = Number.isFinite(event.clientX) ? event.clientX : pad;
      const rawY = Number.isFinite(event.clientY) ? event.clientY : pad;
      const x = Math.min(Math.max(pad, rawX), Math.max(pad, vw - width - pad));
      const y = Math.min(Math.max(pad, rawY), Math.max(pad, vh - height - pad));
      menu.style.left = `${x}px`;
      menu.style.top = `${y}px`;
      menu.style.visibility = "";

      const onOutsidePointer = (e) => {
        if (!menu.contains(e.target)) closeContextMenu();
      };
      const onOutsideContext = (e) => {
        if (e === event) return;
        if (!menu.contains(e.target)) closeContextMenu();
      };
      const onScroll = () => closeContextMenu();
      const onBlur = () => closeContextMenu();
      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          closeContextMenu({ restoreFocus: true });
          return;
        }
        if (e.key === "Tab") {
          closeContextMenu();
          return;
        }
        const enabled = buttons.filter((button) => !button.disabled);
        if (!enabled.length) return;
        const currentIndex = enabled.indexOf(doc.activeElement);
        if (e.key === "ArrowDown") {
          e.preventDefault();
          const next = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
          enabled[next].focus?.();
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          const prev = currentIndex <= 0 ? enabled.length - 1 : currentIndex - 1;
          enabled[prev].focus?.();
        } else if (e.key === "Home") {
          e.preventDefault();
          enabled[0].focus?.();
        } else if (e.key === "End") {
          e.preventDefault();
          enabled[enabled.length - 1].focus?.();
        }
      };

      doc.addEventListener?.("pointerdown", onOutsidePointer, true);
      doc.addEventListener?.("mousedown", onOutsidePointer, true);
      doc.addEventListener?.("contextmenu", onOutsideContext, true);
      doc.addEventListener?.("keydown", onKeyDown, true);
      doc.addEventListener?.("scroll", onScroll, true);
      view?.addEventListener?.("resize", onScroll);
      view?.addEventListener?.("blur", onBlur);

      const cleanup = () => {
        doc.removeEventListener?.("pointerdown", onOutsidePointer, true);
        doc.removeEventListener?.("mousedown", onOutsidePointer, true);
        doc.removeEventListener?.("contextmenu", onOutsideContext, true);
        doc.removeEventListener?.("keydown", onKeyDown, true);
        doc.removeEventListener?.("scroll", onScroll, true);
        view?.removeEventListener?.("resize", onScroll);
        view?.removeEventListener?.("blur", onBlur);
      };

      activeMenu = { el: menu, trigger: triggerNode, cleanup };
      const firstEnabled = buttons.find((button) => !button.disabled);
      if (firstEnabled && typeof firstEnabled.focus === "function") {
        try { firstEnabled.focus(); } catch {}
      }
    }

    function fileRowMenuItems(boothId, file, hasLocal) {
      const items = [];
      if (hasLocal && file.fileId) {
        items.push({
          label: "保存先を開く",
          onSelect: () => openDrawerFile(boothId, file.fileId, "reveal"),
        });
        if (file.canUnityOpen === true) {
          items.push({
            label: "Unity で開く",
            onSelect: () => openDrawerFile(boothId, file.fileId, "unity"),
          });
        }
      }
      if (file.filename) {
        if (items.length) items.push({ separator: true });
        items.push({
          label: "ファイル名をコピー",
          onSelect: async () => {
            const ok = await copyText(file.filename);
            if (!state.selectedProduct || state.selectedProduct.boothId !== String(boothId)) return;
            state.productMessage = ok ? "ファイル名をコピーしました。" : "コピーできませんでした。";
            state.productTone = ok ? "good" : "warn";
            renderProductDrawer();
          },
        });
      }
      return items;
    }

    function syncTileButtons() {
      const selectedId = state.selectedProduct?.boothId || "";
      for (const button of list.querySelectorAll('[data-action="product-files"]')) {
        button.setAttribute("aria-expanded", button.dataset.boothId === selectedId ? "true" : "false");
      }
    }

    function closeProductDrawer() {
      closeContextMenu();
      detailGeneration += 1;
      state.selectedProduct = null;
      state.productDetail = null;
      state.productLoading = false;
      state.productError = "";
      state.productMessage = "";
      state.productTone = "";
      renderProductDrawer();
    }

    async function loadProductDetail(boothId, { quiet = false } = {}) {
      const mine = ++detailGeneration;
      if (!quiet) {
        state.productLoading = true;
        state.productError = "";
        state.productDetail = null;
        renderProductDrawer();
      }
      const result = await send({ type: "library-product", id: String(boothId) });
      if (mine !== detailGeneration) return;
      state.productLoading = false;
      if (!result || result.error) {
        state.productError = result?.error || "ファイル情報を読み込めませんでした";
        if (!quiet) state.productDetail = null;
      } else {
        state.productError = "";
        state.productDetail = result;
      }
      renderProductDrawer();
    }

    function toggleProductFiles(item) {
      const id = String(item.boothId || "");
      if (!/^\d{4,12}$/.test(id)) return;
      if (state.selectedProduct?.boothId === id) {
        closeProductDrawer();
        return;
      }
      state.selectedProduct = { boothId: id, title: item.title || "", shop: item.shop || "" };
      state.productMessage = "";
      state.productTone = "";
      loadProductDetail(id);
      if (typeof productDrawer.scrollIntoView === "function") productDrawer.scrollIntoView({ block: "nearest" });
    }

    async function openDrawerFile(boothId, fileId, action) {
      const busyKey = `${action}:${fileId}`;
      state.openingFileId = busyKey;
      state.productMessage = "";
      state.productTone = "";
      renderProductDrawer();
      try {
        const result = await send({ type: "open-file", boothId: String(boothId), fileId: String(fileId), action });
        state.productMessage = result?.ok
          ? (action === "unity"
            ? `${shared.APP_NAME} で「Unity で開く」画面を開きました。ウィンドウが前に出ないときは、タスクバー（Mac では Dock）の ${shared.APP_NAME} を押してください。`
            : "保存先フォルダを開きました。")
          : result?.error || "ファイルを開けませんでした";
        state.productTone = result?.ok ? "good" : "warn";
      } finally {
        state.openingFileId = "";
        renderProductDrawer();
      }
    }

    async function startDrawerDownload(boothId, file) {
      const dlId = String(file.downloadableId || "");
      if (!dlId) return;
      state.busyDownloads.add(dlId);
      state.productMessage = "";
      state.productTone = "";
      renderProductDrawer();
      try {
        const result = await send({
          type: "start-recorded-download",
          boothId: String(boothId),
          downloadableId: dlId,
          variation: file.variation || "",
          filename: file.filename || "",
          title: state.selectedProduct?.title || "",
        });
        state.busyDownloads.delete(dlId);
        if (result?.ok) state.startedDownloads.add(dlId);
        else state.startedDownloads.delete(dlId);
        state.productMessage = result?.ok
          ? "ブラウザでダウンロードを開始しました。完了するとアプリへ通知します。"
          : result?.error || "取得を開始できません";
        state.productTone = result?.ok ? "good" : "warn";
      } catch (error) {
        state.busyDownloads.delete(dlId);
        state.startedDownloads.delete(dlId);
        state.productMessage = error?.message || "取得を開始できません";
        state.productTone = "warn";
      }
      renderProductDrawer();
    }

    function drawerLocalActionButtons(boothId, fileId, canUnityOpen) {
      if (!fileId) return [];
      const revealKey = `reveal:${fileId}`;
      const unityKey = `unity:${fileId}`;
      const openingReveal = state.openingFileId === revealKey;
      const openingUnity = state.openingFileId === unityKey;
      const buttons = [
        h("button", {
          class: "btn secondary small",
          type: "button",
          text: openingReveal ? "開いています…" : "保存先を開く",
          "data-action": "reveal-file",
          disabled: openingReveal || openingUnity,
          on: { click: () => openDrawerFile(boothId, fileId, "reveal") },
        }),
      ];
      if (canUnityOpen) {
        buttons.push(h("button", {
          class: "btn secondary small",
          type: "button",
          text: openingUnity ? "開いています…" : "Unity で開く",
          "data-action": "unity-open-file",
          disabled: openingReveal || openingUnity,
          on: { click: () => openDrawerFile(boothId, fileId, "unity") },
        }));
      }
      return buttons;
    }

    function renderProductDrawer() {
      syncTileButtons();
      if (!state.reachable || !state.selectedProduct) {
        productDrawer.hidden = true;
        productDrawer.replaceChildren();
        return;
      }
      productDrawer.hidden = false;
      const selected = state.selectedProduct;
      const head = h("div", { class: "product-drawer-head" },
        h("div", { class: "product-drawer-title" },
          h("span", { class: "label", text: "配布ファイル・保存済み" }),
          h("span", { class: "title", text: selected.title || `商品 ${selected.boothId}` }),
        ),
        h("button", {
          class: "btn secondary small",
          type: "button",
          text: "閉じる",
          "data-action": "close-product-drawer",
          on: { click: closeProductDrawer },
        }),
      );
      if (state.productLoading) {
        productDrawer.replaceChildren(head, note("ファイル情報を読み込んでいます…"));
        return;
      }
      if (state.productError) {
        productDrawer.replaceChildren(head, note(state.productError, "warn"));
        return;
      }
      const detail = state.productDetail || {};
      const downloadFiles = Array.isArray(detail.downloadFiles) ? detail.downloadFiles : [];
      const localFiles = Array.isArray(detail.localFiles) ? detail.localFiles : [];
      const coveredFileIds = new Set(downloadFiles.map((df) => df.fileId).filter(Boolean));
      const extraLocals = localFiles.filter((lf) => !lf.fileId || !coveredFileIds.has(lf.fileId));
      const routeOn = typeof getRouteDownloads === "function" ? getRouteDownloads() === true : false;
      const intents = typeof getDownloadIntents === "function" ? (getDownloadIntents() || []) : [];
      const activeIntents = new Set(intents.map((row) => String(row.file?.downloadableId || "")));
      const rows = [];
      let needsRouteHint = false;

      for (const file of downloadFiles) {
        const subParts = [file.variation, shared.formatBytes(file.size)];
        const notes = [];
        let actions = [];
        if (file.exists === true) {
          subParts.push("保存済み");
          actions = drawerLocalActionButtons(selected.boothId, file.fileId, file.canUnityOpen === true);
          if (file.placeholderName) {
            notes.push(h("span", { class: "file-sub-note", text: "ファイル名が未確認です（購入ライブラリの再読み込みで確認できます）" }));
          }
        } else {
          if (file.saved === true) {
            subParts.push("保存記録あり（実体なし）");
            notes.push(h("span", { class: "file-sub-note warn", text: "ローカルにファイルが見当たりません" }));
          }
          if (file.placeholderName) {
            notes.push(h("span", { class: "file-sub-note", text: "ファイル名が未確認です（購入ライブラリの再読み込みで確認できます）" }));
          }
          if (file.ambiguous || !file.downloadableId) {
            notes.push(h("span", { class: "file-sub-note", text: "購入ライブラリを再読み込みして確認してください" }));
          } else if (!file.supported) {
            if (!file.placeholderName) {
              notes.push(h("span", { class: "file-sub-note", text: "自動整理の対象外形式です" }));
            }
          } else if (!routeOn) {
            needsRouteHint = true;
          } else {
            const dlId = String(file.downloadableId);
            const busy = state.busyDownloads.has(dlId);
            const started = state.startedDownloads.has(dlId) || activeIntents.has(dlId);
            const isRedownload = file.saved === true;
            actions = [
              h("button", {
                class: "btn secondary small",
                type: "button",
                text: busy ? "取得を始めています…" : started ? "取得中" : isRedownload ? "再取得" : "取得",
                "data-action": isRedownload ? "redownload-recorded" : "download-recorded",
                disabled: busy || started,
                on: { click: () => startDrawerDownload(selected.boothId, file) },
              }),
            ];
          }
        }
        const sub = subParts.filter(Boolean).join("・");
        const hasLocal = file.exists === true && Boolean(file.fileId);
        const row = h("div", {
          class: "item local-file-row",
          "data-downloadable-id": file.downloadableId || undefined,
          on: {
            contextmenu: (event) => openContextMenu(event, fileRowMenuItems(selected.boothId, file, hasLocal), row),
          },
        },
          h("div", { class: "file" },
            h("b", { text: file.filename, title: file.filename }),
            sub ? h("span", { text: sub }) : null,
            ...notes,
          ),
          actions.length ? h("div", { class: "file-actions" }, actions) : null,
        );
        rows.push(row);
      }

      for (const file of extraLocals) {
        const missing = file.exists === false;
        const sub = [
          file.variation,
          file.isDir ? "フォルダ" : shared.formatBytes(file.size),
          missing ? "保存記録あり（実体なし）" : "保存済み",
        ].filter(Boolean).join("・");
        const actions = missing ? [] : drawerLocalActionButtons(selected.boothId, file.fileId, file.canUnityOpen === true);
        const hasLocal = !missing && Boolean(file.fileId);
        const row = h("div", {
          class: "item local-file-row",
          "data-local-file": file.fileId,
          on: {
            contextmenu: (event) => openContextMenu(event, fileRowMenuItems(selected.boothId, file, hasLocal), row),
          },
        },
          h("div", { class: "file" },
            h("b", { text: file.filename, title: file.filename }),
            sub ? h("span", { text: sub }) : null,
            missing ? h("span", { class: "file-sub-note warn", text: "ローカルにファイルが見当たりません" }) : null,
          ),
          actions.length ? h("div", { class: "file-actions" }, actions) : null,
        );
        rows.push(row);
      }

      const body = rows.length
        ? h("div", { class: "list product-drawer-files" }, rows)
        : note("記録済みのファイル情報がありません。BOOTH の購入ライブラリを読み込むと表示されます。");
      const routeNotice = needsRouteHint
        ? h("p", { class: "note", text: "下の「ダウンロードを自動整理」をオンにすると、ここから取得・再取得できます。" })
        : null;
      const statusNode = state.productMessage
        ? h("p", { class: state.productTone ? `note ${state.productTone}` : "note", role: "status", text: state.productMessage })
        : null;
      productDrawer.replaceChildren(...[head, body, routeNotice, statusNode].filter(Boolean));
    }

    function renderRail() {
      const pageIds = state.follow ? state.pageIds : [];
      const avatars = visibleAvatars();
      avatarCount.textContent = avatars.length ? `${avatars.length} 体` : "該当なし";
      avatarRail.replaceChildren(...orderAvatars(avatars, pageIds).map((avatar) => {
        // 画像の無いアバターや読み込み前・失敗時は、名前の最初の 1 文字を顔の代わりにする。
        const initial = [...String(avatar.displayName || "")][0] || "";
        const face = thumb(avatar.thumbnailId, Boolean(avatar.thumbnailId), "face", initial);
        return cell(`avatar:${avatar.id}`, face, avatar.displayName, avatar.onPage ? "このページ" : String(avatar.itemCount), avatar.onPage);
      }));
      kindRail.replaceChildren(...KINDS.map((kind) => cell(
        kind.scope,
        h("span", { class: "face", "aria-hidden": "true" }, ui.icon(kind.icon)),
        kind.label,
        String(state.counts[kind.count] || 0),
        false,
      )));
      avatarRail.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
      markOverflow();
    }

    function tile(item) {
      const tags = [
        item.isAdult ? "R-18" : "",
        item.viaBaseBody ? "共通素体" : "",
        item.unpublished ? "非公開" : "",
      ].filter(Boolean);
      const url = shared.itemUrl(item.boothId);
      const open = (event) => {
        event.preventDefault();
        openItem(url, event);
      };
      const openApp = (event) => {
        event.preventDefault();
        event.stopPropagation();
        send({ type: "open-in-app", id: String(item.boothId) });
      };
      const openFiles = (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleProductFiles(item);
      };
      const picture = thumb(item.boothId, item.hasThumbnail);
      const validId = /^\d{4,12}$/.test(String(item.boothId || ""));
      const filesButton = validId
        ? h("button", {
          class: "tile-files",
          type: "button",
          title: "ファイル",
          "aria-label": `${item.title} のファイル`,
          "aria-expanded": state.selectedProduct?.boothId === String(item.boothId) ? "true" : "false",
          "data-action": "product-files",
          "data-booth-id": String(item.boothId),
          on: {
            click: openFiles,
            auxclick: (event) => { event.stopPropagation(); },
          },
        }, ui.icon("file"))
        : null;
      const appButton = validId
        ? h("button", {
          class: "tile-app",
          type: "button",
          title: "アプリで開く",
          "aria-label": `${item.title} をアプリで開く`,
          "data-action": "open-in-app",
          on: {
            click: openApp,
            auxclick: (event) => { event.stopPropagation(); },
          },
        }, ui.icon("app"))
        : null;
      const tileNode = h("a", {
        class: "tile",
        href: url,
        title: [item.title, item.shop].filter(Boolean).join("\n"),
        on: {
          click: open,
          auxclick: (event) => {
            if (event.button === 1) open(event);
          },
          contextmenu: (event) => {
            const entries = [
              url ? { label: "BOOTH で開く", onSelect: (clickEvent) => openItem(url, clickEvent) } : null,
              validId ? { label: "LibManor で開く", onSelect: () => send({ type: "open-in-app", id: String(item.boothId) }) } : null,
              validId ? { label: "配布ファイル・保存済みを開く", onSelect: () => toggleProductFiles(item) } : null,
              url || item.title ? { separator: true } : null,
              url ? { label: "URL をコピー", onSelect: () => copyText(url) } : null,
              item.title ? { label: "商品名をコピー", onSelect: () => copyText(item.title) } : null,
            ];
            openContextMenu(event, entries, tileNode);
          },
        },
      },
        h("span", { class: "tile-picture" }, picture, filesButton, appButton, tags.length ? h("span", { class: "tags" }, tags.map((text) => h("span", { class: "tag", text }))) : null),
        h("b", { text: item.title }),
        item.shop ? h("span", { class: "tile-shop", text: item.shop }) : null,
      );
      return tileNode;
    }

    function fill(body, section, key) {
      const shown = state.shown.get(key) || PAGE;
      const rest = section.items.length - shown;
      const nodes = [h("div", { class: "grid" }, section.items.slice(0, shown).map(tile))];
      if (rest > 0) {
        nodes.push(h("button", {
          class: "btn secondary small more num",
          type: "button",
          on: {
            click: () => {
              state.shown.set(key, shown + PAGE);
              fill(body, section, key);
            },
          },
        }, "さらに表示 ", h("span", { class: "count", text: `残り ${rest} 件` })));
      }
      body.replaceChildren(...nodes);
    }

    function note(text, tone) {
      return h("p", { class: tone ? `note ${tone}` : "note", role: "status", text });
    }

    function renderList() {
      const usable = state.reachable && !state.error;
      // 読み直すボタンは、失敗したときと空のときにも要る。絞り込み文字が残っている間は入力欄を隠さない。
      tools.hidden = !state.reachable;
      filterInput.hidden = !usable || (!state.sections?.length && !state.filter);
      rail.hidden = !usable || !state.avatars;
      // 旧版のアプリは所持情報を返さない。ワールドには対応アバターの条件を適用しない。
      avatarFilter.hidden = rail.hidden || !state.compatibleIds;
      itemFilter.hidden = avatarFilter.hidden || state.scope === "kind:world";
      itemCount.textContent = "";
      if (!state.reachable) {
        list.replaceChildren(note("アプリを起動すると、登録済みの商品がここに並びます。"));
        return;
      }
      if (state.error) {
        list.replaceChildren(note(state.error, "warn"));
        return;
      }
      if (!state.sections) {
        list.replaceChildren(note("読み込んでいます…"));
        return;
      }
      const filterText = state.filter.trim();
      const avatarScope = state.scope.startsWith("avatar:");
      if (state.sections.length === 0) {
        if (avatarScope && filterText && state.autoFollowed) {
          const scopeName = currentAvatarName() || "このアバター";
          list.replaceChildren(h("div", { class: "empty-state" },
            note(`${scopeName} の中で「${filterText}」に一致する商品はありません。`),
            h("div", { class: "empty-actions" },
              h("button", {
                class: "btn secondary small",
                type: "button",
                text: "絞り込みを外す",
                on: {
                  click: () => {
                    state.filter = "";
                    filterInput.value = "";
                    state.autoFollowed = false;
                    state.suppressAutoFollow = false;
                    renderList();
                  },
                },
              }),
              h("button", {
                class: "btn primary small",
                type: "button",
                text: "検索語を残して「すべて」で探す",
                "data-action": "search-all-assets",
                on: { click: () => selectKeepFilter("kind:asset") },
              }),
            ),
          ));
          return;
        }
        const empty = avatarScope
          ? "このアバター向けの商品は、まだ登録されていません。"
          : "まだ商品がありません。購入ライブラリを開いて「すべて読み込む」を押すと、ここに並びます。";
        list.replaceChildren(h("div", { class: "empty-state" },
          note(empty),
          openLibrary ? h("button", { class: "btn secondary small", type: "button", text: "購入ライブラリを開く", on: { click: openLibrary } }) : null,
        ));
        return;
      }
      const compatibleIds = state.compatibleOnly && !itemFilter.hidden ? state.compatibleIds : null;
      const filtering = fold(state.filter).trim() !== "" || Boolean(compatibleIds);
      const sections = filterSections(state.sections, state.filter, compatibleIds);
      itemCount.textContent = `${sections.reduce((count, section) => count + section.items.length, 0)} 件`;
      if (sections.length === 0) {
        const scopeName = currentAvatarName();
        const emptyText = compatibleIds && !compatibleIds.size
          ? "所持アバターの対応アイテムがまだありません。"
          : avatarScope && filterText
            ? `${scopeName || "このアバター"} の中で「${filterText}」に一致する商品はありません。`
            : "絞り込みに合う商品がありません。";
        const clearButton = h("button", {
          class: "btn secondary small",
          type: "button",
          text: "絞り込みを外す",
          on: {
            click: () => {
              state.filter = "";
              filterInput.value = "";
              state.autoFollowed = false;
              state.suppressAutoFollow = false;
              if (compatibleIds) {
                setFilters(state.ownedOnly, false);
                onFilters?.({ panelCompatibleOnly: false });
                return;
              }
              renderList();
            },
          },
        });
        const searchAllButton = avatarScope && filterText && state.autoFollowed
          ? h("button", {
            class: "btn primary small",
            type: "button",
            text: "検索語を残して「すべて」で探す",
            "data-action": "search-all-assets",
            on: { click: () => selectKeepFilter("kind:asset") },
          })
          : null;
        list.replaceChildren(h("div", { class: "empty-state" },
          note(emptyText),
          searchAllButton
            ? h("div", { class: "empty-actions" }, clearButton, searchAllButton)
            : clearButton,
        ));
        return;
      }
      // アバターの一覧は開いて、件数の多い「すべて」「ワールド」は見出しだけで出す。
      const openByDefault = state.scope.startsWith("avatar:");
      list.replaceChildren(...sections.map((section) => {
        const key = `${state.scope}/${section.key}`;
        const open = filtering || (state.open.has(key) ? state.open.get(key) : openByDefault);
        const body = h("div", { class: "genre-body" });
        const details = h("details", { class: "genre", open },
          h("summary", null, h("span", { class: "genre-name", text: section.label }), h("span", { class: "num genre-count", text: String(section.items.length) })),
          body,
        );
        if (open) fill(body, section, key);
        details.addEventListener("toggle", () => {
          if (!filtering) state.open.set(key, details.open);
          if (details.open && body.childElementCount === 0) fill(body, section, key);
        });
        return details;
      }));
    }

    async function loadItems() {
      const mine = ++generation;
      const scope = state.scope;
      state.loading = true;
      const result = await send(scope.startsWith("avatar:")
        ? { type: "library-items", avatar: scope.slice("avatar:".length) }
        : { type: "library-items", kind: scope.slice("kind:".length) });
      if (mine !== generation) return;
      state.loading = false;
      if (result?.error || !Array.isArray(result?.sections)) {
        state.sections = null;
        state.error = result?.error || "ライブラリを読み込めませんでした";
      } else {
        state.sections = result.sections;
        state.error = "";
      }
      renderList();
    }

    function select(scope, byUser) {
      if (byUser) {
        onScope(scope);
        state.autoFollowed = false;
        state.suppressAutoFollow = false;
      }
      if (scope === state.scope) return;
      state.scope = scope;
      state.sections = null;
      // 本人がアバターや一覧を切り替えたときだけ、古い絞り込みを外す
      // （ページを移ったときの自動の切り替えでは、打っている途中の文字を消さない）。
      if (byUser) {
        state.filter = "";
        filterInput.value = "";
      } else {
        state.autoFollowed = Boolean(scope.startsWith("avatar:") && fold(state.filter).trim() !== "");
      }
      renderRail();
      renderList();
      if (state.reachable && state.avatars) loadItems();
    }

    function selectKeepFilter(scope) {
      state.autoFollowed = false;
      state.suppressAutoFollow = false;
      onScope(scope);
      if (scope === state.scope) {
        renderList();
        return;
      }
      state.scope = scope;
      state.sections = null;
      renderRail();
      renderList();
      if (state.reachable && state.avatars) loadItems();
    }

    async function fetchScopeSections(scope) {
      const result = await send(scope.startsWith("avatar:")
        ? { type: "library-items", avatar: scope.slice("avatar:".length) }
        : { type: "library-items", kind: scope.slice("kind:".length) });
      if (result?.error || !Array.isArray(result?.sections)) {
        return { error: result?.error || "ライブラリを読み込めませんでした", sections: null };
      }
      return { error: "", sections: result.sections };
    }

    async function applySearch(query) {
      const term = String(query || "").trim();
      if (!term) return;
      state.filter = term;
      filterInput.value = term;
      state.autoFollowed = false;
      state.suppressAutoFollow = true;
      if (!state.reachable || !state.avatars) {
        state.pendingSearch = term;
        renderRail();
        renderList();
        if (typeof filterInput.focus === "function") {
          try { filterInput.focus(); } catch {}
        }
        return;
      }
      state.pendingSearch = "";

      const mine = ++generation;
      const isBoothId = /^\d{4,12}$/.test(term);
      const previousScope = state.scope;
      const previousSections = state.sections;

      const commit = (scope, sections, error = "") => {
        if (mine !== generation) return;
        state.loading = false;
        state.scope = scope;
        state.sections = sections;
        state.error = error;
        // 直接 ID 確認で見つかった商品が「所持アバター対応のみ」で隠れるのを防ぐ。
        if (
          isBoothId &&
          state.compatibleOnly &&
          sections &&
          filterSections(sections, term, null).length > 0 &&
          filterSections(sections, term, state.compatibleIds).length === 0
        ) {
          state.compatibleOnly = false;
          compatibleInput.checked = false;
        }
        renderRail();
        renderList();
        if (typeof filterInput.focus === "function") {
          try { filterInput.focus(); } catch {}
        }
      };

      // すでに表示中の範囲に該当商品があれば、そのまま表示を維持する。
      if (previousSections && filterSections(previousSections, term, null).length > 0) {
        commit(previousScope, previousSections);
        return;
      }

      state.loading = true;
      renderList();

      const tryScope = async (scope) => {
        const res = await fetchScopeSections(scope);
        if (mine !== generation) return { cancelled: true, hit: false, res };
        const hit = Boolean(res.sections && filterSections(res.sections, term, null).length > 0);
        return { cancelled: false, hit, res };
      };

      // 1. アセット一覧（すべて）とワールド一覧を順に探す。
      const assetTry = await tryScope("kind:asset");
      if (assetTry.cancelled) return;
      if (assetTry.hit) {
        commit("kind:asset", assetTry.res.sections);
        return;
      }

      const worldTry = await tryScope("kind:world");
      if (worldTry.cancelled) return;
      if (worldTry.hit) {
        commit("kind:world", worldTry.res.sections);
        return;
      }

      // 2. アバター本体など（kind:asset / kind:world に含まれない商品）をアバター別一覧から探す。
      if (isBoothId) {
        const candidateIds = [];
        const pushCandidate = (id) => {
          if (id && !candidateIds.includes(id)) candidateIds.push(id);
        };
        const statusRes = await send({ type: "product-status", ids: [term] }).catch(() => null);
        if (mine !== generation) return;
        const row = Array.isArray(statusRes?.products)
          ? statusRes.products.find((entry) => String(entry?.boothId || "") === term) || statusRes.products[0]
          : null;
        if (Array.isArray(row?.avatars)) {
          const direct = row.avatars.filter((a) => !a.viaBaseBody);
          const indirect = row.avatars.filter((a) => a.viaBaseBody);
          for (const avatar of [...direct, ...indirect]) pushCandidate(avatar?.id);
        }
        for (const avatar of state.avatars || []) {
          if (String(avatar.thumbnailId || "") === term) pushCandidate(avatar.id);
        }
        if (previousScope.startsWith("avatar:")) {
          pushCandidate(previousScope.slice("avatar:".length));
        }

        for (const avatarId of candidateIds) {
          const scope = `avatar:${avatarId}`;
          const avatarTry = await tryScope(scope);
          if (avatarTry.cancelled) return;
          if (avatarTry.hit) {
            // 所持アバターのみ表示中で隠れていたアバターに一致した場合は表示を広げる。
            if (state.ownedOnly && !visibleAvatars().some((avatar) => avatar.id === avatarId)) {
              state.ownedOnly = false;
              ownedInput.checked = false;
            }
            commit(scope, avatarTry.res.sections);
            return;
          }
        }
      } else {
        const folded = fold(term);
        const matchingAvatar = (state.avatars || []).find((avatar) => fold(avatar.displayName).includes(folded));
        if (matchingAvatar) {
          const scope = `avatar:${matchingAvatar.id}`;
          const avatarTry = await tryScope(scope);
          if (avatarTry.cancelled) return;
          if (avatarTry.hit) {
            commit(scope, avatarTry.res.sections);
            return;
          }
        }
      }

      // どの範囲でも見つからない場合は「すべて」の一覧（エラーがあればそれを表示）に落ち着かせる。
      commit("kind:asset", assetTry.res.sections, assetTry.res.error);
    }

    // アバターの並びと、今選んでいる範囲の一覧を読み直す。
    async function refresh() {
      if (!state.reachable) return;
      state.lastRefreshAt = Date.now();
      thumbs.clearMissing();
      const mine = ++generation;
      const result = await send({ type: "library-avatars" });
      if (mine !== generation) return;
      if (result?.error || !Array.isArray(result?.avatars)) {
        state.avatars = null;
        state.sections = null;
        state.error = result?.error || "ライブラリを読み込めませんでした";
        renderRail();
        renderList();
        return;
      }
      state.avatars = result.avatars;
      state.compatibleIds = Array.isArray(result.compatibleAssetIds) ? new Set(result.compatibleAssetIds) : null;
      state.counts = { assetCount: Number(result.assetCount) || 0, worldCount: Number(result.worldCount) || 0 };
      state.error = "";
      state.scope = defaultScope(visibleAvatars(), state.scope || getSavedScope?.());
      renderRail();
      if (state.pendingSearch) {
        const queued = state.pendingSearch;
        state.pendingSearch = "";
        await applySearch(queued);
      } else {
        await loadItems();
      }
      if (state.reachable && state.selectedProduct) {
        loadProductDetail(state.selectedProduct.boothId, { quiet: true });
      }
    }

    function setReachable(reachable) {
      if (reachable === state.reachable) return;
      state.reachable = reachable;
      if (!reachable) {
        // 古い一覧を今の状態として残さない。
        closeContextMenu();
        generation += 1;
        detailGeneration += 1;
        state.avatars = null;
        state.compatibleIds = null;
        state.sections = null;
        state.error = "";
        state.autoFollowed = false;
        state.selectedProduct = null;
        state.productDetail = null;
        state.productLoading = false;
        state.productError = "";
        state.productMessage = "";
        state.productTone = "";
        thumbs.clear();
        renderRail();
        renderProductDrawer();
        renderList();
        return;
      }
      renderList();
      refresh();
    }

    // 見ているページの商品と、その商品に対応する所持アバター。商品が変わったときだけ自動で選ぶ。
    function setPage({ productId, avatarIds }) {
      const ids = Array.isArray(avatarIds) ? avatarIds : [];
      const changed = productId !== state.pageProduct;
      const sameIds = ids.length === state.pageIds.length && ids.every((id, index) => id === state.pageIds[index]);
      state.pageProduct = productId;
      state.pageIds = ids;
      if (state.follow && !state.suppressAutoFollow && changed && productId && ids.length) {
        const visible = new Set(visibleAvatars().map((avatar) => avatar.id));
        const first = state.avatars ? ids.find((id) => visible.has(id)) : ids[0];
        if (first) select(`avatar:${first}`, false);
      }
      if (!sameIds) renderRail();
    }

    function setFollow(follow) {
      if (follow === state.follow) return;
      state.follow = follow;
      renderRail();
    }

    function syncDownloadIntents(intents) {
      const active = new Set((intents || []).map((row) => String(row.file?.downloadableId || "")));
      for (const id of [...state.startedDownloads]) {
        if (!active.has(id)) state.startedDownloads.delete(id);
      }
      if (state.selectedProduct) renderProductDrawer();
    }

    function syncRouteDownloads() {
      if (state.selectedProduct) renderProductDrawer();
    }

    renderRail();
    renderProductDrawer();
    renderList();
    return { node, refresh, setReachable, setPage, setFollow, setFilters, syncDownloadIntents, syncRouteDownloads, applySearch, state };
  }

  return { PAGE, KINDS, fold, orderAvatars, filterSections, defaultScope, create };
});
