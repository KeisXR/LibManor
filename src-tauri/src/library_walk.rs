//! 拡張の「すべて読み込む」と同じページの進み方。
//! ライブラリ、ギフト、無料ダウンロードを `?page=` で 1 ページずつ読む。
//! 既定は通常（1,000ms）、高速は 750ms。ファイルは取りに行かない。

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use url::Url;

/// Default pacing for new installs and unknown or invalid stored values.
pub const PAGE_DELAY_MS: u64 = 1000;
pub const PAGE_DELAY: Duration = Duration::from_millis(PAGE_DELAY_MS);
/// Fast pacing option (750ms).
pub const FAST_PAGE_DELAY_MS: u64 = 750;
pub const FAST_PAGE_DELAY: Duration = Duration::from_millis(FAST_PAGE_DELAY_MS);
/// Public item JSON is slower than a library page. Never faster than a few seconds.
pub const DETAIL_DELAY_MS: u64 = 3000;
pub const DETAIL_DELAY: Duration = Duration::from_millis(DETAIL_DELAY_MS);

pub fn detail_pause(page_delay: Duration) -> Duration {
    page_delay.max(DETAIL_DELAY)
}

/// 公開情報の確認の進み具合。1 件ごとに `pause` 以上あけるので、残りの件数から終わるまでの目安を添える。
pub fn detail_progress_line(current: u32, total: u32, pause: Duration) -> String {
    let left = total.saturating_sub(current);
    if left == 0 {
        return format!("商品情報を確認中 {current}/{total}");
    }
    let seconds = pause.as_secs_f64() * f64::from(left);
    format!(
        "商品情報を確認中 {current}/{total}（{}）",
        remaining_label(seconds)
    )
}

/// 残り時間の目安。分の単位で切り上げ、1 時間を超えたら時間と分にする。
fn remaining_label(seconds: f64) -> String {
    if seconds < 60.0 {
        return "残り1分未満".into();
    }
    let minutes = (seconds / 60.0).ceil() as u64;
    match (minutes / 60, minutes % 60) {
        (0, minutes) => format!("残り約{minutes}分"),
        (hours, 0) => format!("残り約{hours}時間"),
        (hours, minutes) => format!("残り約{hours}時間{minutes}分"),
    }
}

pub fn allowed_page_delay_ms(value: u64) -> bool {
    matches!(value, PAGE_DELAY_MS | FAST_PAGE_DELAY_MS)
}

pub fn normalize_page_delay_ms(value: u64) -> u64 {
    if allowed_page_delay_ms(value) {
        value
    } else {
        PAGE_DELAY_MS
    }
}
const MAX_PAGE: u32 = 200;

/// 1 つの区分で 200 ページを超えて、読み残しが出たときの知らせ。
pub const TRUNCATED_NOTICE: &str = "ライブラリが 200 ページを超えていたため、201 ページ目以降の商品は読み込めていません。読み込めた分だけを追加・更新し、ライブラリに無くなった商品の判定はしていません";

pub const LIBRARY_PAGE: &str = "https://accounts.booth.pm/library";
pub const GIFT_PAGE: &str = "https://accounts.booth.pm/library/gifts";
pub const FREE_PAGE: &str = "https://accounts.booth.pm/library/free_downloads";

const OUTSIDE_LIBRARY_MESSAGE: &str =
    "ライブラリ、ギフト、無料ダウンロード以外のページへは移動しません";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WalkSection {
    Library,
    Gifts,
    Free,
}

pub const WALK_SECTIONS: [WalkSection; 3] =
    [WalkSection::Library, WalkSection::Gifts, WalkSection::Free];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WalkStop {
    Finished,
    Cancelled,
    Login,
    AgeGate,
    Failed,
}

#[derive(Clone, Debug)]
pub struct PageSnapshot {
    pub href: String,
    pub products: Vec<Value>,
    pub last_page: u32,
    /// ページ送りが 200 ページを超えていた（拡張の `libraryLastPageInfo` の `truncated`）。
    pub truncated: bool,
}

#[derive(Clone, Debug)]
pub struct PlannedPage {
    pub url: Url,
    pub pause: bool,
    pub section: WalkSection,
    pub page: u32,
    pub last_page: u32,
}

#[derive(Clone, Debug)]
pub struct CollectedWalk {
    pub products: Vec<Value>,
    pub pages: u32,
    pub files: u32,
    pub named_files: u32,
    pub unnamed_files: u32,
    pub stop: WalkStop,
    pub error: String,
    /// 200 ページの上限で読み残しがある。最後まで読めたことにはしない。
    pub truncated: bool,
    pub stopped_early: bool,
    pub incomplete_gap: bool,
    /// True only when a full (non-incremental) walk finished all sections without unexpected
    /// gaps, URL/page mismatches, malformed items, or pagination cap truncation (> MAX_PAGE).
    pub authoritative_complete: bool,
}

impl CollectedWalk {
    pub fn product_count(&self) -> u32 {
        self.products.len() as u32
    }
}

pub fn section_label(section: WalkSection) -> &'static str {
    match section {
        WalkSection::Library => "ライブラリ",
        WalkSection::Gifts => "ギフト",
        WalkSection::Free => "無料ダウンロード",
    }
}

pub fn progress_line(
    section: WalkSection,
    page: u32,
    last_page: u32,
    products: u32,
    _files: u32,
    _named_files: u32,
    _unnamed_files: u32,
) -> String {
    format!(
        "{} {page}/{last_page} ページ（商品 {products} 件）",
        section_label(section)
    )
}

pub fn final_counts_line(
    products: u32,
    files: u32,
    _named_files: u32,
    _unnamed_files: u32,
) -> String {
    format!("商品 {products} 件、ファイル {files} 件")
}

/// 拡張の `libraryPageUrl` と同じく `page` だけを付ける。
/// 年齢確認やログイン、ライブラリ・ギフト・無料ダウンロード以外は拒否する。結果に商品名は入らない。
pub fn library_page_url(href: &str, page: u32) -> Result<String, String> {
    if !(1..=MAX_PAGE).contains(&page) {
        return Err("ページ番号が範囲外です".into());
    }
    let url = Url::parse(href).map_err(|_| "ページのURLを読めません".to_string())?;
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or("").to_ascii_lowercase();
    if is_age_gate(&path, &query) {
        return Err("このURLへは移動しません".into());
    }
    if !is_library_host(&url) {
        return Err(OUTSIDE_LIBRARY_MESSAGE.into());
    }
    if walk_block_reason(href).is_some() {
        return Err("このURLへは移動しません".into());
    }
    let Some(section) = section_from_library_path(url.path()) else {
        return Err(OUTSIDE_LIBRARY_MESSAGE.into());
    };
    Ok(library_walk_url(section, page)?.to_string())
}

pub fn library_walk_url(section: WalkSection, page: u32) -> Result<Url, String> {
    if !(1..=MAX_PAGE).contains(&page) {
        return Err("ページ番号が範囲外です".into());
    }
    let base = match section {
        WalkSection::Library => LIBRARY_PAGE,
        WalkSection::Gifts => GIFT_PAGE,
        WalkSection::Free => FREE_PAGE,
    };
    let url = Url::parse(&format!("{base}?page={page}")).map_err(|err| err.to_string())?;
    if walk_block_reason(url.as_str()).is_some() {
        return Err("このURLへは移動しません".into());
    }
    Ok(url)
}

/// 取り込みを止めるページ。年齢確認を先に見る。ライブラリ、ギフト、無料ダウンロード以外はログイン切れとして止める。
pub fn walk_block_reason(href: &str) -> Option<WalkStop> {
    let url = Url::parse(href).ok()?;
    let path = url.path().to_ascii_lowercase();
    let query = url.query().unwrap_or("").to_ascii_lowercase();
    if is_age_gate(&path, &query) {
        return Some(WalkStop::AgeGate);
    }
    if url.scheme() != "https" {
        return Some(WalkStop::Login);
    }
    if !is_library_host(&url) || is_login_path(&path) || !is_library_section_path(&path) {
        return Some(WalkStop::Login);
    }
    None
}

