import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

function installDom(url = "http://localhost:1420/") {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "HTMLInputElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
    "EventTarget",
    "FocusEvent",
    "MouseEvent",
    "KeyboardEvent",
    "PointerEvent",
    "MutationObserver",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
    }
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

test("Category D: D-1 through D-7 safety, feedback, prompts, progress, downloads, and empty states", async (t) => {
  const window = installDom("http://localhost:1420/");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 15));
  const freshRoot = () => {
    document.body.innerHTML = '<div id="root"></div>';
    return createRoot(document.getElementById("root"));
  };

  try {
    const noticeMod = await server.ssrLoadModule("/src/notice.ts");
    const downloadsMod = await server.ssrLoadModule("/src/downloads.ts");
    const progressMod = await server.ssrLoadModule("/src/progress.ts");
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { DownloadsProvider } = await server.ssrLoadModule("/src/useDownloads.tsx");
    const { AssetUpdatePrompt } = await server.ssrLoadModule("/src/components/AssetUpdatePrompt.tsx");
    const { ProgressStripBar } = await server.ssrLoadModule("/src/components/ProgressStripBar.tsx");
    const { ImportPage } = await server.ssrLoadModule("/src/pages/ImportPage.tsx");
    const { SidebarDownloads } = await server.ssrLoadModule("/src/components/SidebarDownloads.tsx");
    const { ProductExclusions } = await server.ssrLoadModule("/src/components/ProductExclusions.tsx");
    const { SettingsPage } = await server.ssrLoadModule("/src/pages/SettingsPage.tsx");
    const { AppUpdaterProvider } = await server.ssrLoadModule("/src/useAppUpdater.ts");

    await t.test("D-1: banners separate error and notice slots, queue important notices, and mark ErrorBanner with role=alert", () => {
      assert.equal(noticeMod.noticeDuration(), 3000);
      assert.equal(noticeMod.noticeDuration({ action: { label: "元に戻す", run: () => {} } }), 7000);

      // 操作ボタン付き通知が出ている間に別通知が来ても直近の通知を見せつつ前の Undo 通知を退避して復元する。
      let slot = { current: null, queue: [] };
      const undo = { id: 1, message: "除外しました", action: { label: "元に戻す", run: () => {} } };
      const dl = { id: 2, message: "DL完了しました", action: { label: "保存先を開く", run: () => {} } };
      slot = noticeMod.enqueueNotice(slot, undo);
      slot = noticeMod.enqueueNotice(slot, dl);
      assert.equal(slot.current.id, 2);
      assert.equal(slot.queue.length, 1);
      slot = noticeMod.advanceBanner(slot, 2);
      assert.equal(slot.current.id, 1);
      assert.equal(slot.queue.length, 0);

      // エラーも複数発生時は直近を前面に出しつつ前のエラーをキューに保持する。
      let errSlot = { current: null, queue: [] };
      errSlot = noticeMod.enqueueError(errSlot, { id: 10, message: "最初の失敗" });
      errSlot = noticeMod.enqueueError(errSlot, { id: 11, message: "次の失敗" });
      assert.equal(errSlot.current.message, "次の失敗");
      assert.equal(errSlot.queue.length, 1);
      errSlot = noticeMod.advanceBanner(errSlot, 11);
      assert.equal(errSlot.current.message, "最初の失敗");

      const noticeTsx = readFileSync("src/components/NoticeBanner.tsx", "utf8");
      assert.match(noticeTsx, /className="banner error" role="alert"/);
      assert.match(noticeTsx, /banner-pinned-badge/);
    });

    await t.test("D-2: destructive and external-file writes use confirmAction or Undo, and Unity thumb requires overwrite confirmation", () => {
      const projectsPage = readFileSync("src/pages/ProjectsPage.tsx", "utf8");
      const unityProjects = readFileSync("src/components/UnityProjects.tsx", "utf8");
      const agentClients = readFileSync("src/components/AgentClients.tsx", "utf8");
      const knowledgeEditor = readFileSync("src/components/KnowledgeEditor.tsx", "utf8");
      const unityBridgeRs = readFileSync("src-tauri/src/unity_bridge.rs", "utf8");
      const libraryWindowCs = readFileSync(
        "src-tauri/unity-package/app.vrclibman.unity/Editor/LibraryWindow.cs",
        "utf8",
      );
      const bridgeCs = readFileSync(
        "src-tauri/unity-package/app.vrclibman.unity/Editor/Bridge.cs",
        "utf8",
      );

      for (const [name, src] of [
        ["ProjectsPage.tsx", projectsPage],
        ["UnityProjects.tsx", unityProjects],
        ["AgentClients.tsx", agentClients],
        ["KnowledgeEditor.tsx", knowledgeEditor],
      ]) {
        assert.doesNotMatch(src, /window\.confirm\(/, `${name} must use confirmAction`);
        assert.match(src, /confirmAction\(/, `${name} calls confirmAction`);
      }

      assert.match(projectsPage, /Packages\/manifest\.json に \$\{productName\} の Unity エディタ拡張を追加/);
      assert.match(projectsPage, /を一覧から消しますか/);
      assert.match(projectsPage, /の結び付けを外しました/);
      assert.match(projectsPage, /の結び付けを元に戻しました/);

      assert.match(unityProjects, /Packages\/manifest\.json に \$\{productName\} の Unity エディタ拡張を追加/);
      assert.match(unityProjects, /の結び付けを外しました/);
      assert.match(unityProjects, /の結び付けを元に戻しました/);

      assert.match(agentClients, /設定ファイルに \$\{productName\} を足します/);
      assert.match(agentClients, /設定ファイルから \$\{productName\} を外します/);
      assert.match(agentClients, /\$\{productName\} の手順書（SKILL）を入れます/);
      assert.match(agentClients, /\$\{productName\} の手順書（SKILL）を外します/);
      assert.doesNotMatch(agentClients, /SKILL ファイルを(書き込み|削除)/);

      assert.match(knowledgeEditor, /へ移動しますか？/);
      assert.match(knowledgeEditor, /から外しました/);
      assert.match(knowledgeEditor, /に戻しました/);

      assert.match(unityBridgeRs, /overwrite:\s*Option<bool>/);
      assert.match(unityBridgeRs, /allow_manual_thumb_overwrite/);
      assert.match(bridgeCs, /public bool overwrite;/);
      assert.match(libraryWindowCs, /EditorUtility\.DisplayDialog/);
      assert.match(libraryWindowCs, /result\.reason == "manual"/);
    });

    await t.test("D-3 & D-5: AssetUpdatePrompt focuses dialog safely and dismisses one item at a time", async () => {
      const origFocus = window.HTMLElement.prototype.focus;
      let lastFocused = null;
      window.HTMLElement.prototype.focus = function () {
        lastFocused = this;
      };
      let vanished = [
        { boothId: "1001", variation: "通常", filename: "first.zip", title: "最初の衣装", at: 1 },
        { boothId: "1002", variation: "通常", filename: "second.zip", title: "次の衣装", at: 2 },
      ];
      const updated = [];
      const root = freshRoot();
      const render = async () => {
        const value = {
          board: downloadsMod.EMPTY_DOWNLOADS,
          active: 0,
          start() {},
          clearFinished() {},
          clearFailed() {},
          removeEntry() {},
          reveal() {},
          vanished,
          updateVanished(all) {
            updated.push(all);
          },
          dismissVanished(all = false) {
            vanished = all ? [] : vanished.slice(1);
          },
        };
        await act(async () => {
          root.render(createElement(DownloadsProvider, { value }, createElement(AssetUpdatePrompt)));
        });
      };
      try {
        await render();
        const dialog = document.querySelector(".asset-update-prompt");
        assert.ok(dialog);
        // 主ボタン「更新する」へ自動フォーカスしないこと（ダイアログ枠へフォーカス）。
        assert.equal(lastFocused === dialog, true, `expected focus on dialog, got ${lastFocused?.tagName}`);
        const buttons = [...dialog.querySelectorAll("button")].map((b) => b.textContent);
        assert.deepEqual(buttons, ["更新する", "すべて更新する（2件）", "この件は更新しない", "すべて更新しない"]);

        // Escape は現在の 1 件だけを閉じ、残り 1 件は残る。
        await act(async () => {
          const ev = new window.Event("keydown", { bubbles: true, cancelable: true });
          ev.key = "Escape";
          window.dispatchEvent(ev);
        });
        assert.equal(vanished.length, 1);
        assert.equal(vanished[0].boothId, "1002");
        await render();
        assert.equal(document.querySelector(".asset-update-prompt strong")?.textContent, "次の衣装");
        assert.deepEqual(
          [...document.querySelectorAll(".asset-update-prompt button")].map((b) => b.textContent),
          ["更新する", "閉じる"],
        );
        assert.deepEqual(updated, []);
      } finally {
        window.HTMLElement.prototype.focus = origFocus;
        await act(async () => root.unmount());
      }
    });

    await t.test("D-4: ProgressStripBar exposes source link and cancel button, and import controls stay active via progressBoard", async () => {
      window.location = new URL("http://localhost:1420/#/avatars");
      let cancelledJob = null;
      const board = progressMod.applyProgress(
        progressMod.EMPTY_PROGRESS,
        { job: "browser-library", current: 2, total: 10, message: "ライブラリを読み込んでいます 2 / 10", state: "running" },
        100,
      );
      const strip = progressMod.progressStrip(board);
      const root = freshRoot();
      try {
        await act(async () => {
          root.render(
            createElement(ProgressStripBar, {
              strip,
              onCancel: (job) => {
                cancelledJob = job;
              },
            }),
          );
        });
        const link = document.querySelector(".progress-link");
        assert.equal(link?.getAttribute("href"), "#/import");
        assert.equal(link?.textContent, "インポートを開く");
        const cancelBtn = document.querySelector(".progress-cancel");
        assert.equal(cancelBtn?.textContent, "中止");
        await act(async () => {
          cancelBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
        });
        assert.equal(cancelledJob, "browser-library");

        // 別画面からインポート画面に戻った直後でも progressBoard から実行中と中止ボタンを維持する。
        const shell = {
          revision: 0,
          refresh() {},
          notify() {},
          fail() {},
          builtinBrowser: true,
          refreshAccount() {},
          workInProgress: true,
          progressBoard: board,
          searchQuery: "",
          setSearchQuery() {},
        };
        const prevIntegration = api.integrationStatus;
        api.integrationStatus = async () => ({
          mode: "browser",
          paired: false,
          libraryComplete: true,
          expectedExtensionVersion: "0.9.9",
          extensionVersion: null,
          extensionLastSeenAt: null,
          extensionImport: null,
          browserImport: null,
        });
        try {
          await act(async () => {
            root.render(createElement(ShellProvider, { value: shell }, createElement(ImportPage)));
            await new Promise((resolve) => setTimeout(resolve, 60));
          });
          const walkBtn = [...document.querySelectorAll("button")].find(
            (b) => b.textContent === "新しい商品を取り込む" || b.textContent === "すべて取り込む" || b.textContent === "すべて取り込んで分類する",
          );
          const stopBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "中止");
          assert.equal(walkBtn?.disabled, true);
          assert.equal(stopBtn?.disabled, false);
          assert.ok(document.querySelector('[role="progressbar"]'), "inline ProgressTrack renders while running");
        } finally {
          api.integrationStatus = prevIntegration;
        }

        const unityDialogSrc = readFileSync("src/components/UnityOpenDialog.tsx", "utf8");
        assert.match(unityDialogSrc, /<ProgressTrack/);
        const handoffRs = readFileSync("src-tauri/src/unity_handoff.rs", "utf8");
        assert.match(handoffRs, /ProgressGuard::new\(\s*app\.clone\(\),\s*if desktop \{\s*"unity-prepare"/);
        assert.match(unityDialogSrc, /progress\.job !== "unity-prepare"/);
      } finally {
        await act(async () => root.unmount());
      }
    });

    await t.test("D-6: SidebarDownloads retries failed items and separates clearing done vs failed items", async () => {
      const doneTarget = { boothId: "1", variation: "", filename: "ok.zip", title: "成功商品" };
      const errTarget = { boothId: "2", variation: "通常", filename: "bad.zip", title: "失敗商品" };
      let board = downloadsMod.finishDownload(downloadsMod.startDownload(downloadsMod.EMPTY_DOWNLOADS, doneTarget), doneTarget, { ok: true, path: "/lib/ok.zip" });
      board = downloadsMod.finishDownload(downloadsMod.startDownload(board, errTarget), errTarget, { ok: false, message: "通信エラー" });

      let retried = null;
      let clearedDone = 0;
      let clearedFailed = 0;
      let removedKey = null;
      const value = {
        board,
        active: 0,
        start(target) {
          retried = target;
        },
        clearFinished() {
          clearedDone += 1;
        },
        clearFailed() {
          clearedFailed += 1;
        },
        removeEntry(key) {
          removedKey = key;
        },
        reveal() {},
        vanished: [],
        updateVanished() {},
        dismissVanished() {},
      };

      const root = freshRoot();
      try {
        await act(async () => {
          // 「商品を開く」の失敗を出すために、一覧はシェルの fail を使う。
          const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
          root.render(
            createElement(
              ShellProvider,
              { value: { fail() {} } },
              createElement(DownloadsProvider, { value }, createElement(SidebarDownloads, { compact: false })),
            ),
          );
        });
        await act(async () => {
          document.querySelector(".sidebar-downloads-button").dispatchEvent(new window.Event("click", { bubbles: true }));
        });
        const retryBtn = document.querySelector(".download-popover-retry");
        assert.equal(retryBtn?.textContent, "再試行");
        await act(async () => {
          retryBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
        });
        assert.deepEqual(retried, errTarget);

        const dismissBtn = document.querySelector(".download-popover-dismiss");
        await act(async () => {
          dismissBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
        });
        assert.equal(removedKey, downloadsMod.downloadKey(errTarget));

        const clearDoneBtn = [...document.querySelectorAll(".download-popover-head button")].find((b) => b.textContent === "完了した項目を消す");
        const clearFailBtn = [...document.querySelectorAll(".download-popover-head button")].find((b) => b.textContent === "失敗した項目を消す");
        assert.equal(clearDoneBtn?.disabled, false);
        assert.ok(clearFailBtn);
        await act(async () => {
          clearDoneBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
          clearFailBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
        });
        assert.equal(clearedDone, 1);
        assert.equal(clearedFailed, 1);
      } finally {
        await act(async () => root.unmount());
      }
    });

    await t.test("D-7: ProductExclusions error retry, SettingsPage folder commit without typing spam, and remoteAutoSync off notice", async () => {
      window.location = new URL("http://localhost:1420/#/settings");
      const original = { ...api };
      const root = freshRoot();
      try {
        let failOnce = true;
        api.managedProducts = async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("一覧取得エラー");
          }
          return [{ boothId: "999", title: "復帰商品", shop: "ショップ", category: "outfit", excluded: false }];
        };
        const shell = {
          revision: 0,
          refresh() {},
          notify() {},
          fail() {},
          builtinBrowser: false,
          refreshAccount() {},
          workInProgress: false,
          searchQuery: "",
          setSearchQuery() {},
        };
        await act(async () => {
          root.render(createElement(ShellProvider, { value: shell }, createElement(ProductExclusions)));
          await tick();
        });
        assert.match(document.body.textContent, /商品の一覧を読み込めませんでした/);
        const retryBtn = [...document.querySelectorAll("button")].find((b) => b.textContent === "もう一度読み込む");
        assert.ok(retryBtn);
        await act(async () => {
          retryBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
          await tick();
        });
        assert.match(document.body.textContent, /復帰商品/);

        Object.assign(api, original);
        const baseSettings = { ...(await original.settings()), libraryFolder: "C:/Lib", remoteLibraryFolder: "Z:/Remote", remoteAutoSync: true };
        const patches = [];
        const scanned = [];
        const notices = [];
        api.settings = async () => ({ ...baseSettings });
        api.updateSettings = async (patch) => {
          patches.push(patch);
          Object.assign(baseSettings, patch);
          return { ...baseSettings };
        };
        api.scanLibrary = async (folder) => {
          scanned.push(folder);
          return { indexed: 1, linked: 1, truncated: false };
        };
        const settingsShell = {
          ...shell,
          notify(msg, action, options) {
            notices.push({ msg, action, options });
          },
        };
        await act(async () => {
          root.render(createElement(AppUpdaterProvider, null, createElement(ShellProvider, { value: settingsShell }, createElement(SettingsPage))));
          await tick();
        });
        for (let i = 0; i < 40 && !document.querySelector("#settings-library-folder input"); i++) {
          await act(tick);
        }
        const libInput = document.querySelector("#settings-library-folder input");
        const libProps = Object.keys(libInput).find((key) => key.startsWith("__reactProps$"));
        await act(async () => {
          libInput[libProps].onChange({ target: { value: "C:/New" } });
          await new Promise((r) => setTimeout(r, 350));
        });
        assert.equal(patches.length, 0, "typing into libraryFolder does not fire 300ms autosave");
        assert.equal(scanned.length, 0, "typing does not trigger scanLibrary");
        await act(async () => {
          libInput[libProps].onKeyDown({
            key: "Enter",
            nativeEvent: { isComposing: false },
            preventDefault() {},
            currentTarget: { value: "C:/New" },
          });
          await tick();
        });
        assert.equal(patches.length, 1);
        assert.equal(patches[0].libraryFolder, "C:/New");
        assert.deepEqual(scanned, ["C:/New"]);

        const remoteInput = document.querySelector("#settings-remote-library input");
        const remoteProps = Object.keys(remoteInput).find((key) => key.startsWith("__reactProps$"));
        await act(async () => {
          remoteInput[remoteProps].onChange({ target: { value: "Y:/Remote2" } });
          remoteInput[remoteProps].onBlur({ target: { value: "Y:/Remote2" } });
          await tick();
        });
        assert.ok(
          notices.some((n) => n.msg.includes("リモートへ自動同期") && n.options?.persist === true),
          "changing remoteLibraryFolder while remoteAutoSync is on notifies the user clearly",
        );

        const detailSrc = readFileSync("src/pages/ProjectDetailPage.tsx", "utf8");
        assert.match(detailSrc, /<UnityBridgePrompt[^>]*onDismiss=/);
        const projectsSrc = readFileSync("src/pages/ProjectsPage.tsx", "utf8");
        assert.match(projectsSrc, /絞り込みを解除/);
        const purchasesSrc = readFileSync("src/pages/PurchasesPage.tsx", "utf8");
        assert.match(purchasesSrc, /未所持アバターも表示する/);
        assert.doesNotMatch(purchasesSrc, /所持未登録/);
        assert.match(purchasesSrc, /Chrome \/ Edge を開くと、上の「購入履歴を読み込む」から更新できます/);
      } finally {
        Object.assign(api, original);
        await act(async () => root.unmount());
      }
    });
  } finally {
    await server.close();
  }
});
