import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

// 「プロジェクト同期」（docs/project-sync.md）。既定オフで、オンのときだけサイドバーに 1 項目出る。
// 値はすべて架空のもの（forgejo.example.test / alice / ABCDE-FGHJK）。

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

function setupDom(url = "http://127.0.0.1:1420/") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = { replaceState: (_state, _title, next) => { if (next) window.location.hash = next; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "Element", "Node", "HTMLInputElement", "HTMLTextAreaElement", "Event", "CustomEvent", "EventTarget", "FocusEvent", "MouseEvent", "KeyboardEvent"]) {
    if (window[name] !== undefined) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  window.document.hasFocus = () => true;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => "visible" });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

async function helpers(window) {
  const { act } = await import("react");
  const wait = async (check, what = "") => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await act(delay);
    }
    assert.fail(`DOM did not settle ${what}: ${document.body.textContent.slice(0, 400)}`);
  };
  const typeInto = async (node, value) => {
    assert.ok(node, "input exists");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(node, value);
      const propsKey = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
      node[propsKey].onChange({ target: node, currentTarget: node });
      await delay();
    });
  };
  const click = async (node) => {
    assert.ok(node, "click target exists");
    assert.ok(!node.disabled, "click target is enabled");
    await act(async () => {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      await delay();
    });
  };
  const submit = async (form) => {
    assert.ok(form, "form exists");
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await delay();
    });
  };
  const route = async (hash) =>
    act(async () => {
      location.hash = hash;
      window.dispatchEvent(new window.Event("hashchange"));
      await delay();
    });
  return { act, wait, typeInto, click, submit, route };
}

test("the preview stub refuses everything but the switch while off", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    assert.deepEqual(await dispatch("project_sync_status", {}), { enabled: false }, "off by default");
    await assert.rejects(dispatch("project_sync_environment", {}), /オフ/);
    await assert.rejects(dispatch("project_sync_token_state", {}), /オフ/);
    assert.deepEqual(await dispatch("project_sync_set_enabled", { enabled: true }), { enabled: true });
    const environment = await dispatch("project_sync_environment", {});
    assert.ok(environment.git && environment.gitLfs);
    assert.equal((await dispatch("project_sync_token_state", {})).registered, false);
    await assert.rejects(
      dispatch("project_sync_pair", { serverUrl: "http://forgejo.example.test:3000/", username: null, passphrase: "ABCDE-FGHJK", allowPlainHttp: false }),
      /見本/,
    );
    assert.deepEqual(await dispatch("project_sync_set_enabled", { enabled: false }), { enabled: false });
  } finally {
    await server.close();
  }
});

test("the sidebar shows プロジェクト同期 only while the setting is on", async () => {
  const window = setupDom();
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  try {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    await server.ssrLoadModule("/src/preview/api.ts");
    await server.ssrLoadModule("/package.json");
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    const { act, wait, click, route } = await helpers(window);
    const navLink = () => document.querySelector('#main-sidebar-nav a[href="#/project-sync"]');

    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(App)));
    await wait(() => document.querySelector('#main-sidebar-nav a[href="#/projects"]'), "for the sidebar");
    await act(delay);
    assert.equal(navLink(), null, "no tab while off");

    // A link to the page while off goes back to the first screen and shows nothing of it.
    await route("#/project-sync");
    await wait(() => location.hash === "#/", "for the fallback");
    assert.ok(!document.body.textContent.includes("サーバーに登録"));

    // The switch in the settings turns it on without a restart.
    await route("#/settings");
    await wait(() => document.querySelector('input[aria-label="プロジェクト同期"]:not([disabled])'), "for the switch");
    const toggle = document.querySelector('input[aria-label="プロジェクト同期"]');
    assert.equal(toggle.checked, false);
    toggle.checked = true;
    await click(toggle);
    await wait(() => navLink(), "for the tab");
    assert.equal(navLink().textContent, "プロジェクト同期");

    await route("#/project-sync");
    await wait(() => document.querySelector(".project-sync-page"), "for the page");
    assert.equal(document.querySelector(".project-sync-page h1").textContent, "プロジェクト同期");
    await wait(() => document.body.textContent.includes("git version"), "for the environment check");
    assert.equal(navLink().getAttribute("aria-current"), "page");

    // Off again: the tab goes away.
    await route("#/settings");
    await wait(() => document.querySelector('input[aria-label="プロジェクト同期"]:not([disabled])'), "for the switch");
    const again = document.querySelector('input[aria-label="プロジェクト同期"]');
    assert.equal(again.checked, true);
    again.checked = false;
    await click(again);
    await wait(() => !navLink(), "for the tab to go");
    await act(async () => { root.render(null); });
  } finally {
    await server.close();
  }
});