/// `about:blank` のように、まだ移動先が決まっていない URL では止めない。
pub fn settled_stop(href: &str) -> Option<WalkStop> {
    let url = Url::parse(href).ok()?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    walk_block_reason(href)
}

pub fn same_library_page(landed: &str, target: &Url) -> bool {
    let Ok(url) = Url::parse(landed) else {
        return false;
    };
    if !is_library_host(&url) {
        return false;
    }
    if url.path().trim_end_matches('/') != target.path().trim_end_matches('/') {
        return false;
    }
    page_number(&url) == page_number(target)
}

fn page_number(url: &Url) -> u32 {
    url.query_pairs()
        .find(|(key, _)| key == "page")
        .and_then(|(_, value)| value.parse::<u32>().ok())
        .filter(|page| (1..=MAX_PAGE).contains(page))
        .unwrap_or(1)
}

fn landed_page_number(url: &Url) -> Option<u32> {
    match url.query_pairs().find(|(key, _)| key == "page") {
        None => Some(1),
        Some((_, value)) => value.parse::<u32>().ok().filter(|&page| page >= 1),
    }
}

/// ライブラリ、ギフト、無料ダウンロードのホストは `accounts.booth.pm` だけ。出品者のサブドメイン
/// （`*.booth.pm`）や、ユーザー名・ポート付きの URL はライブラリとして扱わない。
pub(crate) fn is_library_host(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(LIBRARY_HOST)
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}

pub const LIBRARY_HOST: &str = "accounts.booth.pm";

fn is_login_path(path: &str) -> bool {
    path.contains("sign_in") || path.contains("signin") || path.contains("/login")
}

fn section_from_library_path(path: &str) -> Option<WalkSection> {
    match path.trim_end_matches('/') {
        "/library" => Some(WalkSection::Library),
        "/library/gifts" => Some(WalkSection::Gifts),
        "/library/free_downloads" => Some(WalkSection::Free),
        _ => None,
    }
}

fn is_library_section_path(path: &str) -> bool {
    section_from_library_path(path).is_some()
}

pub(crate) fn is_age_gate(path: &str, query: &str) -> bool {
    let haystack = format!("{path}?{query}");
    if ["age_verification", "age-verification", "age_check"]
        .iter()
        .any(|token| haystack.contains(token))
    {
        return true;
    }
    // `r18` / `r-18` は区切り文字に挟まれたときだけ年齢確認とみなす
    // （`hair18` や `ver18`、`r180` のような英数字の一部は対象外）。
    ["r18", "r-18"]
        .iter()
        .any(|token| contains_delimited(&haystack, token))
}

/// `token` が前後とも英数字以外（または端）に挟まれて現れるか。
fn contains_delimited(haystack: &str, token: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut start = 0;
    while let Some(offset) = haystack[start..].find(token) {
        let at = start + offset;
        let end = at + token.len();
        let before_ok = at == 0 || !bytes[at - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = at + 1;
    }
    false
}

/// 番号だけ、空、downloadable id と同じ名前は「名前なし」。
pub fn file_has_name(filename: &str, downloadable_id: &str) -> bool {
    let name = filename.trim();
    if name.is_empty() {
        return false;
    }
    let id = downloadable_id.trim();
    if !id.is_empty() && name == id {
        return false;
    }
    let bytes = name.as_bytes();
    !((4..=12).contains(&bytes.len()) && bytes.iter().all(|byte| byte.is_ascii_digit()))
}

fn count_files(product: &Value) -> (u32, u32, u32) {
    let Some(downloads) = product.get("downloads").and_then(|value| value.as_array()) else {
        return (0, 0, 0);
    };
    let mut files = 0;
    let mut named = 0;
    let mut unnamed = 0;
    for download in downloads {
        let filename = download
            .get("filename")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let id = download
            .get("downloadableId")
            .or_else(|| download.get("downloadable_id"))
            .and_then(|value| value.as_str())
            .unwrap_or("");
        files += 1;
        if file_has_name(filename, id) {
            named += 1;
        } else {
            unnamed += 1;
        }
    }
    (files, named, unnamed)
}

/// 空の値（`null`、空文字、空の配列）。後から来た同じ商品で埋めてよい。
fn is_blank(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.trim().is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    }
}

/// 配列の要素が同じものか。ダウンロードはファイル番号、バリエーションは名前で見る。
fn same_entry(a: &Value, b: &Value, key: &str) -> bool {
    let id = |value: &Value| {
        value
            .get(key)
            .and_then(|item| match item {
                Value::String(text) => Some(text.trim().to_string()),
                Value::Number(number) => Some(number.to_string()),
                _ => None,
            })
            .filter(|text| !text.is_empty())
    };
    match (id(a), id(b)) {
        (Some(left), Some(right)) => left == right,
        _ => a == b,
    }
}

fn merge_entries(existing: &mut Value, incoming: &Value, key: &str) {
    let Some(more) = incoming.as_array() else {
        return;
    };
    if !existing.is_array() {
        *existing = Value::Array(Vec::new());
    }
    let Some(list) = existing.as_array_mut() else {
        return;
    };
    for item in more {
        if !list.iter().any(|known| same_entry(known, item, key)) {
            list.push(item.clone());
        }
    }
}

fn merge_variations(existing: &mut Value, incoming: &Value) {
    let Some(more) = incoming.as_array() else {
        return;
    };
    if !existing.is_array() {
        *existing = Value::Array(Vec::new());
    }
    let Some(list) = existing.as_array_mut() else {
        return;
    };
    for item in more {
        if let Some(known) = list
            .iter_mut()
            .find(|known| same_entry(known, item, "name"))
        {
            if item.get("owned").and_then(Value::as_bool) == Some(true)
                && let Some(object) = known.as_object_mut()
            {
                object.insert("owned".to_string(), Value::Bool(true));
            }
        } else {
            list.push(item.clone());
        }
    }
}

