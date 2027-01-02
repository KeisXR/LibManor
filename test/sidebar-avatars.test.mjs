import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseHTML } from "linkedom";
import { createServer } from "vite";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const card = (id, extra = {}) => ({
  id,
  displayName: id,
  baseBody: null,
  baseBodyName: null,
  aliases: [],
  isBuiltin: false,
  isPlaceholder: false,
  owned: true,
  thumbnailPath: null,
  thumbnailUrl: null,
  outfitCount: 0,
  hairCount: 0,
  gimmickCount: 0,
  genericCount: 0,
  ...extra,
});

test("the sidebar rows follow the saved order and only show avatars that are owned now", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { sidebarAvatarRows, toggleSidebarAvatar, sidebarAvatarChoices, sidebarAvatarCurrent, sameIds } =
      await server.ssrLoadModule("/src/sidebarAvatars.ts");
    const cards = [card("a"), card("b"), card("c", { owned: false }), card("d")];
    const ids = (rows) => rows.map((row) => row.id);

    assert.deepEqual(ids(sidebarAvatarRows(["d", "a"], cards)), ["d", "a"], "the order they were added in, not the list's");
    assert.deepEqual(ids(sidebarAvatarRows(["c", "gone", "b", "b"], cards)), ["b"], "not owned, unknown and repeated ids are left out");
    assert.deepEqual(ids(sidebarAvatarRows([], cards)), []);

    assert.deepEqual(toggleSidebarAvatar(["a"], "b"), ["a", "b"], "a new avatar goes to the end");
    assert.deepEqual(toggleSidebarAvatar(["a", "b", "c"], "b"), ["a", "c"]);
    assert.deepEqual(toggleSidebarAvatar(["gone", "a"], "b"), ["gone", "a", "b"], "ids that are not shown now stay saved");
    const before = ["a"];
    toggleSidebarAvatar(before, "b");
    assert.deepEqual(before, ["a"], "the saved list is not changed in place");

    assert.deepEqual(ids(sidebarAvatarChoices(cards)), ["a", "b", "d"], "the picker offers owned avatars only");

    // The avatar's own row marks the place; without one, 「アバター」 does (null).
    assert.equal(sidebarAvatarCurrent(["a"], cards, "a"), "a");
    assert.equal(sidebarAvatarCurrent(["a"], cards, "b"), null);
    assert.equal(sidebarAvatarCurrent(["c"], cards, "c"), null, "a saved avatar that is not owned has no row");
    assert.equal(sidebarAvatarCurrent(["a"], cards, null), null);
    assert.equal(sidebarAvatarCurrent(["a"], null, "a"), "a", "before the list loads, the saved ids decide");
    assert.equal(sidebarAvatarCurrent(["a"], null, "b"), null);

    assert.ok(sameIds(["a", "b"], ["a", "b"]));
    assert.ok(!sameIds(["a", "b"], ["b", "a"]));
    assert.ok(!sameIds(["a"], ["a", "b"]));
  } finally {
    await server.close();
  }
});

test("the avatar list opens under the + button, and upward when there is no room below", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { sidebarPickerPlace, SIDEBAR_PICKER_MIN_WIDTH } = await server.ssrLoadModule("/src/sidebarAvatars.ts");
    const rail = { left: 0, width: 212 };
    const down = sidebarPickerPlace({ top: 260, bottom: 282, left: 180 }, rail, 800);
    assert.deepEqual(down, { left: 10, width: SIDEBAR_PICKER_MIN_WIDTH, top: 288, bottom: null, maxHeight: 420 });

    // A wide sidebar: the list is as wide as the rows.
    assert.equal(sidebarPickerPlace({ top: 260, bottom: 282, left: 320 }, { left: 0, width: 360 }, 800).width, 340);

    // Near the bottom of a short window the list opens upward and stays inside the window.
    const up = sidebarPickerPlace({ top: 400, bottom: 422, left: 180 }, rail, 520);
    assert.equal(up.top, null);
    assert.equal(up.bottom, 126);
    assert.ok(up.maxHeight <= 400 - 6 - 12);

    // Little room either way: it takes the larger side and never collapses to nothing.
    const tight = sidebarPickerPlace({ top: 100, bottom: 122, left: 180 }, rail, 260);
    assert.equal(tight.bottom, null);
    assert.equal(tight.maxHeight, 120);

    assert.equal(sidebarPickerPlace({ top: 10, bottom: 32, left: 44 }, null, 800).left, 44, "without a sidebar it lines up with the button");
  } finally {
    await server.close();
  }
});

