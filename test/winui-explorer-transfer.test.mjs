import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name, import.meta.url), "utf8");

test("realized explorer rows follow downloads even without a remote share and detach on unload", () => {
  assert.match(read("RemoteItems.cs"), /WatchRowTransfer\(text\);\s*if \(!workspace.State.RemoteConfigured\) return/);
  const live = read("WorldDownloads.cs").split("private void WatchCardDownload")[0];
  assert.match(live, /Succeeded: null, Warning.Length: 0[^]*?MatchesTransfer[^]*?row.SetTransfer\("", ""\)/);
  assert.match(live, /DataContextChanged \+= Recycled[^]*?CardDownloadsChanged \+= Update[^]*?DataContextChanged -= Recycled[^]*?CardDownloadsChanged -= Update/);
  assert.equal(read("MainPage.xaml").match(/StatusBrush,Mode=OneWay/g)?.length, 3);
  assert.match(read("LiveLibrary.cs"), /entry.Outcome == DownloadOutcome.Moving && phase != "moving"\) return/);
});

test("an active status opens the existing history even while busy and never reissues the request", () => {
  const status = read("QuickFiles.cs").split("private void OpenRowStatus")[1].split("\n    }")[0];
  assert.match(status, /!CurrentFileRow\(row\)\) return;\s*if \(row.HasTransfer\)[^]*?ShowDownloads\(\);\s*return;\s*}\s*if \(busy\) return/);
  assert.doesNotMatch(status, /RetryDownload|DownloadSelectedFile|Request\(/);
});

test("search and world cards open the current file scope and reject recycled or stale rows", () => {
  const card = read("MainPage.xaml").split('x:Key="ProductCard"')[1].split('</DataTemplate>')[0];
  assert.match(card, /Click="OpenRowStatus" Loaded="WatchFileStatus"[^]*?CanCheckFiles[^]*?StatusHint,Mode=OneWay/);
  assert.match(read("SearchPage.cs"), /SearchMatch = m, Entries = ExplorerEntry\.From\(m\)/);
  assert.match(read("QuickFiles.cs"), /IsExplorer && rows\.Contains\(row\)[^]*?Screen.Search && searchView\?\.Products.Contains\(row\)/);
  assert.match(read("LiveFiles.cs"), /if \(!CurrentFileRow\(explorer\)\) return;[^]*?ExplorerEntry.ForStatus/);
});
