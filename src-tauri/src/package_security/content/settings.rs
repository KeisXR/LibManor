//! Unity が出力する .meta の設定、アセンブリ定義・参照、コンパイラ引数の確認。
//! 参照の解決はパッケージ内に限り、プロジェクトや外部のファイルを読まない。
use super::{Analysis, Guid, extension};
use crate::package_security::{ERR_DUPLICATE_ENTRY, parse_guid};
use serde::Deserialize;
use std::collections::HashMap;
use unicode_normalization::UnicodeNormalization;

#[derive(Default)]
pub(super) struct Meta {
    partial: bool,
    analyzer: bool,
    editor: bool,
    preload: bool,
}

fn scalar(text: &str) -> &str {
    text.trim().trim_matches(['"', '\''])
}

#[cfg(test)]
mod tests {
    use super::*;
    fn meta(body: &str) -> Meta {
        Meta::parse(
            [1; 16],
            format!("guid: {}\n{body}", "01".repeat(16)).as_bytes(),
        )
        .unwrap()
    }
    #[test]
    fn metadata_cannot_hide_editor_or_labels() {
        for first in ["{: Any}", r#"{"Editor": "Editor"}"#, "{Editor: Editor}"] {
            let m = meta(&format!(
                "PluginImporter:\n  platformData:\n  - first: {first}\n    second:\n      enabled: 1\n  other:\n    Editor:\n      enabled: 0\n"
            ));
            assert!(m.editor || m.partial, "{first}");
        }
        for body in [
            "labels: [\"#tag\", \"RoslynAnalyzer\"]",
            "labels: [\n  RoslynAnalyzer\n]",
            "labels:\n  - 'RoslynAnalyzer'",
        ] {
            let m = meta(body);
            assert!(m.analyzer || m.partial, "{body}");
        }
        assert!(meta("PluginImporter:\n  platformData:\n  - first:\n      Editor: Editor\n    second:\n      enabled: 1\n  other:\n    Editor:\n      enabled: 0").editor);
    }
    #[test]
    fn response_arguments_keep_quotes_and_nested_files() {
        let mut a = Analysis::default();
        response_file(
            "x.rsp",
            br#"-out:"a # b" /a:x.dll -define:X -addmodule:x -lib:y @other.txt"#,
            &mut a,
        );
        for k in [
            "rsp_analyzer",
            "rsp_define",
            "rsp_reference",
            "rsp_library",
            "rsp_nested",
        ] {
            assert!(a.findings.iter().any(|f| f.kind == k && f.review), "{k}");
        }
        assert!(a.partial);
    }
}

// YAML 全体を解釈しない。対象キーで解釈が曖昧な構文は未完了とする。
fn without_comment(line: &str) -> &str {
    let mut quote = None;
    let mut escaped = false;
    for (i, c) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match (quote, c) {
            (None, '#') if line[..i].ends_with(char::is_whitespace) || i == 0 => return &line[..i],
            (None, '"' | '\'') => quote = Some(c),
            (Some('"'), '\\') => escaped = true,
            (Some(q), v) if q == v => quote = None,
            _ => {}
        }
    }
    line
}

impl Meta {
    pub(super) fn incomplete() -> Self {
        Self {
            partial: true,
            ..Self::default()
        }
    }

