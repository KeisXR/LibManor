import assert from "node:assert/strict";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";

function resetTauriMocks() {
  if (typeof globalThis.window === "object" && globalThis.window) {
    clearMocks();
    delete globalThis.window.__TAURI_INTERNALS__;
    delete globalThis.window.__TAURI_EVENT_PLUGIN_INTERNALS__;
  }
  delete globalThis.__TAURI_INTERNALS__;
  delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
}

function setupDom(url = "http://localhost:1420/") {
  resetTauriMocks();
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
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
    value: { userAgent: "test" },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

function buttonByText(text) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
}

function createTestServer() {
  return createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await tick(20);
  }
}

test("only the bundled LibManor name selects the new release links", async () => {
  setupDom();
  const icon = document.createElement("link");
  icon.rel = "icon";
  icon.href = "/vrclibman.svg";
  document.head.appendChild(icon);
  let name = "VRCLibMan";
  mockIPC((cmd) => cmd === "plugin:app|name" ? name : undefined);
  const server = await createTestServer();
  try {
    const product = await server.ssrLoadModule("/src/desktopProduct.ts");
    await product.loadProductName();
    assert.equal(product.unityProductName(), "VRCLibMan");
    assert.equal(product.repositoryUrl(), "https://github.com/KeisXR/VRCLibMan");
    assert.equal(icon.href, "/vrclibman.svg");
    const help = await server.ssrLoadModule("/src/helpLinks.ts");
    assert.equal(help.howToUseUrl(), "https://github.com/KeisXR/VRCLibMan/blob/main/how-to-use.md");
    name = "LibManor";
    await product.loadProductName();
    assert.equal(document.title, name);
    assert.equal(product.unityProductName(), "LibManor");
    assert.equal(icon.href, "/libmanor.svg");
    assert.equal(help.howToUseUrl(), "https://github.com/KeisXR/LibManor/blob/main/how-to-use.md");
    assert.equal(product.repositoryUrl(), "https://github.com/KeisXR/LibManor");
    name = "LibManor Preview";
    await product.loadProductName();
    assert.equal(document.title, name);
    assert.equal(product.isLibManor(), true);
    assert.equal(product.unityProductName(), "LibManor");
    assert.equal(icon.href, "/libmanor.svg");
    assert.equal(product.repositoryUrl(), "https://github.com/KeisXR/LibManor");
    name = "VRCLibMan";
    await product.loadProductName();
    assert.equal(document.title, name);
    assert.equal(product.isLibManor(), false);
    assert.equal(product.unityProductName(), "VRCLibMan");
    assert.equal(icon.href, "/vrclibman.svg");
  } finally {
    resetTauriMocks();
    await server.close();
  }
});

