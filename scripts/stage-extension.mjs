import {
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CHANNELS = new Set(["legacy", "bridge", "libmanor", "preview"]);
const denyNames = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

export const LIBMANOR_ICON_MAP = Object.freeze({
  "16x16.png": "icons/icon-16.png",
  "32x32.png": "icons/icon-32.png",
  "48x48.png": "icons/icon-48.png",
  "128x128.png": "icons/icon-128.png",
});

// 表示名だけを LibManor へ差し替える。ダウンロード中継フォルダ（VRCLibMan/商品ID）は変更しない。
const LIBMANOR_HTML_REPLACEMENTS = Object.freeze({
  "popup.html": [
    ["<title>VRCLibMan</title>", "<title>LibManor</title>"],
    ['<span class="name">VRCLibMan</span>', '<span class="name">LibManor</span>'],
  ],
  "sidepanel.html": [
    ["<title>VRCLibMan</title>", "<title>LibManor</title>"],
    ['<span class="name">VRCLibMan</span>', '<span class="name">LibManor</span>'],
  ],
  "offscreen.html": [
    ["<title>VRCLibMan</title>", "<title>LibManor</title>"],
  ],
  "options.html": [
    ["<title>VRCLibMan の設定</title>", "<title>LibManor の設定</title>"],
    ['<span class="name">VRCLibMan の設定</span>', '<span class="name">LibManor の設定</span>'],
    ["「VRCLibMan に登録」", "「LibManor に登録」"],
    ["同じ PC の VRCLibMan に送ります。", "同じ PC の LibManor に送ります。"],
    ["同じ PC の VRCLibMan から登録済みの", "同じ PC の LibManor から登録済みの"],
  ],
});

function isDenied(relPath) {
  const parts = relPath.split("/");
  return parts.includes("node_modules") || denyNames.has(parts.at(-1));
}

function listFiles(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current)) {
      const abs = join(current, entry);
      if (statSync(abs).isDirectory()) walk(abs);
      else found.push(relative(dir, abs).split(sep).join("/"));
    }
  };
  walk(dir);
  return found.sort();
}

function pushStrings(value, from, refs) {
  if (typeof value === "string") refs.push({ path: value, from });
  else if (Array.isArray(value)) {
    for (const item of value) pushStrings(item, from, refs);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) pushStrings(item, from, refs);
  }
}

function globToRegExp(glob) {
  let body = "^";
  for (const char of glob) {
    if (char === "*") body += ".*";
    else if (char === "?") body += ".";
    else if ("\\^$+?.()|[]{}".includes(char)) body += `\\${char}`;
    else body += char;
  }
  return new RegExp(`${body}$`);
}

function overlaps(a, b) {
  const relAB = relative(a, b);
  const relBA = relative(b, a);
  return (
    a === b ||
    (relAB !== "" && !relAB.startsWith("..") && !isAbsolute(relAB)) ||
    (relBA !== "" && !relBA.startsWith("..") && !isAbsolute(relBA))
  );
}