    pub(super) fn parse(guid: Guid, bytes: &[u8]) -> Result<Self, String> {
        let Ok(text) = std::str::from_utf8(bytes) else {
            return Ok(Self::incomplete());
        };
        let mut flags = Self::default();
        let mut has_guid = false;
        let mut plugin = false;
        let mut labels = false;
        let mut editor = false;
        let mut any = false;
        let mut any_enabled = false;
        let mut editor_excluded = false;
        let mut editor_override = None;
        let mut platform_depth = None;
        let mut first_depth = None;
        let mut second_depth = None;
        let mut seen_platform = false;
        let mut labels_flow = false;
        for raw in text.trim_start_matches('\u{feff}').lines() {
            let line = without_comment(raw).trim_end();
            if line.is_empty() {
                continue;
            }
            let item = line.trim_start();
            let indent = line.len() - item.len();
            if labels_flow {
                flags.analyzer |= item.contains("RoslynAnalyzer");
                labels_flow = !item.ends_with(']');
                // 不正なリストの後のトップレベルキーを見落とさない。
                if indent > 0 || !item.contains(':') {
                    continue;
                }
            }
            if labels && let Some(label) = item.strip_prefix("- ") {
                flags.analyzer |= scalar(label) == "RoslynAnalyzer";
                flags.partial |= label.contains(['\\', '&', '*', '|', '>']);
                continue;
            }
            let Some((key, value)) = item.split_once(':') else {
                continue;
            };
            let key = scalar(key);
            let value = scalar(value);
            if line == item && !key.starts_with("- ") {
                plugin = key == "PluginImporter";
                platform_depth = None;
                labels = key == "labels";
                if labels {
                    let raw_value = item.split_once(':').unwrap().1.trim();
                    labels_flow = raw_value.starts_with('[') && !raw_value.ends_with(']');
                    flags.partial |= labels_flow
                        || raw_value.contains(['\\', '&', '*'])
                        || (!raw_value.is_empty() && !raw_value.starts_with('['));
                    flags.analyzer |= value
                        .trim_matches(['[', ']'])
                        .split(',')
                        .any(|s| scalar(s) == "RoslynAnalyzer");
                }
                if key == "guid" {
                    if has_guid || parse_guid(value.as_bytes()).is_some_and(|id| id != guid) {
                        return Err(ERR_DUPLICATE_ENTRY.into());
                    }
                    has_guid = true;
                    flags.partial |= parse_guid(value.as_bytes()).is_none();
                }
                if plugin && !value.is_empty() && value != "{}" {
                    flags.partial = true;
                }
                continue;
            }
            if !plugin {
                continue;
            }
            match key {
                "isPreloaded" => {
                    flags.preload |= matches!(value, "1" | "true");
                    flags.partial |= !matches!(value, "0" | "1" | "true" | "false");
                }
                "platformData" => {
                    flags.partial |= seen_platform || !matches!(value, "" | "{}" | "[]");
                    seen_platform = true;
                    platform_depth = Some(indent);
                    first_depth = None;
                    second_depth = None;
                }
                _ if platform_depth
                    .is_none_or(|d| indent < d || (indent == d && !key.starts_with("- "))) =>
                {
                    platform_depth = None;
                }
                "- first" | "first" => {
                    first_depth = Some(indent + if key.starts_with("- ") { 2 } else { 0 });
                    second_depth = None;
                    let inner = value.trim_start_matches('{').trim_end_matches('}').trim();
                    let (name, val) = inner.split_once(':').unwrap_or((inner, ""));
                    let name = if name.is_empty() {
                        scalar(val)
                    } else {
                        scalar(name)
                    };
                    editor = name == "Editor";
                    any = name == "Any";
                    flags.partial |= value.contains([',', '\\', '&', '*'])
                        || value.starts_with('{') != value.ends_with('}');
                }
                "second" => {
                    flags.partial |= first_depth != Some(indent) || !value.is_empty();
                    second_depth = Some(indent);
                }
                "Editor" | "Any" | ""
                    if second_depth.is_none() && first_depth.is_some_and(|d| indent > d) =>
                {
                    let platform = if key.is_empty() { value } else { key };
                    editor = platform == "Editor";
                    any = platform == "Any";
                }
                "enabled" => {
                    if second_depth.is_none_or(|d| indent != d + 2)
                        || !matches!(value, "0" | "1" | "true" | "false")
                    {
                        flags.partial = true;
                        continue;
                    }
                    let on = matches!(value, "1" | "true");
                    if editor {
                        flags.partial |= editor_override.is_some();
                        editor_override = Some(editor_override.unwrap_or(false) || on);
                    }
                    if any {
                        any_enabled |= on;
                    }
                }
                "Exclude Editor" if any && second_depth.is_some_and(|d| indent == d + 4) => {
                    editor_excluded = matches!(value, "1" | "true")
                }
                _ => {}
            }
        }
        flags.partial |= !has_guid || text.contains('\0');
        flags.editor = editor_override.unwrap_or(any_enabled && !editor_excluded);
        Ok(flags)
    }

