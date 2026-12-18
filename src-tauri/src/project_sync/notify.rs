//! 「プロジェクト同期」の OS の通知（docs/project-sync.md の段階 5）。
//!
//! - 出すのは、利用者が選ぶまで止まる知らせ（競合）と、手を入れるまで同期が進まない知らせ（エラー）
//!   だけ（[`notifies`]）。ロック待ちとオフラインはエンジンが自分でやり直すので、タブの「通知」だけに出す。
//! - エンジンの知らせのフック（`project_sync.rs` の `new_service`）は [`queue`] を呼ぶだけで、
//!   少し待ってから（[`GATHER`]）まとめて 1 回だけ出す。どの知らせを出したかは、エンジンが知らせに振る
//!   番号（`StoredNotice::id`）で覚え、同じ番号は二度出さない（[`Ledger`]）。
//! - オフの間は `AppService` が無いので、フックも呼ばれず、[`flush`] も何も出さない。まとめて出すのを
//!   待つスレッドは、始めたときの帳面の世代（[`Ledger::reset`] で進む。オフにするたびに変わる）を持ち、
//!   世代が変わっていたら帳面に触れずに抜ける（オフ・オンをまたいで、新しい `AppService` の知らせを
//!   早めに出したり、まとまりを壊したりしない）。
//! - 出し方は `arrival_notice.rs` と同じ（Windows はアプリの識別子のトースト、ほかは通知プラグイン）。
//!   プロセス全体の AUMID は変えない。
//! - 押したときの行き先は、このモジュールが覚えたもの（[`Ledger::remember`]）から引く。Windows は
//!   トーストが `vrclibman://project-sync/notice/<鍵>` を開く（`lib.rs` の `on_open_url` から
//!   [`open_urls`]）。鍵は通知ごとに OS の乱数で作る 128 ビット（16 進 32 文字）で、覚えている
//!   直近 [`KEEP_TARGETS`] 件のどれかと一致したときだけ、その 1 回だけ行き先を置く（使った鍵は捨てる）。
//!   ほかの OS は通知プラグインが押された通知の番号を知らせる（[`on_action`]。番号は OS の通知の id で、
//!   URL には出ない）。知らない鍵・番号は何もしない。
//!   保証するのは「外のページやほかのアプリが、表示中の通知の鍵を知らずに行き先を選ぶ・変えることは
//!   できない」ことまで。`vrclibman:` の URL なら何でもメイン窓を前に出す `lib.rs` の既存の動きは
//!   そのままで、鍵は通知の中身（OS の通知の履歴）からは読める。
//!   行き先は画面が [`project_sync_take_route`] で 1 回だけ受け取る（常駐中に窓が無いときも、
//!   作り直した画面が起動時に受け取る）。

use std::collections::VecDeque;
use std::path::Path;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};
use vcc_git_sync::autosync::{NoticeKind, ProjectStatus, SyncNotice};
use vcc_git_sync::pathsafe::{is_absolute_spelling, path_key};
use vcc_git_sync::service::{StoredNotice, notice_title};

use super::{ProjectSyncState, unpoisoned};

/// 続けて届いた知らせを 1 回の通知にまとめるまでの待ち（`arrival_notice.rs` と同じ長さ）。
pub(crate) const GATHER: Duration = Duration::from_millis(2500);
/// 通知を押したときに覚えておく行き先の数。古いものから捨てる。
const KEEP_TARGETS: usize = 32;
/// 複数の知らせをまとめたとき、本文に名前を並べる数。
const LIST_LINES: usize = 3;
/// 通知の番号の始まり（ほかの OS で、到着の通知の番号と重なりにくくするため）。この番号は
/// 通知プラグインの id にだけ使い、Windows の URL には出さない（URL には乱数の鍵を使う）。
const TOKEN_BASE: u32 = 0x5053_0000;
/// Windows の URL の鍵のバイト数（16 進で 2 倍の文字数）。
const SECRET_BYTES: usize = 16;

/// 画面に行き先を取りに来させるイベント。
pub(crate) const ROUTE_EVENT: &str = "project-sync-open-route";
/// タブだけを開く行き先。
pub(crate) const TAB_ROUTE: &str = "#/project-sync";
/// Windows のトーストが押されたときに開く URL の頭。後ろに通知ごとの鍵（16 進 32 文字）が付く。
pub(crate) const NOTICE_URL_PREFIX: &str = "vrclibman://project-sync/notice/";

const CLICK_LINE: &str = "クリックすると「プロジェクト同期」を開きます";

