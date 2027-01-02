//! ライブラリ内の圧縮ファイルを読み取り専用で開く。内部の名前を OS に渡さない。
use super::{
    Listing, ListingBuilder, MAX_SOLID_BYTES, MAX_ZIP_ENTRIES, TOO_LARGE, ZipEntryView, ZipInput,
    complete_entries,
};
use sevenz_rust2::{BlockDecoder, Password};
use std::collections::{BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};

type Input = BufReader<File>;
const ENCRYPTED: &str = "パスワード付きの圧縮ファイルには対応していません";
const MULTI: &str = "分割された圧縮ファイルには対応していません";
const FAILED: &str = "圧縮ファイルを読めません。壊れているか、未対応の形式です";
const MEMORY_KIB: usize = 256 * 1024;
pub const STOPPED: &str = "圧縮ファイルの読み取りを中止しました";

pub enum Archive {
    Zip(zip::ZipArchive<ZipInput>),
    Seven(sevenz_rust2::Archive, Input),
    Rar(rar_reader::Archive<Input>),
}

fn seven_error(err: sevenz_rust2::Error) -> String {
    use sevenz_rust2::Error::*;
    match err {
        PasswordRequired | MaybeBadPassword(_) => ENCRYPTED,
        MaxMemLimited { .. } | EntryLimitExceeded { .. } | TotalSizeLimitExceeded { .. } => {
            TOO_LARGE
        }
        _ => "7z を読めません。破損、暗号化、または未対応の圧縮方式の可能性があります",
    }
    .into()
}

fn rar_error(err: rar_reader::Error) -> String {
    use rar_reader::{Error, Unsupported};
    match err {
        Error::MissingVolume(_) | Error::WrongVolume { .. } | Error::NotFirstVolume => MULTI,
        Error::Unsupported(Unsupported::EncryptedData | Unsupported::EncryptedHeaders) => ENCRYPTED,
        Error::Limit(_) => TOO_LARGE,
        _ => "RAR を読めません。壊れているか、未対応の圧縮方式です",
    }
    .into()
}

impl Archive {
    pub fn open(path: &Path) -> Result<Self, String> {
        let input = || {
            File::open(path)
                .map(BufReader::new)
                .map_err(|_| "圧縮ファイルを開けません")
        };
        match path
            .extension()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .to_str()
        {
            Some("zip") => open_zip(path).map(Self::Zip),
            Some("7z") => {
                let mut file = input()?;
                let info = sevenz_rust2::Archive::read_with_memory_limit(
                    &mut file,
                    &Password::empty(),
                    MEMORY_KIB,
                )
                .map_err(seven_error)?;
                if info.files.len() > MAX_ZIP_ENTRIES {
                    return Err(TOO_LARGE.into());
                }
                if (0..info.files.len()).any(|i| info.is_file_encrypted(i)) {
                    return Err(ENCRYPTED.into());
                }
                Ok(Self::Seven(info, file))
            }
            Some("rar") => {
                let mut limits = rar_reader::Limits::default();
                limits.max_entries = MAX_ZIP_ENTRIES as u32;
                limits.max_total_size = MAX_SOLID_BYTES;
                limits.max_memory = (MEMORY_KIB * 1024) as u64;
                limits.sfx_search = 0;
                let rar = rar_reader::Archive::with_limits(input()?, limits).map_err(rar_error)?;
                if rar.is_multi_volume() {
                    return Err(MULTI.into());
                }
                if rar.entries().iter().any(|e| e.encrypted) {
                    return Err(ENCRYPTED.into());
                }
                Ok(Self::Rar(rar))
            }
            _ => Err("ZIP・7z・RAR のいずれかを選んでください".into()),
        }
    }

    pub fn entries(&mut self) -> Result<Listing, String> {
        let mut entries = ListingBuilder::default();
        match self {
            Self::Zip(zip) => return zip_entries(zip),
            Self::Seven(info, _) => {
                for (i, e) in info.files.iter().enumerate() {
                    let attrs = e.windows_attributes;
                    let link = attrs & 0x400 != 0 || (attrs >> 16) & 0xf000 == 0xa000;
                    entries.add_solid(
                        i,
                        &e.name,
                        e.is_directory,
                        e.size,
                        link || e.is_anti_item,
                    )?;
                }
            }
            Self::Rar(rar) => {
                for (i, e) in rar.entries().iter().enumerate() {
                    entries.add_solid(
                        i,
                        &e.name,
                        e.is_dir(),
                        e.size,
                        !e.is_file() && !e.is_dir(),
                    )?;
                }
            }
        }
        entries.finish(false)
    }

    pub fn complete_entries(&mut self) -> Result<Vec<(usize, ZipEntryView)>, String> {
        complete_entries(self.entries()?)
    }

