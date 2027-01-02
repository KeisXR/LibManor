//! ZIP central-directory bounds and the exact input visible during parsing.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::sync::{Arc, Weak};

/// Entries a zip may declare before it is refused unread. The zip reader parses the whole
/// central directory before `MAX_ZIP_ENTRIES` applies, and the listing's timeout only stops
/// waiting for it, so the declared size is checked first. Asset zips hold far fewer.
const MAX_ZIP_DECLARED_ENTRIES: u64 = 200_000;
/// Central directory bytes a zip may declare (names, sizes and offsets of its entries).
const MAX_ZIP_DIRECTORY_BYTES: u64 = 64 * 1024 * 1024;

const NOT_A_ZIP: &str = "zip として読めません。壊れているか、別の形式です";
const ZIP_TOO_LARGE: &str = "zip の中身が多すぎるため、一覧を表示できません";

fn le16(bytes: &[u8], at: usize) -> u64 {
    u64::from(u16::from_le_bytes([bytes[at], bytes[at + 1]]))
}

fn le32(bytes: &[u8], at: usize) -> u64 {
    u64::from(u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()))
}

fn le64(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap())
}

fn read_at<R: Read + Seek>(reader: &mut R, at: u64, buf: &mut [u8]) -> std::io::Result<()> {
    reader.seek(SeekFrom::Start(at))?;
    reader.read_exact(buf)
}

#[derive(Debug)]
struct ZipDirectory {
    offset: u64,
    bytes: Vec<u8>,
    entries: usize,
}

/// 目次と終端を同じスナップショットで検証する。分割・自己展開・末尾の余剰データは扱わない。
fn zip_directory_ok<R: Read + Seek>(reader: &mut R) -> Result<ZipDirectory, String> {
    const EOCD: u32 = 0x0605_4b50;
    const LOCATOR: u32 = 0x0706_4b50;
    const EOCD64: u32 = 0x0606_4b50;
    const EOCD_LEN: usize = 22;
    const CENTRAL_HEADER_LEN: u64 = 46;
    let io = |_: std::io::Error| NOT_A_ZIP.to_string();
    let len = reader.seek(SeekFrom::End(0)).map_err(io)?;
    if len < EOCD_LEN as u64 {
        return Err(NOT_A_ZIP.into());
    }
    let tail_len = len.min(EOCD_LEN as u64 + u64::from(u16::MAX));
    let tail_start = len - tail_len;
    let mut tail = vec![0u8; tail_len as usize];
    read_at(reader, tail_start, &mut tail).map_err(io)?;
    let mut candidates = (0..=tail.len() - EOCD_LEN).filter(|&at| {
        le32(&tail, at) == u64::from(EOCD)
            && at + EOCD_LEN + le16(&tail, at + 20) as usize == tail.len()
    });
    let at = candidates.next().ok_or(NOT_A_ZIP)?;
    let record = &tail[at..at + EOCD_LEN];
    if candidates.next().is_some() || le32(record, 4) != 0 || le16(record, 8) != le16(record, 10) {
        return Err(NOT_A_ZIP.into());
    }
    let eocd_pos = tail_start + at as u64;
    let mut end = eocd_pos;
    let mut entries = le16(record, 10);
    let mut size = le32(record, 12);
    let mut offset = le32(record, 16);
    let mut footer = Vec::new();
    if entries == 0xFFFF || offset == 0xFFFF_FFFF {
        let mut locator = [0u8; 20];
        if eocd_pos >= 20
            && read_at(reader, eocd_pos - 20, &mut locator).is_ok()
            && le32(&locator, 0) == u64::from(LOCATOR)
        {
            end = le64(&locator, 8);
            let mut zip64 = [0u8; 56];
            if end.checked_add(76) != Some(eocd_pos)
                || le32(&locator, 4) != 0
                || le32(&locator, 16) != 1
            {
                return Err(NOT_A_ZIP.into());
            }
            read_at(reader, end, &mut zip64).map_err(io)?;
            if le32(&zip64, 0) != u64::from(EOCD64)
                || le64(&zip64, 4) != 44
                || le64(&zip64, 16) != 0
                || le64(&zip64, 24) != le64(&zip64, 32)
                || (entries != 0xFFFF && entries != le64(&zip64, 32))
                || (size != 0xFFFF_FFFF && size != le64(&zip64, 40))
                || (offset != 0xFFFF_FFFF && offset != le64(&zip64, 48))
            {
                return Err(NOT_A_ZIP.into());
            }
            entries = le64(&zip64, 32);
            size = le64(&zip64, 40);
            offset = le64(&zip64, 48);
            footer.extend(zip64);
            footer.extend(locator);
        }
    }
    if entries > MAX_ZIP_DECLARED_ENTRIES || size > MAX_ZIP_DIRECTORY_BYTES {
        return Err(ZIP_TOO_LARGE.into());
    }
    if offset.checked_add(size) != Some(end) || entries * CENTRAL_HEADER_LEN > size {
        return Err(NOT_A_ZIP.into());
    }
    let mut bytes = Vec::with_capacity(size as usize + footer.len() + tail.len() - at);
    bytes.resize(size as usize, 0);
    read_at(reader, offset, &mut bytes).map_err(io)?;
    if footer.is_empty()
        && entries == 0xFFFF
        && bytes.len() >= 20
        && le32(&bytes, bytes.len() - 20) == u64::from(LOCATOR)
    {
        return Err(NOT_A_ZIP.into());
    }
    // zip は同名を IndexMap に上書きしてしまうため、生の名前でも検査する。
    let mut names = HashSet::new();
    let mut pos = 0;
    for _ in 0..entries {
        let header = bytes.get(pos..pos + 46).ok_or(NOT_A_ZIP)?;
        if !header.starts_with(b"PK\x01\x02") || le16(header, 34) != 0 {
            return Err(NOT_A_ZIP.into());
        }
        let start = pos + 46;
        let next = start + le16(header, 28) as usize;
        if !names.insert(bytes.get(start..next).ok_or(NOT_A_ZIP)?) {
            return Err("zip 内に同名の項目があり、区別できません".into());
        }
        pos = next + (le16(header, 30) + le16(header, 32)) as usize;
    }
    if pos != bytes.len() {
        return Err(NOT_A_ZIP.into());
    }
    bytes.extend(footer);
    bytes.extend_from_slice(&tail[at..]);
    // zip 4 は目次が壊れていると、コメント・目次内も含め別の終端を探し直す。
    if bytes.windows(4).filter(|w| *w == b"PK\x05\x06").count() != 1 {
        return Err(NOT_A_ZIP.into());
    }
    Ok(ZipDirectory {
        offset,
        bytes,
        entries: entries as usize,
    })
}

