import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, "");
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function readRootToken(css, name) {
  const root = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  const match = root.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(match, `token ${name} found in :root`);
  return match[1].toLowerCase();
}

test("C3-1: light secondary and note text tokens meet WCAG AA and match docs/design/tokens.css", () => {
  const styles = readFileSync("src/styles.css", "utf8");
  const tokens = readFileSync("docs/design/tokens.css", "utf8");
  const secondary = readRootToken(styles, "--text-secondary");
  const note = readRootToken(styles, "--text-note");
  const bg = readRootToken(styles, "--bg");
  const surface = readRootToken(styles, "--surface");
  const sidebar = readRootToken(styles, "--sidebar");

  assert.equal(readRootToken(tokens, "--text-secondary"), secondary, "tokens.css matches --text-secondary");
  assert.equal(readRootToken(tokens, "--text-note"), note, "tokens.css matches --text-note");

  assert.ok(contrastRatio(secondary, surface) >= 4.5, `--text-secondary on --surface >= 4.5 (${contrastRatio(secondary, surface).toFixed(2)})`);
  assert.ok(contrastRatio(secondary, bg) >= 4.5, `--text-secondary on --bg >= 4.5 (${contrastRatio(secondary, bg).toFixed(2)})`);
  assert.ok(contrastRatio(secondary, sidebar) >= 4.5, `--text-secondary on --sidebar >= 4.5 (${contrastRatio(secondary, sidebar).toFixed(2)})`);
  assert.ok(contrastRatio(note, surface) >= 7.0, `--text-note on --surface >= 7.0 (${contrastRatio(note, surface).toFixed(2)})`);
  assert.ok(contrastRatio(note, bg) >= 7.0, `--text-note on --bg >= 7.0 (${contrastRatio(note, bg).toFixed(2)})`);
});

test("C1 & C3-2: controls, switches, segment controls, and status classes are unified across screens", () => {
  const styles = readFileSync("src/styles.css", "utf8");
  assert.match(styles, /\.switch-label input\[type="checkbox"\]\s*\{[^}]*width:\s*40px;[^}]*height:\s*20px;/, "WinUI 3 toggle applies globally");
  assert.doesNotMatch(styles, /\.projects-segment\b/, "legacy projects-segment replaced by .segment-control");
  assert.match(styles, /\.segment-control \.segment-button\[aria-pressed="true"\]/, "segment-control supports button mode");
  assert.match(styles, /\.badge\.attention\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--warn\)/, "attention badge uses outline + warn text without fill");
  assert.match(styles, /\.error-text[^{]*\{[^}]*color:\s*var\(--danger\)/, "error-text uses danger color");

  const existingPanel = readFileSync("src/components/ExistingImportPanel.tsx", "utf8");
  const stagedPanel = readFileSync("src/components/StagedDownloads.tsx", "utf8");
  assert.match(existingPanel, /className="button secondary"[\s\S]{0,240}さらに表示（残り/, "load-more button uses button secondary");
  assert.match(stagedPanel, /className="button secondary"[\s\S]{0,240}このファイルを移す/, "move-file button uses button secondary");
  assert.match(existingPanel, /<select\s+className="select-control"/, "existing-file select has bordered class");

  const genreBrowser = readFileSync("src/components/GenreBrowser.tsx", "utf8");
  assert.match(genreBrowser, /className="button secondary"[\s\S]{0,240}もう一度読み込む/, "reload button uses button secondary");

  const unlinked = readFileSync("src/components/UnlinkedFiles.tsx", "utf8");
  assert.match(unlinked, /<select className="select-control"/, "unlinked-files select has bordered class");
});

