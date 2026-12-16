//! UnityPackage（gzip した tar）の事前構造検査と本文解析。
//!
//! 入力ストリームを展開先ディスクへ書かず、上限と中断判定（`stop`）のもとで最大 2 パス走査し、
//! tar/gzip の整合性・配置先パスの一意性・コードやプラグイン等の所見を集める。
//! 既存の GUID 索引（`unity_index`）とは独立しており、エラー文言に入力由来の文字列を含めない。

use flate2::bufread::GzDecoder;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Read};
use std::rc::Rc;
use unicode_normalization::UnicodeNormalization;

mod content;
pub(crate) use content::{Content, Fingerprint};

/// 検査で見つかった所見の要約（規則単位）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub(crate) struct Finding {
    /// 英語の規則 ID。
    pub kind: String,
    /// 利用者向けの短い日本語ラベル。
    pub label: String,
    /// 該当した総件数（`paths` の省略件数を含めた実数）。
    pub count: usize,
    /// 表示用の代表相対パス（辞書順・上限件数まで）。
    pub paths: Vec<String>,
    /// 本人確認が必要なら `true`、情報表示のみなら `false`。
    pub review: bool,
}

type Guid = [u8; 16];

/// 既定の走査上限。
#[derive(Clone, Copy, Debug)]
struct Limits {
    /// gzip 展開後の合計バイト数上限（tar ヘッダー・本文・パディング・終端ゼロブロックを含む）。
    max_unpacked_bytes: u64,
    /// 1 パッケージ内の GUID 上限。
    max_guids: usize,
    /// 1 パッケージ内の tar 項目数上限（ディレクトリ・拡張ヘッダーを含む）。
    max_tar_entries: usize,
    /// `pathname` 1 件あたりの最大バイト数。
    max_pathname_bytes: u64,
    /// GNU LongName / PAX 拡張ヘッダー 1 件あたりの最大バイト数。
    max_ext_header_bytes: u64,
    /// `asset` 未到着の候補表示パス文字列を保持できる合計バイト上限。
    max_pending_path_bytes: usize,
    /// 所見 1 規則あたりに保持する代表パス数の上限。
    max_finding_paths: usize,
}

impl Limits {
    const DEFAULT: Self = Self {
        max_unpacked_bytes: 16 * 1024 * 1024 * 1024,
        max_guids: 200_000,
        max_tar_entries: 1_000_000,
        max_pathname_bytes: 4096,
        max_ext_header_bytes: 16 * 1024,
        max_pending_path_bytes: 16 * 1024 * 1024,
        max_finding_paths: 20,
    };
}

/// gzip ヘッダー（FEXTRA/FNAME/FCOMMENT を含む）の最大バイト数。
const MAX_GZIP_HEADER_BYTES: usize = 64 * 1024;
/// ストリーム読み飛ばし・終端ゼロ検査のチャンク長（`stop` 応答性を保つため 64 KiB）。
const IO_CHUNK_BYTES: usize = 64 * 1024;
/// 表示用に保持する 1 パスあたりの最大文字数。
const MAX_DISPLAY_PATH_CHARS: usize = 400;

const ERR_CANCELLED: &str = "検査が中断されました";
const ERR_READ_FAILED: &str = "Unity パッケージを読み取れませんでした";
const ERR_INVALID_FORMAT: &str = "Unity パッケージの形式が正しくありません";
const ERR_TRAILING_DATA: &str = "Unity パッケージの終端に不正なデータがあります";
const ERR_UNSUPPORTED_TAR: &str = "未対応の tar 拡張が含まれるため、確認できません";
const ERR_INVALID_PATH: &str = "配置先を一意に確認できないため、このパッケージは渡せません";
const ERR_DUPLICATE_ENTRY: &str = "重複または矛盾する項目が含まれるため、確認できません";
const ERR_MISSING_PATHNAME: &str = "配置先が欠けた項目が含まれるため、確認できません";
const ERR_LIMIT_EXCEEDED: &str = "上限に達したため、配置先を最後まで確認できませんでした";

const FLAG_PATHNAME: u8 = 1 << 0;
const FLAG_ASSET: u8 = 1 << 1;
const FLAG_META: u8 = 1 << 2;
const FLAG_PREVIEW: u8 = 1 << 3;
const FLAG_PATH_IS_ASSETS_ROOT: u8 = 1 << 4;

/// 規則の定義（出力順はこの配列順で固定。要確認を先、情報を後に並べる）。
#[derive(Clone, Copy, Debug)]
struct RuleSpec {
    bit: u16,
    kind: &'static str,
    label: &'static str,
    review: bool,
}

const RULE_OUTSIDE_ASSETS: u16 = 1 << 0;
const RULE_EDITOR_SCRIPT: u16 = 1 << 1;
const RULE_DLL: u16 = 1 << 2;
const RULE_NATIVE_PLUGIN: u16 = 1 << 3;
const RULE_EXECUTABLE: u16 = 1 << 4;
const RULE_BUILD_CONFIG: u16 = 1 << 5;
const RULE_CSHARP_SCRIPT: u16 = 1 << 6;
const RULE_ASSEMBLY_DEF: u16 = 1 << 7;
const RULE_SHADER: u16 = 1 << 8;
const RULE_BLEND: u16 = 1 << 9;

const RULES: &[RuleSpec] = &[
    RuleSpec {
        bit: RULE_OUTSIDE_ASSETS,
        kind: "outside_assets",
        label: "Assets 外への配置",
        review: true,
    },
    RuleSpec {
        bit: RULE_EDITOR_SCRIPT,
        kind: "editor_script",
        label: "エディター用スクリプト",
        review: true,
    },
    RuleSpec {
        bit: RULE_DLL,
        kind: "dll",
        label: "DLL（C# 静的解析の対象外）",
        review: true,
    },
    RuleSpec {
        bit: RULE_NATIVE_PLUGIN,
        kind: "native_plugin",
        label: "ネイティブプラグイン候補（C# 静的解析の対象外）",
        review: true,
    },
    RuleSpec {
        bit: RULE_EXECUTABLE,
        kind: "executable",
        label: "実行形式・スクリプト・ショートカット（.url など）",
        review: true,
    },
    RuleSpec {
        bit: RULE_BUILD_CONFIG,
        kind: "build_config",
        label: "ビルド・コンパイル設定",
        review: true,
    },
    RuleSpec {
        bit: RULE_BLEND,
        kind: "external_conversion",
        label: "Blender による外部変換が行われる可能性があります",
        review: true,
    },
    RuleSpec {
        bit: RULE_CSHARP_SCRIPT,
        kind: "csharp_script",
        label: "C# スクリプト",
        review: false,
    },
    RuleSpec {
        bit: RULE_ASSEMBLY_DEF,
        kind: "assembly_definition",
        label: "アセンブリ定義",
        review: false,
    },
    RuleSpec {
        bit: RULE_SHADER,
        kind: "shader",
        label: "シェーダー",
        review: false,
    },
];

/// UnityPackage ストリームを最後まで検査し、所見を規則ごとにまとめて返す。
///
/// 構造不正・破損・未対応拡張・配置先競合・上限到達・中断（`stop`）はいずれも `Err` とする。
#[cfg(test)]
pub(crate) fn inspect(reader: impl Read, stop: &dyn Fn() -> bool) -> Result<Vec<Finding>, String> {
    inspect_with_limits(reader, stop, &Limits::DEFAULT)
}

#[cfg(test)]
fn inspect_with_limits(
    reader: impl Read,
    stop: &dyn Fn() -> bool,
    limits: &Limits,
) -> Result<Vec<Finding>, String> {
    let mut remaining = limits.max_unpacked_bytes;
    inspect_budgeted(reader, stop, limits, &mut remaining, None)
}

#[cfg(test)]
pub(crate) fn inspect_selected(
    reader: impl Read,
    stop: &dyn Fn() -> bool,
    remaining: &mut u64,
) -> Result<Vec<Finding>, String> {
    inspect_budgeted(reader, stop, &Limits::DEFAULT, remaining, None)
}

/// 各パスで同じ構造検査・展開予算を通す。圧縮入力の再照合は呼び出し側が担う。
pub(crate) fn inspect_pass(
    reader: impl Read,
    stop: &dyn Fn() -> bool,
    remaining: &mut u64,
    content: &mut Content,
) -> Result<Vec<Finding>, String> {
    content.begin()?;
    let findings = inspect_budgeted(reader, stop, &Limits::DEFAULT, remaining, Some(content))?;
    content.complete();
    Ok(findings)
}

fn inspect_budgeted(
    reader: impl Read,
    stop: &dyn Fn() -> bool,
    limits: &Limits,
    remaining: &mut u64,
    content: Option<&mut Content>,
) -> Result<Vec<Finding>, String> {
    if stop() {
        return Err(ERR_CANCELLED.to_string());
    }

    let stopped = Rc::new(Cell::new(false));
    let mut raw = BufReader::with_capacity(
        IO_CHUNK_BYTES,
        StopReader {
            inner: reader,
            stop,
            stopped: Rc::clone(&stopped),
        },
    );

    // RFC 1952 の gzip ヘッダーを先に有界で読み、巨大な FNAME/FCOMMENT によるメモリ消費を防ぐ。
    let header_prefix = read_gzip_header(&mut raw, stop, &stopped)?;
    let chained =
        BufReader::with_capacity(IO_CHUNK_BYTES, io::Cursor::new(header_prefix).chain(raw));
    let mut gz = GzDecoder::new(chained);

    let limits = Limits {
        max_unpacked_bytes: limits.max_unpacked_bytes.min(*remaining),
        ..*limits
    };
    let mut scanner = Scanner::new(&limits, stop, &stopped, content);
    // 宣言サイズは読み出し前の検証専用。失敗時にも次のパッケージには実読取分だけ課金する。
    let mut counted = Counted(&mut gz, 0);
    let result = scanner.scan_tar(&mut counted);
    *remaining = remaining.saturating_sub(counted.1);
    result?;

    // GzDecoder が EOF に達して CRC32 / ISIZE を検証した直後、後続の余剰バイトや連結 gzip を拒否する。
    let mut tail = gz.into_inner();
    ensure_no_trailing_bytes(&mut tail, stop, &stopped)?;

    scanner.finish()
}

/// 読み込みごとに中断判定を行うラッパー。
struct Counted<R>(R, u64);
impl<R: Read> Read for Counted<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        self.1 = self.1.saturating_add(n as u64);
        Ok(n)
    }
}

struct StopReader<'a, R> {
    inner: R,
    stop: &'a dyn Fn() -> bool,
    stopped: Rc<Cell<bool>>,
}

impl<R: Read> Read for StopReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.stopped.get() || (self.stop)() {
            self.stopped.set(true);
            return Err(io::Error::other("cancelled"));
        }
        self.inner.read(buf)
    }
}

fn check_stop(stop: &dyn Fn() -> bool, stopped: &Cell<bool>) -> Result<(), String> {
    if stopped.get() || stop() {
        stopped.set(true);
        return Err(ERR_CANCELLED.to_string());
    }
    Ok(())
}

