use super::*;
use tauri::Emitter;

const EVENT: &str = "inspection-index-changed";

fn supported(path: &Path) -> bool {
    crate::archive::supported(path)
        || path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("unitypackage"))
}

fn collect(
    path: &Path,
    count: &mut Option<usize>,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(usize, usize),
) -> Result<Vec<Saved>, String> {
    let mut saved = Vec::new();
    let mut unpacked = crate::unity_index::MAX_UNPACKED;
    let mut space = MAX_SOURCE;
    let mut inspect = |file: File, name: String, size: u64, total: usize| -> Result<(), String> {
        progress(saved.len(), total);
        let mut inventory = None;
        let before = unpacked;
        let stream = Hashed::from_file(file, stop)?;
        if stream.initial_len != size {
            return Err(CHANGED.into());
        }
        let mut item = inspect_stream(
            stream,
            PreparedPackage {
                name,
                path: String::new(),
                size,
            },
            stop,
            &mut unpacked,
            Default::default(),
            None,
            Some(&mut inventory),
        )?;
        item.report.limit_examples((REPORT_BYTES - 2) / total - 1)?;
        let mut record = Saved {
            digest: item.file.sha256,
            report: item.report,
            inventory,
            checked: now(),
            unpacked: before - unpacked,
        };
        // 所見の項目数は削らない。版間比較用の一覧だけが大きすぎる場合は比較不可にする。
        let limit = MAX_RECORD.min(MAX_SOURCE / total);
        if json_size(&record)? > limit {
            record.inventory = None;
        }
        let bytes = json_size(&record)?;
        if bytes > MAX_RECORD {
            return Err(TOO_BIG.into());
        }
        space = space.checked_sub(bytes).ok_or(TOO_BIG)?;
        saved.push(record);
        Ok(())
    };
    if !crate::archive::supported(path) {
        *count = Some(1);
        let file = File::open(path).map_err(|_| CHANGED)?;
        let size = file.metadata().map_err(|_| CHANGED)?.len();
        inspect(file, String::new(), size, 1)?;
    } else {
        let mut archive = crate::archive::Archive::open(path)?;
        let entries: Vec<_> = archive
            .complete_entries()?
            .into_iter()
            .filter(|(_, e)| !e.dir && e.path.to_ascii_lowercase().ends_with(".unitypackage"))
            .collect();
        *count = Some(entries.len());
        if entries.is_empty() {
            return Ok(saved);
        }
        if entries.len() > MAX_PACKAGES
            || entries
                .iter()
                .try_fold(MAX_BYTES, |left, (_, e)| left.checked_sub(e.size))
                .is_none()
        {
            return Err(TOO_BIG.into());
        }
        let indices: Vec<_> = entries.iter().map(|(i, _)| *i).collect();
        // 1 回の visit で solid 書庫も順に処理。再読用の匿名ファイルは同時に 1 件だけ。
        archive.visit(&indices, stop, |order, reader| {
            let e = &entries[order].1;
            let mut tmp = tempfile::tempfile().map_err(|_| ERROR)?;
            if io::copy(&mut reader.take(e.size + 1), &mut tmp).map_err(|_| CHANGED)? != e.size {
                return Err(CHANGED.into());
            }
            tmp.rewind().map_err(|_| ERROR)?;
            inspect(tmp, e.path.clone(), e.size, entries.len())
        })?;
        if saved.len() != entries.len() {
            return Err(CHANGED.into());
        }
    }
    Ok(saved)
}

