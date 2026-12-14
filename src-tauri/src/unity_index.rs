//! 導入済みの判定（docs/unity-projects.md の段階 2）の、読み取りと判定の部分。
//!
//! - unitypackage は gzip した tar で、`<GUID>/asset`・`asset.meta`・`pathname` の組が並ぶ。
//!   ディスクへ取り出さずに順に読み、GUID ごとに入る場所・大きさと、外への参照（段階 3）を集める。
//! - プロジェクトは `Assets` の `.meta` の先頭から GUID を読むだけ。書き込まない。
//! - 判定は `verdict` の 1 か所。画面・MCP に複製しない。
//! - パスとファイル名はログに書かない。

use flate2::read::GzDecoder;
use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// 以下の上限は、ライブラリのファイル 1 つ（単体の unitypackage か zip 1 つ）ごとに 1 回分を持ち、
// zip の中のパッケージすべてで分け合う（`Budget`）。zip の中のパッケージごとに上限を付け直すと、
// 圧縮の効いたパッケージを何千も並べた zip で、何時間も読み続け、索引の行も際限なく増えるため。
// 索引の行は、ライブラリのファイルの数 × （GUID 20 万 + 外への参照 10 万 + 単体のファイル 5000）までになる。

/// ファイル 1 つで集める GUID の上限。超えたら「一部だけ読んだ」にする。
pub(crate) const MAX_GUIDS: usize = 200_000;
/// ファイル 1 つの展開後の大きさ（tar のヘッダーを含む）の上限。
pub(crate) const MAX_UNPACKED: u64 = 16 * 1024 * 1024 * 1024;
/// 単体の unitypackage を読む時間の上限。
pub(crate) const PACKAGE_TIMEOUT: Duration = Duration::from_secs(120);
/// zip 1 つを読む時間の上限（中のパッケージすべてで共有）。
pub(crate) const ZIP_TIMEOUT: Duration = Duration::from_secs(300);
/// 外への参照を探す asset の大きさの上限。これより大きいものとバイナリは読まない。
pub(crate) const MAX_REF_SCAN: u64 = 2 * 1024 * 1024;
/// ファイル 1 つで外への参照を集める上限。超えた分は集めない（段階 3 の材料で、導入済みの判定には使わない）。
pub(crate) const MAX_REFS: usize = 100_000;
/// zip の中で見る項目の上限（`file_browser` と同じ）。
const MAX_ZIP_ENTRIES: usize = 5000;
/// zip の中で読む unitypackage の上限。実際の商品はアバターごとのバリエーションでも数十まで。
const MAX_ZIP_PACKAGES: usize = 256;
/// 止める指示（アプリの終了・前面の仕事）を確かめる間隔。
const STOP_CHECK: Duration = Duration::from_millis(100);
/// `pathname` から読む長さ。
const MAX_PATHNAME: u64 = 4096;

/// プロジェクトで歩く `.meta` の上限。
pub(crate) const MAX_PROJECT_FILES: usize = 500_000;
/// プロジェクトを歩く時間の上限。
pub(crate) const PROJECT_TIMEOUT: Duration = Duration::from_secs(60);

/// 一致率のしきい値（docs/unity-projects.md の計測で決めた）。
pub(crate) const INSTALLED_RATIO: f64 = 0.8;
pub(crate) const PARTIAL_RATIO: f64 = 0.05;
/// 1 つの VPM パッケージがこれ以上を持っていれば「同梱版」。
pub(crate) const BUNDLED_RATIO: f64 = 0.8;

/// 版の比較に使う、利用者が編集しにくい種類。
pub(crate) const STABLE_EXTENSIONS: &[&str] = &[
    "fbx", "png", "psd", "tga", "jpg", "jpeg", "dll", "cs", "shader",
];

pub(crate) type Guid = [u8; 16];

/// 32 桁の 16 進（小文字・大文字）を 16 バイトにする。
pub(crate) fn parse_guid(text: &[u8]) -> Option<Guid> {
    if text.len() != 32 {
        return None;
    }
    let mut guid = [0u8; 16];
    for (index, pair) in text.chunks(2).enumerate() {
        let high = (pair[0] as char).to_digit(16)?;
        let low = (pair[1] as char).to_digit(16)?;
        guid[index] = (high * 16 + low) as u8;
    }
    Some(guid)
}

#[cfg(test)]
pub(crate) fn guid_text(guid: &Guid) -> String {
    guid.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Unity に標準で入っているもの（`0000000000000000f000000000000000` など）。外への参照に数えない。
pub(crate) fn is_builtin_guid(guid: &Guid) -> bool {
    guid[..8].iter().all(|byte| *byte == 0) && guid[9..].iter().all(|byte| *byte == 0)
}

/// パッケージの 1 つの GUID。`size` が `None` ならフォルダ（asset が無い）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PackageAsset {
    pub guid: Guid,
    pub size: Option<u64>,
    /// 拡張子（小文字、8 文字まで）。無ければ空。
    pub ext: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PackageIndex {
    pub assets: Vec<PackageAsset>,
    /// asset の本文が指していた GUID のうち、このパッケージに無いもの（標準のものは除く）。
    pub refs: Vec<Guid>,
    /// 上限で打ち切っていない。
    pub complete: bool,
}

impl PackageIndex {
    pub(crate) fn file_count(&self) -> usize {
        self.assets
            .iter()
            .filter(|asset| asset.size.is_some())
            .count()
    }
}

#[derive(Default)]
struct Entry {
    /// `pathname` を読んだ。値は、`Assets/` の下か、と拡張子。パスそのものは持たない
    /// （GUID の上限まで長いパスを並べたパッケージで、メモリを使い切らないため）。
    place: Option<(bool, String)>,
    size: Option<u64>,
}

fn octal(field: &[u8]) -> Option<u64> {
    // GNU の大きい値（先頭ビットが立った 2 進）。
    if field.first().is_some_and(|byte| byte & 0x80 != 0) {
        let mut value: u64 = u64::from(field[0] & 0x7f);
        for byte in &field[1..] {
            value = value.checked_mul(256)?.checked_add(u64::from(*byte))?;
        }
        return Some(value);
    }
    let text = std::str::from_utf8(field).ok()?;
    let text = text.trim_matches(|c: char| c == '\0' || c.is_whitespace());
    if text.is_empty() {
        return Some(0);
    }
    u64::from_str_radix(text, 8).ok()
}

fn header_name(header: &[u8; 512]) -> String {
    let field = |range: std::ops::Range<usize>| {
        let bytes = &header[range];
        let end = bytes
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..end]).to_string()
    };
    let name = field(0..100);
    let ustar = &header[257..262] == b"ustar";
    let prefix = if ustar {
        field(345..500)
    } else {
        String::new()
    };
    if prefix.is_empty() {
        name
    } else {
        format!("{prefix}/{name}")
    }
}

