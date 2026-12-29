import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

test("asset selection follows the visible order and filters use actual file states", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { selectAsset, assetResults, assetStatus, saved, missing } = await server.ssrLoadModule("/src/assetExplorer.ts");
    const ids = ["a", "d", "b", "c"];
    assert.deepEqual(selectAsset(ids, ["a"], "b", "a", true, false), ["a", "b"]);
    assert.deepEqual(selectAsset(ids, ["a", "b"], "b", "a", true, false), ["a"]);
    assert.deepEqual(selectAsset(ids, ["b"], "a", "b", false, true), ["a", "d", "b"]);
    assert.deepEqual(selectAsset(ids, ["c"], "b", "d", true, true), ["c", "d", "b"]);
    assert.deepEqual(selectAsset(ids, ["a"], "b", "removed", false, true), ["b"]);
    const data = ids.map(boothId => ({ boothId, shop: "店", title: boothId, downloads: [], localFileCount: 0 }));
    data[0].downloads = [{ state: "local" }, { state: "missing", isNew: true }];
    data[1].compatibleAvatars = [{ id: "lime", displayName: "ライム" }];
    data[2].downloads = [{ state: "missing", superseded: true }];
    data[3].downloads = [{ state: "remote" }];
    const result = (scope, avatar = "", search = "") =>
      assetResults(data, search, avatar, scope, "title", ["c", "d", "removed"]).map(i => i.boothId);
    assert.deepEqual(result("recent"), ["c", "d"]);
    assert.deepEqual(result("all", "lime", "ライム"), ["d"]);
    for (const scope of ["updated", "saved", "missing"]) assert.deepEqual(result(scope), ["a"]);
    assert.equal(assetStatus(data[1]), "情報なし");
    assert.equal(missing(data[1]), false);
    assert.equal(saved(data[3]), false);
  } finally {
    await server.close();
  }
});
