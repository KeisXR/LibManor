import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

test("setup, import and version flows with synthetic local data", async (t) => {
  const { window } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  window.location = new URL("http://127.0.0.1:1420/");
  // 未保存の確認で取り消したとき、App は history.replaceState で hash を戻す（src/leaveGuard.ts）。
  window.history = { replaceState: (_state, _title, url) => { if (url) window.location.hash = url; } };
  window.confirm = () => true;
  for (const name of [
    "window",
    "document",
    "location",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "Event",
    "CustomEvent",
    "EventTarget",
  ]) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: window[name],
    });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  let root;
  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    await server.ssrLoadModule("/package.json");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    const { extensionVersionMessage } =
      await server.ssrLoadModule("/src/versions.ts");
    const wait = async (check) => {
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await act(delay);
      }
      assert.fail(
        `DOM did not settle: ${document.body.textContent.slice(0, 600)}`,
      );
    };
    const text = () => document.body.textContent;
    const button = (name, scope = document) =>
      [...scope.querySelectorAll("button")].find(
        (node) => node.textContent === name,
      );
    const typeInto = async (node, value) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(node, value);
        const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
        const onChange = propsKey ? node[propsKey].onChange : null;
        if (onChange) onChange({ target: node, currentTarget: node });
        else node.dispatchEvent(new window.Event("input", { bubbles: true }));
        await delay();
      });
    };
    const click = async (node) => {
      assert.ok(node, "click target exists");
      assert.ok(!node.disabled, "click target is enabled");
      await act(async () => {
        if (node.type === "radio") node.checked = true;
        node.dispatchEvent(new window.Event("click", { bubbles: true }));
        await delay();
      });
    };
    const radio = (name, scope = document) =>
      [...scope.querySelectorAll("label")]
        .find((label) => label.textContent.includes(name))
        ?.querySelector('input[type="radio"]');
    // 読み込み方は「変更」で開く選ぶ画面で、表の列を選び、確かめる画面の最後のボタンで保存する。
    const chooseImportMethod = async (scope, name, action) => {
      await click(button("変更", scope) ?? button("読み込み方を選ぶ", scope));
      await wait(() => document.querySelector(".import-wizard"));
      await click(radio(name, document.querySelector(".import-wizard")));
      await click(button("次へ", document.querySelector(".import-wizard")));
      await click(button(action, document.querySelector(".import-wizard")));
      await wait(() => !document.querySelector(".import-wizard"));
    };
    const route = async (hash) =>
      act(async () => {
        location.hash = hash;
        window.dispatchEvent(new window.Event("hashchange"));
        await delay();
      });
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(App)));
    await wait(() => button("1 の準備へ進む", document.querySelector(".setup-screen")));
    await click(button("1 の準備へ進む", document.querySelector(".setup-screen")));
    await wait(() => button("読み込み方を選ぶ", document.querySelector(".setup-screen")));

    await t.test(
      "import choices persist without exposing browser-only pairing",
      async () => {
        const setup = () => document.querySelector(".setup-screen");
        const wizard = () => document.querySelector(".import-wizard");
        // 初回セットアップは保存値の既定（拡張）を選んだ状態で見せず、本人が選ぶまで進めない。
        await wait(() => !button("読み込み方を選ぶ", setup()).disabled);
        assert.match(setup().textContent, /まだ選んでいません/);
        assert.ok(button("次へ", setup()).disabled, "next waits for a choice");
        // 選ぶ画面は ✓ / × の表で比べる。初回は「拡張機能」を先頭かつ初期選択にして開き、確定は利用者が行う。
        await click(button("読み込み方を選ぶ", setup()));
        await wait(() => wizard());
        assert.deepEqual(
          [...wizard().querySelectorAll(".import-compare-choice strong")].map((el) => el.textContent),
          ["拡張機能", "内蔵ブラウザ", "両方"],
        );
        assert.equal(wizard().querySelector(".import-compare-choice .badge").textContent, "推奨");
        assert.equal(radio("拡張機能", wizard()).checked, true, "extension is preselected on initial setup");
        assert.equal(button("次へ", wizard()).disabled, false, "user can proceed to confirm the preselected extension");
        assert.match(setup().textContent, /アプリ本体に BOOTH のログイン状態を保存しません/);
        assert.match(wizard().textContent, /保存時に確認が出る場合あり/);
        assert.ok(wizard().querySelector(".import-mark.yes") && wizard().querySelector(".import-mark.no"), "the table shows what each method can and cannot do");
        assert.equal(wizard().querySelector(".import-mark.no").getAttribute("aria-label"), "できない", "the marks are announced, not only drawn");
        assert.match(wizard().querySelector("tr.is-emphasis").textContent, /ログイン状態をアプリに保存しない/, "the login row is emphasized");
        assert.ok(!wizard().textContent.includes("開いた商品ページ"));
        // 内蔵ブラウザは、確かめる画面に保存するものと注意を出す。キャンセルは選んだことにしない。
        await click(radio("内蔵ブラウザ", wizard()));
        await click(button("次へ", wizard()));
        assert.match(wizard().textContent, /内蔵ブラウザにする前に/);
        assert.match(wizard().textContent, /保存するもの/);
        assert.match(wizard().textContent, /アカウントが制限・停止される可能性があります/);
        assert.match(wizard().querySelector(".import-wizard-notes.is-warn").textContent, /アカウントの安全を保証できません/);
        await click(button("キャンセル", wizard()));
        await wait(() => !wizard());
        assert.equal((await api.integrationStatus()).mode, "extension");
        assert.ok(button("次へ", setup()).disabled, "a cancelled choice is not a choice");
        // 「戻る」で表に戻っても、選んだ列は残る。保存は最後のボタンだけ。
        await click(button("読み込み方を選ぶ", setup()));
        await wait(() => wizard());
        await click(radio("内蔵ブラウザ", wizard()));
        await click(button("次へ", wizard()));
        await click(button("戻る", wizard()));
        assert.ok(radio("内蔵ブラウザ", wizard()).checked);
        assert.equal((await api.integrationStatus()).mode, "extension");
        await click(button("次へ", wizard()));
        await click(button("内蔵ブラウザにする", wizard()));
        await wait(() => !wizard());
        await wait(() => !setup().textContent.includes("ペアリングコード"));
        assert.doesNotMatch(setup().textContent, /Chrome Web Store/);
        assert.equal((await api.integrationStatus()).mode, "browser");
        assert.ok((await api.settings()).builtinBrowser);
        assert.equal(document.querySelector('.setup-screen a[href="#/import"]'), null, "no duplicate import link next to 次へ in setup");
        assert.match(setup().textContent, /セットアップが終わるとインポート画面が開き/);
        assert.equal(setup().querySelector(".import-current strong").textContent, "内蔵ブラウザ");
        // 今の読み込み方は選び直しても次へ進めない。内蔵ブラウザが有効なら、両方へは確認なしで拡張の手順だけを出す。
        await click(button("変更", setup()));
        await wait(() => wizard());
        assert.ok(radio("内蔵ブラウザ", wizard()).checked);
        assert.ok(button("次へ", wizard()).disabled, "the current method is not a change");
        await click(radio("両方", wizard()));
        await click(button("次へ", wizard()));
        assert.match(wizard().textContent, /このあとすること/);
        assert.doesNotMatch(wizard().textContent, /保存するもの/, "the built-in browser is already on");
        assert.match(wizard().querySelector(".import-wizard-notes.is-warn").textContent, /拡張機能も.*ブラウザの BOOTH のログインを使う/);
        await click(button("両方使う", wizard()));
        await wait(() => setup().textContent.includes("ペアリングコード"));
        assert.equal((await api.integrationStatus()).mode, "both");
        await click(button("変更", setup()));
        await wait(() => wizard());
        await click(radio("拡張機能", wizard()));
        await click(button("次へ", wizard()));
        assert.match(wizard().textContent, /内蔵ブラウザを閉じます/);
        await click(button("拡張機能にする", wizard()));
        await wait(() => !wizard());
        assert.ok(!(await api.settings()).builtinBrowser);
        await wait(() => document.querySelector(".setup-screen .connection-state"));
        assert.match(document.querySelector(".setup-screen .connection-state .state-chip").textContent, /^(受信済み|受信待ち|受信できません)$/);
        await click(button("次へ", document.querySelector(".setup-screen")));
        // 2 / 4: ダウンロードしたファイルの置き場所。自動整理を選ぶまで「次へ」は押せず、「あとで設定する」は何も変えずに進む。
        const screen = () => document.querySelector(".setup-screen");
        await wait(() => screen()?.textContent.includes("ダウンロードしたファイルの保存先"));
        assert.ok(button("次へ", screen()).disabled, "next waits for an organizing choice");
        const routedBefore = (await api.settings()).routeDownloads;
        const originalSettings = api.settings;
        api.settings = async () => ({ ...await originalSettings(), windowsAvScanSupported: true });
        await click(button("あとで設定する", screen()));
        assert.equal((await api.settings()).routeDownloads, routedBefore, "skipping changes nothing");
        // 3 / 4: セキュリティ。戻るだけでは保存しない。
        await wait(() => screen()?.querySelector(".import-confirmation"));
        const avToggle = () => screen()?.querySelector('.setup-av input[role="switch"]');
        const toggleAv = () => act(async () => {
          const input = avToggle();
          const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
          input[props].onChange({ currentTarget: { checked: !input.checked } });
        });
        assert.equal(avToggle().checked, false);
        await toggleAv();
        assert.equal(avToggle().checked, true);
        assert.equal((await api.settings()).windowsAvScan, false);
        await click(button("厳格", screen()));
        assert.equal((await api.settings()).importConfirmation, "standard");
        await click(button("戻る", screen()));
        await wait(() => screen()?.textContent.includes("ダウンロードしたファイルの保存先"));
        await wait(() => screen().querySelector('input[aria-label="ライブラリのフォルダ"]').value !== "");
        await click(button("ライブラリへ自動整理する", screen()));
        await click(button("次へ", screen()));
        await wait(() => screen()?.querySelector(".import-confirmation"));
        assert.equal(screen().querySelector('input[type="range"]').getAttribute("aria-valuetext"), "標準");
        await click(button("厳格", screen()));
        assert.match(screen().textContent, /Microsoft Defender.*サンプル提出/);
        assert.equal(avToggle().checked, false);
        await click(button("次へ", screen()));
        await wait(() => screen()?.textContent.includes("終了と起動の設定"));
        assert.equal((await api.settings()).importConfirmation, "strict");
        assert.equal((await api.settings()).windowsAvScan, false);
        await click(button("戻る", screen()));
        await wait(avToggle);
        await toggleAv();
        assert.equal((await api.settings()).windowsAvScan, false);
        await click(button("次へ", screen()));
        await wait(() => screen()?.textContent.includes("終了と起動の設定"));
        assert.equal((await api.settings()).windowsAvScan, true);
        assert.equal((await api.settings()).importConfirmation, "strict");
        api.settings = async () => ({ ...await originalSettings(), windowsAvScanSupported: false });
        await click(button("戻る", screen()));
        await wait(() => screen()?.querySelector(".import-confirmation"));
        assert.equal(avToggle(), null);
        assert.doesNotMatch(screen().textContent, /AMSI|サンプル提出/);
        await click(button("次へ", screen()));
        await wait(() => screen()?.textContent.includes("終了と起動の設定"));
        api.settings = originalSettings;
        await api.updateSettings({ windowsAvScan: false, importConfirmation: "standard" });
        assert.equal((await api.settings()).routeDownloads, true, "the chosen organizing is saved");
        await click(button("あとで設定する", screen()));
        await wait(() => !document.querySelector(".setup-screen"));
        // 終えたら、未分類が残っているので分類の節へ移り、その旨を伝える。
        await wait(() => location.hash === "#/import" && text().includes("未分類の商品が"));
      },
    );

    await t.test(
      "import follows the primary flow; destructive reclassification requires confirmation and can stop",
      async () => {
        await route("#/import");
        await wait(() => text().includes("最後の受信:"));
        assert.deepEqual(
          [...document.querySelectorAll("main .import-card h2")].map((h) => h.textContent),
          ["BOOTH からの取得", "PC のファイルを紐づける"],
        );
        assert.deepEqual(
          [
            ...document.querySelectorAll("main .settings-section > header h2"),
          ].map((h) => h.textContent),
          ["商品の管理", "詳細・メンテナンス"],
        );
        assert.ok(text().includes("持っているアセットの更新を確認"));
        await click(button("管理・詳細"));
        const drop = document.querySelector(".drop");
        assert.ok(drop.closest("details"));
        assert.ok(!drop.closest("details").hasAttribute("open"));
        let forcedCalls = 0;
        let finish;
        api.extractProducts = (target) => {
          assert.equal(target, "all");
          forcedCalls++;
          return new Promise((resolve) => {
            finish = resolve;
          });
        };
        window.confirm = () => false;
        await click(button("すべて再分類"));
        assert.equal(forcedCalls, 0);
        window.confirm = () => true;
        await click(button("すべて再分類"));
        assert.equal(forcedCalls, 1);
        let stopped = false;
        api.cancelExtract = async () => {
          stopped = true;
          finish({ processed: 1, cancelled: true, boothSettled: 0, ruleFilled: 1 });
        };
        await click(button("中止"));
        assert.ok(stopped);
        await wait(() => !button("すべて再分類").disabled);
        api.extractProducts = async () => ({
          processed: 6,
          cancelled: false,
          boothSettled: 4,
          ruleFilled: 2,
        });
        await click(button("すべて再分類"));
        await wait(() =>
          [...document.querySelectorAll("main p.meta")].some((node) =>
            node.textContent.includes("カテゴリとタグで 4 件、タイトルと説明で 2 件"),
          ),
        );
        assert.ok(![...document.querySelectorAll("main details summary")].some((node) => node.textContent === "分類結果の詳細"));
        const event = new window.Event("drop", {
          bubbles: true,
          cancelable: true,
        });
        event.dataTransfer = {
          files: [
            {
              text: async () =>
                JSON.stringify([
                  {
                    boothId: "9991234",
                    title: "ダミーの帽子",
                    shop: "テスト",
                    descriptionSnippet: "テスト用",
                    url: "https://booth.pm/ja/items/9991234",
                  },
                ]),
            },
          ],
        };
        await act(async () => {
          drop.dispatchEvent(event);
          await delay();
        });
        await wait(() => text().includes("直前の JSON インポート結果"));
        assert.ok(button("サムネイルを保存"));
        await click(button("取り込み・更新"));
        await click(button("無料 URL を追加"));
        await wait(() => text().includes("無料商品を登録"));
      },
    );

    await t.test(
      "settings and sidebar read build versions; mismatch and unknown versions are distinguished",
      async () => {
        await route("#/settings");
        await wait(() => text().includes("最後に通信した拡張"));
        const manifest = JSON.parse(
          readFileSync("extension/manifest.json", "utf8"),
        );
        const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
        assert.equal(
          document.querySelector(".app-version").textContent,
          `v${packageJson.version}`,
        );
        assert.ok(text().includes(`アプリ v${packageJson.version}`));
        assert.ok(text().includes(`アプリに入っている拡張 v${manifest.version}`));
        assert.doesNotMatch(text(), /拡張機能を読み込み直してください/);
        assert.match(extensionVersionMessage("0.1.12", "0.1.12"), /一致/);
        assert.match(extensionVersionMessage("0.1.12", "0.1.11"), /公開時期/);
        assert.match(extensionVersionMessage("0.1.12", "0.1.11", "manual"), /フォルダ/);
        for (const version of ["0.1.11", "0.1.13"]) {
          const message = extensionVersionMessage("0.1.12", version, "chromeWebStore");
          assert.match(message, /ブラウザが更新/);
          assert.doesNotMatch(message, /フォルダ|同梱|読み込み直|再展開/);
        }
        assert.match(extensionVersionMessage("0.1.12", null), /未確認/);
      },
    );
    await t.test(
      "settings selections apply immediately without a save button",
      async () => {
        assert.equal(button("設定を保存"), undefined);
        assert.ok(text().includes("ほとんどの設定は自動保存"));
        assert.ok(text().includes("対応表は、項目ごとのバッジ（保存で確定・すぐ保存）のとおりに保存します"));
        await click(radio("大（400px）"));
        await wait(async () => (await api.settings()).avatarHero === "large");
        await click(radio("小（320px）"));
        await wait(async () => (await api.settings()).avatarHero === "small");
        assert.equal((await api.settings()).avatarHero, "small");
      },
    );

    await t.test("settings nav lists every section, including the knowledge editor and debug, and keeps anchors", async () => {
      await route("#/settings");
      await wait(() => document.querySelector(".settings-rail") && document.querySelector("#settings-data"));
      // 設定のカテゴリは、アセットのジャンル列と同じ部品の 2 本目の列に置く。
      const nav = document.querySelector("aside.genre-rail.settings-rail");
      assert.ok(nav, "settings categories sit in the second column, like the genre column");
      assert.equal(nav.querySelector(".genre-rail-head h2")?.textContent, "設定");
      assert.ok(nav.querySelector(".genre-rail-toggle"), "the column closes like the genre column");
      assert.ok(nav.querySelector('input[type="search"][aria-label="設定を検索"]'), "the settings search sits in the column");
      assert.equal(document.querySelector(".settings-page .settings-nav"), null, "no second list inside the page while the column fits");
      const buttons = [...nav.querySelectorAll("button[data-target]")];
      assert.deepEqual(buttons.map((node) => node.textContent), ["一般", "ライブラリ", "BOOTH", "Unity", "セキュリティ", "AI エージェント", "対応表", "アプリ情報"]);
      // 帯があふれたときだけ出る端のボタンは、キーボードの順番に入らない。
      for (const more of nav.querySelectorAll(".settings-nav-more")) assert.equal(more.getAttribute("tabindex"), "-1");
      for (const node of buttons) {
        const target = document.getElementById(node.dataset.target);
        assert.ok(target, `section exists: ${node.dataset.target}`);
        assert.ok(target.closest(".settings-sections"), `section is inside the nav's layout: ${node.dataset.target}`);
      }
      for (const id of ["settings-unity", "settings-design", "settings-asset-updates", "settings-app-update"]) assert.ok(document.getElementById(id), `anchor kept: ${id}`);
      assert.equal(nav.querySelectorAll("[aria-current]").length, 1);
      assert.equal(document.getElementById("settings-general").hidden, false, "initial category is visible");
      assert.equal(document.getElementById("settings-unity").hidden, true, "inactive categories stay hidden");
      await click(buttons.find((node) => node.textContent === "セキュリティ"));
      assert.equal(document.getElementById("settings-security").hidden, false);
      assert.equal(document.getElementById("settings-unity").hidden, true);
      assert.equal(nav.querySelector("[aria-current]").textContent, "セキュリティ");
      const debug = document.getElementById("settings-debug");
      assert.equal(debug.tagName, "DETAILS");
      assert.ok(!debug.hasAttribute("open"));
      assert.ok(document.getElementById("settings-data").contains(debug), "debug lives under app info");
      for (const name of ["初期データを追加", "対応表を再適用"]) {
        assert.ok(button(name, debug), `maintenance lives in debug: ${name}`);
      }
      // セットアップのやり直しは、デバッグではなくアプリ情報の「使い方」に置く。
      assert.ok(button("セットアップを再表示", document.getElementById("settings-help")?.closest(".settings-section")));
      assert.equal(button("セットアップを再表示", debug), undefined);
      await click(buttons.find((node) => node.textContent === "アプリ情報"));
      assert.equal(document.getElementById("settings-data").hidden, false, "selecting app info shows it");
      assert.equal(document.getElementById("settings-general").hidden, true, "previous category hides");
      assert.equal(nav.querySelector("[aria-current]").textContent, "アプリ情報");
    });

    await t.test("an unsaved knowledge draft asks before any hash change and stays when cancelled", async () => {
      await route("#/settings");
      await wait(() => document.querySelector(".settings-rail button[data-target]"));
      const nav = document.querySelector(".settings-rail");
      await click([...nav.querySelectorAll("button[data-target]")].find((node) => node.textContent === "対応表"));
      const section = () => document.getElementById("settings-knowledge");
      await wait(() => section() && !section().hidden && section().querySelector(".knowledge-editor label.field input"));
      const nameInput = () => section().querySelector(".knowledge-editor label.field input");
      await typeInto(nameInput(), "下書きのアバター");
      await wait(() => section().textContent.includes("未保存の変更があります"));

      const asked = [];
      // サイドバー検索欄への入力・戻る／進む・通知・拡張からの移動は、どれも hash の書き換えだけで起きる。
      window.confirm = (message) => { asked.push(message); return false; };
      for (const hash of ["#/search", "#/asset-update-log", "#/avatar/lime"]) {
        await route(hash);
        await act(delay);
        assert.equal(location.hash, "#/settings", `cancel restores the hash: ${hash}`);
        assert.ok(document.querySelector(".settings-page"), `the settings page stays: ${hash}`);
        assert.equal(nameInput()?.value, "下書きのアバター", `the draft stays: ${hash}`);
      }
      assert.equal(asked.length, 3, "each move asks once");
      assert.match(asked[0], /対応表に保存していない変更があります/);

      window.confirm = (message) => { asked.push(message); return true; };
      await route("#/search");
      await act(delay);
      assert.equal(location.hash, "#/search", "confirming moves on");
      // 実ブラウザでは hash を入れ直すと hashchange が起きる。ここでは手で知らせる。
      await act(async () => { window.dispatchEvent(new window.Event("hashchange")); await delay(); });
      await wait(() => !document.querySelector(".settings-page"));
      assert.equal(asked.length, 4, "the confirmed move does not ask twice");
      window.confirm = () => true;
    });

    await t.test("settings design section picks avatar hero size without restoring Liquid", async () => {
      await route("#/settings");
      const section = document.querySelector("#settings-design");
      assert.ok(section, "avatar hero design section is present");
      assert.match(section.textContent, /アバター詳細の見出し画像/);
      assert.match(section.textContent, /2400×1200/);
      assert.equal(document.documentElement.classList.contains("theme-liquid"), false);
      assert.equal((await api.settings()).avatarHero ?? "small", "small");
      const large = [...section.querySelectorAll('input[type="radio"]')].find((node) => node.value === "large");
      assert.ok(large);
      await act(async () => {
        large.checked = true;
        const propsKey = Object.keys(large).find((name) => name.startsWith("__reactProps$"));
        const onChange = propsKey ? large[propsKey].onChange : null;
        assert.ok(onChange, "radio change handler");
        onChange({ target: large, currentTarget: large });
        await delay();
      });
      await wait(async () => (await api.settings()).avatarHero === "large");
      assert.equal((await api.settings()).avatarHero, "large");
    });

    await t.test("settings toggles expose accessible names without redundant labels", async () => {
      await route("#/settings");
      for (const label of [
        "リモートへ自動同期", "ダウンロードを自動整理", "バックグラウンドで動作",
        "ログイン時に起動", "起動時にアップデートを確認",
      ]) {
        const row = [...document.querySelectorAll(".setting-row")].find(
          (row) => row.querySelector("strong")?.textContent === label,
        );
        assert.ok(row, `Missing setting: ${label}`);
        const checkbox = row.querySelector('input[type="checkbox"]');
        assert.equal(checkbox?.getAttribute("aria-label"), label);
        assert.equal(row.querySelector(".switch-label")?.textContent.trim(), "");
      }
    });

    await t.test("force dark mode is off until the built-in browser is enabled", async () => {
      const settingRow = (label) =>
        [...document.querySelectorAll(".setting-row")].find(
          (row) => row.querySelector("strong")?.textContent === label,
        );
      await route("#/settings");
      await wait(() => text().includes("BOOTH の読み込み方"));
      assert.equal(settingRow("強制ダークモード"), undefined);
      assert.equal((await api.settings()).browserForceDark, false);
      await chooseImportMethod(document.querySelector("#settings-booth"), "内蔵ブラウザ", "内蔵ブラウザにする");
      await wait(() => settingRow("強制ダークモード"));
      const row = () => settingRow("強制ダークモード");
      const box = () => row().querySelector('input[type="checkbox"]');
      assert.equal(box().checked, false);
      assert.equal(box().getAttribute("aria-label"), "強制ダークモード");
      const autoRegister = settingRow("取得したアセットの自動登録");
      assert.equal(autoRegister.querySelector('input[type="checkbox"]').getAttribute("aria-label"), "取得したアセットの自動登録");
      assert.match(row().textContent, /画像・動画・キャンバスは元の色のまま/);
      assert.match(row().textContent, /右パネルと別ウィンドウ/);
      assert.match(row().textContent, /再起動なし/);
      const details = row().parentElement.querySelector(":scope > details.settings-details");
      assert.match(details.querySelector("summary").textContent, /強制ダークモードについて/);
      details.open = true;
      assert.match(details.textContent, /再起動は要りません/);
      assert.match(details.textContent, /環境やサイトの作りによっては色味が異なる場合があります/);
      assert.doesNotMatch(details.textContent, /未検証|実機未確認/);
      const setChecked = async (node, value) => {
        await act(async () => {
          node.checked = value;
          const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
          const onChange = propsKey ? node[propsKey].onChange : null;
          assert.ok(onChange, "checkbox change handler");
          onChange({ target: node, currentTarget: node });
          await delay();
        });
      };
      await setChecked(box(), true);
      await wait(async () => (await api.settings()).browserForceDark === true);
      assert.equal(box().checked, true);
      assert.equal((await api.settings()).builtinBrowser, true);
      await route("#/import");
      await route("#/settings");
      await wait(() => settingRow("強制ダークモード")?.querySelector('input[type="checkbox"]')?.checked === true);
      assert.equal((await api.settings()).browserForceDark, true);
      await setChecked(box(), false);
      await wait(async () => (await api.settings()).browserForceDark === false);
      assert.equal(box().checked, false);
      await chooseImportMethod(document.querySelector("#settings-booth"), "拡張機能", "拡張機能にする");
      await wait(() => settingRow("強制ダークモード") === undefined);
      assert.equal((await api.settings()).browserForceDark, false);
      assert.equal((await api.settings()).builtinBrowser, false);
    });

    await t.test("unsupported background operation cannot be enabled or appear active", async () => {
      const originalSettings = api.settings;
      const presenceSwitch = (label) =>
        [...document.querySelectorAll(".setting-row")]
          .find((row) => row.querySelector("strong")?.textContent === label)
          ?.querySelector('input[type="checkbox"]');
      try {
        api.settings = async () => ({
          ...await originalSettings(),
          backgroundSupported: false,
          backgroundMode: true,
          launchAtLogin: true,
        });
        await route("#/import");
        await route("#/settings");
        await wait(() => text().includes("この環境ではバックグラウンド動作とログイン時の起動は利用できません"));
        for (const label of ["バックグラウンドで動作", "ログイン時に起動"]) {
          assert.equal(presenceSwitch(label).disabled, true);
          assert.equal(presenceSwitch(label).checked, false);
        }
        assert.ok(text().includes("ウィンドウを閉じるとアプリも終了します"));
        assert.ok(!text().includes("トレイ（Windows・Linux）またはメニューバー（macOS）"));
      } finally {
        api.settings = originalSettings;
        await route("#/import");
        await route("#/settings");
        await wait(() => presenceSwitch("バックグラウンドで動作")?.disabled === false);
      }
    });

    await t.test("supported background settings save login launch only while background is enabled", async () => {
      await route("#/settings");
      const control = (label) => [...document.querySelectorAll(".setting-row")]
        .find((row) => row.querySelector("strong")?.textContent === label)
        ?.querySelector('input[type="checkbox"]');
      const change = async (label, checked) => {
        const node = control(label);
        assert.ok(node && !node.disabled);
        const props = Object.keys(node).find((key) => key.startsWith("__reactProps$"));
        await act(async () => {
          node.checked = checked;
          node[props].onChange({ target: node, currentTarget: node });
          await delay();
        });
      };
      await wait(() => control("バックグラウンドで動作")?.disabled === false);
      await change("バックグラウンドで動作", false);
      await wait(async () => !(await api.settings()).backgroundMode);
      assert.equal(control("ログイン時に起動").disabled, true);
      await change("バックグラウンドで動作", true);
      await wait(async () => (await api.settings()).backgroundMode);
      assert.equal(control("ログイン時に起動").disabled, false);
      await change("ログイン時に起動", true);
      await wait(async () => (await api.settings()).launchAtLogin);
      await change("バックグラウンドで動作", false);
      await wait(async () => {
        const saved = await api.settings();
        return !saved.backgroundMode && !saved.launchAtLogin;
      });
      assert.equal(control("ログイン時に起動").checked, false);
    });

    await t.test("debug export copies classification feedback without secrets", async () => {
      await route("#/settings");
      await wait(() => document.querySelector("details.debug-section"));
      const details = document.querySelector("details.debug-section");
      assert.equal(details.hasAttribute("open"), false);
      assert.ok(details.querySelector("summary").textContent.includes("デバッグ"));
      assert.ok(button("分類改善用データを書き出す", details));
      assert.ok(button("クリップボードにコピー", details));
      const scope = details.querySelector(".scope-choices");
      assert.equal(scope.querySelector('input[value="both"]').checked, true);
      let copied = "";
      navigator.clipboard.writeText = async (value) => {
        copied = String(value);
      };
      const copy = () => click(button("クリップボードにコピー", details));
      const read = async () => {
        copied = "";
        await copy();
        await wait(() => copied.length > 0 && !button("クリップボードにコピー", details).disabled);
        return JSON.parse(copied);
      };
      const keys = (value, found = []) => {
        if (Array.isArray(value)) value.forEach((item) => keys(item, found));
        else if (value && typeof value === "object") {
          for (const [key, child] of Object.entries(value)) {
            found.push(key);
            keys(child, found);
          }
        }
        return found;
      };
      const both = await read();
      assert.equal(both.format, "vrclibman.classification-feedback");
      assert.equal(both.scope, "both");
      assert.equal(both.descriptionHeadChars, 400);
      assert.ok(both.purpose.includes("トークン"));
      assert.ok(both.products.some((item) => item.boothId === "8800105"));
      assert.ok(both.products.some((item) => item.boothId === "8800201"));
      assert.ok(both.products.every((item) => item.category == null || item.category === "other"));
      const otherProduct = both.products.find((item) => item.boothId === "8800201");
      assert.equal(otherProduct.title, "分類できなかった小物");
      assert.equal(otherProduct.shop, "サンプル工房");
      assert.equal(otherProduct.category, "other");
      assert.equal(otherProduct.classificationStatus, "classified");
      assert.equal([...otherProduct.descriptionHead].length, 400);
      assert.equal(otherProduct.descriptionHead.includes("末尾マーカー"), false);
      const unclassified = both.products.find((item) => item.boothId === "8800105");
      assert.equal(unclassified.classificationStatus, "unclassified");
      assert.equal(unclassified.category, null);
      assert.deepEqual(
        both.manualClassifications.map((item) => item.boothId),
        ["8800131", "8800202"],
      );
      assert.ok(both.manualClassifications.every((item) => item.classificationStatus === "manual"));
      assert.equal(both.corrections[0].boothId, "8800202");
      assert.equal(both.corrections[0].action, "move");
      assert.equal(both.corrections[0].from.category, "other");
      assert.equal(both.corrections[0].to.genre, "hair");
      for (const secret of ["C:\\Assets", "\\\\nas", "K7NP-4Q2M", "年齢制限", "thumbnail", "unitypackage"]) {
        assert.equal(copied.includes(secret), false, secret);
      }
      for (const key of ["url", "thumbnailUrl", "thumbnailPath", "path", "token", "localPath"]) {
        assert.equal(keys(both).includes(key), false, key);
      }

      await click(scope.querySelector('input[value="other"]'));
      const otherOnly = await read();
      assert.ok(otherOnly.products.some((item) => item.boothId === "8800201"));
      assert.ok(otherOnly.products.every((item) => item.category === "other"));
      assert.equal(otherOnly.manualClassifications.length, 2);
      await click(scope.querySelector('input[value="unclassified"]'));
      const unclassifiedOnly = await read();
      assert.ok(unclassifiedOnly.products.some((item) => item.boothId === "8800105"));
      assert.ok(unclassifiedOnly.products.every((item) => item.category == null));
      await click(scope.querySelector('input[value="both"]'));

      const before = both.corrections.length;
      const snapshot = await api.moveProductGenre("8800201", "asset", "hair");
      await api.restoreProductClassification(snapshot);
      const moved = await read();
      assert.ok(moved.corrections.some((row) => row.boothId === "8800201" && row.action === "move" && row.to.genre === "hair"));
      assert.ok(moved.corrections.some((row) => row.boothId === "8800201" && row.action === "restore" && row.to.category === "other"));
      assert.ok(moved.products.some((item) => item.boothId === "8800201" && item.category === "other"));
      const pin = await api.unpinProductClassification("8800202");
      await api.restoreProductClassification(pin);
      const unpinned = await read();
      assert.ok(unpinned.corrections.some((row) => row.boothId === "8800202" && row.action === "unpin" && row.to == null));
      assert.ok(unpinned.manualClassifications.some((item) => item.boothId === "8800202"));
      assert.ok(unpinned.corrections.length > before);
    });

    await t.test(
      "irrelevant products can be excluded, remain excluded on reimport, and be restored",
      async () => {
        await route("#/import");
        await wait(() => document.getElementById("import-exclusions"));
        const exclusions = document.getElementById("import-exclusions");
        await act(async () => {
          exclusions.open = true;
          exclusions.dispatchEvent(new window.Event("toggle"));
          await delay();
        });
        await wait(() => document.querySelector(".exclusion-list"));
        const row = () =>
          [...document.querySelectorAll(".exclusion-list li")].find((node) =>
            node.textContent.includes("9991234"),
          );
        await wait(row);
        const before = await api.stats();
        await click(button("除外", row()));
        await wait(() => button("元に戻す", row()));
        assert.equal((await api.stats()).products, before.products - 1);
        assert.ok(
          !(await api.productOptions()).some((p) => p.boothId === "9991234"),
        );
        await act(async () => {
          await api.importExport(
            JSON.stringify([
              {
                boothId: "9991234",
                title: "ダミーの帽子",
                shop: "テスト",
                descriptionSnippet: "更新した説明",
              },
            ]),
          );
          await delay();
        });
        assert.ok(
          (await api.managedProducts()).find((p) => p.boothId === "9991234")
            .excluded,
        );
        assert.ok(
          !(await api.productOptions()).some((p) => p.boothId === "9991234"),
        );
        await click(button("元に戻す", row()));
        await wait(() => button("除外", row()));
        assert.equal((await api.stats()).products, before.products);
        assert.ok(
          (await api.productOptions()).some((p) => p.boothId === "9991234"),
        );
      },
    );
    await t.test("product exclusion requires opening other actions first", async () => {
      const worlds = await api.productsByCategory("world");
      const target = worlds[0];
      await route("#/worlds");
      const card = () => [...document.querySelectorAll(".item")].find((node) => node.textContent.includes(target.title));
      await wait(card);
      const trigger = () => card().querySelector(".product-actions-trigger");
      assert.equal(button("管理対象から除外", card()), undefined);
      await click(trigger());
      assert.equal(trigger().getAttribute("aria-expanded"), "true");
      assert.ok(button("管理対象から除外", card()));
      assert.ok(!(await api.managedProducts()).find((p) => p.boothId === target.boothId).excluded);
      await act(async () => {
        const event = new window.Event("keydown", { bubbles: true });
        event.key = "Escape";
        document.dispatchEvent(event);
        await delay();
      });
      assert.equal(trigger().getAttribute("aria-expanded"), "false");
      await click(trigger());
      await act(async () => {
        document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
        await delay();
      });
      assert.equal(button("管理対象から除外", card()), undefined);
      await click(trigger());
      await click(button("管理対象から除外", card()));
      await wait(() => !card());
      assert.ok((await api.managedProducts()).find((p) => p.boothId === target.boothId).excluded);
      await api.setProductExcluded(target.boothId, false);
    });
    await t.test(
      "avatar pages separate adjustment candidates and keep worlds in their library",
      async () => {
        await route("#/");
        await wait(() => document.querySelector(".avatar-card"));
        assert.ok(
          [...document.querySelectorAll(".avatar-card .pill")].every(
            (node) => !node.textContent.includes("ワールド"),
          ),
        );
        const expected = await api.avatar("manuka");
        assert.ok(expected.unsupportedOutfits.length > 0);
        assert.ok(
          expected.sections.every((section) => section.category !== "world"),
        );
        assert.ok(
          expected.genericItems.every((item) => item.category !== "world"),
        );
        const worlds = await api.productsByCategory("world");
        assert.ok(worlds.length > 0);
        await route("#/worlds");
        await wait(
          () => document.querySelector("main h1")?.textContent === "ワールド",
        );
        await wait(() => text().includes(worlds[0].title));
        await route("#/avatar/manuka");
        await wait(() => document.querySelector(".unsupported-outfits"));
        const candidates = document.querySelector(".unsupported-outfits");
        assert.ok(
          candidates
            .querySelector("summary")
            .textContent.includes(String(expected.unsupportedOutfits.length)),
        );
        assert.equal(candidates.querySelectorAll(".item").length, 0);
        await act(async () => {
          candidates.open = true;
          candidates.dispatchEvent(new window.Event("toggle"));
          await delay();
        });
        await wait(() => candidates.querySelector(".item"));
        assert.equal(
          candidates.querySelectorAll(".item").length,
          Math.min(30, expected.unsupportedOutfits.length),
        );
        assert.ok(candidates.textContent.includes("もちふぃった～"));
        assert.ok(
          candidates.textContent.includes(expected.unsupportedOutfits[0].title),
        );
        await route("#/avatar/lime");
        await wait(
          () => document.querySelector("main h1")?.textContent === "ライム",
        );
        await wait(
          () =>
            document.querySelector(".unsupported-outfits") == null ||
            !document.querySelector(".unsupported-outfits").open,
        );
        assert.ok(
          !document
            .querySelector(".unsupported-outfits")
            ?.querySelector(".item"),
        );
      },
    );
    await t.test(
      "asset page browses products by genre through the hash route",
      async () => {
        const main = () => document.querySelector("main");
        const tabs = () => [...document.querySelectorAll(".genre-rail-nav a")];
        const activeTab = () => document.querySelector('.genre-rail-nav a[aria-current="page"]');
        assert.ok(document.querySelector('.rail a[href="#/assets"]'));
        const all = await api.productsByGenre("asset");
        assert.ok(all.total > 0);
        assert.ok(all.items.every((item) => item.category && item.category !== "avatar" && item.category !== "world"));
        await route("#/assets");
        await wait(() => main().querySelector("h1")?.textContent === "アセット");
        await wait(() => main().querySelector(".item"));
        assert.equal(tabs().length, 16);
        assert.equal(activeTab().textContent, `すべて${all.total}`);
        assert.equal(main().querySelectorAll(".item").length, all.items.length);
        assert.ok(!main().textContent.includes("見本のワールド小物"));
        assert.ok(!main().textContent.includes("説明がまだないアクセサリ"));

        const eye = await api.productsByGenre("asset", "eye_texture");
        assert.ok(eye.items.length > 0);
        assert.ok(eye.items.every((item) => item.genre === "eye_texture"));
        assert.equal(eye.total, all.total);
        assert.ok(tabs().some((node) => node.getAttribute("href") === "#/assets/eye_texture"));
        await route("#/assets/eye_texture");
        await wait(() => activeTab()?.textContent.startsWith("アイテクスチャ"));
        await wait(() => main().querySelectorAll(".item").length === eye.items.length);
        assert.ok(main().textContent.includes(eye.items[0].title));
        assert.ok(activeTab().textContent.endsWith(String(eye.counts.eye_texture)));

        await route("#/assets/pose");
        await wait(() => main().textContent.includes("「ポーズ」の商品はまだありません。"));
        assert.ok(activeTab().classList.contains("genre-link-zero"));

        await route("#/assets/not-a-genre");
        await wait(() => main().textContent.includes("指定されたジャンルが見つからないため"));
        await wait(() => activeTab()?.textContent.startsWith("すべて"));

        const { filterItems, genreHref } = await server.ssrLoadModule("/src/components/GenreBrowser.tsx");
        assert.equal(filterItems(all.items, "一致しない見本文字列").length, 0);
        assert.equal(filterItems(all.items, "  ").length, all.items.length);
        assert.ok(filterItems(all.items, eye.items[0].shop).length > 0);
        assert.equal(genreHref("#/assets", null), "#/assets");
        assert.equal(genreHref("#/assets", "eye_texture"), "#/assets/eye_texture");
      },
    );
    await t.test(
      "world page browses world products by genre and keeps the old route",
      async () => {
        const main = () => document.querySelector("main");
        const tabs = () => [...document.querySelectorAll(".genre-rail-nav a")];
        const activeTab = () => document.querySelector('.genre-rail-nav a[aria-current="page"]');
        const items = () => main().querySelectorAll(".item");
        const legacy = await api.productsByCategory("world");
        const all = await api.productsByGenre("world");
        assert.equal(all.total, legacy.length);
        assert.deepEqual(
          all.items.map((item) => item.boothId).sort(),
          legacy.map((item) => item.boothId).sort(),
        );
        assert.ok(all.items.every((item) => item.category === "world"));
        assert.ok(all.counts.unset > 0);

        await route("#/worlds");
        await wait(() => main().querySelector("h1")?.textContent === "ワールド");
        await wait(() => items().length === all.items.length);
        assert.ok(document.querySelector('.rail a[href="#/worlds"]').classList.contains("active"));
        assert.equal(activeTab().textContent, `すべて${all.total}`);
        // すべて + 10 world genres + 無料 + ジャンル未設定 (未設定は件数があるときだけ)
        assert.equal(tabs().length, 13);
        assert.ok(tabs().some((node) => node.getAttribute("href") === "#/worlds/furniture_props"));
        assert.ok(tabs().some((node) => node.getAttribute("href") === "#/worlds/unset"));
        assert.ok(tabs().some((node) => node.getAttribute("href") === "#/worlds/free"));
        assert.ok(main().querySelector(".product-actions-trigger"));

        const sky = await api.productsByGenre("world", "skybox");
        assert.ok(sky.items.length > 0);
        assert.ok(sky.items.every((item) => item.genre === "skybox"));
        await route("#/worlds/skybox");
        await wait(() => activeTab()?.textContent.startsWith("Skybox"));
        await wait(() => items().length === sky.items.length);
        assert.ok(main().textContent.includes(sky.items[0].title));
        assert.ok(document.querySelector('.rail a[href="#/worlds"]').classList.contains("active"));

        const unset = await api.productsByGenre("world", "unset");
        assert.equal(unset.items.length, all.counts.unset);
        assert.ok(unset.items.every((item) => item.genre == null));
        // 切替の間は前の一覧を残し、「読み込み中」に置き換えない（ちらつかせない）。
        const productsByGenre = api.productsByGenre;
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        api.productsByGenre = async (...args) => {
          await held;
          return productsByGenre(...args);
        };
        try {
          await route("#/worlds/unset");
          await wait(() => activeTab()?.textContent.startsWith("ジャンル未設定"));
          assert.equal(items().length, sky.items.length, "the previous list stays while loading");
          assert.ok(main().textContent.includes(sky.items[0].title));
          assert.ok(!main().textContent.includes("読み込み中"));
          assert.equal(main().querySelector(".genre-list")?.getAttribute("aria-busy"), "true");
          assert.ok(main().querySelector(".genre-result").textContent.startsWith("Skybox"), "the count matches the list shown");
        } finally {
          api.productsByGenre = productsByGenre;
          release();
        }
        await wait(() => main().querySelector(".genre-list")?.hasAttribute("aria-busy") === false);
        await wait(() => items().length === unset.items.length);
        assert.ok(main().textContent.includes("ジャンルが決まっていないワールドの商品です。"));
        assert.ok(!main().textContent.includes(sky.items[0].title));

        await route("#/worlds/lighting_postprocess");
        await wait(() => main().textContent.includes("「ライティング・ポストプロセス」の商品はまだありません。"));
        assert.ok(activeTab().classList.contains("genre-link-zero"));

        await route("#/worlds/hair");
        await wait(() => main().textContent.includes("指定されたジャンルが見つからないため"));
        await wait(() => activeTab()?.textContent.startsWith("すべて"));

        const assets = await api.productsByGenre("asset");
        assert.ok(!assets.counts.unset);
        await route("#/assets");
        await wait(() => main().querySelector("h1")?.textContent === "アセット");
        await wait(() => tabs().length === 16);
        assert.ok(!tabs().some((node) => node.getAttribute("href") === "#/assets/unset"));
        assert.ok(tabs().some((node) => node.getAttribute("href") === "#/assets/free"));

        const freeAssets = await api.productsByGenre("asset", "free");
        assert.ok(freeAssets.items.some((item) => item.boothId === "8800111" && item.isFree));
        assert.ok(freeAssets.items.every((item) => item.isFree && !item.classificationPinned));
        assert.ok(!freeAssets.items.some((item) => item.boothId === "8800130" || item.boothId === "8800131"));
        const keptAccessory = await api.productsByGenre("asset", "accessory");
        assert.ok(keptAccessory.items.some((item) => item.boothId === "8800130" && item.isFree));
        assert.ok(keptAccessory.items.some((item) => item.boothId === "8800132" && item.unpublished));
        assert.ok(!keptAccessory.items.some((item) => item.boothId === "8800111"));
        const pinnedFree = await api.productsByGenre("asset", "outfit");
        assert.ok(pinnedFree.items.some((item) => item.boothId === "8800131" && item.classificationPinned && item.isFree));
        const freeWorlds = await api.productsByGenre("world", "free");
        assert.ok(freeWorlds.items.some((item) => item.boothId === "8901004" && item.unpublished));
        assert.ok(!freeWorlds.items.some((item) => item.boothId === "8901001"));
        const furniture = await api.productsByGenre("world", "furniture_props");
        assert.ok(!furniture.items.some((item) => item.boothId === "8901004"));

        await route("#/assets/free");
        await wait(() => activeTab()?.textContent.startsWith("無料"));
        await wait(() => main().textContent.includes("無料のリボン"));
        await wait(() => main().textContent.includes("ダウンロードされていない無料のアセット"));
        assert.ok(!main().textContent.includes("手元にある無料の小物"));
        assert.ok(!main().textContent.includes("手動で移した無料の小物"));
        assert.equal(activeTab().getAttribute("data-drop-genre"), null);
        const freeSearch = main().querySelector(".genre-list-search");
        await typeInto(freeSearch, "一致しない見本文字列");
        await wait(() => main().textContent.includes("条件に合う商品はありません"));
        await typeInto(freeSearch, "リボン");
        await wait(() => main().textContent.includes("無料のリボン"));
        assert.equal(main().querySelectorAll(".item").length, 1);
        await typeInto(freeSearch, "");

        await route("#/assets/accessory");
        await wait(() => main().textContent.includes("非公開の見本アクセサリ"));
        const hidden = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("非公開の見本アクセサリ"));
        assert.ok(!hidden.classList.contains("item-unpublished"));
        assert.ok([...hidden.querySelectorAll(".badge")].some((node) => node.textContent === "非公開"));
        const booth = [...hidden.querySelectorAll("button")].find((node) => node.textContent === "BOOTH");
        assert.ok(booth && !booth.disabled);
        assert.ok(main().textContent.includes("手元にある無料の小物"));
        assert.ok([...main().querySelectorAll(".badge")].some((node) => node.textContent === "無料"));

        await route("#/worlds/free");
        await wait(() => main().textContent.includes("未入手の無料ワールド小物"));
        const hiddenWorld = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("未入手の無料ワールド小物"));
        assert.ok(!hiddenWorld.classList.contains("item-unpublished"));
        assert.ok([...hiddenWorld.querySelectorAll(".badge")].some((node) => node.textContent === "非公開"));
        assert.ok([...hiddenWorld.querySelectorAll(".badge")].some((node) => node.textContent === "無料"));
        assert.equal(document.querySelector('.genre-rail-nav a[aria-current="page"]')?.getAttribute("href"), "#/worlds/free");

        await route("#/avatar/lime");
        await wait(() => main().textContent.includes("非公開の見本アクセサリ"));
        const detailCard = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("非公開の見本アクセサリ"));
        assert.ok(!detailCard.classList.contains("item-unpublished"));
        assert.ok([...detailCard.querySelectorAll(".badge")].some((node) => node.textContent === "非公開"));
        assert.ok([...detailCard.querySelectorAll("button")].some((node) => node.textContent === "BOOTH" && !node.disabled));

        const { selectedGenre, filterItems } = await server.ssrLoadModule("/src/components/GenreBrowser.tsx");
        assert.equal(selectedGenre("world", "skybox"), "skybox");
        assert.equal(selectedGenre("world", "unset"), "unset");
        assert.equal(selectedGenre("world", "free"), "free");
        assert.equal(selectedGenre("asset", "free"), "free");
        assert.equal(selectedGenre("world", "hair"), null);
        assert.equal(selectedGenre("asset", "skybox"), null);
        assert.equal(selectedGenre("asset", null), null);
        assert.equal(filterItems(freeAssets.items, "リボン").length, 1);
        assert.equal(filterItems(freeAssets.items, "一致しない見本文字列").length, 0);
      },
    );
    await t.test("classification log text helpers stay readable for values they do not know", async () => {
      const log = await server.ssrLoadModule("/src/classificationLog.ts");
      assert.equal(log.runKindLabel("import"), "BOOTH 取り込み");
      assert.equal(log.runKindLabel("from-a-newer-version"), "from-a-newer-version");
      assert.equal(log.classifierLabel(""), "");
      assert.equal(log.classifierLabel("rules"), "規則");
      assert.equal(log.classifierLabel("ollama"), "Ollama", "older runs keep the model they used");
      assert.equal(log.runNoteLabel("reclassify", "unclassified"), "未分類");
      assert.equal(log.runNoteLabel("import", null), "");
      assert.equal(log.categoryName(null), "未分類");
      assert.equal(log.categoryName("outfit"), "衣装");
      assert.equal(log.linkNames([]), "なし");
      assert.equal(log.linkNames([{ id: "a", name: "ライム" }, { id: "b", name: "プラム" }]), "ライム、プラム");
      assert.equal(log.confidenceText(0.5), "0.50");
      assert.equal(log.confidenceText(null), "");
      assert.equal(log.formatLogTime("not a date"), "not a date");
      assert.equal(
        log.unresolvedListText([{ name: "架空ちゃん", productCount: 2 }, { name: "別人", productCount: 1 }]),
        "- 架空ちゃん（2 件）\n- 別人（1 件）",
      );
      assert.equal(log.classificationLogHref("8800104"), "#/classification-log/8800104");
      assert.equal(log.classificationLogHref(), "#/classification-log");
    });
    await t.test("the classification log shows runs and entries, and undoes one entry", async () => {
      const copied = [];
      const writeText = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async (value) => {
        copied.push(value);
      };
      const entryNamed = (title) =>
        [...document.querySelectorAll(".log-entry")].find((node) => node.textContent.includes(title));
      const runNamed = (label) =>
        [...document.querySelectorAll(".log-run-head")].find((node) => node.textContent.includes(label));
      try {
        await route("#/classification-log");
        await wait(() => document.querySelector("main h1")?.textContent === "分類記録");
        await wait(() => document.querySelectorAll(".log-run").length === 3);
        const kinds = [...document.querySelectorAll(".log-run-head strong")].map((node) => node.textContent);
        assert.deepEqual(kinds, ["再分類", "再分類", "BOOTH 取り込み"], "newest first");
        assert.match(runNamed("未分類").textContent, /未分類.*規則.*2 件/);
        assert.equal(runNamed("未分類").getAttribute("aria-expanded"), "false");

        await wait(() => document.querySelector(".log-unresolved"));
        const unresolved = document.querySelector(".log-unresolved");
        assert.match(unresolved.textContent, /未収録の見本/);
        await click(button("一覧をコピー", unresolved));
        assert.equal(copied.length, 1);
        assert.match(copied[0], /^- 未収録の見本（1 件）$/m);

        await click(runNamed("未分類"));
        await wait(() => entryNamed("架空ちゃん対応パーカー"));
        assert.equal(runNamed("未分類").getAttribute("aria-expanded"), "true");
        const entry = entryNamed("架空ちゃん対応パーカー");
        assert.match(entry.textContent, /未分類 → 衣装/);
        assert.match(entry.textContent, /なし → なし/);
        assert.match(entry.textContent, /0\.42/);
        assert.match(entry.textContent, /未収録の名前架空ちゃん/);

        // 後の実行で変わった商品は、押せないボタンと理由を出す。
        await click(runNamed("Ollama"));
        await wait(() => entryNamed("この記録のあとに分類が変わった"));
        const blocked = entryNamed("この記録のあとに分類が変わった");
        assert.equal(button("元に戻す", blocked).disabled, true);
        assert.match(button("元に戻す", blocked).getAttribute("title"), /あとに分類が変わった/);

        assert.equal((await api.productForEdit("8800104")).category, "outfit");
        await click(button("元に戻す", entry));
        await wait(() => entryNamed("架空ちゃん対応パーカー")?.textContent.includes("元に戻しました"));
        assert.equal(button("元に戻す", entryNamed("架空ちゃん対応パーカー")), undefined);
        assert.equal((await api.productForEdit("8800104")).category, null);
        await wait(() => runNamed("元に戻す"));
        assert.match(runNamed("元に戻す").textContent, /1 件/);
        await assert.rejects(api.undoClassificationEntry(2), /すでに元に戻しています/);
        // 取り消した明細の名前は、未収録の一覧から外れる。
        await click(button("元に戻す", entryNamed("分類できなかった小物")));
        await wait(() => document.querySelector(".log-unresolved") === null);

        // 商品から来たときは、その商品の履歴だけを出す。
        await route("#/classification-log/8800104");
        await wait(() => document.querySelector(".log-search input")?.value === "8800104");
        await wait(() => document.querySelectorAll(".log-entry").length === 2);
        assert.equal(document.querySelectorAll(".log-run").length, 0);
        assert.equal(button("元に戻す", document.querySelector("main")), undefined, "undo entries and undone entries have no button");
      } finally {
        navigator.clipboard.writeText = writeText;
      }
    });
    await t.test("product edits send only what changed, and file linking stays on the import page", async () => {
      const updates = [];
      const updateProduct = api.updateProduct;
      api.updateProduct = async (update) => {
        updates.push(update);
        return updateProduct(update);
      };
      try {
        await route("#/import");
        await wait(() => document.querySelector("main h1")?.textContent === "インポート");
        const exclusions = document.getElementById("import-exclusions");
        await act(async () => {
          exclusions.open = true;
          exclusions.dispatchEvent(new window.Event("toggle"));
          await delay();
        });
        const editButton = () => document.querySelector('button[aria-label="しなの・ライム・マヌカ対応 ワンピースの分類を編集"]');
        await wait(editButton);
        await wait(() => [...document.querySelectorAll("summary")].some((node) => /商品未設定のファイル \d+ 件/.test(node.textContent)));
        await click(editButton());
        await wait(() => document.querySelector(".product-edit-dialog .edit-card"));
        const dialog = document.querySelector(".product-edit-dialog");
        assert.equal(button("確認済みにする", dialog), undefined);
        await click([...dialog.querySelectorAll(".edition-avatar-list input")].find(node => node.checked));
        await click(button("保存", dialog));
        await wait(() => document.querySelector(".product-edit-dialog") === null);
        assert.equal(updates.length, 1);
        assert.equal(updates[0].category, null, "an untouched category is not pinned");
        assert.equal(updates[0].genre ?? null, null, "an untouched genre is not sent");
        assert.equal(updates[0].resetGenre ?? false, false, "an untouched genre is not reset either");
        assert.equal(updates[0].isGeneric, null);
        assert.ok(Array.isArray(updates[0].avatarIds));
      } finally {
        api.updateProduct = updateProduct;
      }
    });
    await t.test("left sidebar collapses to icons, keeps navigation and remembers the choice", async () => {
      const rail = () => document.querySelector("aside.rail");
      const toggle = () => rail().querySelector("button.rail-toggle");
      const links = () => [...rail().querySelectorAll("a.nav-link")];
      assert.ok(rail().querySelector('.rail-foot a[href="#/settings"]'));
      assert.ok(rail().querySelector(".rail-foot .sidebar-downloads-button"));
      const separator = () => document.querySelector('[role="separator"][aria-label="メインサイドバーの幅"]');
      await route("#/assets");
      await wait(() => document.querySelector("main h1")?.textContent === "アセット");
      assert.equal(toggle().getAttribute("aria-expanded"), "true");
      assert.equal(toggle().getAttribute("aria-label"), "サイドバーを閉じる");
      assert.equal(toggle().getAttribute("aria-controls"), rail().querySelector("nav").id);
      assert.equal(links().length, 9);
      assert.equal(rail().querySelector('a[href="#/sets"] .nav-label').textContent, "マイセット");
      assert.equal(rail().querySelector('a[href="#/search"]'), null, "expanded sidebar uses the top search box instead of a duplicate link");
      assert.deepEqual(
        [...rail().querySelectorAll(".nav-group-label")].map((node) => node.textContent),
        ["ライブラリ", "よく使う項目", "作業・記録", "管理"],
      );
      for (const link of links()) {
        assert.equal(link.querySelector("svg.nav-icon")?.getAttribute("aria-hidden"), "true");
        assert.ok(link.querySelector(".nav-label").textContent.trim());
        assert.equal(link.getAttribute("title"), null);
      }
      assert.ok(rail().querySelector(".rail-status"));
      assert.ok(separator());
      const head = () => rail().querySelector(".rail-head");
      assert.equal(rail().querySelector(".brand"), null);
      assert.equal(rail().querySelector(".brand-mark"), null);
      assert.equal(rail().querySelector(".brand-wordmark"), null);
      const searchInput = head().querySelector(".sidebar-search input");
      assert.equal(searchInput?.getAttribute("aria-label"), "ライブラリ・設定を検索");
      assert.equal(searchInput?.getAttribute("placeholder"), "検索");
      assert.equal(head().querySelector("button.rail-toggle"), toggle());

      await click(toggle());
      await wait(() => rail().classList.contains("collapsed"));
      assert.equal(toggle().getAttribute("aria-expanded"), "false");
      assert.equal(toggle().getAttribute("aria-label"), "サイドバーを開く");
      await wait(async () => (await api.settings()).uiRailCollapsed === true);
      assert.match(document.querySelector(".app-shell").getAttribute("style") ?? "", /grid-template-columns:\s*60px 6px/);
      // Labels stay in the DOM as the links' names and appear as tooltips.
      assert.equal(links().length, 10);
      // With no avatar added, the icon-only sidebar leaves 「よく使うアバター」 out.
      assert.equal(rail().querySelector(".nav-pins"), null);
      assert.equal(rail().querySelector('a[href="#/search"]')?.getAttribute("title"), "検索");
      const assets = rail().querySelector('a[href="#/assets"]');
      assert.equal(assets.querySelector(".nav-label").textContent, "アセット");
      assert.equal(assets.getAttribute("title"), "アセット");
      assert.ok(assets.classList.contains("active"));
      assert.equal(assets.getAttribute("aria-current"), "page");
      assert.match(rail().querySelector('a[href="#/"]').getAttribute("title"), /^アバター（\d+）$/);
      // 更新がなければ「ログ」は件数なしで分類記録を開く。
      assert.equal(rail().querySelector('a[href="#/classification-log"]').getAttribute("title"), "ログ");
      assert.equal(rail().querySelector('a[href="#/queue"]'), null);
      assert.equal(rail().querySelector(".rail-status"), null);
      assert.equal(separator(), null);
      assert.equal(rail().querySelector(".brand"), null);
      assert.equal(head().querySelector(".sidebar-search"), null);
      assert.equal(head().querySelector("button.rail-toggle"), toggle());
      // The genre column is separate from the rail and keeps working.
      assert.ok(document.querySelector('.genre-rail-nav a[href="#/assets"]'));
      await route("#/worlds");
      await wait(() => document.querySelector("main h1")?.textContent === "ワールド");
      assert.ok(rail().querySelector('a[href="#/worlds"]').classList.contains("active"));
      assert.ok(!rail().querySelector('a[href="#/assets"]').classList.contains("active"));
      assert.ok(document.querySelector('.genre-rail-nav a[href="#/worlds"]'));

      // A fresh start reads the saved choice.
      await act(async () => root.unmount());
      root = createRoot(document.getElementById("root"));
      await act(async () => root.render(createElement(App)));
      await wait(() => rail()?.classList.contains("collapsed"));
      assert.equal(toggle().getAttribute("aria-expanded"), "false");

      await click(toggle());
      await wait(() => !rail().classList.contains("collapsed"));
      assert.equal(toggle().getAttribute("aria-expanded"), "true");
      await wait(async () => (await api.settings()).uiRailCollapsed === false);
      assert.ok(separator());
      assert.equal(rail().querySelector('a[href="#/worlds"]').getAttribute("title"), null);
    });
    await t.test("LibManor keeps a single search field when collapsed and macOS owns the traffic lights", async () => {
      const renderFrame = async (platform) => {
        window.__LIBMANOR_FRAME__ = platform;
        await act(async () => root.render(createElement(App)));
      };
      try {
        await renderFrame("windows");
        const bar = document.querySelector(".desktop-titlebar");
        const search = bar.querySelector(".sidebar-search input");
        assert.ok(search);
        assert.equal(bar.querySelectorAll(".browser-window-controls button").length, 3);
        assert.equal(document.querySelector(".rail-head"), null);
        const toggle = bar.querySelector('[aria-controls="main-sidebar-nav"]');
        await click(toggle);
        await wait(() => document.querySelector(".rail.collapsed"));
        assert.equal(document.querySelectorAll(".sidebar-search input").length, 1);
        assert.equal(document.querySelector(".sidebar-search input"), search);
        assert.equal(document.querySelector('.rail a[href="#/search"]'), null);
        await click(toggle);
        await wait(async () => (await api.settings()).uiRailCollapsed === false);
        // Exercise actual row changes with a scrolled viewport and interrupt a
        // flight before its completion callback. Linkedom has no layout/WAAPI.
        const nav = document.querySelector("#main-sidebar-nav");
        const indicator = nav.querySelector(".rail-indicator");
        const rect = (top, height = 36) => ({ top, height, left: 16 });
        nav.scrollTop = 35;
        nav.getBoundingClientRect = () => rect(48, 480);
        nav.querySelector('a[href="#/worlds"]').getBoundingClientRect = () => rect(140);
        nav.querySelector('a[href="#/assets"]').getBoundingClientRect = () => rect(104);
        indicator.getBoundingClientRect = () => rect(128, 16);
        const flights = [];
        indicator.animate = (frames) => {
          const animation = { frames, cancel() { this.cancelled = true; } };
          flights.push(animation);
          return animation;
        };
        await route("#/assets");
        assert.equal(indicator.hidden, false);
        assert.equal(indicator.style.top, "109px");
        assert.match(flights[0].frames[0].transform, /36px/);
        assert.match(flights[0].frames[1].transform, /scaleY/);
        await route("#/worlds");
        assert.equal(flights[0].cancelled, true);
        assert.match(flights[1].frames[0].transform, /-22px/);
        flights[0].onfinish();
        assert.equal(indicator.hidden, false);
        flights[1].onfinish();
        assert.equal(indicator.hidden, true);
        const originalMatch = window.matchMedia;
        try {
          window.matchMedia = () => ({ matches: true });
          await route("#/assets");
          assert.equal(flights.length, 2);
          assert.equal(indicator.hidden, true);
        } finally {
          window.matchMedia = originalMatch;
        }
        await renderFrame("macos");
        assert.equal(document.querySelector(".rail-indicator"), indicator);
        await route("#/worlds");
        assert.equal(flights.length, 3, "macOS reuses the moving selection indicator");
        flights[2].onfinish();
        assert.equal(indicator.hidden, true);
        assert.equal(document.querySelector(".browser-window-controls"), null);
        assert.equal(document.querySelector(".desktop-titlebar .search"), search);
      } finally {
        await renderFrame(undefined);
      }
      assert.equal(document.querySelector(".desktop-titlebar"), null);
      assert.ok(document.querySelector(".rail-head .sidebar-search"));
    });
    await t.test(
      "import guidance follows the selected method and logout explains its deletion scope",
      async () => {
        const { requestRefresh } = await server.ssrLoadModule("/src/api.ts");
        await act(async () => {
          await api.setBoothImportMode("browser");
          requestRefresh();
          await delay();
        });
        await route("#/import");
        await wait(() => button("新しい商品を取り込む", document.querySelector("main")));
        assert.ok(!button("このページをインポート", document.querySelector("main")));
        await wait(() => !document.querySelector("main").textContent.includes("ペアリング"));
        assert.doesNotMatch(document.querySelector("main").textContent, /拡張機能の使い方・受信履歴|Chrome Web Store/);
        assert.ok(!document.querySelector('.rail a[href="#/browser"]'));
        await route("#/settings");
        await wait(() => document.querySelector("main").textContent.includes("十分な間隔をあけて確認します"));
        assert.ok(document.querySelector("main").textContent.includes("年齢制限の商品は確認しません"));
        assert.ok(document.querySelector("main").textContent.includes("BOOTH へのアクセス速度"));
        const speedRow = document.querySelector("#settings-booth-interval");
        assert.ok(speedRow);
        assert.match(speedRow.textContent, /「通常」をおすすめします。「高速」にすると BOOTH へのアクセス頻度が上がります。/);
        assert.doesNotMatch(speedRow.textContent, /\d+(?:\.\d+)?\s*(?:秒|ms)/);
        assert.deepEqual(
          [...speedRow.querySelectorAll("option")].map((opt) => ({ value: opt.value, text: opt.textContent })),
          [
            { value: "1000", text: "通常" },
            { value: "750", text: "高速" },
          ],
        );
        // 設定画面の「変更」ウィザードは先頭に「拡張機能」を出し、既存の「内蔵ブラウザ」選択を維持する。
        await click(button("変更", document.querySelector("#settings-booth")));
        await wait(() => document.querySelector(".import-wizard"));
        const wizardHeaders = [...document.querySelectorAll(".import-compare-choice strong")].map((el) => el.textContent);
        assert.deepEqual(wizardHeaders, ["拡張機能", "内蔵ブラウザ", "両方"]);
        assert.equal(document.querySelector('.import-compare-choice input[value="browser"]').checked, true);
        await click(button("キャンセル", document.querySelector(".import-wizard")));
        await wait(() => !document.querySelector(".import-wizard"));
        await route("#/browser");
        await wait(() => button("新しい商品を取り込む", document.querySelector("main")));
        await route("#/import");
        await wait(() => document.querySelector(".account-menu .account-pill"));
        await click(document.querySelector(".account-menu .account-pill"));
        await click(button("ログアウト", document.querySelector(".account-popover")));
        assert.match(document.querySelector(".account-confirm").textContent, /全サイト.*閲覧データ.*削除/);
        await click(button("キャンセル", document.querySelector(".account-confirm")));
        await act(async () => {
          document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
          await api.setBoothImportMode("extension");
          requestRefresh();
          await delay();
        });
        await wait(() => document.querySelector("main").textContent.includes("拡張機能の使い方・受信履歴"));
        assert.ok(button("新しい商品を取り込む", document.querySelector("main"))?.disabled);
        assert.ok(button("すべて再取得", document.querySelector("main"))?.disabled);
      },
    );
    await t.test("genre move menu pins a product and can be undone from the notice", async () => {
      const { requestRefresh } = await server.ssrLoadModule("/src/api.ts");
      const main = () => document.querySelector("main");
      const refresh = async () => {
        await act(async () => {
          requestRefresh();
          await delay();
        });
      };
      await route("#/assets/eye_texture");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));
      const all = document.querySelector('.genre-rail-nav a[href="#/assets"]');
      const pose = document.querySelector('.genre-rail-nav a[href="#/assets/pose"]');
      assert.equal(all.getAttribute("data-drop-genre"), null);
      assert.equal(pose.getAttribute("data-drop-genre"), "pose");
      assert.ok(pose.classList.contains("genre-link-zero"));
      assert.equal(document.querySelector(".genre-rail-other"), null);
      assert.equal(document.querySelector(".item").getAttribute("draggable"), "true");

      const card = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("瞳のテクスチャ集"));
      await click(card.querySelector(".product-actions-trigger"));
      await wait(() => button("移動", card));
      await click(button("移動", card));
      const panel = card.querySelector(".genre-move-panel");
      assert.ok(panel);
      assert.ok(button("アセット", panel));
      assert.ok(button("ワールド", panel));
      await click(button("ポーズ", panel));
      await wait(() => button("元に戻す"));
      await wait(() => !main().textContent.includes("瞳のテクスチャ集"));

      await route("#/assets/pose");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));
      await wait(() => [...main().querySelectorAll(".badge")].some((node) => node.textContent === "手動"));
      const moved = await api.productsByGenre("asset", "pose");
      assert.ok(moved.items.some((item) => item.classificationPinned && item.genre === "pose" && item.category === "gimmick"));

      await click(button("元に戻す"));
      await refresh();
      await route("#/assets/eye_texture");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));
      assert.ok(!main().textContent.includes("手動"));

      const dragged = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("瞳のテクスチャ集"));
      assert.equal(dragged.getAttribute("draggable"), "true");
      for (const image of dragged.querySelectorAll("img")) {
        assert.equal(image.getAttribute("draggable"), "false");
      }
      const store = new Map();
      const dataTransfer = {
        effectAllowed: "none",
        dropEffect: "none",
        types: [],
        setData(type, value) {
          store.set(type, value);
          this.types = [...store.keys()];
        },
        getData: (type) => store.get(type) ?? "",
      };
      const drag = (node, type) => {
        const event = new window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
        node.dispatchEvent(event);
      };
      await act(async () => {
        drag(dragged.querySelector(".product-actions-trigger"), "dragstart");
        await delay();
      });
      assert.equal(store.size, 0);
      assert.equal(dataTransfer.effectAllowed, "none");
      await act(async () => {
        drag(dragged, "dragstart");
        await delay();
      });
      assert.equal(dataTransfer.effectAllowed, "copyMove");
      assert.equal(dataTransfer.getData("application/x-vrclibman-product"), "8800120");
      assert.equal(dataTransfer.getData("text/plain"), "8800120");
      await wait(() => document.querySelector(".genre-rail-other"));
      const poseAgain = document.querySelector('.genre-rail-nav a[href="#/assets/pose"]');
      await act(async () => {
        drag(poseAgain, "dragover");
        await delay();
      });
      await wait(() => poseAgain.classList.contains("drag-over"));
      await act(async () => {
        drag(poseAgain, "drop");
        drag(dragged, "dragend");
        await delay();
      });
      await wait(() => button("元に戻す"));
      await route("#/assets/pose");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));
      await click(button("元に戻す"));
      await refresh();
      await route("#/assets/eye_texture");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));

      const again = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("瞳のテクスチャ集"));
      await click(again.querySelector(".product-actions-trigger"));
      await click(button("移動", again));
      await click(button("ワールド", again.querySelector(".genre-move-panel")));
      await click(button("家具・小物（ベッドなど）", again.querySelector(".genre-move-panel")));
      await wait(() => button("元に戻す"));
      const worlds = await api.productsByGenre("world", "furniture_props");
      assert.ok(worlds.items.some((item) => item.boothId === "8800120" && item.category === "world" && item.classificationPinned));
      await route("#/worlds/furniture_props");
      await wait(() => main().textContent.includes("瞳のテクスチャ集"));
      const worldCard = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("瞳のテクスチャ集"));
      await click(worldCard.querySelector(".product-actions-trigger"));
      await click(button("自動分類に戻す", worldCard));
      await wait(() => text().includes("自動分類の対象に戻しました"));
      await wait(() => {
        const current = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("瞳のテクスチャ集"));
        return current && !current.textContent.includes("手動");
      });
    });
    await t.test("manual avatar body registration asks for a name and can be released", async () => {
      const { requestRefresh } = await server.ssrLoadModule("/src/api.ts");
      const main = () => document.querySelector("main");
      const refresh = async () => {
        await act(async () => {
          requestRefresh();
          await delay();
        });
      };
      await route("#/assets/other");
      await wait(() => main().textContent.includes("見本のその他小物"));
      await wait(() => main().textContent.includes("北の見本の落ちた本体"));

      const known = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("北の見本の落ちた本体"));
      await click(known.querySelector(".product-actions-trigger"));
      await wait(() => button("アバター本体として登録", known));
      assert.ok(button("移動", known));
      await click(button("アバター本体として登録", known));
      await wait(() => text().includes("北の見本をアバター本体として登録しました"));
      await wait(() => !main().textContent.includes("北の見本の落ちた本体"));
      const knownAvatar = (await api.avatars()).find((card) => card.id === "sample-north");
      assert.equal(knownAvatar.owned, true);

      const card = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("見本のその他小物"));
      await click(card.querySelector(".product-actions-trigger"));
      await click(button("アバター本体として登録", card));
      await wait(() => card.querySelector(".owned-body-panel"));
      const panel = card.querySelector(".owned-body-panel");
      assert.equal(panel.getAttribute("aria-label"), "アバター名");
      await typeInto(panel.querySelector("input"), "見本丸");
      await click(button("登録", panel));
      await wait(() => text().includes("見本丸をアバター本体として登録しました"));
      await wait(() => !main().textContent.includes("見本のその他小物"));

      await click(button("元に戻す"));
      await refresh();
      await route("#/assets/other");
      await wait(() => main().textContent.includes("見本のその他小物"));
      assert.equal((await api.avatars()).some((avatar) => avatar.displayName === "見本丸"), false);

      const again = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("見本のその他小物"));
      await click(again.querySelector(".product-actions-trigger"));
      await click(button("アバター本体として登録", again));
      await wait(() => again.querySelector(".owned-body-panel"));
      const panelAgain = again.querySelector(".owned-body-panel");
      await typeInto(panelAgain.querySelector("input"), "見本丸");
      await click(button("登録", panelAgain));
      await wait(() => text().includes("見本丸をアバター本体として登録しました"));

      await route("#/avatar/owned-8903101");
      await wait(() => main().querySelector("h1")?.textContent === "見本丸");
      const owned = [...main().querySelectorAll(".item")].find((node) => node.textContent.includes("見本のその他小物"));
      assert.ok(owned.textContent.includes("手動"));
      await click(owned.querySelector(".product-actions-trigger"));
      assert.equal(button("アバター本体として登録", owned), undefined);
      assert.equal(button("移動", owned), undefined);
      await click(button("自動分類に戻す", owned));
      await wait(() => text().includes("自動分類の対象に戻しました"));
      await refresh();
      await route("#/assets/other");
      await wait(() => main().textContent.includes("見本のその他小物"));
      assert.equal((await api.avatars()).some((avatar) => avatar.displayName === "見本丸" && avatar.owned), false);
    });
    await t.test("avatar hero menu offers the image actions outside the toolbar", async () => {
      const main = () => document.querySelector("main");
      await route("#/avatar/lime");
      await wait(() => main().querySelector(".avatar-hero-menu-trigger"));
      const trigger = () => main().querySelector(".avatar-hero-menu-trigger");
      const hero = () => main().querySelector(".avatar-hero");
      assert.equal(button("画像を変更", hero()), undefined);
      await click(trigger());
      assert.equal(trigger().getAttribute("aria-expanded"), "true");
      assert.ok(button("画像を変更", hero()));
      assert.equal(button("サムネイルに戻す", hero()).disabled, true, "nothing to clear without a custom image");
      assert.equal(button("画像を変更", main().querySelector(".avatar-hero-toolbar")), undefined);
      await click(button("画像を変更", hero()));
      await wait(() => document.querySelector(".banner.error, .banner.fail")?.textContent.includes("デスクトップアプリ"));
      assert.equal(trigger().getAttribute("aria-expanded"), "false");
      await click(document.querySelector(".banner.error .banner-close"));
    });

    await t.test("avatar detail attaches an item without pinning its classification", async () => {
      const main = () => document.querySelector("main");
      await route("#/avatar/lime");
      await wait(() => main().querySelector("h1")?.textContent === "ライム");
      await wait(() => main().textContent.includes("見本の本体.unitypackage"));
      assert.ok(main().querySelector(".avatar-assets .download-row"), "hero-side assets list shows downloads");
      assert.ok(main().querySelector(".avatar-hero-toolbar"), "actions sit under the hero");
      const bodyCard = [...main().querySelectorAll(".item")].find((node) =>
        node.textContent.includes("ライム -Lime-") || node.textContent.includes("見本の本体"),
      ) ?? [...main().querySelectorAll(".item")].find((node) => node.querySelector(".product-actions-trigger"));
      // 所持本体カードは残るが、ファイル行はヒーロー下のアセット一覧へ移している
      assert.ok(bodyCard);
      assert.equal(bodyCard.querySelector(".download-row"), null);
      assert.equal(bodyCard.getAttribute("draggable"), "true", "drag to a set is available even without genre moves");
      assert.ok(!bodyCard.textContent.includes("手動"));
      await click(bodyCard.querySelector(".product-actions-trigger"));
      await wait(() => button("管理対象から除外", bodyCard));
      assert.ok(button("セットに追加", bodyCard));
      assert.equal(button("移動", bodyCard), undefined);
      await act(async () => {
        document.body.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
        await delay();
      });
      const owned = (await api.avatar("lime")).ownedProducts.find((row) => row.boothId === "4876459");
      assert.ok(owned.downloads.some((file) => file.filename === "見本の本体.unitypackage"));
      assert.equal(document.querySelector(".avatar-add-panel"), null);
      await click(button("アイテムを追加"));
      await wait(() => button("汎用ペンライト", document.querySelector(".avatar-add-panel")));
      const panel = document.querySelector(".avatar-add-panel");
      assert.ok(!panel.textContent.includes("見本のワールド小物"));
      assert.ok(!panel.textContent.includes("オリジナル3Dモデル"));
      const input = panel.querySelector("input");
      await typeInto(input, "見本のワールド");
      await wait(() => panel.textContent.includes("追加できる商品がありません"));
      await typeInto(input, "汎用ペンライト");
      await wait(() => button("汎用ペンライト", panel));
      await api.updateProduct({ boothId: "8800103", purchasedEditions: { mode: "all", avatarIds: [] } });
      await click(button("汎用ペンライト", panel));
      await wait(() => text().includes("アイテムを追加しました"));
      await wait(() => {
        // The avatar's items are headed by genre.
        return document.getElementById("genre-section-gimmick")?.textContent.includes("汎用ペンライト");
      });
      const card = [...main().querySelectorAll(".section .item")].find((node) => node.textContent.includes("汎用ペンライト"));
      assert.ok(card);
      assert.ok(!card.textContent.includes("手動"));
      const detail = await api.avatar("lime");
      const item = detail.sections.flatMap((section) => section.items).find((row) => row.boothId === "8800103");
      assert.equal(item.category, "gimmick");
      assert.equal(item.classificationPinned, false);
      await assert.rejects(() => api.attachProductToAvatar("lime", "8901001"), /ワールド/);
      await assert.rejects(() => api.attachProductToAvatar("lime", "4876459"), /アバター本体/);
    });
    await t.test("avatar genres switch the visible list immediately and keep search independent", async () => {
      await route("#/avatar/lime");
      const choices = () => [...document.querySelectorAll(".genre-rail-nav button")];
      const sections = () => [...document.querySelectorAll("#avatar-items .genre-section")].map((node) => node.id);
      await wait(() => choices().length >= 3);
      const items = document.getElementById("avatar-items");
      const scrolls = [];
      items.scrollIntoView = (options) => scrolls.push(options);
      const initial = sections();
      const [all, first, second] = choices();
      const list = items.querySelector(".genre-list");
      assert.ok(!list.classList.contains("switch-rise"), "initial list stays still");
      assert.equal(document.querySelector(".genre-rail-head h2").textContent, "ジャンル");
      assert.equal(all.querySelector(".genre-link-label").textContent, "すべて");
      assert.equal(all.getAttribute("aria-pressed"), "true");
      await click(document.querySelector(".avatar-jump"));
      await click(second);
      assert.deepEqual(sections(), [initial[1]]);
      assert.ok(list.classList.contains("switch-rise"), "same list motion as assets and worlds");
      assert.ok(!items.classList.contains("switch-rise"), "toolbar and chips stay still");
      list.classList.remove("switch-rise");
      assert.equal(second.getAttribute("aria-pressed"), "true");
      await click(first);
      assert.deepEqual(sections(), [initial[0]]);
      assert.ok(list.classList.contains("switch-rise"), "motion replays on the next genre");
      assert.equal(location.hash, "#/avatar/lime");
      assert.deepEqual(scrolls, Array(3).fill({ block: "start", behavior: "instant" }));
      const previousWidth = window.innerWidth;
      const resize = (width) => act(async () => {
        window.innerWidth = width;
        window.dispatchEvent(new window.Event("resize"));
        await delay();
      });
      try {
        await resize(680);
        const chips = items.querySelectorAll(".genre-chip-bar .chip-bar-item");
        assert.equal(chips[1].getAttribute("aria-pressed"), "true");
        await click(chips[2]);
        assert.deepEqual(sections(), [initial[1]]);
        assert.deepEqual(scrolls.at(-1), { block: "start", behavior: "instant" });
      } finally {
        await resize(previousWidth);
      }
      assert.equal(choices()[2].getAttribute("aria-pressed"), "true");
      const search = items.querySelector('input[type="search"]');
      await typeInto(search, "no-such-avatar-product");
      await wait(() => sections().length === 0);
      assert.equal(choices()[1].getAttribute("aria-pressed"), "true");
      await click(choices()[0]);
      assert.equal(search.value, "no-such-avatar-product");
      assert.deepEqual(sections(), []);
      await click(button("条件を外す", items));
      await wait(() => sections().length === initial.length);
      assert.deepEqual(sections(), initial);
      delete items.scrollIntoView;
    });
    await t.test("shared bodies do not share hair until the avatar is explicitly added", async () => {
      await api.updateProduct({ boothId: "8800102", category: "hair", avatarIds: ["lime"], purchasedEditions: { mode: "all", avatarIds: [] } });
      const title = (await api.productsByCategory("hair")).find((item) => item.boothId === "8800102").title;
      const hairOf = (detail) => detail.sections.find((section) => section.category === "hair")?.items ?? [];
      assert.ok(hairOf(await api.avatar("lime")).some((item) => item.boothId === "8800102"));
      assert.ok(!hairOf(await api.avatar("plum")).some((item) => item.boothId === "8800102"));
      assert.equal((await api.avatars()).find((avatar) => avatar.id === "plum").hairCount, 0);

      await route("#/avatar/plum");
      const main = () => document.querySelector("main");
      await wait(() => main().querySelector("h1")?.textContent === "プラム");
      assert.ok(!main().textContent.includes(title));
      await click(button("アイテムを追加"));
      await wait(() => button(title, document.querySelector(".avatar-add-panel")));
      await click(button(title, document.querySelector(".avatar-add-panel")));
      await wait(() => [...main().querySelectorAll(".genre-section")].some((section) => section.textContent.includes(title)));
      const hair = hairOf(await api.avatar("plum")).find((item) => item.boothId === "8800102");
      assert.equal(hair.viaBaseBody, false);
      assert.equal((await api.avatars()).find((avatar) => avatar.id === "plum").hairCount, 1);
    });
    await t.test("a finished download offers its saved place even after a remote probe", async () => {
      const { requestRefresh } = await server.ssrLoadModule("/src/api.ts");
      const main = () => document.querySelector("main");
      const refresh = async () => {
        await act(async () => {
          requestRefresh();
          await delay();
        });
      };
      const { resetPreviewRemoteCheck } = await server.ssrLoadModule("/src/preview/api.ts");
      const { clearRemoteProbeCache } = await server.ssrLoadModule("/src/remoteProductProbe.ts");
      await api.updateSettings({ builtinBrowser: true, routeDownloads: true });
      await route("#/avatar/lime");
      await wait(() => main().querySelector("h1")?.textContent === "ライム");
      // 実アプリと同じく、確認前の一覧からリモート確認を走らせる。
      clearRemoteProbeCache();
      resetPreviewRemoteCheck();
      await refresh();
      const row = () =>
        [...main().querySelectorAll(".download-row")].find((node) => node.textContent.includes("見本の未取得.unitypackage"));
      // リモートの確認が終わり、行が未ダウンロードとして確定するまで待つ。
      await wait(() => row() && button("ダウンロード", row()) && row().textContent.includes("未ダウンロード"));
      assert.equal(button("保存先を開く", row()), undefined);
      await click(button("ダウンロード", row()));
      await wait(() => text().includes("見本の未取得.unitypackage をライブラリに移しました"));
      const banner = document.querySelector(".banner.notice");
      assert.ok(button("保存先を開く", banner), "notice offers the saved place");
      assert.equal(button("元に戻す", banner), undefined);
      // 古いリモート確認結果で行が未ダウンロードに戻らない。
      await wait(() => row()?.classList.contains("local"));
      assert.ok(button("保存先を開く", row()));
      assert.equal(button("ダウンロード", row()), undefined);
      await click(button("保存先を開く", banner));
      assert.ok(!document.querySelector(".banner.notice")?.textContent.includes("見本の未取得.unitypackage"));
      assert.equal(document.querySelector(".banner.error"), null);
      const { openLocal } = await server.ssrLoadModule("/src/api.ts");
      await openLocal("C:\\Assets\\Lime\\eye_base.zip");
      await assert.rejects(() => openLocal("C:\\Assets\\Lime\\見本の本体.unitypackage"), /検査/);
      await assert.rejects(() => openLocal("C:\\Windows\\notepad.exe"), /登録されていない/);
      await api.updateSettings({ builtinBrowser: false, routeDownloads: false });
      await refresh();
    });
    await t.test("the startup update notice appears once and can restore the opt-out", async () => {
      const restart = async (key) => {
        await act(async () => root.render(createElement(App, { key })));
        await wait(() => document.querySelector("#main-sidebar-nav"));
      };
      assert.equal((await api.settings()).checkUpdateOnStartup, true);
      assert.equal(button("オフに戻す"), undefined);
      await api.updateSettings({ startupUpdateNotice: true });
      await restart("migrated");
      await wait(() => button("オフに戻す"));
      await wait(async () => !(await api.settings()).startupUpdateNotice);
      assert.equal((await api.settings()).checkUpdateOnStartup, true);
      await click(button("オフに戻す"));
      await wait(async () => !(await api.settings()).checkUpdateOnStartup);
      await restart("opted-out");
      assert.equal(button("オフに戻す"), undefined);
      assert.equal((await api.settings()).checkUpdateOnStartup, false);
    });
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test("extension settings show the manifest version, and local requests carry it", async () => {
  const { window } = parseHTML(readFileSync("extension/options.html", "utf8"));
  const document = window.document;
  const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
  const sent = [];
  const context = vm.createContext({
    document,
    Node: window.Node,
    window: { confirm: () => true },
    navigator: {},
    setTimeout,
    URL,
    Date,
    chrome: {
      runtime: {
        getManifest: () => manifest,
        sendMessage: async (message) => {
          sent.push(message.type);
          return { hasToken: true, status: 200, routeDownloads: false };
        },
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: async (defaults) => ({ ...defaults, pairingToken: "abcd2345", lastConnection: { at: new Date().toISOString(), status: 200 } }),
          set: async () => {},
        },
      },
    },
  });
  context.VrcLibManStorage = context.chrome.storage;
  for (const file of ["shared.js", "request-policy.js", "ui.js", "options.js"]) {
    vm.runInContext(readFileSync(`extension/${file}`, "utf8"), context);
  }
  for (let i = 0; i < 20 && !sent.includes("connection"); i++) await delay();
  await delay();
  assert.equal(document.querySelector("#version").textContent, `バージョン ${manifest.version}`);
  assert.equal(document.querySelector("#token").value, "ABCD-2345");
  assert.equal(document.querySelector("#link-chip").textContent, "接続中");
  assert.match(document.querySelector("#link-note").textContent, /最後の通信：今日/);
  const shared = vm.runInContext("VrcLibManShared", context);
  const headers = shared.localHeaders("DUMMY-CODE", manifest.version, true);
  assert.equal(headers["X-VRCLibMan-Extension-Version"], manifest.version);
  assert.equal(headers.Authorization, "Bearer DUMMY-CODE");
  assert.ok(shared.LOCAL_BASE.startsWith("http://127.0.0.1:17321"));
});