fn map_read_err(err: io::Error, stop: &dyn Fn() -> bool, stopped: &Cell<bool>) -> String {
    if stopped.get() || stop() {
        stopped.set(true);
        return ERR_CANCELLED.to_string();
    }
    match err.kind() {
        io::ErrorKind::InvalidData | io::ErrorKind::InvalidInput | io::ErrorKind::UnexpectedEof => {
            ERR_INVALID_FORMAT.to_string()
        }
        _ => ERR_READ_FAILED.to_string(),
    }
}

fn read_exact_raw<R: Read>(
    reader: &mut R,
    buf: &mut [u8],
    stop: &dyn Fn() -> bool,
    stopped: &Cell<bool>,
) -> Result<(), String> {
    let mut filled = 0;
    while filled < buf.len() {
        check_stop(stop, stopped)?;
        match reader.read(&mut buf[filled..]) {
            Ok(0) => return Err(ERR_INVALID_FORMAT.to_string()),
            Ok(n) => filled += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(map_read_err(err, stop, stopped)),
        }
    }
    Ok(())
}

fn read_gzip_header<R: BufRead>(
    reader: &mut R,
    stop: &dyn Fn() -> bool,
    stopped: &Cell<bool>,
) -> Result<Vec<u8>, String> {
    let mut fixed = [0u8; 10];
    read_exact_raw(reader, &mut fixed, stop, stopped)?;
    if fixed[0] != 0x1f || fixed[1] != 0x8b || fixed[2] != 0x08 || (fixed[3] & 0xe0) != 0 {
        return Err(ERR_INVALID_FORMAT.to_string());
    }
    let flags = fixed[3];
    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(&fixed);

    // FEXTRA
    if flags & 0x04 != 0 {
        let mut xlen_bytes = [0u8; 2];
        read_exact_raw(reader, &mut xlen_bytes, stop, stopped)?;
        let xlen = u16::from_le_bytes(xlen_bytes) as usize;
        if out.len() + 2 + xlen > MAX_GZIP_HEADER_BYTES {
            return Err(ERR_LIMIT_EXCEEDED.to_string());
        }
        out.extend_from_slice(&xlen_bytes);
        let start = out.len();
        out.resize(start + xlen, 0);
        read_exact_raw(reader, &mut out[start..], stop, stopped)?;
    }

    // FNAME / FCOMMENT（NUL 終端）
    for mask in [0x08u8, 0x10u8] {
        if flags & mask != 0 {
            read_nul_terminated_bounded(reader, &mut out, MAX_GZIP_HEADER_BYTES, stop, stopped)?;
        }
    }

    // FHCRC
    if flags & 0x02 != 0 {
        if out.len() + 2 > MAX_GZIP_HEADER_BYTES {
            return Err(ERR_LIMIT_EXCEEDED.to_string());
        }
        let mut crc16 = [0u8; 2];
        read_exact_raw(reader, &mut crc16, stop, stopped)?;
        out.extend_from_slice(&crc16);
    }

    Ok(out)
}

fn read_nul_terminated_bounded<R: BufRead>(
    reader: &mut R,
    out: &mut Vec<u8>,
    max_total: usize,
    stop: &dyn Fn() -> bool,
    stopped: &Cell<bool>,
) -> Result<(), String> {
    loop {
        check_stop(stop, stopped)?;
        let chunk = match reader.fill_buf() {
            Ok([]) => return Err(ERR_INVALID_FORMAT.to_string()),
            Ok(buf) => buf,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(map_read_err(err, stop, stopped)),
        };
        if let Some(pos) = chunk.iter().position(|&b| b == 0) {
            let take = pos + 1;
            if out.len() + take > max_total {
                return Err(ERR_LIMIT_EXCEEDED.to_string());
            }
            out.extend_from_slice(&chunk[..take]);
            reader.consume(take);
            return Ok(());
        }
        let take = chunk.len();
        if out.len() + take > max_total {
            return Err(ERR_LIMIT_EXCEEDED.to_string());
        }
        out.extend_from_slice(chunk);
        reader.consume(take);
    }
}

fn ensure_no_trailing_bytes<R: BufRead>(
    reader: &mut R,
    stop: &dyn Fn() -> bool,
    stopped: &Cell<bool>,
) -> Result<(), String> {
    loop {
        check_stop(stop, stopped)?;
        match reader.fill_buf() {
            Ok([]) => return Ok(()),
            Ok(_) => return Err(ERR_TRAILING_DATA.to_string()),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(map_read_err(err, stop, stopped)),
        }
    }
}

#[derive(Default)]
struct GuidState {
    seen_files: u8,
    pending_file_rules: u16,
    pending_display_path: Option<Box<str>>,
}

#[derive(Default)]
struct RuleAccumulator {
    count: usize,
    paths: BTreeSet<String>,
}

impl RuleAccumulator {
    fn record(&mut self, display_path: &str, max_paths: usize) {
        self.count += 1;
        if max_paths == 0 {
            return;
        }
        if self.paths.len() < max_paths {
            self.paths.insert(display_path.to_string());
        } else {
            let should_insert = self
                .paths
                .last()
                .is_some_and(|last| display_path < last.as_str());
            if should_insert && self.paths.insert(display_path.to_string()) {
                self.paths.pop_last();
            }
        }
    }
}

#[derive(Default)]
struct PaxOverrides {
    path: Option<String>,
    size: Option<u64>,
}

struct Scanner<'a> {
    content: Option<&'a mut Content>,
    limits: &'a Limits,
    stop: &'a dyn Fn() -> bool,
    stopped: &'a Cell<bool>,
    unpacked_bytes: u64,
    tar_entries: usize,
    entries: HashMap<Guid, GuidState>,
    seen_dest_paths: HashSet<[u8; 32]>,
    pending_path_bytes: usize,
    accumulators: [RuleAccumulator; RULES.len()],
}

impl<'a> Scanner<'a> {
    fn new(
        limits: &'a Limits,
        stop: &'a dyn Fn() -> bool,
        stopped: &'a Cell<bool>,
        content: Option<&'a mut Content>,
    ) -> Self {
        Self {
            content,
            limits,
            stop,
            stopped,
            unpacked_bytes: 0,
            tar_entries: 0,
            entries: HashMap::new(),
            seen_dest_paths: HashSet::new(),
            pending_path_bytes: 0,
            accumulators: std::array::from_fn(|_| RuleAccumulator::default()),
        }
    }

    fn charge_unpacked(&mut self, bytes: u64) -> Result<(), String> {
        self.unpacked_bytes = self.unpacked_bytes.saturating_add(bytes);
        if self.unpacked_bytes > self.limits.max_unpacked_bytes {
            return Err(ERR_LIMIT_EXCEEDED.to_string());
        }
        Ok(())
    }

    fn record_rules(&mut self, mask: u16, display_path: &str) {
        for (idx, rule) in RULES.iter().enumerate() {
            if mask & rule.bit != 0 {
                self.accumulators[idx].record(display_path, self.limits.max_finding_paths);
            }
        }
    }