/// `./<guid>/asset` のような名前を GUID と葉に分ける。形が違えば `None`。
fn split_name(name: &str) -> Option<(Guid, &str)> {
    let name = name.trim_start_matches("./");
    let (guid, leaf) = name.split_once('/')?;
    if leaf.contains('/') {
        return None;
    }
    Some((parse_guid(guid.as_bytes())?, leaf))
}

/// ライブラリのファイル 1 つを読むときの残りの上限。zip の中のパッケージすべてで分け合う。
pub(crate) struct Budget<'a> {
    deadline: Instant,
    unpacked: u64,
    max_unpacked: u64,
    guids_left: usize,
    refs_left: usize,
    stop: &'a dyn Fn() -> bool,
    next_stop_check: Instant,
    /// 止める指示で止めた（上限で打ち切ったのではない）。読んだものは残さない。
    stopped: bool,
}

impl<'a> Budget<'a> {
    fn new(timeout: Duration, limits: &Limits, stop: &'a dyn Fn() -> bool) -> Self {
        let now = Instant::now();
        Budget {
            deadline: now + timeout,
            unpacked: 0,
            max_unpacked: limits.unpacked,
            guids_left: limits.guids,
            refs_left: limits.refs,
            stop,
            next_stop_check: now,
            stopped: false,
        }
    }

    /// 期限を過ぎたか、止める指示があった。
    fn halted(&mut self) -> bool {
        if self.stopped {
            return true;
        }
        let now = Instant::now();
        if now >= self.deadline {
            return true;
        }
        if now >= self.next_stop_check {
            self.next_stop_check = now + STOP_CHECK;
            if (self.stop)() {
                self.stopped = true;
                return true;
            }
        }
        false
    }

    /// 上限のどれかを使い切った（このあとのパッケージは読めない）。
    fn spent(&self) -> bool {
        Instant::now() >= self.deadline
            || self.unpacked >= self.max_unpacked
            || self.guids_left == 0
    }
}

/// ファイル 1 つを読む上限。テストで小さくできるよう、まとめて渡す。
#[derive(Clone, Copy, Debug)]
pub(crate) struct Limits {
    pub package_timeout: Duration,
    pub zip_timeout: Duration,
    pub unpacked: u64,
    pub guids: usize,
    pub refs: usize,
    pub zip_packages: usize,
}

impl Limits {
    pub(crate) const DEFAULT: Limits = Limits {
        package_timeout: PACKAGE_TIMEOUT,
        zip_timeout: ZIP_TIMEOUT,
        unpacked: MAX_UNPACKED,
        guids: MAX_GUIDS,
        refs: MAX_REFS,
        zip_packages: MAX_ZIP_PACKAGES,
    };
}

/// 読み飛ばす。大きな項目でも期限を過ぎたか止める指示があったらやめ、`false` を返す。
fn skip<R: Read>(reader: &mut R, size: u64, budget: &mut Budget) -> io::Result<bool> {
    const CHUNK: u64 = 8 * 1024 * 1024;
    let mut left = size;
    while left > 0 {
        if budget.halted() {
            return Ok(false);
        }
        let step = left.min(CHUNK);
        let copied = io::copy(&mut reader.take(step), &mut io::sink())?;
        if copied < step {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "tar が途中で終わっています",
            ));
        }
        left -= step;
    }
    Ok(true)
}

/// 先頭の `limit` バイトまでを読み、残りは読み飛ばす。期限を過ぎたら `None`。
fn read_up_to<R: Read>(
    reader: &mut R,
    size: u64,
    limit: u64,
    budget: &mut Budget,
) -> io::Result<Option<Vec<u8>>> {
    let take = size.min(limit);
    let mut buffer = Vec::with_capacity(take as usize);
    reader.take(take).read_to_end(&mut buffer)?;
    if (buffer.len() as u64) < take {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "tar が途中で終わっています",
        ));
    }
    Ok(skip(reader, size - take, budget)?.then_some(buffer))
}

/// asset の本文から `guid: <32桁>` を拾う。YAML のテキストだけを見る。`into` は `limit` 件まで。
fn referenced_guids(body: &[u8], into: &mut HashSet<Guid>, limit: usize) {
    if !body.starts_with(b"%YAML") {
        return;
    }
    const KEY: &[u8] = b"guid: ";
    let mut at = 0;
    while let Some(found) = body[at..]
        .windows(KEY.len())
        .position(|window| window == KEY)
    {
        let start = at + found + KEY.len();
        if let Some(guid) = body.get(start..start + 32).and_then(parse_guid)
            && !is_builtin_guid(&guid)
        {
            if into.len() >= limit {
                return;
            }
            into.insert(guid);
        }
        at = start;
    }
}

