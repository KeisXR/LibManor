import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const links = read("ProjectHistoryRows");

test("a detail opened from history returns to the overview and preserves the Forward tab order", () => {
  const routes = read("Routes");
  assert.match(routes, /FromHistoryOverview => route.Kind == Screen.Project[^]*?TrialHistoryEnabled[^]*?history.FirstOrDefault\(entry => entry.Route != route\)\?\.Route.Kind == Screen.History/);
  assert.match(routes, /while \(history.TryPeek\(out var entry\) && entry.Route == route\) steps.Add\(history.Pop\(\)\);\s*Back\(\);\s*foreach \(var step in steps\) future.Push\(step\)/);
  assert.match(routes, /FromHistoryOverview \? ReturnToHistoryOverview : null/);
  assert.match(read("ProjectEntry"), /historyBack == null \? Command\("プロジェクト一覧へ戻る", back,[^]*?Command\("改変履歴一覧へ戻る", historyBack,/);
  assert.match(read("Navigation"), /Screen.Project when FromHistoryOverview => Screen.History,\s*Screen.Project => Screen.Projects/);
});

test("Back and Forward restore only the displayed project's album and comparison selection", () => {
  const routes = read("Routes");
  const trial = read("ProjectHistoryTrial");
  assert.match(routes, /tab == ProjectPages.Section.History && trialHistoryProject == route.Key/);
  assert.match(routes, /trial \? activeHistory\?\.CapturePosition\(route.Key\) : null/);
  const reset = routes.match(/void SetSource\(Route next\)\s*\{([\s\S]*?)route = next;/)?.[1] ?? "";
  assert.match(reset, /pendingHistoryPosition = null;/);
  assert.match(reset, /pendingRecordTarget = null;/);
  assert.match(routes, /pendingHistoryPosition = step.Album/);
  assert.match(trial, /Active && project.Id == id/);
  assert.match(trial, /pendingHistoryPosition = null;\s*if \(saved\?\.ProjectId == project.Id\)/);
  assert.match(trial, /if \(page.activeHistory == this\) page.activeHistory = null/);
  for (const key of ["Mode", "Avatar", "Left", "Right", "Angle", "TimelineFilter", "AlbumFilter",
    "Offset", "ScrubId", "Scrubbing", "BeforeCompare", "Backups"]) assert.ok(trial.includes("saved." + key));
  const position = trial.slice(trial.indexOf("record Position("), trial.indexOf("private readonly MainPage"));
  assert.doesNotMatch(position, /JsonElement|[pP]ath|[cC]onfirm|[rR]estoreJob|[rR]esult|[sS]end\(/);
});

test("project history links use a shared read-only lookup for the current live list", () => {
  assert.match(read("Routes"), /ProjectHistoryLinks\(projectOwner, state\)/);
  assert.match(links, /!IsTrial \|\| route.Kind != Screen.Projects \|\| projectSource != owner/);
  assert.match(links, /owner == client && owner == projectSource && owner.Host == host[\s\S]*?state == workspace.State/);
  assert.equal(links.match(/host.Send/g)?.length, 1);
  assert.match(links, /\["op"\] = "historyWork", \["action"\] = "settings"[\s\S]*?Current\(\) \? ProjectBrowseModel.HistoryLabels/);
  assert.match(links, /new Lazy<Task<Dictionary<string, string>>>\(Read\)/);
  assert.doesNotMatch(links, /"enable"|"start"|"capture"|"confirmed"|projectPath|storePath/);
});

test("tracked rows open the trial timeline and leave the ordinary history menu intact", () => {
  const row = read("ProjectRowContent");
  assert.match(links, /if \(!Current\(\)\) return false;\s*trialHistoryProject = id/);
  assert.match(links, /target\.IsLoaded[\s\S]*?labels.TryGetValue\(id, out var label\)/);
  assert.match(row, /if \(project.State == "ok"\)[\s\S]*?history\?\.Attach\(shortcuts, project.Id,[\s\S]*?ProjectBadge\("履歴 "[\s\S]*?if \(history.Select\(project.Id\)\) navigate\(Section.History\)/);
  assert.match(row, /var shortcuts = Line\(GridLength.Auto, Star\)[\s\S]*?Place\(shortcuts, installed, 1\)[\s\S]*?shortcuts.Children.Insert\(0, button\)/);
  assert.match(read("ProjectEntry"), /First\("改変履歴を開く", [^,]+, Section.History\)/);
});

test("the verified list and card badge shares one read-only trial action with both row menus", () => {
  const entry = read("ProjectEntry");
  const row = read("ProjectRowContent");
  const badge = row.split("history?.Attach(shortcuts, project.Id, status =>")[1].split("shortcuts.Children.Insert(0, button)")[0];
  assert.equal(row.match(/offerTrialHistory\(/g)?.length, 1);
  assert.match(badge, /ProjectBadge\("履歴 " \+ status[\s\S]*?void OpenTrialHistory\(\)[\s\S]*?if \(!shortcuts.IsLoaded\) return;\s*if \(history.Select\(project.Id\)\) navigate\(Section.History\)/);
  assert.match(badge, /offerTrialHistory\(hint, OpenTrialHistory\);\s*var button = Command\("履歴", OpenTrialHistory\)/);
  assert.match(entry, /TrialHistoryLabel = "試用版の改変履歴を開く"/);
  assert.match(entry, /section == Section.History\) historyItem = item/);
  assert.match(entry, /frame.ContextFlyout = menu;\s*opener.ContextFlyout = menu;\s*var more = ProjectMenuButton\(project, menu\);[\s\S]*?OrderCommands\(menu, more,[\s\S]*?void OfferTrialHistory\(/);
  const offer = entry.split("void OfferTrialHistory(")[1].split("if (!string.IsNullOrEmpty(folderHint))")[0];
  assert.match(offer, /historyItem is not \{ \} original[\s\S]*?Text = TrialHistoryLabel[\s\S]*?trial.Click \+= \(_, _\) => open\(\)/);
  assert.match(offer, /menu.Opening \+=[\s\S]*?if \(menu.Items.Contains\(trial\)\) return;\s*int index = menu.Items.IndexOf\(original\);\s*if \(index >= 0\) menu.Items.Insert\(index \+ 1, trial\)/);
  assert.doesNotMatch(offer + badge, /host\.Send|Request\(|"capture"|"start"|"enable"|\.Remove\(|\.Clear\(/);
});
