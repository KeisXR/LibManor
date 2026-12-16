import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

test("pickVanishedBatch keeps mixed-account updates separated so one click never chains across accounts", async () => {
  const { pickVanishedBatch, addVanished, needsLibraryReread } = await server.ssrLoadModule("/src/downloads.ts");

  let list = [];
  list = addVanished(list, {
    boothId: "1001",
    variation: "v1",
    filename: "a1.zip",
    title: "衣装A1",
    accountId: "default",
    generation: 1,
    at: 1000,
  });
  list = addVanished(list, {
    boothId: "2001",
    variation: "v1",
    filename: "b1.zip",
    title: "衣装B1",
    accountId: "acc_111122223333",
    generation: 2,
    at: 1100,
  });
  list = addVanished(list, {
    boothId: "1002",
    variation: "v1",
    filename: "a2.zip",
    title: "衣装A2",
    accountId: "default",
    generation: 1,
    at: 1200,
  });

  // Single update takes only the head item.
  const single = pickVanishedBatch(list, false);
  assert.equal(single.accountId, "default");
  assert.deepEqual(single.chosen.map((f) => f.boothId), ["1001"]);
  assert.deepEqual(single.remaining.map((f) => f.boothId), ["2001", "1002"]);

  // "All" limits to the head item's account, leaving the other account for the next confirmation.
  const batchA = pickVanishedBatch(list, true);
  assert.equal(batchA.accountId, "default");
  assert.deepEqual(batchA.chosen.map((f) => f.boothId), ["1001", "1002"]);
  assert.deepEqual(batchA.remaining.map((f) => f.boothId), ["2001"]);

  // Next confirmation handles account B separately.
  const batchB = pickVanishedBatch(batchA.remaining, true);
  assert.equal(batchB.accountId, "acc_111122223333");
  assert.deepEqual(batchB.chosen.map((f) => f.boothId), ["2001"]);
  assert.deepEqual(batchB.remaining, []);

  // Per-account reread timestamps work independently.
  const lastReread = new Map([["default", 1500]]);
  assert.equal(needsLibraryReread(batchA.chosen, lastReread.get("default") ?? null), false);
  assert.equal(needsLibraryReread(batchB.chosen, lastReread.get("acc_111122223333") ?? null), true);
});

test("download board preserves accountId, generation, and downloadableId through start and status updates", async () => {
  const { EMPTY_DOWNLOADS, startDownload, applyFileStatus, finishDownload } = await server.ssrLoadModule("/src/downloads.ts");

  let board = startDownload(EMPTY_DOWNLOADS, {
    boothId: "5555",
    variation: "標準",
    filename: "item.zip",
    title: "見本",
    accountId: "acc_aaaabbbbcccc",
    generation: 4,
    downloadableId: "998877",
  });
  assert.equal(board.entries[0].accountId, "acc_aaaabbbbcccc");
  assert.equal(board.entries[0].generation, 4);
  assert.equal(board.entries[0].downloadableId, "998877");

  board = applyFileStatus(board, {
    boothId: "5555",
    variation: "標準",
    filename: "item.zip",
    phase: "receiving",
    message: "ダウンロード中",
    received: 100,
    total: 200,
    accountId: "acc_aaaabbbbcccc",
    generation: 5,
  });
  assert.equal(board.entries[0].generation, 5);
  assert.equal(board.entries[0].downloadableId, "998877");

  board = finishDownload(
    board,
    {
      boothId: "5555",
      variation: "標準",
      filename: "item.zip",
      accountId: "acc_aaaabbbbcccc",
      generation: 5,
      downloadableId: "998877",
    },
    { ok: false, message: "error" },
  );
  assert.equal(board.entries[0].phase, "error");
  assert.equal(board.entries[0].accountId, "acc_aaaabbbbcccc");
  assert.equal(board.entries[0].generation, 5);
});

test("mergePanelWebTabs propagates container tab accountColor and accountName", async () => {
  const { defaultRightPanelTabs, mergePanelWebTabs } = await server.ssrLoadModule("/src/rightPanel.ts");

  const base = defaultRightPanelTabs();
  const merged = mergePanelWebTabs(base, [
    { tabId: "tab-1", title: "BOOTH A", loading: false, accountColor: "blue", accountName: "メイン" },
    { tabId: "tab-2", title: "BOOTH B", loading: true, accountColor: "green", accountName: "サブ" },
  ]);
  const webTabs = merged.tabs.filter((tab) => tab.kind === "web");
  assert.equal(webTabs.length, 2);
  assert.equal(webTabs[0].accountColor, "blue");
  assert.equal(webTabs[0].accountName, "メイン");
  assert.equal(webTabs[1].accountColor, "green");
  assert.equal(webTabs[1].accountName, "サブ");

  // Updating color or name produces a new tab state.
  const recolored = mergePanelWebTabs(merged, [
    { tabId: "tab-1", title: "BOOTH A", loading: false, accountColor: "purple", accountName: "メイン改" },
    { tabId: "tab-2", title: "BOOTH B", loading: true, accountColor: "green", accountName: "サブ" },
  ]);
  assert.notEqual(recolored, merged);
  const updated = recolored.tabs.find((tab) => tab.tabId === "tab-1");
  assert.equal(updated.accountColor, "purple");
  assert.equal(updated.accountName, "メイン改");

  // Single-account mode clears color/name back to null.
  const single = mergePanelWebTabs(recolored, [
    { tabId: "tab-1", title: "BOOTH A", loading: false, accountColor: null, accountName: null },
  ]);
  assert.equal(single.tabs.find((tab) => tab.tabId === "tab-1").accountColor, null);
});