/// OS の通知を出す知らせか。競合（選ぶまで止まる）とエラー（フォルダが無い・Unity の異常終了の疑い・
/// 同期の途中で Unity が開かれた・サインインやリポジトリの問題・Git が無い など、手を入れるまで進まない）
/// だけ。ロック（ほかの PC が使用中）・オフライン（サーバーに届かない）・相手の競合（相手の PC で解決を待つだけで、
/// この PC では何もしなくてよい）は出さない。
pub(crate) fn notifies(kind: NoticeKind) -> bool {
    match kind {
        NoticeKind::Conflict | NoticeKind::Error => true,
        NoticeKind::Lock | NoticeKind::Offline | NoticeKind::PeerConflict => false,
    }
}

/// 押したときの行き先 1 つ。`id` は通知プラグインの番号、`secret` は Windows の URL の鍵。
#[derive(Debug, Clone, PartialEq, Eq)]
struct Target {
    id: u32,
    secret: Option<String>,
    route: String,
}

/// 出した知らせと、押したときの行き先の帳面。`ProjectSyncState` が持ち、オフにすると
/// [`Ledger::reset`] で空に戻す（世代だけは進める）。
#[derive(Debug, Default)]
pub(crate) struct Ledger {
    /// オフにするたびに進む。まとめて出すのを待つスレッドが、自分の世代かを確かめる。
    epoch: u64,
    /// ここまでの番号の知らせは見た（出したか、出さない種類だった）。
    seen: u64,
    /// まとめて出すのを待っている。
    scheduled: bool,
    next_token: u32,
    targets: VecDeque<Target>,
    /// 画面がまだ受け取っていない行き先。
    pending: Option<String>,
}

impl Ledger {
    /// オフにしたとき。覚えたものをすべて捨て、世代を進める（前の世代の待ちは何もしなくなる）。
    pub(crate) fn reset(&mut self) {
        *self = Ledger {
            epoch: self.epoch.wrapping_add(1),
            ..Ledger::default()
        };
    }

    /// まとめて出すのを待ち始める。もう待っているときは None（そのまとまりに入る）。
    fn schedule(&mut self) -> Option<u64> {
        if self.scheduled {
            return None;
        }
        self.scheduled = true;
        Some(self.epoch)
    }

    /// 待ちを終える。始めたときの世代のままのときだけ「待っていない」に戻して true。
    /// 世代が変わっていたら（その間にオフにされた）、帳面には何も書かずに false。
    fn finish(&mut self, epoch: u64) -> bool {
        if self.epoch != epoch {
            return false;
        }
        self.scheduled = false;
        true
    }

    /// まだ見ていない知らせのうち、OS の通知を出すもの。見たものはすべて「見た」にする
    /// （出さない種類も、あとで出し直さない）。
    pub(crate) fn take_new<'a>(&mut self, notices: &'a [StoredNotice]) -> Vec<&'a StoredNotice> {
        let fresh: Vec<&StoredNotice> = notices.iter().filter(|item| item.id > self.seen).collect();
        if let Some(last) = fresh.iter().map(|item| item.id).max() {
            self.seen = last;
        }
        fresh
            .into_iter()
            .filter(|item| notifies(item.notice.kind))
            .collect()
    }

    /// 押したときの行き先を、通知プラグインの番号と（Windows の URL 用の）鍵とともに覚え、番号を返す。
    pub(crate) fn remember(&mut self, route: String, secret: Option<String>) -> u32 {
        self.next_token = self.next_token.wrapping_add(1);
        let id = TOKEN_BASE.wrapping_add(self.next_token);
        self.targets.push_back(Target { id, secret, route });
        while self.targets.len() > KEEP_TARGETS {
            self.targets.pop_front();
        }
        id
    }

    /// 一致した行き先を帳面から外して（1 回だけ使える）、画面が受け取るまで置いておく。
    fn open_where(&mut self, matches: impl Fn(&Target) -> bool) -> bool {
        let Some(index) = self.targets.iter().position(matches) else {
            return false;
        };
        let target = self.targets.remove(index).expect("found above");
        self.pending = Some(target.route);
        true
    }

    /// 通知プラグインの番号で開く（Windows 以外）。知らない番号なら何もしない。
    pub(crate) fn open_id(&mut self, id: u32) -> bool {
        self.open_where(|target| target.id == id)
    }

    /// Windows の URL の鍵で開く。知らない鍵なら何もしない。
    pub(crate) fn open_secret(&mut self, secret: &str) -> bool {
        self.open_where(|target| target.secret.as_deref() == Some(secret))
    }

    pub(crate) fn take_pending(&mut self) -> Option<String> {
        self.pending.take()
    }
}

