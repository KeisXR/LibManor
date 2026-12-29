// 線のアクセント（朱）の決まりを styles.css で確かめる。
// 決まり: 曲線（角丸の辺に沿って曲がる線）にアクセントを付けない。許すのは全周の枠、
// 直線の縦棒（::before）、直線の下線（::after）だけ。どちらも端の丸みは 2px まで（例外）。
// 進捗バー（.track span）は例外。詳細は docs/design/README.md「線のアクセント」。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const STYLES_CSS_PATH = path.join(SRC_DIR, "styles.css");
const LOCAL_HISTORY_DIR = path.join(SRC_DIR, "components", "localHistory");
const css = readFileSync(STYLES_CSS_PATH, "utf8");
const tokens = readFileSync(new URL("../docs/design/tokens.css", import.meta.url), "utf8");

const START = "==== 線のアクセント（朱）: 指定はこのブロックだけ ====";
const END = "==== 線のアクセントここまで ====";
const ACCENT = /var\(--line-(?:accent|selection)\)/;
const ACCENT_TOKEN = /--line-(?:accent|selection)\b/;

/** ディレクトリ配下の指定拡張子ファイルを再帰的に集める（順序安定）。 */
function walkFiles(dir, ext) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results.sort();
}

/** CSS のコメントを改行数を保った空白へ置換する。 */
function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
}

/** TS/TSX のコメントを文字列リテラルを壊さずに改行数保持のまま空白へ置換する。 */
function stripTsComments(source) {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match) => (match.startsWith("/*") || match.startsWith("//") ? match.replace(/[^\n]/g, " ") : match),
  );
}