test("main.tsx mounts only LibraryMigration when ?libraryMigration=1 is set", async () => {
  setupDom("http://localhost:1420/?libraryMigration=1");
  const invoked = [];
  mockIPC(
    (cmd, args) => {
      invoked.push({ cmd, args });
      if (cmd === "library_migration_status") {
        return {
          kind: "ready",
          message: "旧 VRCLibMan のデータが見つかりました。",
          choices: [{ source: "legacy", bytes: 50 * 1024 * 1024, files: 12, error: null }],
        };
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );
  const { act } = await import("react");
  const server = await createTestServer();
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    await server.ssrLoadModule("/src/components/LibraryMigration.tsx");
    await act(async () => {
      await server.ssrLoadModule("/src/main.tsx");
      await waitFor(() => Boolean(document.querySelector(".library-migration-card")));
      await tick(30);
    });
    assert.ok(
      invoked.some((entry) => entry.cmd === "library_migration_status"),
      "calls library_migration_status",
    );
    assert.equal(
      invoked.some((entry) =>
        ["library_stats", "get_settings", "setup_status", "list_avatars"].includes(entry.cmd),
      ),
      false,
      "does not mount main App commands",
    );
    assert.equal(document.querySelector(".app"), null, "main App shell is not mounted");
    assert.ok(document.querySelector(".library-migration-card"), "dedicated migration UI is mounted");
    assert.ok(document.body.textContent.includes("旧 VRCLibMan からデータを引き継ぐ"));
  } finally {
    await tick(30);
    resetTauriMocks();
    await server.close();
  }
});

test("LibraryMigration handles ready explanation, progress counts, double-submit guard, retry, and explicit restart", async () => {
  const win = setupDom("http://localhost:1420/?libraryMigration=1");
  let migrateCalls = 0;
  let restartCalls = 0;
  let closeCalls = 0;
  let resolveFirstMigrate;
  let rejectFirstMigrate;
  let resolveSecondMigrate;

  mockIPC(
    (cmd) => {
      if (cmd === "library_migration_status") {
        return {
          kind: "ready",
          message: "引き継ぎ可能なデータがあります。",
          choices: [{ source: "legacy", bytes: 150 * 1024 * 1024, files: 1234, error: null }],
        };
      }
      if (cmd === "migrate_library") {
        migrateCalls++;
        if (migrateCalls === 1) {
          return new Promise((resolve, reject) => {
            resolveFirstMigrate = resolve;
            rejectFirstMigrate = reject;
          });
        }
        return new Promise((resolve) => {
          resolveSecondMigrate = resolve;
        });
      }
      if (cmd === "restart_after_migration") {
        restartCalls++;
        if (restartCalls === 1) {
          return Promise.reject(new Error("再起動の呼び出しに失敗しました"));
        }
        return Promise.resolve();
      }
      if (cmd === "close_migration_window") {
        closeCalls++;
        return Promise.resolve();
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    const { LibraryMigration } = await server.ssrLoadModule("/src/components/LibraryMigration.tsx");
    await act(async () => {
      root.render(createElement(LibraryMigration));
      await tick();
    });

    const bodyText = document.body.textContent;
    assert.ok(bodyText.includes("1,234 件"), "shows file count");
    assert.ok(bodyText.includes("150.0 MB"), "shows required bytes");
    assert.ok(bodyText.includes("残した状態"), "explains old data is kept");
    assert.ok(bodyText.includes("再ログイン"), "explains possible re-login");
    assert.equal(migrateCalls, 0, "does not start migration automatically");

    // Start migration and attempt double-click immediately
    await act(async () => {
      const btn = buttonByText("データを引き継ぐ");
      assert.ok(btn && !btn.disabled);
      btn.dispatchEvent(new win.Event("click", { bubbles: true }));
      btn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(migrateCalls, 1, "blocks double submission while running");
    assert.ok(buttonByText("引き継ぎ中…")?.disabled, "button is disabled while running");
    assert.ok(buttonByText("終了")?.disabled, "close button is disabled while running");

    // Unrelated progress event should be ignored; library-migration should update counts
    await act(async () => {
      await emit("job-progress", {
        job: "scan",
        current: 99,
        total: 100,
        message: "無関係な作業",
        state: "running",
      });
      await emit("job-progress", {
        job: "library-migration",
        current: 420,
        total: 1234,
        message: "ライブラリをコピーしています",
        state: "running",
      });
      await tick();
    });
    assert.ok(document.body.textContent.includes("ライブラリをコピーしています"));
    assert.ok(document.body.textContent.includes("420 / 1,234 件"));
    assert.equal(document.body.textContent.includes("無関係な作業"), false);
    const bar = document.querySelector('[role="progressbar"]');
    assert.ok(bar, "renders progress bar");
    assert.equal(bar.getAttribute("aria-valuenow"), "34");

    // First attempt fails -> shows error and allows retry
    await act(async () => {
      rejectFirstMigrate(new Error("空き容量が不足しています"));
      await tick();
    });
    assert.ok(
      document.querySelector('[role="alert"]')?.textContent.includes("空き容量が不足しています"),
    );
    assert.equal(restartCalls, 0);

    // Retry succeeds -> waits for explicit user restart button
    await act(async () => {
      const retryBtn = buttonByText("もう一度引き継ぐ");
      assert.ok(retryBtn && !retryBtn.disabled);
      retryBtn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(migrateCalls, 2);
    await act(async () => {
      resolveSecondMigrate();
      await tick();
    });
    assert.equal(restartCalls, 0, "does not auto-restart after migration succeeds");
    assert.ok(document.body.textContent.includes("データの引き継ぎが完了しました"));

    // Explicit restart fails once, then retries cleanly
    await act(async () => {
      const restartBtn = buttonByText("再起動する");
      assert.ok(restartBtn && !restartBtn.disabled);
      restartBtn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(restartCalls, 1);
    assert.ok(
      document.querySelector('[role="alert"]')?.textContent.includes("再起動の呼び出しに失敗しました"),
    );
    await act(async () => {
      const restartBtn = buttonByText("再起動する");
      assert.ok(restartBtn && !restartBtn.disabled);
      restartBtn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(restartCalls, 2);
    assert.equal(closeCalls, 0);
    assert.equal(typeof resolveFirstMigrate, "function");
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("Preview is an explicit copy and two sources require a choice before submitting", async () => {
  const win = setupDom("http://localhost:1420/?libraryMigration=1");
  const calls = [];
  const choices = [
    { source: "preview", bytes: 6 * 1024 * 1024, files: 52, error: null },
    { source: "legacy", bytes: 3 * 1024 * 1024, files: 25, error: null },
  ];
  mockIPC((cmd, args) => {
    if (cmd === "library_migration_status") return { kind: "ready", message: "", choices };
    if (cmd === "migrate_library") calls.push(args);
  }, { shouldMockEvents: true });
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  const click = (button) => act(async () => {
    button.dispatchEvent(new win.Event("click", { bubbles: true }));
    await tick();
  });
  try {
    const { LibraryMigration } = await server.ssrLoadModule("/src/components/LibraryMigration.tsx");
    const render = (key) => act(async () => {
      root.render(createElement(LibraryMigration, { key }));
      await tick();
    });
    await render("both");
    const start = buttonByText("データを引き継ぐ");
    assert.ok(start.disabled);
    const [preview, legacy] = document.querySelectorAll("button[aria-pressed]");
    assert.match(preview.textContent, /LibManor Preview.*52 件/);
    assert.match(legacy.textContent, /VRCLibMan.*25 件/);
    await click(legacy);
    await click(preview);
    assert.equal(legacy.getAttribute("aria-pressed"), "false");
    assert.equal(preview.getAttribute("aria-pressed"), "true");
    assert.equal(start.disabled, false);
    assert.deepEqual(calls, []);
    await click(start);
    assert.deepEqual(calls, [{ source: "preview" }]);
    choices.pop();
    await render("only");
    assert.match(document.querySelector("h1").textContent, /LibManor Preview から/);
    assert.equal(calls.length, 1);
    await click(buttonByText("データを引き継ぐ"));
    assert.deepEqual(calls, [{ source: "preview" }, { source: "preview" }]);
  } finally {
    await act(async () => root.unmount());
    resetTauriMocks();
    await server.close();
  }
});

test("LibraryMigration handles blocked, complete, status-load failure and legacy edit review", async () => {
  const win = setupDom("http://localhost:1420/?libraryMigration=1");
  let mode = "blocked";
  const decisions = [];
  let closeCalls = 0;
  let restartCalls = 0;

  mockIPC(
    (cmd) => {
      if (cmd === "library_migration_status") {
        if (mode === "diverged") {
          return { kind: mode, message: "VRCLibMan のデータが変更されました。", bytes: 0, files: 0 };
        }
        if (mode === "blocked") {
          return {
            kind: "blocked",
            message: "旧 VRCLibMan が起動中のため開始できません。",
            bytes: 0,
            files: 0,
          };
        }
        if (mode === "complete") {
          return {
            kind: "complete",
            message: "データの引き継ぎはすでに完了しています。",
            bytes: 0,
            files: 0,
          };
        }
        return Promise.reject(new Error("状態を読み込めませんでした"));
      }
      if (mode === "diverged") {
        decisions.push(cmd);
        if (cmd === "acknowledge_legacy_changes" && decisions.length === 1) {
          return Promise.reject(new Error("確認中に旧ライブラリが変わりました。"));
        }
      }
      if (cmd === "close_migration_window") {
        closeCalls++;
        return Promise.resolve();
      }
      if (cmd === "restart_after_migration") {
        restartCalls++;
        return Promise.resolve();
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    const { LibraryMigration } = await server.ssrLoadModule("/src/components/LibraryMigration.tsx");

    // 1) blocked: explanation + close button only
    await act(async () => {
      root.render(createElement(LibraryMigration, { key: "blocked" }));
      await tick();
    });
    assert.ok(document.body.textContent.includes("旧 VRCLibMan が起動中のため開始できません。"));
    assert.deepEqual(
      [...document.querySelectorAll("button")].map((b) => b.textContent.trim()),
      ["終了"],
    );
    await act(async () => {
      buttonByText("終了").dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(closeCalls, 1);

    // 2) complete: explanation + restart button only
    mode = "complete";
    await act(async () => {
      root.render(createElement(LibraryMigration, { key: "complete" }));
      await tick();
    });
    assert.ok(document.body.textContent.includes("データの引き継ぎはすでに完了しています。"));
    assert.deepEqual(
      [...document.querySelectorAll("button")].map((b) => b.textContent.trim()),
      ["再起動する"],
    );
    await act(async () => {
      buttonByText("再起動する").dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(restartCalls, 1);

    // 3) status load error: shows error and allows retry / close
    mode = "error";
    await act(async () => {
      root.render(createElement(LibraryMigration, { key: "error" }));
      await tick();
    });
    assert.ok(
      document.querySelector('[role="alert"]')?.textContent.includes("状態を読み込めませんでした"),
    );
    assert.ok(buttonByText("もう一度確認"));
    assert.ok(buttonByText("終了"));

    mode = "diverged";
    await act(async () => {
      root.render(createElement(LibraryMigration, { key: mode }));
      await tick();
    });
    assert.match(document.body.textContent, /引き継ぎ元での変更は取り込まれません/);
    assert.deepEqual([...document.querySelectorAll("button")].map((b) => b.textContent.trim()), [
      "終了", "LibManor のデータで再起動",
    ]);
    assert.deepEqual(decisions, []);
    const confirm = buttonByText("LibManor のデータで再起動");
    await act(async () => {
      confirm.click();
      confirm.click();
      await tick();
    });
    assert.deepEqual(decisions, ["acknowledge_legacy_changes"]);
    assert.match(document.querySelector('[role="alert"]').textContent, /確認中に旧ライブラリ/);
    await act(async () => {
      confirm.click();
      await tick();
    });
    assert.deepEqual(decisions, ["acknowledge_legacy_changes", "acknowledge_legacy_changes", "restart_after_migration"]);
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("AppUpdater hides bridge migration in preview and when libmanor_bridge_platform is null or fails", async () => {
  setupDom("http://localhost:1420/");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    await server.ssrLoadModule("/src/preview/api.ts");
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const beforeInstall = async () => {};

    // Preview mode (no __TAURI_INTERNALS__)
    await act(async () => {
      root.render(
        createElement(
          AppUpdaterProvider,
          { key: "preview" },
          createElement(AppUpdater, { beforeInstall, workInProgress: false }),
        ),
      );
      await tick();
    });
    assert.equal(document.querySelector(".libmanor-bridge-card"), null);

    // Tauri mode with null platform
    mockIPC(
      (cmd) => {
        if (cmd === "updater_status") {
          return {
            revision: 0,
            phase: "unavailable",
            version: null,
            notes: null,
            downloaded: 0,
            total: null,
            error: null,
            message: "このビルドではアプリ内更新は無効です",
          };
        }
        if (cmd === "libmanor_bridge_platform") return null;
        return undefined;
      },
      { shouldMockEvents: true },
    );
    await act(async () => {
      root.render(
        createElement(
          AppUpdaterProvider,
          { key: "null-platform" },
          createElement(AppUpdater, { beforeInstall, workInProgress: false }),
        ),
      );
      await tick();
    });
    assert.equal(document.querySelector(".libmanor-bridge-card"), null);

    // Tauri mode with failing platform check
    await act(async () => {
      root.render(null);
      await tick(50);
    });
    mockIPC(
      (cmd) => {
        if (cmd === "libmanor_bridge_platform") return Promise.reject(new Error("取得失敗"));
        return undefined;
      },
      { shouldMockEvents: true },
    );
    await act(async () => {
      root.render(
        createElement(
          AppUpdaterProvider,
          { key: "reject-platform" },
          createElement(AppUpdater, { beforeInstall, workInProgress: false }),
        ),
      );
      await tick(50);
    });
    assert.equal(document.querySelector(".libmanor-bridge-card"), null);
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("AppUpdater shows Windows bridge migration even when normal updater is unavailable and enforces confirm, beforeInstall, busy guards, and errors", async () => {
  const win = setupDom("http://localhost:1420/");
  let updaterPhase = "unavailable";
  let revision = 0;
  let startCalls = 0;
  let flushCalls = 0;
  let rejectFlush = false;
  let rejectStart = false;
  let resolvePendingStart = null;
  let lastConfirm = "";
  let opened = false;

  mockIPC(
    (cmd) => {
      if (cmd === "get_settings") return { uiUpdateDismissedVersion: "" };
      if (cmd === "updater_status") {
        return {
          revision,
          phase: updaterPhase,
          version: null,
          notes: null,
          downloaded: 0,
          total: null,
          error: null,
          message: "通常の更新は非表示です",
        };
      }
      if (cmd === "libmanor_bridge_platform") return "windows";
      if (cmd === "start_libmanor_migration") {
        startCalls++;
        if (rejectStart) return Promise.reject(new Error("署名を確認できませんでした"));
        return new Promise((resolve) => {
          resolvePendingStart = resolve;
        });
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const { SidebarUpdaterBadge } = await server.ssrLoadModule("/src/components/SidebarUpdaterBadge.tsx");
    const beforeInstall = async () => {
      flushCalls++;
      if (rejectFlush) throw new Error("未保存の設定を保存できませんでした");
    };
    const render = (workInProgress = false) =>
      root.render(
        createElement(
          AppUpdaterProvider,
          null,
          createElement(SidebarUpdaterBadge, { onOpenSettings: () => { opened = true; } }),
          createElement(AppUpdater, { beforeInstall, workInProgress }),
        ),
      );

    await act(async () => {
      render(false);
      await tick();
    });
    const card = document.querySelector(".libmanor-bridge-card");
    assert.ok(card, "shows bridge card even when normal updater is unavailable");
    buttonByText("LibManor への移行").dispatchEvent(new win.Event("click", { bubbles: true }));
    assert.equal(opened, true);
    assert.ok(card.textContent.includes("署名を確認"));
    assert.ok(card.textContent.includes("終了"));

    // Blocked while workInProgress
    await act(async () => {
      render(true);
      await tick();
    });
    assert.ok(buttonByText("新しいアプリへ移行する")?.disabled, "disabled during workInProgress");

    // Blocked while updater is downloading
    await act(async () => {
      render(false);
      revision++;
      updaterPhase = "downloading";
      await emit("updater-changed", {
        revision,
        phase: "downloading",
        version: "1.2.0",
        notes: null,
        downloaded: 100,
        total: 1000,
        error: null,
        message: null,
      });
      await tick();
    });
    assert.ok(buttonByText("新しいアプリへ移行する")?.disabled, "disabled during app update");

    // Return to unavailable
    await act(async () => {
      revision++;
      updaterPhase = "unavailable";
      await emit("updater-changed", {
        revision,
        phase: "unavailable",
        version: null,
        notes: null,
        downloaded: 0,
        total: null,
        error: null,
        message: "通常の更新は非表示です",
      });
      await tick();
    });
    assert.equal(buttonByText("新しいアプリへ移行する")?.disabled, false);

    // Cancel confirmation -> no beforeInstall, no start
    win.confirm = (msg) => {
      lastConfirm = msg;
      return false;
    };
    await act(async () => {
      buttonByText("新しいアプリへ移行する").dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.ok(lastConfirm.includes("署名確認"));
    assert.equal(flushCalls, 0);
    assert.equal(startCalls, 0);

    // Confirm OK, beforeInstall fails -> start is NOT called
    win.confirm = () => true;
    rejectFlush = true;
    await act(async () => {
      buttonByText("新しいアプリへ移行する").dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(flushCalls, 1);
    assert.equal(startCalls, 0);
    assert.ok(
      card.querySelector('[role="alert"]')?.textContent.includes("未保存の設定を保存できませんでした"),
    );

    // beforeInstall OK, start fails -> shows error and remains retryable
    rejectFlush = false;
    rejectStart = true;
    await act(async () => {
      buttonByText("新しいアプリへ移行する").dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(flushCalls, 2);
    assert.equal(startCalls, 1);
    assert.ok(
      card.querySelector('[role="alert"]')?.textContent.includes("署名を確認できませんでした"),
    );

    // Retry succeeds -> shows loading state while pending and blocks double submit
    rejectStart = false;
    await act(async () => {
      const btn = buttonByText("新しいアプリへ移行する");
      btn.dispatchEvent(new win.Event("click", { bubbles: true }));
      btn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(flushCalls, 3);
    assert.equal(startCalls, 2);
    assert.ok(buttonByText("移行を準備しています…")?.disabled);
    await act(async () => {
      resolvePendingStart();
      await tick();
    });
    assert.ok(card.textContent.includes("移行を開始しました。"));
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("AppUpdater shows macOS manual-install bridge guidance and runs confirm + beforeInstall + start_libmanor_migration", async () => {
  const win = setupDom("http://localhost:1420/");
  const events = [];

  mockIPC(
    (cmd) => {
      if (cmd === "updater_status") {
        return {
          revision: 0,
          phase: "idle",
          version: null,
          notes: null,
          downloaded: 0,
          total: null,
          error: null,
          message: null,
        };
      }
      if (cmd === "libmanor_bridge_platform") return "macos";
      if (cmd === "start_libmanor_migration") {
        events.push("start");
        return Promise.resolve();
      }
      return undefined;
    },
    { shouldMockEvents: true },
  );

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    await server.ssrLoadModule("@tauri-apps/api/event");
    const { AppUpdater } = await server.ssrLoadModule("/src/components/AppUpdater.tsx");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");
    const beforeInstall = async () => {
      events.push("beforeInstall");
    };
    win.confirm = (msg) => {
      events.push(`confirm:${msg}`);
      return true;
    };

    await act(async () => {
      root.render(
        createElement(
          AppUpdaterProvider,
          null,
          createElement(AppUpdater, { beforeInstall, workInProgress: false }),
        ),
      );
      await tick();
    });
    const card = document.querySelector(".libmanor-bridge-card");
    assert.ok(card, "shows macOS bridge card even when updater is idle");
    assert.ok(card.textContent.includes("公式配布ページ"));
    assert.ok(card.textContent.includes("手動で導入"));

    await act(async () => {
      const btn = buttonByText("公式配布ページを開く");
      assert.ok(btn && !btn.disabled);
      btn.dispatchEvent(new win.Event("click", { bubbles: true }));
      await tick();
    });
    assert.equal(events.length, 3);
    assert.ok(events[0].startsWith("confirm:") && events[0].includes("公式配布ページ"));
    assert.equal(events[1], "beforeInstall");
    assert.equal(events[2], "start");
    assert.ok(card.textContent.includes("公式配布ページを開きました。"));
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("Unity UI labels follow product edition (LibManor for LibManor/Preview, VRCLibMan for legacy)", async () => {
  const win = setupDom("http://localhost:1420/");
  let currentProduct = "VRCLibMan";
  const notifications = [];
  const confirms = [];
  const sampleProject = {
    id: "proj-1",
    name: "Sample-Avatar",
    path: "D:\\Unity\\Sample-Avatar",
    state: "ok",
    version: "2022.3.22f1",
    kind: "avatar",
    packages: [],
    source: "alcom",
    hidden: false,
    running: "closed",
    editorAvailable: true,
    avatars: [],
    modified: 0,
    thumbnailUrl: null,
    bridgeInstalled: false,
    bridgeNeedsRepair: false,
    bridgeVersion: null,
  };
  const projectList = { projects: [sampleProject], alcomFound: true, alcomPath: "" };

  mockIPC(
    (cmd) => {
      if (cmd === "plugin:app|name") return currentProduct;
      if (cmd === "unity_bridge_status") {
        return {
          enabled: true,
          autoThumb: false,
          folder: "C:\\bridge\\app.vrclibman.unity",
          version: "1.2.0",
          error: null,
        };
      }
      if (cmd === "install_unity_bridge_to_project") return projectList;
      return undefined;
    },
    { shouldMockEvents: true },
  );
  win.confirm = (msg) => {
    confirms.push(msg);
    return true;
  };

  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    const product = await server.ssrLoadModule("/src/desktopProduct.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { UnityBridgeSettings } = await server.ssrLoadModule("/src/components/UnityBridgeSettings.tsx");
    const { UnityBridgePrompt } = await server.ssrLoadModule("/src/components/UnityProjects.tsx");
    const { readFileSync } = await import("node:fs");

    const shell = {
      revision: 0,
      refresh() {},
      notify(message) { notifications.push(message); },
      fail(message) { throw new Error(`unexpected fail: ${message}`); },
      workInProgress: false,
      markAccountLoggedOut() {},
    };

    for (const [appName, expectedUnity] of [
      ["VRCLibMan", "VRCLibMan"],
      ["LibManor", "LibManor"],
      ["LibManor Preview", "LibManor"],
    ]) {
      currentProduct = appName;
      notifications.length = 0;
      confirms.length = 0;
      await product.loadProductName();

      await act(async () => {
        root.render(
          createElement(
            ShellProvider,
            { value: shell },
            createElement(
              "div",
              { key: appName },
              createElement(UnityBridgeSettings, {
                onNotify: shell.notify,
                onFail: shell.fail,
              }),
              createElement(UnityBridgePrompt, {
                scope: "project",
                projects: [sampleProject],
                onInstalled() {},
              }),
            ),
          ),
        );
        await tick(30);
      });

      const body = document.body.textContent;
      assert.ok(body.includes(`Tools > ${expectedUnity}`), `${appName}: help mentions Tools > ${expectedUnity}`);
      assert.ok(body.includes(`「${expectedUnity}」を追加してください`), `${appName}: ALCOM guide mentions ${expectedUnity}`);
      assert.ok(body.includes(`${appName} を更新すると`), `${appName}: app update note uses ${appName}`);
      assert.match(body, /ALCOM や VCC で導入した拡張は自動で置き換わりません/);
      assert.match(body, /「ユーザーパッケージ」→「パッケージを登録」/);
      assert.match(body, /バージョン番号が同じでも通信手順が異なる場合/);
      assert.ok(body.includes(`「${expectedUnity}」のメニューから「パッケージを入れ直す」`));
      assert.match(body, /「再読み込み」を押し、一覧が表示/);
      assert.ok(body.includes(`ファイルのダウンロードは ${appName} 本体で行います`), `${appName}: download note uses ${appName}`);
      if (expectedUnity === "LibManor") {
        assert.equal(body.includes("Tools > VRCLibMan"), false, `${appName}: no legacy Tools > VRCLibMan`);
        assert.equal(body.includes("「VRCLibMan」を追加してください"), false, `${appName}: no legacy ALCOM name`);
      }

      await act(async () => {
        const installBtn = buttonByText("このプロジェクトに追加");
        assert.ok(installBtn && !installBtn.disabled);
        installBtn.dispatchEvent(new win.Event("click", { bubbles: true }));
        await tick(30);
      });
      assert.equal(confirms.length, 1);
      assert.ok(confirms[0].includes(`${appName} の Unity エディタ拡張を追加`), `${appName}: confirm uses ${appName}`);
      assert.deepEqual(notifications, [
        `Sample-Avatar に Unity エディタ拡張を追加しました。Unity を開くと「Tools > ${expectedUnity}」が使えます`,
      ]);
    }

    // ProjectsPage, AssetSetsPage, and SettingsPage use unityProductName() for Unity menus/window
    // while keeping the compatible download staging folder path in SettingsPage.
    const projectsPage = readFileSync("src/pages/ProjectsPage.tsx", "utf8");
    const assetSetsPage = readFileSync("src/pages/AssetSetsPage.tsx", "utf8");
    const settingsPage = readFileSync("src/pages/SettingsPage.tsx", "utf8");
    assert.match(projectsPage, /Unity を開くと「Tools > \$\{unityProductName\(\)\}」が使えます/);
    assert.doesNotMatch(projectsPage, /Tools > VRCLibMan/);
    assert.match(assetSetsPage, /<strong>\{unityProductName\(\)\} → このアバターからマイセットを作る…<\/strong>/);
    assert.doesNotMatch(assetSetsPage, /VRCLibMan → このアバターからマイセットを作る/);
    assert.match(settingsPage, /Unity の中の \{unityProductName\(\)\} ウィンドウを設定します。/);
    assert.match(settingsPage, /ダウンロードフォルダの VRCLibMan 以下から商品別に移動します。/);
  } finally {
    await act(async () => {
      root.unmount();
      await tick(50);
    });
    resetTauriMocks();
    await server.close();
  }
});

test("edition setup distinguishes the running edition, previous counts, zero, missing and unreadable data", async () => {
  setupDom("http://localhost:1420/?editionSetup=1");
  let status;
  const calls = [];
  mockIPC((cmd, args) => {
    if (cmd === "edition_status") return status;
    if (cmd === "edition_action") calls.push(args.action);
  }, { shouldMockEvents: true });
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createTestServer();
  const root = createRoot(document.getElementById("root"));
  try {
    const { EditionSetup } = await server.ssrLoadModule("/src/components/EditionSetup.tsx");
    const render = async (key, data) => {
      status = data;
      await act(async () => { root.render(createElement(EditionSetup, { key })); await tick(); });
    };
    const counts = { assets: 842, avatars: 24, sets: 13, orders: 0 };
    for (const store of [false, true]) {
      await render(String(store), { store, version: "2.2.2", other: "2.2.1", counts,
        previous: { time: Math.floor(Date.now() / 1000), counts: { ...counts, assets: 36 } } });
      const [current, other] = document.querySelectorAll("tbody tr");
      assert.match(current.textContent, /起動中（この画面）.*842 件.*24 体.*13 件.*0 件/);
      assert.match(other.textContent, /前回.*36 件/);
      assert.ok(buttonByText((store ? "Microsoft Store" : "GitHub") + " 版のデータを ZIP に退避"));
      assert.ok(!buttonByText("新しく始める"));
      assert.ok(!buttonByText("このデータで続ける"));
    }
    await render("unknown", { unreadable: true, other: "2.2.1" });
    assert.match(document.querySelector("tbody").textContent, /確認できません.*未確認/);
    assert.doesNotMatch(document.querySelector("tbody").textContent, /0 件/);
    await render("fresh", { fresh: true, counts: null, other: null });
    assert.ok(buttonByText("引き継ぎ用 ZIP を読み込む"));
    assert.ok(buttonByText("新しく始める"));
    assert.deepEqual(calls, []);
  } finally {
    await act(async () => root.unmount());
    await server.close();
    resetTauriMocks();
  }
});