test("the passphrase form sends the typed values, clears the passphrase, and shows the engine's answer", async () => {
  const window = setupDom("http://127.0.0.1:1420/#/project-sync");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  try {
    const { createElement, Fragment } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { useBanners } = await server.ssrLoadModule("/src/useBanners.ts");
    const { ErrorBanner, NoticeBanner } = await server.ssrLoadModule("/src/components/NoticeBanner.tsx");
    const { ProjectSyncPage } = await server.ssrLoadModule("/src/pages/ProjectSyncPage.tsx");
    const { act, wait, typeInto, click, submit } = await helpers(window);

    const blank = {
      server_url: "",
      username: "",
      registered: false,
      signed_in: false,
      helper_problem: null,
      transport: "",
      unencrypted_note: null,
      plain_http_allowed: false,
      check: null,
    };
    const calls = [];
    api.projectSyncEnvironment = async () => ({ git: "git version 2.47.0", gitLfs: null });
    api.projectSyncTokenState = async () => ({ ...blank, helper_problem: "Git の認証情報ヘルパーが設定されていません。" });
    let pairAnswer;
    api.projectSyncPair = async (...args) => {
      calls.push(["pair", ...args]);
      return pairAnswer();
    };
    api.projectSyncConnect = async (...args) => {
      calls.push(["connect", ...args]);
      throw "接続文字列の形が違います。";
    };
    api.projectSyncTokenForget = async () => {
      calls.push(["forget"]);
      return { ...blank, server_url: "http://forgejo.example.test:3000/", username: "alice" };
    };

    function ShellHarness() {
      const b = useBanners();
      const shell = { revision: 0, refresh: () => {}, notify: b.notify, fail: b.fail, resolveFailure: b.resolveFailure };
      return createElement(
        ShellProvider,
        { value: shell },
        createElement(
          Fragment,
          null,
          b.error && createElement(ErrorBanner, { key: b.error.id, error: b.error, queuedCount: b.errorQueueCount, onDismiss: b.dismissError, onRemoved: b.removeError }),
          b.notice && createElement(NoticeBanner, { key: b.notice.id, notice: b.notice, queuedCount: b.noticeQueueCount, onDismiss: b.dismissNotice, onAction: b.runNoticeAction, onRemoved: b.removeNotice }),
          createElement(ProjectSyncPage),
        ),
      );
    }
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(ShellHarness)));
    await wait(() => document.body.textContent.includes("git version 2.47.0"), "for the environment");
    assert.match(document.querySelector("#project-sync-git-lfs").textContent, /見つかりません/);
    assert.equal(
      document.querySelector("#project-sync-helper-problem").textContent,
      "Git の認証情報ヘルパーが設定されていません。",
      "the helper problem is shown as-is",
    );
    // Stage 5 added background running and OS notifications; what is still missing is said on the page.
    assert.match(document.body.textContent, /「バックグラウンドで動作」がオンなら、ウィンドウを閉じても続き/);
    assert.match(document.body.textContent, /競合と、手を入れるまで同期が止まるエラーは OS の通知でもお知らせします/);
    assert.doesNotMatch(document.body.textContent, /常駐・トレイ・OS の通知はまだありません/);
    assert.match(document.body.textContent, /Unity エディタ拡張からの同期操作には現在対応していません/);
    assert.doesNotMatch(document.body.textContent, /次の段階でこの画面に追加します/);
    assert.match(document.querySelector("#project-sync-unity-note").textContent, /プロジェクト画面の「開く」.*開く前に同期しません/);

    const form = document.querySelector("#project-sync-pair");
    const [urlInput, passInput, userInput] = form.querySelectorAll("input");
    assert.equal(passInput.getAttribute("type"), "password");
    // linkedom keeps React's attribute spelling; a browser lowercases it.
    assert.equal(passInput.getAttribute("autocomplete") ?? passInput.getAttribute("autoComplete"), "off");
    assert.equal(document.querySelector(".project-sync-result"), null, "results are reported via banners");
    const banner = (kind = "notice") => document.querySelector(`.banner.${kind} .banner-message`)?.textContent ?? "";

    // Success.
    pairAnswer = () => ({
      ...blank,
      server_url: "http://forgejo.example.test:3000/",
      username: "alice",
      registered: true,
      transport: "allowed-http",
      plain_http_allowed: true,
      unencrypted_note: "この接続は暗号化されていません。家の LAN や VPN の中だけで使ってください。",
      check: {
        reachable: true,
        token_valid: true,
        login: "alice",
        can_read_repository: true,
        can_write_repository: true,
        can_create_repository: true,
        root_url_status: "ok",
        server_root_url: "http://forgejo.example.test:3000/",
        problems: [],
        notes: [],
      },
      token_name: "vcc-git-sync-pc-a",
    });
    await typeInto(urlInput, "http://forgejo.example.test:3000/");
    await typeInto(passInput, "ABCDE-FGHJK");
    await typeInto(userInput, "alice");
    const allowHttp = document.querySelector("#project-sync-allow-http input");
    allowHttp.checked = true;
    await click(allowHttp);
    await submit(form);
    await wait(() => banner("notice").includes("vcc-git-sync-pc-a"), "for the success");
    assert.deepEqual(calls.shift(), ["pair", "http://forgejo.example.test:3000/", "alice", "ABCDE-FGHJK", true]);
    assert.equal(passInput.value, "", "the passphrase is cleared after success");
    assert.match(banner("notice"), /この PC のトークン「vcc-git-sync-pc-a」を登録しました。ペアリングコードはもう要りません。/);
    assert.match(banner("notice"), /暗号化されていません/, "the unencrypted note is shown");
    assert.match(banner("notice"), /サーバーのアドレスの設定も合っています。/, "the access report is shown");
    assert.match(document.querySelector("#project-sync-registered").textContent, /登録済みです/);
    assert.match(document.querySelector("#project-sync-server").textContent, /forgejo\.example\.test/);

    // Failure: the engine's text as-is, and the passphrase is cleared again.
    pairAnswer = () => {
      throw "ペアリングコードの形が違います。サーバーの setup.sh が表示した、英字と数字のペアリングコード（例: ABCDE-FGHJK）を入れてください。";
    };
    await typeInto(passInput, "not-a-passphrase");
    await typeInto(userInput, "");
    await submit(form);
    await wait(() => banner("error").includes("ペアリングコードの形が違います"), "for the failure");
    assert.deepEqual(calls.shift(), ["pair", "http://forgejo.example.test:3000/", null, "not-a-passphrase", true], "an empty user name is sent as null");
    assert.equal(passInput.value, "", "the passphrase is cleared after a failure");
    assert.equal(document.querySelector('.banner.error')?.getAttribute("role"), "alert");

    // The connection string is a password field too, cleared after a failure.
    const connectForm = document.querySelector("#project-sync-connect form");
    const connectInput = connectForm.querySelector("input");
    assert.equal(connectInput.getAttribute("type"), "password");
    await typeInto(connectInput, "vccsync1:example");
    await submit(connectForm);
    await wait(() => banner("error").includes("接続文字列の形が違います。"), "for the connect failure");
    assert.deepEqual(calls.shift(), ["connect", "vccsync1:example", true]);
    assert.equal(connectInput.value, "");

    // 登録を消す asks first; answering no does nothing.
    const forget = [...document.querySelectorAll("button")].find((node) => node.textContent.trim() === "登録を消す");
    let asked = "";
    window.confirm = (message) => { asked = message; return false; };
    await click(forget);
    await act(delay);
    assert.match(asked, /資格情報ストアから消します/);
    assert.equal(calls.length, 0, "nothing is forgotten when the answer is no");
    assert.doesNotMatch(banner("notice"), /登録を消しました/);
    asked = "";
    window.confirm = (message) => { asked = message; return true; };
    await click(forget);
    await wait(() => banner("notice").includes("登録を消しました。"), "for the forget");
    assert.deepEqual(calls.shift(), ["forget"]);
    assert.match(asked, /資格情報ストアから消します/);
    assert.equal(calls.length, 0);
    await act(async () => { root.render(null); });
  } finally {
    await server.close();
  }
});

