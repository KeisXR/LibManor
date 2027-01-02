import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const flow = read("UnityImport.cs");
const quick = read("QuickFiles.cs");
const picker = read("UnitySourcePicker.cs");

test("a stale ZIP preview returns only before target lookup, inspection or dispatch", () => {
  const start = flow.indexOf("bool sameArchive");
  const end = flow.indexOf("Task<JsonElement> Discover(");
  assert.ok(start > 0 && end > start);
  const listing = flow.slice(start, end);
  assert.match(listing, /sameArchive = canChooseSource && kind == "zip" && edition != null &&\s*!string.IsNullOrEmpty\(stamp\) && data.Text\("stamp"\) == stamp/);
  assert.match(listing, /!UnityArchiveSelection.ConfirmsEntry[^]*?if \(sameArchive && remoteSource == null\) return ImportNavigation.PreviewChanged;[^]*?ProjectTransfer.DirectEntry/);
  assert.match(listing, /!choices.Any\(c => search.Matches\(c.Label\)\)[^]*?if \(sameArchive\) return ImportNavigation.PreviewChanged;/);
  assert.match(listing, /ConfirmPreviewBatch[^]*?catch \(InvalidOperationException\) when \(sameArchive\) \{ return ImportNavigation.PreviewChanged; \}/);
  assert.doesNotMatch(flow.slice(end), /ImportNavigation.PreviewChanged/);
  assert.doesNotMatch(listing, /owner.Send\(|await /);
});

test("the failed edition remains reachable outside the query and requires a fresh package choice", () => {
  assert.match(quick, /if \(result == ImportNavigation.PreviewChanged && showPicker && IsLoaded && client.Host == owner\)\s*\{\s*choices\[chosen\] = choices\[chosen\].DiscardPreview\(filter\);\s*continue;/);
  assert.match(picker, /c.Index == state.Previous && c.ReviewArchive/);
  assert.match(picker, /void Restart\(\)\s*\{\s*recovery = null;/);
  assert.match(picker, /Unity には渡していません。[^]*?visible = \[pinned, \.\. visible.Where\(c => c.Index != pinned.Index\)\];/);
  assert.match(quick, /previewBatch: filter.PreviewBatch, reviewArchive: choices\[chosen\].ReviewArchive/);
  assert.match(flow, /if \(reviewArchive\)[^]*?!sameArchive[^]*?allowDirect = false;[^]*?if \(reviewArchive\) direct = -1;[^]*?ProjectTransfer.InitialEntries/);
});
