//! 再生成可能な静的検査の記録。ファイル名や日時で受け渡しを許可しない。
use super::*;
use crate::{
    mcp_api::{constant_eq, hex, hmac_sha256},
    unity_index_jobs as jobs, unity_index_store as store,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use std::{collections::BTreeMap, io::Write, time::SystemTime};

mod scan;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) fn test_archive_digests(paths: &[&Path]) {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        cache
            .scan(path, path, &stamp(path).unwrap(), &|| false, &|_, _| {})
            .unwrap();
        let page = cache.page(path, stamp(path), None).unwrap();
        assert_eq!(page.items.len(), 1);
        assert!(!page.items[0].id.is_empty());
        seen.insert(page.items[0].id.clone());
    }
    assert_eq!(seen.len(), 1);
}
pub(crate) use scan::{Manual, details, prefetch};

const ERROR: &str = "静的検査の記録を読み書きできません。もう一度検査してください";
const MAX_RECORD: usize = 1 << 20;
const MAX_SOURCE: usize = 12 << 20;
// 判定・解析対象・上限・比較項目の変更時に更新。GUID 索引の版とは独立。
const RULES: &str = concat!("unitypackage/static/v2/", env!("CARGO_PKG_VERSION"));
pub(super) type Inventory = Option<Vec<package_security::Fingerprint>>;

#[derive(Serialize, Deserialize)]
struct Saved {
    digest: String,
    unpacked: u64,
    checked: i64,
    report: Report,
    inventory: Inventory,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    id: String,
    checked: i64,
    report: Report,
    comparable: bool,
    changes: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    state: String,
    freshness: String,
    checked: i64,
    total: usize,
    items: Vec<Entry>,
    previous: Vec<Entry>,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn key_for(path: &Path) -> String {
    let path = path.to_string_lossy();
    let path = if cfg!(windows) {
        path.replace('/', "\\")
    } else {
        path.into_owned()
    };
    hex(&Sha256::digest(path.as_bytes()))
}

pub(crate) fn stamp(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let time = meta
        .modified()
        .ok()?
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()?;
    meta.is_file()
        .then(|| format!("{}:{}", meta.len(), time.as_nanos()))
}

fn db<T>(value: rusqlite::Result<T>) -> Result<T, String> {
    value.map_err(|_| ERROR.into())
}

// DB の破損や差し替えを通常判定として読まない。別ファイルの鍵はアプリの
// ローカルデータ内だけに置く。同一ユーザー権限を奪われた場合の保護ではない。
fn load_key(dir: &Path) -> Result<[u8; 32], String> {
    let path = dir.join("inspection.key");
    if !path.try_exists().map_err(|_| ERROR)? {
        let mut key = [0; 32];
        getrandom::fill(&mut key).map_err(|_| ERROR)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| ERROR)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tmp.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|_| ERROR)?;
        }
        tmp.write_all(&key).map_err(|_| ERROR)?;
        tmp.flush().map_err(|_| ERROR)?;
        if let Err(err) = tmp.persist_noclobber(&path)
            && err.error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(ERROR.into());
        }
    }
    let meta = fs::symlink_metadata(&path).map_err(|_| ERROR)?;
    if !meta.is_file() || meta.len() != 32 {
        return Err(ERROR.into());
    }
    let mut key = [0; 32];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut key))
        .map_err(|_| ERROR)?;
    Ok(key)
}

pub(super) struct Cache {
    conn: Connection,
    key: [u8; 32],
    rules: String,
}

impl Cache {
    pub(super) fn open(app: &AppHandle) -> Result<Self, String> {
        Self::at(&jobs::index_path(app)?)
    }
    fn at(path: &Path) -> Result<Self, String> {
        let key = load_key(path.parent().ok_or(ERROR)?)?;
        let rules = format!(
            "{RULES}/{}/{}",
            std::env::consts::OS,
            hex(&Sha256::digest(key)[..8])
        );
        let conn = store::open(path)?;
        db(conn.busy_timeout(Duration::from_millis(300)))?;
        Ok(Self { conn, key, rules })
    }

    fn sign(&self, source: &str, ordinal: usize, body: &[u8]) -> [u8; 32] {
        hmac_sha256(
            &self.key,
            &[
                b"vrclibman-inspection\0",
                self.rules.as_bytes(),
                source.as_bytes(),
                &(ordinal as u64).to_le_bytes(),
                body,
            ],
        )
    }