test("the sidebar's default width and the saved avatar list agree across CSS, the frontend and Rust", () => {
  const css = read("src/styles.css");
  const tokens = read("docs/design/tokens.css");
  const layout = read("src/uiLayout.ts");
  const model = read("src-tauri/src/model.rs");
  const schema = read("native/domain/src/schema.rs");
  const preview = read("src/preview/api.ts");

  const width = Number(/UI_RAIL_WIDTH = \{ min: \d+, max: \d+, default: (\d+) \}/.exec(layout)?.[1]);
  assert.ok(width > 0, "uiLayout.ts states the default width");
  assert.match(css, new RegExp(`--sidebar-width: ${width}px;`));
  assert.match(tokens, new RegExp(`--sidebar-width: ${width}px;`));
  assert.match(model, new RegExp(`DEFAULT_UI_RAIL_WIDTH: u32 = ${width};`));
  assert.match(schema, new RegExp(`\\("ui_rail_width", "${width}"\\)`));
  assert.match(preview, new RegExp(`uiRailWidth: ${width},`));

  // SettingsPatch rejects unknown fields, so the frontend's name must exist on the Rust side.
  assert.match(read("src/types.ts"), /sidebarAvatars: string\[\];/);
  assert.match(model, /pub sidebar_avatars: Option<Vec<String>>,/);
  // A new key is seeded on open; it needs no migration.
  assert.match(schema, /\("sidebar_avatars", "\[\]"\)/);
  assert.match(preview, /sidebarAvatars: \[\],/);
});

test("the section sits under マイセット, and its open row gets the same mark as the other nav rows", () => {
  const app = read("src/App.tsx");
  assert.match(app, /item\.icon === "sets" && <SidebarAvatars /);
  assert.match(app, /route\.page === "avatars" \|\| \(route\.page === "avatar" && sidebarAvatarId === null\)/, "「アバター」 gives the mark to the avatar's own row");

  const css = read("src/styles.css");
  const start = css.indexOf("==== 線のアクセント（朱）: 指定はこのブロックだけ ====");
  const end = css.indexOf("==== 線のアクセントここまで ====");
  const accent = css.slice(start, end);
  assert.match(accent, /\.nav-link, \.nav-sub-link, \.genre-link, \.settings-nav button \{ position: relative; \}/);
  assert.match(accent, /\.nav-sub-link\.active::before/);
  // The list floats over the page, so it is one of the layers the built-in browser's view hides behind.
  const component = read("src/components/SidebarAvatars.tsx");
  assert.match(component, /className="nav-pin-popover" role="dialog"/);
  assert.match(read("src/browserPanel.ts"), /"\.nav-pin-popover",/);
  assert.match(css, /\.nav-pin-popover \{[^}]*box-shadow: var\(--shadow\);/, "a floating layer uses the shadow, not the ring");
});

