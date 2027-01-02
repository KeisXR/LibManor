import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const cs = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const page = cs("SettingsPage");
const agent = cs("AgentSettings");
const results = page.slice(page.indexOf("Setting[] hits = []"));

test("settings use committed IME text and never submit an older result on Enter", () => {
  assert.match(page, /var searchInput = search.WatchFilter\(\);/);
  assert.match(results, /searchInput.Changed \+= text =>\s*\{\s*var query = new LibrarySearch\(text\)/);
  assert.match(results, /search.PreviewKeyDown[^]*searchInput.Composing[^]*VirtualKey.Escape[^]*searchInput.Text != search.Text[^]*Select\(hits\[0\].Category, hits\[0\]\)/);
  assert.match(results, /result.Click [^]*version == sectionVersion && result.IsLoaded && !searchInput.Composing[^]*Select\(hit.Category, hit\)/);
  assert.match(page, /searchInput.Restore\(""\)[^;]*;\s*if \(search.Text.Length != 0\) search.Text = ""/);
  assert.doesNotMatch(page, /search.TextChanged \+=/);
});

test("settings result rows are reachable without traversing the whole settings rail", () => {
  assert.match(results, /if \(e.Key == VirtualKey.Down\) FocusHit\(0\)/);
  assert.match(results, /result.PreviewKeyDown[^]*VirtualKey.Up => index - 1[^]*VirtualKey.Down => Math.Min\(index \+ 1, results.Count - 1\)[^]*VirtualKey.Home => 0[^]*VirtualKey.End => results.Count - 1[^]*VirtualKey.Escape => -1/);
  assert.match(results, /if \(index < 0\)[^]*search.Focus\(FocusState.Keyboard\);\s*else find.Focus\(FocusState.Keyboard\);[^]*row.StartBringIntoView/);
  assert.match(page, /void PageHeader\(bool searching\)\s*\{\s*sectionVersion\+\+;\s*results.Clear\(\)/);
  assert.doesNotMatch(results, /SavePreferences|Collapse\(|\.Run\(|\.Write\(/);
});

test("category searches include available sections, and inactive receivers get a read-only hint per search session", () => {
  assert.match(results, /categories.Where\(c => entries.Any\(s => s.Category == c.Name\)\)[^]*LibrarySearch.SettingCategories\[c.Name\][^]*Concat\(sections.Where/);
  const shared = cs("SearchPage").split("private sealed class SearchAvailability")[1].split("private static Grid SearchLocation")[0];
  assert.match(shared, /"mcpStatus" : "editorStatus";\s*if \(!availability.TryGetValue\(operation, out var status\)\)\s*availability\[operation\] = status = Enabled\(operation\)/);
  assert.match(shared, /bool Active\(\) => row.IsLoaded && page.client.Host == host && current\(\)[^]*await status != false \|\| !Active\(\)[^]*AI エージェント連携[^]*Unity の中から使う/);
  assert.match(results, /availability.Describe\(row, hit.Parent, \(\) => version == sectionVersion && root.IsLoaded[^]*note.Text = hint[^]*AutomationProperties.SetHelpText\(row/);
  assert.match(page, /void Select\(string category[^]*availability.Clear\(\)/);
  assert.doesNotMatch(results + shared, /mcpSettings|editorEnable|editorDrafts|agentConfig|mcpRenew|editorRenew/);
});

test("a delayed settings read cannot steal focus or reopen a permissions dialog after newer input", () => {
  assert.match(page, /root.PreviewKeyDown[^]*interaction\+\+[^]*UIElement.PointerPressedEvent[^]*interaction\+\+/);
  assert.match(page, /bool CurrentJump\(\) => root.IsLoaded && route.Kind == Screen.Settings && version == sectionVersion &&\s*inputAtSelection == interaction/);
  assert.match(page, /if \(!row.IsLoaded \|\| !CurrentJump\(\)\) return;[^]*if \(link\?\.Parent != "agent"\)[^]*control.Focus\(FocusState.Keyboard\)/);
  assert.match(agent, /!destination.IsLoaded \|\| !currentJump\(\)\) return;[^]*destination.Focus\(FocusState.Keyboard\)/);
  assert.match(agent, /var before = await Request\("mcpStatus"\);[^]*if \(permission != null && !currentJump\(\)\) return;[^]*await ChooseAccess\(before, permission\)/);
  assert.match(agent, /shortcut = null;\s*retry.Loaded[^]*currentJump\(\)\) retry.Focus/);
});