/// 知らせから、その行（動いている同期の状態）のパスを引く。エンジンの `SyncNotice::path` は
/// `ProjectStatus::path` と同じ書き方なので、まずそのまま突き合わせ、合わなければ正規化したキー
/// （エンジンの `pathsafe::path_key`。文字の上だけで比べ、ディスクは読まない。帳面のロックの中で
/// 呼ばれるため）で突き合わせる。同じフォルダ名のプロジェクトが 2 つあっても取り違えない。
/// `path` があって合わないとき（一覧から外した後など）は決めない（名前では引かない）。
/// `path` が空の知らせ（エンジンがパスを入れなかったとき）だけ、前と同じく名前で引き、動いている
/// 同期の中で名前が 1 つだけ合うときに限る（同じ名前が 2 つ以上なら決めない。画面の `noticeRowPath`
/// と同じ）。
pub(crate) fn row_for_notice(notice: &SyncNotice, statuses: &[ProjectStatus]) -> Option<String> {
    if !notice.path.is_empty() {
        return row_for_path(&notice.path, statuses);
    }
    if let Some(exact) = statuses.iter().find(|status| status.path == notice.project) {
        return Some(exact.path.clone());
    }
    let mut named = statuses
        .iter()
        .filter(|status| status.name == notice.project);
    match (named.next(), named.next()) {
        (Some(only), None) => Some(only.path.clone()),
        _ => None,
    }
}

/// [`row_for_notice`] のパスでの突き合わせ。相対パスは作業フォルダ次第で行に当たってしまうので、
/// キーでは比べない。
fn row_for_path(path: &str, statuses: &[ProjectStatus]) -> Option<String> {
    if let Some(exact) = statuses.iter().find(|status| status.path == path) {
        return Some(exact.path.clone());
    }
    if !is_absolute_spelling(path) {
        return None;
    }
    let key = path_key(Path::new(path)).ok()?;
    statuses
        .iter()
        .find(|status| {
            is_absolute_spelling(&status.path)
                && path_key(Path::new(&status.path)).ok().as_deref() == Some(key.as_str())
        })
        .map(|status| status.path.clone())
}

/// `encodeURIComponent` と同じ符号化（画面の `projectSyncRowHref` と同じ形にする）。
pub(crate) fn encode_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 押したときの行き先。どの知らせも同じ 1 行を指すときはその行（競合ならタブが競合の画面も開く）、
/// 行が決まらないか、違う行が混ざるときはタブだけ。
pub(crate) fn click_route(selected: &[&StoredNotice], statuses: &[ProjectStatus]) -> String {
    let mut rows = selected
        .iter()
        .map(|item| row_for_notice(&item.notice, statuses));
    let Some(Some(first)) = rows.next() else {
        return TAB_ROUTE.to_string();
    };
    if rows.all(|row| row.as_deref() == Some(first.as_str())) {
        format!("{TAB_ROUTE}/item/{}", encode_component(&first))
    } else {
        TAB_ROUTE.to_string()
    }
}

/// 通知の見出しと本文。1 件はエンジンの見出し（`[競合] MyWorld` など）と、Git の詳しい文を除いた文。
/// 複数はまとめて 1 つにする。
pub(crate) fn message(selected: &[&StoredNotice]) -> Option<(String, String)> {
    match selected {
        [] => None,
        [one] => {
            let notice = &one.notice;
            let text = vcc_git_sync::failure_text::without_detail(&notice.message).trim();
            let lines = [notice.title.as_str(), text, CLICK_LINE]
                .into_iter()
                .filter(|line| !line.is_empty())
                .collect::<Vec<_>>();
            Some((notice_title(notice), lines.join("\n")))
        }
        many => {
            let mut lines: Vec<String> = many
                .iter()
                .take(LIST_LINES)
                .map(|item| format!("{}：{}", notice_title(&item.notice), item.notice.title))
                .collect();
            if many.len() > LIST_LINES {
                lines.push(format!("ほか {} 件", many.len() - LIST_LINES));
            }
            lines.push(CLICK_LINE.to_string());
            Some((
                format!(
                    "プロジェクト同期：確認が必要な知らせが {} 件あります",
                    many.len()
                ),
                lines.join("\n"),
            ))
        }
    }
}

