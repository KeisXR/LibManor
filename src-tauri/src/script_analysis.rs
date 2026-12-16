//! 購入物はコンパイルせず、C# の構文と同じメソッド内の API の組合せだけを調べる。
//! 呼出し順・到達性・通信先の信頼性までは判定しない。
mod recovery;
use crate::package_security::{Finding, is_unsafe_char};
use std::collections::{BTreeMap, HashMap};
use std::ops::ControlFlow;
use std::time::{Duration, Instant};
use tree_sitter::{Node, ParseOptions, Parser};

const MAX_FILES: usize = 2000;
const MAX_BYTES: usize = 32 << 20;
const MAX_FILE: usize = 1 << 20;
const MAX_NODES: usize = 180_000;
const MAX_EXAMPLES: usize = 20;

#[derive(Default)]
pub(crate) struct Analysis {
    pub(crate) findings: Vec<Finding>,
    pub(crate) partial: bool,
    pub(crate) high: bool,
    files: usize,
    bytes: usize,
    elapsed: Duration,
}

impl Analysis {
    pub(crate) fn add(
        &mut self,
        kind: &'static str,
        label: &'static str,
        path: &str,
        review: bool,
    ) {
        let i = self
            .findings
            .iter()
            .position(|f| f.kind == kind)
            .unwrap_or_else(|| {
                self.findings.push(Finding {
                    kind: kind.into(),
                    label: label.into(),
                    count: 0,
                    paths: Vec::new(),
                    review,
                });
                self.findings.len() - 1
            });
        let f = &mut self.findings[i];
        f.count += 1;
        f.review |= review;
        if f.paths.len() < MAX_EXAMPLES {
            let mut chars = path.chars().filter(|c| !is_unsafe_char(*c));
            let mut example: String = chars.by_ref().take(399).collect();
            if chars.next().is_some() {
                example.push('…');
            }
            if example.is_empty() {
                example.push_str("項目");
            }
            if !f.paths.contains(&example) {
                f.paths.push(example);
            }
        }
    }

    pub(crate) fn partial(&mut self, path: &str) {
        self.partial = true;
        self.add(
            "analysis_partial",
            "形式や解析上限により一部を確認できません",
            path,
            true,
        );
    }

    pub(crate) fn csharp(&mut self, path: &str, bytes: &[u8], stop: &dyn Fn() -> bool) {
        self.files += 1;
        self.bytes = self.bytes.saturating_add(bytes.len());
        if self.files > MAX_FILES
            || self.bytes > MAX_BYTES
            || bytes.len() > MAX_FILE
            || self.elapsed >= Duration::from_secs(12)
            || stop()
        {
            self.partial(path);
            return;
        }
        let start = Instant::now();
        let Some(source) = decode(bytes) else {
            self.partial(path);
            return;
        };
        let interrupted = || stop() || start.elapsed() > Duration::from_millis(750);
        let mut complete = false;
        let mut parser = Parser::new();
        if parser
            .set_language(&tree_sitter_c_sharp::LANGUAGE.into())
            .is_ok()
        {
            complete = recovery::inspect(&mut parser, &source, self, path, &interrupted);
        }
        if !complete {
            self.partial(path);
            if !stop() {
                fallback(self, path, &source);
            }
        }
        self.elapsed += start.elapsed();
    }
}

fn decode(bytes: &[u8]) -> Option<std::borrow::Cow<'_, str>> {
    use encoding_rs::{SHIFT_JIS, UTF_8, UTF_16BE, UTF_16LE};
    let (encoding, body) = if let Some(b) = bytes.strip_prefix(&[0xff, 0xfe]) {
        (UTF_16LE, b)
    } else if let Some(b) = bytes.strip_prefix(&[0xfe, 0xff]) {
        (UTF_16BE, b)
    } else if let Some(b) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
        (UTF_8, b)
    } else if std::str::from_utf8(bytes).is_ok() {
        (UTF_8, bytes)
    } else {
        (SHIFT_JIS, bytes)
    };
    let text = encoding.decode_without_bom_handling_and_without_replacement(body)?;
    (!text.contains('\0')).then_some(text)
}