    fn decode(&self, source: &str, ordinal: usize, body: &[u8], signature: &[u8]) -> Option<Saved> {
        if !constant_eq(signature, &self.sign(source, ordinal, body)) {
            return None;
        }
        serde_json::from_slice(body).ok()
    }

    pub(super) fn has_size(&self, size: u64) -> bool {
        self.conn
            .query_row(
                "SELECT 1 FROM inspection_items WHERE size=? AND digest<>'' LIMIT 1",
                [size as i64],
                |_| Ok(()),
            )
            .is_ok()
    }

    fn by_digest(&self, digest: &str) -> Option<Saved> {
        if crate::mcp_api::decode_hex32(digest).is_none() {
            return None;
        }
        let mut stmt = self.conn.prepare(
            "SELECT source,ordinal,body,signature FROM inspection_items
             WHERE digest=? AND length(body)<=? AND length(signature)=32 AND length(source)=64 LIMIT 8"
        ).ok()?;
        let mut rows = stmt.query(params![digest, MAX_RECORD as i64]).ok()?;
        while let Some(row) = rows.next().ok()? {
            let src: String = row.get(0).ok()?;
            let body: Vec<u8> = row.get(2).ok()?;
            let sig: Vec<u8> = row.get(3).ok()?;
            if let Some(saved) = self.decode(&src, row.get::<_, u32>(1).ok()? as usize, &body, &sig)
                && saved.digest == digest
                && saved.complete()
            {
                return Some(saved);
            }
        }
        None
    }

    pub(super) fn hit(
        &self,
        digest: &str,
        remaining: &mut u64,
        inventory: Option<&mut Inventory>,
    ) -> Option<Report> {
        let saved = self.by_digest(digest)?;
        *remaining = remaining.checked_sub(saved.unpacked)?;
        if let Some(output) = inventory {
            *output = saved.inventory;
        }
        Some(saved.report)
    }

