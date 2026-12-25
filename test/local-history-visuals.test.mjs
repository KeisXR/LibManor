import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";

const delay = () => new Promise((resolve) => setTimeout(resolve, 10));

const IMG_BODY_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const IMG_BODY_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const IMG_FACE_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
const IMG_FACE_B = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYGBgAAAABAABJzQnCgAAAABJRU5ErkJggg==";
const IMG_MANUAL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

function setupDom(url = "http://127.0.0.1:1420/") {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.location = new URL(url);
  window.history = {
    replaceState: (_state, _title, next) => {
      if (next) window.location.hash = next;
    },
  };
  window.confirm = () => true;
  window.innerWidth = 1280;
  window.innerHeight = 800;
  window.getComputedStyle = () => ({ getPropertyValue: () => "0px" });
  window.getSelection = () => ({ toString: () => "" });
  window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = (id) => clearTimeout(id);

  for (const name of [
    "window",
    "document",
    "location",
    "HTMLElement",
    "Element",
    "Node",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLTextAreaElement",
    "Event",
    "CustomEvent",
    "EventTarget",
    "FocusEvent",
    "MouseEvent",
    "KeyboardEvent",
  ]) {
    if (window[name] !== undefined) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: window[name],
      });
    }
  }
  window.document.hasFocus = () => true;
  Object.defineProperty(window.document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return window;
}

async function clickNode(window, node) {
  assert.ok(node, "click target must exist");
  await act(async () => {
    node.dispatchEvent(new window.Event("click", { bubbles: true }));
    await delay();
  });
}

async function changeControlValue(window, node, value) {
  assert.ok(node, "control target must exist");
  const stringVal = String(value);
  await act(async () => {
    const propsKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
    if (node.tagName === "SELECT") {
      for (const opt of node.querySelectorAll("option")) {
        opt.selected = opt.value === stringVal;
      }
      Object.defineProperty(node, "value", { configurable: true, value: stringVal });
      if (propsKey && typeof node[propsKey]?.onChange === "function") {
        node[propsKey].onChange({ target: node, currentTarget: node });
      } else {
        node.dispatchEvent(new window.Event("change", { bubbles: true }));
      }
    } else {
      const proto = window.HTMLInputElement?.prototype;
      const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
      if (desc?.set) desc.set.call(node, stringVal);
      else node.value = stringVal;
      if (propsKey && typeof node[propsKey]?.onChange === "function") {
        node[propsKey].onChange({ target: node, currentTarget: node });
      } else {
        node.dispatchEvent(new window.Event("input", { bubbles: true }));
        node.dispatchEvent(new window.Event("change", { bubbles: true }));
      }
    }
    await delay();
  });
}

async function toggleCheckbox(window, node, checked) {
  assert.ok(node, "checkbox target must exist");
  await act(async () => {
    node.checked = checked;
    const propsKey = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
    if (propsKey && typeof node[propsKey]?.onChange === "function") {
      node[propsKey].onChange({ target: node, currentTarget: node });
    } else {
      node.dispatchEvent(new window.Event("click", { bubbles: true }));
      node.dispatchEvent(new window.Event("change", { bubbles: true }));
    }
    await delay();
  });
}

function findButtonByText(container, textMatch) {
  const buttons = [...container.querySelectorAll("button")];
  return buttons.find((btn) =>
    typeof textMatch === "string"
      ? btn.textContent.trim().includes(textMatch)
      : textMatch.test(btn.textContent.trim()),
  );
}

function makeAvatar(overrides = {}) {
  return {
    avatarId: "avatar-manuka",
    displayName: "マヌカ（普段着）",
    framingRevision: 1,
    recordCount: 5,
    hasOverflow: false,
    needsFramingReset: false,
    coverVisualId: null,
    ...overrides,
  };
}

function makeVisualItem(overrides = {}) {
  return {
    visualId: "vis-1",
    avatarId: "avatar-manuka",
    kind: "auto_capture",
    bindingBasis: "exact_capture",
    restoreState: "restorable",
    capturedAt: "2026-12-20T10:00:00Z",
    pointId: "pt-1",
    opId: "op-1",
    contentId: "cid-1",
    generation: 1,
    reason: "manual",
    evalMode: "saved_assets",
    protected: false,
    starred: false,
    fullBodyPath: IMG_BODY_A,
    fullBodyThumbPath: IMG_BODY_A,
    fullBodySha256: "sha-body-a",
    faceCloseupPath: IMG_FACE_A,
    faceCloseupThumbPath: IMG_FACE_A,
    faceCloseupSha256: "sha-face-a",
    visualBlobSha256: "sha-look-a",
    framingRevision: 1,
    overflowDetected: false,
    ...overrides,
  };
}

let server;
let visualsMod;
let localHistoryMod;
let timelineMod;
let compareMod;
let albumMod;
let restoreHeaderMod;
let settingsPanelMod;
let apiMod;
let contextMenuMod;
let localHistoryTimelineMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  visualsMod = await server.ssrLoadModule("/src/localHistoryVisuals.ts");
  localHistoryMod = await server.ssrLoadModule("/src/localHistory.ts");
  timelineMod = await server.ssrLoadModule("/src/components/localHistory/VisualTimelineView.tsx");
  compareMod = await server.ssrLoadModule("/src/components/localHistory/HistoryCompareView.tsx");
  albumMod = await server.ssrLoadModule("/src/components/localHistory/HistoryAlbumView.tsx");
  restoreHeaderMod = await server.ssrLoadModule("/src/components/localHistory/RestoreVisualHeader.tsx");
  settingsPanelMod = await server.ssrLoadModule("/src/components/localHistory/VisualSettingsPanel.tsx");
  apiMod = await server.ssrLoadModule("/src/api.ts");
  contextMenuMod = await server.ssrLoadModule("/src/components/ContextMenu.tsx");
  localHistoryTimelineMod = await server.ssrLoadModule("/src/components/LocalHistoryTimeline.tsx");
});

after(async () => {
  if (server) await server.close();
});

test("collapseIdenticalLooks groups consecutive items with identical look hashes while preserving different items", () => {
  const { collapseIdenticalLooks } = visualsMod;

  const items = [
    makeVisualItem({
      visualId: "vis-4",
      capturedAt: "2026-12-20T13:00:00Z",
      fullBodySha256: "sha-same-1",
      faceCloseupSha256: "sha-face-1",
      visualBlobSha256: null,
    }),
    makeVisualItem({
      visualId: "vis-3",
      capturedAt: "2026-12-20T12:00:00Z",
      fullBodySha256: "sha-same-1",
      faceCloseupSha256: "sha-face-1",
      visualBlobSha256: null,
      starred: true,
    }),
    makeVisualItem({
      visualId: "vis-2",
      capturedAt: "2026-12-20T11:00:00Z",
      fullBodySha256: "sha-different-2",
      faceCloseupSha256: "sha-face-2",
      visualBlobSha256: null,
    }),
    // Same hash as vis-4/vis-3, but non-consecutive -> must stay a separate cluster
    makeVisualItem({
      visualId: "vis-1",
      capturedAt: "2026-12-20T10:00:00Z",
      fullBodySha256: "sha-same-1",
      faceCloseupSha256: "sha-face-1",
      visualBlobSha256: null,
    }),
    // Manual photos must never be collapsed even if they share a hash
    makeVisualItem({
      visualId: "vis-manual-1",
      kind: "manual_photo",
      bindingBasis: "manual_attachment",
      restoreState: "manual_only",
      fullBodySha256: "sha-same-1",
      visualBlobSha256: "sha-manual",
    }),
  ];

  const clusters = collapseIdenticalLooks(items);
  assert.equal(clusters.length, 4, "consecutive identical items collapse into 1 cluster, others stay separate");
  assert.equal(clusters[0].primary.visualId, "vis-4");
  assert.deepEqual(
    clusters[0].duplicates.map((d) => d.visualId),
    ["vis-3"],
    "expanded duplicate entry remains accessible in cluster.duplicates",
  );
  assert.equal(clusters[1].primary.visualId, "vis-2");
  assert.equal(clusters[1].duplicates.length, 0);
  assert.equal(clusters[2].primary.visualId, "vis-1");
  assert.equal(clusters[2].duplicates.length, 0);
  assert.equal(clusters[3].primary.visualId, "vis-manual-1");
});

