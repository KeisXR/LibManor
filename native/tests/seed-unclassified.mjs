import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Both callers create an exclusive, disposable trial directory and stop
// the debug host first. Avoid the JSON import's immediate classification.
export async function seedUnclassified(root, count, expectedProducts = 0) {
  const trial = join(root, "trial", "uno-live");
  const path = join(trial, "library.sqlite");
  for (const dir of [root, join(root, "trial"), trial]) assert.ok((await lstat(dir)).isDirectory());
  const stat = await lstat(path);
  assert.ok(stat.isFile() && stat.nlink === 1);
  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='uno_trial'").get()?.value, "1");
    assert.equal(db.prepare("SELECT count(*) AS n FROM products").get().n, expectedProducts);
    db.exec("BEGIN IMMEDIATE");
    const insert = db.prepare("INSERT INTO products (booth_id,title,description_snippet,imported_at,updated_at) VALUES (?,?,?,?,?)");
    const stamp = "2026-01-01T00:00:00Z";
    for (let i = 0; i < count; ++i)
      insert.run(String(990000000000 + i), "架空の衣装 " + (i + 1), "星空シリーズのワンピースとリボンのセット", stamp, stamp);
    assert.equal(db.prepare("SELECT count(*) AS n FROM products WHERE CAST(booth_id AS INTEGER) BETWEEN 990000000000 AND 990000049999 AND extracted_at IS NULL AND category IS NULL").get().n, count);
    db.exec("COMMIT");
  } finally { db.close(); }
}
