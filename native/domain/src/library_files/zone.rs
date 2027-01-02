use std::path::Path;
#[cfg(windows)]
use std::path::PathBuf;

/// Windows keeps "this file came from the internet" in a second stream of the file,
/// `Zone.Identifier`, and asks before running a program that carries it (also one unpacked
/// from a marked archive). A browser writes it; a file this app receives or copies itself has
/// none unless it is written here. Zone 3 is the internet. The address the file came from is
/// left out: a download address is signed and is not kept anywhere.
#[cfg(windows)]
const INTERNET_ZONE: &[u8] = b"[ZoneTransfer]\r\nZoneId=3\r\n";

/// A browser's mark is a few lines. Anything longer is not carried over.
#[cfg(windows)]
pub const ZONE_MARK_LIMIT: u64 = 16 * 1024;

#[cfg(windows)]
pub fn zone_stream(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(":Zone.Identifier");
    PathBuf::from(name)
}

#[cfg(windows)]
pub fn zone_mark(path: &Path) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut mark = Vec::new();
    std::fs::File::open(zone_stream(path))
        .ok()?
        .take(ZONE_MARK_LIMIT + 1)
        .read_to_end(&mut mark)
        .ok()?;
    (!mark.is_empty() && mark.len() as u64 <= ZONE_MARK_LIMIT).then_some(mark)
}

/// Opening a stream of a missing file would create that file, so only an existing file is
/// written to. A failure is ignored: FAT, exFAT and some shares have no second stream.
#[cfg(windows)]
fn write_zone_mark(path: &Path, mark: &[u8]) {
    if std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
        let _ = std::fs::write(zone_stream(path), mark);
    }
}

/// Mark a file this app received from the internet, unless it is marked already.
pub fn mark_from_internet(path: &Path) {
    #[cfg(windows)]
    if zone_mark(path).is_none() {
        write_zone_mark(path, INTERNET_ZONE);
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Give a copy the mark of the file it was copied from. A move within one volume keeps the
/// mark by itself; a copy (another volume, a remote folder) starts without one.
pub fn carry_internet_mark(source: &Path, copy: &Path) {
    #[cfg(windows)]
    if let Some(mark) = zone_mark(source) {
        write_zone_mark(copy, &mark);
    }
    #[cfg(not(windows))]
    let _ = (source, copy);
}