impl Cache {
    pub(super) fn scan(
        &self,
        raw: &Path,
        path: &Path,
        initial: &str,
        cancel: &dyn Fn() -> bool,
        progress: &dyn Fn(usize, usize),
    ) -> Result<(), String> {
        let deadline = Instant::now() + crate::unity_index::ZIP_TIMEOUT;
        let stop = || cancel() || Instant::now() >= deadline;
        let mut total = None;
        let result = collect(path, &mut total, &stop, progress);
        if cancel() {
            return Err(STOPPED.into());
        }
        if stamp(path).as_deref() != Some(initial) {
            return Err(CHANGED.into());
        }
        let (state, items) = match result {
            _ if Instant::now() >= deadline => ("timeout", vec![]),
            Ok(items) if items.is_empty() => ("empty", items),
            Ok(items) => ("ready", items),
            Err(e) if e == TOO_BIG => ("limit", vec![]),
            Err(_) if total.is_none() => ("unlisted", vec![]),
            Err(_) => ("failed", vec![]),
        };
        self.publish(
            &key_for(raw),
            initial,
            state,
            total.unwrap_or_default(),
            &items,
            cancel,
        )
    }

    pub(super) fn pending(&self, source: &str, stamp: &str) -> Result<bool, String> {
        db(self.conn.query_row("SELECT NOT EXISTS(SELECT 1 FROM inspection_sources WHERE source=? AND stamp=? AND rules=?)",
            params![source,stamp,self.rules],|r|r.get(0)))
    }

    // 索引候補から外れた履歴は手動検査分を含めて 30 日保持。切断中の共有は残す。
    pub(super) fn prune(&self, picked: &jobs::Picked) -> Result<(), String> {
        let keep: std::collections::HashSet<_> = picked
            .read
            .iter()
            .chain(&picked.keep)
            .map(|s| key_for(&s.path))
            .collect();
        let mut stmt = db(self
            .conn
            .prepare("SELECT source FROM inspection_sources WHERE checked<? OR rules<>?"))?;
        let stale = db(db(
            stmt.query_map(params![now() - 30 * 86400, self.rules], |r| {
                r.get::<_, String>(0)
            }),
        )?
        .collect::<rusqlite::Result<Vec<_>>>())?;
        for source in stale {
            if !keep.contains(&source) {
                db(self.conn.execute(
                    "DELETE FROM inspection_sources WHERE source=? AND (checked<? OR rules<>?)",
                    params![source, now() - 30 * 86400, self.rules],
                ))?;
            }
        }
        Ok(())
    }
}

pub(crate) fn prefetch(
    app: &AppHandle,
    picked: &jobs::Picked,
    yield_now: impl Fn() -> bool,
) -> Result<bool, String> {
    let cache = Cache::open(app)?;
    let (library, remote) = commands::library_roots(app)?;
    let cancelled = std::cell::Cell::new(false);
    let stop = || {
        if !cancelled.get() && yield_now() {
            cancelled.set(true);
        }
        cancelled.get()
    };
    let mut pending = Vec::new();
    for source in &picked.read {
        if stop() {
            return Ok(false);
        }
        let path = source.path.clone();
        let Some(initial) =
            library_files::wait_for(library_files::PROBE_TIMEOUT, move || stamp(&path)).flatten()
        else {
            continue;
        };
        if cache.pending(&key_for(&source.path), &initial)? {
            pending.push((&source.path, initial));
        }
    }
    cache.prune(picked)?;
    if pending.is_empty() {
        return Ok(true);
    }
    let progress = ProgressGuard::new(app.clone(), "inspection-prefetch").background();
    let total = pending.len() as u32;
    let mut done = 0;
    for (raw, initial) in pending {
        if stop() {
            break;
        }
        progress.update(
            done,
            total,
            crate::progress::counted_message("静的検査を先読みしています", done, total, ""),
        );
        if let Ok(path) = import::allowed_source(&raw.to_string_lossy(), &library, &remote)
            && supported(&path)
            && cache.scan(raw, &path, &initial, &stop, &|_, _| {}).is_ok()
        {
            let _ = app.emit(EVENT, ());
        }
        if stop() {
            break;
        }
        done += 1;
    }
    if stop() {
        progress.cancel("ほかの作業を優先して一時停止しました");
        return Ok(false);
    }
    progress.done_with(
        total,
        format!("静的検査の先読みを終了しました（{total} ファイル）"),
    );
    Ok(true)
}