/// Windows の URL の鍵。OS の乱数の 128 ビットを 16 進の小文字で。乱数を得られないときは None
/// （そのときは押しても行き先を置かない通知にする）。
fn new_secret() -> Option<String> {
    let mut bytes = [0u8; SECRET_BYTES];
    getrandom::fill(&mut bytes).ok()?;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// 待ち始める。オンのとき（`AppService` があるとき）だけで、もう待っているときは None。
/// `turn_off` と同じ順（`service` → `notify`）でロックするので、オフにして帳面を空にした後には
/// 待ち始めない。返すのはそのときの帳面の世代。
fn begin(state: &ProjectSyncState) -> Option<u64> {
    let slot = state.slot();
    slot.as_ref()?;
    unpoisoned(&state.notify).schedule()
}

/// エンジンの知らせのフックから呼ぶ。出す種類のときだけ、少し待ってからまとめて出す。
pub(crate) fn queue(app: &AppHandle, notice: &SyncNotice) {
    if !notifies(notice.kind) {
        return;
    }
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    let Some(epoch) = begin(&state) else {
        return;
    };
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("project-sync-notify".into())
        .spawn(move || {
            std::thread::sleep(GATHER);
            flush(&handle, epoch);
        });
    if spawned.is_err() {
        // 待つスレッドが無いので、待ちを戻す（戻さないと、オフにするまで二度と通知しない）。
        unpoisoned(&state.notify).finish(epoch);
    }
}

/// 出す通知 1 つ分（見出し・本文・通知プラグインの番号・Windows の URL の鍵）。
struct Prepared {
    title: String,
    body: String,
    /// 通知プラグインの番号（Windows ではトーストに番号を付けないので使わない）。
    #[cfg_attr(windows, allow(dead_code))]
    id: u32,
    /// トーストの URL に載せる鍵（Windows 以外では URL を使わないので読まない）。
    #[cfg_attr(not(windows), allow(dead_code))]
    secret: Option<String>,
}

/// 待ちを終え、まだ出していない知らせをまとめる。始めたときの世代でなければ（その間にオフに
/// された）帳面に触れずに None。オフなら None。
fn collect(state: &ProjectSyncState, epoch: u64) -> Option<Prepared> {
    if !unpoisoned(&state.notify).finish(epoch) {
        return None;
    }
    let service = state.current()?;
    let notices = service.notices();
    let statuses = service.statuses();
    drop(service);
    let mut ledger = unpoisoned(&state.notify);
    // 知らせを読んでいる間にオフにされていたら、空にした帳面へ書かない。
    if ledger.epoch != epoch {
        return None;
    }
    let selected = ledger.take_new(&notices);
    let (title, body) = message(&selected)?;
    let secret = new_secret();
    let id = ledger.remember(click_route(&selected, &statuses), secret.clone());
    Some(Prepared {
        title,
        body,
        id,
        secret,
    })
}

/// まだ出していない知らせをまとめて 1 つの通知にする。オフになっていたら何もしない。
fn flush(app: &AppHandle, epoch: u64) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    let Some(prepared) = collect(&state, epoch) else {
        return;
    };
    if let Err(error) = show(app, &prepared) {
        eprintln!("プロジェクト同期の通知を出せません: {error}");
    }
}

#[cfg(windows)]
fn show(app: &AppHandle, prepared: &Prepared) -> Result<(), String> {
    let xml = match &prepared.secret {
        Some(secret) => crate::arrival_notice::toast_xml_launching(
            &prepared.title,
            &prepared.body,
            &format!("{NOTICE_URL_PREFIX}{secret}"),
        ),
        None => crate::arrival_notice::toast_xml(&prepared.title, &prepared.body),
    };
    crate::arrival_notice::show_toast(app, &xml)
}

#[cfg(not(windows))]
fn show(app: &AppHandle, prepared: &Prepared) -> Result<(), String> {
    let (title, body, token) = (&prepared.title, &prepared.body, prepared.id);
    use tauri_plugin_notification::NotificationExt;
    listen_actions(app);
    app.notification()
        .builder()
        .id(token as i32)
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

/// ほかの OS では、通知プラグインが押された通知の番号を知らせる。初めて通知を出すときに 1 回だけ登録する
/// （オフのままの人には登録しない）。到着の通知（`arrival_notice.rs`）の受け手は窓を出すだけで、
/// こちらは知っている番号のときだけ行き先を置く。
#[cfg(not(windows))]
fn listen_actions(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let handle = app.clone();
        let _ = app.notification().on_action(move |performed| {
            if let Some(id) = performed.notification().map(|item| item.id()) {
                on_action(&handle, id as u32);
            }
        });
    });
}

#[cfg(not(windows))]
fn on_action(app: &AppHandle, id: u32) {
    open_key(app, Key::Id(id));
}

/// 押された通知を指すもの。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Key {
    /// 通知プラグインの番号（Windows 以外）。
    #[cfg_attr(windows, allow(dead_code))]
    Id(u32),
    /// Windows の URL の鍵。
    Secret(String),
}