test("VisualTimelineView switches angles, warns on framing overflow, separates 4 states, and gates working_backup promotion behind explicit 2-choice dialog", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { VisualTimelineView } = timelineMod;

  const starCalls = [];
  const resetCalls = [];

  const restorableProtected = makeVisualItem({
    visualId: "vis-restorable",
    pointId: "pt-restorable",
    restoreState: "restorable",
    protected: true,
    starred: false,
    capturedAt: "2026-12-20T14:00:00Z",
    fullBodySha256: "sha-1",
    visualBlobSha256: "sha-1",
    overflowDetected: true,
  });
  const duplicateLook = makeVisualItem({
    visualId: "vis-dup",
    pointId: "pt-dup",
    restoreState: "restorable",
    capturedAt: "2026-12-20T13:30:00Z",
    fullBodySha256: "sha-1",
    visualBlobSha256: "sha-1",
    reason: "saved_backup",
  });
  const workingBackupItem = makeVisualItem({
    visualId: "vis-wb",
    pointId: "pt-wb",
    restoreState: "working_backup",
    reason: "working_backup",
    protected: false,
    starred: false,
    capturedAt: "2026-12-20T12:00:00Z",
    fullBodyPath: IMG_BODY_B,
    fullBodyThumbPath: IMG_BODY_B,
    faceCloseupPath: IMG_FACE_B,
    faceCloseupThumbPath: IMG_FACE_B,
    fullBodySha256: "sha-2",
    visualBlobSha256: "sha-2",
  });
  const visualOnlyStarred = makeVisualItem({
    visualId: "vis-only",
    pointId: null,
    bindingBasis: "visual_only",
    restoreState: "visual_only",
    protected: false,
    starred: true,
    capturedAt: "2026-12-20T11:00:00Z",
    fullBodySha256: "sha-3",
    visualBlobSha256: "sha-3",
  });

  function Harness() {
    const [angle, setAngle] = useState("full_body");
    const [collapseSameLook, setCollapseSameLook] = useState(true);
    const [filter, setFilter] = useState("all");
    return createElement(VisualTimelineView, {
      avatars: [makeAvatar({ hasOverflow: true })],
      items: [restorableProtected, duplicateLook, workingBackupItem, visualOnlyStarred],
      selectedAvatarId: "avatar-manuka",
      onSelectAvatar: () => {},
      angle,
      onChangeAngle: setAngle,
      collapseSameLook,
      onToggleCollapseSameLook: setCollapseSameLook,
      filter,
      onChangeFilter: setFilter,
      onComparePick: () => {},
      compareSelection: [null, null],
      onRestoreFromVisual: () => {},
      onStarVisual: (item, starred, promote) => starCalls.push({ visualId: item.visualId, starred, promote }),
      onProtectPoint: () => {},
      onAttachManualPhoto: () => {},
      onResetFraming: (avatarId) => resetCalls.push(avatarId),
      onOpenDetail: () => {},
    });
  }

  try {
    await act(async () => {
      root.render(createElement(Harness));
      await delay();
    });

    const container = document.getElementById("root");
    const text = container.textContent;

    // 1. 4-state separation + badges (short labels without parenthetical noise + honest subnotes)
    assert.match(text, /復元可/, "shows restorable state");
    assert.match(text, /作業中バックアップ/, "shows working_backup state");
    assert.match(text, /古い世代から自動で入れ替わります/, "keeps auto-rotation warning visible");
    assert.match(text, /復元不可/, "shows visual_only non-restorable state");
    assert.match(text, /見た目のみ記録/, "shows visual_only detail");
    assert.match(text, /保護済み/, "shows protected badge");
    assert.ok(container.querySelector('.lhv-thumb-star-btn.is-starred'), "shows starred state on star button");

    // 2. Framing overflow warning & reset button
    assert.match(text, /基準構図からはみ出しています/, "renders framing overflow warning");
    const resetBtn = findButtonByText(container, "基準構図を再調整");
    await clickNode(window, resetBtn);
    assert.deepEqual(resetCalls, ["avatar-manuka"]);

    // 3. Collapsed identical looks can be expanded to access duplicate entries
    const expandBtn = findButtonByText(container, "同じ見た目 +1 件");
    assert.ok(expandBtn, "collapsed duplicate toggle button renders");
    await clickNode(window, expandBtn);
    assert.ok(container.querySelector(".lhv-cluster-list"), "expanded cluster list becomes accessible");
    assert.match(container.querySelector(".lhv-cluster-list").textContent, /作業内容を保存/);

    // 4. Angle switching: 全身 -> 顔アップ -> 両方
    assert.ok(container.querySelector('img[alt*="全身ショット"]'), "renders full-body images initially");
    const faceBtn = findButtonByText(container.querySelector('[aria-label="表示アングル"]'), "顔アップ");
    await clickNode(window, faceBtn);
    assert.ok(container.querySelector('img[alt*="顔アップ"]'), "switches to face-closeup images");
    assert.equal(container.querySelector('img[alt*="全身ショット"]'), null, "hides full-body in face-only mode");

    const bothBtn = findButtonByText(container.querySelector('[aria-label="表示アングル"]'), "両方");
    await clickNode(window, bothBtn);
    assert.ok(container.querySelector(".lhv-thumb-split"), "renders split view in 両方 mode");
    assert.ok(container.querySelector('img[alt*="全身ショット"]'), "both mode includes full-body");
    assert.ok(container.querySelector('img[alt*="顔アップ"]'), "both mode includes face-closeup");

    // 5. Clicking Star on a working_backup item opens 2-choice dialog and does NOT auto-promote
    const cards = [...container.querySelectorAll("article.lhv-card")];
    const wbCard = cards.find((card) => card.textContent.includes("作業中バックアップ"));
    assert.ok(wbCard, "working_backup card exists");
    const wbStarBtn = wbCard.querySelector(".lhv-thumb-star-btn");
    await clickNode(window, wbStarBtn);

    assert.equal(starCalls.length, 0, "clicking star on working_backup must wait for explicit choice");
    const dialog = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(dialog, "2-choice promotion dialog opens");
    assert.match(dialog.textContent, /お気に入りのみ/);
    assert.match(dialog.textContent, /お気に入りにして履歴にも残す/);

    // Choice A: お気に入りのみ -> promoteWorkingBackup MUST be false
    const starOnlyBtn = findButtonByText(dialog, "お気に入りのみ");
    await clickNode(window, starOnlyBtn);
    assert.deepEqual(starCalls, [{ visualId: "vis-wb", starred: true, promote: false }]);
    assert.equal(document.getElementById("lhv-star-working-backup-dialog"), null, "dialog closes after choice");

    // Choice B: お気に入りにして履歴にも残す -> promoteWorkingBackup MUST be true ONLY when explicitly chosen
    await clickNode(window, wbStarBtn);
    const dialog2 = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(dialog2, "dialog opens again");
    const promoteBtn = findButtonByText(dialog2, "お気に入りにして履歴にも残す");
    await clickNode(window, promoteBtn);
    assert.deepEqual(starCalls, [
      { visualId: "vis-wb", starred: true, promote: false },
      { visualId: "vis-wb", starred: true, promote: true },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("HistoryCompareView supports slider & synced zoom modes, framing/eval warnings, honest missing-side fallback, and structured diffs", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { HistoryCompareView } = compareMod;

  const leftItem = makeVisualItem({
    visualId: "vis-left",
    capturedAt: "2026-12-19T09:00:00Z",
    evalMode: "saved_assets",
    framingRevision: 1,
    fullBodyPath: IMG_BODY_A,
    faceCloseupPath: IMG_FACE_A,
  });
  const rightItem = makeVisualItem({
    visualId: "vis-right",
    capturedAt: "2026-12-20T09:00:00Z",
    evalMode: "post_build",
    framingRevision: 2,
    fullBodyPath: IMG_BODY_B,
    faceCloseupPath: IMG_FACE_B,
  });

  const compareReply = {
    storePath: "C:\\history\\store",
    avatarId: "avatar-manuka",
    left: leftItem,
    right: rightItem,
    warnings: [],
    framingMismatch: true,
    evalModeMismatch: true,
    structuredDiff: {
      materials: [
        {
          meshName: "Body",
          slotIndex: 0,
          materialName: "Face_Mat",
          materialPath: "Assets/Materials/Face_Mat.mat",
          change: "modified",
          sharedMeshes: ["Face", "Eyelash"],
          colors: [
            {
              property: "_Color",
              label: "メインカラー",
              before: { r: 0.2, g: 0.4, b: 0.9, a: 1 },
              after: { r: 0.9, g: 0.2, b: 0.3, a: 1 },
            },
          ],
          numbers: [
            {
              property: "_OutlineWidth",
              label: "輪郭線幅",
              before: 0.05,
              after: 0.12,
            },
          ],
        },
      ],
      textures: [
        {
          name: "Hair_Main.png",
          path: "Assets/Textures/Hair_Main.png",
          changeKind: "content_and_importer",
          isThumbnailOnly: true,
          importerDeltas: [
            { field: "maxTextureSize", before: 2048, after: 4096 },
            { field: "crunchedCompression", before: false, after: true },
          ],
        },
      ],
      shaders: [
        {
          materialName: "Face_Mat",
          changeKind: "version_changed",
          beforeName: "lilToon",
          afterName: "lilToon",
          beforeVersion: "1.8.0",
          afterVersion: "2.4.1",
        },
      ],
    },
  };

  try {
    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [leftItem, rightItem],
          leftId: "vis-left",
          rightId: "vis-right",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply,
          avatarName: "マヌカ",
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");

    // 1. Slider mode renders comparison slider
    const slider = container.querySelector('input[aria-label="比較スライダー"]');
    assert.ok(slider, "comparison slider renders in slider mode");
    assert.equal(slider.value, "50");
    await changeControlValue(window, slider, 72);
    assert.equal(container.querySelector(".lhv-slider-pct").textContent, "72%");

    // 2. Warning banners for framingRevisionMismatch and evalModeMismatch
    const warningsEl = container.querySelector('[aria-label="比較時の注意"]');
    assert.ok(warningsEl, "warnings region renders");
    assert.match(warningsEl.textContent, /基準構図が再調整された前後/, "shows framing revision mismatch warning");
    assert.match(warningsEl.textContent, /NDMF 評価状態が異なる比較/, "shows eval mode mismatch warning");

    // 3. Switch to synced zoom side-by-side mode and verify 200% and 400%
    const sideBtn = findButtonByText(container, "左右並列");
    await clickNode(window, sideBtn);
    const zoom200 = findButtonByText(container.querySelector('[aria-label="連動ズーム操作"]'), "200%");
    await clickNode(window, zoom200);
    assert.equal(container.querySelector(".lhv-zoom-readout").textContent, "200%");
    const canvases200 = [...container.querySelectorAll(".lhv-zoom-canvas")];
    assert.equal(canvases200.length, 2, "both left and right zoom canvases render");
    for (const canvas of canvases200) {
      assert.match(canvas.getAttribute("style") ?? "", /scale\(2\)/, "both canvases zoom synchronously to 200%");
    }

    const zoom400 = findButtonByText(container.querySelector('[aria-label="連動ズーム操作"]'), "400%");
    await clickNode(window, zoom400);
    assert.equal(container.querySelector(".lhv-zoom-readout").textContent, "400%");
    for (const canvas of container.querySelectorAll(".lhv-zoom-canvas")) {
      assert.match(canvas.getAttribute("style") ?? "", /scale\(4\)/, "both canvases zoom synchronously to 400%");
    }

    // 4. Structured diff: color swatches, numeric diff, texture import settings, shader diff
    const diffPanel = container.querySelector('[aria-label="設定の構造化差分"]');
    assert.ok(diffPanel, "structured diff panel renders");
    const swatches = diffPanel.querySelectorAll(".lhv-swatch");
    assert.equal(swatches.length, 2, "renders before & after color swatches");
    assert.match(diffPanel.textContent, /#3366E6/i);
    assert.match(diffPanel.textContent, /#E6334D/i);
    assert.match(diffPanel.textContent, /輪郭線幅/);
    assert.match(diffPanel.textContent, /0\.05/);
    assert.match(diffPanel.textContent, /0\.12/);
    assert.match(diffPanel.textContent, /\+0\.07/);
    assert.match(diffPanel.textContent, /maxTextureSize/);
    assert.match(diffPanel.textContent, /2048/);
    assert.match(diffPanel.textContent, /4096/);
    assert.match(diffPanel.textContent, /crunchedCompression/);
    assert.match(diffPanel.textContent, /lilToon/);

    // 5. Missing-side reason without faking image
    const missingRight = makeVisualItem({
      visualId: "vis-missing",
      fullBodyPath: null,
      fullBodyThumbPath: null,
      fullBodyDataUrl: null,
      faceCloseupPath: null,
      faceCloseupThumbPath: null,
      faceCloseupDataUrl: null,
      missingReason: "Unity 非起動中の変更のため未撮影です",
    });

    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [leftItem, missingRight],
          leftId: "vis-left",
          rightId: "vis-missing",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply: {
            storePath: "C:\\history\\store",
            avatarId: "avatar-manuka",
            left: leftItem,
            right: missingRight,
            warnings: [],
          },
        }),
      );
      await delay();
    });

    const missingCard = container.querySelector(".lhv-missing-card");
    assert.ok(missingCard, "renders missing-side card when one side has no image");
    assert.match(missingCard.textContent, /Unity 非起動中の変更のため未撮影です/);
    assert.equal(missingCard.querySelector("img"), null, "never fakes an image for a missing side");
  } finally {
    await act(async () => root.unmount());
  }
});

