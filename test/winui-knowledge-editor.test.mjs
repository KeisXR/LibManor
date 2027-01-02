import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const editor = read("native/LibManor/KnowledgeEditor.cs");
const results = editor.slice(editor.indexOf("void Results()"), editor.indexOf("void Draw()"));
const react = read("src/components/KnowledgeEditor.tsx");

test("body searches include notes and all saved member names, including after membership changes", () => {
  const catalog = editor.slice(editor.indexOf("void ReadCatalog("), editor.indexOf('ReadCatalog(await Request("knowledge"))'));
  assert.match(catalog, /memberNames = avatars[^]*?GroupBy\(a => a\.Text\("baseBody"\)\)[^]*?g\.Select\(a => a\.Text\("displayName"\)\)\.ToArray\(\)/);
  assert.match(editor, /ReadCatalog\(latest\)[^]*?Related\(\);\s*Results\(\);\s*Check\(\)/);
  assert.match(editor, /素体名・アバター名・メモで検索/);
  assert.match(results, /if \(body\) return SavedAvatarModel\.Match\(query\.Text, row\.Text\("displayName"\), row\.Text\("id"\),\s*row\.Text\("note"\), string\.Join\(" ", Members\(row\.Text\("id"\)\)\)\)/);
  // The four-name preview must never limit the search itself.
  assert.match(results, /AppendBatch[^]*?var members = Members\(id\);[^]*?members\.Take\(4\)/);
  assert.match(results, /filter\.SelectedIndex switch[^]*?groups\.GetValueOrDefault\(row\.Text\("baseBody"\)[^]*?SavedAvatarModel\.Strings\(row, "aliases"\)/);
});

test("dictionary expansion can reach the last row and survives selection until search, filter or tab changes", () => {
  assert.doesNotMatch(results, /rows\.Take\(|先頭 200 件|rows\.Length > 200/);
  assert.match(results, /var search = \(body, query\.Text, filter\.SelectedIndex\);\s*if \(previousSearch != search\)\s*\{\s*previousSearch = search;\s*shown = 0;\s*results\.ChangeView\(null, 0, null, true\);/);
  assert.match(results, /AppendBatch\(section, rows, row =>[^]*?OpenEntry\(isBody, row\)[^]*?initialCount: shown, onCount: count => shown = count/);
  assert.match(editor, /void Draw\(\)[^]*?drawing = false;\s*Results\(\);\s*Check\(\)/);
  assert.match(editor, /searchInput = query\.WatchFilter\(\)[^]*?searchInput\.Changed [^\n]*Results\(\)[^]*?filter\.SelectionChanged [^\n]*Results\(\)/);
  assert.match(read("native/LibManor/Inspector.cs"), /Math\.Max\(40, initialCount\)[^]*?onCount\?\.Invoke\(next\)[^]*?if \(next == rows\.Length\) return/);
});

test("switching record, tab, or opening a related body honors the draft and preserves the last tab selection", () => {
  const open = editor.slice(editor.indexOf("void OpenEntry("), editor.indexOf("void Check()"));
  assert.match(open, /tabSelection\[body\] = selected\.Text\("id"\)/);
  assert.match(open, /if \(!dirty\) Apply\(\);\s*else AfterClose\(async \(\) => \{ if \(await CanLeave\(\)\) Apply\(\)/);
  assert.match(open, /if \(!await CanLeave\(\)\) return false;[^]*?OpenAvatar\(avatar\)/);
  assert.match(editor, /"素体を開く", \(\) => OpenEntry\(true, record\)/);
  assert.match(editor, /OpenEntry\(next, Find\(next, tabSelection\.GetValueOrDefault/);
  assert.match(editor, /tabHost.Content = LibraryPages.Choices\("対応表の種類", TabLabels\(\), body \? 1 : 0, SwitchTab\);\s*var answer = await dialog.ShowAsync\(\)/);
  assert.match(editor, /add.Click [^\n]*OpenEntry\(body, default\)/);
  assert.match(editor, /await dialog\.ShowAsync\(\);[^]*?afterClose = null;\s*if \(await action\(\)\) return;/);
  assert.doesNotMatch(editor, /tabs.IsEnabled = !dirty|button.IsEnabled = !dirty/);
});

test("dictionary header follows the React order and counts all matches before paging", () => {
  const toolbar = editor.slice(editor.indexOf("toolbar.Children.Add(tabHost)"), editor.indexOf("left.Children.Add(results)"));
  assert.match(toolbar, /tabHost\);[^]*?Add\(query\);[^]*?Add\(filter\);[^]*?LibraryPages.Line\(countLabel, add\)/);
  assert.match(react, /total\} 件中 .*matchedCount\} 件を表示[^]*?＋ 追加/);
  assert.match(editor, /TabLabels\(\) => \[\$"アバター \{avatars.Length\}", \$"素体 \{bodies.Length\}"\]/);
  assert.match(editor, /var labels = TabLabels\(\);[^]*?tabs.Items\[i\].Text = labels\[i\]/);
  assert.match(results, /var total = body \? bodies.Length : avatars.Length;\s*countLabel.Text = \$"\{total\} 件中 \{rows.Length\} 件を表示";[^]*?rows.Length == 0[^]*?AppendBatch/);
  const open = editor.slice(editor.indexOf("void OpenEntry("), editor.indexOf("void ShowAvatar("));
  assert.match(open, /body != nextBody[^]*?clearSearch = true;[^]*?query.Text = ""/);
  assert.doesNotMatch(open, /filter.SelectedIndex\s*=/);
});

test("dictionary rows keep React's short summary and full alias hints", () => {
  assert.match(react, /素体なし[^]*?record.aliases.slice\(0, 3\)/);
  assert.match(results, /まだ入っていません[^]*?members.Take\(4\)/);
  assert.match(results, /素体なし[^]*?Summary\(names.Take\(3\)\)[^]*?names.Length > 3 \? Summary\(names\) : detail/);
  assert.match(results, /SetHelpText\(button, hint\)[^]*?SetToolTip\(button,[^]*?\+ hint\)/);
});

test("undo follows the saved avatar across tabs only while the membership and both bodies still exist", () => {
  const undo = editor.slice(editor.indexOf("void ShowMembershipUndo()"), editor.indexOf("async Task SaveMembership("));
  assert.match(undo, /Find\(false, edit.AvatarId\)[^]*?member.Text\("baseBody"\) == edit.To/);
  for (const key of ["From", "To"]) assert.ok(undo.includes(`edit.${key} == "" || groups.ContainsKey(edit.${key})`));
  assert.match(undo, /member.Text\("displayName"\)[^]*?Visibility.Visible;\s*return;\s*\}\s*lastMembership = null/);
  const draw = editor.slice(editor.indexOf("void Draw()"), editor.indexOf("async Task<bool> RemoveEntry("));
  assert.match(draw, /ShowMembershipUndo\(\);[^]*?if \(!body \|\| selected.Text\("id"\) == ""\) fields.Children.Add\(feedback\)/);
  assert.doesNotMatch(draw, /lastMembership = null/);
  assert.match(editor, /lastMembership = reverting \? null : edit;[^]*?SaveMembership\(edit with \{ From = edit.To, To = edit.From \}, true\)/);
  assert.match(editor, /if \(current\)[^]*?else\s*\{\s*ShowMembershipUndo\(\);/);
});

test("body candidates wait for committed IME text and exclude current members", () => {
  const memberships = read("native/LibManor/BodyMembershipEditor.cs");
  assert.match(memberships, /search.WatchSetFilter\(text =>[^]*?a.Text\("baseBody"\) != bodyId[^]*?SavedAvatarModel.Match\(text,[^]*?Take\(8\)/);
  assert.doesNotMatch(memberships, /search.TextChanged/);
});

test("saving remains in the editor and retries reading instead of creating a second record", () => {
  const save = editor.slice(editor.indexOf("async Task SaveDraft()"), editor.indexOf("void SwitchTab("));
  assert.match(save, /savingDraft \|\| savingMember[^]*?!dialog.IsPrimaryButtonEnabled \|\| Composing\(\)/);
  assert.match(save, /if \(savedId == null\)[^]*?await Host.Send[^]*?savedId = saved.GetString\(\)[^]*?var latest = await Request\("knowledge"\)/);
  assert.match(save, /ReadCatalog\(latest\);\s*selected = Find\(body, savedId\);\s*savedId = null;/);
  assert.match(save, /dialog.PrimaryButtonText = "再読み込み"/);
  assert.match(save, /PrimaryButtonClick[^]*?e.Cancel = true;\s*await SaveDraft\(\)/);
  assert.match(save, /PreviewKeyDown[^]*?VirtualKey.S [^]*?MultiKey\(\)[^]*?VirtualKey.Menu[^]*?VirtualKey.Shift[^]*?!e.KeyStatus.WasKeyDown\) await SaveDraft\(\)/);
  assert.doesNotMatch(save, /dialog.Hide\(/);
  assert.match(editor, /if \(aliasInput.Composing \|\| Locked\(\)\) return;[^]*?VirtualKey.Back && input.Text.Length == 0 && aliases.Count > 0/);
});

test("context actions use the clicked row and keep unrelated drafts through detach, undo and delete", () => {
  assert.match(results, /AttachKnowledgeMenu\(button, row, isBody, Edit, \(\) => ShowAvatar\(id\),[^]*?SaveMembership\(new\(id, row.Text\("displayName"\), row.Text\("baseBody"\), ""\)\)[^]*?RemoveEntry\(row\)/);
  assert.match(editor, /editingMember && selectedGroup == edit.From\) selectedGroup = edit.To/);
  assert.match(editor, /if \(editingMember\) selected = Find\(false, edit.AvatarId\);\s*if \(!body\) SelectGroup\(selectedGroup\)/);
  assert.match(editor, /!body && row.Flag\("isBuiltin"\)\) return false;[^]*?ConfirmLive\("共通素体を削除しますか？"[^]*?Request\("bodyDelete", id\)[^]*?ChangeAvatar\(id, null\)/);
  assert.match(editor, /if \(current\) \{ selected = default; Draw\(\); \}\s*else[^]*?Related\(\);\s*Results\(\);\s*Check\(\);/);
});