test("adding, opening and removing an avatar from the sidebar", async () => {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  // ?session=stored: the sample library with the setup already done.
  window.location = new URL("http://127.0.0.1:1420/?session=stored#/");
  window.history = { replaceState: (_state, _title, url) => { if (url) window.location.hash = url; } };
  window.confirm = () => true;
  for (const name of ["window", "document", "location", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "EventTarget"]) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: window[name] });
  }
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "test", clipboard: { writeText: async () => {} } },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  const delay = () => new Promise((resolve) => setTimeout(resolve, 10));
  let root;
  try {
    await server.ssrLoadModule("/src/preview/api.ts");
    const { api } = await server.ssrLoadModule("/src/api.ts");
    const { default: App } = await server.ssrLoadModule("/src/App.tsx");
    const wait = async (check, what) => {
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await act(delay);
      }
      assert.fail(`DOM did not settle (${what}): ${document.body.textContent.slice(0, 400)}`);
    };
    const click = async (node) => {
      assert.ok(node, "click target exists");
      await act(async () => {
        node.dispatchEvent(new window.Event("click", { bubbles: true }));
        await delay();
      });
    };
    const route = async (hash) =>
      act(async () => {
        location.hash = hash;
        window.dispatchEvent(new window.Event("hashchange"));
        await delay();
      });
    const nav = () => document.querySelector("#main-sidebar-nav");
    // Read names from the label: an avatar without an image shows its first letter as the thumbnail.
    const name = (node) => node.querySelector(".nav-label").textContent;
    const rows = () => [...nav().querySelectorAll(".nav-sub-row .nav-sub-link")].map(name);
    const current = () => [...nav().querySelectorAll('[aria-current="page"]')].map(name);
    const popover = () => document.querySelector(".nav-pin-popover");
    const option = (wanted) => [...popover().querySelectorAll(".nav-pin-option")].find((node) => name(node) === wanted);

    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(App)));
    await wait(() => nav()?.querySelector(".nav-empty-add"), "the empty row");

    // The section follows マイセット and comes before 作業・記録.
    const order = [...nav().children].map((node) => node.querySelector(".nav-group-head .nav-group-label, .nav-link .nav-label")?.textContent);
    assert.deepEqual(order.slice(0, 6), ["アバター", "アセット", "ワールド", "マイセット", "よく使う項目", "プロジェクト"]);
    assert.equal(nav().querySelector(".nav-pins").getAttribute("aria-label"), "よく使う項目");
    assert.ok(nav().querySelector(".nav-pins .favorite-edit"));
    const searchLinks = () => nav().querySelectorAll('a[href="#/search"]').length;
    assert.ok(document.querySelector(".sidebar-search input"));
    assert.equal(searchLinks(), 0, "expanded sidebar omits duplicate search link");
    await click(document.querySelector(".rail-toggle"));
    await wait(() => searchLinks() === 1 && !document.querySelector(".sidebar-search input"), "collapsed search link");
    await click(document.querySelector(".rail-toggle"));
    await wait(() => searchLinks() === 0 && document.querySelector(".sidebar-search input"), "expanded search box");
    const add = nav().querySelector(".nav-add");
    assert.equal(add.getAttribute("aria-label"), "よく使うアバターを追加");
    assert.equal(add.getAttribute("aria-expanded"), "false");
    assert.equal(popover(), null);

    // The empty row opens the same list as the + button.
    await click(nav().querySelector(".nav-empty-add"));
    await wait(() => popover()?.querySelector(".nav-pin-option"), "the list of owned avatars");
    assert.equal(add.getAttribute("aria-expanded"), "true");
    assert.equal(popover().getAttribute("role"), "dialog");
    assert.equal(popover().parentNode, document.body, "the list is drawn outside the sidebar so nothing clips it");
    const offered = [...popover().querySelectorAll(".nav-pin-option")].map(name);
    const owned = (await api.avatars()).filter((item) => item.owned).map((item) => item.displayName);
    assert.deepEqual(offered, owned, "only owned avatars are offered");
    assert.ok(offered.includes("ライム") && offered.includes("プラム"));

    // Choosing keeps the list open, so several can be added in a row. The newest goes last.
    await click(option("プラム"));
    await wait(() => rows().length === 1, "the first row");
    assert.ok(popover(), "the list stays open");
    assert.equal(option("プラム").getAttribute("aria-pressed"), "true");
    assert.equal(option("ライム").getAttribute("aria-pressed"), "false");
    await click(option("ライム"));
    await wait(() => rows().length === 2, "the second row");
    assert.deepEqual(rows(), ["プラム", "ライム"]);
    assert.equal(nav().querySelector(".nav-empty-add"), null);
    await wait(async () => (await api.settings()).sidebarAvatars.length === 2, "the saved list");
    assert.deepEqual((await api.settings()).sidebarAvatars, ["plum", "lime"]);

    // Escape closes the list.
    await act(async () => {
      document.dispatchEvent(new window.Event("keydown", { bubbles: true }));
      await delay();
    });
    assert.ok(popover(), "other keys leave it open");
    await act(async () => {
      const event = new window.Event("keydown", { bubbles: true });
      event.key = "Escape";
      document.dispatchEvent(event);
      await delay();
    });
    assert.equal(popover(), null);
    assert.equal(add.getAttribute("aria-expanded"), "false");

    // On an avatar with a row, that row marks the place instead of 「アバター」.
    assert.deepEqual(current(), ["アバター"]);
    const lime = [...nav().querySelectorAll(".nav-sub-row .nav-sub-link")].find((node) => name(node) === "ライム");
    assert.equal(lime.getAttribute("href"), "#/avatar/lime");
    await route("#/avatar/lime");
    await wait(() => current().join() === "ライム", "the avatar's row is current");
    assert.ok(lime.classList.contains("active"));
    assert.ok(!nav().querySelector(".nav-link.active"), "no other row is marked");
    // An avatar without a row still marks 「アバター」.
    const other = (await api.avatars()).find((item) => item.owned && !["lime", "plum"].includes(item.id));
    await route(`#/avatar/${other.id}`);
    await wait(() => current().join() === "アバター", "「アバター」 is current");

    // Removing a row saves the shorter list; the last removal brings the empty row back.
    const unpin = (wanted) => [...nav().querySelectorAll(".nav-sub-row")].find((row) => name(row) === wanted).querySelector(".nav-unpin");
    assert.equal(unpin("プラム").getAttribute("aria-label"), "プラム をよく使うアバターから外す");
    await click(unpin("プラム"));
    await wait(() => rows().join() === "ライム", "one row left");
    await wait(async () => (await api.settings()).sidebarAvatars.join() === "lime", "the saved list after removing");
    await click(unpin("ライム"));
    await wait(() => nav().querySelector(".nav-empty-add"), "the empty row again");
    assert.deepEqual((await api.settings()).sidebarAvatars, []);
  } finally {
    if (root) await act(async () => root.unmount());
    await server.close();
  }
});