// C# の識別子だけを正規化する。文字列リテラルやコメントは展開しない。
fn identifier(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.trim_start_matches('@').chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            let digits = match chars.next() {
                Some('u') => 4,
                Some('U') => 8,
                _ => return raw.to_owned(),
            };
            let hex: String = chars.by_ref().take(digits).collect();
            let Some(ch) = u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) else {
                return raw.to_owned();
            };
            out.push(ch);
        } else {
            out.push(c);
        }
    }
    out
}

type Rule = (&'static str, &'static str);
const RELOAD: Rule = ("editor_reload", "エディターの起動・再読み込み時");
const IMPORT: Rule = ("asset_callback", "アセット処理時");
const PLAY: Rule = ("enter_play", "Play モード移行時");
const BUILD: Rule = ("build_callback", "ビルド・アバター処理時");
const EDIT: Rule = ("edit_callback", "編集・選択・描画時");
const RUNTIME: Rule = ("runtime_init", "実行時の初期化");
const PROCESS: Rule = ("process_start", "外部プロセスの準備・起動に使う API");
const LOOKUP: Rule = (
    "assembly_lookup",
    "Unity プロジェクトのアセンブリを名前で参照",
);
const SHELL: Rule = ("external_open", "URL やファイルを別のアプリで開く処理");
const PACKAGE: Rule = ("package_import", "パッケージの追加・インポートに使う API");
const REFLECT: Rule = ("reflection", "型やメソッドの動的な参照・呼び出し");
const SETTINGS: Rule = ("settings_access", "設定やレジストリへのアクセス");
const RESPONSE: Rule = (
    "network_response",
    "通信の応答を受け取る API（接続先は未確認）",
);
const SECRET: Rule = ("protected_data", "保護データの復号に使う API");
const LOAD: Rule = ("code_load", "コードの動的読み込み");
const WRITE: Rule = ("file_change", "ファイルの書き込み・削除");
const READ: Rule = ("file_read", "ファイルや環境変数の読み取り");
const NET: Rule = (
    "network",
    "外部通信に使われる API（接続先は未確定の場合があります）",
);
const LOCAL: Rule = (
    "local_network",
    "通信先にループバックの記述（転送先は未確認）",
);
const NATIVE: Rule = ("native_call", "ネイティブ関数の呼び出し宣言");

fn trigger(name: &str, menu_check: bool) -> Option<Rule> {
    Some(match name.strip_suffix("Attribute").unwrap_or(name) {
        "InitializeOnLoad" | "InitializeOnLoadMethod" | "DidReloadScripts" => RELOAD,
        "OnOpenAsset"
        | "AssetPostprocessor"
        | "AssetModificationProcessor"
        | "ScriptedImporter" => IMPORT,
        "InitializeOnEnterPlayMode" => PLAY,
        "ExportsPlugin"
        | "Plugin"
        | "IPreprocessBuild"
        | "IPostprocessBuild"
        | "IPreprocessBuildWithReport"
        | "IPostprocessBuildWithReport"
        | "IProcessScene"
        | "IProcessSceneWithReport"
        | "PostProcessBuild"
        | "PostProcessScene"
        | "BuildPlayerProcessor"
        | "IPreprocessShaders" => BUILD,
        n if n.starts_with("IVRCSDK") && n.ends_with("Callback") => BUILD,
        "CustomPreview"
        | "SettingsProvider"
        | "Overlay"
        | "MaterialEditor"
        | "ExecuteAlways"
        | "ExecuteInEditMode"
        | "OnValidate"
        | "OnDrawGizmos"
        | "OnDrawGizmosSelected"
        | "ISerializationCallbackReceiver"
        | "ShaderGUI"
        | "CustomEditor"
        | "CustomPropertyDrawer" => EDIT,
        "MenuItem" if menu_check => EDIT,
        "RuntimeInitializeOnLoadMethod" => RUNTIME,
        _ => return None,
    })
}