test("HistoryAlbumView separates auto_capture and manual_photo badges, supports gallery & scrub modes, and triggers attach & restore", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { HistoryAlbumView } = albumMod;

  const attached = [];
  const restored = [];

  const autoInitial = makeVisualItem({
    visualId: "vis-auto-1",
    kind: "auto_capture",
    reason: "initial",
    capturedAt: "2026-12-18T10:00:00Z",
    fullBodyPath: IMG_BODY_A,
    fullBodyThumbPath: IMG_BODY_A,
  });
  const manualPhoto = makeVisualItem({
    visualId: "vis-manual-1",
    kind: "manual_photo",
    bindingBasis: "manual_attachment",
    restoreState: "manual_only",
    pointId: null,
    reason: null,
    capturedAt: "2026-12-19T20:30:00Z",
    fullBodyPath: IMG_MANUAL,
    fullBodyThumbPath: IMG_MANUAL,
    note: "フレンドと撮ったお気に入りショット",
  });

  try {
    await act(async () => {
      root.render(
        createElement(HistoryAlbumView, {
          avatars: [makeAvatar({ recordCount: 2 })],
          items: [autoInitial, manualPhoto],
          selectedAvatarId: "avatar-manuka",
          onSelectAvatar: () => {},
          angle: "full_body",
          onChangeAngle: () => {},
          onAttachManualPhoto: (avatarId) => attached.push(avatarId),
          onSetCover: () => {},
          onToggleStar: () => {},
          onComparePair: () => {},
          onRestoreFromVisual: (item) => restored.push(item.visualId),
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const kindBadges = [...container.querySelectorAll(".lhv-kind-badge")].map((el) => el.textContent.trim());
    assert.ok(kindBadges.includes("自動撮影"), "renders 自動撮影 badge");
    assert.ok(kindBadges.includes("お気に入り写真"), "renders お気に入り写真 badge");

    // Manual photo attach trigger
    const attachBtn = findButtonByText(container, "お気に入り写真を追加…");
    await clickNode(window, attachBtn);
    assert.deepEqual(attached, ["avatar-manuka"]);

    // Restore-from-image trigger in gallery mode (#143: distinct labels for restorable vs manual_only)
    const restoreBtn = findButtonByText(container, "別フォルダへ復元…");
    assert.ok(findButtonByText(container, "前後の復元点を探す…"), "manual_only card uses nearest-restore label");
    await clickNode(window, restoreBtn);
    assert.deepEqual(restored, ["vis-auto-1"]);

    // Switch to scrubber mode
    const scrubBtn = findButtonByText(container, "変遷スクラブ");
    await clickNode(window, scrubBtn);
    const scrubber = container.querySelector('input[aria-label="初期状態から現在までの変遷をスクラブ"]');
    assert.ok(scrubber, "scrubber slider renders in scrub mode");
    assert.equal(container.querySelector(".lhv-scrub-step").textContent.trim(), "1 / 2");

    // Step forward in scrubber mode to the manual photo
    const nextBtn = container.querySelector('button[aria-label="次の時点へ"]');
    await clickNode(window, nextBtn);
    assert.equal(container.querySelector(".lhv-scrub-step").textContent.trim(), "2 / 2");
    assert.match(container.textContent, /フレンドと撮ったお気に入りショット/);
  } finally {
    await act(async () => root.unmount());
  }
});

test("nearest restore fallback checks both sides of a photo against every available point", () => {
  const source = makeVisualItem({
    capturedAt: "2026-12-18T12:00:00Z",
    pointId: null,
    nearbyBeforePointId: "unavailable",
    nearbyAfterPointId: null,
  });
  const point = (pointId, time, status = "verified") => ({
    pointId, capturedAt: `2026-12-18T${time}Z`, status, reason: "manual",
  });
  const points = [
    point("far-after", "12:30:00"),
    point("far-before", "11:30:00"),
    point("unavailable", "11:59:59", "missing"),
    point("before", "11:59:00"),
    point("after", "12:01:00"),
  ];
  const result = localHistoryTimelineMod.findNearestRestorableCandidates(source, points, []);
  assert.equal(result.previousCandidate.pointId, "before");
  assert.equal(result.nextCandidate.pointId, "after");
});

test("RestoreVisualHeader renders selected vs current visual comparison and nearest restorable candidates for visual_only & expired_backup", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { RestoreVisualComparison, NearestRestorablePicker } = restoreHeaderMod;

  const targetItem = makeVisualItem({
    visualId: "vis-target",
    capturedAt: "2026-12-18T12:00:00Z",
    evalMode: "saved_assets",
    framingRevision: 1,
    fullBodyPath: IMG_BODY_A,
    faceCloseupPath: IMG_FACE_A,
  });
  const currentItem = makeVisualItem({
    visualId: "vis-current",
    capturedAt: "2026-12-20T18:00:00Z",
    evalMode: "post_build",
    framingRevision: 1,
    fullBodyPath: IMG_BODY_B,
    faceCloseupPath: IMG_FACE_B,
  });

  const selectedCandidates = [];
  const prevCand = {
    pointId: "pt-prev",
    capturedAt: "2026-12-19T08:00:00Z",
    reason: "before_import",
    generation: 3,
    restoreState: "restorable",
    fullBodyCachePath: IMG_BODY_A,
  };
  const nextCand = {
    pointId: "pt-next",
    capturedAt: "2026-12-19T14:00:00Z",
    reason: "manual",
    generation: 4,
    restoreState: "restorable",
    fullBodyCachePath: IMG_BODY_B,
  };

  try {
    // 1. RestoreVisualComparison
    await act(async () => {
      root.render(
        createElement(RestoreVisualComparison, {
          targetItem,
          currentItem,
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const expectedCaptureDate = localHistoryMod.formatHistoryDate(currentItem.capturedAt);
    assert.match(container.textContent, /選んだ頃の見た目/);
    assert.match(container.textContent, /直近の撮影画像/);
    assert.ok(
      container.textContent.includes(expectedCaptureDate),
      "displays capture timestamp for latest captured image",
    );
    assert.match(container.textContent, /撮影後に作業フォルダが変更されている場合があります/);
    assert.ok(container.querySelector('img[alt="選んだ頃の見た目"]'), "renders selected visual image");
    assert.ok(container.querySelector('img[alt="直近の撮影画像"]'), "renders latest captured visual image");
    assert.match(container.textContent, /NDMF 評価状態が異なる/, "warns on evalMode difference");

    // 2. NearestRestorablePicker for visual_only
    await act(async () => {
      root.render(
        createElement(NearestRestorablePicker, {
          sourceItem: makeVisualItem({
            visualId: "vis-only-1",
            pointId: null,
            restoreState: "visual_only",
            bindingBasis: "visual_only",
          }),
          previousCandidate: prevCand,
          nextCandidate: nextCand,
          onSelectCandidate: (cand) => selectedCandidates.push(cand.pointId),
        }),
      );
      await delay();
    });

    assert.match(container.textContent, /直接復元不可/);
    assert.match(container.textContent, /直前の復元点/);
    assert.match(container.textContent, /直後の復元点/);
    const prevBtn = findButtonByText(container, "直前の復元点");
    await clickNode(window, prevBtn);
    assert.deepEqual(selectedCandidates, ["pt-prev"]);

    // 3. NearestRestorablePicker for expired_backup
    await act(async () => {
      root.render(
        createElement(NearestRestorablePicker, {
          sourceItem: makeVisualItem({
            visualId: "vis-expired-1",
            pointId: "pt-expired",
            restoreState: "expired_backup",
          }),
          previousCandidate: prevCand,
          nextCandidate: nextCand,
          onSelectCandidate: (cand) => selectedCandidates.push(cand.pointId),
        }),
      );
      await delay();
    });

    assert.match(container.textContent, /保持世代数を超えたため整理/);
    const nextBtn = findButtonByText(container, "直後の復元点");
    await clickNode(window, nextBtn);
    assert.deepEqual(selectedCandidates, ["pt-prev", "pt-next"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("VisualSettingsPanel displays 4-way storage breakdown, warns on over-limit without auto-deletion, and triggers save, cache clear & framing reset", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { VisualSettingsPanel } = settingsPanelMod;

  const MIB = 1024 * 1024;
  const savedSettings = [];
  let clearCacheCount = 0;
  const framingResets = [];

  const initialSettings = {
    enabled: true,
    debounceSeconds: 3,
    minIntervalSeconds: 30,
    evalMode: "saved_assets",
    warnBytes: 500 * MIB,
    maxBytes: 1024 * MIB,
    maxCaptureDurationMs: 500,
    keepProtectedAndStarred: true,
  };

  // Over 1024 MiB hard limit (900 MiB auto + 200 MiB manual = 1100 MiB)
  const overLimitStorage = {
    historyBodyBytes: 256 * MIB,
    autoCaptureBytes: 900 * MIB,
    manualPhotoBytes: 200 * MIB,
    cacheBytes: 42 * MIB,
    totalVisualBytes: 1142 * MIB,
    reclaimableVisualOnlyBytes: 180 * MIB,
    reclaimableVisualOnlyCount: 24,
    overWarnLimit: true,
    overMaxLimit: true,
  };

  try {
    await act(async () => {
      root.render(
        createElement(VisualSettingsPanel, {
          settings: initialSettings,
          storage: overLimitStorage,
          avatars: [
            {
              avatarId: "avatar-manuka",
              displayName: "マヌカ（普段着）",
              framingRevision: 2,
              hasOverflow: true,
              needsFramingReset: false,
            },
          ],
          onSaveSettings: async (next) => {
            savedSettings.push(next);
          },
          onClearCache: async () => {
            clearCacheCount += 1;
          },
          onResetFraming: async (avatarId) => {
            framingResets.push(avatarId);
          },
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const text = container.textContent;

    // 1. 4-way storage breakdown labels & segments
    assert.match(text, /改変履歴本体/);
    assert.match(text, /自動撮影画像/);
    assert.match(text, /手動追加写真/);
    assert.match(text, /サムネイルキャッシュ/);
    assert.equal(container.querySelectorAll(".history-capacity-bar span").length, 4);

    // 2. Over-limit warning explicitly promises NO automatic physical deletion + shows cleanup estimate
    const overLimitAlert = container.querySelector('[data-capacity-state="over-limit"]');
    assert.ok(overLimitAlert, "renders over-limit alert");
    assert.equal(overLimitAlert.getAttribute("role"), "alert");
    assert.match(overLimitAlert.textContent, /整理の目安 1024 MiB に達しました/);
    assert.match(overLimitAlert.textContent, /撮影や復元点の保存は続きます/);
    assert.match(overLimitAlert.textContent, /画像は自動で削除されません/);
    assert.doesNotMatch(overLimitAlert.textContent, /上限/);
    assert.match(overLimitAlert.textContent, /整理試算/);
    assert.doesNotMatch(overLimitAlert.textContent, /自動的に削除されました|自動物理削除します/);

    // 3. Cache clear button triggers onClearCache
    const clearBtn = findButtonByText(container, "キャッシュのみクリア");
    await clickNode(window, clearBtn);
    assert.equal(clearCacheCount, 1);

    // 4. Framing reset button triggers onResetFraming per avatar
    const framingBtn = findButtonByText(container, "基準構図を次回撮影で再調整");
    await clickNode(window, framingBtn);
    assert.deepEqual(framingResets, ["avatar-manuka"]);

    // 5. Modify controls and trigger settings save
    const debounceSelect = container.querySelector('select[aria-label="保存後の待機時間"]');
    const intervalSelect = container.querySelector('select[aria-label="最小撮影間隔"]');
    const evalSelect = container.querySelector('select[aria-label="NDMF 評価モード"]');
    const freezeInput = container.querySelector('input[aria-label="撮影時の停止時間の上限目安（ms）"]');
    const warnInput = container.querySelector('input[aria-label="画像容量の警告値（MiB）"]');
    const maxInput = container.querySelector('input[aria-label="画像を整理する目安（MiB）"]');
    const autoToggle = container.querySelector('input[aria-label="自動撮影を有効にする"]');

    await changeControlValue(window, debounceSelect, 5);
    await changeControlValue(window, intervalSelect, 180);
    await changeControlValue(window, evalSelect, "post_build");
    await changeControlValue(window, freezeInput, 750);
    await changeControlValue(window, warnInput, 600);
    await changeControlValue(window, maxInput, 2048);
    await toggleCheckbox(window, autoToggle, false);
    const backupLimit = container.querySelector('select[aria-label="作業中のバックアップの保持世代数"]');
    assert.equal(backupLimit.disabled, false);
    await changeControlValue(window, backupLimit, 0);

    const saveBtn = findButtonByText(container, "設定を保存");
    await clickNode(window, saveBtn);

    assert.equal(savedSettings.length, 1);
    assert.deepEqual(savedSettings[0], {
      enabled: false,
      captureInactiveAvatars: false,
      workingBackupLimit: 0,
      debounceSeconds: 5,
      minIntervalSeconds: 180,
      evalMode: "post_build",
      warnBytes: 600 * MIB,
      maxBytes: 2048 * MIB,
      maxCaptureDurationMs: 750,
      keepProtectedAndStarred: true,
    });
  } finally {
    await act(async () => root.unmount());
  }
});

test("HistoryAlbumView gates working_backup starring behind the 2-choice promotion dialog (P0-3 cannot be bypassed)", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { HistoryAlbumView } = albumMod;

  const starCalls = [];
  const wbItem = makeVisualItem({
    visualId: "vis-album-wb",
    pointId: "pt-album-wb",
    restoreState: "working_backup",
    reason: "working_backup",
    starred: false,
    capturedAt: "2026-12-20T15:00:00Z",
    fullBodyPath: IMG_BODY_B,
    fullBodyThumbPath: IMG_BODY_B,
  });

  try {
    await act(async () => {
      root.render(
        createElement(HistoryAlbumView, {
          avatars: [makeAvatar({ recordCount: 1 })],
          items: [wbItem],
          selectedAvatarId: "avatar-manuka",
          onSelectAvatar: () => {},
          angle: "full_body",
          onChangeAngle: () => {},
          onAttachManualPhoto: () => {},
          onSetCover: () => {},
          onToggleStar: (item, starred, promote) =>
            starCalls.push({ visualId: item.visualId, starred, promote }),
          onComparePair: () => {},
          onRestoreFromVisual: () => {},
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const starBtn = container.querySelector(".lhv-thumb-star-btn");
    await clickNode(window, starBtn);

    // Must open 2-choice dialog and NOT invoke onToggleStar immediately
    assert.equal(starCalls.length, 0, "working_backup star in Album must require explicit 2-choice confirmation");
    const dialog = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(dialog, "StarWorkingBackupDialog opens in Album");
    assert.match(dialog.textContent, /お気に入りのみ/);
    assert.match(dialog.textContent, /お気に入りにして履歴にも残す/);

    await clickNode(window, findButtonByText(dialog, "お気に入りのみ"));
    assert.deepEqual(starCalls, [{ visualId: "vis-album-wb", starred: true, promote: false }]);
    assert.equal(document.getElementById("lhv-star-working-backup-dialog"), null);

    // Re-open and choose promote
    await clickNode(window, starBtn);
    const dialog2 = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(dialog2, "StarWorkingBackupDialog re-opens");
    await clickNode(window, findButtonByText(dialog2, "お気に入りにして履歴にも残す"));
    assert.deepEqual(starCalls, [
      { visualId: "vis-album-wb", starred: true, promote: false },
      { visualId: "vis-album-wb", starred: true, promote: true },
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("HistoryCompareView disables restore buttons when loading=true or compareReply IDs do not match active selection", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { HistoryCompareView } = compareMod;

  const itemA = makeVisualItem({ visualId: "vis-a", pointId: "pt-a", capturedAt: "2026-12-18T10:00:00Z" });
  const itemB = makeVisualItem({ visualId: "vis-b", pointId: "pt-b", capturedAt: "2026-12-19T10:00:00Z" });
  const itemC = makeVisualItem({ visualId: "vis-c", pointId: "pt-c", capturedAt: "2026-12-20T10:00:00Z" });
  const restored = [];

  try {
    // 1. loading=true disables both restore buttons
    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [itemA, itemB, itemC],
          leftId: "vis-a",
          rightId: "vis-b",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply: { storePath: "C:\\store", avatarId: "avatar-manuka", left: itemA, right: itemB, warnings: [] },
          loading: true,
          onRestorePoint: (item) => restored.push(item.visualId),
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const leftBtn1 = findButtonByText(container, "左を別フォルダへ復元…");
    const rightBtn1 = findButtonByText(container, "右を別フォルダへ復元…");
    assert.equal(leftBtn1.disabled, true, "left restore button disabled while loading=true");
    assert.equal(rightBtn1.disabled, true, "right restore button disabled while loading=true");

    // 2. Mismatched compareReply IDs (selection is A vs C, reply is still A vs B) disables restore buttons
    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [itemA, itemB, itemC],
          leftId: "vis-a",
          rightId: "vis-c",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply: { storePath: "C:\\store", avatarId: "avatar-manuka", left: itemA, right: itemB, warnings: [] },
          loading: false,
          onRestorePoint: (item) => restored.push(item.visualId),
        }),
      );
      await delay();
    });

    const leftBtn2 = findButtonByText(container, "左を別フォルダへ復元…");
    const rightBtn2 = findButtonByText(container, "右を別フォルダへ復元…");
    assert.equal(leftBtn2.disabled, true, "left restore button disabled on stale compareReply IDs");
    assert.equal(rightBtn2.disabled, true, "right restore button disabled on stale compareReply IDs");
    await clickNode(window, rightBtn2);
    assert.deepEqual(restored, [], "stale restore button must not fire onRestorePoint");

    // 3. Matching compareReply IDs with loading=false enables restore buttons
    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [itemA, itemB, itemC],
          leftId: "vis-a",
          rightId: "vis-c",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply: { storePath: "C:\\store", avatarId: "avatar-manuka", left: itemA, right: itemC, warnings: [] },
          loading: false,
          onRestorePoint: (item) => restored.push(item.visualId),
        }),
      );
      await delay();
    });

    const rightBtn3 = findButtonByText(container, "右を別フォルダへ復元…");
    assert.equal(rightBtn3.disabled, false, "right restore button enabled when IDs match and not loading");
    await clickNode(window, rightBtn3);
    assert.deepEqual(restored, ["vis-c"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("VisualTimelineView distinguishes unverified, verified, missing pointStatus and renders uncaptured restore point cards honestly", async () => {
  setupDom();
  const root = createRoot(document.getElementById("root"));
  const { VisualTimelineView } = timelineMod;

  const unverifiedItem = makeVisualItem({
    visualId: "vis-unverified",
    pointId: "pt-1",
    restoreState: "restorable",
    pointStatus: "unverified",
    capturedAt: "2026-12-20T14:00:00Z",
    visualBlobSha256: "sha-u",
  });
  const verifiedItem = makeVisualItem({
    visualId: "vis-verified",
    pointId: "pt-2",
    restoreState: "restorable",
    pointStatus: "verified",
    capturedAt: "2026-12-20T13:00:00Z",
    visualBlobSha256: "sha-v",
  });
  const missingItem = makeVisualItem({
    visualId: "vis-missing-pt",
    pointId: "pt-3",
    restoreState: "restorable",
    pointStatus: "missing",
    capturedAt: "2026-12-20T12:00:00Z",
    visualBlobSha256: "sha-m",
  });
  const uncapturedPointItem = makeVisualItem({
    visualId: "vis-uncaptured",
    pointId: "pt-4",
    restoreState: "restorable",
    pointStatus: "unverified",
    uncapturedPoint: true,
    fullBodyPath: null,
    fullBodyThumbPath: null,
    fullBodyDataUrl: null,
    faceCloseupPath: null,
    faceCloseupThumbPath: null,
    faceCloseupDataUrl: null,
    visualBlobSha256: null,
    fullBodySha256: null,
    faceCloseupSha256: null,
    missingReason: "Unity 非起動中の手動保存のため撮影未実施です",
    capturedAt: "2026-12-20T11:00:00Z",
  });

  try {
    await act(async () => {
      root.render(
        createElement(VisualTimelineView, {
          avatars: [makeAvatar({ recordCount: 4 })],
          items: [unverifiedItem, verifiedItem, missingItem, uncapturedPointItem],
          selectedAvatarId: "avatar-manuka",
          onSelectAvatar: () => {},
          angle: "full_body",
          onChangeAngle: () => {},
          collapseSameLook: false,
          onToggleCollapseSameLook: () => {},
          filter: "all",
          onChangeFilter: () => {},
          onComparePick: () => {},
          compareSelection: [null, null],
          onRestoreFromVisual: () => {},
          onStarVisual: () => {},
          onProtectPoint: () => {},
          onAttachManualPhoto: () => {},
          onResetFraming: () => {},
          onOpenDetail: () => {},
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const cards = [...container.querySelectorAll("article.lhv-card")];
    assert.equal(cards.length, 4);

    assert.match(cards[0].textContent, /未検証/);
    assert.match(cards[0].textContent, /復元前に内容を検証します/);
    assert.match(cards[1].textContent, /復元可/);
    assert.match(cards[2].textContent, /復元不可/);
    assert.match(cards[2].textContent, /破損または不足/);

    const uncapturedCard = cards[3];
    assert.ok(uncapturedCard.classList.contains("is-uncaptured"), "applies is-uncaptured class");
    assert.match(uncapturedCard.textContent, /未撮影/);
    assert.match(uncapturedCard.textContent, /未検証/);
    assert.doesNotMatch(uncapturedCard.textContent, /見た目のみ|復元不可/);
    assert.match(uncapturedCard.textContent, /Unity 非起動中の手動保存のため撮影未実施です/);
    assert.equal(uncapturedCard.querySelector("img"), null, "uncaptured point card never renders a fake img");
  } finally {
    await act(async () => root.unmount());
  }
});

test("LocalHistoryTimeline integration: live refresh preserves open restore modal, upgrades full cache & verification badges, unifies Album working_backup star dialog, fixes empty album photo attach, wires L07 move-store & recapture, and guards compare race", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { api } = apiMod;
  const { ContextMenuProvider } = contextMenuMod;
  const { LocalHistoryTimeline } = localHistoryTimelineMod;

  const savedApi = { ...api };
  const storePath = "C:\\History\\StoreA";
  const trackedRecord = {
    trackingId: "track-1",
    projectPath: "C:\\Projects\\MyAvatar",
    displayName: "MyAvatar",
    fingerprint: { productGuid: "guid-1", dirFileId: "fid-1" },
    storePath,
    customHistoryRoot: null,
    state: "active",
    pendingOpId: null,
    needsRelinkReason: null,
    unityWasRunning: false,
    lastCapturedAt: "2026-12-20T15:00:00Z",
    lastReason: "manual",
    lastError: null,
  };

  let onHistoryChanged = null;
  let dialogOpenResult = "C:\\Photos\\favorite.png";
  let visualListCalls = 0;
  let visualSettingsCalls = 0;
  let visualStorageCalls = 0;
  let clearCacheCalls = 0;
  let storesChangedCalls = 0;
  const ensureFullCacheCalls = [];
  const starApiCalls = [];
  const attachPhotoCalls = [];
  const moveStoreCalls = [];
  const recaptureCalls = [];

  const pointsState = [
    {
      pointId: "pt-3",
      generation: 3,
      reason: "manual",
      status: "unverified",
      available: true,
      protected: false,
      capturedAt: "2026-12-20T15:00:00Z",
    },
    {
      pointId: "pt-2",
      generation: 2,
      reason: "working_backup",
      status: "unverified",
      available: true,
      protected: false,
      capturedAt: "2026-12-20T14:00:00Z",
    },
    {
      pointId: "pt-1",
      generation: 1,
      reason: "initial",
      status: "unverified",
      available: true,
      protected: false,
      capturedAt: "2026-12-20T10:00:00Z",
    },
  ];

  let currentVisualItems = [
    makeVisualItem({
      visualId: "vis-3",
      pointId: "pt-3",
      generation: 3,
      reason: "manual",
      restoreState: "restorable",
      pointStatus: "unverified",
      capturedAt: "2026-12-20T15:00:00Z",
      fullBodyPath: null,
      fullBodyThumbPath: IMG_BODY_A,
      faceCloseupPath: null,
      faceCloseupThumbPath: IMG_FACE_A,
      visualBlobSha256: "sha-3",
    }),
    makeVisualItem({
      visualId: "vis-2",
      pointId: "pt-2",
      generation: 2,
      reason: "working_backup",
      restoreState: "working_backup",
      pointStatus: "unverified",
      starred: false,
      capturedAt: "2026-12-20T14:00:00Z",
      fullBodyPath: IMG_BODY_B,
      fullBodyThumbPath: IMG_BODY_B,
      visualBlobSha256: "sha-2",
    }),
    makeVisualItem({
      visualId: "vis-1",
      pointId: "pt-1",
      generation: 1,
      reason: "initial",
      restoreState: "restorable",
      pointStatus: "unverified",
      capturedAt: "2026-12-20T10:00:00Z",
      fullBodyPath: IMG_BODY_A,
      fullBodyThumbPath: IMG_BODY_A,
      visualBlobSha256: "sha-1",
    }),
  ];

  const visualSettingsData = {
    enabled: true,
    debounceSeconds: 3,
    minIntervalSeconds: 30,
    evalMode: "saved_assets",
    warnBytes: 500 * 1024 * 1024,
    maxBytes: 1024 * 1024 * 1024,
    maxCaptureDurationMs: 500,
    keepProtectedAndStarred: true,
  };

  let visualStorageData = {
    historyBodyBytes: 64 * 1024 * 1024,
    autoCaptureBytes: 16 * 1024 * 1024,
    manualPhotoBytes: 4 * 1024 * 1024,
    cacheBytes: 8 * 1024 * 1024,
    totalVisualBytes: 28 * 1024 * 1024,
    overWarnLimit: false,
    overMaxLimit: false,
  };

  const pendingCompares = [];

  mockIPC((cmd) => {
    if (cmd === "plugin:dialog|open") return dialogOpenResult;
    if (cmd === "plugin:event|listen") return 1;
    if (cmd === "plugin:event|unlisten") return null;
    if (cmd === "local_history_restore_targets") return [];
    return null;
  });
  window.__TAURI_INTERNALS__.convertFileSrc = (src) => src;

  api.listenLocalHistoryChanged = async (cb) => {
    onHistoryChanged = cb;
    return () => {
      if (onHistoryChanged === cb) onHistoryChanged = null;
    };
  };
  api.localHistoryRestoreTargets = async () => [];
  api.localHistoryPoints = async (_store, verify) => ({
    points: pointsState.map((pt) =>
      verify
        ? { ...pt, status: pt.pointId === "pt-1" ? "missing" : "verified", available: pt.pointId !== "pt-1" }
        : { ...pt },
    ),
    incompleteExports: [],
  });
  api.localHistoryDescribe = async (_store, pointId) => {
    const found = pointsState.find((pt) => pt.pointId === pointId);
    return { ...found, status: "verified", available: true };
  };
  api.localHistoryVisualList = async (targetStore) => {
    visualListCalls += 1;
    return {
      storePath: targetStore,
      avatars: currentVisualItems.length > 0 ? [makeAvatar({ recordCount: currentVisualItems.length })] : [],
      items: currentVisualItems.map((item) => ({ ...item })),
      settings: { ...visualSettingsData },
      storage: { ...visualStorageData },
      warnings: [],
    };
  };
  api.localHistoryVisualSettings = async () => {
    visualSettingsCalls += 1;
    return { ...visualSettingsData };
  };
  api.localHistoryVisualStorage = async () => {
    visualStorageCalls += 1;
    return { ...visualStorageData };
  };
  api.localHistoryVisualClearCache = async () => {
    clearCacheCalls += 1;
    visualStorageData = { ...visualStorageData, cacheBytes: 0 };
    return { removedThumbBytes: 8 * 1024 * 1024, removedMirrorBytes: 0, removedFiles: 3 };
  };
  api.localHistoryVisualEnsureFullCache = async (targetStore, visualId) => {
    ensureFullCacheCalls.push({ targetStore, visualId });
    return { fullBodyPath: IMG_BODY_B, facePath: IMG_FACE_B, manualPath: null };
  };
  api.localHistoryVisualSetStar = async (targetStore, visualId, starred, promoteWorkingBackup) => {
    starApiCalls.push({ targetStore, visualId, starred, promoteWorkingBackup });
    return makeVisualItem({ visualId, starred });
  };
  api.localHistoryVisualAttachPhoto = async (targetStore, avatarId, filePath, targetPointId) => {
    attachPhotoCalls.push({ targetStore, avatarId, filePath, targetPointId });
    return makeVisualItem({ visualId: "vis-manual-new", avatarId, kind: "manual_photo", restoreState: "manual_only" });
  };
  api.localHistoryVisualRequestRecapture = async (targetStore, avatarId, evalMode) => {
    recaptureCalls.push({ targetStore, avatarId, evalMode });
    return null;
  };
  api.localHistoryMoveStore = async (oldStorePath, newParentDir) => {
    moveStoreCalls.push({ oldStorePath, newParentDir });
    if (newParentDir === "D:\\Full") throw new Error("移動先の空き容量が不足しています");
    return {
      oldStorePath,
      newStorePath: `${newParentDir}\\StoreA`,
      verifiedPoints: 3,
      verifiedVisualBlobs: 3,
      warning: "旧保存先の削除に失敗しました（C:\\History\\StoreA は手動で削除してください）",
    };
  };
  api.localHistoryVisualCompare = (targetStore, leftId, rightId) =>
    new Promise((resolve) => {
      pendingCompares.push({ targetStore, leftId, rightId, resolve });
    });

  try {
    await act(async () => {
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(LocalHistoryTimeline, {
            projectName: "MyAvatar",
            projectPath: "C:\\Projects\\MyAvatar",
            storePath,
            trackedRecord,
            onStoresChanged: () => {
              storesChangedCalls += 1;
            },
          }),
        ),
      );
      await delay();
    });

    const container = document.getElementById("root");
    assert.ok(onHistoryChanged, "subscribes directly to api.listenLocalHistoryChanged");
    assert.equal(
      visualSettingsCalls,
      0,
      "loadVisuals avoids redundant localHistoryVisualSettings IPC when localHistoryVisualList supplies settings",
    );
    assert.equal(
      visualStorageCalls,
      0,
      "loadVisuals avoids redundant localHistoryVisualStorage IPC when localHistoryVisualList supplies storage",
    );
    assert.match(container.textContent, /未検証/, "initial unverified point displays 未検証");

    // (a1) Verify all points -> upgrades pointStatus in visualItems immediately
    await clickNode(window, container.querySelector('button[aria-label="改変履歴の管理メニュー"]'));
    await clickNode(window, findButtonByText(container, "全時点を検証"));
    assert.match(container.textContent, /復元可/, "verified point upgrades badge");
    assert.match(container.textContent, /復元不可/, "missing point upgrades badge");

    // (a2) Open restore modal on vis-3 (fullBodyPath=null) -> on-demand full cache fires & upgrades preview;
    // then fire local-history-changed -> refreshes visuals WITHOUT closing open restore modal!
    const firstCard = container.querySelector("article.lhv-card");
    await clickNode(window, findButtonByText(firstCard, "別フォルダへ復元…"));
    const restoreDialog = document.getElementById("local-history-restore-dialog");
    assert.ok(restoreDialog, "restore dialog opens");
    assert.deepEqual(
      ensureFullCacheCalls,
      [{ targetStore: storePath, visualId: "vis-3" }],
      "fires non-blocking localHistoryVisualEnsureFullCache when fullBodyPath is null",
    );
    assert.equal(
      restoreDialog.querySelector('img[alt="選んだ頃の見た目"]')?.getAttribute("src"),
      IMG_BODY_B,
      "upgrades restore preview image to full cache path on demand",
    );

    const listCallsBeforeEvent = visualListCalls;
    currentVisualItems = [
      makeVisualItem({
        visualId: "vis-4",
        pointId: null,
        restoreState: "visual_only",
        bindingBasis: "visual_only",
        capturedAt: "2026-12-20T16:00:00Z",
        visualBlobSha256: "sha-4",
      }),
      ...currentVisualItems,
    ];
    await act(async () => {
      onHistoryChanged();
      await delay();
    });
    assert.ok(visualListCalls > listCallsBeforeEvent, "local-history-changed refreshes visuals");
    assert.equal(
      visualSettingsCalls,
      0,
      "local-history-changed loadVisuals avoids redundant localHistoryVisualSettings IPC",
    );
    assert.equal(
      visualStorageCalls,
      0,
      "local-history-changed loadVisuals avoids redundant localHistoryVisualStorage IPC",
    );
    assert.ok(
      document.getElementById("local-history-restore-dialog"),
      "local-history-changed MUST NOT close open restore modal",
    );
    await clickNode(window, findButtonByText(document.getElementById("local-history-restore-dialog"), "閉じる"));

    // (b) Album star on working_backup opens shared 2-choice dialog and passes promoteWorkingBackup=true only on explicit choice
    await clickNode(window, findButtonByText(container, "アルバム"));
    const albumWbCard = [...container.querySelectorAll("article.lhv-album-card")].find((card) =>
      card.textContent.includes("作業中バックアップ"),
    );
    assert.ok(albumWbCard, "working_backup card present in Album");
    await clickNode(window, albumWbCard.querySelector(".lhv-thumb-star-btn"));
    assert.equal(starApiCalls.length, 0, "shared dialog gates working_backup star in Album");
    const starDialog1 = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(starDialog1, "shared StarWorkingBackupDialog opens from Album");
    await clickNode(window, findButtonByText(starDialog1, "お気に入りのみ"));
    assert.equal(starApiCalls.length, 1);
    assert.equal(starApiCalls[0].promoteWorkingBackup, false);

    await clickNode(window, albumWbCard.querySelector(".lhv-thumb-star-btn"));
    const starDialog2 = document.getElementById("lhv-star-working-backup-dialog");
    assert.ok(starDialog2, "shared StarWorkingBackupDialog re-opens from Album");
    await clickNode(window, findButtonByText(starDialog2, "お気に入りにして履歴にも残す"));
    assert.equal(starApiCalls.length, 2);
    assert.equal(starApiCalls[1].promoteWorkingBackup, true);

    // (d) L07 move-store button, recapture button, and cache-clear without visual list reload storm (single tabbed drawer)
    await clickNode(window, findButtonByText(container, "保存先・容量・設定"));
    const listCallsBeforeCacheClear = visualListCalls;
    const storageCallsBeforeCacheClear = visualStorageCalls;
    await clickNode(window, findButtonByText(container, "キャッシュのみクリア"));
    assert.equal(clearCacheCalls, 1, "calls localHistoryVisualClearCache");
    assert.equal(
      visualListCalls,
      listCallsBeforeCacheClear,
      "cache clear MUST NOT trigger visual list reload/regeneration storm",
    );
    assert.equal(
      visualStorageCalls,
      storageCallsBeforeCacheClear + 1,
      "cache clear refreshes visualStorage only",
    );

    const locationPanel = () => container.querySelector('section[aria-label="バックアップ先"]');
    const locationAction = (label) => findButtonByText(locationPanel(), label);
    const applyMove = "この場所に移動";
    assert.ok(locationPanel().textContent.includes(storePath));
    dialogOpenResult = null;
    await clickNode(window, locationAction("保存先を変更…"));
    assert.equal(locationAction(applyMove), undefined);
    dialogOpenResult = "c:\\history\\";
    await clickNode(window, locationAction("保存先を変更…"));
    assert.ok(locationAction(applyMove).disabled);
    dialogOpenResult = "D:\\";
    await clickNode(window, locationAction("選び直す…"));
    assert.ok(locationPanel().textContent.includes("D:\\StoreA"));
    await clickNode(window, locationAction("キャンセル"));
    assert.equal(locationAction(applyMove), undefined);
    await clickNode(window, findButtonByText(container, "保存先・容量・設定"));
    await clickNode(window, container.querySelector('button[aria-label="改変履歴の管理メニュー"]'));
    await clickNode(window, findButtonByText(container, "バックアップ先を確認・変更"));
    dialogOpenResult = "D:\\Full";
    await clickNode(window, locationAction("保存先を変更…"));
    assert.deepEqual(moveStoreCalls, [], "choosing a folder never starts a move");
    await clickNode(window, locationAction(applyMove));
    assert.match(locationPanel().querySelector('[role="alert"]').textContent, /空き容量が不足/);
    assert.ok(locationPanel().textContent.includes(storePath));
    dialogOpenResult = "D:\\MovedHistory";
    await clickNode(window, locationAction("選び直す…"));
    assert.equal(locationPanel().querySelector('[role="alert"]'), null);
    const movedStore = "D:\\MovedHistory\\StoreA";
    assert.ok(locationPanel().textContent.includes(movedStore));
    assert.ok(locationPanel().textContent.includes("元の履歴フォルダを削除"));
    assert.deepEqual(moveStoreCalls, [{ oldStorePath: storePath, newParentDir: "D:\\Full" }]);
    await clickNode(window, locationAction(applyMove));
    assert.equal(moveStoreCalls.length, 2);
    assert.deepEqual(moveStoreCalls[1], { oldStorePath: storePath, newParentDir: "D:\\MovedHistory" });
    assert.ok(storesChangedCalls >= 1, "move-store notifies parent onStoresChanged");
    assert.match(container.textContent, /バックアップ先を変更しました/);
    assert.ok(locationPanel().textContent.includes(movedStore));
    assert.ok(!locationPanel().textContent.includes(storePath));
    assert.equal(locationAction(applyMove), undefined);
    assert.match(
      container.textContent,
      /旧保存先の削除に失敗しました/,
      "L07 move-store displays warning from Rust instead of dropping it silently",
    );
    const alertEl = container.querySelector('[role="alert"]');
    assert.ok(alertEl, "L07 move-store warning renders in alert element");
    assert.match(alertEl.textContent, /旧保存先の削除に失敗しました/);

    await clickNode(window, findButtonByText(container, "自動撮影の設定"));
    await clickNode(window, findButtonByText(container, "今すぐ再撮影"));
    assert.deepEqual(recaptureCalls, [
      { targetStore: movedStore, avatarId: "avatar-manuka", evalMode: "saved_assets" },
    ]);
    assert.match(container.textContent, /Unity に再撮影を予約しました（起動中なら自動で撮影されます）/);

    // (e) Compare stale out-of-order response is discarded
    await clickNode(window, findButtonByText(container, "2時点比較"));
    assert.equal(pendingCompares.length, 1, "initial compare request fired");
    const rightRestoreInitial = findButtonByText(container, "右を別フォルダへ復元…") ?? findButtonByText(container, "右の前後の復元点を探す…");
    assert.equal(rightRestoreInitial.disabled, true, "restore disabled while compare loading");

    const leftSelect = container.querySelector('select[aria-label="左の比較時点"]');
    await changeControlValue(window, leftSelect, "vis-1");
    assert.equal(pendingCompares.length, 2, "second compare request fired on left selection switch");

    const [staleReq, latestReq] = pendingCompares;
    // Resolve LATEST request first
    await act(async () => {
      latestReq.resolve({
        storePath: latestReq.targetStore,
        avatarId: "avatar-manuka",
        left: currentVisualItems.find((i) => i.visualId === latestReq.leftId),
        right: currentVisualItems.find((i) => i.visualId === latestReq.rightId),
        warnings: [],
        structuredDiff: { materials: [], textures: [], shaders: [], summaryHighlights: ["LATEST_COMPARE_RESULT"] },
      });
      await delay();
    });
    assert.match(container.textContent, /LATEST_COMPARE_RESULT/);
    const rightRestoreResolved = findButtonByText(container, "右を別フォルダへ復元…") ?? findButtonByText(container, "右の前後の復元点を探す…");
    assert.equal(rightRestoreResolved.disabled, false);

    // Now resolve STALE out-of-order request -> MUST be discarded!
    await act(async () => {
      staleReq.resolve({
        storePath: staleReq.targetStore,
        avatarId: "avatar-manuka",
        left: currentVisualItems.find((i) => i.visualId === staleReq.leftId),
        right: currentVisualItems.find((i) => i.visualId === staleReq.rightId),
        warnings: [],
        structuredDiff: { materials: [], textures: [], shaders: [], summaryHighlights: ["STALE_COMPARE_RESULT"] },
      });
      await delay();
    });
    assert.match(container.textContent, /LATEST_COMPARE_RESULT/, "keeps latest compare result");
    assert.doesNotMatch(container.textContent, /STALE_COMPARE_RESULT/, "discards stale out-of-order compare response");

    // (c) Empty album manual photo attach passes "" (NEVER "default")
    currentVisualItems = [];
    dialogOpenResult = "C:\\Photos\\empty_album_photo.png";
    await act(async () => {
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(LocalHistoryTimeline, {
            key: "empty-album-case",
            projectName: "EmptyProject",
            projectPath: "C:\\Projects\\EmptyProject",
            storePath: "C:\\History\\EmptyStore",
            trackedRecord: { ...trackedRecord, trackingId: "track-empty", storePath: "C:\\History\\EmptyStore" },
          }),
        ),
      );
      await delay();
    });

    const albumTab = [...container.querySelectorAll('[role="tab"]')].find((el) =>
      el.textContent.includes("アルバム"),
    );
    assert.ok(albumTab, "アルバム tab is accessible even when visualItems.length === 0");
    await clickNode(window, albumTab);
    const addPhotoBtn = findButtonByText(container, "お気に入り写真を追加…");
    await clickNode(window, addPhotoBtn);
    assert.equal(attachPhotoCalls.length, 1);
    assert.equal(attachPhotoCalls[0].avatarId, "", 'empty album attach passes "" and NEVER "default"');
    assert.equal(attachPhotoCalls[0].filePath, "C:\\Photos\\empty_album_photo.png");
  } finally {
    Object.assign(api, savedApi);
    await act(async () => root.unmount());
    clearMocks();
    delete globalThis.window?.__TAURI_INTERNALS__;
    delete globalThis.window?.__TAURI_EVENT_PLUGIN_INTERNALS__;
    delete globalThis.__TAURI_INTERNALS__;
    delete globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__;
  }
});

test("captureInactiveAvatars defaults OFF, round-trips in VisualSettingsPanel, and pickRepresentativeAvatarId respects primary > latest active > latest", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { pickRepresentativeAvatarId, normalizeVisualSettings } = visualsMod;
  const { VisualSettingsPanel, DEFAULT_VISUAL_SETTINGS } = settingsPanelMod;
  const { VisualTimelineView } = timelineMod;
  const { ContextMenuProvider } = contextMenuMod;

  // 1. Default OFF & normalization
  assert.equal(DEFAULT_VISUAL_SETTINGS.captureInactiveAvatars, false);
  assert.equal(normalizeVisualSettings({ enabled: true }).captureInactiveAvatars, false);
  assert.equal(
    normalizeVisualSettings({ enabled: true, captureInactiveAvatars: true }).captureInactiveAvatars,
    true,
  );

  // 2. Representative avatar priority: pinned primary > latest active > latest overall
  const avOldActive = makeAvatar({
    avatarId: "av-old-active",
    displayName: "古いアクティブ",
    latestCapturedAt: "2026-12-20T10:00:00Z",
    lastActiveInScene: true,
    isPrimary: false,
  });
  const avNewInactive = makeAvatar({
    avatarId: "av-new-inactive",
    displayName: "最新の非表示",
    latestCapturedAt: "2026-12-22T12:00:00Z",
    lastActiveInScene: false,
    isPrimary: false,
  });
  const avNewActive = makeAvatar({
    avatarId: "av-new-active",
    displayName: "最新のアクティブ",
    latestCapturedAt: "2026-12-21T15:00:00Z",
    lastActiveInScene: true,
    isPrimary: false,
  });

  // Active beats newer inactive when none is pinned
  assert.equal(
    pickRepresentativeAvatarId([avOldActive, avNewInactive, avNewActive]),
    "av-new-active",
  );
  // Explicit primary pin wins over everything
  assert.equal(
    pickRepresentativeAvatarId([
      avOldActive,
      { ...avNewInactive, isPrimary: true },
      avNewActive,
    ]),
    "av-new-inactive",
  );
  // Falls back to latest inactive if all avatars are inactive
  assert.equal(
    pickRepresentativeAvatarId([
      { ...avOldActive, lastActiveInScene: false },
      avNewInactive,
    ]),
    "av-new-inactive",
  );

  // 3. VisualSettingsPanel toggle & primary pin button
  const savedSettings = [];
  const primaryCalls = [];
  try {
    await act(async () => {
      root.render(
        createElement(VisualSettingsPanel, {
          settings: { ...DEFAULT_VISUAL_SETTINGS },
          avatars: [avOldActive, avNewActive],
          onSaveSettings: (next) => savedSettings.push(next),
          onSetPrimaryAvatar: (id, isPrimary) => primaryCalls.push({ id, isPrimary }),
        }),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const inactiveSwitch = container.querySelector(
      'input[aria-label="非表示のアバターも撮影する"]',
    );
    assert.ok(inactiveSwitch, "inactive avatar capture toggle renders");
    assert.equal(inactiveSwitch.checked, false, "toggle defaults to OFF");

    const limit = container.querySelector('select[aria-label="作業中のバックアップの保持世代数"]');
    assert.equal(limit.value, "100");
    assert.equal(normalizeVisualSettings({ enabled: false }).workingBackupLimit, 100);
    assert.equal(normalizeVisualSettings({ workingBackupLimit: 0 }).workingBackupLimit, 0);
    await changeControlValue(window, limit, 300);
    await toggleCheckbox(window, inactiveSwitch, true);
    await clickNode(window, findButtonByText(container, "設定を保存"));
    assert.equal(savedSettings.length, 1);
    assert.equal(savedSettings[0].captureInactiveAvatars, true);
    assert.equal(savedSettings[0].workingBackupLimit, 300);

    const setPrimaryBtn = findButtonByText(container, "代表に設定");
    assert.ok(setPrimaryBtn, "primary avatar pin button renders when multiple avatars exist");
    await clickNode(window, setPrimaryBtn);
    assert.deepEqual(primaryCalls, [{ id: "av-old-active", isPrimary: true }]);

    // 4. VisualTimelineView renders primary badge & pin toggle when multiple avatars exist
    const timelinePrimaryCalls = [];
    await act(async () => {
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(VisualTimelineView, {
            avatars: [
              { ...avOldActive, isPrimary: true },
              avNewActive,
            ],
            items: [
              makeVisualItem({ visualId: "vis-a", avatarId: "av-old-active" }),
              makeVisualItem({ visualId: "vis-b", avatarId: "av-new-active" }),
            ],
            selectedAvatarId: null,
            onSelectAvatar: () => {},
            angle: "full_body",
            onChangeAngle: () => {},
            collapseSameLook: true,
            onToggleCollapseSameLook: () => {},
            filter: "all",
            onChangeFilter: () => {},
            onComparePick: () => {},
            compareSelection: [null, null],
            onRestoreFromVisual: () => {},
            onStarVisual: () => {},
            onProtectPoint: () => {},
            onAttachManualPhoto: () => {},
            onResetFraming: () => {},
            onSetPrimaryAvatar: (id, isPrimary) => timelinePrimaryCalls.push({ id, isPrimary }),
            onOpenDetail: () => {},
          }),
        ),
      );
      await delay();
    });

    const activeTab = container.querySelector('[role="tab"][aria-selected="true"]');
    assert.ok(activeTab, "representative primary avatar tab is selected by default");
    assert.match(activeTab.textContent, /古いアクティブ/);
    assert.match(activeTab.textContent, /代表/);

    const unpinBtn = findButtonByText(container, "代表固定を解除");
    assert.ok(unpinBtn, "unpin button renders for currently pinned primary avatar");
    await clickNode(window, unpinBtn);
    assert.deepEqual(timelinePrimaryCalls, [{ id: "av-old-active", isPrimary: false }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Round 2: normalizeVisualCompareReply handles Rust-shaped uncaptured_* compare payload without false avatar mismatch, and pickRepresentativeAvatarId excludes av_album unless pinned", () => {
  const { normalizeVisualCompareReply, pickRepresentativeAvatarId } = visualsMod;

  // 1. Exact Rust VisualCompareViewReply JSON shape where left is an uncaptured_* restore point
  const rustComparePayload = {
    storePath: "C:\\History\\StoreA",
    avatarId: "av_manuka",
    left: {
      visualId: "uncaptured_pt_manual_01",
      avatarId: "av_manuka",
      kind: "auto_capture",
      bindingBasis: "exact_capture",
      restoreState: "restorable",
      pointStatus: "unverified",
      uncapturedPoint: true,
      capturedAt: "2026-12-20T11:00:00Z",
      pointId: "pt_manual_01",
      opId: "op_1",
      contentId: "cid_1",
      generation: 1,
      reason: "manual",
      evalMode: "unknown",
      protected: false,
      starred: false,
      note: null,
      label: null,
      fullBodyPath: null,
      fullBodyThumbPath: null,
      fullBodySha256: null,
      faceCloseupPath: null,
      faceCloseupThumbPath: null,
      faceCloseupSha256: null,
      visualBlobSha256: null,
      framingRevision: null,
      overflowDetected: false,
      captureSpecVersion: null,
      captureDurationMs: null,
      posePreset: null,
      lightingPreset: null,
      backgroundPreset: null,
      unityVersion: null,
      colorSpace: null,
      renderPipeline: null,
      ndmfVersion: null,
      modularAvatarVersion: null,
      liltoonVersion: null,
      missingReason: "撮影未実施（撮影失敗・Unity 非起動など）",
      nearbyBeforePointId: null,
      nearbyAfterPointId: null,
      hasSettingsSnapshot: false,
    },
    right: {
      visualId: "vis_02",
      avatarId: "av_manuka",
      kind: "auto_capture",
      bindingBasis: "exact_capture",
      restoreState: "restorable",
      pointStatus: "verified",
      uncapturedPoint: false,
      capturedAt: "2026-12-20T15:00:00Z",
      pointId: "pt_auto_02",
      opId: "op_2",
      contentId: "cid_2",
      generation: 2,
      reason: "unity_exit",
      evalMode: "saved_assets",
      protected: false,
      starred: false,
      note: null,
      label: null,
      fullBodyPath: IMG_BODY_B,
      fullBodyThumbPath: IMG_BODY_B,
      fullBodySha256: "sha-b",
      faceCloseupPath: IMG_FACE_B,
      faceCloseupThumbPath: IMG_FACE_B,
      faceCloseupSha256: "sha-fb",
      visualBlobSha256: "sha-b",
      framingRevision: 1,
      overflowDetected: false,
      captureSpecVersion: 1,
      captureDurationMs: 120,
      posePreset: "neutral",
      lightingPreset: "studio",
      backgroundPreset: "neutral",
      unityVersion: "2022.3.22f1",
      colorSpace: "Linear",
      renderPipeline: "BuiltIn",
      ndmfVersion: null,
      modularAvatarVersion: null,
      liltoonVersion: null,
      missingReason: null,
      nearbyBeforePointId: null,
      nearbyAfterPointId: null,
      hasSettingsSnapshot: false,
    },
    leftFullBodyPath: null,
    leftFacePath: null,
    rightFullBodyPath: IMG_BODY_B,
    rightFacePath: IMG_FACE_B,
    warnings: ["左側の画像がありません: 撮影未実施（撮影失敗・Unity 非起動など）"],
    framingMismatch: false,
    evalModeMismatch: false,
    conditionMismatch: false,
    structuredDiff: null,
  };

  const normalized = normalizeVisualCompareReply(rustComparePayload, "C:\\History\\StoreA");
  assert.ok(normalized, "normalizeVisualCompareReply MUST NOT return null for Rust uncaptured_* compare reply");
  assert.equal(normalized.left.visualId, "uncaptured_pt_manual_01");
  assert.equal(normalized.left.uncapturedPoint, true);
  assert.equal(normalized.left.capturedAt, "2026-12-20T11:00:00Z");
  assert.equal(normalized.left.avatarId, "av_manuka");
  assert.equal(normalized.left.missingReason, "撮影未実施（撮影失敗・Unity 非起動など）");
  assert.deepEqual(normalized.missingSideReasons, ["撮影未実施（撮影失敗・Unity 非起動など）"]);
  assert.equal(
    normalized.warnings.some((w) => w.includes("異なるアバター")),
    false,
    "warnings must be free of false avatar mismatch when uncaptured side shares avatarId",
  );

  // Defensive check: even if an uncaptured_* side ever had empty capturedAt, normalizeVisualCompareReply still returns non-null
  const defensiveNormalized = normalizeVisualCompareReply(
    {
      ...rustComparePayload,
      left: { ...rustComparePayload.left, capturedAt: "" },
    },
    "C:\\History\\StoreA",
  );
  assert.ok(defensiveNormalized, "uncaptured_* with empty capturedAt still normalizes safely");
  assert.equal(defensiveNormalized.left.uncapturedPoint, true);

  // 2. pickRepresentativeAvatarId prefers real scene avatars over av_album / default unless explicitly pinned isPrimary
  const avAlbumNewer = makeAvatar({
    avatarId: "av_album",
    displayName: "アルバム写真",
    latestCapturedAt: "2026-12-23T18:00:00Z",
    lastActiveInScene: true,
    isPrimary: false,
    recordCount: 10,
  });
  const avDefaultNewer = makeAvatar({
    avatarId: "default",
    displayName: "既定",
    latestCapturedAt: "2026-12-23T17:00:00Z",
    lastActiveInScene: true,
    isPrimary: false,
    recordCount: 8,
  });
  const avSceneReal = makeAvatar({
    avatarId: "av_manuka",
    displayName: "マヌカ",
    latestCapturedAt: "2026-12-20T10:00:00Z",
    lastActiveInScene: false,
    isPrimary: false,
    recordCount: 2,
  });

  assert.equal(
    pickRepresentativeAvatarId([avAlbumNewer, avDefaultNewer, avSceneReal]),
    "av_manuka",
    "real scene avatar beats newer av_album and default when none is pinned",
  );
  assert.equal(
    pickRepresentativeAvatarId([{ ...avAlbumNewer, isPrimary: true }, avSceneReal]),
    "av_album",
    "explicitly pinned isPrimary av_album still wins",
  );
  assert.equal(
    pickRepresentativeAvatarId([avAlbumNewer]),
    "av_album",
    "falls back to av_album when no real scene avatars exist",
  );
});

test("Round 2: VisualTimelineView and HistoryAlbumView disable star and cover actions on uncapturedPoint cards", async () => {
  const window = setupDom();
  const root = createRoot(document.getElementById("root"));
  const { VisualTimelineView } = timelineMod;
  const { HistoryAlbumView } = albumMod;
  const { ContextMenuProvider } = contextMenuMod;

  const starCalls = [];
  const coverCalls = [];

  const capturedItem = makeVisualItem({
    visualId: "vis-captured",
    pointId: "pt-captured",
    capturedAt: "2026-12-20T15:00:00Z",
    uncapturedPoint: false,
  });
  const uncapturedItem = makeVisualItem({
    visualId: "uncaptured_pt_01",
    pointId: "pt_01",
    capturedAt: "2026-12-20T11:00:00Z",
    uncapturedPoint: true,
    fullBodyPath: null,
    fullBodyThumbPath: null,
    fullBodyDataUrl: null,
    faceCloseupPath: null,
    faceCloseupThumbPath: null,
    faceCloseupDataUrl: null,
    visualBlobSha256: null,
    fullBodySha256: null,
    faceCloseupSha256: null,
    missingReason: "撮影未実施（撮影失敗・Unity 非起動など）",
  });

  try {
    // 1. VisualTimelineView: uncapturedPoint star button & context menu entry disabled
    await act(async () => {
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(VisualTimelineView, {
            avatars: [makeAvatar({ recordCount: 2 })],
            items: [capturedItem, uncapturedItem],
            selectedAvatarId: "avatar-manuka",
            onSelectAvatar: () => {},
            angle: "full_body",
            onChangeAngle: () => {},
            collapseSameLook: false,
            onToggleCollapseSameLook: () => {},
            filter: "all",
            onChangeFilter: () => {},
            onComparePick: () => {},
            compareSelection: [null, null],
            onRestoreFromVisual: () => {},
            onStarVisual: (item) => starCalls.push(item.visualId),
            onProtectPoint: () => {},
            onAttachManualPhoto: () => {},
            onResetFraming: () => {},
            onOpenDetail: () => {},
          }),
        ),
      );
      await delay();
    });

    const container = document.getElementById("root");
    const timelineCards = [...container.querySelectorAll("article.lhv-card")];
    const uncapturedTimelineCard = timelineCards.find((c) => c.classList.contains("is-uncaptured"));
    assert.ok(uncapturedTimelineCard, "uncaptured timeline card renders");
    const timelineStarBtn = uncapturedTimelineCard.querySelector(".lhv-thumb-star-btn");
    assert.equal(timelineStarBtn.disabled, true, "VisualTimelineView disables star button on uncapturedPoint");
    assert.match(timelineStarBtn.getAttribute("title") ?? "", /未撮影の時点にはお気に入りを付けられません/);
    await clickNode(window, timelineStarBtn);
    assert.deepEqual(starCalls, [], "clicking disabled star button on uncapturedPoint does not fire callback");

    // Open context menu on uncaptured card
    await act(async () => {
      const evt = new window.Event("contextmenu", { bubbles: true, cancelable: true });
      evt.clientX = 100;
      evt.clientY = 100;
      uncapturedTimelineCard.dispatchEvent(evt);
      await delay();
    });
    const menuItems = [...document.querySelectorAll('[role="menuitem"]')];
    const menuStarItem = menuItems.find((el) => el.textContent.includes("お気に入り"));
    assert.ok(menuStarItem, "context menu star entry renders");
    assert.equal(menuStarItem.disabled, true, "context menu star entry is disabled on uncapturedPoint");
    assert.match(menuStarItem.getAttribute("title") ?? "", /未撮影の時点にはお気に入りを付けられません/);

    // 2. HistoryAlbumView: gallery & scrub modes disable star and 表紙に設定 on uncapturedPoint
    await act(async () => {
      root.render(
        createElement(
          ContextMenuProvider,
          null,
          createElement(HistoryAlbumView, {
            avatars: [makeAvatar({ recordCount: 2 })],
            items: [uncapturedItem, capturedItem],
            selectedAvatarId: "avatar-manuka",
            onSelectAvatar: () => {},
            angle: "full_body",
            onChangeAngle: () => {},
            onAttachManualPhoto: () => {},
            onSetCover: (_avatarId, visualId) => coverCalls.push(visualId),
            onToggleStar: (item) => starCalls.push(item.visualId),
            onComparePair: () => {},
            onRestoreFromVisual: () => {},
          }),
        ),
      );
      await delay();
    });

    const albumCards = [...container.querySelectorAll("article.lhv-album-card")];
    // Chronological order puts uncapturedItem (11:00) first
    const uncapturedAlbumCard = albumCards[0];
    const albumStarBtn = uncapturedAlbumCard.querySelector(".lhv-thumb-star-btn");
    assert.equal(albumStarBtn.disabled, true, "HistoryAlbumView gallery disables star on uncapturedPoint");
    await clickNode(window, albumStarBtn);
    // Open card ⋯ menu to inspect 表紙に設定 disabled state
    await clickNode(window, uncapturedAlbumCard.querySelector(".lhv-more-trigger"));
    const albumCoverBtn = [...uncapturedAlbumCard.querySelectorAll('[role="menuitem"]')].find((el) =>
      el.textContent.includes("表紙に設定"),
    );
    assert.equal(albumCoverBtn.disabled, true, "HistoryAlbumView gallery disables 表紙に設定 on uncapturedPoint");
    await clickNode(window, albumCoverBtn);
    assert.deepEqual(starCalls, []);
    assert.deepEqual(coverCalls, []);

    // Switch to scrub mode (first item is uncapturedItem)
    await clickNode(window, findButtonByText(container, "変遷スクラブ"));
    const scrubStarBtn = container.querySelector(".lhv-scrub .lhv-thumb-star-btn");
    const scrubCoverBtn = findButtonByText(container.querySelector(".lhv-scrub"), "表紙に設定");
    assert.equal(scrubStarBtn.disabled, true, "HistoryAlbumView scrub disables star on uncapturedPoint");
    assert.equal(scrubCoverBtn.disabled, true, "HistoryAlbumView scrub disables 表紙に設定 on uncapturedPoint");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Issue #142: HistoryCompareView renders _MainTexHSVG as numeric HSV/gamma changes without color swatches", async () => {
  setupDom();
  const root = createRoot(document.getElementById("root"));
  const { HistoryCompareView } = compareMod;

  const leftItem = makeVisualItem({ visualId: "vis-hsvg-a", pointId: "pt-a", capturedAt: "2026-12-20T10:00:00Z" });
  const rightItem = makeVisualItem({ visualId: "vis-hsvg-b", pointId: "pt-b", capturedAt: "2026-12-20T11:00:00Z" });

  try {
    await act(async () => {
      root.render(
        createElement(HistoryCompareView, {
          items: [leftItem, rightItem],
          leftId: "vis-hsvg-a",
          rightId: "vis-hsvg-b",
          onChangeLeft: () => {},
          onChangeRight: () => {},
          compareReply: {
            storePath: "C:\\store",
            avatarId: "avatar-manuka",
            left: leftItem,
            right: rightItem,
            warnings: [],
            structuredDiff: {
              materials: [
                {
                  materialPath: "Assets/Hair.mat",
                  materialName: "Hair",
                  change: "changed",
                  colors: [
                    {
                      property: "_MainTexHSVG",
                      label: "色調補正（色相・彩度・明度・ガンマ）",
                      before: { r: 0, g: 1, b: 1, a: 1, cssHex: "#00ffff" },
                      after: { r: -0.25, g: 0.61, b: 1, a: 1.5, cssHex: "#009cff" },
                    },
                  ],
                  numbers: [],
                  textureSlots: [],
                  rawProperties: [],
                },
              ],
              textures: [],
              shaders: [],
            },
          },
        }),
      );
      await delay();
    });

    const diffPanel = document.querySelector('[aria-label="設定の構造化差分"]');
    assert.equal(diffPanel.querySelectorAll(".lhv-swatch").length, 0, "no color swatch for _MainTexHSVG");
    assert.match(diffPanel.textContent, /色相 0 → -0\.25/);
    assert.match(diffPanel.textContent, /彩度 1 → 0\.61/);
    assert.match(diffPanel.textContent, /ガンマ 1 → 1\.5/);
    assert.doesNotMatch(diffPanel.textContent, /#00FFFF|#009CFF/i);
  } finally {
    await act(async () => root.unmount());
  }
});