/// `vrclibman://project-sync/notice/<鍵>` の鍵（16 進 32 文字）。ほかの形は None。
pub(crate) fn secret_of(url: &str) -> Option<String> {
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix(NOTICE_URL_PREFIX)
        .or_else(|| lower.strip_prefix("libmanor-preview://project-sync/notice/"))?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let ok = rest.len() == SECRET_BYTES * 2 && rest.bytes().all(|byte| byte.is_ascii_hexdigit());
    ok.then(|| rest.to_string())
}

/// パスからクリック時の行き先ルートを組み立てる。空のときはタブ全体を開く。
pub(crate) fn project_route(path: Option<&str>) -> String {
    match path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => format!("{TAB_ROUTE}/item/{}", encode_component(p)),
        None => TAB_ROUTE.to_string(),
    }
}

/// 任意の行き先を帳面に覚え、通知プラグイン用の番号と Windows URL 用の乱数鍵を返す。
#[cfg_attr(all(windows, not(test)), allow(dead_code))]
pub(crate) fn remember_route(app: &AppHandle, route: String) -> (u32, Option<String>) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return (0, None);
    };
    if state.slot().is_none() {
        return (0, None);
    }
    let secret = new_secret();
    let id = unpoisoned(&state.notify).remember(route, secret.clone());
    (id, secret)
}

/// 乱数鍵があるときは通知専用のクリック先 URL を、無いときは通常のウィンドウ復帰 URL を返す。
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn launch_url(secret: Option<&str>) -> String {
    match secret {
        Some(secret) => format!("{NOTICE_URL_PREFIX}{secret}"),
        None => "vrclibman://open".to_string(),
    }
}

/// ほかの OS 向けに、`tauri-plugin-notification` 経由で直接 1 件の通知を出す。
#[cfg(not(windows))]
pub(crate) fn show_direct(app: &AppHandle, id: u32, title: &str, body: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    listen_actions(app);
    app.notification()
        .builder()
        .id(id as i32)
        .title(title)
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

/// `lib.rs` の `on_open_url` から。プロジェクト同期の通知の URL で、覚えている鍵のときだけ、
/// 行き先を置いて画面に知らせる（`vrclibman:` の URL でメイン窓を前に出すのは `lib.rs` の既存の
/// 処理で、ここでは変えない）。知らない鍵とオフの間は何もしない。
pub(crate) fn open_urls<'a>(app: &AppHandle, urls: impl IntoIterator<Item = &'a str>) {
    for secret in urls.into_iter().filter_map(secret_of) {
        open_key(app, Key::Secret(secret));
    }
}

/// 覚えている行き先なら置いて true。オフの間と、知らないものは帳面に触れずに false。
fn open_target(state: &ProjectSyncState, key: &Key) -> bool {
    let slot = state.slot();
    if slot.is_none() {
        return false;
    }
    let mut ledger = unpoisoned(&state.notify);
    match key {
        Key::Id(id) => ledger.open_id(*id),
        Key::Secret(secret) => ledger.open_secret(secret),
    }
}

fn open_key(app: &AppHandle, key: Key) {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    if !open_target(&state, &key) {
        return;
    }
    let _ = app.emit_to("main", ROUTE_EVENT, ());
    crate::presence::show_main_later(app);
}

