//! tar の順序に依存せず、配置先が確定した本文だけを解析へ渡す。
use super::{
    ERR_INVALID_FORMAT, Guid, IO_CHUNK_BYTES, Limits, RULE_BUILD_CONFIG, RULE_DLL, RULE_EXECUTABLE,
    RULE_NATIVE_PLUGIN, classify_file_path, is_versioned_so, read_exact_raw,
};
use crate::script_analysis::Analysis;
use sha2::{Digest, Sha256};
use std::{cell::Cell, collections::HashMap, io::Read, rc::Rc};

mod settings;
use settings::{Assemblies, Meta};

const SLOT: u64 = 8 << 20;
const SOURCE: u64 = 1 << 20;
const SOURCE_TOTAL: u64 = 32 << 20;
const MAX_FILES: usize = 2000;
const META: u64 = 128 << 10;
const META_TOTAL: u64 = 64 << 20;
const MAX_PE_OFFSET: usize = 64 << 10;

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    First,
    Second,
    Reading,
    Complete,
}

#[derive(Default)]
pub(crate) struct Content {
    changes: Option<Changes>,
    av: crate::av::Package,
    phase: Phase,
    retry: bool,
    analysis: Analysis,
    paths: HashMap<Guid, Rc<str>>,
    path_bytes: usize,
    pending_meta: HashMap<Guid, Meta>,
    pending_assets: HashMap<Guid, Profile>,
    // pathname より先に来た直近の asset だけを保持。追い出した本文は保存しない。
    slot: Vec<u8>,
    owner: Option<Guid>,
    deferred: HashMap<Guid, Plan>,
    source_count: usize,
    source_bytes: u64,
    meta_bytes: u64,
    assemblies: Assemblies,
}

// 検査用の本文スロットと独立。pathname より先に来る本文もハッシュだけ残す。
#[derive(Default)]
struct Changes {
    meta: HashMap<Guid, [u8; 32]>,
    assets: HashMap<Guid, ([u8; 32], bool)>,
    incomplete: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct Fingerprint {
    pub guid: String,
    pub kind: String,
    pub body: String,
    pub path: String,
    pub editor: bool,
    pub meta: Option<String>,
}

fn code_kind(path: &str, binary: bool) -> Option<&'static str> {
    let rules = classify_file_path(path);
    if rules & RULE_DLL != 0 {
        Some("DLL")
    } else if rules & (super::RULE_CSHARP_SCRIPT | super::RULE_EDITOR_SCRIPT) != 0 {
        Some("C#")
    } else if rules & RULE_NATIVE_PLUGIN != 0 {
        Some("ネイティブプラグイン")
    } else if binary || rules & RULE_EXECUTABLE != 0 {
        Some("実行形式・スクリプト")
    } else if rules & (RULE_BUILD_CONFIG | super::RULE_ASSEMBLY_DEF) != 0 {
        Some("ビルド・アセンブリ設定")
    } else {
        None
    }
}

struct Profile {
    size: u64,
    binary: bool,
}

/// 解析と追加検査の対象・上限は独立。再走査時は予約済みの分だけ読む。
struct Plan {
    size: u64,
    analyze: bool,
    av_ext: Option<&'static str>,
}

/// セキュリティ製品に渡す拡張子は固定の候補のみ。元のパスや名前を渡さない。
fn av_extension(filename: &str, ext: &str, binary: bool, rules: u16) -> Option<&'static str> {
    if binary && rules & (RULE_DLL | RULE_NATIVE_PLUGIN | RULE_EXECUTABLE) == 0 {
        return Some("bin");
    }
    match ext {
        "cs" => Some("cs"),
        "dll" => Some("dll"),
        "exe" => Some("exe"),
        "so" => Some("so"),
        "dylib" => Some("dylib"),
        "rsp" => Some("rsp"),
        "asmdef" => Some("asmdef"),
        "asmref" => Some("asmref"),
        "js" => Some("js"),
        "ps1" => Some("ps1"),
        "bat" => Some("bat"),
        "cmd" => Some("cmd"),
        "vbs" => Some("vbs"),
        _ if rules & (RULE_NATIVE_PLUGIN | RULE_EXECUTABLE | RULE_BUILD_CONFIG) != 0 => {
            let filename = filename.trim_end_matches([' ', '.']).to_ascii_lowercase();
            Some(if is_versioned_so(&filename) {
                "so"
            } else {
                "bin"
            })
        }
        _ => None,
    }
}

