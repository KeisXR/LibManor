import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

test("adult thumbnails and cached previews follow the same opt-in without hiding products", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { dispatch } = await server.ssrLoadModule("/src/preview/api.ts");
    const products = () => dispatch("list_products_by_category", { category: "accessory" });
    const original = (await products()).find(item => item.isAdult);
    assert.ok(original?.title);
    assert.equal((await dispatch("get_settings", {})).showAdultImages, false);
    for (const enabled of [false, true, false]) {
      await dispatch("update_settings", { patch: { showAdultImages: enabled } });
      const item = (await products()).find(item => item.boothId === original.boothId);
      assert.equal(item.title, original.title);
      assert.equal(Boolean(item.thumbnailPath || item.thumbnailUrl), enabled);
      const edit = await dispatch("product_for_edit", { boothId: item.boothId });
      assert.equal(Boolean(edit.thumbnailPath || edit.thumbnailUrl), enabled);
      const preview = await dispatch("cache_product_preview", { boothId: item.boothId, reveal: true, download: true });
      assert.equal(Boolean(preview), enabled);
    }
  } finally {
    await server.close();
  }
});

test("preview selection moves inside the list and waits to load a large image", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const pane = await server.ssrLoadModule("/src/previewPane.ts");
    const ids = ["8800101", "8800102", "8800103"];
    assert.equal(pane.nextPreviewId(ids, null, "ArrowDown"), "8800101");
    assert.equal(pane.nextPreviewId(ids, null, "ArrowRight"), "8800101");
    assert.equal(pane.nextPreviewId(ids, null, "ArrowUp"), "8800103");
    assert.equal(pane.nextPreviewId(ids, null, "ArrowLeft"), "8800103");
    assert.equal(pane.nextPreviewId(ids, "8800101", "ArrowDown"), "8800102");
    assert.equal(pane.nextPreviewId(ids, "8800101", "ArrowRight"), "8800102");
    assert.equal(pane.nextPreviewId(ids, "8800102", "ArrowUp"), "8800101");
    assert.equal(pane.nextPreviewId(ids, "8800102", "ArrowLeft"), "8800101");
    assert.equal(pane.nextPreviewId(ids, "8800103", "ArrowDown"), "8800103");
    assert.equal(pane.nextPreviewId(ids, "8800101", "ArrowUp"), "8800101");
    assert.equal(pane.nextPreviewId(ids, "8800102", "Enter"), "8800102");
    assert.equal(pane.nextPreviewId([], null, "ArrowDown"), null);
    assert.equal(pane.isPreviewMoveKey("ArrowLeft"), true);
    assert.equal(pane.isPreviewMoveKey(" "), false);
    assert.equal(pane.shouldRequestLargePreview(true, false), false);
    assert.equal(pane.shouldRequestLargePreview(true, true), true);
    assert.equal(pane.shouldRequestLargePreview(false, false), true);
    assert.equal(pane.previewKeysBlocked("INPUT", false, false), true);
    assert.equal(pane.previewKeysBlocked("TEXTAREA", false, false), true);
    assert.equal(pane.previewKeysBlocked("SELECT", false, false), true);
    assert.equal(pane.previewKeysBlocked("ARTICLE", true, false), true);
    assert.equal(pane.previewKeysBlocked("BUTTON", false, true), true);
    assert.equal(pane.previewKeysBlocked("ARTICLE", false, false), false);
    assert.equal(pane.previewKeysBlocked("BUTTON", false, false), false);
    assert.ok(pane.PREVIEW_SETTLE_MS >= 400);
    assert.equal(pane.PREVIEW_PANE_WIDTH.default, 300);
    assert.equal(pane.PREVIEW_PANE_WIDTH.min, 240);
    assert.equal(pane.previewPaneMaxWidth(1440, null), 720);
    assert.equal(pane.previewPaneMaxWidth(1440, 900), 636);
    assert.equal(pane.previewPaneMaxWidth(1000, 500), 240);
    assert.equal(pane.clampPreviewPaneWidth(100, 1440, 900), 240);
    assert.equal(pane.clampPreviewPaneWidth(500, 1440, 900), 500);
    assert.equal(pane.clampPreviewPaneWidth(900, 1440, 900), 636);
    assert.equal(pane.clampPreviewPaneWidth(Number.NaN, 1440, null), 300);
    assert.equal(pane.clampStoredPreviewPaneWidth(10), 240);
    assert.equal(pane.clampStoredPreviewPaneWidth(9000), 1600);
    assert.equal(pane.clampStoredPreviewPaneWidth(420), 420);
    pane.rememberPreviewWidth(480);
    assert.equal(pane.rememberedPreviewWidth(), 480);
    pane.rememberPreviewWidth(10);
    assert.equal(pane.rememberedPreviewWidth(), 240);
    pane.rememberPreviewOpen(true);
    assert.equal(pane.rememberedPreviewOpen(), true);
    pane.rememberPreviewOpen(false);
    assert.equal(pane.rememberedPreviewOpen(), false);
  } finally {
    await server.close();
  }
});
