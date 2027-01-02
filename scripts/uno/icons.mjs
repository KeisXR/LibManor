// Regenerate the native templates with node scripts/uno/icons.mjs after editing the 2.x icons.
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

function definitions(file, name) {
  const path = new URL("../../src/" + file, import.meta.url);
  const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const node = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.getText() === name)?.initializer;
  if (!node || !ts.isObjectLiteralExpression(node)) throw Error("Missing " + name);
  return Object.fromEntries(node.properties.map(p => [p.name.text, p.initializer]));
}

const labels = definitions("types.ts", "GENRE_LABEL");
const names = {
  avatars: "アバター", assets: "アセット", worlds: "ワールド", sets: "マイセット", projects: "プロジェクト",
  purchases: "購入履歴", log: "ログ", import: "インポート", settings: "設定",
  recent: "最近見た項目", missing: "未取得", saved: "保存済み", updated: "更新あり", manual: "手動分類",
  all: "すべて", unset: "未分類"
};

function shape(node) {
  const attrs = Object.fromEntries(node.attributes.properties.map(p => [p.name.text, p.initializer.text]));
  const style = 'Stroke="{ThemeResource TextFillColorPrimaryBrush}" StrokeThickness="1.5"';
  switch (node.tagName.text) {
    case "path":
      return `<Path ${style} StrokeLineJoin="Round" StrokeStartLineCap="Round" StrokeEndLineCap="Round" Data="${attrs.d}"/>`;
    case "circle": {
      const d = 2 * attrs.r + 1.5;
      return `<Ellipse ${style} Width="${d}" Height="${d}" Canvas.Left="${attrs.cx - d/2}" Canvas.Top="${attrs.cy - d/2}"/>`;
    }
    case "rect":
      return `<Rectangle ${style} Width="${+attrs.width + 1.5}" Height="${+attrs.height + 1.5}" RadiusX="${attrs.rx}" RadiusY="${attrs.rx}" Canvas.Left="${attrs.x - .75}" Canvas.Top="${attrs.y - .75}"/>`;
    default: throw Error(node.getText());
  }
}

const templates = [];
for (const file of ["components/navIcons.tsx", "components/genreIcons.tsx"]) {
  for (const [key, value] of Object.entries(definitions(file, "PATHS"))) {
    const label = names[key] ?? labels[key]?.text;
    if (!label) continue;
    const elements = [];
    function visit(node) {
      if (ts.isJsxSelfClosingElement(node)) elements.push(shape(node));
      else ts.forEachChild(node, visit);
    }
    visit(value);
    if (!elements.length) throw Error("Empty icon " + key);
    templates.push(`  <DataTemplate x:Key="Nav.${label}">
    <Canvas Width="18" Height="18">
      ${elements.join("\n      ")}
    </Canvas>
  </DataTemplate>`);
  }
}
const resource = `<!-- Generated from src/components/{navIcons,genreIcons}.tsx by scripts/uno/icons.mjs. -->
<ResourceDictionary xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                    xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
${templates.join("\n")}
</ResourceDictionary>
`;
const file = new URL("../../native/LibManor/NavigationIcons.xaml", import.meta.url);
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== resource) throw Error("Run node scripts/uno/icons.mjs");
} else writeFileSync(file, resource);
console.log(templates.length + " navigation icons");