    /// 選択番号に対応するストリームを渡す。ソリッド圧縮でもブロックごとに 1 回だけ読む。
    pub fn visit(
        &mut self,
        indices: &[usize],
        stop: &dyn Fn() -> bool,
        mut consume: impl FnMut(usize, &mut dyn Read) -> Result<(), String>,
    ) -> Result<(), String> {
        if stop() {
            return Err(STOPPED.into());
        }
        // ソリッド書庫では選択外の項目も自分で読み切る。ライブラリ内部の
        // スキップに任せると、前の大きな項目を復号している間に中断できない。
        let mut read_member = |order: Option<usize>, reader: &mut dyn Read| -> Result<(), String> {
            let cancelled = std::cell::Cell::new(false);
            let check = || {
                cancelled.set(cancelled.get() || stop());
                cancelled.get()
            };
            let mut reader = Interruptible(reader, &check);
            let result = order
                .map_or(Ok(()), |order| consume(order, &mut reader))
                .and_then(|_| {
                    io::copy(&mut reader, &mut io::sink())
                        .map(|_| ())
                        .map_err(|_| FAILED.to_owned())
                });
            if check() { Err(STOPPED.into()) } else { result }
        };
        let mut selected: HashMap<usize, usize> = indices
            .iter()
            .copied()
            .enumerate()
            .map(|(order, index)| (index, order))
            .collect();
        if selected.len() != indices.len() {
            return Err("同じファイルが複数回選ばれています".into());
        }
        match self {
            Self::Zip(zip) => {
                for (order, &index) in indices.iter().enumerate() {
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    let mut entry = zip.by_index(index).map_err(|_| FAILED)?;
                    // ZIP の展開量は呼び出し側が宣言サイズ + 1 で制限する。
                    consume(order, &mut Interruptible(&mut entry, stop))?;
                }
            }
            Self::Seven(info, file) => {
                let mut blocks = BTreeSet::new();
                for (order, &index) in indices.iter().enumerate() {
                    if let Some(block) = info.stream_map.file_block_index[index] {
                        blocks.insert(block);
                    } else {
                        read_member(Some(order), &mut io::empty())?;
                        selected.remove(&index);
                    }
                }
                for block in blocks {
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    let mut index = info.stream_map.block_first_file_index[block];
                    let mut failure = None;
                    BlockDecoder::new_with_memory_limit(
                        1,
                        MEMORY_KIB,
                        block,
                        info,
                        &Password::empty(),
                        file,
                    )
                    .for_each_entries(&mut |_, reader| {
                        if let Err(err) = read_member(selected.remove(&index), reader) {
                            failure = Some(err);
                            return Ok(false);
                        }
                        index += 1;
                        Ok(true)
                    })
                    .map_err(seven_error)?;
                    if let Some(err) = failure {
                        return Err(err);
                    }
                }
                if !selected.is_empty() {
                    return Err(FAILED.into());
                }
            }
            Self::Rar(rar) => {
                let mut ordered: BTreeSet<usize> = selected.keys().copied().collect();
                if rar.is_solid()
                    && let Some(&last) = ordered.last()
                {
                    ordered.extend((0..last).filter(|&i| rar.entries()[i].is_file()));
                }
                for index in ordered {
                    if stop() {
                        return Err(STOPPED.into());
                    }
                    // RAR は Write に出力する。パイプでつなぎ、ファイル全体をメモリやディスクに置かない。
                    let archive = &mut *rar;
                    std::thread::scope(|scope| -> Result<(), String> {
                        let (mut reader, mut writer) = io::pipe().map_err(|_| FAILED)?;
                        let worker = std::thread::Builder::new()
                            .spawn_scoped(scope, move || archive.extract(index, &mut writer))
                            .map_err(|_| FAILED)?;
                        let result = read_member(selected.get(&index).copied(), &mut reader);
                        drop(reader);
                        let extracted = worker.join().map_err(|_| FAILED)?;
                        result?;
                        extracted.map_err(rar_error)?;
                        Ok(())
                    })?;
                }
            }
        }
        Ok(())
    }
}

pub struct Interruptible<'a, R>(pub R, pub &'a dyn Fn() -> bool);
impl<R: Read> Read for Interruptible<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if (self.1)() {
            return Err(io::Error::other("検査を中止したか、時間の上限に達しました"));
        }
        self.0.read(buf)
    }
}

/// zip decodes names without the UTF-8 flag as CP437, but on Japanese Windows they are
/// usually Shift_JIS. Valid UTF-8 (Mac, 7-Zip, flagged names) is kept as is; anything that is
/// neither falls back to the zip crate's own decoding.
pub fn decode_zip_name(raw: &[u8], fallback: &str) -> String {
    if raw.is_ascii() {
        return fallback.to_string();
    }
    if let Ok(text) = std::str::from_utf8(raw) {
        return text.to_string();
    }
    let (text, _, had_errors) = encoding_rs::SHIFT_JIS.decode(raw);
    if had_errors {
        fallback.to_string()
    } else {
        text.into_owned()
    }
}

pub fn open_zip(path: &Path) -> Result<zip::ZipArchive<ZipInput>, String> {
    let file = File::open(path).map_err(|_| "zip を開けません".to_string())?;
    checked_zip(file)
}

pub fn checked_zip(file: File) -> Result<zip::ZipArchive<ZipInput>, String> {
    super::checked_zip(file, |input| {
        zip::ZipArchive::new(input).map(|archive| {
            let count = archive.len();
            (archive, count)
        })
    })
}

/// 一覧と取り出しで同じ項目を指すよう、目次の番号を保つ。
pub fn zip_entries(archive: &mut zip::ZipArchive<ZipInput>) -> Result<Listing, String> {
    let total = archive.len();
    let mut truncated = total > MAX_ZIP_ENTRIES;
    let mut entries = ListingBuilder::default();
    for index in 0..total.min(MAX_ZIP_ENTRIES) {
        let Ok(entry) = archive.by_index_raw(index) else {
            truncated = true;
            continue;
        };
        let name = decode_zip_name(entry.name_raw(), entry.name());
        entries.add_zip(
            index,
            &name,
            entry.is_dir(),
            entry.size(),
            entry.is_symlink(),
        );
    }
    entries.finish(truncated)
}

pub fn read_zip(path: PathBuf) -> Result<(Vec<ZipEntryView>, bool), String> {
    let (entries, truncated) = Archive::open(&path)?.entries()?;
    Ok((
        entries.into_iter().map(|(_, entry)| entry).collect(),
        truncated,
    ))
}
