//! GUID だけでは区別できない同名の再ダウンロードを、実ファイルで確認する。
use super::{Evidence, Product, name_key};
use crate::{existing_import::browser_name, library_files};
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone)]
pub(super) struct Source {
    pub path: PathBuf,
    pub root: PathBuf,
    pub stamp: (i64, i64),
}

impl Source {
    fn open(&self) -> Option<File> {
        let meta = self.path.symlink_metadata().ok()?;
        if !meta.is_file() {
            return None;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // リパースポイント、オフライン、読み取りで取得が走るプレースホルダー。
            if meta.file_attributes() & (0x400 | 0x1000 | 0x40000 | 0x400000) != 0 {
                return None;
            }
        }
        let resolved = self.path.canonicalize().ok()?;
        if !resolved.starts_with(self.root.canonicalize().ok()?) {
            return None;
        }
        let file = File::open(resolved).ok()?;
        self.current(&file).then_some(file)
    }

    fn current(&self, file: &File) -> bool {
        let Ok(meta) = file.metadata() else {
            return false;
        };
        meta.is_file()
            && meta.len() as i64 == self.stamp.0
            && meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
                .is_some_and(|age| age.as_secs() as i64 == self.stamp.1)
    }
}

fn same(a: &Source, b: &Source, deadline: Instant) -> Option<bool> {
    let mut left = a.open()?;
    let mut right = b.open()?;
    let mut x = vec![0; 128 * 1024];
    let mut y = vec![0; x.len()];
    let mut remaining = a.stamp.0;
    while remaining > 0 {
        if Instant::now() >= deadline {
            return None;
        }
        let n = remaining.min(x.len() as i64) as usize;
        left.read_exact(&mut x[..n]).ok()?;
        right.read_exact(&mut y[..n]).ok()?;
        if x[..n] != y[..n] {
            return Some(false);
        }
        remaining -= n as i64;
    }
    Some(a.current(&left) && b.current(&right))
}

pub(super) fn verified(
    evidence: &BTreeMap<&str, Evidence>,
    products: &HashMap<String, Product>,
) -> HashMap<String, String> {
    // 版名の違いには使わない。番号なしの実物と番号付きの実物が全て
    // 同じ商品の候補に残り、同名の別バリエーションもないときだけ読む。
    let mut jobs: Vec<_> = evidence
        .iter()
        .filter_map(|(&id, e)| {
            let names = e.files.as_ref()?;
            if names.len() < 2 || names.len() > 8 {
                return None;
            }
            let product = &products[id];
            let name = names.iter().min_by_key(|n| n.len())?;
            let original = product.sources.get(name)?;
            let mut copies = Vec::new();
            for other in names {
                if product.duplicate_names.contains(&name_key(other)) {
                    return None;
                }
                if name == other {
                    continue;
                }
                let copy = product.sources.get(other)?;
                if browser_name(other).as_ref() != Some(name)
                    || product.download_names.contains(&name_key(other))
                    || copy.stamp.0 != original.stamp.0
                {
                    return None;
                }
                copies.push(copy.clone());
            }
            Some((id.to_owned(), name.clone(), original.clone(), copies))
        })
        .collect();
    if jobs.is_empty() {
        return HashMap::new();
    }
    jobs.sort_by_key(|(_, _, original, _)| original.stamp.0);
    // 切断中の共有や巨大な配布物で確認画面を止めない。時間内に確認できた分だけ返す。
    let timeout = Duration::from_secs(3);
    let deadline = Instant::now() + timeout;
    let (send, receive) = std::sync::mpsc::channel();
    library_files::wait_for(timeout, move || {
        let mut budget = 640 * 1024 * 1024i64; // 比較ペアあたり片側のバイト数
        for (id, name, original, copies) in jobs {
            let size = original.stamp.0;
            if size <= 0 || size > budget / copies.len() as i64 || Instant::now() >= deadline {
                continue;
            }
            budget -= size * copies.len() as i64;
            if copies
                .iter()
                .all(|copy| same(&original, copy, deadline) == Some(true))
            {
                let _ = send.send((id, name));
            }
        }
    });
    receive.try_iter().collect()
}
