pub fn safe_filename(value: &str) -> Option<String> {
    let name = value.trim();
    if name.is_empty() || name.chars().count() > 180 {
        return None;
    }
    if name == "." || name == ".." {
        return None;
    }
    if name.chars().any(|ch| {
        matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || ch.is_control()
    }) {
        return None;
    }
    // Checked on every system: a library or remote folder may be copied to Windows later.
    // Windows drops a trailing dot, so `a.zip.` would be saved as another name.
    if name.ends_with('.') || windows_device_name(name) {
        return None;
    }
    Some(name.to_string())
}

/// `CON`, `NUL`, `COM1` and the like name a device on Windows, with any extension
/// (`nul.zip`) and with spaces before it (`con .txt`).
fn windows_device_name(name: &str) -> bool {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let rest = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"));
    matches!(
        rest,
        Some("0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
    )
}

/// バリエーション名を整える。名前はデータベースと画面にだけ使い、パスには組み込まない
/// （保存先は商品IDとファイル名だけで決まる）。BOOTH の版名には「通常版 / Normal」や
/// 「PC/Quest」のように `/` を含むものがあるので通す。`\`・制御文字・`..` の区切りは拒む。
pub fn clean_variation(value: &str) -> Option<String> {
    let name = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 80 {
        return None;
    }
    if name
        .chars()
        .any(|ch| matches!(ch, '\\' | '\0') || ch.is_control())
    {
        return None;
    }
    if name.split('/').any(|segment| segment.trim() == "..") {
        return None;
    }
    Some(name)
}

pub fn filename_is_number(name: &str) -> bool {
    let name = name.trim();
    (4..=12).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_digit())
}

/// BOOTH で配られるアセットの拡張子。パッケージに加え、音声・画像・3D を単体で配る商品がある
/// （無料の環境音の mp3 が弾かれ、受け取ったのに失敗になっていた）。
/// HTML・プログラム・説明書の PDF は入れない。拡張の `companion.js`・`download-route.js` と見本も同じ並び。
pub const ASSET_EXTENSIONS: &[&str] = &[
    "unitypackage",
    "zip",
    "rar",
    "7z",
    "vrm",
    "fbx",
    "blend",
    "obj",
    "exr",
    "hdr",
    "mp4",
    "mp3",
    "wav",
    "ogg",
    "flac",
    "m4a",
    "aac",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "psd",
    "clip",
];

pub const NOT_AN_ASSET_MESSAGE: &str = "ライブラリへ移せるのは、zip・unitypackage・画像などアセットのファイルだけです。このファイルはダウンロードフォルダに残しました";

pub fn is_packaged_asset(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ASSET_EXTENSIONS.iter().any(|ext| {
        let suffix = format!(".{ext}");
        match lower.strip_suffix(&suffix) {
            Some(stem) => !stem.is_empty() && !stem.ends_with(' ') && !stem.ends_with('.'),
            None => false,
        }
    })
}