const blankToken = {
  server_url: "",
  username: "",
  registered: false,
  signed_in: false,
  helper_problem: null,
  transport: "",
  unencrypted_note: null,
  plain_http_allowed: false,
  check: null,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function renderPage(window, setup) {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const { createElement, Fragment } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { api } = await server.ssrLoadModule("/src/api.ts");
  const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
  const { useBanners } = await server.ssrLoadModule("/src/useBanners.ts");
  const { ErrorBanner, NoticeBanner } = await server.ssrLoadModule("/src/components/NoticeBanner.tsx");
  const { ProjectSyncPage } = await server.ssrLoadModule("/src/pages/ProjectSyncPage.tsx");
  const tools = await helpers(window);
  api.projectSyncEnvironment = async () => ({ git: "git version 2.47.0", gitLfs: "git-lfs/3.6.0" });
  setup(api);
  function ShellHarness() {
    const b = useBanners();
    const shell = { revision: 0, refresh: () => {}, notify: b.notify, fail: b.fail, resolveFailure: b.resolveFailure };
    return createElement(
      ShellProvider,
      { value: shell },
      createElement(
        Fragment,
        null,
        b.error && createElement(ErrorBanner, { key: b.error.id, error: b.error, queuedCount: b.errorQueueCount, onDismiss: b.dismissError, onRemoved: b.removeError }),
        b.notice && createElement(NoticeBanner, { key: b.notice.id, notice: b.notice, queuedCount: b.noticeQueueCount, onDismiss: b.dismissNotice, onAction: b.runNoticeAction, onRemoved: b.removeNotice }),
        createElement(ProjectSyncPage),
      ),
    );
  }
  const root = createRoot(document.getElementById("root"));
  await tools.act(async () => root.render(createElement(ShellHarness)));
  const banner = (kind = "notice") => document.querySelector(`.banner.${kind} .banner-message`)?.textContent ?? "";
  const close = async () => {
    await tools.act(async () => { root.render(null); });
    await server.close();
  };
  return { ...tools, banner, close };
}

test("a late first answer does not undo what was typed or registered meanwhile", async () => {
  // Fields the user touched keep their values; the token state is still shown.
  let window = setupDom("http://127.0.0.1:1420/#/project-sync");
  let initial = deferred();
  let page = await renderPage(window, (api) => {
    api.projectSyncTokenState = () => initial.promise;
  });
  try {
    const urlInput = document.querySelector("#project-sync-pair input");
    const allowHttp = document.querySelector("#project-sync-allow-http input");
    await page.typeInto(urlInput, "http://forgejo.example.test:3000/");
    allowHttp.checked = true;
    await page.click(allowHttp);
    await page.act(async () => {
      initial.resolve({ ...blankToken, server_url: "http://old.example.test/", username: "alice", registered: true });
      await delay();
    });
    await page.wait(() => document.querySelector("#project-sync-registered"), "for the token state");
    assert.match(document.querySelector("#project-sync-registered").textContent, /登録済みです/);
    assert.equal(urlInput.value, "http://forgejo.example.test:3000/", "the typed address stays");
    assert.equal(allowHttp.checked, true, "the ticked box stays ticked");
  } finally {
    await page.close();
  }

  // A registration that finished first is not put back to "not registered".
  window = setupDom("http://127.0.0.1:1420/#/project-sync");
  initial = deferred();
  const calls = [];
  page = await renderPage(window, (api) => {
    api.projectSyncTokenState = () => initial.promise;
    api.projectSyncPair = async (...args) => {
      calls.push(args);
      return { ...blankToken, server_url: "http://forgejo.example.test:3000/", username: "alice", registered: true, token_name: "vcc-git-sync-pc-a" };
    };
  });
  try {
    const form = document.querySelector("#project-sync-pair");
    const [urlInput, passInput] = form.querySelectorAll("input");
    await page.typeInto(urlInput, "http://forgejo.example.test:3000/");
    await page.typeInto(passInput, "ABCDE-FGHJK");
    await page.submit(form);
    await page.wait(() => document.querySelector("#project-sync-registered"), "for the registration");
    assert.equal(calls.length, 1);
    await page.act(async () => {
      initial.resolve({ ...blankToken });
      await delay();
    });
    await page.act(delay);
    assert.match(document.querySelector("#project-sync-registered").textContent, /登録済みです/, "the stale answer is dropped");
    assert.equal(urlInput.value, "http://forgejo.example.test:3000/");
  } finally {
    await page.close();
  }
});

test("a failed environment check does not stay at 確認中", async () => {
  const window = setupDom("http://127.0.0.1:1420/#/project-sync");
  const page = await renderPage(window, (api) => {
    api.projectSyncEnvironment = async () => { throw "Git を確認できませんでした。"; };
    api.projectSyncTokenState = async () => ({ ...blankToken });
  });
  try {
    await page.wait(() => document.body.textContent.includes("Git を確認できませんでした。"), "for the error");
    for (const id of ["#project-sync-git", "#project-sync-git-lfs"]) {
      const badge = document.querySelector(`${id} .badge`);
      assert.equal(badge.textContent, "確認失敗", id);
    }
  } finally {
    await page.close();
  }
});

test("登録を消す shows a failing confirmation and runs once on a double click", async () => {
  const window = setupDom("http://127.0.0.1:1420/#/project-sync");
  const calls = [];
  let forgetting = deferred();
  const page = await renderPage(window, (api) => {
    api.projectSyncTokenState = async () => ({ ...blankToken, server_url: "http://forgejo.example.test:3000/", username: "alice", registered: true });
    api.projectSyncTokenForget = () => {
      calls.push("forget");
      return forgetting.promise;
    };
  });
  try {
    await page.wait(() => document.querySelector("#project-sync-registered button:not([disabled])"), "for the button");
    const button = () => document.querySelector("#project-sync-registered button");

    // The dialog itself fails: the message goes to the error banner.
    window.confirm = () => Promise.reject("確認のダイアログを出せませんでした。");
    await page.click(button());
    await page.wait(() => page.banner("error").includes("確認のダイアログを出せませんでした。"), "for the failure");
    assert.equal(document.querySelector('.banner.error')?.getAttribute("role"), "alert");
    assert.equal(calls.length, 0);

    // A second click before the page shows it is busy does not run it again.
    window.confirm = () => Promise.resolve(true);
    await page.act(async () => {
      button().dispatchEvent(new window.Event("click", { bubbles: true }));
      for (let i = 0; i < 5; i++) await Promise.resolve();
      button().dispatchEvent(new window.Event("click", { bubbles: true }));
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    await page.act(async () => {
      forgetting.resolve({ ...blankToken });
      await delay();
    });
    await page.wait(() => page.banner("notice").includes("登録を消しました。"), "for the forget");
    assert.deepEqual(calls, ["forget"], "forgotten once");
  } finally {
    await page.close();
  }
});

test("the settings switch shows no error after the page was left", async () => {
  setupDom("http://127.0.0.1:1420/#/settings");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { createElement, act } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ProjectSyncSettings } = await server.ssrLoadModule("/src/components/ProjectSyncSettings.tsx");
    const status = deferred();
    api.projectSyncStatus = () => status.promise;
    const failures = [];
    const onFail = (message) => failures.push(message);
    const root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(ProjectSyncSettings, { onFail, onChanged: () => {} })));
    await act(async () => { root.render(null); });
    await act(async () => {
      status.reject("データベースをロックできません");
      await delay();
    });
    assert.deepEqual(failures, [], "no banner on the next page");
  } finally {
    await server.close();
  }
});

