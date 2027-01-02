import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const app = read("native/LibManor/App.xaml");
const page = read("native/LibManor/MainPage.xaml");

test("an unchanged result keeps the active list and discards the previous preview request", () => {
  const source = read("native/LibManor/MainPage.xaml.cs");
  const display = source.match(/void DisplayRows\([\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(display, /pendingPreview = null;[\s\S]*ActiveList.ItemsSource == current &&[\s\S]*current.TryRefresh/);
  assert.match(display, /if \(!retained\)[\s\S]*?Rows.ItemsSource =[\s\S]*?else if \(workspace.State.RemoteConfigured\) QueueRemoteItems\(\)/);
  assert.match(display, /SyncQuickActions\([\s\S]*if \(!retained \|\| !filtering\) RestorePosition/);
  assert.match(read("native/LibManor/Interactions.cs"), /reordered = workspace.Visit\(id\)[\s\S]*?if \(reordered\)/);
});

test("a transient status failure never starts a listener or presents a false pairing prompt", () => {
  const nav = read("native/LibManor/Navigation.cs");
  const retry = nav.match(/ReadBridgeStatus\(Func<bool> current, bool connectionOnly = false\)[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(retry, /connectionOnly \? ReadConnectionOnly\(owner\) : Request\("status"\)/);
  assert.equal(retry.match(/return await Read\(\);/g)?.length, 2);
  assert.match(retry, /catch \(InvalidOperationException\)[\s\S]*if \(!current\(\) \|\| owner != client\.Host \|\| !owner\.Listening\) throw;/);
  assert.match(nav, /null => "拡張の状態不明"/);
  assert.match(nav, /connected == true \? "Chrome \/ Edge" : connected == null \? "接続の設定を開く"/);
  assert.match(nav, /await ReadBridgeStatus\(Current, connectionOnly: true\)[\s\S]*ShowBridge\(null, false\)/);
  assert.match(read("native/LibManor/ExtensionPanel.cs"), /await ReadBridgeStatus\(Current\)[\s\S]*ShowBridge\(null, false\)/);
});

test("solid navigation and library surfaces change state without alpha interpolation", () => {
  const style = app.match(/<Style x:Key="SurfaceButtonStyle"[\s\S]*?<\/Style>/)?.[0] ?? "";
  const over = style.match(/<VisualState x:Name="PointerOver">[\s\S]*?<\/VisualState>/)?.[0] ?? "";
  assert.match(over, /Target="Face.Foreground"/);
  assert.doesNotMatch(over, /Background/);
  assert.match(style, /Background="\{TemplateBinding Background\}"/);
  assert.match(read("native/LibManor/AvatarPages.cs"), /KeepRowHover\(card, card\)/);
  assert.match(read("native/LibManor/Navigation.cs"), /KeepRowHover\(button, button\)/);
  assert.match(read("native/LibManor/ProjectRowContent.cs"), /KeepRowHover\(surface, opener/);
  assert.match(style, /VisualState x:Name="Pressed"[\s\S]*?SurfacePressedBrush/);
  assert.match(style, /VisualState x:Name="Disabled"/);
  assert.match(style, /UseSystemFocusVisuals" Value="True"/);
  assert.doesNotMatch(style, /Storyboard|Transition|Animation/);
  assert.match(page, /<Button x:Name="ConnectionButton"[^>]*SurfaceButtonStyle/);
  for (const file of ["ProjectEntry", "AvatarPages", "SetPages"]) {
    assert.match(read("native/LibManor/" + file + ".cs"), /\.Style = .*Resources\["SurfaceButtonStyle"\]/);
  }
});

test("late native hover cannot light a surface after the owner has left", () => {
  const controls = read("native/LibManor/BrowseControls.cs");
  assert.match(controls, /list is GridView \? "GridViewItemBackgroundPointerOver" : "ListViewItemBackgroundPointerOver";\s*list.Resources\[key\] = new SolidColorBrush\(Microsoft.UI.Colors.Transparent\)/);
  const samples = read("native/tests/HoverSamples.cs");
  assert.match(samples, /step == 4 \? "PointerOver" : rowStates\[step\]/);
  assert.match(samples, /Fill\(project\) != normal \|\| Fill\(sample\) != normal/);
  assert.match(samples, /presenter.PointerOverBackground is SolidColorBrush \{ Color.A: 0 \} && MatchesBackground\(item, "PageBrush", palette\)/);
});

test("project and set actions keep the row hot across sibling boundaries", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const hold = source.match(/RowHover KeepRowHover\(FrameworkElement frame, Button surface,[\s\S]*?RowHover WatchRowHover\([\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(hold, /PointerEnteredEvent, new PointerEventHandler\(Enter\), true/);
  assert.match(hold, /e\.Pointer\.IsInContact/);
  assert.match(hold, /PointerDeviceType\.Touch/);
  assert.match(hold, /PointerMovedEvent, new PointerEventHandler\(Enter\), true/);
  assert.match(hold, /PointerReleasedEvent, new PointerEventHandler\(Enter\), true/);
  assert.match(hold, /RowHover\.Contains\(frame\.ActualWidth, frame\.ActualHeight, point\.X, point\.Y\)/);
  assert.match(hold, /hover\.Exit\(e\.Pointer\.PointerId, CheckRowExit\(frame, e\)\)/);
  assert.match(hold, /!frame\.IsLoaded \|\| !Inside\(frame, e\)/);
  assert.match(hold, /frame\.XamlRoot != root \|\| root\.Content is not UIElement content/);
  assert.match(hold, /FindElementsInHostCoordinates\(point, content\);\s*return RowHover\.ResolveHit<DependencyObject>\(frame, hits, VisualTreeHelper\.GetParent\)/);
  assert.doesNotMatch(hold, /FindElementsInHostCoordinates\(point, content\)\.FirstOrDefault/);
  assert.match(hold, /fill = new HoverFill\(surface\);\s*surface\.Background = fill\.Brush;/);
  assert.match(hold, /surface\.ActualThemeChanged/);
  assert.match(hold, /ClearValue\(Control\.BackgroundProperty\)/);
  assert.match(hold, /frame\.Unloaded/);
  assert.doesNotMatch(hold, /\.Handled|Focus\(|CapturePointer|GoToState|Task\.Delay/);
  assert.match(read("native/LibManor/ProjectEntry.cs"), /KeepRowHover\(frame, opener,/);
  assert.match(read("native/LibManor/SetPages.cs"), /KeepRowHover\(card, open\)/);
});

test("the row and its frame counter see handled boundary events even without a subsequent move", () => {
  const controls = read("native/LibManor/BrowseControls.cs");
  const samples = read("native/tests/HoverSamples.cs");
  for (const [source, target] of [[controls, "frame"], [samples, "region"]]) {
    for (const event of ["Entered", "Exited", "Canceled", "Moved"]) {
      const handler = source.split(target + ".AddHandler(UIElement.Pointer" + event + "Event, ")[1]?.split(/\);\r?\n\s*(?:frame|region|surface)\./)[0];
      assert.ok(handler, target + " " + event);
      assert.match(handler, /^new PointerEventHandler\([\s\S]*?\), true$/);
    }
  }
});

test("smoke hover counters measure delayed changes after motion and account for interrupted visits", () => {
  const samples = read("native/tests/HoverSamples.cs");
  assert.match(samples, /^#if LIBMANOR_TRIAL_SMOKE/);
  const counter = samples.split("private sealed class HoverCounter")[1].split("private static bool MatchesBackground")[0];
  assert.match(counter, /WindowMs = 1500, LateMs = 300/);
  assert.match(counter, /lastInput = Environment.TickCount64;[\s\S]*?if \(!observing\)\s*\{\s*observing = true;[\s\S]*?CompositionTarget.Rendering \+= Observe;/);
  assert.equal(counter.match(/Rendering \+= Observe/g)?.length, 1);
  assert.match(counter, /long elapsed = Environment.TickCount64 - lastInput;[\s\S]*?if \(correct == null\) unknown\+\+;\s*else\s*\{\s*frames\+\+;[\s\S]*?if \(elapsed >= LateMs\)\s*\{\s*lateFrames\+\+;\s*if \(correct == false\) lateMisses\+\+;/);
  assert.match(counter, /if \(elapsed >= WindowMs\) Stop\(End.Complete\);/);
  assert.match(counter, /if \(!observing\) return;\s*observing = false;\s*if \(!rendered\) shortVisits\+\+;\s*CompositionTarget.Rendering -= Observe;/);
  assert.match(counter, /if \(hit == false\) \{ Stop\(End.Left\); return; \}\s*if \(hit == true\) verifyExit = null;/);
  assert.match(counter, /if \(verifyExit != null\)\s*\{\s*gapFrames\+\+;\s*if \(correct == false\) gapMisses\+\+;\s*\}\s*else if \(correct == null\) unknown\+\+/);
  assert.match(counter, /if \(afterExit\)\s*\{\s*exitFrames\+\+;\s*if \(correct == false\) exitMisses\+\+;/);
  assert.match(counter, /PointerCanceledEvent, .*Stop\(End.Interrupted\)[\s\S]*?PointerPressedEvent, .*Stop\(End.Interrupted\)[\s\S]*?region.Unloaded .*Stop\(End.Replaced\)/);
  assert.match(samples, /ConditionalWeakTable<ListViewItem, Action>[\s\S]*?args.Phase != 0[\s\S]*?observed.TryGetValue\(row, out var replaced\)\) replaced\(\);\s*else if \(!args.InRecycleQueue\) observed.Add\(row, assetHover.Attach\(row, row\)\)/);
  for (const field of ["lateFrames", "lateMisses", "completed", "left", "replaced", "interrupted",
    "exitFrames", "exitMisses", "gapFrames", "gapMisses"])
    assert.ok(counter.includes("{" + field + "}"), field);
  assert.doesNotMatch(counter, /Task.Delay|DispatcherTimer|\.Background\s*=|\.Handled\s*=|GoToState|File\.|GetCurrentPoint/);
});

test("asset row labels do not take the pointer and the probe checks the visible fill", () => {
  const page = read("native/LibManor/MainPage.xaml");
  const row = page.split('<DataTemplate x:Key="Row"')[1].split("</DataTemplate>")[0];
  assert.match(row, /Padding="8" ColumnSpacing="8" MinHeight="62"/);
  assert.match(row, /ToolTip IsHitTestVisible="False" Content="\{x:Bind TitleHint\}"/);
  assert.match(row, /ToolTip IsHitTestVisible="False" Content="\{x:Bind Shop\}"/);
  const samples = read("native/tests/HoverSamples.cs");
  assert.match(samples, /VisibleRowBackground\(item, brush\)/);
  assert.match(samples, /VisibleRowBackground\(item, item.Background\)/);
  assert.match(samples, /item.ContentTemplateRoot as Grid \?\? item.Content as Grid[\s\S]*?Color.A: 0/);
});

test("native asset containers retain their fallback only until exit or recycling", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const setup = source.match(/void KeepListHover\(ListViewBase list\)[\s\S]*?\n    \}/)?.[0] ?? "";
  const main = read("native/LibManor/MainPage.xaml.cs");
  for (const name of ["Rows", "Tiles"]) assert.ok(main.includes("BrowseControls.KeepListHover(" + name + ");"));
  assert.match(setup, /ConditionalWeakTable<SelectorItem, RowHover>/);
  assert.match(setup, /ContainerContentChanging[\s\S]*args\.InRecycleQueue[\s\S]*hover\.Reset\(\)/);
  assert.match(setup, /args\.Phase == 0[\s\S]*tracked\.GetValue\(item, Create\)\.Rebind\(\)/);
  assert.match(setup, /HitReplacement[^]*?RowHover\.FrontHit<DependencyObject>\(\s*VisualTreeHelper\.FindElementsInHostCoordinates\(point, content\), VisualTreeHelper\.GetParent\)[^]*?tracked\.TryGetValue\(item, out var target\)[^]*?list\.IndexFromContainer\(item\) >= 0/);
  assert.match(setup, /args\.InRecycleQueue[\s\S]*pointer\.Recycle\(hover\);\s*hover\.Reset\(\)/);
  assert.match(setup, /WatchHoverBoundary\(list, pointer\);\s*list\.Unloaded \+= .*pointer\.Forget\(\)/);
  assert.match(source, /bool\? StillOverItem\(\) => frame\.IsLoaded && pointer is not \{ HasPosition: false \} &&\s*frame\.XamlRoot\?\.Content is UIElement content\s*\? ProbeRow\(frame, content, pointer == null \? position : pointer\.Position\) : false/);
  assert.match(source, /position = e\.GetCurrentPoint\(null\)\.Position;[\s\S]*?item\.ContentTemplateRoot == null[\s\S]*?hover\.Rebind\(\)/);
  const item = source.match(/RowHover KeepItemHover\(SelectorItem item,[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(item, /active && !item\.IsSelected \? item\.ContentTemplateRoot as Grid/);
  assert.match(item, /painted\?\.ClearValue\(Panel\.BackgroundProperty\)/);
  assert.match(item, /fill = new HoverFill\(item\);\s*root\.Background = fill\.Brush;/);
  assert.match(item, /IsSelectedProperty, .*Paint\(hover.Active\)/);
  assert.match(item, /PointerPressedEvent,[\s\S]*child is ButtonBase\) return;[\s\S]*hover.Reset\(\)/);
  assert.doesNotMatch(setup, /GoToState|\.IsSelected\s*=|\.Handled\s*=|CapturePointer/);
});

test("hover color and opacity remain private to the active surface and detach when it leaves", () => {
  const controls = read("native/LibManor/BrowseControls.cs");
  const fill = controls.split("class HoverFill : IDisposable")[1].split("\n    }")[0];
  assert.match(fill, /HighContrast[^]*?SurfaceHoverBrush[^]*?return;[^]*?expected = \(Color\)palette\["SurfaceHoverColor"\];\s*Brush = new SolidColorBrush\(expected\)/);
  for (const field of ["Color", "Opacity"]) {
    const dp = "SolidColorBrush." + field + "Property";
    assert.ok(fill.includes("RegisterPropertyChangedCallback(" + dp + ", Restore)"));
    assert.ok(fill.includes("UnregisterPropertyChangedCallback(" + dp + ", "));
  }
  assert.equal(controls.match(/fill\?\.Dispose\(\);\s*fill = null;/g).length, 2);
  assert.match(fill, /if \(!watching\) return;\s*if \(Brush.Color != expected\) Brush.Color = expected;\s*if \(Brush.Opacity != 1\) Brush.Opacity = 1;/);
  const samples = read("native/tests/HoverSamples.cs");
  assert.match(samples, /brush\.Opacity = \.5;\s*brush\.Color = Microsoft.UI.Colors.Transparent;/);
  assert.match(samples, /item\.IsSelected\s*\? SelectedFills\(item, presenter, palette\)/);
  assert.match(samples, /VisibleRowBackground\(item, null\) == null &&\s*MatchesRowColor\(item, presenter, "Selected", palette\) &&\s*MatchesRowColor\(item, presenter, "PointerOverSelected", palette\)/);
  assert.doesNotMatch(samples, /MatchesBackground\(item, "SurfaceHoverBrush"/);
});

test("a stationary pointer follows a replaced grid only while its container is active", () => {
  const controls = read("native/LibManor/BrowseControls.cs");
  assert.match(controls, /ReferenceEquals\(sender, painted\) && item.IsLoaded && !item.IsSelected\) hover\?\.Rebind\(\)/);
  assert.match(controls, /if \(painted != root\)[^]*?painted.Unloaded -= Removed;[^]*?painted\?\.ClearValue[^]*?root.Unloaded \+= Removed;/);
});

test("stationary hover restores a late brush reset only while the same surface is active", () => {
  const controls = read("native/LibManor/BrowseControls.cs");
  const samples = read("native/tests/HoverSamples.cs");
  for (const [target, type] of [["root", "Panel"], ["surface", "Control"]]) {
    assert.ok(controls.includes(target + ".RegisterPropertyChangedCallback(" + type + ".BackgroundProperty"));
    assert.ok(controls.includes(".UnregisterPropertyChangedCallback(" + type + ".BackgroundProperty"));
  }
  assert.match(controls, /sender == painted && painted != null && !item.IsSelected/);
  assert.match(samples, /project.ClearValue\(Control.BackgroundProperty\)/);
  assert.match(samples, /sample.ClearValue\(Control.BackgroundProperty\)/);
  assert.match(samples, /row.Content\).ClearValue\(Microsoft.UI.Xaml.Controls.Panel.BackgroundProperty\)/);
});

test("replacement projects can finish loading before the last hover transfer check", () => {
  const tracker = read("native/LibManor/ProjectHover.cs");
  assert.match(tracker, /!page.IsLoaded .*return \(null, true\)/);
  assert.match(tracker, /if \(hit == page\) return \(target, realizing\);[\s\S]*?realizing = !frame.IsLoaded/);
});

test("list and project hover transfers discard actual exits but keep internal transitions and same-pass replacements", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const events = source.match(/void WatchHoverBoundary\([\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(events, /PointerMovedEvent,[\s\S]*?pointer\.HasPosition && IsCurrent\(\)[\s\S]*?pointer\.CheckMove\(e\.Pointer\.PointerId, e\.GetCurrentPoint\(null\)\.Position\)/);
  assert.match(events, /PointerExitedEvent,[\s\S]*?if \(IsCurrent\(\) && host\.IsLoaded && RowBounds\(host, e\) == false\) pointer\.Forget\(e\.Pointer\.PointerId\);\s*\}\), true\)/);
  assert.match(events, /void Cancel\([\s\S]*?if \(IsCurrent\(\)\) pointer\.Forget\(e\.Pointer\.PointerId\)/);
  for (const event of ["PointerCanceled", "PointerPressed"])
    assert.ok(events.includes(event + "Event, new PointerEventHandler(Cancel), true)"));
  assert.doesNotMatch(events, /\.Handled|CapturePointer|\.Reset\(|\.Background/);
  const tracker = read("native/LibManor/ProjectHover.cs");
  assert.match(tracker, /current = new\(page\);[\s\S]*?current\.TryGetTarget\(out var active\) && active == page;[\s\S]*?WatchHoverBoundary\(page, Pointer, IsCurrent\)/);
  assert.match(tracker, /page\.Unloaded \+=[\s\S]*?if \(!IsCurrent\(\) \|\| !Pointer\.HasPosition\) return;[\s\S]*?DispatcherQueue\.TryEnqueue[\s\S]*?if \(IsCurrent\(\) && !page\.IsLoaded\) Pointer\.Forget\(\);/);
});

test("only a detached tracked row can hand off before Unloaded, and cancellation reaches the pending transfer", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const watch = source.split("private static RowHover WatchRowHover(")[1].split("internal static Grid Line(")[0];
  assert.match(watch, /if \(pointer == null \|\| \(frame\.IsLoaded && frame\.XamlRoot != null\)\) return false;[^]*?pointer\.ExitDetached\(hover, e\.Pointer\.PointerId, e\.GetCurrentPoint\(null\)\.Position\)/);
  assert.match(watch, /if \(Detached\(e\)\) return;[^]*?if \(!Inside\(frame, e\)\)/);
  assert.match(watch, /PointerExitedEvent[^]*?if \(!Detached\(e\)\) hover\.Exit\(e\.Pointer\.PointerId, CheckRowExit\(frame, e\)\)/);
  assert.match(watch, /PointerCanceledEvent[^]*?pointer\?\.Forget\(e\.Pointer\.PointerId\);\s*hover\.Exit\(e\.Pointer\.PointerId\);/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /KeepRowHover\(ConnectionButton, ConnectionButton\);/);
});

test("hover transfer only defers a visible row still being realized by this list", () => {
  const setup = read("native/LibManor/BrowseControls.cs").match(/HitReplacement\(Windows\.Foundation\.Point point\)[\s\S]*?\n        \}/)?.[0] ?? "";
  assert.match(setup, /hit is not ListViewBase[\s\S]*?if \(hit != list\) return default;[\s\S]*?if \(item == null\) return \(null, list\.Items\.Count != 0\);\s*if \(!item\.IsEnabled\) return default/);
  assert.match(setup, /if \(!tracked\.TryGetValue\(item, out var target\)\) return \(null, true\);\s*if \(!item\.IsLoaded\) return \(target, true\);\s*return list\.IndexFromContainer\(item\) >= 0\s*\? \(target, false\) : \(null, true\)/);
});

test("only an identified replacement waits for Loaded and must still be in front after layout", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const transfer = read("native/LibManor/RowHover.cs").split("internal sealed class HoverTransfer")[1];
  assert.match(source, /void Loaded\(object sender, RoutedEventArgs args\)\s*\{\s*frame\.Loaded -= Loaded;\s*ready\(\);\s*\}\s*frame\.Loaded \+= Loaded;\s*return \(\) => frame\.Loaded -= Loaded;/);
  assert.match(source, /host\.RegisterPropertyChangedCallback\(UIElement\.VisibilityProperty,[^]*?IsCurrent\(\) && host\.Visibility != Visibility\.Visible\) pointer\.Forget\(\)/);
  assert.match(transfer, /if \(loading == row\) \{ Forget\(\); return; \}/);
  assert.match(transfer, /var \(target, realizing\) = hit\(Position\);[^]*?if \(realizing \|\| target != loading\) \{ Forget\(\); return; \}[^]*?else if \(realizing && target != null\)[^]*?loading = target;\s*cancel = target\.WaitForLoad\([^]*?if \(pending == revision\) cancel = nextFrame\(\(\) => Restore\(false\)\)/);
  assert.match(transfer, /void Forget\(\)\s*\{\s*revision\+\+;\s*cancel\?\.Invoke\(\);\s*cancel = null;\s*loading = null;/);
  assert.match(read("native/LibManor/ProjectHover.cs"), /Pointer\.CancelLoad\(\);\s*current = new\(page\);/);
});

test("only a missing hover template waits for layout and detaches before repainting", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const wait = source.match(/Action\? WaitForTemplate\(SelectorItem item, Action ready\)[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(wait, /item\.ContentTemplateRoot == null && item\.Content is not Grid/);
  assert.match(wait, /if \(!Missing\(\)\) return null;[\s\S]*item\.LayoutUpdated \+= Updated;\s*return Cancel;/);
  assert.match(wait, /pending = false;\s*item\.LayoutUpdated -= Updated;/);
  assert.match(wait, /if \(!pending \|\| Missing\(\)\) return;\s*Cancel\(\);\s*ready\(\);/);
  assert.match(source, /item == null \? null : ready => WaitForTemplate\(item, ready\)/);
});

test("global search and world cards retain the row surface under child actions, excluding group headings", () => {
  const main = read("native/LibManor/MainPage.xaml.cs");
  const search = read("native/LibManor/SearchPage.cs");
  assert.match(main, /#if WINDOWS\s*BrowseControls\.KeepListHover\(Rows\);\s*BrowseControls\.KeepListHover\(Tiles\);\s*BrowseControls\.KeepListHover\(WorldList\);\s*#endif/);
  assert.match(search, /list\.Resources\[key\] = WorldList\.Resources\[key\];\s*#if WINDOWS\s*BrowseControls\.KeepListHover\(list\);\s*#endif[\s\S]*?view\.Results = list;/);
  for (const template of ["ProductCard", "SearchDestination"]) {
    const content = page.split('<DataTemplate x:Key="' + template + '"')[1].split("</DataTemplate>")[0];
    assert.match(content.replace(/<!--[\s\S]*?-->/g, ""), /^[^>]*>\s*<Grid\b/);
  }
  assert.match(search, /BindDestination\(Grid body, SearchHit\? hit\)[\s\S]*?body\.Children\.Clear\(\);\s*if \(hit != null\) body\.Children\.Add\(hit\.Draw\(\)\);/);
  assert.match(search, /item is SearchHit \{ Open: null \} \? heading : entry/);
  assert.match(page, /x:Key="SearchGroup"[\s\S]*?Property="IsHitTestVisible" Value="False"/);
});

test("a layout gap allows one final hit test, while an obstruction or unload ends hover", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const frame = source.match(/Action NextRowFrame\(Action work\)[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(frame, /pending = false;\s*CompositionTarget\.Rendering -= Render;/);
  assert.match(frame, /if \(!pending\) return;\s*Cancel\(\);\s*work\(\);/);
  assert.match(frame, /CompositionTarget\.Rendering \+= Render;\s*return Cancel;/);
  assert.match(source, /new RowHover\(paint, AfterInput, NextRowFrame/);
  assert.match(source, /frame\.Unloaded \+= [\s\S]*?pointer\?\.Recycle\(hover\);\s*hover\.Reset\(\)/);
  const row = read("native/LibManor/RowHover.cs");
  assert.match(source, /var hits = VisualTreeHelper\.FindElementsInHostCoordinates\(point, content\);\s*return RowHover\.ResolveHit<DependencyObject>\(frame, hits, VisualTreeHelper\.GetParent\)/);
  assert.match(row, /foreach \(var hit in hits\)[^]*?if \(Within\(hit, row, parent\)\) return true;\s*if \(!Within\(row, hit, parent\)\) return false;\s*\}\s*return null;/);
  assert.match(row, /revision != pending\) return;\s*if \(stillOver\(\) == true\) \{ Retain\(\); return; \}[\s\S]*?void Verify\(bool allowLayout\)[\s\S]*?revision != pending\) return;\s*cancelExit = null;[\s\S]*?hit == null && allowLayout\) cancelExit = nextFrame\(\(\) => Verify\(false\)\);[\s\S]*?else if \(hit == null && waitingForTemplate\) checkingExit = false;\s*else Reset\(\)/);
  assert.match(row, /void Retain\(\)\s*\{\s*checkingExit = false;\s*checkSurface\?\.Invoke\(\)/);
  assert.match(row, /var hit = overItem\(\);[\s\S]*?if \(checkingExit\) return;\s*if \(hit == false\) \{ Reset\(\); return; \}[\s\S]*?cancelRebind = nextFrame\([\s\S]*?pending != revision[\s\S]*?overItem\(\) == true/);
  assert.match(row, /void Reset\(\)[\s\S]*?CancelExit\(\);\s*cancelRebind\?\.Invoke\(\)/);
  const samples = read("native/tests/HoverSamples.cs");
  assert.match(samples, /void Observe\([\s\S]*?if \(verifyExit != null\)\s*\{\s*var hit = verifyExit\(\);/);
  assert.match(samples, /PointerExitedEvent,[\s\S]*?!observing \|\| owner != e\.Pointer\.PointerId[\s\S]*?verifyExit = ObserveExit\(region, e\)/);
  assert.match(samples, /ObserveExitAt\(region, e\.GetCurrentPoint\(null\)\.Position\)/);
  assert.match(samples, /region\.TransformToVisual\(null\)\.TransformBounds[\s\S]*?if \(first == null\) return null;[\s\S]*?if \(parent == first\) return null;/);
  assert.doesNotMatch(samples, /BrowseControls\.CheckRowExit\(/);
  assert.match(samples, /ClosingOverlay\(\)[\s\S]*?return \(\) => \+\+checks > 1/);
  assert.equal(samples.match(/\.Exit\(1, ClosingOverlay\(\)\)/g)?.length, 1);
  assert.equal(samples.match(/\.Exit\(1, SettlingLayout\(\)\)/g)?.length, 2);
});

test("held hover resolves the control theme and preserves system contrast", () => {
  const source = read("native/LibManor/BrowseControls.cs");
  const palette = source.match(/ResourceDictionary SurfacePalette\([\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(palette, /element\.ActualTheme == ElementTheme\.Light \? "Light" : "Default"/);
  assert.match(palette, /\.HighContrast\) key = "HighContrast"/);
  assert.match(palette, /resources\.ThemeDictionaries\[key\]/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /KeepRowHover\(ConnectionButton, ConnectionButton\)/);
});

test("hover and opaque selected fills match the LibManor product theme in both modes", () => {
  const css = read("docs/design/tokens.css");
  const tokens = [...css.matchAll(/:root\[data-product="libmanor"\]\s*\{([^}]*)\}/g)].reverse().map(m => m[1]);
  assert.equal(tokens.length, 2);
  const values = [...app.matchAll(/<Color x:Key="SurfaceHoverColor">(#[\da-f]{6})<\/Color>/gi)];
  assert.deepEqual(values.map(m => m[1].toLowerCase()), tokens.map(t => t.match(/--hover:\s*(#[\da-f]{6});/i)[1]));
  const pages = [...css.matchAll(/--surface:\s*#([\da-f]{6});/gi)].reverse();
  const fills = [...app.matchAll(/<Color x:Key="SurfaceSelectedColor">#([\da-f]{6})<\/Color>/gi)];
  const rgb = hex => hex.match(/../g).map(c => parseInt(c, 16));
  for (const [index, token] of tokens.entries()) {
    const [r, g, b, alpha] = token.match(/--selected:\s*rgba\(([^)]*)\)/)[1].split(",").map(Number);
    const base = rgb(pages[index][1]);
    assert.deepEqual(rgb(fills[index][1]), [r, g, b].map((c, i) => Math.round(c * alpha + base[i] * (1 - alpha))));
  }
  assert.match(app, /x:Key="HighContrast"[\s\S]*?x:Key="SurfaceHoverColor" ResourceKey="SystemColorHighlightColor"/);
});

test("empty space stays on the same grid when hover clears, including pressed and selected rows", () => {
  assert.match(page, /<Style x:Key="RowHitSurface" TargetType="Grid">\s*<Setter Property="Background" Value="Transparent"\/>/);
  for (const key of ["Row", "Tile", "ProductCard", "SearchDestination"]) {
    const template = page.split('<DataTemplate x:Key="' + key + '"')[1].split("</DataTemplate>")[0];
    const root = template.match(/<Grid\b[^>]+>/)[0];
    assert.match(root, /Style="\{StaticResource RowHitSurface\}"/);
    assert.doesNotMatch(root, / Background=/);
  }
  const sample = read("native/tests/HoverSamples.cs");
  assert.match(sample, /Style = \(Style\)Resources\["RowHitSurface"\]/);
  assert.match(sample, /FindElementsInHostCoordinates\(point, list\)\.FirstOrDefault\(\) != grid/);
});

test("a single fill owns selection in list, tile, search and world views", () => {
  for (const [kind, name, key] of [["ListView", "Rows", "Row"], ["GridView", "Tiles", "Tile"]]) {
    const rows = page.split('x:Name="' + name + '"')[1].split("</" + kind + ">")[0];
    assert.match(rows, /SelectionMode="Extended"/);
    assert.ok(rows.includes(kind + 'ItemBackgroundPointerOver" Color="{ThemeResource SurfaceHoverColor}"'));
    for (const suffix of ["Selected", "SelectedPointerOver"]) {
      assert.ok(rows.includes(kind + 'ItemBackground' + suffix + '" Color="{ThemeResource SurfaceSelectedColor}"'));
    }
    assert.doesNotMatch(rows, /ControlTemplate|PointerEntered|PointerExited/);
    const template = page.split('<DataTemplate x:Key="' + key + '"')[1].split("</DataTemplate>")[0];
    assert.doesNotMatch(template, /SelectedBrush|SurfaceSelectedColor/);
    assert.match(template, /LibManorIndicator/);
  }
  assert.match(page, /DataTemplate x:Key="ProductCard"[\s\S]*?SurfaceSelectedColor/);
});

test("crossing inline actions keeps the row fill and gives the control its own hover cue", () => {
  const inline = app.match(/<Style x:Key="InlineActionStyle"[\s\S]*?<\/Style>/)?.[0] ?? "";
  const hover = inline.match(/<VisualState x:Name="PointerOver">[\s\S]*?<\/VisualState>/)?.[0] ?? "";
  assert.match(hover, /ActionFace\.Foreground/);
  assert.match(hover, /ActionFace\.BorderBrush/);
  assert.doesNotMatch(hover, /Background|Opacity/);
  assert.doesNotMatch(inline, /Transition|Animation|Storyboard/);
  assert.match(inline, /Pressed[\s\S]*?SurfacePressedBrush/);
  assert.match(inline, /Disabled[\s\S]*?ButtonForegroundDisabled/);
  for (const key of ["RowAction", "FileStatusAction", "FileShortcutStyle"]) {
    assert.ok(page.includes('x:Key="' + key + '" TargetType="Button" BasedOn="{StaticResource InlineActionStyle}"'));
  }
  const shortcut = page.match(/<Style x:Key="FileShortcutStyle"[\s\S]*?<\/Style>/)?.[0] ?? "";
  assert.match(shortcut, /Property="Background" Value="\{ThemeResource FileShortcutBrush\}"/);
  assert.doesNotMatch(shortcut, /<SolidColorBrush/);
  assert.equal(app.match(/x:Key="FileShortcutBrush" Color="\{ThemeResource SurfaceSelectedColor\}"/g)?.length, 2);
  const project = read("native/LibManor/ProjectRowContent.cs");
  assert.match(project, /Resources\["ProjectActionStyle"\]/);
  assert.match(project, /link\.Style = actionStyle/);
  assert.match(project, /actions\.Children\.OfType<Button>\(\)\) button\.Style = actionStyle/);
});

test("the connection footer keeps one hit target and the same tooltip while its status is unchanged", () => {
  const button = page.match(/<Button x:Name="ConnectionButton"[\s\S]*?<\/Button>/)?.[0] ?? "";
  assert.match(button, /Click="OpenConnection"/);
  assert.match(button, /<Grid [^>]*IsHitTestVisible="False">[\s\S]*?BridgeDot[\s\S]*?BridgeLabels/);
  const show = read("native/LibManor/Navigation.cs").split("private void ShowBridge(")[1].split("private int bridgeRevision")[0];
  assert.match(show, /GetName\(ConnectionButton\) == hint\) return;[\s\S]*?bridgeHint\.Content = hint;/);
  assert.doesNotMatch(show, /SetToolTip\(ConnectionButton/);
  assert.match(read("native/LibManor/Navigation.cs"), /ToolTip bridgeHint = new\(\) \{ IsHitTestVisible = false \}/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /SetToolTip\(ConnectionButton, bridgeHint\)/);
});

test("the compact rail keeps the connection badge in the icon's hit target", () => {
  const nav = read("native/LibManor/Navigation.cs");
  const fit = nav.split("private void FitRail(")[1].split("private void OpenConnection")[0];
  assert.match(fit, /Grid\.SetColumn\(BridgeBadge, compact \? 1 : 0\)/);
  assert.match(fit, /BridgeContent\.ColumnSpacing = compact \? 0 : 8/);
  assert.doesNotMatch(fit, /Bridge(Dot|Badge)\.Visibility/);
  assert.match(nav, /BridgeUnknown\.Visibility = If\(!connected\.HasValue\)/);
  assert.match(page, /BridgeContent"[^>]*IsHitTestVisible="False"[\s\S]*?BridgeBadge"[\s\S]*?BridgeDot"[\s\S]*?BridgeUnknown"/);
});

test("compact list actions keep the Unity shortcut, set toggle and menu aligned with column labels", () => {
  const list = page.split('x:Key="Row"')[1].split("</DataTemplate>")[0];
  assert.match(list, /Click="OpenRowFiles"[^>]*Visibility="\{x:Bind ShowFiles,Mode=OneWay\}"/);
  assert.match(list, /Columns\.Actions,Mode=OneWay[\s\S]*?QuickAddRow[\s\S]*?Click="PreviewRow"[\s\S]*?RowActions/);
  assert.doesNotMatch(list.match(/<Button [^>]*Click="PreviewRow"[^>]*>/)[0], /Visibility=/);
  for (const file of ["Layout.cs", "ExplorerCommands.cs"]) {
    assert.match(read("native/LibManor/" + file), /RowActionSpace\.Width = explorerColumns\.Actions/);
  }
  assert.match(read("native/LibManor/ExplorerCommands.cs"), /explorerColumns\.SetEditing\(name != null\)/);
  assert.match(read("native/LibManor/ProductMenu.cs"), /"プレビューで見る", preview/);
});

test("inline project actions share the context menu with the opener", () => {
  const entry = read("native/LibManor/ProjectEntry.cs");
  assert.match(entry, /frame\.ContextFlyout = menu;\s*opener\.ContextFlyout = menu;\s*var more = ProjectMenuButton\(project, menu\)/);
});

test("the search controls scroll independently of virtualized lists on short windows", () => {
  const explorer = page.split('x:Name="ExplorerHeaderScroll"')[1].split('x:Name="PageHost"')[0];
  assert.match(explorer, /ExplorerHeading[\s\S]*?SelectionBar[\s\S]*?ColumnBar[\s\S]*?<\/ScrollViewer>\s*<ListView Grid.Row="1" x:Name="Rows"/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /ExplorerHeaderScroll\.MaxHeight = ExplorerMeasure\.HeaderLimit/);
  assert.match(read("native/LibManor/Layout.cs"), /available <= 390[\s\S]*?Grid\.SetColumnSpan\(ExplorerQuery, stack \? 2 : 1\)/);
});

test("revealing commands keeps only a visible checked product in view without stealing keyboard focus", () => {
  const pos = read("native/LibManor/ExplorerPosition.cs").split("void KeepVisibleSelection()")[1].split("private void RestorePosition")[0];
  assert.match(pos, /positionTimer != null[\s\S]*CapturePosition\(\)[\s\S]*!workspace.IsSelected\(anchor.Id\)[\s\S]*PositionList\(anchor.Index, position with \{ Focus = false \}, focus: false\)/);
  assert.match(read("native/LibManor/Interactions.cs"), /if \(filtersOpen\) KeepVisibleSelection\(\);\s*UpdateFilters\(\)/);
  assert.match(read("native/LibManor/MainPage.xaml.cs"), /if \(active && SelectionBar.Visibility == Visibility.Collapsed\) KeepVisibleSelection\(\)/);
});

test("project refresh publishes only a complete, current panel and keeps the previous results during a recheck", () => {
  const project = read("native/LibManor/LiveProjects.cs");
  const update = project.slice(project.indexOf("async Task RefreshContents("), project.indexOf("void DrawProducts("));
  assert.match(update, /resultHost\.IsHitTestVisible = false/);
  assert.match(update, /if \(!auxiliary \|\| force\.HasValue \|\| resultHost\.Content == null\)/);
  assert.match(update, /var results = new StackPanel[\s\S]*?DrawProducts\(results, data/);
  assert.match(update, /finally[\s\S]*?if \(Active\(\)\)[\s\S]*?resultHost\.Content = results;[\s\S]*?resultHost\.IsHitTestVisible = true/);
  assert.match(project, /ReferenceEquals\(resultHost\.Content, results\)/);
});
