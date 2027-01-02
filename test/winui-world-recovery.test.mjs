import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const cards = read("WorldDownloads");
const rows = read("WorldFiles");

test("card download status follows only the matching unresolved local file and variation", () => {
  assert.match(rows, /projectActions == null && client\.Host != null && !shared && !remote && !saved &&\s*file is \{ Status: "未取得" \}[\s\S]*?WatchCardDownload\(item, file, info, availability, actions, receive\)/);
  assert.match(cards, /idleStatus = availability\.Text[\s\S]*?active \? "" : idleStatus[\s\S]*?availability\.Text = status/);
  assert.match(cards, /owner != client[\s\S]*?d\.Id == item\.Id && d\.Warning\.Length == 0 && d\.File\.Length > 0 &&\s*d\.File == file\.Name && d\.Variation == file\.Variation/);
  assert.match(cards, /Succeeded: null[\s\S]*?順番待ち[\s\S]*?DownloadOutcome\.Moving[\s\S]*?receive\.IsEnabled = !active/);
  assert.match(cards, /Succeeded: false \} && !Equals\(history\?\.Tag, entry.Target\)[\s\S]*?FileLink\("ダウンロード履歴", ReturnToDownload\(entry.Target\)\)[\s\S]*?history.Tag = entry.Target;[\s\S]*?actions\.Children\.Remove\(history\)/);
  assert.doesNotMatch(cards, /Host\.Send|Request\(|DownloadSelectedFile|RetryDownload|\.Status\s*=[^=]/);
});

test("realized file controls refresh in place on progress, failure and journal clearing", () => {
  const rail = read("SidebarDownloads");
  assert.match(rail, /void UpdateDownloadCount\(\)\s*\{\s*RetireDownloadWarnings\(\);\s*CardDownloadsChanged\?\.Invoke\(\)/);
  for (const name of ["SetDownloadProgress", "ClearDownloadEntries", "FinishDownload"]) {
    const method = rail.split(" " + name + "(")[1].split("\n    }")[0];
    assert.match(method, /UpdateDownloadCount\(\);/);
  }
  assert.match(cards, /info\.Loaded \+=[\s\S]*?CardDownloadsChanged \+= Update;\s*Update\(\);[\s\S]*?info\.Unloaded \+= .*CardDownloadsChanged -= Update/);
  assert.match(cards, /if \(note\.Text != text\) note\.Text = text;[\s\S]*?info\.Inlines\.Remove\(note\)/);
});

test("world management restores its filtered selection only after returning from the same card", () => {
  const world = read("WorldBrowser");
  assert.match(world, /history\.TryPeek\(out var last\) && last\.ManageWorlds && last\.Route == route/);
  assert.match(world, /last\.Genre == workspace\.Genre && last\.Query == workspace\.Query &&\s*last\.Selected\.FirstOrDefault\(\) == focus/);
  assert.match(world, /position = previous\.Position;[\s\S]*?workspace\.ApplyFilters\(previous\.Genre, previous\.Avatar, previous\.Query, previous\.Scope\);\s*workspace\.Sort = previous\.Sort;\s*workspace\.RestoreSelection\(previous\.Selected, previous\.SelectionAnchor\)/);
  assert.match(world, /else if \(!manageWorlds\)[\s\S]*?workspace\.ApplyFilters\(workspace\.Genre, query: workspace\.Query\)[\s\S]*?workspace\.Select\(focus\)/);
});