test("C2: flat ImportPage, ChipBar overflow controls, TOC heading, dialog button order, and popover placement", async () => {
  const styles = readFileSync("src/styles.css", "utf8");
  assert.match(styles, /:is\(\.settings-page,\s*\.import-page\)\s*\.settings-section\s*\{/, "ImportPage shares flat settings-section layout");
  assert.match(styles, /\.chip-bar-more\.start\b/, "ChipBar renders start overflow arrow");
  assert.match(styles, /\.chip-bar-more\.end\b/, "ChipBar renders end overflow arrow");

  const chipBar = readFileSync("src/components/ChipBar.tsx", "utf8");
  assert.match(chipBar, /horizontalWheelDelta/, "ChipBar converts vertical wheel to horizontal scroll");
  assert.match(chipBar, /overflowEdges/, "ChipBar tracks start/end overflow edges");

  const genreColumn = readFileSync("src/components/GenreColumn.tsx", "utf8");
  assert.match(genreColumn, /heading="ジャンルの目次"/, "AvatarGenreColumn labels itself as TOC");
  assert.match(genreColumn, /hint="見出しへ移動"/, "AvatarGenreColumn hints jump behavior");

  const editDialog = readFileSync("src/components/ProductEditDialog.tsx", "utf8");
  const footer = editDialog.slice(editDialog.lastIndexOf('<div className="row-actions">'));
  const saveIdx = footer.indexOf("保存");
  const cancelIdx = footer.indexOf("キャンセル");
  const ownIdx = footer.indexOf("所持アバターにする");
  assert.ok(saveIdx > 0 && cancelIdx > saveIdx && ownIdx > cancelIdx, "ProductEditDialog places Save before Cancel and Promote at far right");

  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { popoverOpensUp } = await server.ssrLoadModule("/src/popoverPlacement.ts");
    assert.equal(popoverOpensUp({ top: 100, bottom: 132 }, 800, 260), false, "enough space below opens downward");
    assert.equal(popoverOpensUp({ top: 650, bottom: 682 }, 760, 260), true, "near bottom with space above flips upward");
    assert.equal(popoverOpensUp({ top: 80, bottom: 112 }, 200, 260), false, "when below has more room than above, stays downward");
  } finally {
    await server.close();
  }
});

test("C3-3 & C4: configureAllLabel distinguishes empty/manual/unreadable states and SettingsPage removes debug disclosure", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { configureAllLabel } = await server.ssrLoadModule("/src/components/AgentClients.tsx");
    assert.equal(configureAllLabel(null), "確認中…");
    assert.equal(configureAllLabel([]), "見つかったエージェントはありません");
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: false, automatic: true, config: "none", skill: "none", verified: true, manual: "" }]),
      "見つかったエージェントはありません",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: false, config: "manual", skill: "unsupported", verified: true, manual: "" }]),
      "自動設定できるエージェントはありません",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "unreadable", skill: "none", verified: true, manual: "" }]),
      "手動で設定してください",
    );
    // claude CLI が PATH に無い・`mcp get` が失敗したとき（agent_setup.rs の Unknown）も「設定済み」と出さない。
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "unknown", skill: "none", verified: true, manual: "" }]),
      "手動で設定してください",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "current", skill: "current", verified: true, manual: "" }]),
      "見つかったエージェントは設定済み",
    );
    assert.equal(
      configureAllLabel([{ id: "a", label: "A", installed: true, automatic: true, config: "none", skill: "none", verified: true, manual: "" }]),
      "見つかった 1 件に設定",
    );
  } finally {
    await server.close();
  }

  const settingsPage = readFileSync("src/pages/SettingsPage.tsx", "utf8");
  assert.doesNotMatch(settingsPage, /実機未確認|未検証/, "internal verification memo removed from user UI");
  assert.match(settingsPage, /nav\.setBeforeLeave\(/, "SettingsPage guards switching categories with an unsaved KnowledgeEditor");
  assert.doesNotMatch(settingsPage, /addEventListener\("click"/, "leaving is guarded at the hash layer, not by catching link clicks");
  assert.match(settingsPage, /className="settings-status error-text"/, "save errors use error-text");

  const knowledgeEditor = readFileSync("src/components/KnowledgeEditor.tsx", "utf8");
  assert.match(knowledgeEditor, /<span className="badge">保存で確定<\/span>/, "base body header marks save-to-confirm");
  assert.match(knowledgeEditor, /<span className="badge">すぐ保存<\/span>/, "base body member section marks immediate save");
  assert.match(knowledgeEditor, /アバターを入れる・外すと、その場で保存します/);
});