fn extension(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or_default();
    crate::library_files::filename_extension(name)
        .unwrap_or("")
        .to_ascii_lowercase()
}

impl Content {
    pub(crate) fn track_changes(&mut self) {
        self.changes = Some(Changes::default());
    }

    pub(crate) fn fingerprints(&self) -> Option<Vec<Fingerprint>> {
        let changes = self.changes.as_ref()?;
        if changes.incomplete {
            return None;
        }
        let mut result = Vec::new();
        for (guid, (digest, binary)) in &changes.assets {
            let path = self.paths.get(guid)?;
            let Some(kind) = code_kind(path, *binary) else {
                continue;
            };
            if result.len() >= MAX_FILES {
                return None;
            }
            result.push(Fingerprint {
                guid: crate::mcp_api::hex(guid),
                kind: kind.into(),
                body: crate::mcp_api::hex(digest),
                path: crate::mcp_api::hex(&Sha256::digest(path.as_bytes())),
                editor: path.rsplit_once('/').is_some_and(|(parent, _)| {
                    parent.split('/').any(|p| {
                        p.trim_end_matches([' ', '.'])
                            .eq_ignore_ascii_case("Editor")
                    })
                }),
                meta: changes.meta.get(guid).map(|hash| crate::mcp_api::hex(hash)),
            });
        }
        result.sort_unstable_by(|a, b| a.guid.cmp(&b.guid));
        Some(result)
    }

    pub(crate) fn with_av(av: crate::av::Package) -> Self {
        Self {
            av,
            ..Self::default()
        }
    }

    pub(crate) fn take_av(&mut self) -> crate::av::Package {
        std::mem::take(&mut self.av)
    }

    pub(super) fn begin(&mut self) -> Result<(), String> {
        if !matches!(self.phase, Phase::First | Phase::Second) {
            return Err(ERR_INVALID_FORMAT.into());
        }
        self.phase = Phase::Reading;
        Ok(())
    }

    pub(super) fn complete(&mut self) {
        self.phase = Phase::Complete;
    }

    pub(crate) fn next_pass(&mut self) -> bool {
        if self.phase != Phase::Complete || self.retry || self.deferred.is_empty() {
            return false;
        }
        self.phase = Phase::Second;
        self.retry = true;
        self.owner = None;
        self.slot.clear();
        true
    }

    pub(crate) fn finish(mut self) -> Result<Analysis, String> {
        if self.phase != Phase::Complete || !self.deferred.is_empty() {
            return Err(ERR_INVALID_FORMAT.into());
        }
        self.assemblies.finish(&mut self.analysis);
        Ok(self.analysis)
    }

    pub(super) fn pathname(
        &mut self,
        guid: Guid,
        path: String,
        stop: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        if self.retry {
            if self.paths.get(&guid).is_some_and(|p| **p != path) {
                return Err(ERR_INVALID_FORMAT.into());
            }
            return Ok(());
        }
        self.path_bytes = self.path_bytes.saturating_add(path.len());
        if self.path_bytes > Limits::DEFAULT.max_pending_path_bytes {
            self.analysis.partial(&path);
            self.av.incomplete();
            return Ok(());
        }
        let path: Rc<str> = path.into();
        self.paths.insert(guid, path.clone());
        if let Some(meta) = self.pending_meta.remove(&guid) {
            meta.report(&path, &mut self.analysis);
        }
        if let Some(profile) = self.pending_assets.remove(&guid)
            && let Some(plan) = self.reserve(&path, &profile)
        {
            if self.owner == Some(guid) {
                let data = std::mem::take(&mut self.slot);
                self.analyze(guid, &path, &data, stop, plan);
                self.slot = data;
                self.owner = None;
            } else {
                self.deferred.insert(guid, plan);
            }
        }
        Ok(())
    }

    pub(super) fn meta(
        &mut self,
        reader: &mut impl Read,
        guid: Guid,
        size: u64,
        stop: &dyn Fn() -> bool,
        stopped: &Cell<bool>,
    ) -> Result<u64, String> {
        if self.retry {
            return Ok(0);
        }
        let (used, flags) = if size > META || size > META_TOTAL - self.meta_bytes {
            if let Some(changes) = &mut self.changes {
                changes.incomplete = true;
            }
            (0, Meta::incomplete())
        } else {
            self.meta_bytes += size;
            let mut buf = vec![0; size as usize];
            read_exact_raw(reader, &mut buf, stop, stopped)?;
            if let Some(changes) = &mut self.changes {
                changes.meta.insert(guid, Sha256::digest(&buf).into());
            }
            (size, Meta::parse(guid, &buf)?)
        };
        if let Some(path) = self.paths.get(&guid) {
            flags.report(path, &mut self.analysis);
        } else {
            self.pending_meta.insert(guid, flags);
        }
        Ok(used)
    }