test("addVanished keeps same-file failures distinct per account and pickVanishedBatch splits generations on the same slot", async () => {
  const { addVanished, pickVanishedBatch, vanishedKey } = await server.ssrLoadModule("/src/downloads.ts");

  let list = [];
  list = addVanished(list, {
    boothId: "5000",
    variation: "標準",
    filename: "outfit.zip",
    title: "共有衣装",
    accountId: "default",
    generation: 1,
    downloadableId: "111111",
    at: 1000,
  });
  // Same (boothId, variation, filename) failing under Account B must NOT overwrite Account A's entry.
  list = addVanished(list, {
    boothId: "5000",
    variation: "標準",
    filename: "outfit.zip",
    title: "共有衣装",
    accountId: "acc_bbbb22223333",
    generation: 1,
    downloadableId: "222222",
    at: 1100,
  });
  assert.equal(list.length, 2);
  assert.notEqual(vanishedKey(list[0]), vanishedKey(list[1]));

  // Re-adding same account without downloadableId preserves previous downloadableId.
  list = addVanished(list, {
    boothId: "5000",
    variation: "標準",
    filename: "outfit.zip",
    accountId: "default",
    generation: 1,
    at: 1200,
  });
  assert.equal(list.length, 2);
  assert.equal(list[0].downloadableId, "111111");
  assert.equal(list[0].title, "共有衣装");

  // Same account slot with a NEW generation (e.g. after re-login) must NOT be batched with generation 1.
  list = addVanished(list, {
    boothId: "5001",
    variation: "標準",
    filename: "hair.zip",
    title: "別世代の髪",
    accountId: "default",
    generation: 2,
    downloadableId: "333333",
    at: 1300,
  });
  const batchGen1 = pickVanishedBatch(list, true);
  assert.equal(batchGen1.accountId, "default");
  assert.equal(batchGen1.generation, 1);
  assert.deepEqual(batchGen1.chosen.map((item) => `${item.boothId}@${item.accountId}#${item.generation}`), [
    "5000@default#1",
  ]);
  assert.deepEqual(batchGen1.remaining.map((item) => `${item.boothId}@${item.accountId}#${item.generation}`), [
    "5000@acc_bbbb22223333#1",
    "5001@default#2",
  ]);
});

test("addVanished separates generation 5 and 6 for the exact same file without inheriting old downloadableId, and rereadCacheKey includes generation", async () => {
  const { addVanished, vanishedKey, rereadCacheKey } = await server.ssrLoadModule("/src/downloads.ts");

  let list = [];
  list = addVanished(list, {
    boothId: "8800",
    variation: "標準",
    filename: "same.zip",
    title: "同一ファイル",
    accountId: "default",
    generation: 5,
    downloadableId: "555555",
    at: 1000,
  });
  list = addVanished(list, {
    boothId: "8800",
    variation: "標準",
    filename: "same.zip",
    title: "同一ファイル",
    accountId: "default",
    generation: 6,
    at: 2000,
  });

  assert.equal(list.length, 2, "generation 5 and 6 on the same slot/file must stay distinct");
  assert.notEqual(vanishedKey(list[0]), vanishedKey(list[1]));
  assert.equal(list[0].generation, 5);
  assert.equal(list[0].downloadableId, "555555");
  assert.equal(list[1].generation, 6);
  assert.equal(list[1].downloadableId, undefined, "generation 6 must NOT inherit generation 5's old downloadableId");

  assert.equal(rereadCacheKey(null, 5), null);
  assert.equal(rereadCacheKey("", 5), null);
  assert.notEqual(rereadCacheKey("default", 5), rereadCacheKey("default", 6));
});

test("SidebarDownloads retry forwards accountId, generation, and downloadableId", async () => {
  const { parseHTML } = await import("linkedom");
  const { createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");

  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  globalThis.HTMLElement = dom.HTMLElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const { ShellProvider } = await server.ssrLoadModule("/src/App.tsx");
    const { SidebarDownloads } = await server.ssrLoadModule("/src/components/SidebarDownloads.tsx");
    const { DownloadsProvider } = await server.ssrLoadModule("/src/useDownloads.tsx");

    let retried = null;
    const shell = {
      revision: 0,
      refresh() {},
      notify() {},
      fail() {},
      builtinBrowser: true,
      refreshAccount() {},
      workInProgress: false,
      searchQuery: "",
      setSearchQuery() {},
    };
    const value = {
      board: {
        seq: 1,
        entries: [
          {
            key: "9000\u001f標準\u001ffailed.zip",
            boothId: "9000",
            variation: "標準",
            filename: "failed.zip",
            title: "失敗衣装",
            accountId: "acc_1234567890ab",
            generation: 5,
            downloadableId: "777777",
            phase: "error",
            message: "通信に失敗しました",
            received: null,
            total: null,
            path: null,
            seq: 1,
          },
        ],
      },
      active: 0,
      start(target) {
        retried = target;
      },
      clearFinished() {},
      clearFailed() {},
      removeEntry() {},
      reveal() {},
      vanished: [],
      updateVanished() {},
      dismissVanished() {},
    };

    const host = dom.document.getElementById("root");
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(
          ShellProvider,
          { value: shell },
          createElement(DownloadsProvider, { value }, createElement(SidebarDownloads)),
        ),
      );
    });
    const trigger = host.querySelector(".sidebar-downloads-button");
    await act(async () => {
      trigger.click();
    });
    const retryBtn = host.querySelector(".download-popover-retry");
    assert.ok(retryBtn, "retry button should render for failed entry");
    await act(async () => {
      retryBtn.click();
    });
    assert.deepEqual(retried, {
      boothId: "9000",
      variation: "標準",
      filename: "failed.zip",
      title: "失敗衣装",
      accountId: "acc_1234567890ab",
      generation: 5,
      downloadableId: "777777",
    });
    await act(async () => {
      root.unmount();
    });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
});