test("the feature stays apart from the projects page and remote sync", () => {
  for (const file of ["src/pages/ProjectsPage.tsx", "src/pages/ProjectDetailPage.tsx", "src/components/UnityProjects.tsx", "src/components/RemoteSyncReport.tsx"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /projectSync|project_sync|ProjectSync/, file);
  }
  const page = readFileSync("src/pages/ProjectSyncPage.tsx", "utf8");
  assert.doesNotMatch(page, /localStorage|sessionStorage|console\./, "nothing typed is stored or logged");
});

test("checkHasAttention flags problems, notes, unreachable, invalid token, and unknown root_url_status", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { checkHasAttention } = await server.ssrLoadModule("/src/projectSync.ts");
    const ok = {
      reachable: true,
      token_valid: true,
      login: "alice",
      can_read_repository: true,
      can_write_repository: true,
      can_create_repository: true,
      root_url_status: "ok",
      server_root_url: "https://forgejo.example.test/",
      problems: [],
      notes: [],
    };
    assert.equal(checkHasAttention(null), false);
    assert.equal(checkHasAttention(undefined), false);
    assert.equal(checkHasAttention(ok), false);
    assert.equal(checkHasAttention({ ...ok, root_url_status: "mismatch" }), false);
    assert.equal(checkHasAttention({ ...ok, reachable: false }), true);
    assert.equal(checkHasAttention({ ...ok, token_valid: false }), true);
    assert.equal(checkHasAttention({ ...ok, problems: ["権限が足りません"] }), true);
    assert.equal(checkHasAttention({ ...ok, notes: ["確認中"] }), true);
    assert.equal(checkHasAttention({ ...ok, root_url_status: "unknown" }), true);
  } finally {
    await server.close();
  }
});