/// 押された通知の行き先を 1 回だけ返す。メイン画面からだけ。オフの間は無い。
#[tauri::command]
pub fn project_sync_take_route(
    view: tauri::Webview,
    sync: tauri::State<'_, ProjectSyncState>,
) -> Option<String> {
    if view.label() != "main" {
        return None;
    }
    sync.current()?;
    unpoisoned(&sync.notify).take_pending()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A notice without a path (the engine left `path` empty): the row is found by name.
    fn notice(id: u64, project: &str, kind: NoticeKind, title: &str) -> StoredNotice {
        notice_at(id, project, "", kind, title)
    }

    fn notice_at(
        id: u64,
        project: &str,
        path: &str,
        kind: NoticeKind,
        title: &str,
    ) -> StoredNotice {
        StoredNotice {
            id,
            notice: SyncNotice {
                project: project.into(),
                path: path.into(),
                kind,
                key: String::new(),
                title: title.into(),
                message: "両方が変更しました。".into(),
                at: "2026-12-01T10:00:00+09:00".into(),
            },
        }
    }

    fn status(path: &str, name: &str) -> ProjectStatus {
        ProjectStatus {
            path: path.into(),
            name: name.into(),
            state: "idle".into(),
            phase: String::new(),
            message: String::new(),
            dirty: false,
            unity_running: false,
            unity_source: String::new(),
            unity_process_check: "ok".into(),
            last_run: None,
            last_ok: None,
            lock_owner: None,
            lock_heartbeat_at: None,
            lock_stale: false,
            lock_oid: None,
            waiting_launch: false,
            repair: None,
        }
    }

    #[test]
    fn only_conflicts_and_errors_become_os_notifications() {
        assert!(notifies(NoticeKind::Conflict));
        assert!(notifies(NoticeKind::Error));
        assert!(!notifies(NoticeKind::Lock), "the engine retries a lock");
        assert!(!notifies(NoticeKind::Offline), "the engine retries offline");
        assert!(
            !notifies(NoticeKind::PeerConflict),
            "peer conflict stays in the tab list only"
        );
    }

    #[test]
    fn each_notice_id_is_notified_once_and_quiet_kinds_are_skipped() {
        let mut ledger = Ledger::default();
        let first = vec![
            notice(1, "MyWorld", NoticeKind::Offline, "サーバーに届きません"),
            notice(2, "MyWorld", NoticeKind::Conflict, "競合しました"),
        ];
        let picked: Vec<u64> = ledger.take_new(&first).iter().map(|n| n.id).collect();
        assert_eq!(picked, [2]);
        assert!(ledger.take_new(&first).is_empty(), "never twice");
        let mut more = first.clone();
        more.push(notice(3, "MyWorld", NoticeKind::Lock, "ロックで送れません"));
        more.push(notice(
            4,
            "MyAvatar",
            NoticeKind::Error,
            "同期できませんでした",
        ));
        more.push(notice(
            5,
            "MyWorld",
            NoticeKind::PeerConflict,
            "相手の PC で競合が起きました",
        ));
        let picked: Vec<u64> = ledger.take_new(&more).iter().map(|n| n.id).collect();
        assert_eq!(picked, [4]);
        // A dismissed (gone) notice does not make an old one come back.
        let after_dismiss = vec![more[3].clone()];
        assert!(ledger.take_new(&after_dismiss).is_empty());
    }

    #[test]
    fn several_notices_become_one_notification() {
        let items = [
            notice(1, "MyWorld", NoticeKind::Conflict, "競合しました"),
            notice(2, "MyAvatar", NoticeKind::Error, "フォルダが見つかりません"),
            notice(3, "Room", NoticeKind::Error, "同期できませんでした"),
            notice(4, "Stage", NoticeKind::Error, "同期できませんでした"),
        ];
        let selected: Vec<&StoredNotice> = items.iter().collect();
        let (title, body) = message(&selected).unwrap();
        assert_eq!(title, "プロジェクト同期：確認が必要な知らせが 4 件あります");
        assert_eq!(
            body,
            "[競合] MyWorld：競合しました\n[エラー] MyAvatar：フォルダが見つかりません\n[エラー] Room：同期できませんでした\nほか 1 件\nクリックすると「プロジェクト同期」を開きます"
        );
        let one = [&items[0]];
        let (title, body) = message(&one).unwrap();
        assert_eq!(title, "[競合] MyWorld");
        assert_eq!(
            body,
            "競合しました\n両方が変更しました。\nクリックすると「プロジェクト同期」を開きます"
        );
        assert_eq!(message(&[]), None);
    }

    #[test]
    fn a_notice_with_a_path_opens_its_own_row_even_when_two_share_the_name() {
        let statuses = vec![
            status("X:\\Sync\\MyWorld", "MyWorld"),
            status("X:\\Sync\\Twin", "Twin"),
            status("Y:\\Sync\\Twin", "Twin"),
        ];
        let first = notice_at(
            1,
            "Twin",
            "X:\\Sync\\Twin",
            NoticeKind::Conflict,
            "競合しました",
        );
        let second = notice_at(
            2,
            "Twin",
            "Y:\\Sync\\Twin",
            NoticeKind::Error,
            "同期できませんでした",
        );
        assert_eq!(
            row_for_notice(&first.notice, &statuses).as_deref(),
            Some("X:\\Sync\\Twin")
        );
        assert_eq!(
            row_for_notice(&second.notice, &statuses).as_deref(),
            Some("Y:\\Sync\\Twin")
        );
        assert_eq!(
            click_route(&[&second], &statuses),
            "#/project-sync/item/Y%3A%5CSync%5CTwin"
        );
        // Two rows with the same name are still two rows.
        assert_eq!(click_route(&[&first, &second], &statuses), TAB_ROUTE);
        // Another spelling of the same folder finds the row, written the way the row has it.
        let spelled = notice_at(
            3,
            "Twin",
            "Y:/Sync/./Twin/",
            NoticeKind::Error,
            "同期できませんでした",
        );
        assert_eq!(
            row_for_notice(&spelled.notice, &statuses).as_deref(),
            Some("Y:\\Sync\\Twin")
        );
        // A path that is no longer listed opens only the tab: the name is not tried.
        let gone = notice_at(
            4,
            "MyWorld",
            "Z:\\Old\\MyWorld",
            NoticeKind::Error,
            "フォルダが見つかりません",
        );
        assert_eq!(row_for_notice(&gone.notice, &statuses), None);
        assert_eq!(click_route(&[&gone], &statuses), TAB_ROUTE);
        // A relative spelling is never matched by key (it would depend on the working folder).
        let relative = notice_at(5, "MyWorld", "MyWorld", NoticeKind::Error, "x");
        assert_eq!(row_for_notice(&relative.notice, &statuses), None);
        // A project that could not be started carries its whole path in both fields.
        let failed = notice_at(
            6,
            "X:\\Sync\\MyWorld",
            "X:\\Sync\\MyWorld",
            NoticeKind::Error,
            "同期を開始できませんでした",
        );
        assert_eq!(
            row_for_notice(&failed.notice, &statuses).as_deref(),
            Some("X:\\Sync\\MyWorld")
        );
    }

    /// Without a path (empty), the row is found by name as before, and not when two share it.
    #[test]
    fn a_click_opens_the_row_found_by_name_or_only_the_tab() {
        let statuses = vec![
            status("X:\\Sync\\MyWorld", "MyWorld"),
            status("X:\\Sync\\Twin", "Twin"),
            status("Y:\\Sync\\Twin", "Twin"),
        ];
        let world = notice(1, "MyWorld", NoticeKind::Conflict, "競合しました");
        assert_eq!(
            click_route(&[&world], &statuses),
            "#/project-sync/item/X%3A%5CSync%5CMyWorld"
        );
        let twin = notice(2, "Twin", NoticeKind::Error, "同期できませんでした");
        assert_eq!(
            click_route(&[&twin], &statuses),
            TAB_ROUTE,
            "ambiguous name"
        );
        let gone = notice(3, "Gone", NoticeKind::Error, "フォルダが見つかりません");
        assert_eq!(click_route(&[&gone], &statuses), TAB_ROUTE);
        let again = notice(4, "MyWorld", NoticeKind::Error, "同期できませんでした");
        assert_eq!(
            click_route(&[&world, &again], &statuses),
            "#/project-sync/item/X%3A%5CSync%5CMyWorld",
            "the same row twice"
        );
        assert_eq!(click_route(&[&world, &twin], &statuses), TAB_ROUTE);
        assert_eq!(
            encode_component("/home/alice/My World (1)"),
            "%2Fhome%2Falice%2FMy%20World%20(1)"
        );
        assert_eq!(
            encode_component("ワールド"),
            "%E3%83%AF%E3%83%BC%E3%83%AB%E3%83%89"
        );
    }

    #[test]
    fn only_remembered_keys_route_and_each_is_used_once() {
        let mut ledger = Ledger::default();
        let secret = new_secret().unwrap();
        let id = ledger.remember("#/project-sync/item/MyWorld".into(), Some(secret.clone()));
        assert!(!ledger.open_id(id + 1), "unknown id");
        assert!(!ledger.open_secret(&"0".repeat(32)), "unknown key");
        assert!(
            !ledger.open_secret(&id.to_string()),
            "the id is not the key"
        );
        assert_eq!(ledger.take_pending(), None);
        assert!(ledger.open_secret(&secret));
        assert_eq!(
            ledger.take_pending().as_deref(),
            Some("#/project-sync/item/MyWorld")
        );
        assert_eq!(ledger.take_pending(), None);
        assert!(!ledger.open_secret(&secret), "a key works only once");
        assert!(
            !ledger.open_id(id),
            "and its notification id is gone with it"
        );

        let id = ledger.remember("#/project-sync".into(), None);
        assert!(ledger.open_id(id));
        assert_eq!(ledger.take_pending().as_deref(), Some("#/project-sync"));
        assert!(!ledger.open_id(id), "an id works only once");

        let kept = ledger.remember("#/project-sync/item/Old".into(), new_secret());
        for index in 0..KEEP_TARGETS {
            ledger.remember(format!("#/project-sync/item/{index}"), new_secret());
        }
        assert!(!ledger.open_id(kept), "old targets are dropped");
        assert!(ledger.targets.len() <= KEEP_TARGETS, "bounded");
    }

    #[test]
    fn each_notification_gets_its_own_unguessable_key() {
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            let secret = new_secret().unwrap();
            assert_eq!(secret.len(), 32, "128 bits as hex");
            assert!(
                secret
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            );
            assert!(seen.insert(secret), "never repeated");
        }
    }

    #[test]
    fn the_toast_url_carries_only_a_key() {
        let key = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            secret_of(&format!("vrclibman://project-sync/notice/{key}")).as_deref(),
            Some(key)
        );
        assert_eq!(
            secret_of(&format!(
                "VRCLIBMAN://project-sync/notice/{}/",
                key.to_ascii_uppercase()
            ))
            .as_deref(),
            Some(key)
        );
        // The old sequential numbers are not keys.
        assert_eq!(
            secret_of("vrclibman://project-sync/notice/1347616769"),
            None
        );
        assert_eq!(secret_of("vrclibman://open"), None);
        assert_eq!(secret_of("vrclibman://project-sync/notice/"), None);
        assert_eq!(
            secret_of(&format!("vrclibman://project-sync/notice/{key}0")),
            None
        );
        assert_eq!(
            secret_of(&format!("vrclibman://project-sync/notice/{key}?x=2")),
            None
        );
        assert_eq!(
            secret_of(&format!("vrclibman://project-sync/notice/{key}//")),
            None
        );
        assert_eq!(secret_of("vrclibman://project-sync/notice/../open"), None);
        assert_eq!(
            secret_of(&format!(
                "https://forgejo.example.test/project-sync/notice/{key}"
            )),
            None
        );
    }

    #[test]
    fn nothing_is_notified_or_routed_while_off() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        // Off from the start: no waiting, and a remembered key does not route.
        assert_eq!(begin(&state), None);
        let secret = new_secret().unwrap();
        let id = unpoisoned(&state.notify).remember("#/project-sync".into(), Some(secret.clone()));
        let before = format!("{:?}", unpoisoned(&state.notify));
        assert!(!open_target(&state, &Key::Secret(secret.clone())));
        assert!(!open_target(&state, &Key::Id(id)));
        assert!(collect(&state, 0).is_none());
        assert_eq!(
            format!("{:?}", unpoisoned(&state.notify)),
            before,
            "untouched"
        );

        // On, a wait begins; switched off before it flushes.
        state.turn_on(|| crate::project_sync::tests::isolated_service(dir.path()));
        let epoch = begin(&state).unwrap();
        state.turn_off();
        let before = format!("{:?}", unpoisoned(&state.notify));
        assert_eq!(begin(&state), None, "no new wait while off");
        assert!(collect(&state, epoch).is_none());
        assert!(!open_target(&state, &Key::Secret(secret)));
        assert_eq!(
            format!("{:?}", unpoisoned(&state.notify)),
            before,
            "untouched"
        );
        assert_eq!(unpoisoned(&state.notify).take_pending(), None);
    }

    #[test]
    fn a_wait_from_before_a_switch_off_leaves_the_next_one_alone() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        state.turn_on(|| crate::project_sync::tests::isolated_service(dir.path()));
        let old = begin(&state).unwrap();
        assert_eq!(begin(&state), None, "gathered into the waiting one");
        state.turn_off();
        state.turn_on(|| crate::project_sync::tests::isolated_service(dir.path()));
        let new = begin(&state).unwrap();
        assert_ne!(old, new);
        // The old waiting thread wakes up: it neither flushes nor ends the new wait.
        assert!(collect(&state, old).is_none());
        assert!(unpoisoned(&state.notify).scheduled, "the new wait goes on");
        assert_eq!(begin(&state), None, "so a notice now joins it");
        // The new one ends its own wait (nothing new to show from the isolated service).
        assert!(collect(&state, new).is_none());
        assert!(!unpoisoned(&state.notify).scheduled);
        assert!(
            begin(&state).is_some(),
            "and the next notice starts a new one"
        );
        state.turn_off();
    }

    #[test]
    fn a_wait_that_could_not_start_is_given_back() {
        let mut ledger = Ledger::default();
        let epoch = ledger.schedule().unwrap();
        assert_eq!(ledger.schedule(), None);
        // `queue` gives the wait back when its thread cannot be spawned.
        assert!(ledger.finish(epoch));
        assert!(ledger.schedule().is_some(), "notifications keep working");
        ledger.reset();
        assert!(
            !ledger.finish(epoch),
            "a reset ledger is not touched by an old wait"
        );
        assert!(!ledger.scheduled);
    }
}
