//! ソース断片を文字列として解析するだけで、コンパイル・実行しない。
use super::*;

fn scan(code: &str) -> Analysis {
    let mut a = Analysis::default();
    a.csharp("Assets/Sample.cs", code.as_bytes(), &|| false);
    a
}

#[test]
fn sensitive_syntax_is_reported() {
    for (code, kind) in [
        (
            "class X {void F(){Process/*c*/.Start(x);}}",
            "process_start",
        ),
        (
            "[UnityEditor./*c*/InitializeOnLoad] class X{}",
            "editor_reload",
        ),
        (
            "class X : UnityEditor./*c*/AssetPostprocessor{}",
            "asset_callback",
        ),
        (
            r#"class X{[MenuItem("X",true/*c*/)] bool V()=>true;}"#,
            "edit_callback",
        ),
        (
            "using static System.Diagnostics.Process;class X{void F(){Start(x);}}",
            "process_start",
        ),
        (
            "class X{void F(){var p=new Process();p.Start();}}",
            "process_start",
        ),
        ("class X{ProcessStartInfo psi=new(arg);}", "process_start"),
        ("class X{HttpClient c=new();}", "network"),
        (
            "class X: ScriptableObject{ void OnEnable(){} }",
            "edit_callback",
        ),
        (
            "class X: ScriptableObject{ void Awake(){} }",
            "edit_callback",
        ),
        ("class X: MaterialEditor{}", "edit_callback"),
        ("[CustomPreview] class X{}", "edit_callback"),
        ("[Overlay] class X{}", "edit_callback"),
        ("class X{[SettingsProvider] void F(){} }", "edit_callback"),
        ("class X{[OnOpenAsset] void F(){} }", "asset_callback"),
    ] {
        let a = scan(code);
        assert!(
            a.findings.iter().any(|f| f.kind == kind && f.review),
            "{code} {:?}",
            a.findings
        );
    }
}

#[test]
fn sensitive_apis_require_confirmation() {
    for call in [
        "client.SendAsync(x)",
        "client.Send(x)",
        "client.GetAsync(x)",
        "client.DeleteAsync(x)",
        "client.PutAsync(x,y)",
        "new DownloadHandlerFile(x)",
        "UnityWebRequestTexture.GetTexture(x)",
        "UnityWebRequestMultimedia.GetAudioClip(x,y)",
        "UnityWebRequestAssetBundle.GetAssetBundle(x)",
        "req.GetResponse()",
        "req.GetResponseAsync()",
        "Dns.GetHostEntry(x)",
        "new SmtpClient()",
        "Application.OpenURL(x)",
        "EditorUtility.OpenWithDefaultApp(x)",
        "AssetDatabase.ImportPackage(p,false)",
        "UnityEditor.PackageManager.Client.Add(x)",
        "new FileStream(x,m)",
        "new StreamReader(x)",
        "new StreamWriter(x)",
        "new FileInfo(p)",
        "new DirectoryInfo(p)",
        "File.OpenRead(x)",
        "FileUtil.CopyFileOrDirectory(x,y)",
        "Environment.GetFolderPath(x)",
        "Environment.ExpandEnvironmentVariables(x)",
        "Registry.GetValue(x,y,z)",
        "RegistryKey.OpenBaseKey(x,y)",
        "ProtectedData.Unprotect(x,y,z)",
        "EditorPrefs.GetString(x)",
        "PlayerPrefs.GetString(x)",
        "Type.GetType(x)",
        "t.GetMethod(x)",
        "Activator.CreateInstance(t)",
        "Marshal.GetDelegateForFunctionPointer(x,t)",
    ] {
        let a = scan(&format!("class T{{void F(){{{call};}}}}"));
        assert!(
            !a.partial && a.findings.iter().any(|f| f.review),
            "{call} {:?}",
            a.findings
        );
    }
}

#[test]
fn privileged_combinations_are_high() {
    for code in [
        "[InitializeOnLoad] class X {static X(){Process.Start(x);}}",
        "class X: AssetPostprocessor {static void OnPostprocessAllAssets(){Assembly.Load(blob);}}",
        "class X: IVRCSDKPreprocessAvatarCallback {public bool OnPreprocessAvatar(){Process.Start(x);return true;}}",
        "class X{[InitializeOnLoadMethod]void F(){EditorApplication.delayCall+=()=>Process.Start(x);}}",
        "class X{[InitializeOnLoadMethod]void F(){void G(){Process.Start(x);}G();}}",
        "class X{void F(){var value=File.ReadAllText(path);client.PostAsync(url,data);}}",
        "class X{void F(){var data=ProtectedData.Unprotect(x,y,z);client.SendAsync(req);}}",
        "class X{void F(){client.GetAsync(url);Assembly.Load(data);}}",
    ] {
        assert!(scan(code).high, "{code}");
    }
    for arg in [r#""Assembly-CSharp""#, r#""Assembly-CSharp-Editor""#] {
        let a = scan(&format!(
            "class X{{[InitializeOnLoadMethod] void F(){{Assembly.Load({arg});}}}}"
        ));
        assert!(
            !a.high
                && a.findings
                    .iter()
                    .any(|f| f.kind == "assembly_lookup" && f.review)
        );
    }
    for call in [
        r#"LoadFrom("Assembly-CSharp")"#,
        "Load(name)",
        r#"Load("Assembly-CSharp", x)"#,
        "Load(bytes)",
    ] {
        assert!(
            scan(&format!("class X{{void F(){{Assembly.{call};}}}}"))
                .findings
                .iter()
                .any(|f| f.kind == "code_load")
        );
    }
}