function fakeHashWindow(initial) {
  let hash = initial;
  const listeners = new Set();
  const fire = () => { for (const listener of [...listeners]) listener(); };
  const win = {
    location: {},
    history: { replaceState: (_state, _title, url) => { hash = url === "#" ? "" : url; } },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    /** 戻る／進む・リンク・検索欄・通知・拡張と同じく、hash が変わって hashchange が届く。 */
    go(next) { hash = next; fire(); },
    listeners,
  };
  Object.defineProperty(win.location, "hash", {
    get: () => hash,
    // 実ブラウザと同じく、hash を入れると（値が変わったときだけ）あとで hashchange が届く。
    set: (next) => { if (next === hash) return; hash = next; queueMicrotask(fire); },
  });
  return win;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("C2-1: an unsaved draft holds every hash change until confirmed, and cancelling keeps the screen", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { installHashGate, setLeaveGuard } = await server.ssrLoadModule("/src/leaveGuard.ts");
    const win = fakeHashWindow("#/settings");
    const shown = [];
    const stop = installHashGate(win, (hash) => shown.push(hash));

    // 確認が無ければ、そのまま切り替わる。
    win.go("#/projects");
    win.go("#/settings");
    assert.deepEqual(shown, ["#/projects", "#/settings"]);

    // 取り消すと hash が元に戻り、画面は切り替わらない。
    const asked = [];
    let answer = false;
    const remove = setLeaveGuard(async (next) => { asked.push(next); return answer; });
    win.go("#/search");
    assert.equal(win.location.hash, "#/settings", "the hash is put back while asking");
    await settle();
    assert.deepEqual(asked, ["#/search"]);
    assert.deepEqual(shown, ["#/projects", "#/settings"], "the screen did not change");
    assert.equal(win.location.hash, "#/settings");

    // 確認中に続けて届いた変化（検索欄へ続けて打つ等）は、確認を重ねない。
    win.go("#/search");
    win.go("#/search");
    await settle();
    assert.deepEqual(asked, ["#/search", "#/search"], "one question per pending move");

    // 確かめて進むと、その行き先へ 1 回だけ切り替わり、もう一度は聞かない。
    answer = true;
    win.go("#/asset-update-log");
    await settle();
    assert.equal(win.location.hash, "#/asset-update-log");
    assert.equal(shown.at(-1), "#/asset-update-log");
    assert.equal(asked.length, 3, "the confirmed move is not asked again");

    // 外したあとは確認しない。拡張からの移動（hash を入れるだけ）もそのまま通る。
    remove();
    win.location.hash = "#/avatar/lime";
    await settle();
    assert.equal(shown.at(-1), "#/avatar/lime");
    assert.equal(asked.length, 3);

    // 後から登録された確認を、前の確認の後始末が外さない。
    const removeOld = setLeaveGuard(() => false);
    const removeNew = setLeaveGuard(() => false);
    removeOld();
    win.go("#/projects");
    await settle();
    assert.equal(win.location.hash, "#/avatar/lime", "the newer guard still holds");
    assert.equal(shown.at(-1), "#/avatar/lime");
    removeNew();
    stop();
    assert.equal(win.listeners.size, 0, "the listener is removed");
  } finally {
    await server.close();
  }
});

test("C2-2: wheel over an overflowing strip moves it sideways only until the edge, then lets the page scroll", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { horizontalWheelDelta } = await server.ssrLoadModule("/src/scrollEdges.ts");
    const { settingsNavWheelDelta } = await server.ssrLoadModule("/src/settingsNav.ts");
    const wheel = (deltaY, deltaX = 0) => ({ deltaX, deltaY, deltaMode: 0, ctrlKey: false });
    const strip = (scrollLeft) => ({ clientWidth: 300, scrollWidth: 800, scrollLeft });
    assert.equal(horizontalWheelDelta(wheel(100), strip(0)), 100, "at the start, wheel down moves the strip");
    assert.equal(horizontalWheelDelta(wheel(-100), strip(0)), null, "at the start, wheel up scrolls the page");
    assert.equal(horizontalWheelDelta(wheel(100), strip(500)), null, "at the end, wheel down scrolls the page");
    assert.equal(horizontalWheelDelta(wheel(100), strip(499.5)), null, "a sub-pixel remainder counts as the end");
    assert.equal(horizontalWheelDelta(wheel(-100), strip(500)), -100, "at the end, wheel up moves the strip back");
    assert.equal(horizontalWheelDelta(wheel(40), strip(200)), 40, "in the middle the strip moves");
    assert.equal(horizontalWheelDelta(wheel(0), strip(200)), null, "no movement, nothing to take");
    // 設定のカテゴリ帯と右パネルのタブも同じ計算を使う。
    assert.equal(settingsNavWheelDelta(wheel(100), strip(500)), null);
    assert.equal(settingsNavWheelDelta(wheel(100), strip(0)), 100);
  } finally {
    await server.close();
  }
});