fn behavior(owner: &str, member: &str) -> Option<Rule> {
    Some(match (owner, member) {
        ("Process", "Start")
        | ("Process" | "ProcessStartInfo", "new")
        | (_, "ShellExecute" | "ShellExecuteEx") => PROCESS,
        ("Application", "OpenURL") | ("EditorUtility", "OpenWithDefaultApp") => SHELL,
        ("AssetDatabase", "ImportPackage") | ("Client", "Add" | "AddAndRemove") => PACKAGE,
        ("Type", "GetType")
        | ("Activator", "CreateInstance")
        | ("Marshal", "GetDelegateForFunctionPointer")
        | (
            _,
            "GetMethod" | "GetMethods" | "GetConstructor" | "GetConstructors" | "GetField"
            | "GetProperty" | "InvokeMember" | "DynamicInvoke",
        ) => REFLECT,
        ("ProtectedData", "Unprotect") => SECRET,
        ("EditorPrefs" | "PlayerPrefs" | "Registry" | "RegistryKey", _)
        | (_, "OpenSubKey" | "CreateSubKey" | "DeleteSubKey") => SETTINGS,
        ("FileStream" | "StreamReader" | "FileInfo" | "DirectoryInfo", "new") => READ,
        ("StreamWriter", "new") | ("FileUtil", _) => WRITE,
        ("Assembly", "Load" | "LoadFrom" | "LoadFile" | "UnsafeLoadFrom")
        | ("AssemblyLoadContext", "LoadFromStream" | "LoadFromAssemblyPath")
        | ("NativeLibrary", "Load") => LOAD,
        (
            "File" | "Directory",
            "Delete" | "Copy" | "Move" | "Replace" | "OpenWrite" | "Create" | "CreateDirectory",
        ) => WRITE,
        ("File", m) if m.starts_with("WriteAll") || m.starts_with("AppendAll") => WRITE,
        ("File", m) if m.starts_with("Read") || m.starts_with("Open") => READ,
        (
            "Environment",
            "GetEnvironmentVariable"
            | "GetEnvironmentVariables"
            | "GetFolderPath"
            | "ExpandEnvironmentVariables",
        ) => READ,
        (
            "DownloadHandlerFile"
            | "UnityWebRequestTexture"
            | "UnityWebRequestMultimedia"
            | "UnityWebRequestAssetBundle"
            | "SmtpClient"
            | "Dns"
            | "UnityWebRequest"
            | "WebRequest"
            | "HttpWebRequest"
            | "HttpClient"
            | "WebClient"
            | "TcpClient"
            | "UdpClient"
            | "Socket"
            | "WebSocket"
            | "ClientWebSocket"
            | "WWW",
            _,
        ) => NET,
        (_, "GetResponse" | "GetResponseAsync" | "BeginGetResponse" | "EndGetResponse") => RESPONSE,
        (
            _,
            "GetAsync" | "SendAsync" | "PutAsync" | "DeleteAsync" | "PatchAsync" | "GetStreamAsync"
            | "GetHostEntry" | "GetHostAddresses",
        ) => NET,
        ("", "Send") => return None,
        (_, "Send") => NET,
        (
            _,
            "DownloadString" | "DownloadFile" | "DownloadData" | "UploadData" | "UploadString"
            | "SendWebRequest" | "GetStringAsync" | "GetByteArrayAsync" | "PostAsync"
            | "ConnectAsync",
        ) => NET,
        _ => return None,
    })
}

#[derive(Default)]
struct Scope {
    rules: BTreeMap<Rule, usize>,
    class: usize,
    parent: Option<usize>,
}

#[derive(Default)]
struct Scan {
    errors: Vec<(usize, usize)>,
    aliases: HashMap<String, String>,
    static_types: Vec<String>,
    incomplete: bool,
    scopes: BTreeMap<usize, Scope>,
    scriptable: std::collections::HashSet<usize>,
}

fn text<'a>(n: Node<'_>, s: &'a str) -> &'a str {
    s.get(n.byte_range()).unwrap_or_default()
}

// コメント・型引数・呼び出しの引数を名前に混ぜない。長いチェーンでも末尾の
// メンバーと直前の所有者だけを参照し、部分木の全文コピーを繰り返さない。
fn leaf(mut n: Node<'_>, s: &str) -> String {
    for _ in 0..8 {
        if n.kind() == "identifier" {
            return if n.byte_range().len() <= 512 {
                identifier(text(n, s))
            } else {
                String::new()
            };
        }
        if let Some(name) = n.child_by_field_name("name") {
            n = name;
        } else if matches!(
            n.kind(),
            "generic_name"
                | "nullable_type"
                | "alias_qualified_name"
                | "qualified_name"
                | "parenthesized_expression"
        ) {
            let mut c = n.walk();
            let mut children = n.named_children(&mut c).filter(|v| !v.is_extra());
            let next = if n.kind().ends_with("qualified_name") {
                children.last()
            } else {
                children.next()
            };
            let Some(inner) = next else {
                break;
            };
            n = inner;
        } else {
            break;
        }
    }
    String::new()
}