    fn scan_tar<R: Read>(&mut self, reader: &mut R) -> Result<(), String> {
        let mut long_name: Option<String> = None;
        let mut icon = false;
        let mut pax: Option<PaxOverrides> = None;

        loop {
            check_stop(self.stop, self.stopped)?;
            let Some(header) = self.read_header_block(reader)? else {
                if long_name.is_some() || pax.is_some() {
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                break;
            };
            self.charge_unpacked(512)?;

            if header.iter().all(|&b| b == 0) {
                if long_name.is_some() || pax.is_some() {
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                self.drain_trailing_zeros(reader, 512)?;
                break;
            }

            self.tar_entries += 1;
            if self.tar_entries > self.limits.max_tar_entries {
                return Err(ERR_LIMIT_EXCEEDED.to_string());
            }

            verify_tar_checksum(&header)?;

            let typeflag = header[156];
            let header_size = parse_tar_size(&header[124..136])?;
            let size = match pax.as_ref().and_then(|p| p.size) {
                Some(override_size) => override_size,
                None => header_size,
            };
            let padded = size
                .checked_next_multiple_of(512)
                .ok_or_else(|| ERR_LIMIT_EXCEEDED.to_string())?;
            self.charge_unpacked(padded)?;

            // GNU LongName ('L')
            if typeflag == b'L' {
                if long_name.is_some() || pax.is_some() {
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                if size == 0 || size > self.limits.max_ext_header_bytes {
                    return Err(if size == 0 {
                        ERR_INVALID_FORMAT
                    } else {
                        ERR_LIMIT_EXCEEDED
                    }
                    .to_string());
                }
                let body = self.read_entry_body(reader, size, padded)?;
                long_name = Some(parse_gnu_long_name(&body)?);
                continue;
            }

            // PAX 拡張ヘッダー ('x')
            if typeflag == b'x' {
                if long_name.is_some() || pax.is_some() {
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                if size == 0 || size > self.limits.max_ext_header_bytes {
                    return Err(if size == 0 {
                        ERR_INVALID_FORMAT
                    } else {
                        ERR_LIMIT_EXCEEDED
                    }
                    .to_string());
                }
                let body = self.read_entry_body(reader, size, padded)?;
                pax = Some(parse_pax_header(&body, self.limits.max_ext_header_bytes)?);
                continue;
            }

            let pax_taken = pax.take();
            let long_taken = long_name.take();
            let name = match (long_taken, pax_taken.and_then(|p| p.path)) {
                (Some(_), Some(_)) => return Err(ERR_DUPLICATE_ENTRY.to_string()),
                (Some(n), None) | (None, Some(n)) => n,
                (None, None) => parse_header_name(&header)?,
            };

            match typeflag {
                b'5' => {
                    if size != 0 {
                        return Err(ERR_INVALID_FORMAT.to_string());
                    }
                    validate_tar_dir_name(&name)?;
                }
                b'0' | 0 => {
                    if name.ends_with('/') {
                        // V7 tar のディレクトリ表現
                        if size != 0 {
                            return Err(ERR_INVALID_FORMAT.to_string());
                        }
                        validate_tar_dir_name(&name)?;
                    } else {
                        if matches!(name.as_str(), ".icon.png" | "./.icon.png") {
                            if icon {
                                return Err(ERR_DUPLICATE_ENTRY.into());
                            }
                            icon = true;
                            self.skip_exact(reader, padded)?;
                            continue;
                        }
                        let (guid, leaf) = parse_tar_file_name(&name)?;
                        self.handle_file_entry(reader, guid, leaf, size, padded)?;
                    }
                }
                b'1' | b'2' => return Err(ERR_INVALID_PATH.to_string()),
                _ => return Err(ERR_UNSUPPORTED_TAR.to_string()),
            }
        }

        Ok(())
    }

    fn read_header_block<R: Read>(&mut self, reader: &mut R) -> Result<Option<[u8; 512]>, String> {
        let mut header = [0u8; 512];
        let mut filled = 0;
        while filled < header.len() {
            check_stop(self.stop, self.stopped)?;
            match reader.read(&mut header[filled..]) {
                Ok(0) => {
                    if filled == 0 {
                        return Ok(None);
                    }
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                Ok(n) => filled += n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(map_read_err(err, self.stop, self.stopped)),
            }
        }
        Ok(Some(header))
    }

    fn drain_trailing_zeros<R: Read>(
        &mut self,
        reader: &mut R,
        initial_zero_bytes: u64,
    ) -> Result<(), String> {
        let mut total_zero_bytes = initial_zero_bytes;
        let mut buf = [0u8; IO_CHUNK_BYTES];
        loop {
            check_stop(self.stop, self.stopped)?;
            match reader.read(&mut buf) {
                Ok(0) => {
                    if total_zero_bytes % 512 != 0 {
                        return Err(ERR_INVALID_FORMAT.to_string());
                    }
                    return Ok(());
                }
                Ok(n) => {
                    self.charge_unpacked(n as u64)?;
                    if buf[..n].iter().any(|&b| b != 0) {
                        return Err(ERR_TRAILING_DATA.to_string());
                    }
                    total_zero_bytes = total_zero_bytes.saturating_add(n as u64);
                }
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(map_read_err(err, self.stop, self.stopped)),
            }
        }
    }

    fn read_entry_body<R: Read>(
        &mut self,
        reader: &mut R,
        size: u64,
        padded: u64,
    ) -> Result<Vec<u8>, String> {
        let size_usize = usize::try_from(size).map_err(|_| ERR_LIMIT_EXCEEDED.to_string())?;
        let mut body = vec![0u8; size_usize];
        let mut filled = 0;
        while filled < size_usize {
            check_stop(self.stop, self.stopped)?;
            match reader.read(&mut body[filled..]) {
                Ok(0) => return Err(ERR_INVALID_FORMAT.to_string()),
                Ok(n) => filled += n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(map_read_err(err, self.stop, self.stopped)),
            }
        }
        self.skip_exact(reader, padded - size)?;
        Ok(body)
    }

    fn skip_exact<R: Read>(&mut self, reader: &mut R, mut remaining: u64) -> Result<(), String> {
        let mut buf = [0u8; IO_CHUNK_BYTES];
        while remaining > 0 {
            check_stop(self.stop, self.stopped)?;
            let step = (remaining as usize).min(buf.len());
            match reader.read(&mut buf[..step]) {
                Ok(0) => return Err(ERR_INVALID_FORMAT.to_string()),
                Ok(n) => remaining -= n as u64,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(map_read_err(err, self.stop, self.stopped)),
            }
        }
        Ok(())
    }

    fn handle_file_entry<R: Read>(
        &mut self,
        reader: &mut R,
        guid: Guid,
        leaf: TarLeaf,
        size: u64,
        padded: u64,
    ) -> Result<(), String> {
        if !self.entries.contains_key(&guid) && self.entries.len() >= self.limits.max_guids {
            return Err(ERR_LIMIT_EXCEEDED.to_string());
        }

        match leaf {
            TarLeaf::Pathname => {
                if size == 0 {
                    return Err(ERR_INVALID_PATH.to_string());
                }
                if size > self.limits.max_pathname_bytes {
                    return Err(ERR_LIMIT_EXCEEDED.to_string());
                }
                let body = self.read_entry_body(reader, size, padded)?;
                let path = parse_pathname(&body)?;
                let dest_hash = canonical_path_hash(&path);
                if !self.seen_dest_paths.insert(dest_hash) {
                    return Err(ERR_INVALID_PATH.to_string());
                }

                let is_assets_root = path == "Assets";
                let outside_always = !is_assets_root && !path.starts_with("Assets/");
                let file_rules = classify_file_path(&path);
                let needs_display = outside_always || file_rules != 0;
                let display = if needs_display {
                    Some(format_display_path(&path))
                } else {
                    None
                };

                let (has_asset, record_now_mask) = {
                    let state = self.entries.entry(guid).or_default();
                    if state.seen_files & FLAG_PATHNAME != 0 {
                        return Err(ERR_DUPLICATE_ENTRY.to_string());
                    }
                    state.seen_files |= FLAG_PATHNAME;
                    if is_assets_root {
                        state.seen_files |= FLAG_PATH_IS_ASSETS_ROOT;
                    }
                    let has_asset = state.seen_files & FLAG_ASSET != 0;
                    let mut mask = 0u16;
                    if outside_always || (is_assets_root && has_asset) {
                        mask |= RULE_OUTSIDE_ASSETS;
                    }
                    if has_asset {
                        mask |= file_rules;
                    } else if file_rules != 0 {
                        let pending = display.as_deref().unwrap_or_default();
                        self.pending_path_bytes =
                            self.pending_path_bytes.saturating_add(pending.len());
                        if self.pending_path_bytes > self.limits.max_pending_path_bytes {
                            return Err(ERR_LIMIT_EXCEEDED.to_string());
                        }
                        state.pending_file_rules = file_rules;
                        state.pending_display_path = Some(pending.into());
                    }
                    (has_asset, mask)
                };

                if record_now_mask != 0 {
                    let display_ref = if is_assets_root && has_asset && display.is_none() {
                        "Assets"
                    } else {
                        display.as_deref().unwrap_or_default()
                    };
                    self.record_rules(record_now_mask, display_ref);
                }
                if let Some(content) = &mut self.content {
                    content.pathname(guid, path, self.stop)?;
                }
            }
            TarLeaf::Asset => {
                if self
                    .entries
                    .get(&guid)
                    .is_some_and(|state| state.seen_files & FLAG_ASSET != 0)
                {
                    return Err(ERR_DUPLICATE_ENTRY.into());
                }
                let consumed = match &mut self.content {
                    Some(content) => content.asset(reader, guid, size, self.stop, self.stopped)?,
                    None => 0,
                };
                self.skip_exact(reader, padded - consumed)?;
                let mut record_mask = 0u16;
                let mut record_path: Option<Box<str>> = None;
                let mut record_assets_root = false;
                {
                    let state = self.entries.entry(guid).or_default();
                    state.seen_files |= FLAG_ASSET;
                    if state.seen_files & FLAG_PATHNAME != 0 {
                        if state.seen_files & FLAG_PATH_IS_ASSETS_ROOT != 0 {
                            record_assets_root = true;
                        }
                        if state.pending_file_rules != 0 {
                            record_mask = state.pending_file_rules;
                            state.pending_file_rules = 0;
                            record_path = state.pending_display_path.take();
                            if let Some(ref p) = record_path {
                                self.pending_path_bytes =
                                    self.pending_path_bytes.saturating_sub(p.len());
                            }
                        }
                    }
                }
                if record_assets_root {
                    self.record_rules(RULE_OUTSIDE_ASSETS, "Assets");
                }
                if record_mask != 0 {
                    self.record_rules(record_mask, record_path.as_deref().unwrap_or_default());
                }
            }
            TarLeaf::AssetMeta => {
                if let Some(content) = &mut self.content {
                    let consumed = content.meta(reader, guid, size, self.stop, self.stopped)?;
                    self.skip_exact(reader, padded - consumed)?;
                } else {
                    self.skip_exact(reader, padded)?;
                }
                let state = self.entries.entry(guid).or_default();
                if state.seen_files & FLAG_META != 0 {
                    return Err(ERR_DUPLICATE_ENTRY.to_string());
                }
                state.seen_files |= FLAG_META;
            }
            TarLeaf::PreviewPng => {
                self.skip_exact(reader, padded)?;
                let state = self.entries.entry(guid).or_default();
                if state.seen_files & FLAG_PREVIEW != 0 {
                    return Err(ERR_DUPLICATE_ENTRY.to_string());
                }
                state.seen_files |= FLAG_PREVIEW;
            }
        }
        Ok(())
    }

    fn finish(self) -> Result<Vec<Finding>, String> {
        if self.entries.is_empty() {
            return Err(ERR_INVALID_FORMAT.into());
        }
        for (idx, state) in self.entries.values().enumerate() {
            if idx % 1024 == 0 {
                check_stop(self.stop, self.stopped)?;
            }
            let has_pathname = state.seen_files & FLAG_PATHNAME != 0;
            let has_other = state.seen_files & (FLAG_ASSET | FLAG_META | FLAG_PREVIEW) != 0;
            if has_other && !has_pathname {
                return Err(ERR_MISSING_PATHNAME.to_string());
            }
        }

        let mut findings = Vec::new();
        for (rule, acc) in RULES.iter().zip(self.accumulators.into_iter()) {
            if acc.count > 0 {
                findings.push(Finding {
                    kind: rule.kind.to_string(),
                    label: rule.label.to_string(),
                    count: acc.count,
                    paths: acc.paths.into_iter().collect(),
                    review: rule.review,
                });
            }
        }
        Ok(findings)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TarLeaf {
    Pathname,
    Asset,
    AssetMeta,
    PreviewPng,
}

fn parse_guid(text: &[u8]) -> Option<Guid> {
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

fn verify_tar_checksum(header: &[u8; 512]) -> Result<(), String> {
    let field = &header[148..156];
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    let text = std::str::from_utf8(&field[..end])
        .map_err(|_| ERR_INVALID_FORMAT.to_string())?
        .trim_matches(' ');
    if text.is_empty() || !text.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
        return Err(ERR_INVALID_FORMAT.to_string());
    }
    let stored = u32::from_str_radix(text, 8).map_err(|_| ERR_INVALID_FORMAT.to_string())?;

    let mut unsigned_sum: u32 = 8 * u32::from(b' ');
    let mut signed_sum: i32 = 8 * i32::from(b' ');
    for (idx, &byte) in header.iter().enumerate() {
        if (148..156).contains(&idx) {
            continue;
        }
        unsigned_sum += u32::from(byte);
        signed_sum += i32::from(byte as i8);
    }

    if stored == unsigned_sum || (signed_sum >= 0 && stored == signed_sum as u32) {
        Ok(())
    } else {
        Err(ERR_INVALID_FORMAT.to_string())
    }
}

fn parse_tar_size(field: &[u8]) -> Result<u64, String> {
    // GNU/libarchive の base-256 符号化（正値のみ許可、負値は拒否）。
    if let Some(&first) = field.first()
        && first & 0x80 != 0
    {
        if first == 0xff {
            return Err(ERR_INVALID_FORMAT.to_string());
        }
        let mut value = u64::from(first & 0x7f);
        for &byte in &field[1..] {
            value = value
                .checked_mul(256)
                .and_then(|v| v.checked_add(u64::from(byte)))
                .ok_or_else(|| ERR_LIMIT_EXCEEDED.to_string())?;
        }
        return Ok(value);
    }
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    if field[end..].iter().any(|&b| b != 0 && b != b' ') {
        return Err(ERR_INVALID_FORMAT.into());
    }
    let text = std::str::from_utf8(&field[..end])
        .map_err(|_| ERR_INVALID_FORMAT.to_string())?
        .trim_matches(' ');
    if text.is_empty() {
        return Ok(0);
    }
    if !text.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
        return Err(ERR_INVALID_FORMAT.to_string());
    }
    u64::from_str_radix(text, 8).map_err(|_| ERR_LIMIT_EXCEEDED.to_string())
}

fn parse_header_name(header: &[u8; 512]) -> Result<String, String> {
    fn c_str(slice: &[u8]) -> Result<&str, String> {
        let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        std::str::from_utf8(&slice[..end]).map_err(|_| ERR_INVALID_FORMAT.to_string())
    }
    let name = c_str(&header[0..100])?;
    // POSIX ustar のときだけ prefix（345..500）を結合する。GNU oldgnu（"ustar "）は別用途。
    let prefix = if &header[257..263] == b"ustar\0" {
        c_str(&header[345..500])?
    } else {
        ""
    };
    if prefix.is_empty() {
        Ok(name.to_string())
    } else {
        Ok(format!("{prefix}/{name}"))
    }
}

fn parse_gnu_long_name(body: &[u8]) -> Result<String, String> {
    let trimmed = body
        .strip_suffix(b"\0\0")
        .or_else(|| body.strip_suffix(b"\0"))
        .unwrap_or(body);
    if trimmed.is_empty() || trimmed.contains(&0) {
        return Err(ERR_INVALID_FORMAT.to_string());
    }
    std::str::from_utf8(trimmed)
        .map(|s| s.to_string())
        .map_err(|_| ERR_INVALID_FORMAT.to_string())
}

fn parse_pax_header(body: &[u8], max_name_bytes: u64) -> Result<PaxOverrides, String> {
    let mut overrides = PaxOverrides::default();
    let mut offset = 0usize;
    while offset < body.len() {
        let rest = &body[offset..];
        let space = rest
            .iter()
            .take(12)
            .position(|&b| b == b' ')
            .ok_or_else(|| ERR_INVALID_FORMAT.to_string())?;
        let len_bytes = &rest[..space];
        if len_bytes.is_empty()
            || (len_bytes.len() > 1 && len_bytes[0] == b'0')
            || !len_bytes.iter().all(|b| b.is_ascii_digit())
        {
            return Err(ERR_INVALID_FORMAT.to_string());
        }
        let len_str = std::str::from_utf8(len_bytes).map_err(|_| ERR_INVALID_FORMAT.to_string())?;
        let record_len: usize = len_str
            .parse()
            .map_err(|_| ERR_INVALID_FORMAT.to_string())?;
        if record_len <= space + 2 || record_len > rest.len() {
            return Err(ERR_INVALID_FORMAT.to_string());
        }
        let record = &rest[..record_len];
        if !record.ends_with(b"\n") {
            return Err(ERR_INVALID_FORMAT.to_string());
        }
        let kv = &record[space + 1..record_len - 1];
        let eq = kv
            .iter()
            .position(|&b| b == b'=')
            .ok_or_else(|| ERR_INVALID_FORMAT.to_string())?;
        let key_bytes = &kv[..eq];
        let val_bytes = &kv[eq + 1..];
        if key_bytes.is_empty() || key_bytes.contains(&0) || val_bytes.contains(&0) {
            return Err(ERR_INVALID_FORMAT.to_string());
        }
        let key = std::str::from_utf8(key_bytes).map_err(|_| ERR_INVALID_FORMAT.to_string())?;
        let val = std::str::from_utf8(val_bytes).map_err(|_| ERR_INVALID_FORMAT.to_string())?;

        match key {
            "path" => {
                if overrides.path.is_some() {
                    return Err(ERR_DUPLICATE_ENTRY.to_string());
                }
                if (val.len() as u64) > max_name_bytes {
                    return Err(ERR_LIMIT_EXCEEDED.to_string());
                }
                overrides.path = Some(val.to_string());
            }
            "size" => {
                if overrides.size.is_some() {
                    return Err(ERR_DUPLICATE_ENTRY.to_string());
                }
                if val.is_empty() || !val.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(ERR_INVALID_FORMAT.to_string());
                }
                let parsed: u64 = val.parse().map_err(|_| ERR_LIMIT_EXCEEDED.to_string())?;
                overrides.size = Some(parsed);
            }
            "atime"
            | "ctime"
            | "mtime"
            | "uid"
            | "gid"
            | "uname"
            | "gname"
            | "comment"
            | "charset"
            | "hdrcharset"
            | "LIBARCHIVE.creationtime"
            | "SCHILY.fflags"
            | "SCHILY.dev"
            | "SCHILY.ino"
            | "SCHILY.nlink" => {}
            k if k.starts_with("LIBARCHIVE.xattr.") || k.starts_with("SCHILY.xattr.") => {}
            _ => return Err(ERR_UNSUPPORTED_TAR.to_string()),
        }

        offset += record_len;
    }
    Ok(overrides)
}

fn check_raw_tar_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.starts_with('/')
        || name.contains('\\')
        || name.chars().any(is_unsafe_char)
    {
        return Err(ERR_INVALID_PATH.to_string());
    }
    Ok(())
}

fn validate_tar_dir_name(name: &str) -> Result<(), String> {
    check_raw_tar_name(name)?;
    if name == "." || name == "./" {
        return Ok(());
    }
    let stripped = name.strip_prefix("./").unwrap_or(name);
    let stripped = stripped.strip_suffix('/').unwrap_or(stripped);
    if parse_guid(stripped.as_bytes()).is_some() {
        Ok(())
    } else {
        Err(ERR_INVALID_FORMAT.to_string())
    }
}

fn parse_tar_file_name(name: &str) -> Result<(Guid, TarLeaf), String> {
    check_raw_tar_name(name)?;
    let stripped = name.strip_prefix("./").unwrap_or(name);
    let (guid_part, leaf_part) = stripped
        .split_once('/')
        .ok_or_else(|| ERR_INVALID_FORMAT.to_string())?;
    if leaf_part.contains('/') {
        return Err(ERR_INVALID_FORMAT.to_string());
    }
    let guid = parse_guid(guid_part.as_bytes()).ok_or_else(|| ERR_INVALID_FORMAT.to_string())?;
    let leaf = match leaf_part {
        "pathname" => TarLeaf::Pathname,
        "asset" => TarLeaf::Asset,
        "asset.meta" => TarLeaf::AssetMeta,
        "preview.png" => TarLeaf::PreviewPng,
        _ => return Err(ERR_INVALID_FORMAT.to_string()),
    };
    Ok((guid, leaf))
}

pub(crate) fn is_unsafe_char(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

/// `pathname` 本文を検証して相対パスを返す。
/// 既存 Unity / テストの末尾形式（末尾改行および 2 行目の `00`）のみ許容し、それ以外の複数行や
/// 絶対パス・親移動・制御文字・バックスラッシュ等はすべて拒否する。
fn parse_pathname(bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err(ERR_INVALID_PATH.to_string());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| ERR_INVALID_PATH.to_string())?;
    let trimmed = match text.strip_suffix('\n') {
        Some(rest) => rest.strip_suffix('\r').unwrap_or(rest),
        None => text,
    };

    let (path, rest) = match trimmed.split_once('\n') {
        Some((first, second)) => (first.strip_suffix('\r').unwrap_or(first), Some(second)),
        None => (trimmed, None),
    };
    if let Some(second) = rest
        && second != "00"
    {
        return Err(ERR_INVALID_PATH.to_string());
    }

    validate_asset_path(path)?;
    Ok(path.to_string())
}

fn validate_asset_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains('\\')
        || path.chars().any(is_unsafe_char)
    {
        return Err(ERR_INVALID_PATH.to_string());
    }

    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains(':') {
            return Err(ERR_INVALID_PATH.to_string());
        }
        if seg.trim_end_matches([' ', '.']).is_empty() {
            return Err(ERR_INVALID_PATH.to_string());
        }
    }
    Ok(())
}

/// Windows/macOS の大文字小文字・NFC/NFD・末尾ドット/空白の同一視を踏まえた衝突検出キーの SHA-256。
fn canonical_path_hash(path: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for (idx, seg) in path.split('/').enumerate() {
        if idx > 0 {
            hasher.update(b"/");
        }
        let normalized: String = seg
            .trim_end_matches([' ', '.'])
            .nfc()
            .collect::<String>()
            .to_lowercase();
        hasher.update(normalized.as_bytes());
    }
    hasher.finalize().into()
}

fn format_display_path(path: &str) -> String {
    let total_chars = path.chars().count();
    if total_chars <= MAX_DISPLAY_PATH_CHARS {
        return path.to_string();
    }
    let head_len = MAX_DISPLAY_PATH_CHARS / 2;
    let tail_len = MAX_DISPLAY_PATH_CHARS - head_len - 3;
    let head: String = path.chars().take(head_len).collect();
    let tail: String = path.chars().skip(total_chars - tail_len).collect();
    format!("{head}...{tail}")
}

fn is_versioned_so(file_lower: &str) -> bool {
    let Some((_, suffix)) = file_lower.rsplit_once(".so.") else {
        return false;
    };
    !suffix.is_empty()
        && suffix
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
}

fn has_dir_suffix(dir_segments: &[&str], suffix: &str) -> bool {
    dir_segments.iter().any(|seg| {
        let norm = seg.trim_end_matches([' ', '.']).to_ascii_lowercase();
        norm.ends_with(suffix)
    })
}

/// ファイル実体（`asset` あり）のパスから該当する規則ビットマスクを返す。
/// `outside_assets` はフォルダも含めて別判定するためここでは立てない。
fn classify_file_path(path: &str) -> u16 {
    let segments: Vec<&str> = path.split('/').collect();
    let Some((&filename, dir_segments)) = segments.split_last() else {
        return 0;
    };

    let in_editor_dir = dir_segments.iter().any(|seg| {
        seg.trim_end_matches([' ', '.'])
            .eq_ignore_ascii_case("editor")
    });

    let file_norm = filename.trim_end_matches([' ', '.']);
    let file_lower = file_norm.to_ascii_lowercase();
    let ext = crate::library_files::filename_extension(&file_lower);
    let mut mask = 0u16;
    if ext == Some("blend") {
        mask |= RULE_BLEND;
    }

    if ext == Some("cs") {
        if in_editor_dir {
            mask |= RULE_EDITOR_SCRIPT;
        } else {
            mask |= RULE_CSHARP_SCRIPT;
        }
    }

    if matches!(ext, Some("asmdef" | "asmref")) {
        mask |= RULE_ASSEMBLY_DEF;
    }

    if matches!(
        ext,
        Some(
            "shader"
                | "cginc"
                | "hlsl"
                | "glslinc"
                | "compute"
                | "shadergraph"
                | "shadersubgraph"
                | "raytrace"
        )
    ) {
        mask |= RULE_SHADER;
    }

    if ext == Some("dll") {
        mask |= RULE_DLL;
    }

    if matches!(
        ext,
        Some(
            "so" | "dylib"
                | "bundle"
                | "framework"
                | "a"
                | "lib"
                | "ocx"
                | "cpl"
                | "sys"
                | "drv"
                | "node"
                | "wasm"
                | "jar"
                | "aar"
                | "dex"
                | "winmd"
                | "xll"
                | "pyd"
        )
    ) || is_versioned_so(&file_lower)
        || has_dir_suffix(dir_segments, ".bundle")
        || has_dir_suffix(dir_segments, ".framework")
    {
        mask |= RULE_NATIVE_PLUGIN;
    }

    if matches!(
        ext,
        Some(
            "exe"
                | "com"
                | "msi"
                | "msp"
                | "msu"
                | "scr"
                | "pif"
                | "lnk"
                | "url"
                | "application"
                | "appref-ms"
                | "bat"
                | "cmd"
                | "ps1"
                | "psm1"
                | "psd1"
                | "vbs"
                | "vbe"
                | "vba"
                | "js"
                | "jse"
                | "wsf"
                | "wsh"
                | "hta"
                | "reg"
                | "inf"
                | "sct"
                | "wsc"
                | "sh"
                | "bash"
                | "zsh"
                | "fish"
                | "command"
                | "csh"
                | "ksh"
                | "py"
                | "pyw"
                | "rb"
                | "pl"
                | "php"
                | "app"
                | "dmg"
                | "pkg"
                | "appimage"
                | "deb"
                | "rpm"
                | "elf"
                | "run"
        )
    ) || has_dir_suffix(dir_segments, ".app")
    {
        mask |= RULE_EXECUTABLE;
    }

    if matches!(
        ext,
        Some("rsp" | "props" | "targets" | "csproj" | "sln" | "vbproj" | "fsproj")
    ) || matches!(file_lower.as_str(), "nuget.config" | "omnisharp.json")
    {
        mask |= RULE_BUILD_CONFIG;
    }

    mask
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    fn never() -> bool {
        false
    }

    fn guid_hex(n: u32) -> String {
        format!("{n:08x}0123456789abcdef01234567")
    }

    fn write_octal(field: &mut [u8], value: u64) {
        let digits = field.len() - 1;
        let text = format!("{value:0digits$o}");
        field[..digits].copy_from_slice(text.as_bytes());
        field[digits] = 0;
    }

    fn make_tar_header(name: &str, size: u64, typeflag: u8) -> [u8; 512] {
        let mut header = [0u8; 512];
        let name_bytes = name.as_bytes();
        assert!(name_bytes.len() <= 100);
        header[..name_bytes.len()].copy_from_slice(name_bytes);
        write_octal(&mut header[100..108], 0o644);
        write_octal(&mut header[108..116], 0);
        write_octal(&mut header[116..124], 0);
        write_octal(&mut header[124..136], size);
        write_octal(&mut header[136..148], 0);
        header[148..156].copy_from_slice(b"        ");
        header[156] = typeflag;
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        let sum: u32 = header.iter().map(|&b| u32::from(b)).sum();
        let text = format!("{sum:06o}\0 ");
        header[148..156].copy_from_slice(text.as_bytes());
        header
    }

    fn push_tar_entry(tar: &mut Vec<u8>, name: &str, typeflag: u8, body: &[u8]) {
        tar.extend_from_slice(&make_tar_header(name, body.len() as u64, typeflag));
        tar.extend_from_slice(body);
        let pad = (512 - (body.len() % 512)) % 512;
        tar.extend(std::iter::repeat_n(0u8, pad));
    }

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(raw).unwrap();
        gz.finish().unwrap()
    }

    fn build_tar_entries(entries: &[(&str, u8, &[u8])], zero_blocks: usize) -> Vec<u8> {
        let mut tar = Vec::new();
        for &(name, typeflag, body) in entries {
            push_tar_entry(&mut tar, name, typeflag, body);
        }
        tar.extend(std::iter::repeat_n(0u8, zero_blocks * 512));
        gzip_bytes(&tar)
    }

    /// `(guid_id, pathname, asset_body)` から標準的な UnityPackage を作る。
    fn build_package(
        items: &[(u32, &str, Option<&[u8]>)],
        asset_first: bool,
        suffix_00: bool,
    ) -> Vec<u8> {
        let mut tar = Vec::new();
        push_tar_entry(&mut tar, "./", b'5', &[]);
        for &(id, path, body) in items {
            let g = guid_hex(id);
            push_tar_entry(&mut tar, &format!("./{g}/"), b'5', &[]);
            let pathname_body = if suffix_00 {
                format!("{path}\n00")
            } else {
                path.to_string()
            };
            let meta = format!("fileFormatVersion: 2\nguid: {g}\n");
            if asset_first {
                if let Some(data) = body {
                    push_tar_entry(&mut tar, &format!("{g}/asset"), b'0', data);
                }
                push_tar_entry(&mut tar, &format!("{g}/asset.meta"), b'0', meta.as_bytes());
                push_tar_entry(
                    &mut tar,
                    &format!("{g}/pathname"),
                    b'0',
                    pathname_body.as_bytes(),
                );
            } else {
                push_tar_entry(
                    &mut tar,
                    &format!("./{g}/pathname"),
                    b'0',
                    pathname_body.as_bytes(),
                );
                push_tar_entry(
                    &mut tar,
                    &format!("./{g}/asset.meta"),
                    b'0',
                    meta.as_bytes(),
                );
                push_tar_entry(&mut tar, &format!("./{g}/preview.png"), b'0', b"\x89PNG");
                if let Some(data) = body {
                    push_tar_entry(&mut tar, &format!("./{g}/asset"), b'0', data);
                }
            }
        }
        tar.extend([0u8; 1024]);
        gzip_bytes(&tar)
    }

    fn pax_record(key: &str, value: &str) -> String {
        let body = format!(" {key}={value}\n");
        let mut len = body.len() + 1;
        loop {
            let candidate = format!("{len}{body}");
            if candidate.len() == len {
                return candidate;
            }
            len = candidate.len();
        }
    }

    #[test]
    fn clean_outfit_with_folders_preview_and_00_suffix_has_no_findings() {
        let pkg = build_package(
            &[
                (1, "Assets/Shop", None),
                (2, "Assets/Shop/Editor", None),
                (3, "Assets/Shop/LooksLike.cs", None),
                (4, "Assets/Shop/LooksLike.dll", None),
                (5, "Assets/Shop/Dress.prefab", Some(b"%YAML 1.1\n")),
                (6, "Assets/Shop/Body.png", Some(b"\x89PNG...")),
                (7, "Assets/Shop/Body.mat", Some(b"mat")),
                (8, "Assets/Shop/Avatar.fbx", Some(b"fbx")),
                (9, "Assets/Shop/README.txt", Some(b"hello")),
                (10, "Assets/Shop/link.xml", Some(b"<linker/>")),
            ],
            false,
            true,
        );
        let findings = inspect(pkg.as_slice(), &never).unwrap();
        assert!(findings.is_empty(), "{findings:?}");
    }

    #[test]
    fn classifies_informational_and_review_items_accurately_and_deterministically() {
        let pkg = build_package(
            &[
                (1, "Assets/Mod/Scripts/Runtime.cs", Some(b"class A {}")),
                (
                    2,
                    "Assets/Mod/EditorTools/NotEditor.cs",
                    Some(b"class B {}"),
                ),
                (3, "Assets/Mod/MyEditor.cs", Some(b"class C {}")),
                (4, "Assets/Mod/Mod.asmdef", Some(b"{}")),
                (5, "Assets/Mod/Mod.asmref", Some(b"{}")),
                (6, "Assets/Mod/Toon.shader", Some(b"Shader {}")),
                (7, "Assets/Mod/Common.hlsl", Some(b"float4 f();")),
                (8, "Assets/Mod/Calc.compute", Some(b"#pragma kernel CSMain")),
                (9, "Assets/Mod/Editor/Setup.cs", Some(b"class Setup {}")),
                (10, "Assets/Mod/Sub/editor/Helper.CS", Some(b"class H {}")),
                (11, "Assets/Mod/Editor /SpaceTrim.cs", Some(b"class S {}")),
                (12, "Assets/Mod/Plugins/Helper.dll", Some(b"MZ")),
                (13, "Assets/Mod/Plugins/Trailing.dll.", Some(b"MZ")),
                (14, "Assets/Mod/Plugins/liba.so", Some(b"\x7fELF")),
                (15, "Assets/Mod/Plugins/libb.so.1.2", Some(b"\x7fELF")),
                (16, "Assets/Mod/Plugins/libc.dylib", Some(b"macho")),
                (
                    17,
                    "Assets/Mod/Plugins/Native.bundle/Contents/MacOS/Native",
                    Some(b"macho"),
                ),
                (18, "Assets/Mod/Tools/setup.exe", Some(b"MZ")),
                (19, "Assets/Mod/Tools/run.ps1", Some(b"echo hi")),
                (
                    20,
                    "Assets/Mod/Tools/Tool.app/Contents/MacOS/Tool",
                    Some(b"macho"),
                ),
                (21, "Assets/csc.rsp", Some(b"-unsafe")),
                (22, "Assets/Directory.Build.props", Some(b"<Project/>")),
                (23, "Assets/NuGet.config", Some(b"<configuration/>")),
                (
                    24,
                    "Packages/com.example/Runtime/Ext.cs",
                    Some(b"class E {}"),
                ),
                (25, "ProjectSettings/TagManager.asset", Some(b"yaml")),
                (26, "Packages/com.example.folder", None),
            ],
            false,
            true,
        );

        let findings = inspect(pkg.as_slice(), &never).unwrap();
        let summary: Vec<(&str, usize, bool)> = findings
            .iter()
            .map(|f| (f.kind.as_str(), f.count, f.review))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("outside_assets", 3, true),
                ("editor_script", 3, true),
                ("dll", 2, true),
                ("native_plugin", 4, true),
                ("executable", 3, true),
                ("build_config", 3, true),
                ("csharp_script", 4, false),
                ("assembly_definition", 2, false),
                ("shader", 3, false),
            ]
        );