fn extension_of(path: &str) -> String {
    let leaf = path.rsplit('/').next().unwrap_or(path);
    match leaf.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && ext.len() <= 8 => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// gzip した tar（unitypackage）を、期限まで順に読む（テスト用。上限は既定のもの）。
#[cfg(test)]
pub(crate) fn read_package<R: Read>(reader: R, deadline: Instant) -> Result<PackageIndex, String> {
    let never = || false;
    let mut budget = Budget::new(Duration::ZERO, &Limits::DEFAULT, &never);
    budget.deadline = deadline;
    read_package_within(reader, &mut budget)
}

/// gzip した tar（unitypackage）を、残りの上限の中で順に読む。読んだ分を `budget` から引く。
fn read_package_within<R: Read>(reader: R, budget: &mut Budget) -> Result<PackageIndex, String> {
    read_tar(GzDecoder::new(reader), budget)
}

fn read_tar<R: Read>(mut reader: R, budget: &mut Budget) -> Result<PackageIndex, String> {
    let broken =
        |_: io::Error| "Unity パッケージを読めません（壊れているか、形が違います）".to_string();
    let mut entries: HashMap<Guid, Entry> = HashMap::new();
    let mut refs: HashSet<Guid> = HashSet::new();
    let mut complete = true;
    let mut long_name: Option<String> = None;
    loop {
        if budget.halted() || entries.len() > budget.guids_left {
            complete = false;
            break;
        }
        let mut header = [0u8; 512];
        // 終わりの 0 のブロックを書かない tar もあるので、ヘッダーの区切りで正しく終われば終わりとする。
        // gzip が途中で切れているときは読み取りがエラーを返すので、壊れているとする。
        let mut filled = 0;
        while filled < header.len() {
            match reader.read(&mut header[filled..]) {
                Ok(0) => break,
                Ok(read) => filled += read,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(broken(error)),
            }
        }
        if filled == 0 {
            break;
        }
        if filled < header.len() {
            return Err(broken(io::Error::from(io::ErrorKind::UnexpectedEof)));
        }
        if header.iter().all(|byte| *byte == 0) {
            break;
        }
        let size = octal(&header[124..136]).ok_or("Unity パッケージの大きさを読めません")?;
        // ヘッダーも数える（中身の無い項目を延々と並べた tar でも、上限に届くように）。
        budget.unpacked = budget.unpacked.saturating_add(size).saturating_add(512);
        if budget.unpacked > budget.max_unpacked {
            complete = false;
            break;
        }
        let padded = size.div_ceil(512) * 512;
        let kind = header[156];
        let name = match long_name.take() {
            Some(name) => name,
            None => header_name(&header),
        };
        // GNU の長い名前。次の項目の名前になる。
        if kind == b'L' {
            let Some(body) =
                read_up_to(&mut reader, padded, 4096.min(padded), budget).map_err(broken)?
            else {
                complete = false;
                break;
            };
            let end = body
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(body.len());
            long_name = Some(String::from_utf8_lossy(&body[..end]).to_string());
            continue;
        }
        let file = kind == b'0' || kind == 0;
        let Some((guid, leaf)) = split_name(&name).filter(|_| file) else {
            if !skip(&mut reader, padded, budget).map_err(broken)? {
                complete = false;
                break;
            }
            continue;
        };
        let finished = match leaf {
            "pathname" => {
                match read_up_to(&mut reader, padded, MAX_PATHNAME.min(size), budget)
                    .map_err(broken)?
                {
                    Some(body) => {
                        let text = String::from_utf8_lossy(&body);
                        let line = text.lines().next().unwrap_or("").trim();
                        // Packages/ に入るものや、形の違う場所は数えない。
                        entries.entry(guid).or_default().place =
                            Some((line.starts_with("Assets/"), extension_of(line)));
                        true
                    }
                    None => false,
                }
            }
            "asset" => {
                let finished = if size <= MAX_REF_SCAN {
                    match read_up_to(&mut reader, padded, size, budget).map_err(broken)? {
                        Some(body) => {
                            referenced_guids(&body, &mut refs, budget.refs_left);
                            true
                        }
                        None => false,
                    }
                } else {
                    skip(&mut reader, padded, budget).map_err(broken)?
                };
                entries.entry(guid).or_default().size = Some(size);
                finished
            }
            _ => skip(&mut reader, padded, budget).map_err(broken)?,
        };
        if !finished {
            complete = false;
            break;
        }
    }
    let mut assets: Vec<PackageAsset> = entries
        .into_iter()
        .filter_map(|(guid, entry)| {
            let (in_assets, ext) = entry.place?;
            in_assets.then_some(PackageAsset {
                guid,
                size: entry.size,
                ext,
            })
        })
        .collect();
    assets.sort_by(|a, b| a.guid.cmp(&b.guid));
    let own: HashSet<Guid> = assets.iter().map(|asset| asset.guid).collect();
    let mut refs: Vec<Guid> = refs
        .into_iter()
        .filter(|guid| !own.contains(guid))
        .collect();
    refs.sort();
    // 次のパッケージ（同じ zip の中）が使える残りを減らす。
    budget.guids_left = budget.guids_left.saturating_sub(own.len());
    budget.refs_left = budget.refs_left.saturating_sub(refs.len());
    Ok(PackageIndex {
        assets,
        refs,
        complete,
    })
}

/// ライブラリのファイル 1 つから読んだもの。`entry` は zip の中のパス（単体は空）。
pub(crate) struct ReadPackage {
    pub entry: String,
    pub index: Result<PackageIndex, String>,
}

/// `.unitypackage` か、zip の中の `.unitypackage` をすべて読む。それ以外の拡張子は空。
/// 上限はファイル 1 つで 1 回分（`Limits::DEFAULT`）。`stop` が真になったら途中でやめて `None` を返す
/// （読んだものは残さず、次の機会に読み直す）。上限で打ち切ったときは「一部だけ読んだ」として返すので、
/// 索引に残り、ファイルが変わるまで読み直さない。
pub(crate) fn read_source(
    path: &Path,
    stop: &dyn Fn() -> bool,
) -> Option<Result<Vec<ReadPackage>, String>> {
    read_source_limited(path, &Limits::DEFAULT, stop)
}

fn is_package_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".unitypackage")
}

pub(crate) fn read_source_limited(
    path: &Path,
    limits: &Limits,
    stop: &dyn Fn() -> bool,
) -> Option<Result<Vec<ReadPackage>, String>> {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.ends_with(".unitypackage") {
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(_) => return Some(Err("ファイルを開けません".to_string())),
        };
        let mut budget = Budget::new(limits.package_timeout, limits, stop);
        let index = read_package_within(io::BufReader::new(file), &mut budget);
        if budget.stopped {
            return None;
        }
        return Some(Ok(vec![ReadPackage {
            entry: String::new(),
            index,
        }]));
    }
    if !lower.ends_with(".zip") {
        if !crate::archive::supported(path) {
            return Some(Ok(Vec::new()));
        }
        let mut budget = Budget::new(limits.zip_timeout, limits, stop);
        let result = read_solid_packages(path, &mut budget, limits.zip_packages);
        return (!budget.stopped).then_some(result);
    }
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return Some(Err("ファイルを開けません".to_string())),
    };
    let mut reader = io::BufReader::new(file);
    // 目次が異常に大きい zip は、zip の読み取りに渡す前に断る。
    if let Err(err) = crate::file_browser::zip_directory_ok(&mut reader) {
        return Some(Err(err));
    }
    if io::Seek::seek(&mut reader, io::SeekFrom::Start(0)).is_err() {
        return Some(Err("zip を読めません".to_string()));
    }
    let mut archive = match zip::ZipArchive::new(reader) {
        Ok(archive) => archive,
        Err(_) => return Some(Err("zip を読めません".to_string())),
    };
    let listed = archive.len().min(MAX_ZIP_ENTRIES);
    let mut budget = Budget::new(limits.zip_timeout, limits, stop);
    let mut found = Vec::new();
    // 上限で、後ろの unitypackage を読まずにやめた。
    let mut cut_at: Option<usize> = None;
    for index in 0..listed {
        if budget.halted() || budget.spent() {
            cut_at = Some(index);
            break;
        }
        let Ok(item) = archive.by_index(index) else {
            continue;
        };
        let name = item.name().to_string();
        if item.is_dir() || !is_package_name(&name) {
            continue;
        }
        if found.len() >= limits.zip_packages {
            cut_at = Some(index);
            break;
        }
        let read = read_package_within(item, &mut budget);
        if budget.stopped {
            return None;
        }
        found.push(ReadPackage {
            entry: name,
            index: read,
        });
    }
    if budget.stopped {
        return None;
    }
    // 打ち切った後ろに unitypackage が残っているか（目次だけを見る。展開しない）。
    let skipped = cut_at.is_some_and(|from| {
        (from..listed).any(|index| {
            archive
                .by_index_raw(index)
                .is_ok_and(|item| !item.is_dir() && is_package_name(item.name()))
        })
    });
    if archive.len() > MAX_ZIP_ENTRIES || skipped {
        // 後ろの項目は読んでいないので、そこにある unitypackage を見落としているかもしれない。
        // 最後まで読んだとは言わず、「入っていない」の根拠にさせない。
        if found.is_empty() {
            return Some(Err(if skipped {
                "zip が大きすぎて、途中までしか読めません".into()
            } else {
                "zip の項目が多すぎて、途中までしか読めません".into()
            }));
        }
        for package in &mut found {
            if let Ok(index) = &mut package.index {
                index.complete = false;
            }
        }
    }
    Some(Ok(found))
}