#[derive(Default)]
struct Requests {
    active: Option<(String, Arc<AtomicBool>)>,
    early: std::collections::VecDeque<String>,
}
#[derive(Default)]
pub(crate) struct Manual(Mutex<Requests>);
struct Ticket<'a>(&'a Manual, Arc<AtomicBool>);
impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.0.0.lock() {
            current.active = None;
        }
    }
}
impl Manual {
    fn start(&self, id: String) -> Result<Ticket<'_>, String> {
        if id.is_empty() || id.len() > 100 {
            return Err(EXPIRED.into());
        }
        let mut current = self.0.lock().map_err(|_| ERROR)?;
        if current.early.contains(&id) {
            return Err(STOPPED.into());
        }
        if current.active.is_some() {
            return Err("静的検査が進行中です。終了を待ってください".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        current.active = Some((id, flag.clone()));
        Ok(Ticket(self, flag))
    }
    pub(crate) fn cancel(&self, id: &str) {
        if id.is_empty() || id.len() > 100 {
            return;
        }
        if let Ok(mut current) = self.0.lock() {
            if let Some((active, flag)) = &current.active
                && active == id
            {
                flag.store(true, Ordering::Release);
            } else {
                // spawn_blocking の開始より先にタブが閉じられた場合も中止を反映する。
                if current.early.len() >= 128 {
                    current.early.pop_front();
                }
                current.early.push_back(id.to_owned());
            }
        }
    }
}

pub(crate) fn details(
    app: &AppHandle,
    raw: String,
    request: Option<String>,
    baseline: Option<String>,
) -> Result<Page, String> {
    let manual = app.state::<Manual>();
    let ticket = request.map(|id| manual.start(id)).transpose()?;
    let _priority = ticket.as_ref().map(|_| jobs::ForegroundGuard::acquire());
    let (library, remote) = commands::library_roots(app)?;
    let path = Path::new(&raw);
    if !supported(path)
        || !(jobs::inside(&raw, &library) || jobs::inside(&raw, &remote))
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(CHANGED.into());
    }
    let cache = Cache::open(app)?;
    let probe = raw.clone();
    let resolved = library_files::wait_for(library_files::PROBE_TIMEOUT, move || {
        let path = import::allowed_source(&probe, &library, &remote).ok()?;
        if !supported(&path) {
            return None;
        }
        let stamp = stamp(&path)?;
        Some((path, stamp))
    })
    .flatten();
    if let Some(ticket) = ticket {
        let (source, initial) = resolved.as_ref().ok_or(CHANGED)?;
        let stop = || ticket.1.load(Ordering::Acquire);
        let progress = ProgressGuard::new(app.clone(), "inspection-manual");
        let result = cache.scan(path, source, initial, &stop, &|n, total| {
            progress.update(
                n as u32,
                total as u32,
                crate::progress::step_message(
                    "パッケージを静的検査しています",
                    n as u32 + 1,
                    total as u32,
                    "",
                ),
            );
        });
        match &result {
            Ok(()) => progress.done("静的検査を終了しました"),
            Err(_) if stop() => progress.cancel("静的検査を中止しました"),
            Err(error) => progress.fail(error.clone()),
        }
        result?;
    }
    cache.page(path, resolved.map(|(_, s)| s), baseline.as_deref())
}

#[cfg(test)]
#[test]
fn manual_cancellation_is_scoped_and_can_arrive_before_start() {
    let manual = Manual::default();
    manual.cancel("a");
    assert!(manual.start("a".into()).is_err());
    let ticket = manual.start("b".into()).unwrap();
    manual.cancel("a");
    assert!(!ticket.1.load(Ordering::Acquire));
    assert!(manual.start("c".into()).is_err());
    manual.cancel("b");
    assert!(ticket.1.load(Ordering::Acquire));
    drop(ticket);
    assert!(manual.start("c".into()).is_ok());
}