/// ZipArchive::new の間だけ検証済みの目次を見せ、本文中の別の終端への後戻りを防ぐ。
/// 構築後はスナップショットを破棄し、同じハンドルから選んだ項目だけを読む。
pub struct ZipInput {
    file: BufReader<File>,
    directory: Weak<ZipDirectory>,
    position: u64,
}

impl Seek for ZipInput {
    fn seek(&mut self, from: SeekFrom) -> std::io::Result<u64> {
        let Some(dir) = self.directory.upgrade() else {
            return self.file.seek(from);
        };
        let pos = match from {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::End(n) => (dir.offset + dir.bytes.len() as u64).checked_add_signed(n),
            SeekFrom::Current(n) => self.position.checked_add_signed(n),
        };
        self.position = pos.ok_or_else(|| std::io::Error::other(NOT_A_ZIP))?;
        Ok(self.position)
    }
}

impl Read for ZipInput {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(dir) = self.directory.upgrade() else {
            return self.file.read(buf);
        };
        let n = if self.position < dir.offset {
            // 終端検索の先読み範囲にはゼロだけを返す。
            let pad = dir.offset - self.position;
            if pad > 65536 {
                return Err(std::io::Error::other(NOT_A_ZIP));
            }
            let n = (pad as usize).min(buf.len());
            buf[..n].fill(0);
            n
        } else {
            let at = (self.position - dir.offset).min(dir.bytes.len() as u64) as usize;
            (&dir.bytes[at..]).read(buf)?
        };
        self.position += n as u64;
        Ok(n)
    }
}

/// Keep the verified snapshot alive only while the host's ZIP decoder opens
/// the archive. Reject name collisions introduced by that decoder as well.
pub fn checked_zip<A, E>(
    file: File,
    open: impl FnOnce(ZipInput) -> Result<(A, usize), E>,
) -> Result<A, String> {
    let mut reader = BufReader::new(file);
    let dir = Arc::new(zip_directory_ok(&mut reader)?);
    let (archive, count) = open(ZipInput {
        file: reader,
        directory: Arc::downgrade(&dir),
        position: 0,
    })
    .map_err(|_| NOT_A_ZIP)?;
    if count != dir.entries {
        return Err("zip 内に同じ名前に復号される項目があり、区別できません".into());
    }
    Ok(archive)
}

#[cfg(feature = "test-support")]
pub fn validate_zip_directory<R: Read + Seek>(reader: &mut R) -> Result<(), String> {
    zip_directory_ok(reader).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn directory_offsets_and_disk_numbers_are_checked_before_opening() {
        let mut bytes = *b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0";
        assert_eq!(
            zip_directory_ok(&mut Cursor::new(bytes)).unwrap().entries,
            0
        );
        for field in [4, 6, 8, 10, 12, 16, 20] {
            bytes[field] = 1;
            assert!(zip_directory_ok(&mut Cursor::new(bytes)).is_err());
            bytes[field] = 0;
        }
    }
}