    /// 読み取ったバイト数を返す。残りと tar パディングは構造検査側が読む。
    pub(super) fn asset(
        &mut self,
        reader: &mut impl Read,
        guid: Guid,
        size: u64,
        stop: &dyn Fn() -> bool,
        stopped: &Cell<bool>,
    ) -> Result<u64, String> {
        let path = self.paths.get(&guid).cloned();
        if self.retry {
            let Some(plan) = self.deferred.remove(&guid) else {
                return Ok(0);
            };
            if plan.size != size {
                return Err(ERR_INVALID_FORMAT.into());
            }
            let path = path.ok_or(ERR_INVALID_FORMAT)?;
            let mut buf = std::mem::take(&mut self.slot);
            extend(reader, &mut buf, size as usize, stop, stopped)?;
            self.analyze(guid, &path, &buf, stop, plan);
            self.slot = buf;
            self.slot.clear();
            return Ok(size);
        }
        // 拡張子にかかわらず実行形式を有界で確認。既知の配置先を読む際には
        // 別の GUID が待っているスロットを追い出さない。
        let save = path.is_none() && size <= SLOT;
        let mut buf = if save {
            std::mem::take(&mut self.slot)
        } else {
            Vec::new()
        };
        buf.clear();
        extend(reader, &mut buf, size.min(64) as usize, stop, stopped)?;
        if let Some(offset) = pe_offset(&buf)
            && (offset + 4) as u64 <= size
        {
            extend(reader, &mut buf, offset + 4, stop, stopped)?;
        }
        let profile = Profile {
            size,
            binary: is_binary(&buf),
        };
        let binary = profile.binary;
        let track =
            self.changes.is_some() && path.as_ref().is_none_or(|p| code_kind(p, binary).is_some());
        if let Some(path) = path {
            if let Some(plan) = self.reserve(&path, &profile) {
                extend(reader, &mut buf, size as usize, stop, stopped)?;
                self.analyze(guid, &path, &buf, stop, plan);
            }
        } else {
            self.pending_assets.insert(guid, profile);
            if save {
                extend(reader, &mut buf, size as usize, stop, stopped)?;
                if let Some(changes) = &mut self.changes {
                    changes
                        .assets
                        .insert(guid, (Sha256::digest(&buf).into(), binary));
                }
                self.owner = Some(guid);
                self.slot = buf;
                return Ok(size);
            }
        }
        if track && let Some(changes) = &mut self.changes {
            let mut sha = Sha256::new();
            sha.update(&buf);
            let mut left = size - buf.len() as u64;
            if left > 0 {
                buf.resize(IO_CHUNK_BYTES, 0);
                while left > 0 {
                    let n = left.min(buf.len() as u64) as usize;
                    read_exact_raw(reader, &mut buf[..n], stop, stopped)?;
                    sha.update(&buf[..n]);
                    left -= n as u64;
                }
            }
            changes.assets.insert(guid, (sha.finalize().into(), binary));
            return Ok(size);
        }
        Ok(buf.len() as u64)
    }

    /// 予約は配置先とサイズが初めて揃ったときに一度だけ行う。再走査で上限を戻さない。
    fn reserve(&mut self, path: &str, profile: &Profile) -> Option<Plan> {
        // .app / .bundle などの配下全体は構造上の要確認。画像や文書まで
        // 製品へ渡さないよう、追加検査はファイル自身の種類・ヘッダーで決める。
        let filename = path.rsplit('/').next().unwrap_or_default();
        let rules = classify_file_path(filename);
        if profile.binary && rules & (RULE_DLL | RULE_NATIVE_PLUGIN | RULE_EXECUTABLE) == 0 {
            self.analysis.add(
                "binary_header",
                "拡張子と異なる実行形式のヘッダー（C# 静的解析の対象外）",
                path,
                true,
            );
        }
        let ext = extension(path);
        let av_ext = av_extension(filename, &ext, profile.binary, rules)
            .filter(|&ext| self.av.reserve(ext, profile.size));
        let analyze = matches!(ext.as_str(), "cs" | "asmdef" | "asmref" | "rsp")
            && self.reserve_source(path, profile);
        (analyze || av_ext.is_some()).then_some(Plan {
            size: profile.size,
            analyze,
            av_ext,
        })
    }

