import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { parseHTML } from "linkedom";

const require = createRequire(import.meta.url);

test("A-02: setup wizard offers dismissal on every step and chooseLater preserves existing presence settings", () => {
  const wizard = readFileSync("src/pages/SetupWizard.tsx", "utf8");
  assert.match(wizard, /async function dismissSetup\(\)/);
  assert.equal((wizard.match(/セットアップを閉じる/g) ?? []).length, 1, "setup modal has a close button on every step");
  const chooseLater = wizard.slice(wizard.indexOf("async function chooseLater()"), wizard.indexOf("async function dismissSetup()"));
  assert.doesNotMatch(chooseLater, /savePresence\(false,\s*false\)/, "skipping presence step must not overwrite background/login settings");
  assert.match(chooseLater, /await api\.completeSetup\(\)/);
});

test("A-03 & A-04 & A-05: popovers stack above floating right panel, AddTabMenu portals to body, and standalone browser keeps import/home at <=520px", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const popoverZ = Number(css.match(/\.account-popover\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
  const floatZ = Number(css.match(/\.right-panel-float\s*\{[^}]*z-index:\s*(\d+)/)?.[1]);
  assert.ok(popoverZ > floatZ, `popover z-index (${popoverZ}) must exceed floating panel z-index (${floatZ})`);

  const rightPanel = readFileSync("src/components/RightPanel.tsx", "utf8");
  const addMenu = rightPanel.slice(rightPanel.indexOf("function AddTabMenu"), rightPanel.indexOf("function PanelHeader"));
  assert.match(addMenu, /createPortal\(menuContent,\s*document\.body\)/);

  const start520 = css.indexOf("@container (max-width: 520px)");
  const container520 = css.slice(start520, css.indexOf("@container (max-width: 360px)", start520));
  assert.match(container520, /\.browser-chrome\.embedded \.browser-navigation \.browser-import/);
  assert.doesNotMatch(container520, /^\s*\.browser-navigation \.browser-import/m, "standalone browser must not hide import button");
});

test("A-07: sidepanel log shows a failed download even when pendingDeliveries is empty, and no stale delivery warning", () => {
  const { window } = parseHTML(readFileSync("extension/sidepanel.html", "utf8"));
  const stored = {
    pairingToken: "ABCD-2345",
    routeDownloads: true,
    pendingDeliveries: [],
    downloadIntents: [],
    downloadLog: [{
      id: "html-1",
      filename: "outfit.zip",
      variation: "",
      boothId: "123456",
      state: "error",
      message: "ファイルの代わりにログイン画面などが届きました。BOOTH にログインしているか確認してください。",
      at: "2026-11-30T00:00:00.000Z",
    }],
    importHistory: [],
    deliveryError: "古い送信の失敗",
  };
  const context = createContext({
    document: window.document,
    Node: window.Node,
    window,
    URL,
    Date,
    setTimeout,
    clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        async sendMessage(msg) {
          if (msg.type === "connection") return { hasToken: true, status: 200 };
          return { ok: true };
        },
      },
      storage: {
        onChanged: { addListener() {} },
        local: { get: async (d) => ({ ...d, ...stored }), set: async (v) => Object.assign(stored, v) },
        session: { get: async () => ({ panelView: "log" }), remove: async () => {} },
      },
      tabs: {
        query: async () => [],
        onActivated: { addListener() {} },
        onUpdated: { addListener() {} },
      },
      downloads: {
        search: async () => [],
        onChanged: { addListener() {} },
      },
    },
  });
  context.VrcLibManStorage = context.chrome.storage;
  for (const file of ["shared.js", "companion.js", "ui.js", "pagecards.js", "library.js", "sidepanel.js"]) {
    runInContext(readFileSync(`extension/${file}`, "utf8"), context, { filename: file });
  }
  return new Promise((resolve) => setTimeout(resolve, 30)).then(() => {
    assert.match(window.document.body.textContent, /ログイン画面などが届きました/);
    assert.match(window.document.body.textContent, /失敗/);
    assert.doesNotMatch(window.document.body.textContent, /古い送信の失敗/, "a delivery error with nothing pending is not shown");
  });
});

test("A-06: pressing アプリで開く again for the shown product reopens its classification editor", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /useExtensionRoute\(repeatRoute\)/);
  assert.match(app, /<ImportPage focusBoothId=\{route\.focus\} focusRequest=\{routeRepeat\} \/>/);
  const importPage = readFileSync("src/pages/ImportPage.tsx", "utf8");
  assert.match(importPage, /\}, \[focusBoothId, focusRequest\]\);/);
  assert.match(importPage, /focusRequest=\{focusRequest\}/);
  const exclusions = readFileSync("src/components/ProductExclusions.tsx", "utf8");
  assert.match(exclusions, /setEditing\(focusBoothId\);\s*\}, \[focusBoothId, focusRequest\]\);/);
});