/// 7z・RAR も展開先を作らず、圧縮ファイル全体で同じ読み取り上限を共有する。
fn read_solid_packages(
    path: &Path,
    budget: &mut Budget,
    limit: usize,
) -> Result<Vec<ReadPackage>, String> {
    let mut archive = crate::archive::Archive::open(path)?;
    let packages: Vec<_> = archive
        .entries()?
        .0
        .into_iter()
        .filter(|(_, e)| !e.dir && is_package_name(&e.path))
        .collect();
    if packages.len() > limit {
        return Err("圧縮ファイルの中のパッケージが多すぎます".into());
    }
    let indices: Vec<_> = packages.iter().map(|(i, _)| *i).collect();
    let mut found = Vec::new();
    archive.visit(&indices, |order, reader| {
        if budget.halted() || budget.spent() {
            return Err("圧縮ファイルの読み取り上限を超えました".into());
        }
        let index = read_package_within(&mut *reader, budget);
        // tar の終端の後ろも最後まで読み、圧縮元の検査に失敗した結果は残さない。
        let mut buffer = [0; 32 * 1024];
        loop {
            if budget.halted() || budget.spent() {
                return Err("圧縮ファイルの読み取り上限を超えました".into());
            }
            let n = reader
                .read(&mut buffer)
                .map_err(|_| "圧縮ファイルを読めません")?;
            if n == 0 {
                break;
            }
            budget.unpacked += n as u64;
        }
        found.push(ReadPackage {
            entry: packages[order].1.path.clone(),
            index,
        });
        Ok(())
    })?;
    Ok(found)
}

/// unitypackage の無い zip の中の、Unity がそのまま取り込める単体のファイル（png・fbx・mp3 など、
/// `unity_wrap::LOOSE_EXTENSIONS`）。利用者が `Assets` へ置くと GUID は新しく付くので、名前と大きさで照らす。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct LooseFile {
    /// ファイル名だけを小文字にしたもの（フォルダは見ない。置く場所は利用者が決めるため）。
    pub name: String,
    pub size: u64,
}

/// 照らすときの名前。フォルダを外し、小文字にする。
pub(crate) fn loose_key(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_lowercase()
}

/// zip の目次から単体のファイルを読む。展開はしない。名前の文字コードはファイルタブと同じ読み方
/// （`file_browser::read_zip`）。空のファイルは照らしても意味が無いので入れない。
pub(crate) fn loose_files(path: &Path) -> Result<Vec<LooseFile>, String> {
    let (entries, _) = crate::file_browser::read_zip(path.to_path_buf())?;
    let mut found: Vec<LooseFile> = entries
        .into_iter()
        .filter(|entry| entry.unity_loose)
        .map(|entry| LooseFile {
            name: loose_key(&entry.path),
            size: entry.size,
        })
        .collect();
    found.sort();
    found.dedup();
    Ok(found)
}

/// `.meta` の先頭から GUID を読む。
pub(crate) fn meta_guid(head: &[u8]) -> Option<Guid> {
    head.split(|byte| *byte == b'\n').find_map(|line| {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        let rest = line.strip_prefix(b"guid:")?;
        let rest = rest.trim_ascii();
        parse_guid(rest)
    })
}

/// フォルダの下の `.meta` を歩き、GUID と、その asset のパスを集める。リンクはたどらない。
pub(crate) struct MetaScan {
    pub found: HashMap<Guid, PathBuf>,
    /// 歩いたファイル（`.meta` 以外）の大きさ。配布物との大きさの比較に使う。Windows では歩くときに
    /// 一緒に返ってくるので、ファイルを開き直さない。
    pub sizes: HashMap<PathBuf, u64>,
    pub files: usize,
    pub complete: bool,
}

pub(crate) fn scan_metas(root: &Path, deadline: Instant, limit: usize) -> MetaScan {
    let mut found = HashMap::new();
    let mut sizes = HashMap::new();
    let mut files = 0;
    let mut complete = true;
    for entry in walkdir::WalkDir::new(root).follow_links(false).into_iter() {
        // たどれないフォルダ（Unity が書き換えている途中など）があれば、最後まで調べたとは言わない。
        let Ok(entry) = entry else {
            complete = false;
            continue;
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        if !name.ends_with(".meta") {
            if Instant::now() >= deadline {
                complete = false;
                break;
            }
            if let Ok(meta) = entry.metadata() {
                sizes.insert(entry.into_path(), meta.len());
            }
            continue;
        }
        files += 1;
        if files > limit || Instant::now() >= deadline {
            complete = false;
            break;
        }
        let mut head = [0u8; 256];
        // 読めない .meta があれば、その GUID を見落とすので、最後まで調べたとは言わない。
        let read = match std::fs::File::open(entry.path()).and_then(|mut file| file.read(&mut head))
        {
            Ok(read) => read,
            Err(_) => {
                complete = false;
                continue;
            }
        };
        if let Some(guid) = meta_guid(&head[..read]) {
            let asset = entry.path().with_extension("");
            found.insert(guid, asset);
        }
    }
    MetaScan {
        found,
        sizes,
        files,
        complete,
    }
}

/// パッケージ 1 つの判定。
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Verdict {
    /// 固有のファイルの 80% 以上がプロジェクトにある。
    Installed,
    /// 5% 以上 80% 未満。
    Partial,
    /// 5% 未満。
    Missing,
    /// 固有のファイルが無い（同梱のシェーダーだけ、など）。
    Unknown,
    /// VPM パッケージの同梱版。商品の判定に数えない。
    Bundled,
}

/// 判定の材料。数は asset のある GUID（ファイル）だけ。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Counts {
    /// ほかの商品のパッケージに現れないファイルの数と、そのうちプロジェクトにあった数。
    pub unique: usize,
    pub unique_matched: usize,
    /// いちばん多くを持っている VPM パッケージが持つ数と、ファイルの総数。
    pub vpm_owned: usize,
    pub files: usize,
}