    fn publish(
        &self,
        source: &str,
        stamp: &str,
        state: &str,
        total: usize,
        saved: &[Saved],
        stop: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        // シリアライズ・署名は書き込みロックを取る前に済ませる。
        let mut records = Vec::new();
        let mut left = MAX_SOURCE;
        for (i, item) in saved.iter().enumerate() {
            if stop() {
                return Err(STOPPED.into());
            }
            let body = serde_json::to_vec(item).map_err(|_| ERROR)?;
            left = left.checked_sub(body.len()).ok_or(TOO_BIG)?;
            if body.len() > MAX_RECORD {
                return Err(TOO_BIG.into());
            }
            let sig = self.sign(source, i, &body);
            records.push((body, sig));
        }
        let tx = db(self.conn.unchecked_transaction())?;
        let old: Option<(String, String)> = db(tx
            .query_row(
                "SELECT rules,state FROM inspection_sources WHERE source=?",
                [source],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional())?;
        if old.as_ref().is_some_and(|(rules, _)| rules != &self.rules) {
            db(tx.execute("DELETE FROM inspection_sources WHERE source=?", [source]))?;
        }
        let identical = if state == "ready" && old.as_ref().is_some_and(|(_, s)| s == "ready") {
            let mut stmt=db(tx.prepare("SELECT digest FROM inspection_items WHERE source=? AND previous=0 ORDER BY ordinal"))?;
            let digests = db(db(stmt.query_map([source], |r| r.get::<_, String>(0)))?
                .collect::<rusqlite::Result<Vec<_>>>())?;
            digests
                .iter()
                .map(String::as_str)
                .eq(saved.iter().map(|s| s.digest.as_str()))
                && saved.iter().all(Saved::complete)
        } else {
            false
        };
        if !identical && old.as_ref().is_some_and(|(_, s)| s == "ready") {
            db(tx.execute(
                "DELETE FROM inspection_items WHERE source=? AND previous=1",
                [source],
            ))?;
            db(tx.execute(
                "UPDATE inspection_items SET previous=1 WHERE source=? AND previous=0",
                [source],
            ))?;
        }
        db(tx.execute(
            "DELETE FROM inspection_items WHERE source=? AND previous=0",
            [source],
        ))?;
        let attention = saved
            .iter()
            .filter(|s| s.report.action != Action::Proceed)
            .count();
        db(tx.execute("INSERT INTO inspection_sources VALUES(?,?,?,?,?,?,?)
            ON CONFLICT(source) DO UPDATE SET stamp=excluded.stamp,rules=excluded.rules,checked=excluded.checked,state=excluded.state,total=excluded.total,attention=excluded.attention",
            params![source,stamp,self.rules,now(),state,total as i64,attention as i64]))?;
        for (i, ((body, sig), item)) in records.iter().zip(saved).enumerate() {
            db(tx.execute(
                "INSERT INTO inspection_items VALUES(?,0,?,?,?,?,?)",
                params![
                    source,
                    i as i64,
                    item.digest,
                    item.report.size as i64,
                    body,
                    sig
                ],
            ))?;
        }
        if stop() {
            return Err(STOPPED.into());
        }
        db(tx.commit())
    }

    fn page(
        &self,
        path: &Path,
        live: Option<String>,
        baseline: Option<&str>,
    ) -> Result<Page, String> {
        let source = key_for(path);
        let before = baseline.and_then(|id| self.by_digest(id));
        let tx = db(self.conn.unchecked_transaction())?;
        let mut page = Page {
            state: "missing".into(),
            freshness: if live.is_some() {
                "available"
            } else {
                "offline"
            }
            .into(),
            checked: 0,
            total: 0,
            items: vec![],
            previous: vec![],
        };
        let Some((stamp, rules, checked, state, total)) = db(tx
            .query_row(
                "SELECT stamp,rules,checked,state,total FROM inspection_sources WHERE source=?",
                [&source],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get::<_, u32>(4)? as usize,
                    ))
                },
            )
            .optional())?
        else {
            return Ok(page);
        };
        page.checked = checked;
        if rules != self.rules {
            page.state = "outdated".into();
            return Ok(page);
        }
        if live.is_some_and(|s| s != stamp) {
            page.freshness = "changed".into();
        }
        page.state = state;
        page.total = total;
        let mut stmt=db(tx.prepare("SELECT ordinal,body,signature,previous FROM inspection_items WHERE source=? AND length(body)<=? AND length(signature)=32 ORDER BY previous,ordinal LIMIT 513"))?;
        let mut rows = db(stmt.query(params![source, MAX_RECORD as i64]))?;
        let mut bytes = 0;
        while let Some(row) = db(rows.next())? {
            let body: Vec<u8> = db(row.get(1))?;
            bytes += body.len();
            if bytes > MAX_SOURCE * 2 {
                return Err(ERROR.into());
            }
            let sig: Vec<u8> = db(row.get(2))?;
            let item = self
                .decode(&source, db(row.get::<_, u32>(0))? as usize, &body, &sig)
                .ok_or(ERROR)?;
            let previous: bool = db(row.get(3))?;
            let changes = if previous {
                None
            } else {
                before.as_ref().and_then(|old| compare(old, &item))
            };
            let entry = Entry {
                comparable: item.complete() && item.inventory.is_some(),
                id: item.digest,
                checked: item.checked,
                report: item.report,
                changes,
            };
            if previous {
                page.previous.push(entry);
            } else {
                page.items.push(entry);
            }
        }
        if page.state == "ready" && page.items.len() != page.total {
            return Err(ERROR.into());
        }
        Ok(page)
    }
}

impl Saved {
    fn complete(&self) -> bool {
        self.report.coverage == Coverage::Complete
            && self.report.action != Action::Stop
            && matches!(self.report.av_scan, AvScan::Disabled | AvScan::Unsupported)
            && !self.digest.is_empty()
    }
}

// 前面で全件を選んだ場合だけ、同じ読み取りで得た記録を保存する。
// 書庫の一部・素材ラップ・AV 有効時の結果を全件の静的検査として記録しない。
pub(super) struct Capture {
    raw: PathBuf,
    initial: String,
    entries: Vec<String>,
    saved: Vec<Saved>,
    left: usize,
}