test("clean server registration notice auto-dismisses, while unencrypted or attention results persist", async () => {
  const window = setupDom("http://127.0.0.1:1420/#/project-sync");
  let pairResponse;
  const page = await renderPage(window, (api) => {
    api.projectSyncTokenState = async () => ({ ...blankToken });
    api.projectSyncPair = async () => pairResponse();
  });
  try {
    const form = document.querySelector("#project-sync-pair");
    const [urlInput, passInput, userInput] = form.querySelectorAll("input");
    const cleanCheck = {
      reachable: true,
      token_valid: true,
      login: "alice",
      can_read_repository: true,
      can_write_repository: true,
      can_create_repository: true,
      root_url_status: "ok",
      server_root_url: "https://forgejo.example.test/",
      problems: [],
      notes: [],
    };
    pairResponse = () => ({
      ...blankToken,
      server_url: "https://forgejo.example.test/",
      username: "alice",
      registered: true,
      transport: "https",
      check: cleanCheck,
      token_name: "vcc-git-sync-https",
    });
    await page.typeInto(urlInput, "https://forgejo.example.test/");
    await page.typeInto(passInput, "ABCDE-FGHJK");
    await page.typeInto(userInput, "alice");
    await page.submit(form);
    await page.wait(() => page.banner("notice").includes("vcc-git-sync-https"), "for clean https notice");
    const cleanBanner = document.querySelector(".banner.notice");
    assert.equal(cleanBanner.getAttribute("data-notice-persist"), null, "clean registration auto-dismisses");
    assert.ok(cleanBanner.querySelector(".banner-timer"), "clean registration shows countdown timer");

    pairResponse = () => ({
      ...blankToken,
      server_url: "http://forgejo.example.test:3000/",
      username: "alice",
      registered: true,
      transport: "allowed-http",
      plain_http_allowed: true,
      unencrypted_note: "この接続は暗号化されていません。",
      check: { ...cleanCheck, problems: ["権限が不足しています"] },
      token_name: "vcc-git-sync-http",
    });
    await page.typeInto(urlInput, "http://forgejo.example.test:3000/");
    await page.typeInto(passInput, "ABCDE-FGHJK");
    await page.submit(form);
    await page.wait(() => page.banner("notice").includes("vcc-git-sync-http"), "for attention notice");
    const persistBanner = document.querySelector(".banner.notice");
    assert.equal(persistBanner.getAttribute("data-notice-persist"), "true", "attention notice stays until closed");
    assert.equal(persistBanner.querySelector(".banner-timer"), null, "persistent notice has no countdown timer");
  } finally {
    await page.close();
  }
});