pub(crate) fn verdict(counts: Counts) -> Verdict {
    if counts.files > 0 && counts.vpm_owned as f64 >= counts.files as f64 * BUNDLED_RATIO {
        return Verdict::Bundled;
    }
    if counts.unique == 0 {
        return Verdict::Unknown;
    }
    let ratio = counts.unique_matched as f64 / counts.unique as f64;
    if ratio >= INSTALLED_RATIO {
        Verdict::Installed
    } else if ratio >= PARTIAL_RATIO {
        Verdict::Partial
    } else {
        Verdict::Missing
    }
}

/// 商品の判定。同梱版を除いたパッケージのうち、いちばん強いもの。
pub(crate) fn product_verdict(verdicts: &[Verdict]) -> Verdict {
    let rank = |verdict: &Verdict| match verdict {
        Verdict::Installed => 4,
        Verdict::Partial => 3,
        Verdict::Missing => 2,
        Verdict::Unknown => 1,
        Verdict::Bundled => 0,
    };
    verdicts
        .iter()
        .filter(|verdict| **verdict != Verdict::Bundled)
        .max_by_key(|verdict| rank(verdict))
        .copied()
        .unwrap_or(if verdicts.is_empty() {
            Verdict::Unknown
        } else {
            Verdict::Bundled
        })
}

/// 版と改変の判定に使う、プロジェクトでのパッケージ 1 つの数え（`project_packages` の行）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PackageSizes {
    pub verdict: Option<Verdict>,
    /// 手元のファイル（zip か unitypackage）。同じファイルの中の項目は同じ版。
    pub source_path: String,
    /// 編集されにくい種類（`STABLE_EXTENSIONS`）で、プロジェクトにあった数と、そのうち大きさが同じ数。
    pub stable_matched: usize,
    pub stable_same: usize,
    /// それ以外（マテリアル・プレハブなど）で、プロジェクトにあった数と、そのうち大きさが同じ数。
    pub other_matched: usize,
    pub other_same: usize,
}

/// 手元のファイルの並び。同じバリエーションの中で、BOOTH のファイル番号が大きいほど後から上がった版。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FileOrder {
    pub variation: String,
    pub downloadable: Option<u64>,
    /// 画面に出すファイル名。
    pub filename: String,
}

/// 入っている版についての知らせ。
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum VersionNote {
    /// 入っているのは手元の古いファイルと同じ版で、同じバリエーションに新しいファイル（`newer`）がある。
    #[serde(rename_all = "camelCase")]
    Older { newer: String },
    /// 手元のどの版とも大きさの違う、編集されにくい種類のファイルが `files` 個ある。
    /// 改変したか、手元に無い版。`versions` は比べた手元のファイルの数。
    #[serde(rename_all = "camelCase")]
    Differs { files: usize, versions: usize },
}

/// 版と改変の見込み（docs/unity-projects.md の「版」）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct VersionReport {
    pub note: Option<VersionNote>,
    /// 比べた版で、マテリアル・プレハブなどの大きさが違う数。色や設定の調整、Unity の保存し直しでも
    /// 変わるので、改変とは言わずに数だけ見せる。
    pub adjusted: usize,
}