    fn reserve_source(&mut self, path: &str, profile: &Profile) -> bool {
        if self.source_count >= MAX_FILES
            || profile.size > SOURCE
            || profile.size > SOURCE_TOTAL - self.source_bytes
        {
            self.analysis.partial(path);
            return false;
        }
        self.source_count += 1;
        self.source_bytes += profile.size;
        true
    }

    fn analyze(
        &mut self,
        guid: Guid,
        path: &str,
        bytes: &[u8],
        stop: &dyn Fn() -> bool,
        plan: Plan,
    ) {
        debug_assert_eq!(bytes.len() as u64, plan.size);
        if let Some(ext) = plan.av_ext {
            self.av.scan(ext, bytes, stop);
        }
        if !plan.analyze {
            return;
        }
        match extension(path).as_str() {
            "cs" => {
                self.analysis.csharp(path, bytes, stop);
                self.assemblies.script(path);
            }
            "asmdef" | "asmref" => self
                .assemblies
                .config(guid, path, bytes, &mut self.analysis),
            "rsp" => settings::response_file(path, bytes, &mut self.analysis),
            _ => {}
        }
    }
}

fn extend(
    reader: &mut impl Read,
    buf: &mut Vec<u8>,
    total: usize,
    stop: &dyn Fn() -> bool,
    stopped: &Cell<bool>,
) -> Result<(), String> {
    let start = buf.len();
    buf.reserve_exact(total - start);
    buf.resize(total, 0);
    for chunk in buf[start..].chunks_mut(IO_CHUNK_BYTES) {
        read_exact_raw(reader, chunk, stop, stopped)?;
    }
    Ok(())
}

fn pe_offset(bytes: &[u8]) -> Option<usize> {
    if !bytes.starts_with(b"MZ") {
        return None;
    }
    let offset = u32::from_le_bytes(bytes.get(60..64)?.try_into().ok()?) as usize;
    (64..=MAX_PE_OFFSET).contains(&offset).then_some(offset)
}

fn is_binary(bytes: &[u8]) -> bool {
    if let Some(at) = pe_offset(bytes) {
        return bytes.get(at..at + 4) == Some(b"PE\0\0");
    }
    match bytes.get(..4) {
        Some(b"\x7fELF") => {
            matches!(bytes.get(4), Some(1 | 2)) && matches!(bytes.get(5), Some(1 | 2))
        }
        Some(
            b"\xfe\xed\xfa\xce" | b"\xce\xfa\xed\xfe" | b"\xfe\xed\xfa\xcf" | b"\xcf\xfa\xed\xfe",
        ) => bytes.len() >= 28,
        // Fat Mach-O の magic は Java class と重なるためアーキテクチャ数も確かめる。
        Some(b"\xca\xfe\xba\xbe" | b"\xca\xfe\xba\xbf") if bytes.len() >= 28 => {
            (1..=32).contains(&u32::from_be_bytes(bytes[4..8].try_into().unwrap()))
        }
        Some(b"\xbe\xba\xfe\xca" | b"\xbf\xba\xfe\xca") if bytes.len() >= 28 => {
            (1..=32).contains(&u32::from_le_bytes(bytes[4..8].try_into().unwrap()))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::av::{AvScan, AvScanner, Session};

    struct NoCalls;
    impl AvScanner for NoCalls {
        fn scan(&mut self, _: &str, _: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
            panic!("上限外の本文は渡さない");
        }
    }

    #[test]
    fn missing_path_and_over_limit_binary_are_never_approved_as_scanned() {
        let session = Session::with_scanner(Box::new(NoCalls));
        let mut content = Content::with_av(session.package());
        content.path_bytes = Limits::DEFAULT.max_pending_path_bytes;
        content
            .pathname([1; 16], "Assets/Plugin.dll".into(), &|| false)
            .unwrap();
        assert!(content.analysis.partial);
        assert_eq!(content.take_av().result(), AvScan::Partial);

        let mut content = Content::with_av(session.package());
        assert!(
            content
                .reserve(
                    "Assets/Plugin.dll",
                    &Profile {
                        size: (32 << 20) + 1,
                        binary: false
                    }
                )
                .is_none()
        );
        assert_eq!(content.take_av().result(), AvScan::Partial);

        let mut content = Content::with_av(session.package());
        assert!(
            content
                .reserve(
                    "Assets/Image.png",
                    &Profile {
                        size: 10,
                        binary: false
                    }
                )
                .is_none()
        );
        assert_eq!(content.take_av().result(), AvScan::NoTargets);
    }
}