/// 別のページ（または別の区分）にもう一度出た同じ商品を、先に読んだ側へまとめる。
/// バリエーションとファイルは足し合わせ、先に読んだ側に無い情報だけを埋める。
/// もらったギフトの印は先に読んだ側を残す（購入ライブラリにも出る商品は印を付けない）。
/// R-18 の印はいずれかに付いていれば保ち、説明・カテゴリ・タグは残さない。
fn merge_product(existing: &mut Value, incoming: &Value) {
    let (Some(target), Some(source)) = (existing.as_object_mut(), incoming.as_object()) else {
        return;
    };
    let adult = target.get("isAdult").and_then(Value::as_bool) == Some(true)
        || source.get("isAdult").and_then(Value::as_bool) == Some(true);
    for (key, value) in source {
        match key.as_str() {
            "receivedGift" => {}
            // 同じ取り込みで表示が食い違ったときは、明示された「非公開」を優先する。
            "unpublished" if value.as_bool() == Some(true) => {
                target.insert(key.clone(), Value::Bool(true));
            }
            "isAdult" => {
                if adult {
                    target.insert(key.clone(), Value::Bool(true));
                } else if target.get(key).is_none_or(is_blank) && !is_blank(value) {
                    target.insert(key.clone(), value.clone());
                }
            }
            "isFree" => {
                let existing_free = target.get(key).and_then(Value::as_bool);
                let incoming_free = value.as_bool();
                if existing_free != Some(false)
                    && (existing_free.is_none() || incoming_free == Some(false))
                    && !is_blank(value)
                {
                    target.insert(key.clone(), value.clone());
                }
            }
            "variations" => {
                merge_variations(target.entry(key.clone()).or_insert(Value::Null), value)
            }
            "downloads" => merge_entries(
                target.entry(key.clone()).or_insert(Value::Null),
                value,
                "downloadableId",
            ),
            _ => {
                let missing = target.get(key).is_none_or(is_blank);
                if missing && !is_blank(value) {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
    }
    if adult {
        target.insert("isAdult".to_string(), Value::Bool(true));
        target.insert(
            "descriptionSnippet".to_string(),
            Value::String(String::new()),
        );
        target.remove("category");
        target.remove("tags");
    }
}

fn booth_id_of(product: &Value) -> String {
    match product.get("boothId").or_else(|| product.get("booth_id")) {
        Some(Value::String(id)) => id.trim().to_string(),
        Some(Value::Number(number)) => number
            .as_u64()
            .map(|number| number.to_string())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// 差分クロールで配布ファイルの一致判定に使う識別キー。
/// `downloadable_id` を優先し、無ければ `filename` を使う。どちらも空なら `None`。
pub fn download_identity_key_parts(
    downloadable_id: Option<&str>,
    filename: &str,
) -> Option<String> {
    if let Some(id) = downloadable_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(format!("id:{id}"));
    }
    let name = filename.trim();
    if !name.is_empty() {
        return Some(format!("name:{name}"));
    }
    None
}

fn download_identity_key(download: &Value) -> Option<String> {
    let id = download
        .get("downloadableId")
        .or_else(|| download.get("downloadable_id"))
        .and_then(|value| value.as_str());
    let filename = download
        .get("filename")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    download_identity_key_parts(id, filename)
}

/// 登録済み商品であり、かつページ上の配布ファイルがすべて既知のものなら差分クロールを打ち切る。
/// 同じ商品の別バリエーションを買い足したときは新しいファイルが含まれるため false になり、取り込む。
pub fn should_stop_on_known(product: &Value, known: &HashMap<String, HashSet<String>>) -> bool {
    let id = booth_id_of(product);
    if id.is_empty() {
        return false;
    }
    let Some(known_files) = known.get(&id) else {
        return false;
    };
    let Some(downloads) = product.get("downloads").and_then(|value| value.as_array()) else {
        return true;
    };
    downloads
        .iter()
        .filter_map(download_identity_key)
        .all(|key| known_files.contains(&key))
}

pub struct WalkMachine {
    section_index: usize,
    page: u32,
    last_page: u32,
    products: Vec<Value>,
    /// 商品 ID から `products` の位置。2 回目以降はその位置の商品にまとめる。
    seen: HashMap<String, usize>,
    known: Option<HashMap<String, HashSet<String>>>,
    stopped_early: bool,
    incomplete_gap: bool,
    pages: u32,
    files: u32,
    named_files: u32,
    unnamed_files: u32,
    stop: Option<WalkStop>,
    error: String,
    truncated: bool,
}

impl WalkMachine {
    pub fn new() -> Self {
        Self::with_known(None)
    }

    pub fn new_incremental(known: HashMap<String, HashSet<String>>) -> Self {
        Self::with_known(Some(known))
    }

    fn with_known(known: Option<HashMap<String, HashSet<String>>>) -> Self {
        Self {
            section_index: 0,
            page: 1,
            last_page: 1,
            products: Vec::new(),
            seen: HashMap::new(),
            known,
            stopped_early: false,
            incomplete_gap: false,
            pages: 0,
            files: 0,
            named_files: 0,
            unnamed_files: 0,
            stop: None,
            error: String::new(),
            truncated: false,
        }
    }

    pub fn plan(&mut self) -> Option<PlannedPage> {
        if self.stop.is_some() {
            return None;
        }
        if self.section_index >= WALK_SECTIONS.len() {
            self.stop = Some(WalkStop::Finished);
            return None;
        }
        let section = WALK_SECTIONS[self.section_index];
        let url = match library_walk_url(section, self.page) {
            Ok(url) => url,
            Err(_) => {
                self.stop = Some(WalkStop::AgeGate);
                return None;
            }
        };
        if let Some(reason) = walk_block_reason(url.as_str()) {
            self.stop = Some(reason);
            return None;
        }
        Some(PlannedPage {
            url,
            pause: self.pages > 0,
            section,
            page: self.page,
            last_page: self.last_page.max(1),
        })
    }

    pub fn progress_line_for(&self, planned: &PlannedPage) -> String {
        progress_line(
            planned.section,
            planned.page,
            planned.last_page,
            self.products.len() as u32,
            self.files,
            self.named_files,
            self.unnamed_files,
        )
    }

    pub fn accept(&mut self, snapshot: PageSnapshot) {
        if let Some(reason) = walk_block_reason(&snapshot.href) {
            self.stop = Some(reason);
            return;
        }
        let Some(&expected_section) = WALK_SECTIONS.get(self.section_index) else {
            return;
        };
        let landed_matches = Url::parse(&snapshot.href).ok().is_some_and(|url| {
            section_from_library_path(url.path()) == Some(expected_section)
                && landed_page_number(&url) == Some(self.page)
        });
        if !landed_matches {
            self.incomplete_gap = true;
            self.advance_section();
            return;
        }
        let incoming = snapshot.products;
        if self.page == 1 && incoming.is_empty() && snapshot.last_page >= 2 {
            self.incomplete_gap = true;
        }
        if self.page >= 2 && incoming.is_empty() {
            // An empty page 2+ after page 1 advertised more pages signals a possible read gap,
            // so do not treat this walk as safe for authoritative full replacement.
            self.incomplete_gap = true;
            self.advance_section();
            return;
        }
        // 差分クロールでは既知の商品に当たってもページの残りは読み切り、既知の商品より
        // 後ろに新しい商品が無かったページでだけこの一覧を打ち切る。「購入したファイルを
        // 読み込む」などで個別に登録した商品が、同時に買った未登録の商品より上に並ぶこと
        // があるため、最初の既知で止めると下の新着を取りこぼす。
        let mut saw_known = false;
        let mut new_after_known = false;
        for product in incoming {
            if let Some(ref known) = self.known
                && should_stop_on_known(&product, known)
            {
                saw_known = true;
                continue;
            }
            if saw_known {
                new_after_known = true;
            }
            let id = booth_id_of(&product);
            if id.is_empty() {
                self.incomplete_gap = true;
                continue;
            }
            if let Some(&at) = self.seen.get(&id) {
                let existing = &mut self.products[at];
                let before = count_files(existing);
                merge_product(existing, &product);
                let after = count_files(existing);
                self.files = self.files - before.0 + after.0;
                self.named_files = self.named_files - before.1 + after.1;
                self.unnamed_files = self.unnamed_files - before.2 + after.2;
                continue;
            }
            let (files, named, unnamed) = count_files(&product);
            self.files += files;
            self.named_files += named;
            self.unnamed_files += unnamed;
            self.seen.insert(id, self.products.len());
            self.products.push(product);
        }
        self.pages += 1;
        if saw_known && !new_after_known {
            self.stopped_early = true;
            self.advance_section();
            return;
        }
        if snapshot.truncated || snapshot.last_page > MAX_PAGE {
            self.truncated = true;
            self.incomplete_gap = true;
        }
        // 2 ページ目以降でページ送りが伸びたときも追う（読んでいる間に増えた分）。
        let clamped_last = snapshot.last_page.clamp(1, MAX_PAGE);
        if self.page == 1 {
            self.last_page = clamped_last;
        } else {
            self.last_page = self.last_page.max(clamped_last);
        }
        if self.page >= self.last_page {
            self.advance_section();
        } else {
            self.page += 1;
        }
    }

    pub fn cancel(&mut self) {
        self.stop_for(WalkStop::Cancelled);
    }

    pub fn stop_for(&mut self, reason: WalkStop) {
        if self.stop.is_none() {
            self.stop = Some(reason);
        }
    }

    pub fn fail(&mut self, message: impl Into<String>) {
        self.error = message.into();
        if self.stop.is_none() {
            self.stop = Some(WalkStop::Failed);
        }
    }

    pub fn stopped(&self) -> bool {
        self.stop.is_some()
    }

    pub fn collected(&self) -> CollectedWalk {
        CollectedWalk {
            products: self.products.clone(),
            pages: self.pages,
            files: self.files,
            named_files: self.named_files,
            unnamed_files: self.unnamed_files,
            stop: self.stop.clone().unwrap_or(WalkStop::Finished),
            error: self.error.clone(),
            truncated: self.truncated,
            stopped_early: self.stopped_early,
            incomplete_gap: self.incomplete_gap,
            authoritative_complete: self.known.is_none()
                && !self.stopped_early
                && !self.truncated
                && !self.incomplete_gap
                && self.stop == Some(WalkStop::Finished),
        }
    }

    fn advance_section(&mut self) {
        self.section_index += 1;
        self.page = 1;
        self.last_page = 1;
    }
}

pub fn drive_library_walk<R, S, P>(
    read: R,
    sleep_between: S,
    on_progress: P,
    cancel: &AtomicBool,
) -> CollectedWalk
where
    R: FnMut(&Url) -> Result<PageSnapshot, String>,
    S: FnMut(Duration),
    P: FnMut(&str),
{
    drive_library_walk_with_delay(PAGE_DELAY_MS, read, sleep_between, on_progress, cancel)
}

pub fn drive_library_walk_with_delay<R, S, P>(
    delay_ms: u64,
    mut read: R,
    mut sleep_between: S,
    mut on_progress: P,
    cancel: &AtomicBool,
) -> CollectedWalk
where
    R: FnMut(&Url) -> Result<PageSnapshot, String>,
    S: FnMut(Duration),
    P: FnMut(&str),
{
    let page_delay = Duration::from_millis(normalize_page_delay_ms(delay_ms));
    let mut machine = WalkMachine::new();
    loop {
        if cancel.load(Ordering::SeqCst) {
            machine.cancel();
            break;
        }
        let Some(planned) = machine.plan() else {
            break;
        };
        let line = machine.progress_line_for(&planned);
        on_progress(&line);
        if planned.pause {
            if cancel.load(Ordering::SeqCst) {
                machine.cancel();
                break;
            }
            sleep_between(page_delay);
            if cancel.load(Ordering::SeqCst) {
                machine.cancel();
                break;
            }
        }
        if let Some(reason) = walk_block_reason(planned.url.as_str()) {
            machine.stop_for(reason);
            break;
        }
        match read(&planned.url) {
            Ok(snapshot) => machine.accept(snapshot),
            Err(err) => {
                machine.fail(err);
                break;
            }
        }
        if machine.stopped() {
            break;
        }
    }
    machine.collected()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn snapshot(href: &str, products: Value, last_page: u32) -> PageSnapshot {
        PageSnapshot {
            href: href.to_string(),
            products: products.as_array().cloned().unwrap_or_default(),
            last_page,
            truncated: false,
        }
    }

    fn sample_product() -> Value {
        serde_json::json!({
            "boothId": "424242",
            "title": "サンプル商品",
            "downloads": [
                {"filename": "sample_body.unitypackage", "downloadableId": "2336025", "variation": ""},
                {"filename": "2336028", "downloadableId": "2336028", "variation": ""}
            ]
        })
    }

    #[test]
    fn page_urls_match_the_extension_and_reject_age_gates() {
        assert!(allowed_page_delay_ms(1000));
        assert!(allowed_page_delay_ms(750));
        assert!(!allowed_page_delay_ms(500));
        assert!(!allowed_page_delay_ms(250));
        assert!(!allowed_page_delay_ms(100));
        assert_eq!(normalize_page_delay_ms(1000), 1000);
        assert_eq!(normalize_page_delay_ms(750), 750);
        assert_eq!(normalize_page_delay_ms(500), 1000);
        assert_eq!(normalize_page_delay_ms(250), 1000);
        assert_eq!(normalize_page_delay_ms(1), 1000);
        assert_eq!(PAGE_DELAY_MS, 1000);
        assert_eq!(FAST_PAGE_DELAY_MS, 750);
        assert_eq!(detail_pause(PAGE_DELAY), DETAIL_DELAY);
        assert_eq!(detail_pause(FAST_PAGE_DELAY), DETAIL_DELAY);
        assert_eq!(detail_pause(Duration::from_millis(750)), DETAIL_DELAY);
        assert_eq!(
            detail_progress_line(1, 4, DETAIL_DELAY),
            "商品情報を確認中 1/4（残り1分未満）"
        );
        assert_eq!(
            detail_progress_line(4, 4, DETAIL_DELAY),
            "商品情報を確認中 4/4"
        );
        assert_eq!(
            detail_progress_line(1, 101, DETAIL_DELAY),
            "商品情報を確認中 1/101（残り約5分）"
        );
        assert_eq!(
            detail_progress_line(0, 1200, DETAIL_DELAY),
            "商品情報を確認中 0/1200（残り約1時間）"
        );
        assert_eq!(
            detail_progress_line(0, 1300, DETAIL_DELAY),
            "商品情報を確認中 0/1300（残り約1時間5分）"
        );
        assert!(!detail_progress_line(1, 4, DETAIL_DELAY).contains('?'));
        assert_eq!(PAGE_DELAY, Duration::from_millis(1000));
        assert_eq!(
            library_page_url("https://accounts.booth.pm/library?page=4", 1).unwrap(),
            "https://accounts.booth.pm/library?page=1"
        );
        assert_eq!(
            library_page_url(LIBRARY_PAGE, 2).unwrap(),
            "https://accounts.booth.pm/library?page=2"
        );
        assert_eq!(
            library_page_url("https://accounts.booth.pm/library/gifts", 3).unwrap(),
            "https://accounts.booth.pm/library/gifts?page=3"
        );
        assert_eq!(
            library_page_url("https://accounts.booth.pm/library/free_downloads?page=4", 2).unwrap(),
            "https://accounts.booth.pm/library/free_downloads?page=2"
        );
        assert_eq!(
            WALK_SECTIONS,
            [WalkSection::Library, WalkSection::Gifts, WalkSection::Free]
        );
        assert_eq!(section_label(WalkSection::Free), "無料ダウンロード");
        assert_eq!(
            library_walk_url(WalkSection::Free, 1).unwrap().as_str(),
            "https://accounts.booth.pm/library/free_downloads?page=1"
        );
        for page in [1_u32, 2, 12] {
            for section in WALK_SECTIONS {
                let url = library_walk_url(section, page).unwrap();
                assert!(
                    url.as_str()
                        .starts_with("https://accounts.booth.pm/library")
                );
                assert_eq!(url.query(), Some(format!("page={page}").as_str()));
                assert!(!url.as_str().contains("サンプル"));
                assert!(!url.as_str().contains("sample_body"));
                assert!(walk_block_reason(url.as_str()).is_none());
            }
        }
        assert!(library_page_url("https://accounts.booth.pm/library?r18=1", 1).is_err());
        assert!(library_page_url("https://accounts.booth.pm/age_verification", 1).is_err());
        assert!(
            library_page_url("https://accounts.booth.pm/library/gifts?age_check=1", 2).is_err()
        );
        assert!(library_page_url("https://accounts.pixiv.net/login", 1).is_err());
        assert!(library_page_url("https://accounts.booth.pm/users/sign_in", 1).is_err());
        assert!(library_page_url("https://booth.pm/ja/items/424242", 1).is_err());
        assert!(library_page_url("https://accounts.booth.pm/library/orders", 1).is_err());
        let outside = library_page_url("https://booth.pm/library", 1).unwrap_err();
        assert!(outside.contains("無料ダウンロード"));
        assert!(!outside.contains("ライブラリとギフト以外"));
        assert!(
            library_page_url("https://accounts.booth.pm/library/free_downloads?r18=1", 1).is_err()
        );
        assert!(library_walk_url(WalkSection::Library, 0).is_err());
        assert!(library_walk_url(WalkSection::Gifts, 201).is_err());
        assert!(library_walk_url(WalkSection::Free, 0).is_err());
        assert!(
            walk_block_reason("https://accounts.booth.pm/library/free_downloads?page=3").is_none()
        );
        assert_eq!(
            walk_block_reason("https://accounts.booth.pm/library/orders"),
            Some(WalkStop::Login)
        );
        assert_eq!(
            walk_block_reason("https://accounts.booth.pm/age_verification?next=/library"),
            Some(WalkStop::AgeGate)
        );
        assert_eq!(
            walk_block_reason("https://accounts.pixiv.net/login?return_to=secret"),
            Some(WalkStop::Login)
        );
        assert_eq!(
            walk_block_reason("https://accounts.booth.pm/users/sign_in"),
            Some(WalkStop::Login)
        );
        assert!(settled_stop("about:blank").is_none());
        assert_eq!(
            settled_stop("https://accounts.booth.pm/library?r18=1"),
            Some(WalkStop::AgeGate)
        );
        let page2 = library_walk_url(WalkSection::Library, 2).unwrap();
        assert!(same_library_page(
            "https://accounts.booth.pm/library?page=2",
            &page2
        ));
        assert!(!same_library_page(
            "https://accounts.booth.pm/library",
            &page2
        ));
        let page1 = library_walk_url(WalkSection::Library, 1).unwrap();
        assert!(same_library_page(
            "https://accounts.booth.pm/library",
            &page1
        ));
        let gift = library_walk_url(WalkSection::Gifts, 1).unwrap();
        assert!(!same_library_page(
            "https://accounts.booth.pm/library?page=1",
            &gift
        ));
        let free = library_walk_url(WalkSection::Free, 1).unwrap();
        assert!(same_library_page(
            "https://accounts.booth.pm/library/free_downloads",
            &free
        ));
        assert!(!same_library_page(
            "https://accounts.booth.pm/library/gifts?page=1",
            &free
        ));
    }

    /// 出品者のサブドメインは同じ `/library` のパスでもライブラリではない。
    #[test]
    fn only_accounts_booth_pm_is_the_library_host() {
        let page1 = library_walk_url(WalkSection::Library, 1).unwrap();
        for outside in [
            "https://seller.booth.pm/library",
            "https://booth.pm/library",
            "https://accounts.booth.pm.example.test/library",
            "https://user@accounts.booth.pm/library",
            "https://accounts.booth.pm:8443/library",
            "http://accounts.booth.pm/library",
        ] {
            assert_eq!(
                walk_block_reason(outside),
                Some(WalkStop::Login),
                "{outside}"
            );
            assert!(!same_library_page(outside, &page1), "{outside}");
            assert!(library_page_url(outside, 1).is_err(), "{outside}");
        }
        assert!(walk_block_reason("https://accounts.booth.pm/library").is_none());
        assert!(same_library_page(
            "https://accounts.booth.pm/library/",
            &page1
        ));
    }

    #[test]
    fn walk_reads_library_then_gifts_then_free_downloads() {
        let cancel = AtomicBool::new(false);
        let mut opened = Vec::new();
        let mut lines = Vec::new();
        let collected = drive_library_walk(
            |url| {
                opened.push(url.to_string());
                let href = url.as_str().split('?').next().unwrap_or("");
                let id = match opened.len() {
                    1 => "424242",
                    2 => "515151",
                    _ => "616161",
                };
                Ok(snapshot(
                    href,
                    serde_json::json!([{
                        "boothId": id,
                        "title": "ダミー商品",
                        "downloads": []
                    }]),
                    1,
                ))
            },
            |_| {},
            |line| lines.push(line.to_string()),
            &cancel,
        );
        assert_eq!(
            opened,
            vec![
                "https://accounts.booth.pm/library?page=1".to_string(),
                "https://accounts.booth.pm/library/gifts?page=1".to_string(),
                "https://accounts.booth.pm/library/free_downloads?page=1".to_string(),
            ]
        );
        assert_eq!(collected.stop, WalkStop::Finished);
        assert_eq!(collected.pages, 3);
        assert_eq!(collected.product_count(), 3);
        assert!(lines.iter().any(|line| line.starts_with("ライブラリ ")));
        assert!(lines.iter().any(|line| line.starts_with("ギフト ")));
        assert!(
            lines
                .iter()
                .any(|line| line.starts_with("無料ダウンロード "))
        );
        assert!(lines.iter().all(|line| !line.contains('?')));
        assert!(lines.iter().all(|line| !line.contains("ダミー商品")));
    }

    #[test]
    fn delay_matches_the_extension_without_sleeping_it() {
        let cancel = AtomicBool::new(false);
        let mut delays = Vec::new();
        let reads = AtomicUsize::new(0);
        let collected = drive_library_walk(
            |_| {
                let n = reads.fetch_add(1, Ordering::SeqCst);
                let href = match n {
                    0 => LIBRARY_PAGE,
                    1 => GIFT_PAGE,
                    _ => FREE_PAGE,
                };
                Ok(snapshot(href, serde_json::json!([]), 1))
            },
            |delay| delays.push(delay),
            |_| {},
            &cancel,
        );
        assert_eq!(reads.load(Ordering::SeqCst), 3);
        assert_eq!(delays, vec![PAGE_DELAY, PAGE_DELAY]);
        assert_eq!(delays[0].as_millis(), 1000);
        assert_eq!(collected.stop, WalkStop::Finished);
        assert_eq!(collected.pages, 3);
    }

    #[test]
    fn cancel_during_the_pause_does_not_open_the_next_page() {
        let cancel = AtomicBool::new(false);
        let mut opened = Vec::new();
        let collected = drive_library_walk(
            |url| {
                opened.push(url.to_string());
                Ok(snapshot(
                    LIBRARY_PAGE,
                    serde_json::json!([sample_product()]),
                    4,
                ))
            },
            |_| cancel.store(true, Ordering::SeqCst),
            |_| {},
            &cancel,
        );
        assert_eq!(
            opened,
            vec!["https://accounts.booth.pm/library?page=1".to_string()]
        );
        assert_eq!(collected.stop, WalkStop::Cancelled);
        assert_eq!(collected.product_count(), 1);
        assert!(opened.iter().all(|url| !url.contains("/gifts")));
        assert!(opened.iter().all(|url| !url.contains("free_downloads")));
        assert!(opened.iter().all(|url| walk_block_reason(url).is_none()));
    }

    #[test]
    fn an_age_gate_or_login_page_stops_the_walk_before_later_pages() {
        for landed in [
            "https://accounts.booth.pm/age_verification",
            "https://accounts.pixiv.net/login",
            "https://accounts.booth.pm/users/sign_in",
        ] {
            let cancel = AtomicBool::new(false);
            let mut opened = Vec::new();
            let expected = if landed.contains("age_") {
                WalkStop::AgeGate
            } else {
                WalkStop::Login
            };
            let collected = drive_library_walk(
                |url| {
                    opened.push(url.to_string());
                    if opened.len() == 1 {
                        Ok(snapshot(
                            LIBRARY_PAGE,
                            serde_json::json!([sample_product()]),
                            3,
                        ))
                    } else {
                        Ok(snapshot(landed, serde_json::json!([]), 1))
                    }
                },
                |_| {},
                |line| {
                    assert!(!line.contains('?'));
                    assert!(!line.contains("サンプル商品"));
                    assert!(!line.contains("sample_body"));
                },
                &cancel,
            );
            assert_eq!(collected.stop, expected, "{landed}");
            assert_eq!(
                opened,
                vec![
                    "https://accounts.booth.pm/library?page=1".to_string(),
                    "https://accounts.booth.pm/library?page=2".to_string(),
                ],
                "{landed}"
            );
            assert!(opened.iter().all(|url| walk_block_reason(url).is_none()));
            assert!(collected.products.iter().all(|product| {
                product.get("title").and_then(|value| value.as_str()) == Some("サンプル商品")
            }));
        }
    }

    #[test]
    fn fixture_html_matches_extract_js_and_counts_named_files() {
        let html = r#"<!doctype html><body>
          <div class="mb-16 bg-white">
            <div class="gap-8 border-b pb-16">
              <a href="https://booth.pm/ja/items/424242">
                <img class="l-library-item-thumbnail" alt="" src="https://booth.pximg.net/c/72x72/a.jpg" />
              </a>
              <div>
                <a class="text-text-default" href="https://booth.pm/items/424242">サンプル商品</a>
              </div>
            </div>
            <div class="mt-16">
              <div class="flex items-center justify-between">
                <div>
                  <div>通常</div>
                  <div class="flex min-w-0">
                    <div class="truncate"><span>sample_body</span></div>
                    <div class="shrink-0">.unitypackage</div>
                  </div>
                </div>
                <a href="https://booth.pm/downloadables/2336025">ダウンロード</a>
              </div>
              <div class="flex items-center justify-between">
                <a href="https://booth.pm/downloadables/2336028">ダウンロード</a>
              </div>
            </div>
          </div>
          <a href="?page=3">3</a>
        </body>"#;
        let parsed = extract_fixture(html, LIBRARY_PAGE);
        let products = parsed
            .get("products")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap();
        assert_eq!(products.len(), 1);
        let downloads = products[0]
            .get("downloads")
            .and_then(|value| value.as_array())
            .unwrap();
        assert_eq!(downloads.len(), 2);
        let named = downloads
            .iter()
            .filter(|row| {
                file_has_name(
                    row.get("filename")
                        .and_then(|value| value.as_str())
                        .unwrap_or(""),
                    row.get("downloadableId")
                        .and_then(|value| value.as_str())
                        .unwrap_or(""),
                )
            })
            .count();
        let unnamed = downloads.len() - named;
        assert_eq!(named, 1);
        assert_eq!(unnamed, 1);
        assert_eq!(
            downloads[0]
                .get("filename")
                .and_then(|value| value.as_str()),
            Some("sample_body.unitypackage")
        );
        assert_eq!(
            downloads[1]
                .get("filename")
                .and_then(|value| value.as_str()),
            Some("2336028")
        );
        assert_eq!(
            parsed.get("lastPage").and_then(|value| value.as_u64()),
            Some(3)
        );
        let cancel = AtomicBool::new(false);
        let mut opened = Vec::new();
        let mut lines = Vec::new();
        let body = Value::Array(products);
        let collected = drive_library_walk(
            |url| {
                opened.push(url.to_string());
                if opened.len() == 1 {
                    Ok(snapshot(LIBRARY_PAGE, body.clone(), 3))
                } else {
                    Ok(snapshot(
                        "https://accounts.booth.pm/age_verification",
                        serde_json::json!([]),
                        1,
                    ))
                }
            },
            |_| {},
            |line| lines.push(line.to_string()),
            &cancel,
        );
        assert_eq!(collected.stop, WalkStop::AgeGate);
        assert_eq!(collected.product_count(), 1);
        assert_eq!(collected.files, 2);
        assert_eq!(collected.named_files, 1);
        assert_eq!(collected.unnamed_files, 1);
        assert_eq!(opened.len(), 2);
        assert!(opened.iter().all(|url| !url.contains("age_")));
        let summary = final_counts_line(
            collected.product_count(),
            collected.files,
            collected.named_files,
            collected.unnamed_files,
        );
        assert_eq!(summary, "商品 1 件、ファイル 2 件");
        for line in lines.iter().chain(std::iter::once(&summary)) {
            assert!(!line.contains("サンプル商品"));
            assert!(!line.contains("sample_body"));
            assert!(!line.contains('?'));
        }
    }

    #[test]
    fn age_gate_tokens_need_a_boundary() {
        assert!(is_age_gate("/age_verification", ""));
        assert!(is_age_gate("/age-verification", ""));
        assert!(is_age_gate("/library", "age_check=1"));
        assert!(is_age_gate("/library", "r18=1"));
        assert!(is_age_gate("/r18/", ""));
        assert!(is_age_gate("/r-18/items", ""));
        assert!(!is_age_gate("/items/hair18", ""));
        assert!(!is_age_gate("/library", "q=ver18"));
        assert!(!is_age_gate("/library", "q=color18"));
        assert!(!is_age_gate("/r180", ""));
    }

    #[test]
    fn a_product_seen_again_is_merged_into_the_first_one() {
        let mut machine = WalkMachine::new();
        machine.plan().unwrap();
        machine.accept(snapshot(
            LIBRARY_PAGE,
            serde_json::json!([{
                "boothId": "424242",
                "title": "サンプル商品",
                "shop": "",
                "variations": [{"name": "通常", "owned": true}],
                "downloads": [
                    {"filename": "body.unitypackage", "downloadableId": "1001", "variation": "通常"}
                ]
            }]),
            2,
        ));
        machine.plan().unwrap();
        machine.accept(snapshot(
            "https://accounts.booth.pm/library?page=2",
            serde_json::json!([{
                "boothId": "424242",
                "title": "別の題",
                "shop": "サンプル店",
                "variations": [{"name": "通常", "owned": true}, {"name": "追加", "owned": true}],
                "downloads": [
                    {"filename": "body.unitypackage", "downloadableId": "1001", "variation": "通常"},
                    {"filename": "1002", "downloadableId": "1002", "variation": "追加"}
                ]
            }]),
            2,
        ));
        let collected = machine.collected();
        assert_eq!(collected.product_count(), 1);
        let product = &collected.products[0];
        assert_eq!(product["title"], "サンプル商品");
        assert_eq!(product["shop"], "サンプル店");
        assert_eq!(product["variations"].as_array().unwrap().len(), 2);
        assert_eq!(product["downloads"].as_array().unwrap().len(), 2);
        assert_eq!(
            (
                collected.files,
                collected.named_files,
                collected.unnamed_files
            ),
            (2, 1, 1)
        );
    }

    #[test]
    fn a_gift_page_does_not_mark_a_product_already_read_from_the_library() {
        let mut machine = WalkMachine::new();
        machine.plan().unwrap();
        machine.accept(snapshot(
            LIBRARY_PAGE,
            serde_json::json!([{"boothId": "424242", "title": "購入品", "downloads": []}]),
            1,
        ));
        machine.plan().unwrap();
        machine.accept(snapshot(
            GIFT_PAGE,
            serde_json::json!([
                {"boothId": "424242", "title": "購入品", "receivedGift": true,
                 "downloads": [{"filename": "gift.zip", "downloadableId": "2001"}]},
                {"boothId": "515151", "title": "もらった品", "receivedGift": true, "downloads": []}
            ]),
            1,
        ));
        machine.plan().unwrap();
        machine.accept(snapshot(
            FREE_PAGE,
            serde_json::json!([{"boothId": "515151", "title": "もらった品", "isFree": true}]),
            1,
        ));
        let collected = machine.collected();
        assert_eq!(collected.product_count(), 2);
        assert!(collected.products[0].get("receivedGift").is_none());
        assert_eq!(
            collected.products[0]["downloads"].as_array().unwrap().len(),
            1
        );
        assert_eq!(collected.products[1]["receivedGift"], true);
        assert_eq!(collected.products[1]["isFree"], true);
        assert_eq!(collected.files, 1);
    }

    #[test]
    fn merging_same_product_unions_adult_and_owned_variations_without_overwriting_paid_flag() {
        let mut machine = WalkMachine::new();
        machine.plan().unwrap();
        machine.accept(snapshot(
            LIBRARY_PAGE,
            serde_json::json!([{
                "boothId": "424242",
                "title": "有料版と無料版",
                "isAdult": false,
                "unpublished": false,
                "isFree": false,
                "descriptionSnippet": "残ってはいけない説明",
                "category": "3Dキャラクター",
                "tags": ["VRC"],
                "variations": [{"name": "通常", "owned": false}],
                "downloads": []
            }]),
            1,
        ));
        machine.plan().unwrap();
        machine.accept(snapshot(GIFT_PAGE, serde_json::json!([]), 1));
        machine.plan().unwrap();
        machine.accept(snapshot(
            FREE_PAGE,
            serde_json::json!([{
                "boothId": "424242",
                "title": "有料版と無料版",
                "isAdult": true,
                "unpublished": true,
                "isFree": true,
                "descriptionSnippet": "",
                "variations": [{"name": "通常", "owned": true}, {"name": "試供品", "owned": false}],
                "downloads": []
            }]),
            1,
        ));
        let collected = machine.collected();
        assert_eq!(collected.product_count(), 1);
        let merged = &collected.products[0];
        assert_eq!(merged["isAdult"], true);
        assert_eq!(merged["unpublished"], true);
        assert_eq!(merged["isFree"], false);
        assert_eq!(merged["descriptionSnippet"], "");
        assert!(merged.get("category").is_none());
        assert!(merged.get("tags").is_none());
        assert_eq!(merged["variations"][0]["owned"], true);
        assert_eq!(merged["variations"][1]["name"], "試供品");
    }

    #[test]
    fn the_last_page_can_grow_after_the_first_page() {
        let cancel = AtomicBool::new(false);
        let mut opened = Vec::new();
        drive_library_walk(
            |url| {
                opened.push(url.to_string());
                let href = url.as_str().to_string();
                let last = if url.as_str().contains("/library?page=1") {
                    2
                } else if url.as_str().contains("/library?page=2") {
                    3
                } else {
                    1
                };
                let id = format!("{}", 400000 + opened.len());
                Ok(snapshot(
                    &href,
                    serde_json::json!([{"boothId": id, "title": "ダミー", "downloads": []}]),
                    last,
                ))
            },
            |_| {},
            |_| {},
            &cancel,
        );
        assert_eq!(
            &opened[..3],
            &[
                "https://accounts.booth.pm/library?page=1".to_string(),
                "https://accounts.booth.pm/library?page=2".to_string(),
                "https://accounts.booth.pm/library?page=3".to_string(),
            ]
        );
    }

    #[test]
    fn more_than_two_hundred_pages_is_not_a_complete_walk() {
        let mut machine = WalkMachine::new();
        let mut reads = 0;
        while let Some(planned) = machine.plan() {
            reads += 1;
            let mut page = snapshot(
                planned.url.as_str(),
                serde_json::json!([{"boothId": format!("{}", 100000 + reads), "title": "ダミー"}]),
                if planned.section == WalkSection::Library {
                    200
                } else {
                    1
                },
            );
            page.truncated = planned.section == WalkSection::Library;
            machine.accept(page);
        }
        let collected = machine.collected();
        assert_eq!(reads, 202);
        assert_eq!(collected.stop, WalkStop::Finished);
        assert!(collected.truncated);
        assert!(TRUNCATED_NOTICE.contains("200 ページ"));

        let mut machine = WalkMachine::new();
        machine.plan().unwrap();
        machine.accept(snapshot(LIBRARY_PAGE, serde_json::json!([]), 250));
        assert!(machine.collected().truncated);
        let mut machine = WalkMachine::new();
        machine.plan().unwrap();
        machine.accept(snapshot(LIBRARY_PAGE, serde_json::json!([]), 3));
        assert!(!machine.collected().truncated);
    }

    fn extract_fixture(html: &str, href: &str) -> Value {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let dir = std::env::temp_dir().join(format!("vrclibman-extract-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("read-fixture.cjs");
        let html_path = dir.join("fixture.html");
        std::fs::write(
            &script,
            r#"
const { parseHTML } = require(process.argv[2]);
const api = require(process.argv[3]);
const fs = require("fs");
const html = fs.readFileSync(process.argv[4], "utf8");
const href = process.argv[5];
const { document } = parseHTML(html);
const products = api.extractPage(document, href);
const lastPage = api.libraryLastPage(document, href);
process.stdout.write(JSON.stringify({ products, lastPage }));
"#,
        )
        .unwrap();
        std::fs::write(&html_path, html).unwrap();
        let output = std::process::Command::new("node")
            .arg(&script)
            .arg(root.join("node_modules/linkedom"))
            .arg(root.join("extension/extract.js"))
            .arg(&html_path)
            .arg(href)
            .output()
            .expect("node が必要です");
        assert!(
            output.status.success(),
            "extract.js を読めません: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).expect("extract.js の結果")
    }

    fn drive_with_machine<R>(mut machine: WalkMachine, mut read: R) -> (CollectedWalk, Vec<String>)
    where
        R: FnMut(&Url) -> Result<PageSnapshot, String>,
    {
        let mut opened = Vec::new();
        loop {
            let Some(planned) = machine.plan() else {
                break;
            };
            opened.push(planned.url.to_string());
            match read(&planned.url) {
                Ok(snapshot) => machine.accept(snapshot),
                Err(err) => {
                    machine.fail(err);
                    break;
                }
            }
            if machine.stopped() {
                break;
            }
        }
        (machine.collected(), opened)
    }

    #[test]
    fn incremental_walk_stops_section_on_known_unchanged_product() {
        let mut known = HashMap::new();
        known.insert("200".to_string(), HashSet::from(["id:9002".to_string()]));
        known.insert("300".to_string(), HashSet::new());

        let (collected, opened) = drive_with_machine(WalkMachine::new_incremental(known), |url| {
            let path = url.path();
            if path == "/library" {
                Ok(snapshot(
                    LIBRARY_PAGE,
                    serde_json::json!([
                        {"boothId": "100", "title": "新着A", "downloads": [{"filename": "a.zip", "downloadableId": "9001"}]},
                        {"boothId": "200", "title": "既知B", "downloads": [{"filename": "b.zip", "downloadableId": "9002"}]},
                        {"boothId": "300", "title": "既知C", "downloads": []}
                    ]),
                    5,
                ))
            } else if path == "/library/gifts" {
                Ok(snapshot(
                    GIFT_PAGE,
                    serde_json::json!([
                        {"boothId": "300", "title": "既知ギフト", "downloads": []}
                    ]),
                    2,
                ))
            } else {
                Ok(snapshot(FREE_PAGE, serde_json::json!([]), 1))
            }
        });

        assert_eq!(collected.stop, WalkStop::Finished);
        assert!(collected.stopped_early);
        assert_eq!(collected.pages, 3);
        assert_eq!(opened.len(), 3, "どのセクションも 2 ページ目へ進まない");
        let ids: Vec<_> = collected.products.iter().map(booth_id_of).collect();
        assert_eq!(ids, vec!["100"]);
    }

    #[test]
    fn incremental_walk_reads_on_when_a_new_product_follows_a_known_one() {
        // 同時に買った 1 件だけを先に個別登録した場合など、既知の商品の下に未登録の商品がある。
        let mut known = HashMap::new();
        known.insert("200".to_string(), HashSet::from(["id:9002".to_string()]));
        known.insert("300".to_string(), HashSet::new());

        let (collected, opened) = drive_with_machine(WalkMachine::new_incremental(known), |url| {
            let page = url
                .query_pairs()
                .find(|(key, _)| key == "page")
                .map(|(_, value)| value.into_owned())
                .unwrap_or_else(|| "1".to_string());
            match (url.path(), page.as_str()) {
                ("/library", "1") => Ok(snapshot(
                    LIBRARY_PAGE,
                    serde_json::json!([
                        {"boothId": "200", "title": "先に個別登録", "downloads": [{"filename": "b.zip", "downloadableId": "9002"}]},
                        {"boothId": "101", "title": "同時購入の未登録", "downloads": [{"filename": "d.zip", "downloadableId": "9101"}]}
                    ]),
                    5,
                )),
                ("/library", "2") => Ok(snapshot(
                    url.as_str(),
                    serde_json::json!([
                        {"boothId": "102", "title": "次のページの未登録", "downloads": []},
                        {"boothId": "300", "title": "既知", "downloads": []}
                    ]),
                    5,
                )),
                _ => Ok(snapshot(url.as_str(), serde_json::json!([]), 1)),
            }
        });

        assert_eq!(collected.stop, WalkStop::Finished);
        assert!(collected.stopped_early);
        let ids: Vec<_> = collected.products.iter().map(booth_id_of).collect();
        assert_eq!(ids, vec!["101", "102"]);
        assert!(
            !opened.iter().any(|url| url.contains("page=3")),
            "既知で終わったページの先へは進まない: {opened:?}"
        );
    }

    #[test]
    fn incremental_walk_keeps_known_product_with_newly_purchased_file() {
        let mut known = HashMap::new();
        known.insert("200".to_string(), HashSet::from(["id:9001".to_string()]));
        known.insert("300".to_string(), HashSet::from(["id:9003".to_string()]));

        let (collected, opened) = drive_with_machine(WalkMachine::new_incremental(known), |url| {
            let path = url.path();
            if path == "/library" {
                Ok(snapshot(
                    LIBRARY_PAGE,
                    serde_json::json!([
                        {
                            "boothId": "200",
                            "title": "別バージョン追加購入",
                            "downloads": [
                                {"filename": "v1.zip", "downloadableId": "9001"},
                                {"filename": "v2.zip", "downloadableId": "9002"}
                            ]
                        },
                        {
                            "boothId": "300",
                            "title": "変化なし既知",
                            "downloads": [{"filename": "c.zip", "downloadableId": "9003"}]
                        }
                    ]),
                    4,
                ))
            } else {
                Ok(snapshot(url.as_str(), serde_json::json!([]), 1))
            }
        });

        assert_eq!(collected.stop, WalkStop::Finished);
        assert!(collected.stopped_early);
        assert_eq!(opened.len(), 3);
        let ids: Vec<_> = collected.products.iter().map(booth_id_of).collect();
        assert_eq!(ids, vec!["200"]);
    }

    #[test]
    fn incremental_walk_stops_immediately_when_first_entry_of_each_section_is_known() {
        let mut known = HashMap::new();
        known.insert("1".to_string(), HashSet::from(["name:one.zip".to_string()]));
        known.insert("2".to_string(), HashSet::from(["id:20".to_string()]));
        known.insert("3".to_string(), HashSet::new());

        let (collected, opened) = drive_with_machine(WalkMachine::new_incremental(known), |url| {
            let id = match url.path() {
                "/library" => ("1", serde_json::json!([{"filename": "one.zip"}])),
                "/library/gifts" => (
                    "2",
                    serde_json::json!([{"filename": "two.zip", "downloadableId": "20"}]),
                ),
                _ => ("3", serde_json::json!([])),
            };
            Ok(snapshot(
                url.as_str(),
                serde_json::json!([{"boothId": id.0, "title": "既知", "downloads": id.1}]),
                10,
            ))
        });

        assert_eq!(collected.stop, WalkStop::Finished);
        assert!(collected.stopped_early);
        assert_eq!(collected.pages, 3);
        assert_eq!(opened.len(), 3);
        assert!(collected.products.is_empty());
    }

    #[test]
    fn full_walk_marks_authoritative_false_on_unexpected_empty_page_2_or_over_200_cap() {
        // Normal empty page 1 on all sections -> authoritative_complete = true.
        let (empty_ok, _) = drive_with_machine(WalkMachine::new(), |url| {
            Ok(PageSnapshot {
                href: url.to_string(),
                products: Vec::new(),
                last_page: 1,
                truncated: false,
            })
        });
        assert_eq!(empty_ok.stop, WalkStop::Finished);
        assert!(empty_ok.authoritative_complete);

        // Unexpected empty page 2 when last_page >= 2 -> authoritative_complete = false.
        let (gap_walk, _) = drive_with_machine(WalkMachine::new(), |url| {
            if url.path() == "/library" && url.query() == Some("page=2") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 2,
                    truncated: false,
                })
            } else if url.path() == "/library" {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "101", "title": "商品1"})],
                    last_page: 2,
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(gap_walk.stop, WalkStop::Finished);
        assert!(
            !gap_walk.authoritative_complete,
            "unexpected empty page 2+ must prevent destructive full-walk replacement"
        );

        // Pagination exceeding 200-page cap (last_page > MAX_PAGE) -> authoritative_complete = false.
        let (capped_walk, _) = drive_with_machine(WalkMachine::new(), |url| {
            let page_num = url
                .query()
                .and_then(|q| q.strip_prefix("page="))
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(1);
            if url.path() == "/library" {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![
                        serde_json::json!({"boothId": format!("{}", 1000 + page_num), "title": "商品"}),
                    ],
                    last_page: if page_num == 1 {
                        MAX_PAGE + 1
                    } else {
                        MAX_PAGE
                    },
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(capped_walk.stop, WalkStop::Finished);
        assert!(capped_walk.incomplete_gap);
        assert!(capped_walk.truncated);
        assert!(
            !capped_walk.authoritative_complete,
            "last_page > 200 cap must prevent destructive full-walk replacement"
        );
    }

    #[test]
    fn full_walk_detects_url_bounce_empty_page1_missing_id_and_dynamic_last_page() {
        // 1. Page 2 bounced back to page 1 -> incomplete_gap = true, authoritative_complete = false.
        let (bounced, _) = drive_with_machine(WalkMachine::new(), |url| {
            if url.path() == "/library" && url.query() == Some("page=2") {
                Ok(PageSnapshot {
                    href: LIBRARY_PAGE.to_string(),
                    products: vec![serde_json::json!({"boothId": "101", "title": "商品1"})],
                    last_page: 2,
                    truncated: false,
                })
            } else if url.path() == "/library" {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "101", "title": "商品1"})],
                    last_page: 2,
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(bounced.stop, WalkStop::Finished);
        assert!(bounced.incomplete_gap);
        assert!(!bounced.authoritative_complete);

        // 2. Empty page 1 when last_page >= 2 -> incomplete_gap = true, still visits page 2.
        let (empty_p1, opened_p1) = drive_with_machine(WalkMachine::new(), |url| {
            if url.path() == "/library" && url.query() == Some("page=1") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 2,
                    truncated: false,
                })
            } else if url.path() == "/library" && url.query() == Some("page=2") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "202", "title": "商品2"})],
                    last_page: 2,
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(empty_p1.stop, WalkStop::Finished);
        assert!(empty_p1.incomplete_gap);
        assert!(!empty_p1.authoritative_complete);
        assert_eq!(empty_p1.product_count(), 1);
        assert!(opened_p1.iter().any(|u| u.ends_with("/library?page=2")));

        // 3. Malformed item with missing boothId -> incomplete_gap = true, authoritative_complete = false.
        let (bad_item, _) = drive_with_machine(WalkMachine::new(), |url| {
            if url.path() == "/library" {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![
                        serde_json::json!({"boothId": "301", "title": "正常"}),
                        serde_json::json!({"title": "IDなし"}),
                    ],
                    last_page: 1,
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(bad_item.stop, WalkStop::Finished);
        assert!(bad_item.incomplete_gap);
        assert!(!bad_item.authoritative_complete);
        assert_eq!(bad_item.product_count(), 1);

        // 4. Dynamic last_page discovery: page 1 says last_page = 2, page 2 reveals last_page = 3.
        let (dynamic, opened_dyn) = drive_with_machine(WalkMachine::new(), |url| {
            if url.path() == "/library" && url.query() == Some("page=1") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "401", "title": "1"})],
                    last_page: 2,
                    truncated: false,
                })
            } else if url.path() == "/library" && url.query() == Some("page=2") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "402", "title": "2"})],
                    last_page: 3,
                    truncated: false,
                })
            } else if url.path() == "/library" && url.query() == Some("page=3") {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: vec![serde_json::json!({"boothId": "403", "title": "3"})],
                    last_page: 3,
                    truncated: false,
                })
            } else {
                Ok(PageSnapshot {
                    href: url.to_string(),
                    products: Vec::new(),
                    last_page: 1,
                    truncated: false,
                })
            }
        });
        assert_eq!(dynamic.stop, WalkStop::Finished);
        assert!(!dynamic.incomplete_gap);
        assert!(dynamic.authoritative_complete);
        assert_eq!(dynamic.product_count(), 3);
        assert!(opened_dyn.iter().any(|u| u.ends_with("/library?page=3")));
    }

    #[test]
    fn library_walk_uses_1000ms_or_750ms_and_normalizes_legacy_delays() {
        for (configured, expected_ms) in [
            (1000, 1000),
            (750, 750),
            (500, 1000),
            (250, 1000),
            (0, 1000),
        ] {
            let cancel = AtomicBool::new(false);
            let mut sleeps = Vec::new();
            let collected = drive_library_walk_with_delay(
                configured,
                |url| {
                    Ok(PageSnapshot {
                        href: url.to_string(),
                        products: Vec::new(),
                        last_page: 1,
                        truncated: false,
                    })
                },
                |duration| sleeps.push(duration),
                |_| {},
                &cancel,
            );
            assert_eq!(collected.stop, WalkStop::Finished);
            assert_eq!(
                sleeps,
                vec![
                    Duration::from_millis(expected_ms),
                    Duration::from_millis(expected_ms)
                ],
                "configured={configured}"
            );
            assert_eq!(
                detail_pause(Duration::from_millis(expected_ms)),
                Duration::from_millis(3000),
                "public item detail wait remains at least 3000ms"
            );
        }
    }
}
