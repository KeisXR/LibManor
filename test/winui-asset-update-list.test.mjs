import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const list = read("native/LibManor/AssetUpdateList.cs");
const settings = read("native/LibManor/AssetUpdateSettings.cs");
const checks = read("native/LibManor/AssetChecks.cs");
const react = read("src/components/AssetUpdates.tsx");

test("the collapsed settings list uses the existing status, including disabled rows, without polling BOOTH", () => {
  for (const text of ["一覧を表示", "一覧を閉じる", "確認対象の商品名・BOOTH ID", "すべての結果", "更新あり", "確認失敗"]) {
    assert.ok(list.includes(text) && react.includes(text), text);
  }
  assert.match(settings, /var results = assetStatus.Rows\("rows"\);[^]*?results.Count\(r => r.Flag\("enabled"\)\)[^]*?showResults\(results\);/);
  assert.match(settings, /redrawAssetStatus \+= Draw;[^]*?redrawAssetStatus -= Draw;/);
  assert.match(list, /bool expanded = false;[^]*?toggle.Visibility = If\(rows.Length > 0\);[^]*?if \(section.Visibility != Visibility.Visible\) return;/);
  assert.doesNotMatch(list, /Request\(|Host.Send|ObserveAssetUpdates|StartAssetCheck|DispatcherTimer|Where\(.*Flag\("enabled"\)/);
});

test("settings match title or ID and page after applying the result filter", () => {
  assert.match(list, /const int pageSize = 50;/);
  assert.match(list, /rows.Where\([^]*?row.Text\("title"\) \+ " " \+ row.Text\("boothId"\)[^]*?1 => row.Rows\("changes"\).Length > 0,\s*2 => row.Text\("error"\).Length > 0/);
  assert.match(list, /Math.Max\(0, \(matches.Length - 1\) \/ pageSize\)[^]*?Math.Clamp\(page, 0, last\)[^]*?matches.Skip\(page \* pageSize\).Take\(pageSize\)/);
  assert.match(list, /input.Changed \+= _ => \{ page = 0; Draw\(true\); \};\s*filter.SelectionChanged \+= .*page = 0; Draw\(true\);/);
  for (const text of ["前の50件", "次の50件", "比較できる公開情報に変更なし", "未確認", "最終確認", "前回の更新", "BOOTH で確認"]) {
    assert.ok(list.includes(text) && react.includes(text), text);
  }
  assert.match(list, /time = ImportTime\(row.Text\("checkedAt"\)\)[^]*?if \(error.Length > 0 && changes.Length > 0\)[^]*?前回の更新/);
  assert.match(list, /id.Length is > 0 and <= 20 && id.All\(char.IsAsciiDigit\)[^]*?LiveButton\("BOOTH で確認"[^]*?OpenUpdateLink\(\$"https:\/\/booth.pm\/ja\/items\/\{id\}"\)/);
});

test("a stale or running check cannot change a target or acknowledge a different candidate", () => {
  assert.match(list, /int current = \+\+generation;[^]*?current == generation && section.IsLoaded &&\s*owner == client && assetOwner == client.Host/);
  assert.match(list, /bool CanChange\(\) => current\(\) && !busy && !checkingAssets && !assetStatus.Flag\("running"\);/);
  assert.match(list, /target.Toggled \+=[^]*?target.IsOn = enabled;\s*if \(!CanChange\(\)\) return;[^]*?\["enabled"\] = !enabled/);
  assert.match(list, /bool candidate = enabled && row.Text\("candidateKey"\).Length > 0;[^]*?if \(!candidate \|\| !CanChange\(\)\) return;[^]*?\["acknowledge"\] = true[^]*?ChangeUpdateTargets\(patch, observed: row\)[^]*?acknowledge.IsEnabled = candidate && !checking;/);
  assert.match(checks, /request\["revision"\] = row.Number\("revision"\);\s*request\["candidateKey"\] = row.Text\("candidateKey"\);/);
});
