import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const links = read("AvatarProjects");

test("the avatar page uses the existing guarded project launch and native details", () => {
  assert.match(read("AvatarPages"), /controls.Items.ProjectLinks\(pos\)[\s\S]*?body.Children.Add\(controls.Sets\)/);
  assert.match(read("AvatarItemContext"), /host == null \? null : page.AvatarProjectLinks\(avatar, position\)/);
  assert.match(links, /if \(projectSource != owner\)[\s\S]*?return DetectOnArrival\(strip\)/);
  assert.match(read("LiveProjects"), /route.Kind == Screen.Avatar[\s\S]*?source.Discovery.ReadAsync[\s\S]*?client != source \|\| projectSource == source \|\| result == null \|\| workspace.State != snapshot[\s\S]*?else if \(!element.IsLoaded \|\| route.Kind != Screen.Avatar\) return;\s*await UpdateProjects\(result\)/);
  assert.match(links, /ProjectActions\(project, ProjectPages.Section.Row, menu\)[\s\S]*?if \(project.State == "ok"\)[\s\S]*?OpenProject\(project.Id\)/);
  assert.doesNotMatch(links, /"projectOpen"|Process.Start|FolderPicker|File.Write/);
});

test("avatar project choices exclude hidden, world and existing links and require an individual click", () => {
  assert.match(read("LibraryClient"), /ReadProjects\(JsonElement data\)[\s\S]*?Where\(p => !p.Flag\("hidden"\)\)/);
  assert.match(links, /var candidates = state.Projects.Where\(p => p.Kind != "world" && !p.AvatarIds.Contains\(avatar.Id\)\)/);
  assert.match(links, /query.Matches\(row.Caption\)[\s\S]*?choice.Click[\s\S]*?ChangeLink\(row.Project, true\)/);
  assert.match(links, /search.WatchFilter\(Filter\)/);
  assert.match(links, /new CommandStrip[\s\S]*?position.Track\(inspect, "project:" \+ project.Id\)/);
});