fn args(n: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut c = n.walk();
    let args: Vec<_> = n
        .named_children(&mut c)
        .filter(|v| !v.is_extra() && matches!(v.kind(), "argument" | "attribute_argument"))
        .take(3)
        .collect();
    args.into_iter()
}

fn last_child(n: Node<'_>) -> Option<Node<'_>> {
    let mut c = n.walk();
    n.named_children(&mut c).filter(|v| !v.is_extra()).last()
}

fn literal_argument<'a>(arg: Node<'_>, s: &'a str) -> Option<&'a str> {
    let v = last_child(arg)?;
    (v.kind() == "string_literal" && v.byte_range().len() <= 512).then(|| text(v, s))
}

fn local_prefix(raw: &str) -> bool {
    let Some(t) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return false;
    };
    if t.contains(['"', '\\']) || t.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((scheme, rest)) = t.split_once("://") else {
        return false;
    };
    if !matches!(scheme, "http" | "https" | "ws" | "wss") {
        return false;
    }
    let Some((authority, _)) = rest.split_once('/') else {
        return false;
    };
    let host =
        authority.split_once(':').map_or(
            authority,
            |(h, p)| if p.parse::<u16>().is_ok() { h } else { "" },
        );
    matches!(host, "127.0.0.1" | "localhost") || authority == "[::1]"
}

impl Scan {
    fn walk(
        &mut self,
        root: Node<'_>,
        s: &str,
        stop: &dyn Fn() -> bool,
        budget: &mut usize,
    ) -> bool {
        let mut cursor = root.walk();
        let mut depth = 0usize;
        let mut classes = vec![(0, 0)];
        let mut methods = vec![(0, 0)];
        let mut count = 0;
        let mut ok = true;
        loop {
            count += 1;
            if *budget == 0 || depth > 512 || count % 256 == 0 && stop() {
                // 構文エラーを同時に含む場合でも、上限超過を再解析で上書きしない。
                *budget = 0;
                return false;
            }
            *budget -= 1;
            let n = cursor.node();
            if (n.is_error() || n.is_missing()) && self.errors.len() < 64 {
                self.errors
                    .push((n.start_position().row, n.end_position().row));
            }
            ok &= !n.is_missing() && !n.is_error();
            let kind = n.kind();
            if matches!(
                kind,
                "class_declaration"
                    | "struct_declaration"
                    | "record_declaration"
                    | "interface_declaration"
            ) {
                // Tree-sitter のノード ID は割り当て順に依存する。走査順でスコープを
                // 識別し、再起動やキャッシュの有無で代表例と所見の順番を変えない。
                classes.push((depth, count));
                methods.push((depth, count));
            } else if matches!(
                kind,
                "lambda_expression" | "anonymous_method_expression" | "local_function_statement"
            ) {
                self.scopes.entry(count).or_default().parent = Some(methods.last().unwrap().1);
                methods.push((depth, count));
            } else if matches!(
                kind,
                "method_declaration"
                    | "constructor_declaration"
                    | "accessor_declaration"
                    | "destructor_declaration"
            ) {
                methods.push((depth, count));
            }
            let class = classes.last().unwrap().1;
            let method = methods.last().unwrap().1;
            self.visit(n, s, class, method);
            if cursor.goto_first_child() {
                depth += 1;
                continue;
            }
            loop {
                if depth == 0 {
                    return ok;
                }
                if methods.last().unwrap().0 == depth {
                    methods.pop();
                }
                if classes.last().unwrap().0 == depth {
                    classes.pop();
                }
                if cursor.goto_next_sibling() {
                    break;
                }
                if !cursor.goto_parent() {
                    return ok;
                }
                depth -= 1;
            }
        }
    }

    fn resolve(&self, name: &str) -> String {
        let name = identifier(name);
        self.aliases.get(&name).cloned().unwrap_or(name)
    }

