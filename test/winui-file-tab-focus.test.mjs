import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const keys = read("PanelFileKeys");
const tabs = read("PanelTabs");
const files = read("PanelFiles");
const inspector = read("Inspector");

test("adding Files enters its own filter after the flyout closes, without scrolling an existing tab", () => {
  const add = tabs.split("private void AddTab(")[1].split("private void PanelHeaderMenu")[0];
  assert.match(add, /adding = tab == Panel.Files && !tabs.Contains\(tab\)[^]*?if \(adding\) enterFiles = panelRevision/);
  assert.match(add, /menu.Closed[^]*?DispatcherQueue.TryEnqueue[^]*?enterFiles == panelRevision[^]*?EnterFileTab\(\)/);
  assert.doesNotMatch(inspector, /EnterFileTab\(/);
  assert.match(inspector, /keepFolderListing\?\.Invoke\(selected\) == true\) return;\s*ResetFileTabKeys\(\)/);
  assert.match(keys, /fileTabSearch\?\.Box == box && pendingFileTabFocus != null/);
  assert.match(keys, /anchor.FocusState == FocusState.Unfocused[^]*?Scrolled: true[^]*?DetailScroll.VerticalOffset > 1\) return;/);
  assert.match(files, /RegisterFileTabSearch\(query, input, visit.Offset > 0\)/);
  assert.match(inspector, /if \(!inline && panel == Panel.Files\) RegisterFileTabSearch\(filter, input, restoreOffset > 0\)/);
});

test("the file tab and its filter are reachable in both directions without changing the selection", () => {
  assert.match(tabs, /tab == Panel.Files && panel == tab && e.Key == VirtualKey.Down[^]*?e.Handled = FocusFileTabSearch\(\);/);
  assert.match(keys, /!ctrl && !alt && e.Key == VirtualKey.Up[^]*?search.Box.FocusState != FocusState.Unfocused && !search.Input.Composing[^]*?active.Button.Focus\(FocusState.Keyboard\)/);
  assert.match(files, /else if \(visit.UnityOnly\) ClearFilters\(\);\s*else FocusTab\(Panel.Files\)/);
  assert.doesNotMatch(keys, /workspace\.Select|UnityImport|\.Send\(|OpenPanel\(/);
});

test("file commands are local to the visible inspector and preserve the tab reorder shortcut", () => {
  assert.match(read("MainPage.xaml"), /Inspector.PreviewKeyDown \+= FilePanelKey/);
  assert.match(keys, /!details \|\| panel != Panel.Files[^]*?branch != Editing[^]*?if \(branch != Inspector\) return/);
  assert.match(keys, /if \(alt && Ancestor<ScrollViewer>\(source\) == TabScroll\) return/);
  assert.match(keys, /e.Handled = true;[^]*?query.Input.Composing[^]*?fileTabNavigation\?\.Invoke\(e.Key\)[^]*?if \(find\) FocusFileTabSearch/);
  const nav = files.split("fileTabNavigation = key =>")[1].split("path.KeyDown")[0];
  assert.match(nav, /!Current\(\) \|\| composing \|\| loading/);
  assert.match(nav, /pendingFileTabFocus = DetailScroll\.Focus\(FocusState\.Programmatic\) \? DetailScroll : null;\s*Go\(target, delta\)/);
  assert.doesNotMatch(nav, /tabButtons|FocusTab\(/);
  assert.match(nav, /VirtualKey.L[^]*?path.Focus\(FocusState.Keyboard\)[^]*?path.SelectAll\(\)/);
  assert.match(nav, /key == VirtualKey.Left && back.IsEnabled\) NavigateWithKeys\(history.Back, -1\)/);
  assert.match(nav, /key == VirtualKey.Right && forward.IsEnabled\) NavigateWithKeys\(history.Forward, 1\)/);
  assert.match(nav, /key == VirtualKey.Up && up.IsEnabled\) NavigateWithKeys\(history.Current\?\.Parent\(listing\)\)/);
  assert.doesNotMatch(nav, /Back\(\)|Restore\(future|\.Commit\(|\.Send\(/);
});
