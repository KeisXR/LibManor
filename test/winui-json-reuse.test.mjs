import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const cs = name => read("native/LibManor/" + name + ".cs");
const form = cs("ImportManagement").split("private StackPanel JsonImporter(")[1].split("private static void JsonReceipt(")[0];
const review = cs("LiveLibrary").split("private async Task ImportJson(")[1].split("private async Task SaveThumbnails(")[0];
const input = cs("ImportPage").split("private static bool PastedJson(")[1].split("private void SwitchLibrary(")[0];
const react = read("src/pages/ImportPage.tsx").split('id="import-json"')[1].split('id="import-thumbnails"')[0];

test("the initial guide always offers a local JSON route without enabling the receiver", () => {
  const guide = cs("ExtensionPanel").split("private void ImportFirst(")[1].split("private void ImportBooth(")[0];
  assert.match(guide, /if \(!listening\) booth.Children.Add\(ImportButtons\([^]*?ImportLink\("JSON ファイルから読み込む", \(\) => go\("import-json"\)\)/);
  assert.match(guide, /if \(listening\) booth.Children.Add\(ImportLink\("JSON ファイルから読み込む", \(\) => go\("import-json"\)\)\);/);
  assert.match(cs("ImportView"), /"import-json"[^]*?Expanded.Add\(key\)/);
});

test("the drop area indicates active drag and only accepts a single local JSON through the review", () => {
  assert.match(react, /"drop over"[^]*?onDragLeave[^]*?onDrop[^]*?if \(!busy\) void onFile/);
  assert.match(form, /StrokeDashArray[^]*?SurfaceHoverBrush[^]*?data.DragOver[^]*?if \(busy \|\| !e.DataView.Contains\(StandardDataFormats.StorageItems\)\)[^]*?Highlight\(true\)/);
  assert.match(form, /data.DragLeave[^]*?Highlight\(false\);[^]*?data.Drop[^]*?Highlight\(false\);[^]*?entries.Count != 1[^]*?StorageFile file[^]*?"\.json"[^]*?Review\(dropped: file.Path\)/);
  assert.match(form, /Review\(picker: true\)[^]*?await PickImportPath\(false\) : dropped[^]*?picker && string.IsNullOrEmpty\(path\)\) return;[^]*?LocalImportPath\(path\);[^]*?await ImportJson\(view\);/);
  assert.doesNotMatch(form, /Host.Send|Request\("json"/);
});

test("the text and classification mode are locked during review and rechecked after asynchronous redraws", () => {
  assert.match(react, /checked=\{extractAfter\}\s*disabled=\{busy\}/);
  assert.match(form, /json.IsReadOnly = reviewing;\s*pick.IsEnabled = extract.IsEnabled = !reviewing;[^]*?check.IsEnabled = !reviewing && !string.IsNullOrWhiteSpace\(view.Json\)/);
  assert.match(form, /reviewing = true;\s*UpdateInput\(\);[^]*?await ImportJson\(view\);[^]*?finally\s*\{\s*reviewing = false;\s*UpdateInput\(\);/);
  assert.match(review, /string draft = view.Json;[^]*?bool Current\(\)[^]*?view.Json == draft && view.ExtractAfter == extractAfter;[^]*?ReadImport\(draft\)[^]*?if \(!Current\(\)\) return;[^]*?"jsonPreview"[^]*?if \(!Current\(\)\) return;/);
  assert.match(review, /ConfirmLive[^]*?\|\| !Current\(\)\) return;[^]*?"json", \["json"\] = input[^]*?if \(view.Json == draft\) view.Json = ""/);
});

test("local JSON errors give a recovery action and preview labels cannot be confused with the warnings", () => {
  assert.match(input, /text\[0\] == '\\uFEFF'[^]*?text\[0\] is '\{' or '\['[^]*?PastedJson\(input\)[^]*?LocalImportPath\(input\)/);
  assert.match(input, /new UTF8Encoding\(false, true\)[^]*?catch \(DecoderFallbackException\)[^]*?UTF-8[^]*?IOException or UnauthorizedAccessException[^]*?選び直してください/);
  assert.match(review, /PastedJson\(draft\) \? "貼り付けた JSON" : InspectionDisplay.Label\(Path.GetFileName\(LocalImportPath\(draft\)\)\)/);
  assert.match(review, /foreach \(var detail in warnings\)[^]*?商品名（先頭[^]*?InspectionDisplay.Label\(example.GetString\(\)/);
});
