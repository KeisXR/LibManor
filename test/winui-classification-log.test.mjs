import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../native/LibManor/" + file, import.meta.url), "utf8");
const log = read("LiveLogs.cs");
const page = read("ClassificationLogPage.cs");
const detail = log.slice(log.indexOf("private async Task ShowEntry("));

test("the recent list stays available with its product menus alongside the inline live log", () => {
  const rows = read("ActivityPages.cs");
  assert.match(read("AssetUpdateLog.cs"), /updates \? AssetUpdateLog\(\) : route.Key == "recent"[\s\S]*?: ClassificationLogPage\(\)/);
  assert.match(log, /recent \? "実行ごとの分類" : "直近の一覧"[\s\S]*?Navigate\(new\(Screen.Log, recent \? "" : "recent"\)\)/);
  assert.match(read("AssetUpdateLog.cs"), /ActivityPages\.Records\(workspace.State, false, OpenProduct, LogActions\(\), ClassificationMenu\)/);
  assert.match(rows, /openProduct\(row\.Product!\.Id\)[\s\S]*?logs && row\.Label == "分類" && row\.Product is \{ \} product && entry\.ContextFlyout is MenuFlyout menu\)\s*logActions\?\.Invoke\(menu, product\)/);
  assert.match(log, /ActionItem\(menu, "分類を編集…"[^;]*EditProductClassification\(product\)/);
  assert.match(log, /ClassificationMenu\(menu, product, [^;]*ProductLog\(product\)/);
  assert.match(log, /ActionItem\(menu, "この商品で絞り込む", narrow\)/);
  assert.match(log, /if \(BoothProductUrl\(product\) != null\)\s*ActionItem\(menu, "BOOTH で開く"[^;]*OpenBoothProduct\(product\)/);
  assert.match(log, /ActionItem\(menu, "管理対象から除外"[^;]*ExcludeFromMenu\(product, true\)/);
  assert.match(read("ProductMenu.cs"), /OpenProductLog\(Asset item\) => OpenClassificationLog\(item.Id\)/);
  assert.doesNotMatch(log, /ChooseEntry\(/);
  assert.match(page, /Navigate\(new\(Screen.Log, "product-log"\), \(\) => classificationView = ClassificationView.Product\(id\)\)/);
  assert.match(read("ProductEditor.cs"), /"productUpdate", \["revision"\] = item\.Text\("revision"\)/);
});

test("runs and their lazy entry lists page separately without a modal on load", () => {
  assert.match(page, /"runs", \["offset"\] = offset[\s\S]*?foreach \(var run in runs\) list.Children.Add\(Run\(run, token, loading\)\)/);
  assert.match(page, /section.Expanding \+= [^]*?entries.Children.Count == 0\) _ = Read\(position\)/);
  assert.match(page, /"entries", \["run"\] = run.Number\("id"\), \["offset"\] = start[\s\S]*?foreach \(var row in rows\) entries.Children.Add\(Entry\(row\)\)/);
  assert.match(page, /ClassificationPager\(entries, start, rows.Length, total/);
  assert.match(page, /ClassificationPager\(list, offset, runs.Length, result.Number\("total"\)/);
  assert.match(page, /const int size = 50;[\s\S]*?start - size[\s\S]*?start \+ size[\s\S]*?count == size && start \+ count < total/);
  assert.match(page, /ClassificationRetry\(entries, \(\) => _ = Read\(start\)\)/);
  assert.match(page, /ClassificationRetry\(list, \(\) => Load\(offset\)\)/);
  assert.doesNotMatch(page, /PickOne|ConfirmLive|ShowAsync|undoEntry/);
});

test("search commits IME text, supersedes pending reads and filters numeric title collisions only for ID links", () => {
  assert.match(page, /var input = search.WatchFilter\(\)/);
  assert.match(page, /input.Changed \+= [^;]*view.Edit\(text\);\s*Load\(view.Offset, debounce: true\)/);
  assert.match(page, /void Narrow\(\)[^]*?if \(view.Exact\) return;[^]*?OpenClassificationLog\(id\)/);
  assert.match(page, /Task.Delay\(200, token\)[\s\S]*?"entrySearch", \["query"\] = query \}, token\);\s*if \(token.IsCancellationRequested \|\| owner != client.Host\) return/);
  assert.match(page, /Where\(e => view.Includes\(e.Text\("boothId"\)\)\)[\s\S]*?AppendBatch\(list, matches, Entry, view.Rendered, count => view.Rendered = count\)/);
  assert.match(page, /pending\?\.Cancel\(\)[\s\S]*?page.Unloaded \+= [^;]*Stop\(\)/);
  assert.match(page, /input.Composing\) return;[\s\S]*?VirtualKey.F && Down\(VirtualKey.Control\)[\s\S]*?VirtualKey.Escape[\s\S]*?search.Text = ""/);
});

test("run and free search details can narrow once, and editing never confirms Undo", () => {
  assert.match(page, /ClassificationDisplay.Changes\(entry\)[\s\S]*?ShowEntry\(entry, filtered: exact\)/);
  assert.match(page, /view.ReturnEntry = key;\s*view.ReturnToFilter = false;\s*OpenProduct\(id\);[^]*?FileLink\(title, openProduct\)/);
  assert.match(page, /view.ReturnToFilter = true;\s*OpenClassificationLog\(id\);[^]*?key == view.ReturnEntry && filter == view.ReturnToFilter/);
  assert.match(page, /ActionItem\(menu, "元に戻す…", Details, reason == ""\)/);
  assert.match(page, /ClassificationDisplay.Diagnostic\(entry, product\) is \{ \} diagnostic[\s\S]*?CopyLibraryText\("診断情報", diagnostic\)/);
  assert.match(page, /if \(product != null\) ClassificationMenu\(menu, product, narrow\)/);
  assert.match(detail, /bool filtered\)/);
  assert.match(detail, /if \(!filtered && id != ""\)[\s\S]*?Follow\(\(\) =>[^]*?OpenClassificationLog\(id\)/);
  assert.match(detail, /Items\.Concat\(workspace\.State\.Worlds\)\.FirstOrDefault\(p => p\.Id == id\)/);
  assert.match(detail, /if \(product != null\)\s*body[^;]*Follow\(\(\) => EditProductClassification\(product\)\)/);
  assert.match(detail, /entry\.Flag\("undone"\) \? "取り消し済み" : entry\.Text\("undoBlocked"\)/);
  assert.match(detail, /next = action;\s*dialog\.Hide\(\);[\s\S]*?await dialog\.ShowAsync\(\);[\s\S]*?if \(next != null\) await next\(\);/);
  assert.match(detail, /else if \(result == ContentDialogResult\.Primary && reason == ""\)[\s\S]*?"undoEntry", \["entry"\] = entry\.Number\("id"\)/);
});

test("unresolved names open the dictionary with just the chosen name, from both list and detail", () => {
  assert.match(page, /menu.Opening \+=[\s\S]*?entry.Rows\("unresolvedNames"\)[\s\S]*?ProductCommand\(find, missing,[\s\S]*?EditKnowledge\(false, initialQuery: missing\)/);
  assert.match(log, /Request\("unresolved"\)[\s\S]*?AppendBatch\(body, names,[\s\S]*?query = name;\s*dialog\.Hide\(\)/);
  assert.match(log, /await EditKnowledge\(false, initialQuery: query \?\? ""\)/);
  assert.match(log, /LiveButton\("一覧をコピー", CopyNames\)/);
  assert.match(log, /ActionItem\(menu, "名前をコピー", \(\) => CopyLibraryText\("名前", name\)\)/);
  assert.match(detail, /entry\.Rows\("unresolvedNames"\)[\s\S]*?EditKnowledge\(false, initialQuery: name\)/);
  assert.match(detail, /names\.Length == 1[^;]*Search\(names\[0\]\)[\s\S]*?foreach \(var name in names\) ActionItem\(menu, name, \(\) => Search\(name\)\)/);
  assert.match(read("KnowledgeEditor.cs"), /string initialQuery = ""[\s\S]*?var query = new TextBox \{ Text = initialQuery \}[\s\S]*?SavedAvatarModel\.Match\(query\.Text/);
  assert.doesNotMatch(log, /"productUpdate"|"saveAvatar"|"saveKnowledge"/);
});

test("run and search details copy the four diagnostic fields without closing or undoing the selected entry", () => {
  const copy = detail.slice(detail.indexOf("if (ClassificationDisplay.Diagnostic("), detail.indexOf("if (product != null)"));
  assert.match(copy, /ClassificationDisplay\.Diagnostic\(entry, product\) is \{ \} diagnostic/);
  assert.match(copy, /void CopyDiagnostic\(\) => CopyLibraryText\("診断情報", diagnostic\)/);
  assert.match(copy, /FileLink\("診断情報をコピー", CopyDiagnostic\)/);
  assert.match(copy, /ActionItem\(copyMenu, "診断情報をコピー", CopyDiagnostic\)[\s\S]*?detail\.ContextFlyout = copyMenu/);
  assert.doesNotMatch(copy, /dialog\.Hide|Follow\(|Host\.Send|\.GetRawText\(/);
  const display = read("ClassificationDisplay.cs");
  const format = display.slice(display.indexOf("string? Diagnostic("), display.indexOf("public static string Details("));
  assert.match(format, /id\.All\(char\.IsAsciiDigit\)/);
  assert.match(format, /product is \{ IsAdult: false \} && product\.Id == id/);
  assert.match(format, /Where\(DiagnosticName\)/);
  assert.match(format, /boothId: \{id\}\\ncategory: \{before\} -> \{after\}\\nconfidence: \{confidence\}\\nunresolvedNames: \{names\}/);
  assert.doesNotMatch(format, /Details\(|\.GetRawText\(|"title"|"note"|"startedAt"|"beforeLinks"|"afterLinks"|"undoBlocked"/);
});

test("history restores independently paged runs and loaded matches after fresh reads", () => {
  const routes = read("Routes.cs");
  assert.match(routes, /Classification = classificationView\?\.Snapshot\(\)/);
  assert.match(routes, /route = next;\s*classificationView = null;/);
  assert.match(routes, /SetSource\(entry.Route\);[^]*?classificationView = entry.Classification;[^]*?entry.Classification != null\) return;/);
  assert.match(page, /Text = view.Query[^]*?search.WatchFilter\(\)/);
  assert.match(page, /view.Expanded.ContainsKey\(runId\)[^]*?section.IsExpanded = true;\s*loading.Add\(Read\(position\)\)/);
  assert.match(page, /section.Collapsed [^]*?view.Expanded.Remove\(runId\)/);
  assert.match(page, /target is \{ IsLoaded: false \}\) target.Loaded \+= Ready;[^]*?Loaded -= Ready;[^]*?started == interaction[^]*?target.Focus\(FocusState.Keyboard\)/);
  assert.match(page, /await Task.WhenAll\(loading\)[^]*?token.IsCancellationRequested[^]*?view != classificationView[^]*?target.Focus\(FocusState.Keyboard\);[^]*?scroll.ChangeView\(null, restore, null, true\)/);
  assert.doesNotMatch(read("ClassificationView.cs"), /JsonElement|Asset |Button|undoEntry|Action</);
});
