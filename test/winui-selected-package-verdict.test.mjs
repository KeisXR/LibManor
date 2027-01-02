import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const transfer = read("ProjectTransfer");
const review = read("PackageReview");
const display = transfer.slice(transfer.indexOf("private static string SelectedVerdict("), transfer.indexOf("internal static Status Read("));

test("the inspection and dependency preview use the same entry labels as the Unity archive picker", () => {
  assert.match(review, /foreach \(var line in ProjectTransfer.DependencyLines\(check\)\)/);
  assert.match(display, /UnityArchiveSelection.ProjectLabel\(SelectedVerdict\(check\)\)[\s\S]*?選択したパッケージ　\{selected\}[\s\S]*?商品全体の判定[\s\S]*?改変したファイルの上書きにご注意ください/);
  assert.match(display, /check.Flag\("checked"\) && check.Flag\("installed"\) && !check.Flag\("incomplete"\)[\s\S]*?check.Text\("selectedVerdict"\)/);
  assert.match(display, /expected == 1 && SelectedVerdict\(check\) == "installed"/);
  const labels = read("UnityArchiveSelection");
  for (const verdict of ["installed", "partial", "missing", "unknown", "sharedMatch", "bundled"])
    assert.ok(labels.includes('"' + verdict + '" => '), verdict);
});

test("only an originally single, still selected package can offer a repeat handoff", () => {
  assert.match(review, /ProjectTransfer.SelectedPackageInstalled\(dependencies, expected\)/);
  assert.match(review, /if \(useAssociation\)[^\n]*関連付けで開く[\s\S]*expected > 1 && selected.Length > 0[\s\S]*?selected.Length > 1 \? "順に渡す" : "Unity に渡す"/);
  assert.match(review, /confirm \? "内容を確認して渡す" :\s*selected.Length == 1 && selectedInstalled \? "もう一度渡す" : "Unity で開く"/);
  assert.equal(review.match(/もう一度渡す/g)?.length, 1);
  assert.doesNotMatch(review, /dependencies.Flag\("installed"\)/);
});

test("the display hint does not affect review permissions, defaults or direct handoff", () => {
  const permissions = transfer.slice(transfer.indexOf("internal static bool CanConfirm("), transfer.indexOf("internal sealed record DependencyLine"));
  assert.doesNotMatch(permissions, /selectedVerdict|SelectedVerdict|SelectedPackageInstalled/);
  assert.match(review, /dialog.IsPrimaryButtonEnabled = ProjectTransfer.CanConfirm\(review, expected, selected\)/);
  assert.match(review, /reports.Select\(\(item, i\) => ProjectTransfer.InitiallyChecked\(item\)/);
  assert.match(read("AboutSettings"), /"Classic 171" =>\s*\[\s*"[^"]*商品全体[^"]*パッケージ[^"]*"/);
});
