import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const sidebar = read("native/LibManor/SidebarDownloads.cs");
const react = read("src/components/SidebarDownloads.tsx");
const section = (start, end) => {
  const from = sidebar.indexOf(start);
  const to = sidebar.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return sidebar.slice(from, to);
};

test("the download button offers the same context actions as the React footer", () => {
  const menu = section("private MenuFlyout DownloadMenu()", "private bool ClearDownloadEntries");
  assert.match(sidebar, /downloadsButton.ContextFlyout == null\) downloadsButton.ContextFlyout = DownloadMenu\(\)/);
  for (const title of ["ダウンロード一覧を閉じる", "ダウンロード一覧を開く", "完了した項目を消す", "失敗した項目を消す"]) {
    assert.ok(react.includes(title) && menu.includes(title), title);
  }
  assert.match(menu, /menu.Opening \+=[\s\S]*?menu.Items.Clear\(\)/);
  assert.match(menu, /if \(owner != client\) return;/);
  for (const value of ["true", "false"])
    assert.ok(menu.includes("Clear(" + value + "), downloads.Any(e => e.Succeeded == " + value + ")"));
});

test("history removal checks the current outcome, keeps in-flight work and rolls back a failed journal write", () => {
  const clear = section("private bool ClearDownloadEntries", "private async Task OpenSavedDownload");
  assert.match(sidebar, /DownloadOutcome.Receiving or DownloadOutcome.Moving => null/);
  assert.match(clear, /entry.Succeeded == succeeded && \(single == null \|\| entry == single\)/);
  assert.match(clear, /var previous = downloads.ToArray\(\)[\s\S]*?written = SaveDownloads\(\);\s*if \(!written\)[\s\S]*?downloads.AddRange\(previous\)/);
  assert.match(clear, /if \(downloads.Count == 0\) downloadsFlyout\?\.Hide\(\);\s*else redrawDownloads\?\.Invoke\(\);/);
  assert.doesNotMatch(clear, /File\.|Directory\.|\.Send\(|Request\(|LiveWork\(|RecoverDownload\(/);
  assert.match(sidebar, /if \(entry.Succeeded == false\)\s*\{\s*var dismiss = FileLink\("消す", \(\) => ClearEntries\(false, entry\)\)/);
  assert.match(sidebar, /if \(entry.Succeeded is bool done\)\s*ActionItem\(menu, "一覧から消す", \(\) => ClearEntries\(done, entry\)\)/);
});

test("open product is available directly for catalog rows and does not start a transfer", () => {
  for (const label of ["商品を開く", "アプリ内で商品を開く", "BOOTH の商品ページを開く", "消す"])
    assert.ok(sidebar.includes(label) && react.includes(label), label);
  const open = section("void ShowProduct()", "void ShowFiles()");
  assert.match(open, /host != client.Host \|\| downloadsFlyout != flyout[\s\S]*?flyout.Hide\(\);\s*OpenProduct\(entry.Id\);/);
  assert.match(sidebar, /if \(item != null \|\| entry.Target.Valid\)\s*\{\s*void ShowProduct\(\)[\s\S]*?if \(item != null\)\s*\{\s*void ShowFiles\(\)/);
  assert.doesNotMatch(open, /UnityImport|RecoverDownload|DownloadSelectedFile/);
  assert.match(sidebar, /FileLink\("商品を開く", ShowProduct\)[\s\S]*?row.Children.Add\(productLink\)[\s\S]*?ActionItem\(menu, "アプリ内で商品を開く", ShowProduct\)/);
  assert.match(sidebar, /if \(entry.Target.Valid\)\s*ActionItem\(menu, "BOOTH の商品ページを開く"/);
});

test("indeterminate transfers keep the byte count and determinate transfers show a bounded percentage", () => {
  const progress = section("private void SetDownloadProgress", "private MenuFlyout DownloadMenu");
  assert.match(progress, /entry.Total = phase == "moving" \? 0 : Math.Max\(0, total\)/);
  assert.match(progress, /Math.Clamp\(received, 0, entry.Total\) : Math.Max\(0, received\)/);
  assert.match(progress, /Math.Floor\(100d \* entry.Received \/ entry.Total\)\}%/);
  assert.ok(progress.includes("FormatSize(entry.Received)} 受信"));
  assert.match(progress, /activeDownloadProgress.IsIndeterminate = entry.Total == 0/);
  assert.match(progress, /activeDownloadProgress.Value = entry.Total > 0 \? entry.Received : 0/);
  assert.match(progress, /AutomationProperties.SetName\(activeDownloadProgress, entry.File \+ "　" \+ entry.Status\)/);
  const rail = section("private void UpdateDownloadCount()", "private void SetDownloadProgress");
  assert.match(rail, /if \(counter.Value != badge\) counter.Value = badge/);
  const nav = read("native/LibManor/Navigation.cs");
  assert.match(nav, /Application.Current.Resources\["SurfaceButtonStyle"\]/);
  assert.match(nav, /Grid.SetColumnSpan\(badge, 2\)/);
  assert.doesNotMatch(nav, /new InfoBadge \{[^}]*Margin = new\([^)]*-/);
  assert.match(nav, /button.Click \+= \(_, _\) => run\(\);[\s\S]*?Content = button,[\s\S]*?SelectsOnInvoked = false, IsTabStop = false/);
  assert.match(nav, /downloadCommand = CommandEntry\("ダウンロード", .*ShowDownloads\)/);
  assert.match(rail, /if \(ToolTipService.GetToolTip\(downloadsButton\) as string != hint\)/);
  assert.doesNotMatch(rail, /active\?\.Status/);
});

test("the popover keeps its heading and cleanup actions together and shows the edition before a long title", () => {
  const header = section("private void ShowDownloads()", "void ClearEntries(bool succeeded");
  assert.ok(react.includes("download-popover-head-actions"));
  assert.match(header, /SearchLine\(Heading\("ダウンロード", 14\), actions\)/);
  assert.ok(header.indexOf("SearchLine(") < header.indexOf("new ScrollViewer"));
  const draw = section("void DrawHeader()", "async void Refresh()");
  assert.match(draw, /failed.Visibility = If\(downloads.Any\(entry => entry.Succeeded == false\)\)/);
  assert.match(draw, /line.Children.Add\(label\)[\s\S]*?entry.Variation \+ "　" \+ entry.Title[\s\S]*?line.Children.Add\(status\)/);
  assert.match(draw, /if \(unity\) flyout.Hide\(\);\s*LiveWork\(label, \(\) => OpenSavedDownload\(entry, local, unity\)/);
  assert.match(draw, /row.Children.Insert\(0, retry\)[\s\S]*?row.Children.Add\(dismiss\)[\s\S]*?row.Children.Add\(filesLink\)/);
});

test("history context actions follow the React order with copy and removal separated", () => {
  const reference = react.slice(react.indexOf("const buildEntryMenu"), react.indexOf('<div className="sidebar-downloads'));
  const draw = section("void Draw()", "async void Refresh()");
  const actions = ["保存先フォルダを開く", "アプリ内で商品を開く", "BOOTH の商品ページを開く",
    "再試行", "ファイル名をコピー", "エラー内容をコピー", "一覧から消す"];
  for (const source of [reference, draw]) {
    let previous = -1;
    for (const name of actions) {
      const pos = source.indexOf('"' + name + '"');
      assert.ok(pos > previous, name);
      previous = pos;
    }
  }
  assert.match(draw, /new MenuFlyoutSeparator\(\)[\s\S]*?"ファイル名をコピー"[\s\S]*?new MenuFlyoutSeparator\(\)[\s\S]*?"一覧から消す"/);
});

test("Shift+F10 and the menu key on history buttons open the same menu as right-click", () => {
  const keys = read("src/components/ContextMenu.tsx");
  assert.match(react, /contextMenuProps\(contextMenu, \(\) => buildEntryMenu\(entry\)/);
  assert.match(keys, /event.key === "ContextMenu" \|\| \(event.key === "F10" && event.shiftKey\)/);
  const row = section("line.ContextFlyout = menu;", "if (filesLink != null)");
  assert.match(row, /AutomationProperties.SetName\(menu, .*name.*entry.Variation/);
  assert.match(row, /line.KeyDown \+=[\s\S]*?e.Handled \|\| !ProductMenuKey\(e\)[\s\S]*?ChildOwnsContext\(source, line\)/);
  assert.match(row, /!line.IsLoaded \|\| downloadsFlyout != flyout[\s\S]*?host != client.Host \|\| !downloads.Contains\(entry\)\) return;/);
  assert.match(row, /e.Handled = true;\s*menu.ShowAt\(source as FrameworkElement \?\? line\);/);
  assert.doesNotMatch(row, /new MenuFlyout|Retry\(|OpenSavedDownload\(|ClearEntries\(/);
});

test("saving a rechecked edition preserves only the visible keyboard command on the same history entry", () => {
  const retain = section("Action? RememberKeyboardAction(", "void KeepVisibleRow(");
  assert.match(retain, /returnTo != null[\s\S]*?FocusManager.GetFocusedElement\(scroll.XamlRoot\)[\s\S]*?FocusState.Keyboard, Content: string command/);
  assert.match(retain, /line.Parent != list \|\| replaced != null && line != replaced \|\| !downloads.Contains\(entry\)/);
  assert.match(retain, /y >= scroll.ViewportHeight \|\| y \+ button.ActualHeight <= 0/);
  assert.match(retain, /!CurrentFlyout\(\) \|\| returnTo != null \|\| line.Parent == list[\s\S]*?p.Tag == entry[\s\S]*?b.Content as string == command/);
  assert.match(retain, /IsEnabled: true, Visibility: Visibility.Visible[\s\S]*?if \(next.IsLoaded\) next.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(retain, /DispatcherQueue|RecoverDownload\(|OpenSavedDownload\(|ClearEntries\(|\.Send\(/);
  assert.match(sidebar, /var restoreAction = RememberKeyboardAction\(replaced\);\s*change\(\);\s*restoreAction\?\.Invoke\(\);/);
});
