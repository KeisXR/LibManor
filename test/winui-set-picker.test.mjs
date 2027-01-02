import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const picker = read("native/LibManor/UnitySetPicker.cs");
const react = read("src/components/AssetSetImportViews.tsx");
const dialog = read("native/LibManor/UnitySetDialog.cs");
const session = read("native/LibManor/UnitySetSession.cs");

test("set import keeps the React status buttons, selected products, search and order as separate controls", () => {
  for (const label of ["状態で絞り込み", "選択中", "推奨を選択", "選択を解除", "送信順", "検査して Unity に渡す"])
    assert.ok(picker.includes(label) && react.includes(label), label);
  assert.match(picker, /Mode\(\$"すべて[\s\S]*selection\.Statuses[\s\S]*selectedMode = Mode\("選択中"/);
  assert.match(picker, /matching = selection.FilterProducts\(input.Text, state.Status, state.SelectedOnly\);\s*visible = state.Queue \? selection.Groups : matching/);
  assert.match(picker, /state.Queue = queue.IsChecked == true;\s*Draw\(restore: !state.Queue\)/);
  assert.match(picker, /!input.Composing && e.Key == Windows.System.VirtualKey.Escape/);
});

test("set filters can remove hidden checks explicitly or recover from no matches without sending", () => {
  assert.match(picker, /FileLink\("絞り込み外の選択を解除"\)/);
  assert.match(picker, /clearHidden.Visibility = If\(!state.Queue && current.HiddenCount > 0 && current.HiddenCount < count\)/);
  const handlers = picker.slice(picker.indexOf("bool FilterIsCurrent()"), picker.indexOf("void Draw("));
  assert.match(handlers, /body.IsLoaded && active\(\) && !state.Queue &&\s*!input.Composing && search.Text == input.Text && input.Text == state.Query/);
  assert.match(handlers, /clearHidden.Click[^]*?!FilterIsCurrent\(\) \|\| !state.TryClearHidden\(selection, visible\)[^]*?Update\(\)[^]*?queue.Focus\(FocusState.Keyboard\)/);
  assert.match(picker, /else if \(visible.Length == 0\)[^]*?FileLink\("絞り込みを解除", ClearFilters\)/);
  assert.match(handlers, /void ClearFilters\(\)[^]*?!FilterIsCurrent\(\) \|\| visible.Length != 0[^]*?state.Status = null;\s*state.SelectedOnly = false;\s*state.Query = "";\s*input.Restore\(""\);\s*search.Text = "";\s*Draw\(\);\s*search.Focus/);
  assert.doesNotMatch(handlers, /\.Selected\s*=|Request\(|\.Hide\(|InvokeAsync\(/);
});

test("the set picker shows the entire send order below the candidates and expands small selections like React", () => {
  assert.match(react, /className="unity-set-queue" open=\{payload.packageCount <= 4\}/);
  const inline = picker.slice(picker.indexOf("void ShowPreview()"), picker.indexOf("void UpdateRow("));
  assert.match(inline, /previewOrder = current\.Ordered/);
  assert.match(inline, /preview\.Visibility = If\(!state\.Queue && count > 0\)/);
  assert.match(inline, /shortOrder = count is > 0 and <= 4[\s\S]*preview\.IsExpanded = shortOrder/);
  assert.match(inline, /AppendBatch\(previewRows, previewOrder\.Select[\s\S]*row\.index \+ 1[\s\S]*row\.package\.Title[\s\S]*SetPackageLabel\(row\.package\)/);
  assert.doesNotMatch(inline, /p\.Selected\s*=|PackageRow\(|FilterProducts\(/);
  assert.match(picker, /selection\.Summarize\(visible\)[\s\S]*UpdatePreview\(current\)/);
  assert.match(picker, /AppendBatch\(list, visible, ProductRow, initial\);\s*list.Children.Add\(preview\)[\s\S]*すでに渡した分は自動では戻りません/);
});

test("the native expander button stays in sync when order counts change or search reattaches the header", () => {
  const heading = picker.slice(picker.indexOf("private static void SetPickerHeading"), picker.indexOf("private Grid SetPackageList"));
  assert.match(heading, /AutomationProperties.SetName\(details, prefix \+ text\)/);
  assert.match(heading, /Ancestor<ButtonBase>\(label\) is \{ \} button && Ancestor<Expander>\(button\) == details\)\s*AutomationProperties.SetName\(button, AutomationProperties.GetName\(details\)\)/);
  assert.match(heading, /heading.Loaded \+= .*SyncButton\(heading\)[^]*?heading.Text = text;\s*if \(heading.IsLoaded\) SyncButton\(heading\)/);
  assert.match(picker, /SetPickerHeading\(preview, \$"送信順　\{current.ProductCount\} 商品・\{count\} パッケージ"\)/);
  assert.match(picker, /SetPickerHeading\(details, label, InspectionDisplay.Label\(group.Title\)/);
  assert.doesNotMatch(picker, /preview.Header =/);
});

test("the order preview and editable queue both identify checks outside the current product filter", () => {
  const preview = picker.slice(picker.indexOf("void ShowPreview()"), picker.indexOf("void UpdateRow("));
  assert.match(picker, /FilterMark\(UnitySelection.Package package\) => outside.Contains\(package\) \? "［絞り込み外］" : ""/);
  assert.match(preview, /hidden.UnionWith\(current.Ordered\);\s*hidden.ExceptWith\(matching.SelectMany\(group => group.Packages\)\)/);
  assert.match(preview, /sameFilter = outside.SetEquals\(hidden\);\s*outside = hidden;\s*if \(state.Queue\) return;[^]*?if \(sameOrder && sameFilter\) return;/);
  assert.match(preview, /FilterMark\(row.package\)[^]*?previewRendered, count => previewRendered = count/);
  assert.match(picker, /AutomationProperties.SetName\(box,[^]*?FilterMark\(package\)/);
  assert.match(picker, /if \(state.Queue\) name.Children.Add\(InspectorHeading\(FilterMark\(p\)/);
});

test("removing a set package retains the loaded order and moves keyboard focus to a remaining row", () => {
  const remove = picker.slice(picker.indexOf("if (state.Queue && !p.Selected"), picker.indexOf("return box;"));
  assert.match(remove, /selection\.All\.Any\(q => q\.Selected\)/);
  const keep = remove.split("else if (state.Queue")[0];
  assert.match(keep, /list\.Children\.RemoveAt\(index\);\s*rendered\.RemoveAll\(row => row\.Box == box\);\s*Update\(\)/);
  assert.match(keep, /focus == FocusState.Keyboard[\s\S]*next.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(keep, /Draw\(|ChangeView\(|state\.Offset =/);
  assert.match(remove, /if \(!state.Queue\) state.Offset = scroll.VerticalOffset;\s*Draw\(restore: true\)/);
});

test("set rechecks and Back keep separate candidate and send-order positions for the same destination", () => {
  const filters = read("native/LibManor/UnitySetFilters.cs");
  assert.match(dialog, /void ClearPlan\(\)[^]*?savePosition\?\.Invoke\(\);\s*savePosition = null;\s*candidates.Child = null;/);
  assert.match(dialog, /out savePosition,[^]*?filters: session.Filters[^]*?dialog.Closing \+= .*savePosition\?\.Invoke\(\)/);
  assert.match(picker, /if \(state.Queue\) state.QueueOffset = scroll.VerticalOffset;\s*else state.Offset = scroll.VerticalOffset;/);
  assert.match(picker, /double offset = state.Queue \? state.QueueOffset : state.Offset;[^]*?currentDraw == generation && active\(\) && scroll.IsLoaded[^]*?ChangeView\(null, offset, null, true\)/);
  assert.match(picker, /scroll.Loaded \+= .*RestorePosition\(\)[^]*?AppendBatch\(list, current.Ordered, PackageRow, state.QueueRendered,\s*count => state.QueueRendered = count\)/);
  assert.match(filters, /!selection.All.Any\(p => p.Selected\)[^]*?QueueOffset = 0;\s*QueueRendered = 0;/);
  assert.match(session, /previous.ProjectName == name[^]*?window.SameDestination\(previous.Window\)[^]*?selection.RestoreChoices\(previous.Selection\);\s*else Filters = new\(\);/);
});

test("restoring large sets rebuilds the displayed files and ZIP batches by product and source", () => {
  assert.match(picker, /var key = \(group.Product, first.PathKey\);\s*AppendBatch\(block, source.ToArray\(\), PackageRow, state.PackageCounts.GetValueOrDefault\(key\),\s*count => state.PackageCounts\[key\] = count\)/);
  assert.match(picker, /state.SourceCounts.GetValueOrDefault\(group.Product\), count => state.SourceCounts\[group.Product\] = count/);
  assert.match(picker, /int initial = state.Rendered;\s*state.Rendered = 0;\s*AppendBatch\(list, visible, ProductRow, initial\)/);
});

test("Ctrl+F returns from set send order to the committed search without changing packages or sending", () => {
  const find = picker.slice(picker.indexOf("void Find("), picker.indexOf("input.Changed +="));
  assert.match(find, /VirtualKey.F \|\| !MultiKey\(\)[^]*?!active\(\) \|\| input.Composing \|\| search.Text != input.Text/);
  assert.match(find, /if \(state.Queue\)\s*\{\s*RememberPosition\(\);\s*state.Queue = false;\s*Draw\(restore: true\);[^]*?search.Focus\(FocusState.Keyboard\)[^]*?search.SelectAll\(\)/);
  assert.match(find, /body.Loaded \+= .*dialog.PreviewKeyDown \+= Find;\s*body.Unloaded \+= .*dialog.PreviewKeyDown -= Find;/);
  assert.doesNotMatch(find, /\.Selected =|\.Hide\(|\.Request\(|InspectAndDeliver|\.Query =/);
});

test("set import distinguishes source archives and offers to reimport installed packages only on expansion", () => {
  for (const label of ["指定ファイル", "重複を集約", "もう一度渡すパッケージを選ぶ", "商品を見る"])
    assert.ok(picker.includes(label) && react.includes(label), label);
  assert.match(picker, /group.Packages.GroupBy\(p => p.PathKey\)/);
  assert.match(picker, /p.ShowEntryPath[\s\S]*DisplayEntry\(p.Entry\)/);
  assert.match(picker, /group.Status == "導入済み"[\s\S]*group.Packages.Any\(p => p.Selected\) \|\| state.Expanded.Contains\(group.Product\)/);
  assert.match(picker, /openProduct != null && \(group.Status == "未取得" \|\| group.Packages.Length == 0\)[\s\S]*openProduct\(group.Product\)/);
  assert.match(picker, /line.IsHitTestVisible = false[\s\S]*new CheckBox \{ Content = line/);
});

test("only an idle live set picker checks the default editor, without blocking a project launch", () => {
  assert.match(react, /cannotSendWithoutEditor = state.instances.length === 0 && !state.editorReady/);
  assert.match(read("native/LibManor/UnityImport.cs"), /new UnitySetSession[\s\S]*?"setImportPlan"[\s\S]*?\(\) => owner.Send\(new JsonObject \{ \["op"\] = "editors" \}\)/);
  assert.match(session, /readEditors = null[\s\S]*?windows = Read\(data\);[\s\S]*?data.GetProperty\("instances"\)/);
  assert.match(session, /if \(window == null && readEditors != null\)[\s\S]*?UnityFileDestination.EditorAdvice[\s\S]*?Task.FromResult\(instances\) : readEditors\(\)[\s\S]*?if \(token != generation\) return;[\s\S]*?await getPlan/);
  assert.match(dialog, /if \(offerProjects && session.Targets is \{ Windows.Length: 0 \} && session.Launch.Project == null\)[\s\S]*?await ImportProjectOptions[\s\S]*?session.Opening\(project\);\s*ClearPlan\(\);[\s\S]*?if \(ready.EditorAdvice != null\)[\s\S]*?dialog.SecondaryButtonText = "設定を開く"/);
  assert.match(dialog, /editorRequired: ready.EditorAdvice != null/);
  assert.match(dialog, /idleHint.Text = "起動中の Unity はありません。" \+ session.Ready\?\.EditorAdvice;\s*idleHint.Visibility = Visibility.Visible;\s*destinations.Children.Add\(idleHint\)[\s\S]*?ShowDestinations\(targets\)[\s\S]*?session.Opening\(project\);\s*ClearPlan\(\);\s*idleHint.Visibility = Visibility.Collapsed;[\s\S]*?destinations.Children.Add\(options\)/);
  assert.match(picker, /dialog.IsPrimaryButtonEnabled = count > 0 && current.LimitMessage.Length == 0 && !editorRequired/);
  assert.match(session, /StillCurrent\(\)[\s\S]*?Ready is not \{ EditorAdvice: null \} plan\) return false/);
});

test("set launch choices stay visible and a failed launch can be left without confirming another window", () => {
  assert.match(react, /state.linkedProjects.slice\(0, 5\).map/);
  assert.doesNotMatch(dialog, /new Expander/);
  assert.match(dialog, /destinations.Children.Add\(InspectorNote\(UnityWindowDetail\(windows\[i\]\)\)\)/);
  assert.match(dialog, /reselect.Click \+=[\s\S]*?!refresh.IsEnabled \|\| !session.Launch.CanReselect\) return;\s*session.ReselectProject\(\);\s*UpdateReselect\(\);\s*await Load\(\);/);
  assert.match(session, /requireWindowChoice \? windows with \{ Selected = -1 \} : windows/);
});

test("editor setup closes the set dialog first, preserves cancellation and refreshes the plan after a change", () => {
  const configure = dialog.slice(dialog.indexOf("ShowSetPickerWithEditor("), dialog.indexOf("private ContentDialog UnitySetPicker("));
  assert.match(configure, /while \(IsLoaded && client.Host == owner\)[\s\S]*?await dialog.ShowAsync\(\)[\s\S]*?result != ContentDialogResult.Secondary\) return result;[\s\S]*?Window: null, EditorAdvice: not null[\s\S]*?if \(await SelectUnityEditor\(\)\) session.EditorChanged\(\);/);
  assert.doesNotMatch(configure, /InspectAndDeliver|ImportProjectOptions|projectOpen|ContentDialogResult.Primary/);
  assert.match(session, /void EditorChanged\(\)\s*\{\s*CancelPending\(\);\s*Ready = null;\s*\}/);
  assert.match(session, /previous.ProjectName == name[\s\S]*?window.SameDestination\(previous.Window\)[\s\S]*?selection.RestoreChoices\(previous.Selection\)/);
  assert.match(dialog, /if \(initialized && session.Ready != null\) return;[\s\S]*?await Load\(\);/);
  assert.match(dialog, /ClearPlan\(\)[\s\S]*?dialog.SecondaryButtonText = "";\s*dialog.IsSecondaryButtonEnabled = false;/);
});