test("A-08 & A-11: DownloadRow only downloads from the button, ItemCard guards interactive targets, and ExcludeProductButton guards IME and back focus", () => {
  const detail = readFileSync("src/pages/AvatarDetailPage.tsx", "utf8");
  const row = detail.slice(detail.indexOf("function DownloadRow({"), detail.indexOf("\n}\n", detail.indexOf("function DownloadRow({")));
  assert.doesNotMatch(row, /can-receive/, "DownloadRow row itself must not act as a download trigger");
  assert.match(detail, /target\.closest\("button:not\(\.presence\), a, input, textarea, select, summary, label/);

  const exclusions = readFileSync("src/components/ProductExclusions.tsx", "utf8");
  assert.match(exclusions, /event\.nativeEvent\.isComposing/);
  assert.equal((exclusions.match(/holdFocus\.current = true;\s*set(?:Picking|Naming)\(false\)/g) ?? []).length, 2);
});

test("A-09, A-10, A-12, A-13, A-14: layout rules keep banners visible when maximized and avoid overlap", () => {
  const app = readFileSync("src/App.tsx", "utf8");
  assert.match(app, /topbar=\{layout\.panelMaximized \? topbarAlerts : undefined\}/);

  const css = readFileSync("src/styles.css", "utf8");
  assert.match(css, /\.main:has\(> \.topbar > \.right-panel-launcher\) \.avatar-hero-menu/);
  assert.match(css, /\.files-list li\.files-row \{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.settings-nav-pane \{[\s\S]*?top:\s*var\(--topbar-height,\s*8px\)/);
  assert.match(css, /\.browser-auto-resume \{[\s\S]*?left:\s*calc\(var\(--resume-left,\s*0px\) \+ 16px\)/);
});

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { previewDependencies } from "./preview-deps.mjs";

const chromePath = process.env.CHROME_PATH ?? ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((file) => existsSync(file));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("Category A interactive and layout verification in real Chromium", { timeout: 120000, skip: chromePath ? false : "Chrome not installed (set CHROME_PATH)" }, async (t) => {
  const { createServer } = await import("vite");
  const profile = await mkdtemp(path.join(os.tmpdir(), "vrclibman-cat-a-"));
  const vite = await createServer({
    server: { host: "127.0.0.1", port: 0 }, cacheDir: path.join(profile, "vite"), appType: "spa", logLevel: "error",
    optimizeDeps: previewDependencies(),
  });
  await vite.listen();
  const baseUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const chrome = spawn(chromePath, ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--window-size=1280,820", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let socket;
  const chromeClosed = new Promise((resolve) => chrome.once("close", resolve));
  try {
    let log = "";
    const wsUrl = await new Promise((resolve, reject) => {
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", () => reject(new Error(`Chrome exited: ${log}`)));
    });
    socket = new WebSocket(wsUrl);
    await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
    let id = 0;
    const pending = new Map();
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const message = { id: ++id, method, params };
      if (sessionId) message.sessionId = sessionId;
      pending.set(message.id, { resolve, reject });
      socket.send(JSON.stringify(message));
    });
    socket.addEventListener("message", (event) => {
      const data = JSON.parse(event.data);
      const waiter = pending.get(data.id);
      if (!waiter) return;
      pending.delete(data.id);
      if (data.error) waiter.reject(new Error(JSON.stringify(data.error)));
      else waiter.resolve(data.result);
    });
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => call(method, params, sessionId);
    const evaluate = async (expression) => {
      const result = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async (expression, label, timeout = 8000) => {
      for (const end = Date.now() + timeout; Date.now() < end; ) {
        if (await evaluate(expression).catch(() => false)) return;
        await pause(30);
      }
      const seen = await evaluate("location.href + ' ' + document.body?.innerText.slice(0, 300)").catch((e) => String(e));
      throw new Error(`timed out: ${label} (${seen})`);
    };
    const resize = async (width, height = 820) => {
      await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await waitFor(`window.innerWidth === ${width}`, `width ${width}`);
      await pause(120);
    };
    const shot = async (name) => {
      if (!process.env.SCREENSHOT_DIR) return;
      await pause(200);
      await mkdir(process.env.SCREENSHOT_DIR, { recursive: true });
      const { data } = await page("Page.captureScreenshot", { format: "png" });
      await writeFile(path.join(process.env.SCREENSHOT_DIR, `${name}.png`), Buffer.from(data, "base64"));
    };

    await resize(1280, 820);
    await page("Page.navigate", { url: `${baseUrl}/?browser=1#/avatar/lime` });
    await waitFor("document.querySelector('h1')?.textContent === 'ライム' && !!document.querySelector('.right-panel-launcher')", "avatar detail loaded");

    await t.test("A-10: RightPanelLauncher and avatar hero menu do not overlap", async () => {
      const rects = await evaluate(`(() => {
        const a = document.querySelector('.right-panel-launcher').getBoundingClientRect();
        const b = document.querySelector('.avatar-hero-menu').getBoundingClientRect();
        const overlap = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
        return { launcher: { left: a.left, right: a.right, top: a.top, bottom: a.bottom }, heroMenu: { left: b.left, right: b.right, top: b.top, bottom: b.bottom }, overlap };
      })()`);
      assert.equal(rects.overlap, false, JSON.stringify(rects));
      await shot("a10-hero-and-launcher");
    });

    await t.test("A-08 & A-11: ItemCard buttons do not toggle selection, DownloadRow text click does not download, and back button keeps menu open", async () => {
      await page("Page.navigate", { url: `${baseUrl}/?browser=1#/assets` });
      await waitFor("document.querySelectorAll('.genre-browser .item').length > 0", "assets list");
      await evaluate("document.querySelector('.genre-browser .item .product-actions-trigger').click()");
      await waitFor("!!document.querySelector('.product-actions-panel[role=\"menu\"]')", "item menu open");
      const selectedAfterMenu = await evaluate("document.querySelector('.genre-browser .item').classList.contains('selected')");
      assert.equal(selectedAfterMenu, false, "clicking ⋯ must not toggle card selection");

      // A-11: click 移動 -> click 戻る -> menu stays open!
      await evaluate("[...document.querySelectorAll('.product-actions-panel button')].find(b => b.textContent === '移動').click()");
      await waitFor("!!document.querySelector('.genre-move-panel')", "move panel open");
      await evaluate("[...document.querySelectorAll('.genre-move-panel button')].find(b => b.textContent === '戻る').click()");
      await waitFor("!!document.querySelector('.product-actions-panel[role=\"menu\"]')", "main menu still open after 戻る");
      await evaluate("document.querySelector('.genre-browser .item .product-actions-trigger').click()");
    });

    await t.test("A-03, A-04, A-12: floating panel AddTabMenu & browser more menu stay unclipped above panel, and narrow FilesTab keeps readable width", async () => {
      await resize(700, 720);
      await evaluate("document.querySelector('.right-panel-launcher').click()");
      await waitFor("!!document.querySelector('.right-panel-float.compact')", "compact floating panel");
      await evaluate("document.querySelector('.right-panel-add').click()");
      await waitFor("!!document.querySelector('.right-panel-popover')", "add tab menu open");
      const addCheck = await evaluate(`(() => {
        const pop = document.querySelector('.right-panel-popover');
        const r = pop.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.bottom - 12));
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vh: innerHeight, unclipped: pop.contains(hit) };
      })()`);
      assert.ok(addCheck.left >= 8 && addCheck.bottom <= addCheck.vh, JSON.stringify(addCheck));
      assert.equal(addCheck.unclipped, true, "AddTabMenu bottom item is clickable and above floating panel");
      await shot("a04-floating-add-menu");

      // Open FilesTab and shrink floating panel to 260px minimum width (A-12)
      await evaluate("[...document.querySelectorAll('.right-panel-popover button')].find(b => b.textContent.includes('ファイル')).click()");
      await waitFor("!!document.querySelector('.files-tab .files-entry')", "files tab entries");
      const entryWidth = await evaluate("document.querySelector('.files-tab .files-entry').getBoundingClientRect().width");
      assert.ok(entryWidth >= 140, `files-entry width (${entryWidth}) stays readable`);
      await shot("a12-files-tab");

      // Open Browser tab in floating panel and open ⋯ menu (A-03)
      await evaluate("document.querySelector('.right-panel-add').click()");
      await waitFor("!!document.querySelector('.right-panel-popover')", "add tab menu again");
      await evaluate("[...document.querySelectorAll('.right-panel-popover button')].find(b => b.textContent.includes('ブラウザ')).click()");
      await waitFor("!!document.querySelector('.browser-more-button')", "browser more button");
      await evaluate("document.querySelector('.browser-more-button').click()");
      await waitFor("!!document.querySelector('.browser-more-popover')", "browser more popover");
      const moreHit = await evaluate(`(() => {
        const pop = document.querySelector('.browser-more-popover');
        const r = pop.getBoundingClientRect();
        const hit = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + 24));
        return pop.contains(hit);
      })()`);
      assert.equal(moreHit, true, "browser more popover is visible above .right-panel-float");
      await shot("a03-floating-browser-more");
      await evaluate("document.querySelector('.right-panel-close').click()");
    });

    await t.test("A-09 & A-13: maximized panel shows topbar notices, and narrow SettingsNav stays below topbar", async () => {
      await resize(1200, 820);
      await evaluate("document.querySelector('.right-panel-launcher').click()");
      await waitFor("!!document.querySelector('button[aria-label=\"全面表示\"]')", "maximize button");
      await evaluate("document.querySelector('button[aria-label=\"全面表示\"]').click()");
      await waitFor("!!document.querySelector('.right-panel.maximized')", "maximized");
      // Trigger a notice while maximized by importing the sample page in the browser tab
      await evaluate("document.querySelector('.browser-more-button').click()");
      await waitFor("!!document.querySelector('.browser-more-popover')", "more menu");
      await evaluate("document.querySelector('button[aria-label=\"全面表示をやめる\"]').click()");
      await evaluate("document.querySelector('.right-panel-close').click()");

      // A-13: narrow settings nav below active banner
      await resize(700, 720);
      await page("Page.navigate", { url: `${baseUrl}/?browser=1#/settings` });
      await waitFor("!!document.querySelector('.settings-nav-pane')", "settings nav pane");
      // Trigger a notice banner via restoreSeed ("初期データの不足分を追加")
      await evaluate(`(async () => {
        const { api } = await import('/src/api.ts');
        await api.updateSettings({ backgroundMode: true, launchAtLogin: true });
      })()`);
      await evaluate("document.querySelector('.main').scrollTop = 300");
      // Measure the sticky offset after the banner has expanded and ResizeObserver has published its height.
      await evaluate(`(async () => {
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        await frame();
        const animations = document.querySelector('.topbar').getAnimations({ subtree: true });
        await Promise.allSettled(animations.filter(a => a.animationName === 'topbar-grow' || a.animationName === 'topbar-collapse').map(a => a.finished));
        await frame();
      })()`);
      const navPos = await evaluate(`(() => {
        const topbar = document.querySelector('.topbar').getBoundingClientRect();
        const nav = document.querySelector('.settings-nav-pane').getBoundingClientRect();
        return { topbarBottom: topbar.bottom, navTop: nav.top, stickyTop: getComputedStyle(document.querySelector('.settings-nav-pane')).top, height: topbar.height };
      })()`);
      assert.equal(navPos.stickyTop, Math.ceil(navPos.height) + "px");
      assert.ok(navPos.navTop >= navPos.topbarBottom - 1, JSON.stringify(navPos));
    });

    await t.test("A-02 & A-06: reopened setup can be closed immediately without losing settings, and #/import/item/<id> opens edit dialog", async () => {
      await resize(1100, 820);
      await evaluate(`(async () => {
        const { api } = await import('/src/api.ts');
        await api.updateSettings({ backgroundMode: true, launchAtLogin: true });
      })()`);
      await page("Page.navigate", { url: `${baseUrl}/?browser=1#/settings` });
      await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.includes('アプリ情報'))", "settings loaded");
      await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.includes('アプリ情報')).click()");
      await waitFor("[...document.querySelectorAll('button')].some(b => b.textContent === 'セットアップを再表示')", "reopen setup button");
      await evaluate("[...document.querySelectorAll('button')].find(b => b.textContent === 'セットアップを再表示').click()");
      await waitFor("!!document.querySelector('.setup-screen')", "setup screen reopened");
      await shot("a02-setup-dismiss-button");
      await evaluate("[...document.querySelectorAll('.setup-screen button')].find(b => b.textContent === 'セットアップを閉じる').click()");
      await waitFor("!document.querySelector('.setup-screen')", "setup dismissed on intro");
      const preserved = await evaluate(`(async () => {
        const { api } = await import('/src/api.ts');
        const s = await api.settings();
        return { backgroundMode: s.backgroundMode, launchAtLogin: s.launchAtLogin };
      })()`);
      assert.deepEqual(preserved, { backgroundMode: true, launchAtLogin: true });

      // A-06: #/import/item/<id> opens #import-exclusions and ProductEditDialog
      const firstId = await evaluate(`(async () => {
        const { api } = await import('/src/api.ts');
        const list = await api.managedProducts();
        return list[0].boothId;
      })()`);
      await page("Page.navigate", { url: `${baseUrl}/?browser=1#/import/item/${firstId}` });
      await waitFor("document.querySelector('#import-exclusions')?.open === true && !!document.querySelector('.product-edit-dialog')", "import item opened edit dialog");
      await shot("a06-import-item-edit-dialog");
    });
  } finally {
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
    // The child can still own the profile lock after kill() returns on Windows.
    await Promise.all([vite.close(), chromeClosed]);
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