        // JSON 契約のフィールド確認。
        let json = serde_json::to_value(&findings[0]).unwrap();
        assert_eq!(json["kind"], "outside_assets");
        assert_eq!(json["label"], "Assets 外への配置");
        assert_eq!(json["count"], 3);
        assert_eq!(json["review"], true);
        assert!(json["paths"].is_array());
    }

    #[test]
    fn order_of_tar_entries_does_not_change_findings() {
        let items = [
            (1, "Assets/Z/Editor/B.cs", Some(&b"b"[..])),
            (2, "Assets/A/Editor/A.cs", Some(&b"a"[..])),
            (3, "Assets/B/Runtime.cs", Some(&b"c"[..])),
            (4, "Assets/C/Plugin.dll", Some(&b"d"[..])),
            (5, "Assets/Folder", None),
            (6, "Packages/com.x/P.shader", Some(&b"s"[..])),
        ];
        let unity_order = build_package(&items, false, true);
        let wrap_order = build_package(&items, true, false);

        // 複数 GUID の pathname / asset を交互に混ぜた tar。
        let mut interleaved = Vec::new();
        for &(id, _, body) in items.iter().rev() {
            if let Some(data) = body {
                push_tar_entry(
                    &mut interleaved,
                    &format!("{}/asset", guid_hex(id)),
                    b'0',
                    data,
                );
            }
        }
        for &(id, path, _) in &items {
            push_tar_entry(
                &mut interleaved,
                &format!("{}/pathname", guid_hex(id)),
                b'0',
                format!("{path}\r\n00\r\n").as_bytes(),
            );
        }
        for &(id, _, _) in &items {
            let g = guid_hex(id);
            push_tar_entry(
                &mut interleaved,
                &format!("{g}/asset.meta"),
                b'0',
                format!("guid: {g}\n").as_bytes(),
            );
        }
        let interleaved_pkg = gzip_bytes(&interleaved); // 終端ゼロブロック省略形式も兼ねる

        let a = inspect(unity_order.as_slice(), &never).unwrap();
        let b = inspect(wrap_order.as_slice(), &never).unwrap();
        let c = inspect(interleaved_pkg.as_slice(), &never).unwrap();
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_eq!(
            a.iter().find(|f| f.kind == "editor_script").unwrap().paths,
            vec!["Assets/A/Editor/A.cs", "Assets/Z/Editor/B.cs"]
        );
    }

    #[test]
    fn same_package_yields_same_result_directly_and_in_zip_7z_and_rar() {
        let pkg = build_package(
            &[
                (1, "Assets/Outfit/Dress.prefab", Some(b"prefab")),
                (2, "Assets/Outfit/Toon.shader", Some(b"shader")),
                (3, "Assets/Outfit/Editor/Setup.cs", Some(b"cs")),
                (4, "Assets/Outfit/Plugins/Helper.dll", Some(b"dll")),
            ],
            false,
            true,
        );
        let direct = inspect(pkg.as_slice(), &never).unwrap();
        assert_eq!(direct.len(), 3);

        let dir = tempfile::tempdir().unwrap();

        // ZIP
        let zip_path = dir.path().join("pack.zip");
        {
            let mut z = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
            let opt = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            z.start_file("Outfit.unitypackage", opt).unwrap();
            z.write_all(&pkg).unwrap();
            z.finish().unwrap();
        }

        // 7z
        let seven_path = dir.path().join("pack.7z");
        {
            let mut w = sevenz_rust2::ArchiveWriter::create(&seven_path).unwrap();
            w.push_archive_entries(
                vec![sevenz_rust2::ArchiveEntry::new_file("Outfit.unitypackage")],
                vec![sevenz_rust2::SourceReader::new(pkg.as_slice())],
            )
            .unwrap();
            w.finish().unwrap();
        }

        // RAR4 (無圧縮)
        let rar_path = dir.path().join("pack.rar");
        write_minimal_rar(&rar_path, "Outfit.unitypackage", &pkg);
        crate::unity_handoff::cache::test_archive_digests(&[&zip_path, &seven_path, &rar_path]);

        for archive_path in [&zip_path, &seven_path, &rar_path] {
            let mut archive = crate::archive::Archive::open(archive_path).unwrap();
            let mut result = None;
            archive
                .visit(&[0], &never, |_, reader| {
                    result = Some(inspect(reader, &never)?);
                    Ok(())
                })
                .unwrap();
            assert_eq!(result.unwrap(), direct, "format mismatch: {archive_path:?}");
        }
    }

    fn write_minimal_rar(path: &Path, name: &str, data: &[u8]) {
        fn crc(bytes: &[u8]) -> u32 {
            let mut crc = flate2::Crc::new();
            crc.update(bytes);
            crc.sum()
        }
        fn header(out: &mut Vec<u8>, bytes: &[u8]) {
            out.extend_from_slice(&(crc(bytes) as u16).to_le_bytes());
            out.extend_from_slice(bytes);
        }
        let mut out = b"Rar!\x1a\x07\x00".to_vec();
        header(&mut out, &[0x73, 0, 0, 13, 0, 0, 0, 0, 0, 0, 0]);
        let mut h = vec![0x74, 0, 0x80];
        h.extend_from_slice(&(32 + name.len() as u16).to_le_bytes());
        for _ in 0..2 {
            h.extend_from_slice(&(data.len() as u32).to_le_bytes());
        }
        h.push(2);
        h.extend_from_slice(&crc(data).to_le_bytes());
        h.extend_from_slice(&[0, 0, 0, 0, 29, 0x30]);
        h.extend_from_slice(&(name.len() as u16).to_le_bytes());
        h.extend_from_slice(&[32, 0, 0, 0]);
        h.extend_from_slice(name.as_bytes());
        header(&mut out, &h);
        out.extend_from_slice(data);
        header(&mut out, &[0x7b, 0, 0x40, 7, 0]);
        std::fs::write(path, out).unwrap();
    }

    #[test]
    fn only_displaced_targets_use_a_second_pass_and_share_the_budget() {
        let a = guid_hex(1);
        let b = guid_hex(2);
        let make = |path: &[u8]| {
            build_tar_entries(
                &[
                    (&format!("{a}/asset"), b'0', b"-analyzer:Example.dll"),
                    (&format!("{b}/asset"), b'0', b"class Example {}"),
                    (&format!("{b}/pathname"), b'0', b"Assets/B.cs"),
                    (&format!("{a}/pathname"), b'0', path),
                ],
                2,
            )
        };
        let bytes = make(b"Assets/csc.rsp");
        let mut remaining = 1 << 20;
        let mut content = Content::default();
        let findings = inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap();
        let used = (1 << 20) - remaining;
        assert!(content.next_pass());
        assert_eq!(
            findings,
            inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap()
        );
        assert_eq!(remaining, (1 << 20) - 2 * used);
        assert!(!content.next_pass());
        let analysis = content.finish().unwrap();
        assert!(!analysis.partial);
        assert!(
            analysis
                .findings
                .iter()
                .any(|f| f.kind == "rsp_analyzer" && f.count == 1)
        );

        let mut content = Content::default();
        remaining = 2 * used - 512;
        inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap();
        assert!(content.next_pass());
        assert!(inspect_pass(&bytes[..], &never, &mut remaining, &mut content).is_err());
        assert!(content.finish().is_err());

        let mut content = Content::default();
        remaining = 1 << 20;
        inspect_pass(
            &make(b"Assets/A.txt")[..],
            &never,
            &mut remaining,
            &mut content,
        )
        .unwrap();
        assert!(!content.next_pass());
        assert!(content.finish().unwrap().findings.is_empty());
    }

    fn analyze_once(bytes: &[u8]) -> crate::script_analysis::Analysis {
        let mut remaining = 1 << 30;
        let mut content = Content::default();
        inspect_pass(bytes, &never, &mut remaining, &mut content).unwrap();
        assert!(!content.next_pass());
        content.finish().unwrap()
    }

    #[test]
    fn metadata_is_checked_against_the_member_guid_even_before_pathname() {
        let g = guid_hex(1);
        let make = |meta: &[u8]| {
            build_tar_entries(
                &[
                    (&format!("{g}/asset.meta"), b'0', meta),
                    (&format!("{g}/pathname"), b'0', b"Assets/Lib.dll"),
                    (&format!("{g}/asset"), b'0', b"binary"),
                ],
                2,
            )
        };
        let meta = format!(
            "guid: {g}\nlabels:\n- RoslynAnalyzer\nPluginImporter:\n  isPreloaded: 1\n  platformData:\n  - first:\n      Editor: Editor\n    second:\n      enabled: 1\n  - first:\n      Standalone: Win64\n    second:\n      enabled: 0\n"
        );
        let result = analyze_once(&make(meta.as_bytes()));
        assert!(!result.partial);
        for kind in ["roslyn_analyzer", "plugin_preload", "plugin_editor"] {
            assert!(result.findings.iter().any(|f| f.kind == kind && f.review));
        }
        let disabled = meta.replace("enabled: 1", "enabled: 0");
        assert!(
            !analyze_once(&make(disabled.as_bytes()))
                .findings
                .iter()
                .any(|f| f.kind == "plugin_editor")
        );
        assert!(analyze_once(&make(b"fileFormatVersion: 2\n")).partial);
        assert!(analyze_once(&make(&vec![b' '; (128 << 10) + 1])).partial);
        let other = format!("guid: {}\n", guid_hex(2));
        let mut content = Content::default();
        assert!(
            inspect_pass(
                &make(other.as_bytes())[..],
                &never,
                &mut (1 << 20),
                &mut content
            )
            .is_err()
        );
        assert!(content.finish().is_err());
    }

    #[test]
    fn assembly_rules_use_nearest_parent_and_resolve_names_and_guids() {
        let reference = format!(r#"{{"reference":"GUID:{}"}}"#, guid_hex(4));
        for asset_first in [true, false] {
            let pkg = build_package(&[
                (1, "Assets/A/One.cs", Some(b"class One {}")),
                (2, "Assets/A/Sub/Two.cs", Some(b"class Two {}")),
                (3, "Assets/A/Sub/Runtime.asmdef", Some(br#"{"name":"Runtime","excludePlatforms":["Editor"]}"#)),
                (4, "Assets/A/Tools.asmdef", Some(br#"{"name":"Tools","includePlatforms":["Editor"],"allowUnsafeCode":true,"precompiledReferences":["Example.dll"]}"#)),
                (5, "Assets/B/Ref.asmref", Some(reference.as_bytes())),
                (6, "Assets/B/Three.cs", Some(b"class Three {}")),
                (7, "Assets/C/Ref.asmref", Some(br#"{"reference":"Tools"}"#)),
                (8, "Assets/C/Other/Four.cs", Some(b"class Four {}")),
                (9, "Assets/A2/Five.cs", Some(b"class Five {}")),
                (10, "Assets/csc.rsp", Some(b"# -unsafe\n/analyzer:test.dll -r:example.dll -unsafe+")),
            ], asset_first, false);
            let result = analyze_once(&pkg);
            assert!(!result.partial && !result.high);
            for kind in ["assembly_editor", "assembly_unsafe", "assembly_precompiled"] {
                let finding = result.findings.iter().find(|f| f.kind == kind).unwrap();
                assert_eq!(
                    finding.paths,
                    [
                        "Assets/A/One.cs",
                        "Assets/B/Three.cs",
                        "Assets/C/Other/Four.cs"
                    ]
                );
            }
            for kind in ["rsp_analyzer", "rsp_reference", "rsp_unsafe"] {
                assert!(result.findings.iter().any(|f| f.kind == kind));
            }
        }
    }

    #[test]
    fn incomplete_sources_and_configs_never_report_complete() {
        for (path, body) in [
            ("Assets/Bad.cs", vec![b' '; (1 << 20) + 1]),
            ("Assets/Bad.asmdef", b"{".to_vec()),
            ("Assets/Bad.asmref", br#"{"reference":"External"}"#.to_vec()),
            ("Assets/csc.rsp", b"\x00".to_vec()),
        ] {
            let pkg = build_package(
                &[
                    (1, path, Some(&body)),
                    (2, "Assets/X.cs", Some(b"class X {}")),
                ],
                true,
                false,
            );
            let result = analyze_once(&pkg);
            assert!(result.partial && result.findings.iter().any(|f| f.review));
        }
    }

    #[test]
    fn probes_binary_headers_without_trusting_extensions_or_plain_mz() {
        let mut pe = vec![0; 516];
        pe[..2].copy_from_slice(b"MZ");
        pe[60..64].copy_from_slice(&512_u32.to_le_bytes());
        pe[512..].copy_from_slice(b"PE\0\0");
        let mut huge = pe.clone();
        huge[60..64].copy_from_slice(&u32::MAX.to_le_bytes());
        let mut macho = [0; 32];
        macho[..4].copy_from_slice(b"\xcf\xfa\xed\xfe");
        for asset_first in [true, false] {
            let pkg = build_package(
                &[
                    (1, "Assets/A.bytes", Some(&pe)),
                    (2, "Assets/B.png", Some(b"\x7fELF\x02\x01")),
                    (3, "Assets/C.dat", Some(&macho)),
                    (4, "Assets/D.bytes", Some(b"MZ")),
                    (5, "Assets/E.bin", Some(&huge)),
                    (6, "Assets/Lib.dll", Some(&pe)),
                ],
                asset_first,
                false,
            );
            let result = analyze_once(&pkg);
            let binary = result
                .findings
                .iter()
                .find(|f| f.kind == "binary_header")
                .unwrap();
            assert!(binary.review);
            assert_eq!(
                binary.paths,
                ["Assets/A.bytes", "Assets/B.png", "Assets/C.dat"]
            );
        }
    }

    #[test]
    fn av_receives_only_code_and_fixed_anonymous_extensions() {
        use crate::av::{AvScan, AvScanner, Session};
        use std::cell::RefCell;
        #[derive(Clone, Default)]
        struct Recorded(Rc<RefCell<Vec<(String, Vec<u8>)>>>);
        impl AvScanner for Recorded {
            fn scan(&mut self, name: &str, data: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
                self.0.borrow_mut().push((name.into(), data.into()));
                Ok(1)
            }
        }
        for asset_first in [false, true] {
            let bytes = build_package(
                &[
                    (1, "Assets/Store/Art.png", Some(b"image")),
                    (2, "Assets/Store/Model.blend", Some(b"model")),
                    (3, "Assets/Store/.DLL", Some(b"lib")),
                    (4, "Assets/Store/Helper.cs", Some(b"class Helper {}")),
                    (5, "Assets/Store/audio.bytes", Some(b"\x7fELF\x02\x01")),
                    (6, "Assets/Store/lib.so.4", Some(b"shared")),
                    (7, "Assets/Store/Response.RSP", Some(b"-unsafe")),
                    (8, "Assets/Store/Tool.py", Some(b"text")),
                    (9, "Assets/Store/Props.targets", Some(b"settings")),
                    (10, "Assets/Store/Copy.dll", Some(b"lib")),
                    (11, "Assets/App.app/Contents/art.png", Some(b"art")),
                    (12, "Assets/Helper.bundle/about.txt", Some(b"notes")),
                    (13, "Assets/Empty.cs", Some(b"")),
                    (14, "Assets/Code.asmdef", Some(br#"{"name":"Demo"}"#)),
                    (15, "Assets/Code.ps1", Some(br#"{"name":"Demo"}"#)),
                    (16, "Assets/Code.vbs", Some(br#"{"name":"Demo"}"#)),
                    (17, "Assets/Copy.ps1", Some(br#"{"name":"Demo"}"#)),
                ],
                asset_first,
                false,
            );
            let calls = Recorded::default();
            let session = Session::with_scanner(Box::new(calls.clone()));
            let mut content = Content::with_av(session.package());
            let mut remaining = 1 << 20;
            inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap();
            assert!(!content.next_pass());
            assert_eq!(content.take_av().result(), AvScan::NotDetected);
            let analysis = content.finish().unwrap();
            assert!(!analysis.partial);
            assert!(
                analysis
                    .findings
                    .iter()
                    .any(|f| f.kind == "binary_header" && f.review)
            );
            let observed = calls.0.borrow();
            let expected: &[(&str, &[u8])] = &[
                ("item_0001.dll", b"lib"),
                ("item_0002.cs", b"class Helper {}"),
                ("item_0003.bin", b"\x7fELF\x02\x01"),
                ("item_0004.so", b"shared"),
                ("item_0005.rsp", b"-unsafe"),
                ("item_0006.bin", b"text"),
                ("item_0007.bin", b"settings"),
                ("item_0008.asmdef", br#"{"name":"Demo"}"#),
                ("item_0009.ps1", br#"{"name":"Demo"}"#),
                ("item_0010.vbs", br#"{"name":"Demo"}"#),
            ];
            assert_eq!(observed.len(), expected.len());
            for ((name, bytes), (alias, body)) in observed.iter().zip(expected) {
                assert_eq!(name.as_str(), *alias);
                assert_eq!(bytes.as_slice(), *body);
            }
        }
    }

    #[test]
    fn av_only_large_asset_uses_retry_without_overriding_static_coverage() {
        use crate::av::{AvScan, AvScanner, Session};
        struct Mock;
        impl AvScanner for Mock {
            fn scan(&mut self, name: &str, data: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
                match name {
                    "item_0001.cs" => assert_eq!(data, vec![42; (1 << 20) + 1]),
                    "item_0002.dll" => assert_eq!(data, vec![7; (8 << 20) + 1]),
                    _ => panic!("unexpected target"),
                }
                Ok(0)
            }
        }
        let bytes = build_package(
            &[
                (1, "Assets/Large.dll", Some(&vec![7; (8 << 20) + 1])),
                (2, "Assets/Source.cs", Some(&vec![42; (1 << 20) + 1])),
            ],
            true,
            false,
        );
        // 追加検査が無効なときは静的解析のための再走査は不要。
        assert!(analyze_once(&bytes).partial);
        let mut content = Content::with_av(Session::with_scanner(Box::new(Mock)).package());
        let mut remaining = 1 << 26;
        inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap();
        assert!(content.next_pass());
        inspect_pass(&bytes[..], &never, &mut remaining, &mut content).unwrap();
        assert!(!content.next_pass());
        assert_eq!(content.take_av().result(), AvScan::Clean);
        assert!(content.finish().unwrap().partial);
    }

    #[test]
    fn oversized_declaration_only_charges_actual_header() {
        let raw = make_tar_header("00000000000000000000000000000000/asset", 1 << 30, b'0');
        let data = gzip_bytes(&raw);
        let mut remaining = 4096;
        assert!(inspect_selected(data.as_slice(), &never, &mut remaining).is_err());
        assert_eq!(remaining, 4096 - 512);
    }

    #[test]
    fn hidden_extensions_tar_fields_and_platform_metadata() {
        for path in [
            "Assets/.dll",
            "Assets/.so.2",
            "Assets/.bundle/file",
            "Assets/.cs",
            "Assets/.blend",
        ] {
            assert_ne!(classify_file_path(path), 0, "{path}");
        }
        assert!(parse_tar_size(b"\0junk").is_err());
        assert_eq!(parse_tar_size(b"0\0  ").unwrap(), 0);
        assert_eq!(parse_gnu_long_name(b"a\0\0").unwrap(), "a");
        for key in ["LIBARCHIVE.creationtime", "SCHILY.fflags"] {
            assert!(parse_pax_header(pax_record(key, "1").as_bytes(), 4096).is_ok());
        }
    }

    #[test]
    fn accepts_package_created_by_unity_wrap() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("voice.mp3");
        std::fs::write(&src, b"ID3-audio-data").unwrap();
        let prepared = crate::unity_wrap::wrap_file(
            &src,
            "Assets/VRCLibMan/Shop/voice.mp3",
            &dir.path().join("cache"),
            8 << 30,
            &never,
        )
        .unwrap();
        let file = std::fs::File::open(&prepared.path).unwrap();
        let findings = inspect(file, &never).unwrap();
        assert!(findings.is_empty(), "{findings:?}");
    }

    #[test]
    fn assets_root_folder_is_allowed_but_file_named_assets_requires_review() {
        let folder_pkg = build_package(&[(1, "Assets", None)], false, false);
        assert!(inspect(folder_pkg.as_slice(), &never).unwrap().is_empty());

        let file_pkg_a = build_package(&[(1, "Assets", Some(b"x"))], false, false);
        let file_pkg_b = build_package(&[(1, "Assets", Some(b"x"))], true, false);
        for pkg in [file_pkg_a, file_pkg_b] {
            let findings = inspect(pkg.as_slice(), &never).unwrap();
            assert_eq!(findings.len(), 1);
            assert_eq!(findings[0].kind, "outside_assets");
            assert_eq!(findings[0].paths, vec!["Assets"]);
            assert!(findings[0].review);
        }
    }

    #[test]
    fn rejects_orphan_entries_without_pathname() {
        let g = guid_hex(1);
        for leaf in ["asset", "asset.meta", "preview.png"] {
            let name = format!("{g}/{leaf}");
            let pkg = build_tar_entries(&[(&name, b'0', b"data")], 2);
            let err = inspect(pkg.as_slice(), &never).unwrap_err();
            assert!(!err.contains(&g));
            assert!(!err.contains(leaf));
        }
    }

    #[test]
    fn rejects_invalid_and_conflicting_paths_without_leaking_input() {
        let bad_paths = [
            "",
            "/etc/passwd",
            "C:/Windows/a.dll",
            "Assets/a:stream.png",
            "Assets/../Packages/evil.cs",
            "../evil.cs",
            "Assets/./a.cs",
            "Assets\\Editor\\evil.cs",
            "Assets//a.cs",
            "Assets/a.cs/",
            "Assets/   /a.cs",
            "Assets/...\0/a.cs",
            "Assets/tab\tname.cs",
            "Assets/bare\r.cs",
            "Assets/spoof\u{202E}gnp.cs",
            "Assets/ok.png\nAssets/Editor/hidden.cs",
            "Assets/ok.png\n01",
            "Assets/ok.png\n00\n00",
        ];
        for bad in bad_paths {
            let g = guid_hex(1);
            let p_name = format!("{g}/pathname");
            let a_name = format!("{g}/asset");
            let pkg =
                build_tar_entries(&[(&p_name, b'0', bad.as_bytes()), (&a_name, b'0', b"x")], 2);
            let err = inspect(pkg.as_slice(), &never).unwrap_err();
            if !bad.is_empty() {
                assert!(!err.contains(bad), "error leaked input: {err}");
            }
        }

        // 不正 UTF-8 の pathname。
        let g = guid_hex(1);
        let p_name = format!("{g}/pathname");
        let pkg = build_tar_entries(&[(&p_name, b'0', b"Assets/\xff\xfe.cs")], 2);
        assert!(inspect(pkg.as_slice(), &never).is_err());

        // 競合する同一パス（完全一致・大小文字違い・末尾ドット・NFC/NFD）。
        let conflicts = [
            ("Assets/Shop/A.png", "Assets/Shop/A.png"),
            ("Assets/Shop/A.png", "Assets/shop/a.PNG"),
            ("Assets/Shop/A.png", "Assets/Shop/A.png."),
            ("Assets/Shop/ポ.png", "Assets/Shop/ホ\u{309a}.png"),
        ];
        for (p1, p2) in conflicts {
            let pkg = build_package(&[(1, p1, Some(b"1")), (2, p2, Some(b"2"))], false, false);
            let err = inspect(pkg.as_slice(), &never).unwrap_err();
            assert!(!err.contains("Shop"));
        }
    }

    #[test]
    fn rejects_gzip_and_tar_integrity_violations() {
        // 空・非 gzip。
        assert!(inspect(&b""[..], &never).is_err());
        assert!(inspect(&gzip_bytes(&[0; 1024])[..], &never).is_err());
        assert!(inspect(&b"not a gzip stream"[..], &never).is_err());

        let valid = build_package(&[(1, "Assets/A.png", Some(b"hello world"))], false, false);

        // 途中切断。
        assert!(inspect(&valid[..valid.len() / 2], &never).is_err());

        // gzip CRC32 破損。
        let mut bad_crc = valid.clone();
        let len = bad_crc.len();
        bad_crc[len - 6] ^= 0xff;
        assert!(inspect(bad_crc.as_slice(), &never).is_err());

        // gzip 終端の後ろにゴミ。
        let mut with_garbage = valid.clone();
        with_garbage.extend_from_slice(b"junk");
        assert!(inspect(with_garbage.as_slice(), &never).is_err());

        // 2 つ目の gzip ストリーム連結（smuggling）。
        let mut multi_gz = valid.clone();
        multi_gz.extend_from_slice(&build_package(
            &[(2, "Assets/Editor/Evil.cs", Some(b"evil"))],
            false,
            false,
        ));
        assert!(inspect(multi_gz.as_slice(), &never).is_err());

        // tar チェックサム不正。
        let g = guid_hex(1);
        let mut bad_hdr = make_tar_header(&format!("{g}/pathname"), 12, b'0');
        bad_hdr[0] = b'f'; // ヘッダー改ざん
        let mut raw_tar = bad_hdr.to_vec();
        raw_tar.extend_from_slice(b"Assets/A.png");
        raw_tar.extend(std::iter::repeat_n(0u8, 500));
        raw_tar.extend([0u8; 1024]);
        assert!(inspect(gzip_bytes(&raw_tar).as_slice(), &never).is_err());

        // tar 終端ゼロブロックの後ろに非ゼロ項目を隠す（tar smuggling）。
        let mut smuggled_tar = Vec::new();
        push_tar_entry(
            &mut smuggled_tar,
            &format!("{g}/pathname"),
            b'0',
            b"Assets/A.png",
        );
        push_tar_entry(&mut smuggled_tar, &format!("{g}/asset"), b'0', b"ok");
        smuggled_tar.extend([0u8; 1024]);
        let g2 = guid_hex(2);
        push_tar_entry(
            &mut smuggled_tar,
            &format!("{g2}/pathname"),
            b'0',
            b"Assets/Editor/Evil.cs",
        );
        push_tar_entry(&mut smuggled_tar, &format!("{g2}/asset"), b'0', b"evil");
        smuggled_tar.extend([0u8; 1024]);
        assert!(inspect(gzip_bytes(&smuggled_tar).as_slice(), &never).is_err());

        // 512 バイト未満で途中切れした終端ゼロブロック。
        let mut short_zero_tar = Vec::new();
        push_tar_entry(
            &mut short_zero_tar,
            &format!("{g}/pathname"),
            b'0',
            b"Assets/A.png",
        );
        short_zero_tar.extend([0u8; 700]);
        assert!(inspect(gzip_bytes(&short_zero_tar).as_slice(), &never).is_err());

        // 過大な gzip FNAME ヘッダー（NUL 終端が上限を超える）。
        let mut huge_fname = vec![0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0];
        huge_fname.extend(std::iter::repeat_n(b'a', MAX_GZIP_HEADER_BYTES + 16));
        huge_fname.push(0);
        assert_eq!(
            inspect(huge_fname.as_slice(), &never).unwrap_err(),
            ERR_LIMIT_EXCEEDED
        );
    }

    #[test]
    fn rejects_duplicates_links_and_unknown_tar_entries_and_extensions() {
        let g = guid_hex(1);
        let p = format!("{g}/pathname");
        let a = format!("{g}/asset");
        let m = format!("{g}/asset.meta");
        let pr = format!("{g}/preview.png");

        // 同一 GUID 内の重複。
        assert!(
            inspect(
                build_tar_entries(
                    &[(&p, b'0', b"Assets/A.png"), (&p, b'0', b"Assets/B.png")],
                    2
                )
                .as_slice(),
                &never
            )
            .is_err()
        );
        assert!(
            inspect(
                build_tar_entries(
                    &[
                        (&p, b'0', b"Assets/A.png"),
                        (&a, b'0', b"1"),
                        (&a, b'0', b"2"),
                    ],
                    2
                )
                .as_slice(),
                &never
            )
            .is_err()
        );
        assert!(
            inspect(
                build_tar_entries(
                    &[
                        (&p, b'0', b"Assets/A.png"),
                        (&m, b'0', b"m1"),
                        (&m, b'0', b"m2"),
                    ],
                    2
                )
                .as_slice(),
                &never
            )
            .is_err()
        );
        assert!(
            inspect(
                build_tar_entries(
                    &[
                        (&p, b'0', b"Assets/A.png"),
                        (&pr, b'0', b"1"),
                        (&pr, b'0', b"2"),
                    ],
                    2
                )
                .as_slice(),
                &never
            )
            .is_err()
        );

        // 大文字・小文字違いの同一 GUID による重複。
        let upper_p = format!("{}/pathname", g.to_uppercase());
        assert!(
            inspect(
                build_tar_entries(
                    &[
                        (&p, b'0', b"Assets/A.png"),
                        (&upper_p, b'0', b"Assets/B.png")
                    ],
                    2
                )
                .as_slice(),
                &never
            )
            .is_err()
        );

        // 未知の tar エントリ名・リンク・未対応 typeflag。
        assert!(
            inspect(
                build_tar_entries(&[("Assets/direct.cs", b'0', b"x")], 2).as_slice(),
                &never
            )
            .is_err()
        );
        assert!(
            inspect(
                build_tar_entries(&[(&format!("{g}/unknown"), b'0', b"x")], 2).as_slice(),
                &never
            )
            .is_err()
        );
        assert!(inspect(build_tar_entries(&[(&a, b'2', &[])], 2).as_slice(), &never).is_err());
        assert!(inspect(build_tar_entries(&[(&a, b'1', &[])], 2).as_slice(), &never).is_err());
        assert!(
            inspect(
                build_tar_entries(&[("pax_global_header", b'g', b"15 mtime=12345\n")], 2)
                    .as_slice(),
                &never
            )
            .is_err()
        );
    }

    #[test]
    fn supports_valid_pax_and_gnu_long_name_and_rejects_unknown_pax_or_dangling() {
        let g = guid_hex(1);
        let pax_ok = format!(
            "{}{}{}{}",
            pax_record("mtime", "1700000000.123"),
            pax_record("LIBARCHIVE.xattr.com.apple.quarantine", "0000"),
            pax_record("path", &format!("{g}/pathname")),
            pax_record("size", "20"),
        );
        let mut tar = Vec::new();
        push_tar_entry(&mut tar, "PaxHeaders/x", b'x', pax_ok.as_bytes());
        // ヘッダー上の size は 0 のまま、PAX size=20 で上書きする。
        tar.extend_from_slice(&make_tar_header("ignored_name", 0, b'0'));
        tar.extend_from_slice(b"Assets/Editor/Pax.cs");
        tar.extend(std::iter::repeat_n(0u8, 512 - 20));
        push_tar_entry(
            &mut tar,
            "././@LongLink",
            b'L',
            format!("{g}/asset\0").as_bytes(),
        );
        push_tar_entry(&mut tar, "short", b'0', b"class Pax {}");
        tar.extend([0u8; 1024]);

        let findings = inspect(gzip_bytes(&tar).as_slice(), &never).unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].kind, "editor_script");
        assert_eq!(findings[0].paths, vec!["Assets/Editor/Pax.cs"]);

        // 未知の PAX キー（GNU.sparse 等）は拒否。
        let pax_unknown = pax_record("GNU.sparse.major", "1");
        let bad_pax = build_tar_entries(
            &[
                ("PaxHeaders/x", b'x', pax_unknown.as_bytes()),
                (&format!("{g}/pathname"), b'0', b"Assets/A.png"),
            ],
            2,
        );
        assert!(inspect(bad_pax.as_slice(), &never).is_err());

        // 宙ぶらりんの GNU 'L' ヘッダーは拒否。
        let dangling = build_tar_entries(&[("././@LongLink", b'L', b"orphan\0")], 2);
        assert!(inspect(dangling.as_slice(), &never).is_err());
    }

    #[test]
    fn enforces_limits_caps_finding_paths_and_honors_stop() {
        let mut items = Vec::new();
        let names: Vec<String> = (0..25)
            .map(|i| format!("Assets/Scripts/S{i:02}.cs"))
            .collect();
        for (i, name) in names.iter().enumerate() {
            items.push((i as u32 + 1, name.as_str(), Some(&b"cs"[..])));
        }
        let pkg = build_package(&items, false, false);

        // 通常検査: count は 25、paths は辞書順先頭 20 件に収まる。
        let findings = inspect(pkg.as_slice(), &never).unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].count, 25);
        assert_eq!(findings[0].paths.len(), Limits::DEFAULT.max_finding_paths);
        assert_eq!(findings[0].paths[0], "Assets/Scripts/S00.cs");
        assert_eq!(findings[0].paths[19], "Assets/Scripts/S19.cs");

        // 長いパスは表示長で丸めつつ検証を通す。
        let long_path = format!("Assets/{}/Tool.dll", "a".repeat(500));
        let long_pkg = build_package(&[(1, &long_path, Some(b"dll"))], false, false);
        let long_findings = inspect(long_pkg.as_slice(), &never).unwrap();
        assert_eq!(
            long_findings[0].paths[0].chars().count(),
            MAX_DISPLAY_PATH_CHARS
        );
        assert!(long_findings[0].paths[0].ends_with("/Tool.dll"));

        // GUID 上限。
        let mut tight = Limits::DEFAULT;
        tight.max_guids = 5;
        assert!(inspect_with_limits(pkg.as_slice(), &never, &tight).is_err());

        // 展開サイズ上限。
        let mut tight = Limits::DEFAULT;
        tight.max_unpacked_bytes = 2048;
        assert!(inspect_with_limits(pkg.as_slice(), &never, &tight).is_err());

        // tar 項目数上限。
        let mut tight = Limits::DEFAULT;
        tight.max_tar_entries = 10;
        assert!(inspect_with_limits(pkg.as_slice(), &never, &tight).is_err());

        // pathname バイト上限。
        let mut tight = Limits::DEFAULT;
        tight.max_pathname_bytes = 10;
        assert!(inspect_with_limits(pkg.as_slice(), &never, &tight).is_err());

        // pending_path_bytes 上限（asset 未到着の大量パス）。
        let mut pending_tar = Vec::new();
        for i in 0..10u32 {
            push_tar_entry(
                &mut pending_tar,
                &format!("{}/pathname", guid_hex(i + 1)),
                b'0',
                format!("Assets/Scripts/Item{i:02}.cs").as_bytes(),
            );
        }
        pending_tar.extend([0u8; 1024]);
        let mut tight = Limits::DEFAULT;
        tight.max_pending_path_bytes = 64;
        assert!(inspect_with_limits(gzip_bytes(&pending_tar).as_slice(), &never, &tight).is_err());

        // 即時キャンセル。
        let err = inspect(pkg.as_slice(), &|| true).unwrap_err();
        assert_eq!(err, ERR_CANCELLED);

        // 読み取り途中で stop が真になるケース（大きな asset をスキップ中）。
        let big = vec![0x41u8; 512 * 1024];
        let big_pkg = build_package(&[(1, "Assets/Big.bin", Some(&big))], false, false);
        let calls = AtomicUsize::new(0);
        let flag = AtomicBool::new(false);
        let stop_midway = || {
            if calls.fetch_add(1, Ordering::Relaxed) >= 4 {
                flag.store(true, Ordering::Relaxed);
            }
            flag.load(Ordering::Relaxed)
        };
        let err = inspect(big_pkg.as_slice(), &stop_midway).unwrap_err();
        assert_eq!(err, ERR_CANCELLED);
    }
}
