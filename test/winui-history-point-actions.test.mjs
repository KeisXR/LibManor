import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const react = read("src/components/localHistory/VisualTimelineView.tsx");
const visuals = read("native/LibManor/ProjectHistoryVisuals.cs");
const trial = read("native/LibManor/ProjectHistoryTrial.cs");
const menu = trial.slice(trial.indexOf("private MenuFlyout TimelineMenu"), trial.indexOf("private async Task Read("));

test("the timeline menu button and context click share the same guarded point actions", () => {
  assert.match(visuals, /var menu = TimelineMenu\(row, item, attached, avatars, label, pick\);[\s\S]*?Flyout = menu[\s\S]*?のその他の操作[\s\S]*?row.ContextFlyout = menu/);
  assert.match(menu, /Active && ticket == revision && row.IsLoaded && section.IsEnabled &&\s*!page.busy && photoAvatar == item.Text\("avatarId"\)/);
  assert.match(menu, /command.Click \+= [^\n]*if \(Current\(\)\) run\(\)/);
  for (const text of ["履歴に残す", "保護する", "保護を解除", "この時点に写真を追加…", "変更点を見る", "お気に入りを解除"])
    assert.ok(react.includes(text) && menu.includes(text), text);
  assert.match(menu, /Add\(comparison, \(\) => pick\(item.Text\("visualId"\)\)\)/);
  assert.match(menu, /StarPhoto\(item\), enabled: !item.Flag\("uncapturedPoint"\)/);
  assert.match(menu, /RunAction\(label, work, refresh\)/);
  assert.doesNotMatch(menu, /Send\(|Job\(|"confirmed"/);
});

test("promotion, protection and file changes depend on the unique live point behind the photo", () => {
  assert.match(visuals, /p.Text\("status"\) != "missing"[\s\S]*?GroupBy\(p => p.Text\("pointId"\)\).Where\(g => g.Count\(\) == 1\)/);
  assert.match(menu, /bool linked = PhotoCanRestore\(item, attached\);\s*if \(linked\) Work\("別フォルダへ復元…", \(\) => Restore\(attached\[id\], item\)\)/);
  assert.match(menu, /if \(linked\)\s*\{\s*var point = attached\[id\];\s*bool working = point.Text\("reason"\) == "working_backup"/);
  assert.match(menu, /working && item.Text\("restoreState"\) == "working_backup"[\s\S]*?Promote\(point\)/);
  assert.match(menu, /!working && item.Text\("restoreState"\) is "restorable" or "manual_attached_live"[\s\S]*?Protect\(point\)/);
  assert.match(menu, /p.Number\("generation"\) < point.Number\("generation"\)[\s\S]*?Compare\(point, attached.Values[\s\S]*?working \|\| p.Text\("reason"\) != "working_backup"[\s\S]*?refresh: false/);
  assert.match(trial, /private async Task Protect\([\s\S]*?ConfirmLive\(label[\s\S]*?Send\("protect"[\s\S]*?\["confirmed"\] = true/);
  assert.match(trial, /private async Task Promote\([\s\S]*?ConfirmLive\("作業中のバックアップを履歴に残しますか？"[\s\S]*?Send\("promote"[\s\S]*?\["confirmed"\] = true/);
});

test("adding a photo from a row preselects only its matched generation and still requires confirmation", () => {
  assert.match(menu, /AttachPhoto\(avatars, attached.Values.ToArray\(\), linked \? id : null\)/);
  const attach = visuals.slice(visuals.indexOf("private async Task AttachPhoto"), visuals.indexOf("private async Task StarPhoto"));
  assert.match(attach, /selectedPoint == null \? -1 : Array.FindIndex\(points, p => p.Text\("pointId"\) == selectedPoint\)/);
  assert.match(attach, /selectedPoint != null && selected < 0[\s\S]*?throw new InvalidOperationException[\s\S]*?await page.PickPicture\(\)/);
  assert.match(attach, /Prepend\("写真だけを残す"\)[\s\S]*?SelectedIndex = 0[\s\S]*?target.SelectedIndex = selected \+ 1[\s\S]*?await dialog.ShowAsync\(\) != ContentDialogResult.Primary[\s\S]*?points\[target.SelectedIndex - 1\].Text\("pointId"\)[\s\S]*?Send\("visualAttach", args\)/);
});