/// 同じ商品のパッケージの大きさの一致から、入っている版を見込む。テクスチャ・モデル・スクリプトなど
/// 編集されにくい種類だけで版を比べ、マテリアルとプレハブは数えるだけにする（利用者が調整するため）。
///
/// - 編集されにくい種類がすべて同じ大きさのパッケージがあり、それが同じバリエーションでいちばん新しい
///   ファイル（または並びが分からない）なら何も言わない。
/// - それが古いファイルで、同じバリエーションの新しいファイルも「導入済み」（同じ GUID が入っている）
///   なら `Older`。新しいファイルを手元で読めていなければ言わない。
/// - すべて同じ大きさのパッケージが無ければ、導入済みのパッケージのうちいちばん合うものとの違いを `Differs` にする（一部しか当たらないものとは比べない）。
/// - 編集されにくい種類が 1 つも入っていなければ何も言わない。
pub(crate) fn version_report(
    packages: &[PackageSizes],
    order: impl Fn(&str) -> Option<FileOrder>,
) -> VersionReport {
    let candidates: Vec<&PackageSizes> = packages
        .iter()
        .filter(|package| {
            matches!(package.verdict, Some(Verdict::Installed | Verdict::Partial))
                && package.stable_matched > 0
        })
        .collect();
    if candidates.is_empty() {
        return VersionReport::default();
    }
    let adjusted =
        |package: &PackageSizes| package.other_matched.saturating_sub(package.other_same);
    let exact: Vec<&PackageSizes> = candidates
        .iter()
        .copied()
        .filter(|package| package.stable_same == package.stable_matched)
        .collect();
    if !exact.is_empty() {
        // 同じバリエーションの、もっと新しいファイルのうち、このプロジェクトに導入済みで大きさの違うもの。
        let newer_than = |package: &PackageSizes| -> Option<(u64, String)> {
            let mine = order(&package.source_path)?;
            let mine_id = mine.downloadable?;
            candidates
                .iter()
                .filter(|other| {
                    other.source_path != package.source_path
                        && other.verdict == Some(Verdict::Installed)
                        && other.stable_same < other.stable_matched
                })
                .filter_map(|other| {
                    let theirs = order(&other.source_path)?;
                    let id = theirs.downloadable?;
                    (theirs.variation == mine.variation && id > mine_id)
                        .then_some((id, theirs.filename))
                })
                .max_by_key(|(id, _)| *id)
        };
        // 新しいファイルが無いものがあれば、それが入っている版。
        if let Some(current) = exact.iter().find(|package| newer_than(package).is_none()) {
            return VersionReport {
                note: None,
                adjusted: adjusted(current),
            };
        }
        let package = exact[0];
        return VersionReport {
            note: newer_than(package).map(|(_, newer)| VersionNote::Older { newer }),
            adjusted: adjusted(package),
        };
    }
    // 違うと言うのは導入済みのパッケージとだけ比べたとき。一部しか当たらないパッケージ（別のアバター向けの
    // バリエーションで、共通のテクスチャだけ当たる、など）との違いは改変の手がかりにならない。
    let installed: Vec<&PackageSizes> = candidates
        .iter()
        .copied()
        .filter(|package| package.verdict == Some(Verdict::Installed))
        .collect();
    let ratio = |package: &PackageSizes| package.stable_same as f64 / package.stable_matched as f64;
    let Some(best) = installed
        .iter()
        .copied()
        .max_by(|a, b| ratio(a).total_cmp(&ratio(b)))
    else {
        return VersionReport::default();
    };
    let versions: HashSet<&str> = installed
        .iter()
        .map(|package| package.source_path.as_str())
        .collect();
    VersionReport {
        note: Some(VersionNote::Differs {
            files: best.stable_matched - best.stable_same,
            versions: versions.len(),
        }),
        adjusted: adjusted(best),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Write;

    pub(crate) fn guid(n: u8) -> String {
        format!("{n:02x}{}", "ab".repeat(15))
    }

    fn tar_header(name: &str, size: u64) -> [u8; 512] {
        let mut header = [0u8; 512];
        header[..name.len()].copy_from_slice(name.as_bytes());
        let size_text = format!("{size:011o}\0");
        header[124..136].copy_from_slice(size_text.as_bytes());
        header[156] = b'0';
        header[257..263].copy_from_slice(b"ustar\0");
        header
    }

    /// （GUID、入る場所、asset の中身。None はフォルダ）から unitypackage を作る。
    pub(crate) fn package(items: &[(String, &str, Option<&[u8]>)]) -> Vec<u8> {
        let mut tar = Vec::new();
        let mut put = |name: String, body: &[u8]| {
            tar.extend_from_slice(&tar_header(&name, body.len() as u64));
            tar.extend_from_slice(body);
            tar.extend(std::iter::repeat_n(0u8, (512 - body.len() % 512) % 512));
        };
        for (guid, path, body) in items {
            put(format!("{guid}/pathname"), format!("{path}\n00").as_bytes());
            put(
                format!("{guid}/asset.meta"),
                format!("fileFormatVersion: 2\nguid: {guid}\n").as_bytes(),
            );
            if let Some(body) = body {
                put(format!("./{guid}/asset"), body);
            }
        }
        tar.extend([0u8; 1024]);
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&tar).unwrap();
        gz.finish().unwrap()
    }

    fn never() -> bool {
        false
    }

    fn far() -> Instant {
        Instant::now() + Duration::from_secs(60)
    }

    #[test]
    fn guids_parse_and_print() {
        let text = guid(7);
        let parsed = parse_guid(text.as_bytes()).unwrap();
        assert_eq!(guid_text(&parsed), text);
        assert_eq!(parse_guid(text.to_uppercase().as_bytes()), Some(parsed));
        assert!(parse_guid(b"xyz").is_none());
        assert!(parse_guid(&[b'g'; 32]).is_none());
        assert!(is_builtin_guid(
            &parse_guid(b"0000000000000000f000000000000000").unwrap()
        ));
        assert!(!is_builtin_guid(&parsed));
    }

    #[test]
    fn package_reading_collects_files_folders_and_outside_refs() {
        let material = format!(
            "%YAML 1.1\n--- !u!21 &2100000\nMaterial:\n  m_Shader: {{fileID: 4800000, guid: {}, type: 3}}\n  m_Tex: {{fileID: 2800000, guid: {}, type: 3}}\n  m_Std: {{fileID: 46, guid: 0000000000000000f000000000000000, type: 0}}\n",
            guid(90),
            guid(2)
        );
        let bytes = package(&[
            (guid(1), "Assets/Shop", None),
            (guid(2), "Assets/Shop/Tex.PNG", Some(b"\x89PNG....")),
            (guid(3), "Assets/Shop/Mat.mat", Some(material.as_bytes())),
            (guid(4), "Packages/com.x/Runtime.cs", Some(b"class X {}")),
        ]);
        let index = read_package(bytes.as_slice(), far()).unwrap();
        assert!(index.complete);
        assert_eq!(index.assets.len(), 3);
        assert_eq!(index.file_count(), 2);
        let tex = index
            .assets
            .iter()
            .find(|a| guid_text(&a.guid) == guid(2))
            .unwrap();
        assert_eq!(tex.ext, "png");
        assert_eq!(tex.size, Some(8));
        assert!(
            index
                .assets
                .iter()
                .any(|a| guid_text(&a.guid) == guid(1) && a.size.is_none())
        );
        // 自分の GUID（Tex）と標準のものは外への参照に入らない。
        assert_eq!(
            index.refs.iter().map(guid_text).collect::<Vec<_>>(),
            [guid(90)]
        );
    }

    #[test]
    fn broken_and_odd_packages() {
        assert!(read_package(&b"not gzip"[..], far()).is_err());
        let bytes = package(&[(guid(1), "Assets/A.png", Some(b"x"))]);
        assert!(read_package(&bytes[..bytes.len() / 2], far()).is_err());
        // 期限を過ぎていたら途中で止め、一部だけとする。
        let late = read_package(bytes.as_slice(), Instant::now()).unwrap();
        assert!(!late.complete);
        assert_eq!(extension_of("Assets/a.b/c"), "");
        assert_eq!(extension_of("Assets/.hidden"), "");
        assert_eq!(extension_of("Assets/x.FBX"), "fbx");
    }

    #[test]
    fn loose_zips_list_importable_files_by_name_and_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Textures.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, body) in [
            ("Tex/Body_Main.PNG", &b"body-texture"[..]),
            ("Tex/Sub/Body_Main.png", &b"body-texture"[..]),
            ("Model/Hair.fbx", &b"fbx"[..]),
            ("readme.txt", &b"hello"[..]),
            ("Tex/empty.png", &b""[..]),
            ("__MACOSX/Tex/._Body_Main.png", &b"metadata"[..]),
        ] {
            zip.start_file(name, options).unwrap();
            zip.write_all(body).unwrap();
        }
        zip.add_directory("Tex/Folder.png/", options).unwrap();
        zip.finish().unwrap();
        // 名前は小文字のファイル名だけ。大きさは展開後。同じ名前と大きさは 1 つにする。
        assert_eq!(
            loose_files(&path).unwrap(),
            [
                LooseFile {
                    name: "body_main.png".into(),
                    size: 12
                },
                LooseFile {
                    name: "hair.fbx".into(),
                    size: 3
                },
            ]
        );
        assert_eq!(loose_key("Assets\\Shop\\Body_Main.PNG"), "body_main.png");
        assert!(loose_files(&dir.path().join("missing.zip")).is_err());
    }

    #[test]
    fn zip_sources_read_every_inner_package() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Shop.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("Shop/Body.unitypackage", options).unwrap();
        zip.write_all(&package(&[(guid(1), "Assets/A.fbx", Some(b"fbx"))]))
            .unwrap();
        zip.start_file("Shop/readme.txt", options).unwrap();
        zip.write_all(b"hello").unwrap();
        zip.start_file("Shop/lilToon.UnityPackage", options)
            .unwrap();
        zip.write_all(&package(&[(
            guid(2),
            "Assets/lilToon/x.shader",
            Some(b"s"),
        )]))
        .unwrap();
        zip.finish().unwrap();
        let found = read_source(&path, &never).unwrap().unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].entry, "Shop/Body.unitypackage");
        assert_eq!(found[1].index.as_ref().unwrap().assets[0].ext, "shader");
        let single = dir.path().join("x.unitypackage");
        std::fs::write(&single, package(&[(guid(3), "Assets/B.png", Some(b"b"))])).unwrap();
        assert_eq!(read_source(&single, &never).unwrap().unwrap()[0].entry, "");
        std::fs::write(dir.path().join("a.txt"), b"x").unwrap();
        assert!(
            read_source(&dir.path().join("a.txt"), &never)
                .unwrap()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn zips_with_too_many_entries_are_not_read_to_the_end() {
        let dir = tempfile::tempdir().unwrap();
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let path = dir.path().join("Many.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file("Body.unitypackage", options).unwrap();
        zip.write_all(&package(&[(guid(1), "Assets/A.fbx", Some(b"fbx"))]))
            .unwrap();
        for index in 0..MAX_ZIP_ENTRIES {
            zip.start_file(format!("Textures/{index}.png"), options)
                .unwrap();
        }
        zip.finish().unwrap();
        let found = read_source(&path, &never).unwrap().unwrap();
        assert_eq!(found.len(), 1);
        assert!(!found[0].index.as_ref().unwrap().complete);
        // unitypackage が 1 つも見えないまま打ち切ったときは、無いとは言わない。
        let none = dir.path().join("None.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&none).unwrap());
        for index in 0..=MAX_ZIP_ENTRIES {
            zip.start_file(format!("Textures/{index}.png"), options)
                .unwrap();
        }
        zip.finish().unwrap();
        assert!(read_source(&none, &never).unwrap().is_err());
    }

    /// unitypackage を `count` 個並べた zip。i 番目は GUID i*2+1・i*2+2 と、`asset` バイトの asset を持つ。
    pub(crate) fn zip_of_packages(path: &Path, count: usize, asset: usize) {
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let body = vec![0u8; asset];
        for index in 0..count {
            let n = (index * 2 + 1) as u8;
            zip.start_file(format!("P{index:04}.unitypackage"), options)
                .unwrap();
            zip.write_all(&package(&[
                (guid(n), "Assets/A.fbx", Some(&body[..])),
                (guid(n.wrapping_add(1)), "Assets/B.png", Some(&body[..])),
            ]))
            .unwrap();
        }
        zip.finish().unwrap();
    }

    fn small(limits: impl FnOnce(&mut Limits)) -> Limits {
        let mut value = Limits::DEFAULT;
        limits(&mut value);
        value
    }

    fn completes(found: &[ReadPackage]) -> Vec<bool> {
        found
            .iter()
            .map(|package| package.index.as_ref().unwrap().complete)
            .collect()
    }

    #[test]
    fn zip_limits_are_shared_by_every_inner_package() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Crafted.zip");
        zip_of_packages(&path, 5, 100);
        // 上限に届かない zip は、これまでどおりすべてを最後まで読む。
        let all = read_source_limited(&path, &Limits::DEFAULT, &never)
            .unwrap()
            .unwrap();
        assert_eq!(completes(&all), [true; 5]);

        // GUID の上限は zip 全体で 1 回分。3 つ目で尽き、後ろは読まず、見つけたものも「一部だけ」。
        let limits = small(|l| l.guids = 5);
        let found = read_source_limited(&path, &limits, &never)
            .unwrap()
            .unwrap();
        assert_eq!(found.len(), 3);
        assert_eq!(completes(&found), [false; 3]);
        let stored: usize = found
            .iter()
            .map(|p| p.index.as_ref().unwrap().assets.len())
            .sum();
        assert!(stored <= 6, "{stored}");

        // 展開後の大きさも zip 全体で 1 回分（パッケージ 1 つで約 4KB）。
        let limits = small(|l| l.unpacked = 6 * 1024);
        let found = read_source_limited(&path, &limits, &never)
            .unwrap()
            .unwrap();
        assert!(found.len() < 5);
        assert!(completes(&found).iter().all(|complete| !complete));

        // 読む unitypackage の数にも上限がある。
        let limits = small(|l| l.zip_packages = 2);
        let found = read_source_limited(&path, &limits, &never)
            .unwrap()
            .unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(completes(&found), [false; 2]);
        // ちょうど上限の数なら、最後まで読んだとする。
        let limits = small(|l| l.zip_packages = 5);
        let found = read_source_limited(&path, &limits, &never)
            .unwrap()
            .unwrap();
        assert_eq!(completes(&found), [true; 5]);

        // 時間も zip 全体で 1 回分。期限を過ぎていたら 1 つも読まず、読めなかったとする。
        let limits = small(|l| l.zip_timeout = Duration::ZERO);
        assert!(
            read_source_limited(&path, &limits, &never)
                .unwrap()
                .is_err()
        );

        // 外への参照の上限も zip 全体で 1 回分（判定には使わないので、打ち切っても「一部」にしない）。
        let material = |target: u8| {
            format!(
                "%YAML 1.1\nMaterial:\n  m_Tex: {{fileID: 1, guid: {}, type: 3}}\n",
                guid(target)
            )
        };
        let refs_zip = dir.path().join("Refs.zip");
        {
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&refs_zip).unwrap());
            for index in 0..3u8 {
                let body = material(200 + index);
                zip.start_file(format!("R{index}.unitypackage"), options)
                    .unwrap();
                zip.write_all(&package(&[(
                    guid(index + 1),
                    "Assets/M.mat",
                    Some(body.as_bytes()),
                )]))
                .unwrap();
            }
            zip.finish().unwrap();
        }
        let limits = small(|l| l.refs = 2);
        let found = read_source_limited(&refs_zip, &limits, &never)
            .unwrap()
            .unwrap();
        let refs: usize = found
            .iter()
            .map(|p| p.index.as_ref().unwrap().refs.len())
            .sum();
        assert_eq!(refs, 2);
        assert_eq!(completes(&found), [true; 3]);
    }

    #[test]
    fn stopping_ends_a_read_midway_without_a_result() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Shop.zip");
        zip_of_packages(&path, 3, 10);
        assert!(read_source(&path, &|| true).is_none());
        let single = dir.path().join("x.unitypackage");
        std::fs::write(&single, package(&[(guid(3), "Assets/B.png", Some(b"b"))])).unwrap();
        assert!(read_source(&single, &|| true).is_none());
        // 大きな項目を読み飛ばしている途中でも、止める指示を確かめる。
        let always = || true;
        let limits = Limits::DEFAULT;
        let mut budget = Budget::new(limits.package_timeout, &limits, &always);
        let zeros = vec![0u8; 16 * 1024 * 1024];
        assert!(!skip(&mut zeros.as_slice(), zeros.len() as u64, &mut budget).unwrap());
        assert!(budget.stopped);
    }

    #[test]
    fn meta_scan_reads_guids_without_following_links() {
        let dir = tempfile::tempdir().unwrap();
        let assets = dir.path().join("Assets").join("Shop");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("A.png"), b"x").unwrap();
        std::fs::write(
            assets.join("A.png.meta"),
            format!("fileFormatVersion: 2\r\nguid: {}\r\n", guid(5)),
        )
        .unwrap();
        std::fs::write(assets.join("broken.meta"), b"nothing").unwrap();
        let scan = scan_metas(&dir.path().join("Assets"), far(), MAX_PROJECT_FILES);
        assert!(scan.complete);
        assert_eq!(scan.files, 2);
        let found = scan
            .found
            .get(&parse_guid(guid(5).as_bytes()).unwrap())
            .unwrap();
        assert!(found.ends_with("A.png"));
        assert_eq!(scan.sizes.get(found), Some(&1));
        let limited = scan_metas(&dir.path().join("Assets"), far(), 1);
        assert!(!limited.complete);
        // たどれないフォルダ（ここでは消えたフォルダ）があれば、最後まで調べたとは言わない。
        let missing = scan_metas(&dir.path().join("Gone"), far(), MAX_PROJECT_FILES);
        assert!(!missing.complete);
    }

    fn sizes(
        path: &str,
        verdict: Verdict,
        stable: (usize, usize),
        other: (usize, usize),
    ) -> PackageSizes {
        PackageSizes {
            verdict: Some(verdict),
            source_path: path.into(),
            stable_matched: stable.0,
            stable_same: stable.1,
            other_matched: other.0,
            other_same: other.1,
        }
    }

    fn files<'a>(list: &'a [(&'a str, &'a str, u64)]) -> impl Fn(&str) -> Option<FileOrder> + 'a {
        move |path| {
            list.iter()
                .find(|(name, _, _)| *name == path)
                .map(|(name, variation, id)| FileOrder {
                    variation: (*variation).into(),
                    downloadable: Some(*id),
                    filename: (*name).into(),
                })
        }
    }

    #[test]
    fn versions_compare_stable_files_only() {
        use Verdict::*;
        let order = [
            ("v1.zip", "", 10),
            ("v2.zip", "", 20),
            ("airi.zip", "Airi", 30),
        ];
        // 新しい版とすべて同じ大きさ。マテリアルの違いは数えるだけ。
        let current = version_report(
            &[
                sizes("v1.zip", Installed, (10, 6), (5, 5)),
                sizes("v2.zip", Installed, (10, 10), (5, 2)),
            ],
            files(&order),
        );
        assert_eq!(
            current,
            VersionReport {
                note: None,
                adjusted: 3
            }
        );
        // 古い版と同じで、新しい版も同じ GUID が入っている。
        let older = version_report(
            &[
                sizes("v1.zip", Installed, (10, 10), (5, 5)),
                sizes("v2.zip", Installed, (10, 6), (5, 5)),
            ],
            files(&order),
        );
        assert_eq!(
            older.note,
            Some(VersionNote::Older {
                newer: "v2.zip".into()
            })
        );
        // 別のバリエーションは版の新旧に数えない。
        let variation = version_report(
            &[
                sizes("v2.zip", Installed, (10, 10), (0, 0)),
                sizes("airi.zip", Installed, (10, 4), (0, 0)),
            ],
            files(&order),
        );
        assert_eq!(variation.note, None);
        // 一部しか入っていない新しいファイル（共通のテクスチャだけ当たる、など）は新しい版と言わない。
        let partial = version_report(
            &[
                sizes("v1.zip", Installed, (10, 10), (0, 0)),
                sizes("v2.zip", Partial, (3, 1), (0, 0)),
            ],
            files(&order),
        );
        assert_eq!(partial.note, None);
        // 並びが分からなければ、古いとは言わない。
        let unknown = version_report(
            &[
                sizes("v1.zip", Installed, (10, 10), (0, 0)),
                sizes("v2.zip", Installed, (10, 6), (0, 0)),
            ],
            |_| None,
        );
        assert_eq!(unknown.note, None);
        // どの版とも違うところがある。いちばん合う版との違いを数える。
        let differs = version_report(
            &[
                sizes("v1.zip", Installed, (10, 6), (4, 1)),
                sizes("v2.zip", Installed, (10, 8), (4, 3)),
            ],
            files(&order),
        );
        assert_eq!(
            differs,
            VersionReport {
                note: Some(VersionNote::Differs {
                    files: 2,
                    versions: 2
                }),
                adjusted: 1
            }
        );
        // 一部しか当たらないパッケージだけなら、違うとは言わない。
        assert_eq!(
            version_report(&[sizes("airi.zip", Partial, (3, 1), (2, 0))], files(&order)),
            VersionReport::default()
        );
        // 編集されにくい種類が入っていない・入っていないパッケージだけ・同梱版は比べない。
        for packages in [
            [sizes("v1.zip", Installed, (0, 0), (5, 1))],
            [sizes("v1.zip", Missing, (1, 0), (0, 0))],
            [sizes("v1.zip", Bundled, (5, 1), (0, 0))],
        ] {
            assert_eq!(
                version_report(&packages, files(&order)),
                VersionReport::default()
            );
        }
    }

    #[test]
    fn verdicts_follow_the_measured_thresholds() {
        let counts = |unique, unique_matched, vpm_owned, files| Counts {
            unique,
            unique_matched,
            vpm_owned,
            files,
        };
        assert_eq!(verdict(counts(100, 100, 0, 100)), Verdict::Installed);
        assert_eq!(verdict(counts(79, 43, 0, 79)), Verdict::Partial);
        assert_eq!(verdict(counts(35, 1, 0, 35)), Verdict::Missing);
        assert_eq!(verdict(counts(0, 0, 0, 10)), Verdict::Unknown);
        assert_eq!(verdict(counts(0, 0, 361, 367)), Verdict::Bundled);
        assert_eq!(verdict(counts(10, 0, 0, 0)), Verdict::Missing);
        assert_eq!(
            product_verdict(&[Verdict::Bundled, Verdict::Missing, Verdict::Installed]),
            Verdict::Installed
        );
        assert_eq!(product_verdict(&[Verdict::Bundled]), Verdict::Bundled);
        assert_eq!(product_verdict(&[]), Verdict::Unknown);
    }
}