test("avatar project links and the add picker distinguish namesakes before a click", () => {
  assert.match(links, /ProjectBrowseModel.FolderHints\(state.Projects\)/);
  assert.match(links, /var caption = Caption\(project\);[\s\S]*?Label\(caption, 13\)[\s\S]*?SetName\(launch, caption/);
  assert.match(links, /Caption: others.Length == 0 \? Caption\(p\)/);
  assert.match(read("LiveProjects"), /InspectionDisplay.Label\(project.ProjectFolder\)[\s\S]*?ConfirmLive\("実際のプロジェクトを開きますか？"[\s\S]*?\{folder\}[\s\S]*?CheckTarget\(\)/);
});

test("link changes and undo recheck project identity and membership and only change one association", () => {
  assert.match(links, /client != owner \|\| projectSource != owner \|\| current is not \[var target\][\s\S]*?target.ProjectFolder, project.ProjectFolder[\s\S]*?target.AvatarIds.Contains\(avatar.Id\) == link/);
  assert.match(links, /\["op"\] = "projectAvatar", \["id"\] = target.Id, \["avatarId"\] = avatar.Id, \["linked"\] = link/);
  assert.match(links, /if \(owner != client\) return;[\s\S]*?await UpdateProjects\(result\)[\s\S]*?if \(!link\)[\s\S]*?new\("元に戻す", \(\) => ChangeProjectLink\(owner, target, avatar, true, true\)\)/);
  assert.doesNotMatch(links, /"projectHide"|"projectRemove"|"projectScan"/);
});

test("project lists and cards keep avatar navigation and undoable unlink on separate targets", () => {
  const row = read("ProjectRowContent");
  assert.match(read("Routes"), /projectOwner\.Host == null \|\| projectSource != projectOwner \? null[\s\S]*?ChangeProjectLink\(projectOwner, project, linkedAvatar, false\)/);
  assert.match(read("ProjectPages"), /Remember\(project.Id\); unlink\(project, avatar\)/);
  assert.match(row, /openAvatar\(avatar\)[\s\S]*?if \(unlink == null\)[\s\S]*?chip\.Children\.Add\(link\)[\s\S]*?結び付けを外す", \(\) => unlink\(avatar\)/);
  assert.match(row, /Place\(chip, remove, 1\);\s*tags\.Children\.Add\(chip\)/);
  assert.doesNotMatch(row, /Host\.Send|projectRemove|projectOpen/);
});

test("project management can unlink a visible target avatar in one click using the same guarded undo path", () => {
  const react = readFileSync(new URL("../src/pages/ProjectDetailPage.tsx", import.meta.url), "utf8");
  assert.match(react, /対象アバター[\s\S]*?setAvatarLink\(avatar.id, false\)/);
  assert.match(read("Routes"), /projectOwner.Host == null \|\| projectSource != projectOwner \? null[\s\S]*?ChangeProjectLink\(projectOwner, project, linkedAvatar, false\)/);
  assert.match(read("ProjectPages"), /Detail\(header, body, view,[^;]*tools, rememberStep, unlink, historyBack: historyBack\);/);
  const detail = read("ProjectEntry").split("private static void Detail(")[1];
  assert.match(detail, /if \(project.Kind == "world"\) return;\s*body.Children.Add\(Text\("対象アバター"[^]*?if \(!avatars.TryGetValue\(id, out var avatar\)\)[^]*?continue;/);
  assert.match(detail, /openAvatar\(avatar\);[^]*?if \(view.Tab != Section.Manage \|\| unlink == null\)\s*\{\s*body.Children.Add\(link\);\s*continue;/);
  assert.match(detail, /LibraryPages.IconButton\(remove, [^\n]*\{project.Name\} から \{avatar.Name\} の結び付けを外す[^\n]*\n\s*remove.Click \+= \(_, _\) => unlink\(project, avatar\);\s*body.Children.Add\(LibraryPages.Line\(link, remove\)\);/);
  assert.doesNotMatch(detail, /Host\.Send|projectRemove|projectAvatar|project\.AvatarIds\s*=/);
});

test("project menu builds unlinked choices on demand with owned first and a searchable overflow", () => {
  const actions = read("LiveProjects");
  const picker = read("ProjectAvatarPicker");
  const menu = actions.slice(actions.indexOf("bool editable = Detected()"), actions.indexOf("var tools = new MenuFlyoutSubItem"));
  assert.match(actions, /bool editable = Detected\(\) && project.State == "ok" && project.Kind != "world"/);
  assert.doesNotMatch(menu.split("menu.Opening +=")[0], /UnlinkedProjectAvatars|workspace.State.Avatars|ProjectAvatarPicker/);
  assert.match(menu, /menu\.Opening \+=[^]*?add\.Items\.Clear\(\)[^]*?add.IsEnabled = !busy && Detected\(\);[^]*?if \(!add.IsEnabled\) return;[^]*?var choices = UnlinkedProjectAvatars\(project, workspace.State.Avatars\);[^]*?add.Visibility = If\(choices.Length > 0\)/);
  assert.match(picker, /UnlinkedProjectAvatars\([^]*?linked = project.AvatarIds.ToHashSet\(StringComparer.Ordinal\);[^]*?avatars.Where\(a => !linked.Contains\(a.Id\)\).OrderByDescending\(a => a.Owned\)/);
  assert.match(menu, /if \(choices.Length > 1\)[^]*?すべての候補から検索[^]*?choices\.Take\(12\)[^]*?ChangeProjectLink\(source, project, avatar, true\)/);
  assert.match(menu, /if \(project.AvatarIds.Length > 0\)[^]*?LiveWork\("対象アバター", LinkAvatar\)[^]*?if \(editable\) menu.Opening[^]*?links.Visibility = If\(project.AvatarIds.Any\(id => !workspace.State.Avatars.Any\(a => a.Id == id\)\)\)/);
  assert.match(actions, /if \(!Detected\(\) \|\| project\.AvatarIds\.Contains\(id\) == linked[\s\S]*?if \(source == client\) await UpdateProjects\(result\)/);
  assert.match(read("ProjectEntry"), /FirstOrDefault\(item => item.Text == "その他の操作"\)/);
});

test("project rows open the same search as management only on request, without a second confirmation", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /linkPickerOpen \?[^]*?onLink\(event.target.value, true\);\s*onCloseMenu\(\);[^]*?所持アバター[^]*?未所持アバター/);
  const actions = read("LiveProjects");
  const search = actions.slice(actions.indexOf("すべての候補から検索"), actions.indexOf("choices.Take(12)"));
  assert.match(search, /menu.Hide\(\);[^]*?DispatcherQueue.TryEnqueue[^]*?if \(busy \|\| !launch.IsLoaded \|\| !Detected\(\)\) return;\s*ProjectAvatarPicker\(project, choices, AddAvatar\).ShowAt\(launch\)/);
  assert.doesNotMatch(search, /PickOne|SetLink\(|Host.Send|LiveWork\(/);
  const picker = read("ProjectAvatarPicker");
  assert.match(picker, /add.Flyout = ProjectAvatarPicker\(project, candidates, choose\);/);
  assert.match(picker, /InspectorHeading\(project.Name, 14\)[^]*?picker.Opening [^]*?Filter\(search.Text\)[^]*?picker.Opened [^]*?search.Focus[^]*?picker.Closed [^]*?\+\+generation/);
  assert.match(actions, /void AddAvatar\(Avatar avatar\) =>\s*LiveWork\("アバターを結び付ける", \(\) => SetLink\(avatar.Id, true\), compact: true\)/);
});

test("project management offers only unlinked avatars, grouped by ownership and committed on one explicit click", () => {
  const react = readFileSync(new URL("../src/pages/ProjectDetailPage.tsx", import.meta.url), "utf8");
  assert.match(react, /!linkedAvatarIds.has\(avatar.id\)[^]*?setAvatarLink\(event.target.value, true\)[^]*?所持アバター[^]*?未所持アバター/);
  const actions = read("LiveProjects");
  const management = actions.slice(actions.indexOf("var management = new CommandStrip()"));
  assert.match(management, /section == ProjectPages.Section.Avatars[^]*?Detected\(\) && project.Kind != "world"[^]*?project.State == "ok"[^]*?var candidates = UnlinkedProjectAvatars\(project, avatars\)/);
  assert.match(management, /if \(candidates.Length > 0\)[^]*?ProjectAvatarButton\(project, candidates, AddAvatar\)/);
  assert.match(actions, /if \(!Detected\(\) \|\| project.AvatarIds.Contains\(id\) == linked \|\|\s*linked && \(project.Kind == "world" \|\| project.State != "ok" \|\| !workspace.State.Avatars.Any\(a => a.Id == id\)\)/);
  const picker = read("ProjectAvatarPicker");
  assert.match(picker, /matches.GroupBy\(a => a.Owned\)[^]*?group.Key \? "所持アバター" : "未所持アバター"[^]*?AppendBatch\(choices, group.ToArray\(\), avatar =>/);
  assert.match(picker, /row.Click \+= [^]*?current != generation \|\| busy[^]*?picker.Hide\(\);\s*choose\(avatar\);/);
  assert.equal(picker.match(/\bchoose\(/g)?.length, 1);
  assert.doesNotMatch(picker, /Host\.Send|SetLink|PickOne|projectRemove|\.SelectionChanged/);
});

test("search keeps keyboard navigation separate from adding, and older links still have removal paths", () => {
  const picker = read("ProjectAvatarPicker");
  assert.match(picker, /query.Matches\(string.Join\([^]*?a.Aliases.Prepend\(a.Name\).Append\(a.Body\)[^]*?一致するアバターはありません/);
  assert.match(picker, /search.WatchFilter\(Filter\)[^]*?if \(input.Composing\) return;[^]*?VirtualKey.Down[^]*?VirtualKey.Escape && search.Text.Length > 0[^]*?search.Text = "";/);
  assert.match(picker, /choices.PreviewKeyDown[^]*?VirtualKey.Up or VirtualKey.Down[^]*?next < 0\) e.Handled = search.Focus\(FocusState.Keyboard\)/);
  const actions = read("LiveProjects");
  assert.match(actions, /missing = project.AvatarIds.Except\(avatars.Select\(a => a.Id\)\)[^]*?if \(missing.Length > 0\)[^]*?await PickOne\("結び付けを外すアバター"[^]*?if \(index >= 0\) await SetLink\(missing\[index\], false\)/);
  assert.match(actions, /if \(project.Kind == "world" && canLink\) management.Children.Add\(Operation\(linkText, LinkAvatar\)\)/);
});