    pub(super) fn report(&self, path: &str, analysis: &mut Analysis) {
        if self.partial {
            analysis.partial(path);
        }
        if self.analyzer {
            analysis.add(
                "roslyn_analyzer",
                "コンパイル時に動作する RoslynAnalyzer ラベル",
                path,
                true,
            );
        }
        if self.editor {
            analysis.add("plugin_editor", "Editor で有効なプラグイン設定", path, true);
        }
        if self.preload {
            analysis.add("plugin_preload", "プラグインの事前読み込み設定", path, true);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Definition {
    name: String,
    #[serde(default)]
    include_platforms: Vec<String>,
    #[serde(default)]
    exclude_platforms: Vec<String>,
    #[serde(default)]
    define_constraints: Vec<String>,
    #[serde(default)]
    allow_unsafe_code: bool,
    #[serde(default)]
    precompiled_references: Vec<String>,
}

#[derive(Deserialize)]
struct Reference {
    reference: String,
}

#[derive(Clone, Copy)]
struct Options {
    editor: bool,
    unsafe_code: bool,
    precompiled: bool,
}

impl Options {
    fn report(self, path: &str, analysis: &mut Analysis) {
        if self.editor {
            analysis.add(
                "assembly_editor",
                "Editor で動作し得るアセンブリの定義・所属",
                path,
                true,
            );
        }
        if self.unsafe_code {
            analysis.add(
                "assembly_unsafe",
                "アセンブリで unsafe コードを許可",
                path,
                true,
            );
        }
        if self.precompiled {
            analysis.add(
                "assembly_precompiled",
                "コンパイル済みライブラリの参照指定",
                path,
                true,
            );
        }
    }
}

enum Scope {
    Local(Guid),
    Reference(String),
    Unknown,
}

#[derive(Default)]
pub(super) struct Assemblies {
    definitions: HashMap<Guid, Options>,
    names: HashMap<String, Option<Guid>>,
    directories: HashMap<String, Scope>,
    scripts: Vec<String>,
    configs: Vec<(String, String)>,
}

fn directory(path: &str) -> String {
    path.rsplit_once('/')
        .map_or("", |(dir, _)| dir)
        .split('/')
        .map(|s| {
            s.trim_end_matches([' ', '.'])
                .nfc()
                .collect::<String>()
                .to_lowercase()
        })
        .collect::<Vec<_>>()
        .join("/")
}

impl Assemblies {
    pub(super) fn script(&mut self, path: &str) {
        self.scripts.push(path.into());
    }

    pub(super) fn config(&mut self, guid: Guid, path: &str, bytes: &[u8], analysis: &mut Analysis) {
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        let scope = if extension(path) == "asmdef" {
            match serde_json::from_slice::<Definition>(bytes) {
                Ok(def) if !def.name.trim().is_empty() => {
                    let includes_editor = |platforms: &[String]| {
                        platforms
                            .iter()
                            .any(|v| v.trim().eq_ignore_ascii_case("Editor"))
                    };
                    if !def.include_platforms.is_empty() && !def.exclude_platforms.is_empty() {
                        analysis.partial(path);
                    }
                    let options = Options {
                        editor: includes_editor(&def.include_platforms)
                            || (def.include_platforms.is_empty()
                                && !includes_editor(&def.exclude_platforms))
                            || def
                                .define_constraints
                                .iter()
                                .any(|c| c.contains("UNITY_EDITOR")),
                        unsafe_code: def.allow_unsafe_code,
                        precompiled: !def.precompiled_references.is_empty(),
                    };
                    self.definitions.insert(guid, options);
                    self.names
                        .entry(def.name)
                        .and_modify(|id| {
                            *id = None;
                            analysis.partial(path);
                        })
                        .or_insert(Some(guid));
                    Scope::Local(guid)
                }
                _ => Scope::Unknown,
            }
        } else {
            match serde_json::from_slice::<Reference>(bytes) {
                Ok(r) if !r.reference.trim().is_empty() => Scope::Reference(r.reference),
                _ => Scope::Unknown,
            }
        };
        if matches!(scope, Scope::Unknown) {
            analysis.partial(path);
        }
        let dir = directory(path);
        self.configs.push((dir.clone(), path.into()));
        if self.directories.insert(dir.clone(), scope).is_some() {
            self.directories.insert(dir, Scope::Unknown);
            analysis.partial(path);
        }
    }

    fn options(&self, scope: &Scope) -> Option<Options> {
        let guid = match scope {
            Scope::Local(guid) => *guid,
            Scope::Reference(name) => match name.strip_prefix("GUID:") {
                Some(hex) => parse_guid(hex.as_bytes())?,
                None => (*self.names.get(name)?)?,
            },
            Scope::Unknown => return None,
        };
        self.definitions.get(&guid).copied()
    }

    pub(super) fn finish(self, analysis: &mut Analysis) {
        if self.directories.is_empty() {
            return;
        }
        // 階層が深いときも親パスを繰り返しハッシュしない。ディレクトリの
        // 末尾に / を付けて辞書順で走査し、現在の祖先だけを保持する。
        let key = |dir: &str| {
            if dir.is_empty() {
                String::new()
            } else {
                format!("{dir}/")
            }
        };
        let mut dirs: Vec<_> = self
            .directories
            .iter()
            .map(|(dir, scope)| (key(dir), scope))
            .collect();
        dirs.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let mut scripts: Vec<_> = self
            .scripts
            .iter()
            .map(|path| (key(&directory(path)), path))
            .collect();
        scripts.sort_unstable();
        let mut dirs = dirs.into_iter().peekable();
        let mut ancestors: Vec<(String, &Scope)> = Vec::new();
        let mut used = std::collections::HashSet::new();
        for (dir, path) in scripts {
            while let Some((parent, scope)) = dirs.next_if(|(name, _)| name <= &dir) {
                while ancestors
                    .last()
                    .is_some_and(|(name, _)| !parent.starts_with(name))
                {
                    ancestors.pop();
                }
                ancestors.push((parent, scope));
            }
            while ancestors
                .last()
                .is_some_and(|(name, _)| !dir.starts_with(name))
            {
                ancestors.pop();
            }
            let Some((parent, scope)) = ancestors.last() else {
                continue;
            };
            used.insert(parent.clone());
            let Some(options) = self.options(scope) else {
                analysis.add(
                    "assembly_unresolved",
                    "同梱された定義だけでは所属アセンブリを確認できません",
                    path,
                    true,
                );
                analysis.partial(path);
                continue;
            };
            options.report(path, analysis);
        }
        // 設定単体でも既存プロジェクトにあるスクリプトの所属・コンパイル条件を変更し得る。
        for (dir, path) in &self.configs {
            if used.contains(&key(dir)) {
                continue;
            }
            analysis.add(
                "assembly_settings",
                "同梱スクリプト以外にも影響し得るアセンブリ設定",
                path,
                true,
            );
            if let Some(opts) = self.directories.get(dir).and_then(|s| self.options(s)) {
                opts.report(path, analysis);
            } else {
                analysis.partial(path);
            }
        }
    }
}

pub(super) fn response_file(path: &str, bytes: &[u8], analysis: &mut Analysis) {
    let Ok(text) = std::str::from_utf8(bytes) else {
        analysis.partial(path);
        return;
    };
    if text.contains('\0') {
        analysis.partial(path);
        return;
    }
    let mut kinds = std::collections::BTreeSet::new();
    for line in text.trim_start_matches('\u{feff}').lines() {
        let mut arg = String::new();
        let mut quoted = false;
        let mut slash = false;
        for ch in line.chars().chain([' ']) {
            if ch == '#' && arg.is_empty() && !quoted {
                break;
            }
            if ch == '"' && !slash {
                quoted = !quoted;
            } else if ch.is_whitespace() && !quoted {
                if arg.starts_with('@') {
                    kinds.insert(("rsp_nested", "別の応答ファイルを参照（参照先は未確認）"));
                } else if let Some(option) = arg.strip_prefix(['-', '/']) {
                    let option = option
                        .split(':')
                        .next()
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    if let Some(rule) = match option.as_str() {
                        "a" | "analyzer" => {
                            Some(("rsp_analyzer", "コンパイラに解析ツールの追加を指定"))
                        }
                        "r" | "reference" | "addmodule" => Some((
                            "rsp_reference",
                            "コンパイラにライブラリ・モジュール参照を指定",
                        )),
                        "unsafe" | "unsafe+" => {
                            Some(("rsp_unsafe", "コンパイラに unsafe コードの許可を指定"))
                        }
                        "lib" => Some(("rsp_library", "参照検索先の追加")),
                        "d" | "define" => Some(("rsp_define", "条件付きコンパイルのシンボル指定")),
                        _ => None,
                    } {
                        kinds.insert(rule);
                    }
                }
                arg.clear();
            } else {
                arg.push(ch);
            }
            slash = ch == '\\' && !slash;
        }
        if quoted {
            analysis.partial(path);
        }
    }
    for (kind, label) in kinds {
        if kind == "rsp_nested" {
            analysis.partial(path);
        }
        analysis.add(kind, label, path, true);
    }
}