    fn visit(&mut self, n: Node<'_>, s: &str, class: usize, method: usize) {
        let line = n.start_position().row + 1;
        let field = |key| {
            n.child_by_field_name(key)
                .map(|v| leaf(v, s))
                .unwrap_or_default()
        };
        let mut rule = None;
        match n.kind() {
            "identifier" if n.byte_range().len() > 512 => self.incomplete = true,
            "using_directive" => {
                let Some(target) = last_child(n) else {
                    return;
                };
                let name = leaf(target, s);
                let mut c = n.walk();
                if n.children(&mut c).any(|v| v.kind() == "static") {
                    if self.static_types.len() < 32 {
                        self.static_types.push(name);
                    } else {
                        self.incomplete = true;
                    }
                } else if let Some(alias) = n.child_by_field_name("name") {
                    let alias = leaf(alias, s);
                    if alias.is_empty()
                        || name.is_empty()
                        || self.aliases.insert(alias, name).is_some()
                    {
                        self.incomplete = true;
                    }
                }
            }
            "method_declaration" | "constructor_declaration" => {
                let name = field("name");
                let marked = |r| {
                    self.scopes
                        .get(&class)
                        .is_some_and(|v| v.rules.contains_key(&r))
                };
                let mut c = n.walk();
                let static_ctor = n.kind() == "constructor_declaration"
                    && n.named_children(&mut c)
                        .any(|v| v.kind() == "modifier" && text(v, s) == "static");
                rule = if static_ctor && marked(RELOAD) {
                    Some(RELOAD)
                } else if marked(IMPORT)
                    && (name.starts_with("OnPostprocess")
                        || name.starts_with("OnPreprocess")
                        || name.starts_with("OnWill")
                        || name == "OnImportAsset")
                {
                    Some(IMPORT)
                } else if marked(BUILD)
                    && (name.starts_with("On")
                        || matches!(name.as_str(), "Configure" | "Build" | "Run"))
                {
                    Some(BUILD)
                } else if matches!(
                    name.as_str(),
                    "OnValidate" | "OnDrawGizmos" | "OnDrawGizmosSelected"
                ) || (self.scriptable.contains(&class)
                    && matches!(name.as_str(), "Awake" | "OnEnable"))
                    || (marked(EDIT)
                        && matches!(
                            name.as_str(),
                            "OnInspectorGUI" | "CreateInspectorGUI" | "OnGUI" | "OnEnable"
                        ))
                {
                    Some(EDIT)
                } else {
                    None
                };
            }
            "attribute" => {
                let name = self.resolve(&field("name"));
                let mut c = n.walk();
                let menu = n
                    .named_children(&mut c)
                    .find(|v| v.kind() == "attribute_argument_list")
                    .is_some_and(|list| {
                        args(list).enumerate().any(|(i, a)| {
                            (i == 1
                                || a.child_by_field_name("name")
                                    .is_some_and(|v| leaf(v, s) == "isValidateFunction"))
                                && last_child(a).is_some_and(|v| text(v, s) == "true")
                        })
                    });
                rule = match name.trim_end_matches("Attribute") {
                    "DllImport" | "LibraryImport" => Some(NATIVE),
                    _ => trigger(&name, menu),
                };
            }
            "base_list" => {
                let mut c = n.walk();
                for base in n.named_children(&mut c).filter(|v| !v.is_extra()) {
                    let name = self.resolve(&leaf(base, s));
                    if name == "ScriptableObject" {
                        self.scriptable.insert(class);
                    }
                    if let Some(r) = trigger(&name, false) {
                        self.add(class, method, r, line);
                    }
                }
            }
            "implicit_object_creation_expression"
            | "object_creation_expression"
            | "invocation_expression" => {
                let (owner, member, unqualified) = match n.kind() {
                    "implicit_object_creation_expression" => {
                        let ty = n.parent().and_then(|p| match p.kind() {
                            "variable_declarator" => p.parent()?.child_by_field_name("type"),
                            "property_declaration" => p.child_by_field_name("type"),
                            "arrow_expression_clause" => {
                                let outer = p.parent()?;
                                outer
                                    .child_by_field_name("returns")
                                    .or_else(|| outer.child_by_field_name("type"))
                            }
                            _ => None,
                        });
                        let name = ty.map(|t| leaf(t, s)).unwrap_or_default();
                        if name.is_empty() {
                            self.incomplete = true;
                        }
                        (self.resolve(&name), "new".to_string(), false)
                    }
                    "object_creation_expression" => {
                        (self.resolve(&field("type")), "new".to_string(), false)
                    }
                    _ => {
                        let Some(func) = n.child_by_field_name("function") else {
                            self.incomplete = true;
                            return;
                        };
                        let owner = func
                            .child_by_field_name("expression")
                            .map(|v| leaf(v, s))
                            .unwrap_or_default();
                        let member = if func.kind() == "conditional_access_expression" {
                            last_child(func).map(|v| leaf(v, s)).unwrap_or_default()
                        } else {
                            leaf(func, s)
                        };
                        (
                            self.resolve(&owner),
                            member,
                            func.kind() == "identifier" || func.kind() == "generic_name",
                        )
                    }
                };
                rule = behavior(&owner, &member);
                if !unqualified && member == "Send" {
                    rule = Some(NET);
                }
                if unqualified {
                    for i in 0..self.static_types.len() {
                        if let Some(r) = behavior(&self.static_types[i], &member) {
                            self.add(class, method, r, line);
                        }
                    }
                }
                if let Some(list) = n.child_by_field_name("arguments") {
                    let mut params = args(list);
                    if let Some(first) = params.next() {
                        if owner == "Assembly"
                            && member == "Load"
                            && params.next().is_none()
                            && matches!(
                                literal_argument(first, s),
                                Some("\"Assembly-CSharp\"" | "\"Assembly-CSharp-Editor\"")
                            )
                        {
                            rule = Some(LOOKUP);
                        }
                        // 変数・別メソッド・クラス境界から通信先を推定しない。
                        if rule == Some(NET)
                            && matches!(
                                owner.as_str(),
                                "WebRequest" | "HttpWebRequest" | "UnityWebRequest"
                            )
                            && matches!(
                                member.as_str(),
                                "Create" | "Get" | "Post" | "Put" | "Delete" | "Head"
                            )
                        {
                            let direct = literal_argument(first, s).is_some_and(local_prefix);
                            let prefix = last_child(first).is_some_and(|expr| {
                                expr.kind() == "binary_expression"
                                    && expr
                                        .child_by_field_name("operator")
                                        .is_some_and(|op| op.kind() == "+")
                                    && expr.child_by_field_name("left").is_some_and(|v| {
                                        v.kind() == "string_literal" && local_prefix(text(v, s))
                                    })
                                    && expr
                                        .child_by_field_name("right")
                                        .is_some_and(|v| v.kind() == "identifier")
                            });
                            if direct || prefix {
                                rule = Some(LOCAL);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(r) = rule {
            self.add(class, method, r, line);
        }
    }

    fn add(&mut self, class: usize, method: usize, rule: Rule, line: usize) {
        let scope = self.scopes.entry(method).or_default();
        scope.class = class;
        scope.rules.entry(rule).or_insert(line);
    }

    fn report(
        self,
        out: &mut Analysis,
        path: &str,
        seen: &mut std::collections::HashSet<(&'static str, usize)>,
    ) {
        let mut groups = BTreeMap::<usize, (bool, bool, bool)>::new();
        let entry_point = |scope: &Scope| {
            [RELOAD, IMPORT, PLAY, BUILD, EDIT, RUNTIME]
                .iter()
                .any(|r| scope.rules.contains_key(r))
        };
        for (&id, scope) in &self.scopes {
            let has = |rule| scope.rules.contains_key(&rule);
            let mut entry = entry_point(scope);
            let mut parent = scope.parent;
            while let Some(outer) = parent.and_then(|p| self.scopes.get(&p)) {
                entry |= entry_point(outer);
                parent = outer.parent;
            }
            let privileged = has(PROCESS) || has(LOAD);
            let communication = has(NET) || has(RESPONSE);
            let behavior = privileged || communication || has(WRITE);
            let linked = (entry && privileged && (id != scope.class || has(RELOAD)))
                || (id != scope.class
                    && communication
                    && (privileged || has(READ) || has(SECRET) || has(SETTINGS)));
            let group = groups.entry(scope.class).or_default();
            group.0 |= entry;
            group.1 |= behavior;
            group.2 |= entry && behavior;
            for (&(kind, label), line) in &scope.rules {
                let review = (kind, label) != RUNTIME;
                if seen.insert((kind, *line)) {
                    out.add(kind, label, &format!("{path}（{line} 行目）"), review);
                }
            }
            if linked {
                out.high = true;
                let line = scope.rules.values().min().copied().unwrap_or_default();
                if seen.insert(("combined_behavior", line)) {
                    out.add(
                        "combined_behavior",
                        "初期化・コールバック内に起動や読み込みの処理、または同じ処理内に通信と読み取り・実行の API があります",
                        &format!("{path}（{line} 行目）"),
                        true,
                    );
                }
            }
        }
        if groups
            .values()
            .any(|&(entry, behavior, same)| entry && behavior && !same)
            && seen.insert(("class_coexistence", 0))
        {
            out.add(
                "class_coexistence",
                "同じ型に実行契機と別の処理があります（呼び出し関係は未確認）",
                path,
                true,
            );
        }
    }
}

// 解析が不完全なときだけ使う有限長の補助走査。断片だけでは high を付けない。
fn fallback(out: &mut Analysis, path: &str, source: &str) {
    let bytes = source.as_bytes();
    let mut i = 0;
    let mut previous = String::new();
    let mut rules = std::collections::BTreeSet::new();
    while i < bytes.len().min(64 << 10) {
        let c = bytes[i];
        if matches!(c, b'"' | b'\'')
            || bytes[i..].starts_with(b"//")
            || bytes[i..].starts_with(b"/*")
        {
            let verbatim = c == b'"' && (bytes[..i].ends_with(b"@") || bytes[..i].ends_with(b"@$"));
            let end: &[u8] = match c {
                b'"' => b"\"",
                b'\'' => b"'",
                _ if bytes[i + 1] == b'/' => b"\n",
                _ => b"*/",
            };
            i += if c == b'/' { 2 } else { 1 };
            while i < bytes.len().min(64 << 10) && !bytes[i..].starts_with(end) {
                i += if !verbatim && c != b'/' && bytes[i] == b'\\' {
                    2
                } else {
                    1
                };
            }
            i += end.len();
            if c != b'/' {
                previous.clear();
            }
        } else if c.is_ascii_alphanumeric() || matches!(c, b'@' | b'_' | b'\\') {
            let start = i;
            while i < bytes.len().min(64 << 10)
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'@' | b'_' | b'\\'))
            {
                i += 1
            }
            let name = identifier(&source[start..i]);
            if previous == "new"
                && let Some(r) = behavior(&name, "new")
            {
                rules.insert(r);
            }
            if let Some(rule) = trigger(&name, false).or_else(|| behavior(&previous, &name)) {
                rules.insert(rule);
            }
            previous = name;
        } else {
            if !c.is_ascii_whitespace() && c != b'.' {
                previous.clear();
            }
            i += 1;
        }
    }
    for (kind, label) in rules {
        if !out.findings.iter().any(|f| {
            f.kind == kind
                && f.paths.iter().any(|p| {
                    p == path
                        || p.strip_prefix(path)
                            .is_some_and(|tail| tail.starts_with('（'))
                })
        }) {
            out.add(kind, label, path, true);
        }
    }
}

#[cfg(test)]
mod regressions;

#[cfg(test)]
mod tests {
    use super::*;
    fn analyze(s: &str) -> Analysis {
        let mut a = Analysis::default();
        a.csharp("Assets/Example.cs", s.as_bytes(), &|| false);
        a
    }
    fn found(a: &Analysis, rule: Rule) -> bool {
        a.findings.iter().any(|f| f.kind == rule.0)
    }

    #[test]
    fn repeated_analysis_uses_source_order_for_examples() {
        let mut code = String::from("class T {\n");
        for i in 0..40 {
            code.push_str(&format!("void M{i}() {{ Process.Start(name); }}\n"));
        }
        code.push('}');
        let first = analyze(&code);
        let process = first.findings.iter().find(|f| f.kind == PROCESS.0).unwrap();
        assert_eq!(process.count, 40);
        for (i, path) in process.paths.iter().enumerate() {
            assert!(path.contains(&format!("（{} 行目）", i + 2)));
        }
        assert_eq!(analyze(&code).findings, first.findings);
    }

    #[test]
    fn bundled_extension_is_not_high_and_identifies_loopback() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("unity-package/app.vrclibman.unity/Editor");
        let mut bridge = false;
        for file in std::fs::read_dir(dir).unwrap() {
            let path = file.unwrap().path();
            if path.extension().is_none_or(|e| e != "cs") {
                continue;
            }
            let a = analyze(&std::fs::read_to_string(&path).unwrap());
            assert!(
                !a.high && !a.partial,
                "{:?} {:?}",
                path.file_name(),
                a.findings
            );
            if path.ends_with("Bridge.cs") {
                bridge = true;
                assert!(found(&a, LOCAL) && !found(&a, NET), "{:?}", a.findings);
            }
        }
        assert!(bridge)
    }

    #[test]
    fn ignores_comments_strings_and_ordinary_components() {
        let a = analyze(
            r#"class Dress : MonoBehaviour { string label = "Process.Start()"; /* File.Delete() */ void Update(){} }"#,
        );
        assert!(!a.partial && a.findings.is_empty());
        assert!(
            analyze("class T { [ModuleInitializer] static void Init(){} }")
                .findings
                .is_empty()
        );
    }

    #[test]
    fn conditional_branches_escaped_names_aliases_and_method_boundaries() {
        let a = analyze(
            r#"using P = global::System.Diagnostics.Process;
class T {
#if UNITY_EDITOR
 [InitializeOnLoadMethod] static void StartNow(){ @P.St\u0061rt("tool"); }
#else
 [RuntimeInitializeOnLoadMethod] static void R(){}
#endif
}"#,
        );
        assert!(
            !a.partial && found(&a, RELOAD) && found(&a, RUNTIME) && a.high,
            "{:?}",
            a.findings
        );
        let a =
            analyze("class T { [DidReloadScripts] static void A(){} void B(){Process.Start(x);} }");
        assert!(!a.high && a.findings.iter().any(|f| f.kind == "class_coexistence"));
        let a = analyze("class T { void A(){File.ReadAllText(x); UnityWebRequest.Post(url,x);} }");
        assert!(a.high);
        let a = analyze("class T { void A(){UnityWebRequest.Get(url);} }");
        assert!(!a.high && found(&a, NET));
    }

    #[test]
    fn trigger_categories_are_independent() {
        for (code, rule) in [
            ("class A : AssetPostprocessor {}", IMPORT),
            ("class A : IVRCSDKPreprocessAvatarCallback {}", BUILD),
            ("class A : Plugin<A> {}", BUILD),
            (
                "class A { [MenuItem(\"My/Test\",true)] bool Test()=>true; }",
                EDIT,
            ),
            ("class A { [InitializeOnEnterPlayMode] void E(){} }", PLAY),
            ("class A { void OnValidate(){} }", EDIT),
        ] {
            let a = analyze(code);
            assert!(found(&a, rule), "{code}: {:?}", a.findings);
        }
        assert!(!found(
            &analyze("class A { [MenuItem(\"My/Test\")] void M(){} }"),
            EDIT
        ));
    }

    #[test]
    fn changing_or_shadowing_a_loopback_value_is_not_local() {
        for code in [
            r#"class C { void Run(){WebRequest.Create("http://localhost/".Replace(a,b));} }"#,
            r#"class C { const string Url="http://localhost/"; void Run(string Url){WebRequest.Create(Url);} }"#,
            r#"class C { void Run(){Send("http://localhost/");} void Send(string url){url=Get(); WebRequest.Create(url);} }"#,
            r#"class C { void Run(){Send("http://localhost/");} public void Send(string url){WebRequest.Create(url);} }"#,
        ] {
            let a = analyze(code);
            assert!(found(&a, NET) && !found(&a, LOCAL), "{code}");
        }
    }

    #[test]
    fn bounded_fallback_encodings_and_cancellation() {
        let source = "class T { string t = \"日本語\"; }";
        let mut a = Analysis::default();
        let utf16 = std::iter::once(0xfeff)
            .chain(source.encode_utf16())
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>();
        a.csharp("a", &utf16, &|| false);
        a.csharp("b", &encoding_rs::SHIFT_JIS.encode(source).0, &|| false);
        assert!(!a.partial);
        for s in [
            "class T{ void A(){ Process.Start(x);",
            "a\0b",
            &"(".repeat(10000),
            &" ".repeat(MAX_FILE + 1),
        ] {
            assert!(analyze(s).partial);
        }
        a.csharp("c", b"class T {}", &|| true);
        assert!(a.partial);
    }
}