/** コメント除去後のソースから --line-accent / --line-selection の出現行を集める。 */
function findAccentLeaks(filePath, strippedSource) {
  const rel = path.relative(SRC_DIR, filePath).replaceAll("\\", "/");
  const leaks = [];
  const lines = strippedSource.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (ACCENT_TOKEN.test(lines[i])) {
      leaks.push(`src/${rel}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  return leaks;
}

// 朱で面を塗ってよいもの（例外）。
const FILL_ALLOWLIST = [".track span"];

/** コメントを同じ長さの空白に置き換え、位置を保ったまま規則を拾う。 */
function parseRules(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "));
  const rules = [];
  const stack = [];
  let segStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") {
      stack.push({ selector: text.slice(segStart, i).trim(), open: i, nested: false });
      if (stack.length > 1) stack[stack.length - 2].nested = true;
      segStart = i + 1;
    } else if (ch === "}") {
      const top = stack.pop();
      if (top && !top.nested && !top.selector.startsWith("@")) {
        const body = text.slice(top.open + 1, i);
        const decls = body
          .split(";")
          .map((d) => d.trim())
          .filter(Boolean)
          .map((d) => {
            const at = d.indexOf(":");
            return { prop: d.slice(0, at).trim(), value: d.slice(at + 1).trim() };
          });
        rules.push({ selector: top.selector, selectors: top.selector.split(",").map((s) => s.trim()), decls, start: top.open });
      }
      segStart = i + 1;
    } else if (ch === ";" && stack.length === 0) {
      segStart = i + 1;
    }
  }
  return rules;
}

const blockStart = css.indexOf(START);
const blockEnd = css.indexOf(END);
const rules = parseRules(css);
const inBlock = (rule) => rule.start > blockStart && rule.start < blockEnd;
const accentDecls = rules.flatMap((rule) =>
  rule.decls.filter((d) => ACCENT.test(d.value) || /^--line-(?:accent|selection)$/.test(d.prop)).map((d) => ({ rule, ...d })),
);

/** box-shadow の値を、括弧の外のカンマで分ける。 */
function splitShadows(value) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "(") depth += 1;
    else if (value[i] === ")") depth -= 1;
    else if (value[i] === "," && depth === 0) {
      parts.push(value.slice(from, i).trim());
      from = i + 1;
    }
  }
  parts.push(value.slice(from).trim());
  return parts;
}

test("accent block exists once and the rule is stated in it", () => {
  assert.ok(blockStart >= 0 && blockEnd > blockStart, "styles.css に線のアクセントの集約ブロックがある");
  assert.equal(css.indexOf(START, blockStart + 1), -1, "集約ブロックは1つだけ");
  assert.match(css.slice(blockStart, blockEnd), /曲線/);
  assert.ok(accentDecls.length > 0);
});

test("(a) --line-accent / --line-selection are only defined and used inside the accent block", () => {
  const outside = accentDecls.filter((d) => !inBlock(d.rule));
  assert.deepEqual(
    outside.map((d) => `${d.rule.selector} { ${d.prop}: ${d.value} }`),
    [],
    "朱の指定は styles.css の「線のアクセント」ブロックに集約する",
  );
});

test("(a2) other src/**/*.css files (including src/localHistoryVisuals.css) never leak --line-accent / --line-selection", () => {
  const otherCssFiles = walkFiles(SRC_DIR, ".css").filter(
    (filePath) => path.resolve(filePath) !== path.resolve(STYLES_CSS_PATH),
  );
  assert.ok(otherCssFiles.length > 0, "src/ 配下に styles.css 以外の CSS ファイルが存在する");
  assert.ok(
    otherCssFiles.some((filePath) => path.basename(filePath) === "localHistoryVisuals.css"),
    "src/localHistoryVisuals.css が検査対象に含まれる",
  );

  const leaks = [];
  for (const filePath of otherCssFiles) {
    const source = readFileSync(filePath, "utf8");
    const stripped = stripCssComments(source);
    const ruleLeaks = parseRules(source)
      .flatMap((rule) =>
        rule.decls
          .filter((d) => ACCENT.test(d.value) || ACCENT_TOKEN.test(d.value) || /^--line-(?:accent|selection)$/.test(d.prop))
          .map((d) => {
            const rel = path.relative(SRC_DIR, filePath).replaceAll("\\", "/");
            return `src/${rel}: ${rule.selector} { ${d.prop}: ${d.value} }`;
          }),
      );
    leaks.push(...ruleLeaks, ...findAccentLeaks(filePath, stripped));
  }

  assert.deepEqual(
    [...new Set(leaks)],
    [],
    "styles.css のアクセントブロック以外の CSS で --line-accent / --line-selection を定義・参照しない",
  );
});

test("(a3) src/components/localHistory/**/*.tsx inline styles never leak --line-accent / --line-selection", () => {
  const tsxFiles = walkFiles(LOCAL_HISTORY_DIR, ".tsx");
  assert.ok(tsxFiles.length > 0, "src/components/localHistory/ 配下に .tsx ファイルが存在する");

  const leaks = [];
  for (const filePath of tsxFiles) {
    const source = readFileSync(filePath, "utf8");
    const stripped = stripTsComments(source);
    leaks.push(...findAccentLeaks(filePath, stripped));
  }

  assert.deepEqual(
    leaks,
    [],
    "src/components/localHistory/**/*.tsx のインラインスタイル等で --line-accent / --line-selection を参照しない",
  );
});

test("(b) the accent is never a one-sided inset shadow (only a full ring)", () => {
  for (const d of accentDecls.filter((x) => x.prop === "box-shadow")) {
    for (const shadow of splitShadows(d.value).filter((s) => ACCENT.test(s))) {
      const lengths = shadow
        .replace(ACCENT, "")
        .replace(/\binset\b/, "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const [x = "0", y = "0"] = lengths;
      assert.ok(
        parseFloat(x) === 0 && parseFloat(y) === 0,
        `${d.rule.selector}: 朱の影は全周（オフセット 0）だけ。片側の線は ::after の直線の下線にする: ${shadow}`,
      );
    }
  }
});

test("(c) the accent is never a one-sided border", () => {
  const sided = accentDecls.filter((d) => /^border-(?:left|right|top|bottom|inline|block)/.test(d.prop));
  assert.deepEqual(
    sided.map((d) => `${d.rule.selector} { ${d.prop}: ${d.value} }`),
    [],
    "角丸の要素の片側だけに朱の線を付けると角で曲がる",
  );
});

/** 縦棒・下線の端の丸みが 2px 以内か。var(--accent-cap) は定義の値で見る。 */
function smallCap(radius) {
  if (radius === undefined) return true;
  const resolved = radius === "var(--accent-cap)" ? css.match(/--accent-cap:\s*([^;]+);/)?.[1].trim() : radius;
  return /^(?:0|(?:[0-1](?:\.\d+)?|2(?:\.0+)?)px)$/.test(resolved ?? "");
}

test("(d) accent fills are straight lines whose ends are rounded at most 2px", () => {
  const fills = accentDecls.filter((d) => d.prop === "background" || d.prop === "background-color");
  for (const d of fills) {
    const radius = d.rule.decls.find((x) => x.prop === "border-radius")?.value;
    if (d.rule.selectors.every((s) => FILL_ALLOWLIST.includes(s))) continue; // 進捗バー（例外）
    if (d.rule.selectors.every((s) => s.endsWith("::after"))) {
      assert.ok(smallCap(radius), `${d.rule.selector}: 下線の端の丸みは縦棒と同じ 2px まで: ${radius}`);
      for (const side of ["left", "right"]) {
        const v = d.rule.decls.find((x) => x.prop === side)?.value;
        if (v !== undefined) assert.match(v, /--accent-inset/, `${d.rule.selector}: 下線は角丸の内側（--accent-inset）から引く`);
      }
    } else if (d.rule.selectors.every((s) => s.endsWith("::before"))) {
      // 縦棒の端の小さな丸みは曲線に含めない（例外）。2px を超える丸みは認めない。
      assert.ok(smallCap(radius), `${d.rule.selector}: 縦棒の端の丸みは 2px まで: ${radius}`);
    } else {
      assert.fail(`${d.rule.selector}: 朱で面を塗らない（直線の縦棒・下線の疑似要素か、進捗バーだけ）`);
    }
  }
  assert.match(css, /--accent-inset:\s*var\(--radius-sm\)/, "下線の左右の余白はタブの角丸と同じ");
});

test("tab underline is the straight ::after line, not a curved shadow", () => {
  const active = rules.filter((r) => r.selectors.includes(".tab.active"));
  for (const r of active) {
    for (const d of r.decls.filter((x) => x.prop === "box-shadow")) assert.doesNotMatch(d.value, ACCENT);
  }
  assert.ok(rules.some((r) => r.selectors.includes(".tab.active::after") && inBlock(r)));
});

test("asset controls share the straight inset indicator with tabs", () => {
  const line = rules.find(r => r.selectors.includes(".tab.active::after"));
  for (const state of ["aria-pressed", "aria-expanded"]) {
    assert.ok(line.selectors.includes(`.asset-commands button[${state}=true]::after`));
  }
  const explorer = readFileSync(path.join(SRC_DIR, "assetExplorer.css"), "utf8");
  assert.doesNotMatch(explorer, /box-shadow:\s*inset\s+0\s+-?\d+px/);
});

test("(e) headings carry no accent line", () => {
  // 見出しは大きさと太さで示す。朱の棒や下線を付けない（docs/design/README.md「線のアクセント」）。
  const onHeadings = accentDecls.filter((d) => d.rule.selectors.some((s) => /(?:^|[\s>+~])h[1-6](?![\w-])/.test(s)));
  assert.deepEqual(onHeadings.map((d) => `${d.rule.selector} { ${d.prop}: ${d.value} }`), []);
});

test("tokens.css carries the same accent variables", () => {
  for (const name of ["--line-accent", "--line-selection", "--selection-outline", "--accent-line", "--accent-bar", "--accent-inset", "--accent-offset", "--accent-cap"]) {
    const value = (source) => source.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim();
    assert.ok(value(tokens), `tokens.css に ${name} がある`);
    assert.equal(value(tokens), value(css), `${name} の値が styles.css と同じ`);
  }
});

/** :root の変数と土台の文字指定を、ライトとダークに分けて集める。 */
function rootValues(source) {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = { light: {}, dark: {} };
  const pattern = /(@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*)?:root\s*\{([^}]*)\}/g;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    const bucket = m[1] ? out.dark : out.light;
    for (const decl of m[2].split(";")) {
      const at = decl.indexOf(":");
      if (at < 0) continue;
      const prop = decl.slice(0, at).trim();
      if (prop.startsWith("--") || prop === "font-size" || prop === "line-height") bucket[prop] = decl.slice(at + 1).trim().replace(/\s+/g, " ");
    }
  }
  return out;
}

test("every value in tokens.css is the one styles.css uses, in light and dark", () => {
  // AGENTS.md: src/styles.css の変数を変えたら docs/design/tokens.css も揃える。
  const copy = rootValues(tokens);
  const source = rootValues(css);
  for (const mode of ["light", "dark"]) {
    assert.ok(Object.keys(copy[mode]).length > 20, `tokens.css の ${mode} の変数を読めている`);
    for (const [name, value] of Object.entries(copy[mode])) {
      assert.equal(value, source[mode][name], `${mode} の ${name} が styles.css と同じ`);
    }
  }
  for (const name of ["--ring", "--shadow", "--selected", "--nav-text", "--radius-xs"]) {
    assert.ok(copy.light[name], `tokens.css に ${name} がある`);
  }
});
