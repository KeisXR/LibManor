// 開いているページのカード（商品・ファイル・購入ライブラリ・購入履歴）と共通カード（接続・更新）。
// ポップアップとサイドパネルが同じものを出す。
// view は画面の状態（tab・kind・products・pageStale・statuses・detail・stored・busy 等）、
// act は画面ごとの操作（startJob・send・say・openUrl・reloadPage・message・fileMessage 等）。
(function (root) {
  const shared = root.VrcLibManShared;
  const companion = root.VrcLibManCompanion;
  const ui = root.VrcLibManUi;
  const { h } = ui;
  const FOLD_THRESHOLD = 4;
  const openFolds = new Map();

  function rememberFold(key, open) {
    openFolds.set(key, open);
    if (openFolds.size > 50) {
      const oldest = openFolds.keys().next().value;
      if (oldest !== undefined) openFolds.delete(oldest);
    }
  }

  function matchDownloadFile(downloadFiles, localFile) {
    if (!Array.isArray(downloadFiles) || downloadFiles.length === 0) return null;
    const byId = downloadFiles.find((df) => df.fileId && df.fileId === localFile.fileId);
    if (byId) return byId;
    const byName = downloadFiles.filter(
      (df) => df.filename === localFile.filename && (df.variation || "") === (localFile.variation || ""),
    );
    return byName.length === 1 ? byName[0] : null;
  }

  async function startRecordedDownload(act, { boothId, downloadableId, variation, filename, title }) {
    const id = String(downloadableId);
    if (act.setDownloadState) act.setDownloadState(id, "busy");
    const result = await act.send({
      type: "start-recorded-download",
      boothId: String(boothId),
      downloadableId: id,
      variation: variation || "",
      filename: filename || "",
      title: title || "",
    });
    if (act.setDownloadState) act.setDownloadState(id, result?.ok ? "started" : "idle");
    act.say(
      result?.ok ? "ブラウザでダウンロードを開始しました。完了するとアプリへ通知します。" : result?.error || "取得を開始できません",
      result?.ok ? "good" : "warn",
      { target: "files", fileId: id },
    );
  }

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

  async function openFile(act, boothId, fileId, action) {
    const busyKey = `${action}:${fileId}`;
    if (act.setOpening) act.setOpening(busyKey, true);
    try {
      const result = await act.send({ type: "open-file", boothId: String(boothId), fileId: String(fileId), action });
      const text = result?.ok
        ? (action === "unity"
          ? `${shared.APP_NAME} で「Unity で開く」画面を開きました。ウィンドウが前に出ないときは、タスクバー（Mac では Dock）の ${shared.APP_NAME} を押してください。`
          : "保存先フォルダを開きました。")
        : result?.error || "ファイルを開けませんでした";
      act.say(text, result?.ok ? "good" : "warn", { target: "files", fileId: busyKey });
    } finally {
      if (act.setOpening) act.setOpening(busyKey, false);
    }
  }

  function lastImport(view, kinds) {
    const entry = (view?.stored?.importHistory || []).find((row) => kinds.includes(row.kind));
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
      h("p", { class: "note", text: "接続すると、所持表示のためBOOTHの商品IDを同じPCのアプリに照会し、取得時は商品・ファイル情報（整理時は保存先も）を送ります。購入の自動登録は設定で選べます。" }),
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
    const send = (kind, text, title) => h("button", {
      class: `btn ${kind} grow`,
      type: "button",
      text,
      title,
      disabled: view.busy || !product,
      on: { click: () => act.startJob("page") },
    });
    const unregistered = !row?.registered;
    const actions = row?.registered
      ? [
        h("button", { class: "btn primary grow", type: "button", text: "アプリで開く", on: { click: () => openInApp(act, product.boothId, "item") } }),
        send("secondary", "商品情報を更新"),
      ]
      : [send("primary", row ? `${shared.APP_NAME} に登録` : `${shared.APP_NAME} に送る`, "公開情報を補完して自動分類します")];
    return h("section", { class: "card" },
      h("span", { class: "label", text: "開いている商品" }),
      h("span", { class: "title", text: product?.title || "商品ページ" }),
      row ? h("div", { class: "wrap" }, ui.statusMarks(row, companion)) : null,
      extra || null,
      h("div", { class: "row actions" }, actions),
      unregistered && product ? h("p", { class: "note", text: "公開情報を補完して自動分類します。" }) : null,
      Array.isArray(view.products) && !product ? h("p", { class: "note", text: "このページから商品を見つけられませんでした。" }) : null,
      act.message(),
    );
  }

  function localFileRows(view, act, activeIntents, routeOn) {
    const detail = view.detail;
    const product = view.products?.[0];
    if (!detail || !product || detail.boothId !== String(product.boothId)) return [];
    const list = Array.isArray(detail.localFiles) ? detail.localFiles : [];
    if (list.length === 0) return [];
    const downloadFiles = Array.isArray(detail.downloadFiles) ? detail.downloadFiles : [];
    return list.map((file) => {
      if (file.exists === false) {
        const matched = matchDownloadFile(downloadFiles, file);
        const sub = [file.variation, file.isDir ? "フォルダ" : shared.formatBytes(file.size), "保存記録あり（実体なし）"].filter(Boolean).join("・");
        const notes = [h("span", { class: "file-sub-note warn", text: "ローカルにファイルが見当たりません" })];
        let redownloadBtn = null;
        if (matched?.placeholderName) {
          notes.push(h("span", { class: "file-sub-note", text: "ファイル名が未確認です（購入ライブラリの再読み込みで確認できます）" }));
        }
        if (matched && !matched.ambiguous && matched.downloadableId && matched.supported) {
          if (routeOn) {
            const dlId = String(matched.downloadableId);
            const busy = Boolean(view.busyDownloads?.has(dlId));
            const started = Boolean(view.startedDownloads?.has(dlId) || activeIntents.has(dlId));
            redownloadBtn = h("button", {
              class: "btn secondary small",
              type: "button",
              text: busy ? "取得を始めています…" : started ? "取得中" : "再取得",
              "data-action": "redownload-recorded",
              disabled: busy || started,
              on: {
                click: () => startRecordedDownload(act, {
                  boothId: detail.boothId,
                  downloadableId: dlId,
                  variation: matched.variation || file.variation || "",
                  filename: matched.filename || file.filename || "",
                  title: product.title || "",
                }),
              },
            });
          } else {
            notes.push(h("span", { class: "file-sub-note", text: "自動整理をオンにすると再取得できます" }));
          }
        } else if (matched && (matched.ambiguous || !matched.downloadableId)) {
          notes.push(h("span", { class: "file-sub-note", text: "購入ライブラリを再読み込みして確認してください" }));
        } else if (matched && !matched.supported && !matched.placeholderName) {
          notes.push(h("span", { class: "file-sub-note", text: "自動整理の対象外形式です" }));
        }
        return h("div", { class: "item local-file-row", "data-local-file": file.fileId, "data-missing": "true" },
          h("div", { class: "file" },
            h("b", { text: file.filename, title: file.filename }),
            sub ? h("span", { text: sub }) : null,
            ...notes,
          ),
          redownloadBtn ? h("div", { class: "file-actions" }, redownloadBtn) : null,
        );
      }
      const revealKey = `reveal:${file.fileId}`;
      const unityKey = `unity:${file.fileId}`;
      const openingReveal = Boolean(view.openingFileId && view.openingFileId === revealKey);
      const openingUnity = Boolean(view.openingFileId && view.openingFileId === unityKey);
      const sub = [file.variation, file.isDir ? "フォルダ" : shared.formatBytes(file.size)].filter(Boolean).join("・");
      return h("div", { class: "item local-file-row", "data-local-file": file.fileId },
        h("div", { class: "file" },
          h("b", { text: file.filename, title: file.filename }),
          sub ? h("span", { text: sub }) : null,
        ),
        h("div", { class: "file-actions" },
          h("button", {
            class: "btn secondary small",
            type: "button",
            text: openingReveal ? "開いています…" : "保存先を開く",
            "data-action": "reveal-file",
            disabled: openingReveal || openingUnity,
            on: { click: () => openFile(act, detail.boothId, file.fileId, "reveal") },
          }),
          file.canUnityOpen
            ? h("button", {
              class: "btn secondary small",
              type: "button",
              text: openingUnity ? "開いています…" : "Unity で開く",
              "data-action": "unity-open-file",
              disabled: openingReveal || openingUnity,
              on: { click: () => openFile(act, detail.boothId, file.fileId, "unity") },
            })
            : null,
        ),
      );
    });
  }

  function fileGroup(view, sectionKey, title, rows, { extra = null, listClass, listAttrs = {}, secClass = "sec" }) {
    const listNode = h("div", { class: listClass, ...listAttrs }, rows);
    if (rows.length <= FOLD_THRESHOLD) {
      return [h("span", { class: secClass, text: title }), listNode, extra];
    }
    const foldKey = `${view.pageKey || view.tab?.url || view.detail?.boothId || ""}:${sectionKey}`;
    const foldClass = secClass.includes("local-files-sec") ? "files-fold local-files-sec" : "files-fold";
    const details = h("details", { class: foldClass, open: openFolds.get(foldKey) === true, "data-files-fold": sectionKey },
      h("summary", { class: "sec num" }, title + " ", h("span", { class: "note", text: `${rows.length} 件` })),
      listNode,
      extra,
    );
    details.addEventListener("toggle", () => rememberFold(foldKey, details.open));
    return [details];
  }

  function filesCard(view, act, routeHint) {
    const files = pageFiles(view.products);
    const routeOn = view.stored.routeDownloads === true;
    const activeIntents = new Set((view.stored.downloadIntents || []).map((row) => String(row.file?.downloadableId || "")));
    const localRows = localFileRows(view, act, activeIntents, routeOn);
    if (files.length === 0 && localRows.length === 0) return null;
    const detailDownloads = Array.isArray(view.detail?.downloadFiles) ? view.detail.downloadFiles : [];
    const rows = files.map(({ product, file }) => {
      const id = String(file.downloadableId);
      const saved = companion.saved(view.statuses.get(String(product.boothId)), file.downloadableId);
      const detailMatch = view.detail && view.detail.boothId === String(product.boothId)
        ? detailDownloads.find((df) => String(df.downloadableId || "") === id)
        : null;
      const missingLocal = saved && detailMatch?.exists === false;
      const busy = Boolean(view.busyDownloads?.has(id));
      const started = Boolean(view.startedDownloads?.has(id) || activeIntents.has(id));
      const opening = Boolean(view.openingFileId && view.openingFileId === id);
      const sub = [
        file.variation,
        shared.formatBytes(file.size),
        missingLocal ? "保存記録あり（実体なし）" : saved ? "保存記録あり" : "",
      ].filter(Boolean).join("・");
      let action = null;
      // 保存記録があっても実体がない場合は「再取得」とし、手元を開く操作と区別する。
      if (missingLocal) {
        if (routeOn) {
          action = h("button", {
            class: "btn secondary small",
            type: "button",
            text: busy ? "取得を始めています…" : started ? "取得中" : "再取得",
            "data-action": "redownload-recorded",
            disabled: busy || started,
            on: {
              click: () => startRecordedDownload(act, {
                boothId: product.boothId,
                downloadableId: id,
                variation: file.variation || "",
                filename: file.filename || "",
                title: product.title || "",
              }),
            },
          });
        }
      } else if (saved) {
        // 保存記録のあるファイルは、取得の代わりにアプリのその商品を開ける。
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
                result?.ok ? "ブラウザでダウンロードを開始しました。完了するとアプリへ通知します。" : result?.error || "取得を開始できません",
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
          missingLocal ? h("span", { class: "file-sub-note warn", text: "ローカルにファイルが見当たりません" }) : null,
        ),
        action,
      );
    });
    const parts = [];
    if (rows.length > 0) {
      parts.push(...fileGroup(view, "page", "このページのファイル", rows, {
        listClass: "list files",
        extra: routeOn ? null : h("p", { class: "note", text: routeHint }),
      }));
    }
    if (localRows.length > 0) {
      parts.push(...fileGroup(view, "local", "保存済みのファイル", localRows, {
        secClass: rows.length > 0 ? "sec local-files-sec" : "sec",
        listClass: "list files local-files",
        listAttrs: { "data-section": "local-files" },
      }));
    }
    if (act.fileMessage) parts.push(act.fileMessage());
    return h("section", { class: "card", "data-card": "files" }, parts);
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
      h("p", { class: "note", text: "BOOTH のログイン状態で商品を読み、同じ PC のアプリへ送ります。購入履歴には注文番号・日時・金額（BOOST 含む）も含まれます。" }),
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
      h("p", { class: "note", text: "注文番号・日時・商品・金額（BOOST 含む）を同じ PC のアプリに送ります。履歴の読み込みには BOOTH のログイン状態を使います。" }),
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
      h("p", { class: "note", text: view.stored.autoPurchase === true
        ? "購入完了ページは自動で登録します。届いていないときは、ここから送れます。"
        : `このページの商品と注文番号を同じ PC の ${shared.APP_NAME} に送ります。` }),
      h("button", { class: "btn primary block", type: "button", text: "この購入を登録", disabled: view.busy, on: { click: () => manualAction(act, "manual-checkout", view.tab?.id) } }),
      act.message(),
    );
  }

  function otherCard(view, act) {
    const booth = view.kind === "booth";
    return h("section", { class: "card" },
      h("span", { class: "title", text: booth ? "BOOTH" : "購入ライブラリ・履歴の取り込み" }),
      h("p", { class: "note", text: `BOOTH のログイン状態で商品を読み、同じ PC の ${shared.APP_NAME} へ送ります。購入履歴には注文番号・日時・金額（BOOST 含む）も含まれます。` }),
      lastImport(view, ["library", "library-new", "purchases", "purchases-full"]),
      h("button", { class: "btn primary block", type: "button", text: "新しい購入を送る", disabled: view.busy, on: { click: () => act.startJob("library-new") } }),
      h("div", { class: "row" },
        h("button", { class: "btn secondary grow", type: "button", text: "すべて読み込む", disabled: view.busy, on: { click: () => act.startJob("library") } }),
        h("button", { class: "btn secondary grow", type: "button", text: "購入履歴を読み込む", disabled: view.busy, on: { click: () => act.startJob("purchases") } }),
      ),
      h("button", { class: "btn secondary block", type: "button", text: "購入ライブラリを開く", on: { click: () => act.openUrl(shared.LIBRARY_URL) } }),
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