test("C2-3: ChipBar keeps the user's sideways position across re-renders and only reveals a newly chosen chip", async (t) => {
  const { parseHTML } = await import("linkedom");
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const saved = {};
  const globals = { window, document: window.document, HTMLElement: window.HTMLElement, Event: window.Event };
  for (const [name, value] of Object.entries(globals)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  // 帯は幅 300px、中身は 100px のチップが 8 個（800px）。linkedom は配置を計算しないので、ここで与える。
  const proto = window.HTMLElement.prototype;
  const layout = (name, read) => Object.defineProperty(proto, name, { configurable: true, get() { return read(this); } });
  const scrollLeft = new WeakMap();
  Object.defineProperty(proto, "scrollLeft", {
    configurable: true,
    get() { return scrollLeft.get(this) ?? 0; },
    set(value) { scrollLeft.set(this, Math.max(0, Math.min(500, value))); },
  });
  const isTrack = (node) => node.classList?.contains("chip-bar-track");
  layout("clientWidth", (node) => (isTrack(node) ? 300 : 100));
  layout("scrollWidth", (node) => (isTrack(node) ? 800 : 100));
  layout("offsetWidth", () => 100);
  layout("offsetLeft", (node) => (node.getAttribute?.("data-index") ? Number(node.getAttribute("data-index")) * 100 : 0));

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  let root;
  try {
    const { ChipBar } = await server.ssrLoadModule("/src/components/ChipBar.tsx");
    const render = (active, label = "a") => createElement(
      ChipBar,
      { label: "ジャンル", activeKey: String(active) },
      Array.from({ length: 8 }, (_, index) => createElement(
        "a",
        { key: index, href: `#/assets/${index}`, "data-index": String(index), className: index === active ? "chip-bar-item active" : "chip-bar-item" },
        `${label}${index}`,
      )),
    );
    root = createRoot(window.document.getElementById("root"));
    await act(async () => root.render(render(0)));
    const track = window.document.querySelector(".chip-bar-track");
    assert.equal(track.scrollLeft, 0);

    // 利用者が帯を横へ送る（ホイール）。帯の途中なのでページは動かさない。
    const spin = (deltaY) => {
      const event = new window.Event("wheel", { cancelable: true });
      Object.assign(event, { deltaX: 0, deltaY, deltaMode: 0, ctrlKey: false });
      track.dispatchEvent(event);
      return event.defaultPrevented;
    };
    assert.equal(spin(300), true, "the strip takes the wheel while it can move");
    assert.equal(track.scrollLeft, 300);

    // 親が描き直しても（子の要素は毎回新しい）、選んだチップへ引き戻さない。
    await act(async () => root.render(render(0, "b")));
    await act(async () => root.render(render(0, "c")));
    assert.equal(track.scrollLeft, 300, "re-rendering keeps the position the user chose");

    // 端まで送ったら、ホイールはページに返す。
    assert.equal(spin(300), true);
    assert.equal(track.scrollLeft, 500);
    assert.equal(spin(100), false, "at the end the page scrolls instead");
    assert.equal(track.scrollLeft, 500);

    // 選んでいるチップが変わったときは、見える位置へ寄せる。
    await act(async () => root.render(render(1)));
    assert.equal(track.scrollLeft, 100 - 36, "a newly chosen chip is brought into view");

    window.__LIBMANOR_FRAME__ = "macos";
    await act(async () => root.render(render(1)));
    const bar = track.querySelector(".chip-indicator");
    assert.ok(bar.hidden);
    const motions = [];
    bar.animate = (frames, options) => {
      const motion = { frames, options, cancel() { this.cancelled = true; } };
      motions.push(motion);
      return motion;
    };
    const rect = (left, width) => ({ left, width, top: 12, height: 28 });
    track.getBoundingClientRect = () => rect(30, 300);
    track.scrollTop = 0;
    for (const [index, node] of track.querySelectorAll(".chip-bar-item").entries()) {
      node.getBoundingClientRect = () => rect(30 + index * 100 - track.scrollLeft, index === 2 ? 80 : 100);
    }
    bar.getBoundingClientRect = () => rect(30 + 150 - track.scrollLeft, 90);
    await act(async () => root.render(render(2)));
    assert.equal(bar.style.left, "200px");
    assert.equal(motions[0].frames[0].transform, "translateX(-100px) scaleX(1.25)");
    assert.equal(motions[0].options.duration, 260);
    const scrolls = [];
    track.scrollTo = (options) => scrolls.push(options);
    await act(async () => root.render(render(4)));
    assert.equal(motions[0].cancelled, true);
    assert.equal(motions[1].frames[0].transform, "translateX(-250px) scaleX(0.9)");
    assert.deepEqual(scrolls, [{ left: 236, behavior: "smooth" }]);
    motions[0].onfinish();
    assert.equal(bar.hidden, false);
    motions[1].onfinish();
    assert.equal(bar.hidden, true);
    window.matchMedia = () => ({ matches: true });
    await act(async () => root.render(render(6)));
    assert.equal(track.scrollLeft, 436);
    assert.equal(motions.length, 2);
    delete window.__LIBMANOR_FRAME__;
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});
