import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../native/" + path, import.meta.url), "utf8");
const sample = read("tests/ProjectCardSamples.cs");

test("the project card comparison exists only inside the isolated trial smoke build", () => {
  const project = read("LibManor/LibManor.csproj");
  const group = project.split("<ItemGroup Condition=\"'$(LibManorTrialSmoke)' == 'true' and '$(LibManorTrial)' == 'true'\">")[1].split("</ItemGroup>")[0];
  assert.match(group, /<Compile Include="\.\.\/tests\/ProjectCardSamples\.cs" \/>/);
  assert.equal(project.match(/ProjectCardSamples\.cs/g)?.length, 1);
  assert.match(sample, /^#if LIBMANOR_TRIAL_SMOKE\b[^]*#endif\s*$/);
  const menu = read("LibManor/ProjectSyncStatus.cs").split("private Task<JsonElement> SyncWork")[0];
  assert.match(menu, /#if LIBMANOR_TRIAL_SMOKE\s*if \(selected == null\)[^]*?HoverSamples\(menu\);\s*ProjectCardSamples\(menu\);[^]*?#endif/);
  assert.match(sample, /ActionItem\(menu, "プロジェクトカードの幅見本"[^]*?ProjectPages.CardSamples\(\)[^]*?await dialog.ShowAsync\(\)/);
  assert.doesNotMatch(sample, /Host\.Send|LiveWork\(|Request\(|OpenProject\(|projectOpen|workspace\.|client\.|File\.|Process\./);
});

test("the smoke controls resize the same production cards and update their subscribed counts", () => {
  const entry = read("LibManor/ProjectEntry.cs");
  const row = read("LibManor/ProjectRowContent.cs");
  assert.match(sample, /new HistoryLinks\([^]*?"記録中"[^]*?Running = "open", InstalledCount = large[^]*?Content = "開いています", IsEnabled = false/);
  assert.match(sample, /var card = Entry\(project, new\(\), true, \[\], false, launch,[^]*?null, history, hover, null,[^]*?key.Tab == Section.Contents/);
  assert.match(entry, /FrameworkElement Entry\([^]*?FillEntry\(frame, project/);
  assert.match(row, /project.InstalledCountChanged \+= UpdateInstalled;[^]*?ProjectBrowseModel.CardFooter\([^]*?history\?\.Attach\(shortcuts/);
  assert.match(sample, /Example\("A", 260\);\s*var b = Example\("B", 408\);/);
  const controls = sample.split('Command("幅を入れ替える"')[1];
  assert.match(controls, /\(a.Card.Width, b.Card.Width\) = \(b.Card.Width, a.Card.Width\);[^]*?a.Project.InstalledCount = b.Project.InstalledCount = a.Project.InstalledCount == large \? 7 : large/);
  assert.doesNotMatch(controls, /\bEntry\(|\bExample\(|Children.Clear\(|Grid.SetRow\(/);
});

test("the measurement checks actual positions and displayed counts independently of their requested values", () => {
  assert.match(sample, /TransformToVisual\(card\).TransformBounds\([^]*?control.ActualWidth, control.ActualHeight/);
  assert.match(sample, /var h = Bounds\(log\);[^]*?var i = Bounds\(installed\);[^]*?var u = Bounds\(launch\);[^]*?var m = Bounds\(more\);/);
  assert.match(sample, /u.Top >= i.Bottom - 1[^]*?h.Right <= i.Left[^]*?u.Right <= m.Left[^]*?!caption.IsTextTrimmed[^]*?count.Text ==[^]*?Bounds\(count\).Right <= i.Right[^]*?r.Right <= card.ActualWidth/);
  assert.doesNotMatch(sample, /ProjectBrowseModel\.CardFooter\(|Grid.GetRow\(|Grid.SetRow\(|Task.Delay\(/);
  assert.match(sample, /Math.Abs\(card.ActualWidth - card.Width\) <= 1/);
  assert.match(sample, /card.ActualWidth:0[^]*?caption.Text[^]*?count.Text[^]*?i.Width:0/);
});

test("same-total-width swaps and count changes both trigger a direct measurement and a deferred layout pass", () => {
  const report = sample.split("void Report()")[1];
  assert.match(report, /if \(!page.IsLoaded\) return;\s*page.UpdateLayout\(\);\s*var next = a.Measure\(\) [^]*?b.Measure\(\);\s*if \(report.Text != next\) report.Text = next;/);
  assert.match(report, /status.Text = [^]*?changes[^]*?a.Card.Width:0[^]*?b.Card.Width:0[^]*?a.Project.InstalledCount:N0/);
  assert.match(report, /void QueueReport\(\)[^]*?queued \|\| !page.IsLoaded[^]*?DispatcherQueue.TryEnqueue[^]*?DispatcherQueuePriority.Low[^]*?queued = false;\s*Report\(\);/);
  assert.match(report, /void Changed\(\)\s*\{\s*changes\+\+;\s*Report\(\);\s*QueueReport\(\);/);
  assert.match(report, /\(b.Card.Width, a.Card.Width\);\s*Changed\(\);[^]*?\? 7 : large;\s*Changed\(\);/);
  for (const signal of ["page.Loaded", "a.Card.SizeChanged", "b.Card.SizeChanged"])
    assert.ok(report.includes(signal + " += (_, _) => QueueReport();"));
  assert.doesNotMatch(sample, /LayoutUpdated|CompositionTarget.Rendering|Task.Delay/);
});
test("project switches report actual bounds and hit targets in the constrained sample", () => {
  assert.match(sample, /ProjectToolbar\(kinds, grouping, layout\)[^]*?680 => 440, 440 => 280, _ => 680/);
  assert.match(sample, /TransformToVisual\(toolbar\).TransformBounds[^]*?bounds.Length == 7[^]*?b.IsChecked == true && b.IsTabStop[^]*?r.Right <= toolbar.ActualWidth[^]*?bounds.Take\(i\)/);
  assert.match(sample, /TransformToVisual\(null\).TransformPoint[^]*?HitRow\(buttons\[i\], toolbar, point\)[^]*?hits == 14/);
});
