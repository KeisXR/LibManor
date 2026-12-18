// 開いているページのカード（商品・ファイル・購入ライブラリ・購入履歴）と共通カード（接続・更新）。
// ポップアップとサイドパネルが同じものを出す。
// view は画面の状態（tab・kind・products・pageStale・statuses・detail・stored・busy 等）、
// act は画面ごとの操作（startJob・send・say・openUrl・reloadPage・message・fileMessage 等）。
(function (root) {
  const shared = root.VrcLibManShared;
  const companion = root.VrcLibManCompanion;
  const ui = root.VrcLibManUi;
  const { h } = ui;

  // 今見えているページから、商品とバリエーションが一意に分かるファイルだけ。
  function pageFiles(products) {
    const files = [];
    for (const product of products || []) {
      for (const file of product.downloads || []) {
        if (!companion.choose(products, file.downloadableId) || !companion.isAsset(file.filename)) continue;
        files.push({ product, file });
      }
    }
    return files;
  }

  // アプリのメイン画面で、その商品（アセット・ワールドの一覧の中の商品、またはアバターの画面）を開く。
  // target が "files" のときは 2 枚目カード（filesCard）直近へ結果を表示する。
  async function openInApp(act, boothId, target = "item", fileId = "") {
    if (act.setOpening) act.setOpening(fileId || String(boothId), true);
    try {
      const result = await act.send({ type: "open-in-app", id: String(boothId) });
      const text = result?.ok
        ? `${shared.APP_NAME} でこの商品を開きました。ウィンドウが前に出ないときは、タスクバー（Mac では Dock）の ${shared.APP_NAME} を押してください。`
        : result?.error || "アプリで開けませんでした";
      act.say(text, result?.ok ? "good" : "warn", target === "files" ? { target: "files", fileId } : "item");
    } finally {
      if (act.setOpening) act.setOpening(fileId || String(boothId), false);
    }
  }

  function lastImport(view, kinds) {
    const entry = (view.stored.importHistory || []).find((row) => kinds.includes(row.kind));
    if (!entry) return null;
    const counts = entry.kind === "purchases" || entry.kind === "purchases-full"
      ? `新しい注文 ${entry.added ?? 0} 件`
      : `追加 ${entry.inserted ?? 0} 件`;
    return h("p", { class: "note num", text: `最後の取り込み：${shared.formatTime(entry.at)}（${counts}）` });
  }

  // 見ている商品の購入の記録と、購入した対応版。金額は出さない。ポップアップ・サイドパネル共通。
  function purchaseLines(view, act) {
    const detail = view.detail;
    const product = view.products?.[0];
    if (!detail || !product || detail.boothId !== String(product.boothId)) return null;
    const lines = [];
    const order = detail.orders?.[0];
    if (order) {
      const text = [
        shared.formatDate(order.orderedAt) || "日付なし",
        order.gift ? "ギフトとして贈った" : "",
        detail.orderCount > 1 ? `ほか ${detail.orderCount - 1} 件` : "",
      ].filter(Boolean).join("・");
      const url = shared.orderUrl(order.orderId);
      lines.push(h("div", { class: "row note num" },
        h("span", { class: "grow", text: `購入：${text}` }),
        url ? h("button", { class: "btn link", type: "button", text: "注文を開く", on: { click: () => act.openUrl(url) } }) : null,
      ));
    } else if (!detail.historyRead && view.statuses.get(String(product.boothId))?.registered) {
      lines.push(h("p", { class: "note", text: "購入履歴を読み込むと、ここに購入日が出ます。" }));
    }
    const edition = detail.edition;
    if (edition?.mode === "unknown") lines.push(h("p", { class: "note", text: "購入した対応版：未設定（アプリの「分類を編集」で選べます）" }));
    else if (edition?.avatars?.length) lines.push(h("p", { class: "note", text: `購入した対応版：${edition.avatars.join("、")}` }));
    return lines.length ? h("div", { class: "buy" }, lines) : null;
  }

  // 購入ライブラリページの件数と未登録件数。ポップアップ・サイドパネル共通。
  function pageCountLine(view) {
    const ids = [...new Set((view.products || []).map((product) => String(product.boothId)))];
    if (ids.length === 0 || view.statuses.size === 0) return null;
    const missing = ids.filter((id) => view.statuses.has(id) && !view.statuses.get(id).registered).length;
    return h("p", { class: "note num", text: `このページの商品 ${ids.length} 件・アプリに未登録 ${missing} 件` });
  }

  // 未ペアリング時の接続カード。ポップアップでもサイドパネルでもその場でコード入力できる。
  function pairingCard(view, status, { onSave, onDraft, onOpenSettings, message } = {}) {
    const initial = view.pairingDraft != null
      ? view.pairingDraft
      : (view.stored.pairingToken ? shared.displayToken(view.stored.pairingToken) : "");
    const hasToken = shared.isPaired(view.stored);
    const input = h("input", {
      class: "field num",
      type: "text",
      value: initial,
      placeholder: "XXXX-XXXX",
      autocomplete: "off",
      spellcheck: false,
      "aria-label": "ペアリングコード",
      on: {
        input: (event) => onDraft?.(event.target.value),
        keydown: (event) => {
          if (event.key === "Enter") onSave?.(input.value);
        },
      },
    });
    return h("section", { class: "card" },
      h("span", { class: "title", text: `${shared.APP_NAME} に接続する` }),
      h("p", { class: `note ${hasToken ? "warn" : ""}`, text: status.message }),
      input,
      h("button", { class: "btn primary block", type: "button", text: "接続する", on: { click: () => onSave?.(input.value) } }),
      onOpenSettings ? h("button", { class: "btn secondary block", type: "button", text: "設定を開く", on: { click: onOpenSettings } }) : null,
      message ? message() : null,
    );
  }

  // アプリが用意したフォルダに新しい版があるときの更新通知カード。ポップアップ・サイドパネル共通。
  function updateCard(update, send, say, surfaceName = "ポップアップ") {
    if (!update?.version) return null;
    if (update.stuck) {
      return h("section", { class: "card" },
        h("span", { class: "title", text: `拡張機能の更新（v${update.version}）があります` }),
        h("p", { class: "note warn", text: "この拡張機能は、アプリが用意したフォルダとは別の場所から入れられているため、自動では更新できません。アプリの「設定 → BOOTH → 拡張機能をつなぐ」に出るフォルダを、ブラウザの拡張機能の画面から入れ直してください。" }),
      );
    }
    return h("section", { class: "card" },
      h("span", { class: "title", text: `拡張機能を v${update.version} に更新できます` }),
      h("p", { class: "note", text: `更新すると、この${surfaceName}はいったん閉じます。` }),
      h("button", {
        class: "btn secondary block",
        type: "button",
        text: "更新する",
        on: {
          click: async () => {
            const result = await send({ type: "reload-extension" });
            if (result?.error) say(result.error, "warn");
          },
        },
      }),
    );
  }

  function itemCard(view, act, extra) {
    // 拡張のスクリプトが無いタブでは商品を読めないので、できる操作は再読み込みだけ。
    if (view.pageStale) {
      return h("section", { class: "card" },
        h("span", { class: "label", text: "開いている商品" }),
        h("span", { class: "title", text: "商品ページ" }),
        h("p", { class: "note warn", text: "このページは、拡張機能を入れる前か更新する前に開いたものです。再読み込みすると送れます。" }),
        h("button", { class: "btn primary block", type: "button", text: "ページを再読み込み", on: { click: act.reloadPage } }),
      );
    }
    const product = view.products?.[0];
    const row = product ? view.statuses.get(String(product.boothId)) : null;
    // 送り先を言う。アプリに登録済みの商品は、開くのが主な操作で、送り直しは商品情報の更新になる。
    const send = (kind, text) => h("button", {
      class: `btn ${kind} grow`,
      type: "button",
      text,
      disabled: view.busy || !product,
      on: { click: () => act.startJob("page") },
    });
    const actions = row?.registered
      ? [
        h("button", { class: "btn primary grow", type: "button", text: "アプリで開く", on: { click: () => openInApp(act, product.boothId, "item") } }),
        send("secondary", "商品情報を更新"),
      ]
      : [send("primary", row ? `${shared.APP_NAME} に登録` : `${shared.APP_NAME} に送る`)];
    return h("section", { class: "card" },
      h("span", { class: "label", text: "開いている商品" }),
      h("span", { class: "title", text: product?.title || "商品ページ" }),
      row ? h("div", { class: "wrap" }, ui.statusMarks(row, companion)) : null,
      extra || null,
      h("div", { class: "row actions" }, actions),
      Array.isArray(view.products) && !product ? h("p", { class: "note", text: "このページから商品を見つけられませんでした。" }) : null,
      act.message(),
    );
  }

  function filesCard(view, act, routeHint) {
    const files = pageFiles(view.products);
    if (files.length === 0) return null;
    const routeOn = view.stored.routeDownloads === true;
    const activeIntents = new Set((view.stored.downloadIntents || []).map((row) => String(row.file?.downloadableId || "")));
    const rows = files.map(({ product, file }) => {
      const id = String(file.downloadableId);
      const saved = companion.saved(view.statuses.get(String(product.boothId)), file.downloadableId);
      const busy = Boolean(view.busyDownloads?.has(id));
      const started = Boolean(view.startedDownloads?.has(id) || activeIntents.has(id));
      const opening = Boolean(view.openingFileId && view.openingFileId === id);
      const sub = [file.variation, shared.formatBytes(file.size), saved ? "保存記録あり" : ""].filter(Boolean).join("・");
      let action = null;
      // 保存記録のあるファイルは、取得の代わりにアプリのその商品を開ける。
      if (saved) {
        action = h("button", {
          class: "btn secondary small",
          type: "button",
          text: opening ? "開いています…" : "アプリで開く",
          disabled: opening,
          on: { click: () => openInApp(act, product.boothId, "files", id) },
        });
      } else if (routeOn) {
        action = h("button", {
          class: "btn secondary small",
          type: "button",
          text: busy ? "取得を始めています…" : started ? "取得中" : "取得",
          disabled: busy || started,
          on: {
            click: async () => {
              if (act.setDownloadState) act.setDownloadState(id, "busy");
              const result = await act.send({ type: "start-download", tabId: view.tab.id, downloadableId: file.downloadableId });
              if (act.setDownloadState) act.setDownloadState(id, result?.ok ? "started" : "idle");
              act.say(
                result?.ok ? "ブラウザで取得を始めました。終わるとアプリへ知らせます。" : result?.error || "取得を開始できません",
                result?.ok ? "good" : "warn",
                { target: "files", fileId: id },
              );
            },
          },
        });
      }
      return h("div", { class: "item" },
        h("div", { class: "file" },
          h("b", { text: file.filename, title: file.filename }),
          sub ? h("span", { text: sub }) : null,
        ),
        action,
      );
    });
    return h("section", { class: "card", "data-card": "files" },
      h("span", { class: "sec", text: "このページのファイル" }),
      h("div", { class: "list files" }, rows),
      routeOn ? null : h("p", { class: "note", text: routeHint }),
      act.fileMessage ? act.fileMessage() : null,
    );
  }

  // 開いているページだけで済む操作（この注文だけを送る、この購入を登録）。画面ごとの act.manual があればそれで送る。
  async function manualAction(act, type, tabId) {
    if (act.manual) return act.manual(type);
    const result = await act.send({ type, tabId });
    act.say(result?.ok ? result.text || "送りました" : result?.error || "送れませんでした", result?.ok ? "good" : "warn");
    return result;
  }

  function libraryCard(view, act, extra) {
    return h("section", { class: "card" },
      h("span", { class: "label", text: "開いているページ" }),
      h("span", { class: "title", text: shared.librarySectionLabel(view.tab.url) }),
      extra || null,
      lastImport(view, ["library", "library-new"]),
      h("button", { class: "btn primary block", type: "button", text: "新しい購入を送る", disabled: view.busy, on: { click: () => act.startJob("library-new") } }),
      h("div", { class: "row" },
        h("button", { class: "btn secondary grow", type: "button", text: "すべて読み込む", disabled: view.busy, on: { click: () => act.startJob("library") } }),
        h("button", { class: "btn secondary grow", type: "button", text: "購入履歴を読み込む", disabled: view.busy, on: { click: () => act.startJob("purchases") } }),
      ),
      // 一覧を巡らず、いま見えているページの商品だけを送る。
      h("button", { class: "btn secondary block", type: "button", text: "このページだけを送る", disabled: view.busy, on: { click: () => act.startJob("page") } }),
      act.message(),
    );
  }

  // 購入履歴の一覧と注文の詳細。注文の詳細では、その注文だけを送る操作も出す。
  function ordersCard(view, act) {
    const detail = view.kind === "order-detail";
    return h("section", { class: "card" },
      h("span", { class: "label", text: "開いているページ" }),
      h("span", { class: "title", text: detail ? "注文の詳細" : "購入履歴" }),
      lastImport(view, ["purchases", "purchases-full", "manual-order-detail"]),
      detail
        ? h("button", { class: "btn primary block", type: "button", text: "この注文だけを送る", disabled: view.busy, on: { click: () => manualAction(act, "manual-order-detail", view.tab?.id) } })
        : null,
      h("button", { class: `btn ${detail ? "secondary" : "primary"} block`, type: "button", text: "購入履歴を読み込む", disabled: view.busy, on: { click: () => act.startJob("purchases") } }),
      h("div", { class: "row" },
        h("button", { class: "btn secondary grow", type: "button", text: "最初から読み直す", title: "前回最後まで読んだかどうかに関わらず、購入履歴を最後のページまで読み直します", disabled: view.busy, on: { click: () => act.startJob("purchases-full") } }),
        h("button", { class: "btn secondary grow", type: "button", text: "購入ライブラリを開く", on: { click: () => act.openUrl(shared.LIBRARY_URL) } }),
      ),
      act.message(),
    );
  }

  // 購入完了ページ。自動の登録がオフのときや、自動で送れなかったときに本人が押す。
  function checkoutCard(view, act) {
    return h("section", { class: "card" },
      h("span", { class: "label", text: "開いているページ" }),
      h("span", { class: "title", text: "購入完了ページ" }),
      h("p", { class: "note", text: view.stored.autoPurchase !== false
        ? "購入完了ページは自動で登録します。届いていないときは、ここから送れます。"
        : `購入した商品を ${shared.APP_NAME} に登録します。` }),
      h("button", { class: "btn primary block", type: "button", text: "この購入を登録", disabled: view.busy, on: { click: () => manualAction(act, "manual-checkout", view.tab?.id) } }),
      act.message(),
    );
  }

  function otherCard(view, act) {
    const booth = view.kind === "booth";
    return h("section", { class: "card" },
      h("span", { class: "title", text: booth ? "BOOTH" : "BOOTH を開くと使えます" }),
      h("p", { class: "note", text: `商品ページか購入ライブラリを開くと、${shared.APP_NAME} へ商品情報を送れます。` }),
      h("button", { class: "btn primary block", type: "button", text: "購入ライブラリを開く", on: { click: () => act.openUrl(shared.LIBRARY_URL) } }),
      act.message(),
    );
  }

  // 取得を始めたあと、ブラウザで取り消したり失敗したりすると background が記録を消す。
  // 記録が無くなったファイルは「取得」に戻す（started は画面が覚えている取得中のファイルの ID）。
  function forgetEndedDownloads(started, intents) {
    if (!started) return;
    const active = new Set((intents || []).map((row) => String(row.file?.downloadableId || "")));
    for (const id of [...started]) {
      if (!active.has(id)) started.delete(id);
    }
  }

  root.VrcLibManPageCards = {
    pageFiles,
    forgetEndedDownloads,
    openInApp,
    purchaseLines,
    pageCountLine,
    pairingCard,
    updateCard,
    itemCard,
    filesCard,
    libraryCard,
    ordersCard,
    checkoutCard,
    otherCard,
  };
})(globalThis);