#[test]
fn uncertain_receivers_never_infer_loopback() {
    for body in [
        r#"[Tooltip(" const ")] string Url="http://localhost/";void F(){Url=x;WebRequest.Create(Url);}"#,
        "void F(){foreach(var Url in urls)WebRequest.Create(Url);}",
        "void F(){Try(out var Url);WebRequest.Create(Url);}",
        "void F(){if(s is string Url)WebRequest.Create(Url);}",
        "void F(){try{}catch(E Url){WebRequest.Create(Url);}}",
        "class Child{string Url{get;set;} void F(){WebRequest.Create(Url);}}",
        r#"static void Get(string u){WebRequest.Create(u);}void F(){Get(Url);}class Child{void G(){Get(x);}}"#,
        r#"static void Get(string u){WebRequest.Create(u);}void F(){Get(Url);}"#,
    ] {
        let prefix = if body.starts_with('[') {
            ""
        } else {
            r#"const string Url="http://localhost/";"#
        };
        let a = scan(&format!("partial class C{{{prefix}{body}}}"));
        assert!(
            a.findings.iter().any(|f| f.kind == "network" && f.review)
                && !a.findings.iter().any(|f| f.kind == "local_network"),
            "{body}"
        );
    }
}

#[test]
fn fallback_preserves_each_source() {
    let mut a = Analysis::default();
    for p in ["A.cs", "B.cs"] {
        fallback(
            &mut a,
            p,
            r#"var s=@"abc\";new ProcessStartInfo(x); File/*c*/.ReadAllText(y);"#,
        );
    }
    for rule in [PROCESS, READ] {
        assert_eq!(
            a.findings.iter().find(|f| f.kind == rule.0).unwrap().paths,
            ["A.cs", "B.cs"]
        );
    }
}

#[test]
fn recover_only_when_all_branches_parse() {
    let long = "obj.Next()".to_owned() + &".Next()".repeat(200) + ".GetAsync(x);";
    for code in [
        &format!("class T{{void F(){{{long}}}}}"),
        "class T{void F(){var async=op;async.completed+=_=>client.GetAsync(async.url);}}",
        "class T{void F(){if (flag\n#if A\n && other\n#endif\n ) client.GetAsync(x);}}",
        "class T{void F(){\n#if A\nif(a)\n#else\nif(b)\n#endif\n client.GetAsync(x);}}",
    ] {
        let a = scan(code);
        assert!(
            !a.partial && a.findings.iter().any(|f| f.kind == "network"),
            "{code} {:?}",
            a.findings
        );
    }
    for code in [
        "class T{void F(){\n#if A\n if (\n#else\nif(true)\n#endif\n Call();}}",
        "class T{void F(){var async=op;async.completed+=;}}",
        "class T{/* #if A */ void F(}",
    ] {
        assert!(scan(code).partial);
    }
}

#[test]
fn retries_preserve_lines_and_refuse_excessive_or_broken_input() {
    let both = scan(
        "class T { void F(){\n#if A\nif(a) Process.Start(x);\n#else\nif(b) File.WriteAllBytes(x,y);\n#endif\n} }",
    );
    for (rule, row) in [(PROCESS, 3), (WRITE, 5)] {
        assert!(both.findings.iter().any(|f| {
            f.kind == rule.0
                && f.paths
                    .iter()
                    .any(|p| p.contains(&format!("（{row} 行目）")))
        }));
    }
    let mut many = "class T { void F(){\n#if A\nif(a)\n".to_string();
    for i in 0..12 {
        many.push_str(&format!("#elif A{i}\nif(b)\n"));
    }
    many.push_str("#endif\n Call();}}");
    assert!(scan(&many).partial);
    assert!(scan("class T{void F(){\n#if A\nif (x)\n#else\nif (\n#endif\n Call();}}").partial);
    let quoted = scan(
        "class T{string x=@\"\n#if A\nProcess.Start(x);\n#endif\n\";/* #if Z */void F(){var async=op;async.completed+=h;}}",
    );
    assert!(!quoted.partial && quoted.findings.is_empty());
}
