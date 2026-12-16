// 長い読み込み（ライブラリ全取得、新しい購入、購入履歴）の手順。offscreen 文書で動き、Node のテストからも読む。
// BOOTH へは 1 件ずつ、設定した間隔で読む。並列にしない。429 / 503 は Retry-After を尊重して 1 回だけ再試行する。
// ログインを使うのはライブラリ（購入・ギフト・無料ダウンロード）と購入履歴・注文詳細のページだけ。説明の補完は Cookie を送らない。
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.VrcLibManWalker = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const LOGIN_NOTICE = "BOOTH のログインが切れているようです。BOOTH にログインしてから、もう一度読み込んでください";
  const LIST_UNREADABLE = "購入履歴の一覧を読めませんでした。時間を空けてもう一度お試しください";
  const DETAIL_UNREADABLE = "注文の詳細を読めませんでした。BOOTH のページの形が変わった可能性があります";
  const MAX_CONSECUTIVE_DETAIL_SKIPS = 3;
  const MAX_PAGE = 200;
  const TRUNCATED_NOTICE = "一覧が 200 ページを超えていたため、200 ページ目までで止めました。それより古いものは読んでいません";
  const PURCHASES_TRUNCATED_NOTICE = "購入履歴が 200 ページを超えていたため、200 ページ目までで止めました。それより古い注文は読んでいません";

  function stop(message) {
    const error = new Error(message);
    error.stopping = true;
    return error;
  }

  function cancelled() {
    const error = new Error("中止しました");
    error.cancelled = true;
    return error;
  }

  function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
  }

  function ordersPath(href) {
    try {
      const url = new URL(href);
      if (url.protocol !== "https:" || url.hostname !== "accounts.booth.pm" || url.username || url.password || url.port) return null;
      const path = url.pathname.replace(/\/+$/, "");
      if (path === "/orders") return { list: true };
      const id = /^\/orders\/(\d{4,12})$/.exec(path)?.[1];
      return id ? { detail: id } : null;
    } catch {
      return null;
    }
  }

  function libraryPage(href) {
    try {
      const url = new URL(href);
      return url.protocol === "https:" && url.hostname === "accounts.booth.pm" && /^\/library(\/gifts|\/free_downloads)?\/?$/.test(url.pathname);
    } catch {
      return false;
    }
  }

  function landedMatchesSectionPage(landed, sectionUrl, expectedPage) {
    try {
      const actual = new URL(landed);
      const expected = new URL(sectionUrl);
      if (actual.pathname.replace(/\/+$/, "") !== expected.pathname.replace(/\/+$/, "")) {
        return false;
      }
      const rawPage = actual.searchParams.get("page");
      const actualPage = rawPage === null ? 1 : Number(rawPage);
      return Number.isInteger(actualPage) && actualPage === expectedPage;
    } catch {
      return false;
    }
  }

  /**
   * deps: { fetch, DOMParser, extract, purchases, policy, shared, intervalMs, progress(info), isCancelled(),
   *         sleep?(ms), now?(), app?(path, body) }
   */
  function createWalker(deps) {
    const { extract, purchases, policy, shared } = deps;
    const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const clock = deps.now || (() => Date.now());
    const pace = policy.createPacer(policy.normalizeIntervalMs(deps.intervalMs), clock, sleep);
    const progress = (info) => {
      try {
        deps.progress(info);
      } catch {
        // 進み具合を書けなくても読み込みは続ける。
      }
    };

    function checkCancel() {
      if (deps.isCancelled()) throw cancelled();
    }

    async function waitInSteps(ms) {
      const end = clock() + ms;
      while (clock() < end) {
        checkCancel();
        await sleep(Math.min(1000, end - clock()));
      }
    }

    async function boothFetch(url, options) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        checkCancel();
        await pace();
        checkCancel();
        const response = await deps.fetch(url, options);
        if (!policy.isThrottled(response.status)) return response;
        if (attempt === 1) throw stop("BOOTH のアクセス制限が続いているため、ここまでで止めました");
        const requested = policy.retryAfterMs(response.headers && response.headers.get ? response.headers.get("retry-after") : null);
        const waitMs = requested ?? policy.DEFAULT_RETRY_MS;
        if (waitMs > policy.MAX_RETRY_MS) {
          throw stop("BOOTH から長い待機時間を指定されたため、再試行せずここまでで止めました");
        }
        progress({ line: `BOOTH のアクセス制限を受けたため ${Math.ceil(waitMs / 1000)} 秒待って一度だけ再試行します` });
        await waitInSteps(waitMs);
      }
      throw stop("BOOTH から応答が得られず、ここまでで止めました");
    }

    function parse(html, href) {
      const doc = new deps.DOMParser().parseFromString(extract.quietHtml(html), "text/html");
      return doc;
    }

    // ログイン画面へ移ったら、そこで止める。fetch はリダイレクトを追うので、着いた URL を見る。
    function landedOn(response, requested) {
      return response.url || requested;
    }

    async function readLibrarySection(section, knownIds, collected) {
      let lastPage = 1;
      for (let page = 1; page <= lastPage; page += 1) {
        const url = extract.libraryPageUrl(section.url, page);
        progress({
          line: page === 1 ? `${section.label} 1 ページ目` : `${section.label} ${page} / ${lastPage} ページ`,
          current: page,
          total: page === 1 ? 0 : lastPage,
          count: collected.products.length,
        });
        const response = await boothFetch(url, { credentials: "include" });
        const landed = landedOn(response, url);
        if (!libraryPage(landed)) throw stop(LOGIN_NOTICE);
        if (!response.ok) throw stop(`${section.label}の ${page} ページ目を読めませんでした（エラー ${response.status}）`);
        if (!landedMatchesSectionPage(landed, section.url, page)) {
          collected.incompleteGap = true;
          return;
        }
        const doc = parse(await response.text(), landed);
        const found = extract.extractPage(doc, landed);
        collected.pages += 1;
        if (typeof extract.libraryHasMorePages === "function" && extract.libraryHasMorePages(doc, landed)) {
          collected.incompleteGap = true;
        }
        // 前後数ページだけを並べるページ送りもあるので、2 ページ目以降でも最後のページを読み直す。
        const info = extract.libraryLastPageInfo
          ? extract.libraryLastPageInfo(doc, landed)
          : { lastPage: extract.libraryLastPage(doc, landed), truncated: false };
        const rawPageLast = Math.max(1, Number(info.lastPage) || 1);
        if (info.truncated || rawPageLast > MAX_PAGE) {
          collected.truncated = true;
          collected.incompleteGap = true;
        }
        const pageLast = Math.min(MAX_PAGE, rawPageLast);
        if (page === 1) {
          lastPage = pageLast;
        } else {
          lastPage = Math.max(lastPage, pageLast);
        }
        if (found.length === 0) {
          if (page === 1 && pageLast >= 2) {
            collected.incompleteGap = true;
            continue;
          }
          if (page >= 2) {
            collected.incompleteGap = true;
          }
          return;
        }
        for (const item of found) {
          const id = item && item.boothId != null ? String(item.boothId).trim() : "";
          if (!/^\d{4,12}$/.test(id)) {
            collected.incompleteGap = true;
          }
        }
        const taken = extract.takeUntilKnown(found, knownIds);
        collected.products = extract.dedupeProducts(collected.products.concat(taken.products));
        if (taken.stopped) {
          collected.stopped = true;
          return;
        }
      }
    }

    // knownIds があれば、各一覧で登録済みの商品に出会うまで読む（新しい購入だけ）。
    async function walkLibrary({ knownIds = null } = {}) {
      const collected = { products: [], pages: 0, stopped: false, truncated: false, incompleteGap: false };
      try {
        for (const section of shared.LIBRARY_SECTIONS) {
          await readLibrarySection(section, knownIds, collected);
        }
        // 3 つの一覧を最後まで読めたときだけ、ファイル一覧の比較に使える。200 ページで切ったときは最後まで読めていない。
        if (collected.truncated) {
          return { ...collected, complete: false, notice: TRUNCATED_NOTICE };
        }
        return { ...collected, complete: !knownIds && !collected.incompleteGap };
      } catch (error) {
        return {
          ...collected,
          complete: false,
          cancelled: Boolean(error.cancelled),
          error: error.cancelled ? "" : messageOf(error),
        };
      }
    }

    function needsDetail(product) {
      return (product.descriptionSnippet || "").length < 200 || !product.shop;
    }

    // BOOTH のカテゴリとタグは、商品ページの HTML では空の欄として返り、ページのスクリプトが埋める。
    // Cookie なしで取れるのは公開の JSON だけなので、カテゴリが無い商品は JSON も読む（年齢制限の商品は読まない）。
    function needsCategory(product) {
      return product.isAdult !== true && !product.category;
    }

    // 説明が短い商品は公開ページを、カテゴリが無い商品は公開の JSON を、Cookie なしで 1 件ずつ読む。
    // 公開ページが 401 / 403 のあとは JSON に切り替えない。
    async function enrich(products) {
      const targets = products.filter((product) => needsDetail(product) || needsCategory(product));
      for (let index = 0; index < targets.length; index += 1) {
        const product = targets[index];
        progress({ line: `商品の説明とカテゴリを確認 ${index + 1} / ${targets.length} 件`, current: index + 1, total: targets.length, count: products.length });
        let htmlStatus = 0;
        let jsonStatus = 0;
        if (needsDetail(product)) {
          try {
            const response = await boothFetch(product.url, { credentials: "omit" });
            htmlStatus = response.status;
            if (response.ok) {
              const doc = parse(await response.text(), product.url);
              const parsed = extract.extractPage(doc, product.url);
              extract.mergeDetail(product, parsed[0]);
            }
          } catch (error) {
            if (error.stopping || error.cancelled) throw error;
          }
        }
        if (!policy.canUseJsonFallback(htmlStatus)) continue;
        if (needsDetail(product) || needsCategory(product)) {
          try {
            const response = await boothFetch(`https://booth.pm/ja/items/${product.boothId}.json`, {
              credentials: "omit",
              headers: { Accept: "application/json" },
            });
            jsonStatus = response.status;
            if (response.ok) extract.mergeDetail(product, extract.detailFromItemJson(await response.json(), product.boothId));
          } catch (error) {
            if (error.stopping || error.cancelled) throw error;
          }
        }
        extract.noteIfUnpublished(product, htmlStatus, jsonStatus);
      }
    }

    async function readOrdersPage(url, expect) {
      const response = await boothFetch(url, { credentials: "include" });
      const landed = landedOn(response, url);
      const path = ordersPath(landed);
      const fits = expect.list ? path && path.list : path && path.detail === expect.detail;
      if (!fits) throw stop(LOGIN_NOTICE);
      if (!response.ok) throw stop(`購入履歴を読めませんでした（エラー ${response.status}）`);
      return { landed, doc: parse(await response.text(), landed) };
    }

    // 購入履歴：一覧を新しい順に 1 ページずつ読み、アプリに保存する。一度最後まで読んだあとは、
    // 新しい注文の無いページで一覧を止める。続けて、アプリが詳細を持っていない注文を 1 件ずつ読む。
    // forceFull は「最初から読み直す」。前回最後まで読んだかどうかに関わらず、一覧を最後のページまで読む。
    async function walkPurchases({ complete = false, forceFull = false } = {}) {
      const report = { pages: 0, added: 0, removed: 0, details: 0, skippedDetails: 0, listComplete: false, truncated: false, notice: "", cancelled: false };
      const stopEarly = complete && !forceFull;
      const walkId = `ext-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        let lastPage = 1;
        for (let page = 1; page <= lastPage; page += 1) {
          progress({
            line: `購入履歴 ${page} / ${lastPage} ページ（新しい注文 ${report.added} 件）`,
            current: page,
            total: page === 1 ? 0 : lastPage,
            count: report.added,
          });
          const url = page === 1 ? shared.ORDERS_URL : `${shared.ORDERS_URL}?page=${page}`;
          const { landed, doc } = await readOrdersPage(url, { list: true });
          const listed = purchases.orderList(doc, landed);
          checkCancel();
          if (listed.orders.length === 0 && listed.hasContainer === false) {
            throw stop(LIST_UNREADABLE);
          }
          const applied = await deps.app("/purchases/list", { href: landed, orders: listed.orders, walkId });
          report.pages += 1;
          report.added += Number(applied.added) || 0;
          report.removed += Number(applied.removed) || 0;
          lastPage = Math.min(MAX_PAGE, Math.max(lastPage, Number(listed.lastPage) || 1));
          if (listed.truncated || Number(listed.lastPage) > MAX_PAGE) report.truncated = true;
          if (listed.orders.length === 0 || page >= lastPage || (stopEarly && !applied.news)) {
            // 200 ページの上限で読み残したときだけ、最後まで読んだ印を付けない。
            report.listComplete = !(report.truncated && page >= MAX_PAGE);
            break;
          }
        }
        const pending = await deps.app("/purchases/pending", { walkId });
        const ids = (Array.isArray(pending.ids) ? pending.ids : []).filter((id) => /^\d{4,12}$/.test(String(id)));
        let consecutiveSkips = 0;
        for (let index = 0; index < ids.length; index += 1) {
          const id = String(ids[index]);
          progress({ line: `注文の詳細 ${index + 1} / ${ids.length}`, current: index + 1, total: ids.length, count: report.details });
          const { landed, doc } = await readOrdersPage(`${shared.ORDERS_URL}/${id}`, { detail: id });
          const detail = purchases.orderDetail(doc, landed);
          // 読めない注文が 1 件あっても、残りの注文は読み続ける（ログイン切れ・429 / 503・通信の失敗は上で止まる）。
          // ただし 3 件続けて読めないときはページの形が変わった可能性が高いため止める。
          if (!detail || detail.orderId !== id) {
            report.skippedDetails += 1;
            consecutiveSkips += 1;
            if (consecutiveSkips >= MAX_CONSECUTIVE_DETAIL_SKIPS) throw stop(DETAIL_UNREADABLE);
            continue;
          }
          consecutiveSkips = 0;
          checkCancel();
          const applied = await deps.app("/purchases/detail", { href: landed, detail });
          report.details += 1;
          if (applied.removed) report.removed += 1;
        }
      } catch (error) {
        if (error.cancelled) report.cancelled = true;
        else report.notice = messageOf(error);
      }
      const notes = [report.notice];
      if (report.truncated) notes.push(PURCHASES_TRUNCATED_NOTICE);
      if (report.skippedDetails > 0) {
        if (report.notice === DETAIL_UNREADABLE) {
          notes[0] = `${DETAIL_UNREADABLE}（${report.skippedDetails} 件続けて読めなかったため止めました）`;
        } else {
          notes.push(`${DETAIL_UNREADABLE}（${report.skippedDetails} 件。ほかの注文は読み続けました）`);
        }
      }
      report.notice = notes.filter(Boolean).join("。");
      if (report.listComplete || report.pages > 0 || report.details > 0) {
        try {
          await deps.app("/purchases/finish", { listComplete: report.listComplete, walkId });
        } catch {
          // 完了印を書けなくても、読んだ注文は保存済み。次は最初から一覧を読む。
        }
      }
      return report;
    }

    // 購入完了ページを見たあと、その注文の詳細を 1 回だけ読む。
    async function readOrderDetail(orderId) {
      const id = String(orderId || "");
      if (!/^\d{4,12}$/.test(id)) return null;
      const { landed, doc } = await readOrdersPage(`${shared.ORDERS_URL}/${id}`, { detail: id });
      const detail = purchases.orderDetail(doc, landed);
      return detail && detail.orderId === id ? { href: landed, detail } : null;
    }

    return { walkLibrary, enrich, walkPurchases, readOrderDetail, needsDetail };
  }

  function summaryLine(kind, result, report) {
    if (kind === "purchases" || kind === "purchases-full") {
      const base = `購入履歴 ${result.pages} ページ、新しい注文 ${result.added} 件、詳細 ${result.details} 件`;
      if (result.cancelled) return `中止しました。${base}を保存しました`;
      return result.notice ? `${base}。${result.notice}` : base;
    }
    return report || "";
  }

  return { createWalker, summaryLine, LOGIN_NOTICE, DETAIL_UNREADABLE, TRUNCATED_NOTICE, PURCHASES_TRUNCATED_NOTICE, ordersPath, libraryPage };
});