impl Capture {
    pub(super) fn new(
        raw: &str,
        list: &import::UnityPackageList,
        entries: &[String],
    ) -> Option<Self> {
        let names = match list.kind {
            "package" => vec![String::new()],
            "zip"
                if entries.len() == list.packages.len()
                    && entries
                        .iter()
                        .collect::<std::collections::HashSet<_>>()
                        .len()
                        == entries.len() =>
            {
                entries.to_vec()
            }
            _ => return None,
        };
        let raw = PathBuf::from(raw);
        Some(Self {
            initial: stamp(&raw)?,
            raw,
            entries: names,
            saved: vec![],
            left: MAX_SOURCE,
        })
    }
    pub(super) fn push(
        &mut self,
        item: &Item,
        inventory: Inventory,
        unpacked: u64,
        index: &Cache,
        stop: &dyn Fn() -> bool,
    ) -> Result<bool, String> {
        let mut report = item.report.clone();
        report.name = self
            .entries
            .get(self.saved.len())
            .ok_or(ERROR)?
            .chars()
            .filter(|c| !package_security::is_unsafe_char(*c))
            .take(400)
            .collect();
        let mut record = Saved {
            digest: item.file.sha256.clone(),
            unpacked,
            checked: now(),
            report,
            inventory,
        };
        if !record.complete() {
            return Err(ERROR.into());
        }
        if json_size(&record)? > MAX_RECORD.min(MAX_SOURCE / self.entries.len()) {
            record.inventory = None;
        }
        self.left = self.left.checked_sub(json_size(&record)?).ok_or(ERROR)?;
        self.saved.push(record);
        if self.saved.len() < self.entries.len() {
            return Ok(false);
        }
        let source = key_for(&self.raw);
        if stamp(&self.raw).as_ref()==Some(&self.initial) && (index.pending(&source,&self.initial)?
            || !self.saved.iter().enumerate().all(|(i,s)|index.conn.query_row(
                "SELECT 1 FROM inspection_items WHERE source=? AND previous=0 AND ordinal=? AND digest=?",
                params![source,i as i64,s.digest],|_|Ok(())).is_ok())) {
            index.publish(&source,&self.initial,"ready",self.saved.len(),&self.saved,stop)?;
        }
        Ok(true)
    }
}

// ファイル一覧では保存時点の要約だけをまとめて読む。共有の stat や書庫展開を行わない。
pub(crate) fn summaries(app: &AppHandle, paths: Vec<String>) -> Result<Vec<String>, String> {
    if paths.len() > 512 {
        return Err(TOO_BIG.into());
    }
    let (library, remote) = commands::library_roots(app)?;
    let cache = Cache::open(app)?;
    let mut stmt = db(cache.conn.prepare(
        "SELECT state,total,attention FROM inspection_sources WHERE source=? AND rules=?",
    ))?;
    paths
        .into_iter()
        .map(|path| {
            if !(jobs::inside(&path, &library) || jobs::inside(&path, &remote)) {
                return Ok(String::new());
            }
            let row = db(stmt
                .query_row(params![key_for(Path::new(&path)), cache.rules], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, u32>(1)?,
                        r.get::<_, u32>(2)?,
                    ))
                })
                .optional())?;
            Ok(match row {
                Some((s, _, n)) if s == "ready" && n > 0 => format!("前回 要確認・停止 {n} 件"),
                Some((s, n, _)) if s == "ready" => format!("前回 {n} 件"),
                Some((s, _, _)) if s == "empty" => "対象なし".into(),
                Some(_) => "前回 未完了".into(),
                None => String::new(),
            })
        })
        .collect()
}

fn compare(old: &Saved, new: &Saved) -> Option<Vec<String>> {
    if !old.complete() || !new.complete() {
        return None;
    }
    let mut changes = BTreeMap::<String, usize>::new();
    let mut record = |message: String, n: usize| {
        *changes.entry(message).or_default() += n;
    };
    let previous: HashMap<_, _> = old
        .inventory
        .as_ref()?
        .iter()
        .map(|f| (&f.guid, f))
        .collect();
    for asset in new.inventory.as_ref()? {
        let kind = &asset.kind;
        let Some(base) = previous.get(&asset.guid) else {
            record(format!("{kind} を追加"), 1);
            continue;
        };
        if base.kind != *kind {
            record(format!("{} から {kind} に種類を変更", base.kind), 1);
        }
        if base.body != asset.body {
            record(format!("{kind} の内容を変更"), 1);
        }
        if base.path != asset.path {
            record(
                if asset.editor && !base.editor {
                    format!("{kind} を Editor フォルダーへ移動")
                } else {
                    format!("{kind} の配置先を変更")
                },
                1,
            );
        }
        if base.meta != asset.meta {
            record(format!("{kind} の .meta を変更"), 1);
        }
    }
    let mut result: Vec<String> = changes
        .into_iter()
        .map(|(label, n)| format!("{label} ・ {n} 件"))
        .collect();
    let counts = |s: &Saved| {
        let mut counts = BTreeMap::<String, (String, usize)>::new();
        for f in &s.report.findings {
            counts
                .entry(f.kind.clone())
                .or_insert_with(|| (f.label.clone(), 0))
                .1 += f.count;
        }
        counts
    };
    let old_counts = counts(old);
    for (k, (label, count)) in counts(new) {
        let n = count.saturating_sub(old_counts.get(&k).map_or(0, |p| p.1));
        if n > 0 {
            result.push(format!("所見「{label}」が {n} 件増加"));
        }
    }
    Some(result)
}