function applyLibManorBranding(destRoot, iconsDir) {
  for (const [sourceName, targetRel] of Object.entries(LIBMANOR_ICON_MAP)) {
    const src = join(iconsDir, sourceName);
    let stat;
    try {
      stat = lstatSync(src);
    } catch {
      throw new Error(`LibManor 用の拡張アイコンが見つかりません: ${src}`);
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`LibManor 用の拡張アイコンが不正です: ${src}`);
    }
    const target = join(destRoot, targetRel);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(src, target);
  }

  const manifestPath = join(destRoot, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (typeof manifest.description !== "string" || !manifest.description.includes("VRCLibMan")) {
    throw new Error("manifest.json の description に置換対象がありません");
  }
  manifest.name = "LibManor";
  manifest.description = manifest.description.replaceAll("VRCLibMan", "LibManor");
  if (manifest.action && typeof manifest.action === "object") {
    manifest.action.default_title = "LibManor";
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  for (const [relPath, replacements] of Object.entries(LIBMANOR_HTML_REPLACEMENTS)) {
    const filePath = join(destRoot, relPath);
    let html = readFileSync(filePath, "utf8");
    for (const [before, after] of replacements) {
      if (!html.includes(before)) {
        throw new Error(`${relPath} に置換対象がありません: ${before}`);
      }
      html = html.replaceAll(before, after);
    }
    writeFileSync(filePath, html);
  }
}

export function stageExtension({
  source = "extension",
  dest,
  channel = process.env.LIBMANOR_CHANNEL || "legacy",
  iconsDir,
} = {}) {
  if (!dest) {
    throw new Error("usage: node scripts/stage-extension.mjs --dest <dir> [--source extension] [--channel legacy|bridge|libmanor|preview] [--icons <dir>]");
  }
  const resolvedChannel = channel || "legacy";
  if (!CHANNELS.has(resolvedChannel)) {
    throw new Error(`LIBMANOR_CHANNEL が不正です: ${resolvedChannel}`);
  }

  const sourceRoot = resolve(source);
  const destRoot = resolve(dest);
  if (overlaps(sourceRoot, destRoot)) {
    throw new Error("出力先は元の拡張フォルダと重ならない場所にしてください");
  }

  const repoPath = (absPath) => relative(sourceRoot, absPath).split(sep).join("/");

  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });
  cpSync(sourceRoot, destRoot, {
    recursive: true,
    filter: (src) => resolve(src) === sourceRoot || !isDenied(repoPath(src)),
  });
  // MPL-2.0 section 3.1: recipients of the extension's source must get the license text.
  cpSync(resolve(REPO_ROOT, "LICENSE"), join(destRoot, "LICENSE"));

  if (resolvedChannel === "libmanor" || resolvedChannel === "preview") {
    const resolvedIconsDir = resolve(iconsDir ?? resolve(REPO_ROOT, "src-tauri/icons/libmanor"));
    applyLibManorBranding(destRoot, resolvedIconsDir);
    if (resolvedChannel === "preview") {
      const shared = join(destRoot, "shared.js");
      const js = readFileSync(shared, "utf8");
      if (!js.includes('"vrclibman://import"')) throw new Error("拡張の起動先を確認できません。");
      writeFileSync(shared, js.replace('"vrclibman://import"', '"libmanor-preview://import"'));
    }
  }

  const staged = new Set(listFiles(destRoot));
  const missing = [];

  function requireFile(relPath, from) {
    const normalized = relPath.split(sep).join("/");
    if (!normalized || normalized.startsWith("/") || normalized.includes("..")) {
      missing.push(`${normalized} (from ${from})`);
      return;
    }
    if (!staged.has(normalized)) missing.push(`${normalized} (from ${from})`);
  }

  const manifestPath = join(destRoot, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const refs = [];
  for (const script of manifest.content_scripts ?? []) {
    pushStrings(script.js, "manifest.json content_scripts.js", refs);
    pushStrings(script.css, "manifest.json content_scripts.css", refs);
  }
  pushStrings(manifest.action?.default_popup, "manifest.json action.default_popup", refs);
  pushStrings(manifest.action?.default_icon, "manifest.json action.default_icon", refs);
  pushStrings(manifest.icons, "manifest.json icons", refs);
  pushStrings(manifest.background?.service_worker, "manifest.json background.service_worker", refs);
  pushStrings(manifest.background?.scripts, "manifest.json background.scripts", refs);
  pushStrings(manifest.options_page, "manifest.json options_page", refs);
  pushStrings(manifest.options_ui?.page, "manifest.json options_ui.page", refs);
  pushStrings(manifest.side_panel?.default_path, "manifest.json side_panel.default_path", refs);
  pushStrings(manifest.devtools_page, "manifest.json devtools_page", refs);
  pushStrings(manifest.sandbox?.pages, "manifest.json sandbox.pages", refs);
  pushStrings(manifest.chrome_url_overrides, "manifest.json chrome_url_overrides", refs);
  for (const group of manifest.web_accessible_resources ?? []) {
    pushStrings(group.resources, "manifest.json web_accessible_resources", refs);
  }

  function requireRef(ref) {
    if (ref.path.includes("*") || ref.path.includes("?")) {
      const pattern = globToRegExp(ref.path);
      if (![...staged].some((file) => pattern.test(file))) {
        missing.push(`${ref.path} (from ${ref.from})`);
      }
      return;
    }
    requireFile(ref.path, ref.from);
  }

  for (const ref of refs) requireRef(ref);

  const localUrl = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  for (const file of staged) {
    if (!file.endsWith(".html")) continue;
    const html = readFileSync(join(destRoot, file), "utf8");
    for (const match of html.matchAll(localUrl)) {
      const url = match[1].trim();
      if (!url || /^(?:[a-z]+:|\/\/|#|data:)/i.test(url)) continue;
      const clean = url.split(/[?#]/, 1)[0];
      const abs = resolve(destRoot, dirname(file), clean);
      const rel = relative(destRoot, abs).split(sep).join("/");
      requireFile(rel, file);
    }
  }

  if (!staged.has("manifest.json")) missing.push("manifest.json (extension root)");
  if (!staged.has("LICENSE")) missing.push("LICENSE (extension root)");

  if (missing.length > 0) {
    throw new Error(`extension zip is missing files:\n${missing.map((item) => `- ${item}`).join("\n")}`);
  }

  return { files: [...staged], channel: resolvedChannel, destRoot };
}

function parseArgs(argv) {
  const options = {
    source: "extension",
    dest: "",
    channel: process.env.LIBMANOR_CHANNEL || "legacy",
    iconsDir: undefined,
  };
  const take = (flag, index) => {
    const value = argv[index + 1];
    if (value === undefined || value === "") throw new Error(`missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--source") { options.source = take(flag, i); i += 1; }
    else if (flag === "--dest") { options.dest = take(flag, i); i += 1; }
    else if (flag === "--channel") { options.channel = take(flag, i); i += 1; }
    else if (flag === "--icons") { options.iconsDir = take(flag, i); i += 1; }
    else throw new Error(`unknown argument ${flag}`);
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = stageExtension(parseArgs(process.argv.slice(2)));
    console.log(result.files.join("\n"));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
