//! 「プロジェクト同期」と、ウィンドウを閉じたとき・終了するとき・トレイ（docs/project-sync.md の段階 5）。
//!
//! 閉じたときの動き（`presence.rs`）は変えない。バックグラウンド動作がオフなら閉じると終了して同期も止まり、
//! オンなら窓だけが消えて同期は続く。ここが足すのは次の 3 つだけで、どれもこの機能がオンの間だけ働く。
//!
//! - `hold_first_close`: バックグラウンド動作がオフで、同期がオンのプロジェクトがあるとき、
//!   **初めて**閉じたときだけ閉じるのを止め、画面に「閉じると同期も止まる」を出させる。
//!   覚えるのは設定の行 [`CLOSE_TOLD_KEY`]（端末ごと）で、止めた時点で
//!   メモリにも立てるので、2 回目からは（画面が応えなくても）必ず閉じる。
//! - `spawn_tray_loop`: Windows と macOS で、トレイがあるときだけ、トレイのヒントにエンジンの
//!   まとめ（`同期済み 1 件` など）を足す。オフにすると元のヒントに戻す。Linux のトレイには触れない。
//! - `shutdown`: 本当に終了するとき（`RunEvent::Exit`）、同期のハブを止める。動いている 1 周を
//!   待つことがあるので、[`EXIT_WAIT`] だけ待って先に進む（終了は止めない）。

use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::time::Duration;

use rusqlite::Connection;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::ProjectSyncState;
use crate::db;

/// 初めて閉じたときの案内を出したか。端末ごとの設定。
pub(crate) const CLOSE_TOLD_KEY: &str = "project_sync_close_told";
/// 画面に「閉じると同期も止まる」を出させるイベント。
pub(crate) const CLOSE_EVENT: &str = "project-sync-close-notice";
/// 終了するとき、同期のハブが止まるのを待つ長さ。過ぎたら待たずに終了する。
pub(crate) const EXIT_WAIT: Duration = Duration::from_secs(3);
/// トレイのヒントを読み直す間隔。
#[cfg_attr(target_os = "linux", allow(dead_code))]
const TRAY_EVERY: Duration = Duration::from_secs(5);

pub(crate) fn close_told(connection: &Connection) -> Result<bool, String> {
    Ok(db::setting(connection, CLOSE_TOLD_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn save_close_told(connection: &Connection) -> Result<(), String> {
    db::set_setting(connection, CLOSE_TOLD_KEY, "1")
}

/// 初めて閉じたときに止めるか（純粋な判断）。バックグラウンド動作で窓だけ消えるときは止めない
/// （呼ぶ側の `presence.rs` は終了するときにだけ呼ぶ）。
pub(crate) fn should_hold_close(feature_on: bool, syncing_projects: usize, told: bool) -> bool {
    feature_on && syncing_projects > 0 && !told
}

/// `presence::handle_main_close` の「終了する」側から呼ぶ。止めるときは true を返し、呼んだ側が
/// `prevent_close` する。オフの間・案内済み・同期がオンのプロジェクトが無いときは false
/// （いつもどおり終了する）。DB は読まない（案内済みかはメモリに持つ）。
/// 切り替えの順番待ち（`toggle`）は取らない（`start()` / `stop()` の間も持たれるので、UI スレッドの
/// ここで待つと固まる）。取るのは `service` のロックの一瞬と、エンジンのメモリ上の状態だけ。
pub(crate) fn hold_first_close<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return false;
    };
    if !claim_first_close(&state, || syncing_projects(&state)) {
        return false;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        if let Some(app_state) = handle.try_state::<crate::AppState>()
            && let Ok(connection) = app_state.db.lock()
            && let Err(error) = save_close_told(&connection)
        {
            eprintln!("{error}");
        }
    });
    let _ = app.emit_to("main", CLOSE_EVENT, ());
    crate::presence::show_main_later(app);
    true
}

/// 同期が動いているプロジェクトの数（エンジンのメモリ上の状態。ディスクも Git も読まない）。
fn syncing_projects(state: &ProjectSyncState) -> usize {
    state
        .current()
        .map(|service| service.statuses().len())
        .unwrap_or(0)
}

/// 止めるかを決め、止めるときは案内済みの印を先にメモリに立てる（画面が応えなくても、次に閉じた
/// ときは終了する）。オフ・案内済み・`syncing` が 0 のときは何も変えずに false。
fn claim_first_close(state: &ProjectSyncState, syncing: impl FnOnce() -> usize) -> bool {
    if state.close_told.load(Ordering::SeqCst) || state.current().is_none() {
        return false;
    }
    if !should_hold_close(true, syncing(), false) {
        return false;
    }
    !state.close_told.swap(true, Ordering::SeqCst)
}

/// 案内の「このまま閉じる」。メイン画面を閉じ直す（案内済みなので、いつもの終了の処理が動く）。
#[tauri::command]
pub async fn project_sync_close_window(view: tauri::Webview, app: AppHandle) -> Result<(), String> {
    if view.label() != "main" {
        return Err(super::NOT_MAIN.into());
    }
    if let Some(window) = app.get_window(crate::presence::MAIN_WINDOW) {
        window
            .close()
            .map_err(|_| "ウィンドウを閉じられませんでした".to_string())?;
    }
    Ok(())
}

/// トレイのヒント。
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub(crate) fn tray_tooltip(product: &str, label: Option<&str>) -> String {
    match label {
        Some(label) if !label.is_empty() => format!("{product}（プロジェクト同期：{label}）"),
        _ => product.to_string(),
    }
}

/// オンの間、トレイのヒントにエンジンのまとめを出す（Windows・macOS だけ）。送り手を捨てると、
/// 元のヒントに戻して抜ける。トレイが無い（バックグラウンド動作がオフ）ときは何もしない。
#[cfg(not(target_os = "linux"))]
pub(crate) fn spawn_tray_loop(
    app: &AppHandle,
    service: std::sync::Weak<vcc_git_sync::service::AppService>,
) -> Option<mpsc::Sender<()>> {
    use std::sync::mpsc::RecvTimeoutError;
    let (stop, stopped) = mpsc::channel::<()>();
    let app = app.clone();
    std::thread::Builder::new()
        .name("project-sync-tray".into())
        .spawn(move || {
            loop {
                let label = service.upgrade().map(|service| {
                    let statuses = service.statuses();
                    service.tray(statuses.len()).label
                });
                let Some(label) = label else {
                    break;
                };
                let foreground_busy = app
                    .try_state::<ProjectSyncState>()
                    .is_some_and(|state| state.has_active_foreground_progress());
                if !foreground_busy && let Some(tray) = app.tray_by_id(crate::presence::TRAY_ID) {
                    let _ = tray.set_tooltip(Some(tray_tooltip(
                        crate::presence::product_name(&app),
                        Some(&label),
                    )));
                }
                match stopped.recv_timeout(TRAY_EVERY) {
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            if let Some(tray) = app.tray_by_id(crate::presence::TRAY_ID) {
                let _ = tray.set_tooltip(Some(tray_tooltip(
                    crate::presence::product_name(&app),
                    None,
                )));
            }
        })
        .ok()?;
    Some(stop)
}

/// Linux のトレイ（`presence_linux.rs`）には触れない。
#[cfg(target_os = "linux")]
pub(crate) fn spawn_tray_loop(
    _app: &AppHandle,
    _service: std::sync::Weak<vcc_git_sync::service::AppService>,
) -> Option<mpsc::Sender<()>> {
    None
}

/// `presence::handle_run_event` の `RunEvent::Exit` から。同期のハブを止める。オフなら何もしない。
/// `stop()` は動いている 1 周（Git の送受信）が終わるまで待つので、別のスレッドで呼び、
/// [`EXIT_WAIT`] を過ぎたら待たずに終了へ進む（そのときはプロセスの終わりで 1 周が打ち切られる。
/// 段階 4 までの、何も止めずに終了していたときと同じで、エンジンは次の起動でやり直す）。
pub(crate) fn shutdown<R: Runtime>(app: &AppHandle<R>) {
    super::progress::clear_all(app);
    let Some(state) = app.try_state::<ProjectSyncState>() else {
        return;
    };
    state.shut_down_within(EXIT_WAIT);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_close_is_held_only_while_syncing_and_not_yet_told() {
        assert!(should_hold_close(true, 1, false));
        assert!(!should_hold_close(false, 1, false), "feature off");
        assert!(!should_hold_close(true, 0, false), "no project syncing");
        assert!(!should_hold_close(true, 2, true), "told once already");
    }

    #[test]
    fn the_close_notice_is_remembered() {
        let connection = db::open_memory().unwrap();
        assert!(!close_told(&connection).unwrap());
        save_close_told(&connection).unwrap();
        assert!(close_told(&connection).unwrap());
        assert_eq!(
            db::setting(&connection, CLOSE_TOLD_KEY).unwrap().as_deref(),
            Some("1")
        );
    }

    #[test]
    fn a_held_close_never_holds_twice_and_feature_off_never_holds() {
        let app = tauri::test::mock_app();
        app.manage(ProjectSyncState::default());
        // Off: no service, the close goes through.
        assert!(!hold_first_close(app.handle()));
        let state = app.state::<ProjectSyncState>();
        state.close_told.store(true, Ordering::SeqCst);
        assert!(
            !hold_first_close(app.handle()),
            "told: the close goes through"
        );
    }

    #[test]
    fn the_first_close_is_held_once_while_projects_sync() {
        let dir = tempfile::tempdir().unwrap();
        let state = ProjectSyncState::default();
        // Off: never held, and nothing is remembered.
        assert!(!claim_first_close(&state, || 1));
        assert!(!state.close_told.load(Ordering::SeqCst));
        state.turn_on(|| crate::project_sync::tests::isolated_service(dir.path()));
        // On, but no project is syncing: the close goes through and is not remembered.
        assert!(!claim_first_close(&state, || 0));
        assert!(!state.close_told.load(Ordering::SeqCst));
        assert_eq!(
            syncing_projects(&state),
            0,
            "the isolated engine syncs nothing"
        );
        // On with a syncing project: the first close is held and remembered at once.
        assert!(claim_first_close(&state, || 1));
        assert!(state.close_told.load(Ordering::SeqCst));
        // The second close goes through without asking how many are syncing.
        assert!(!claim_first_close(&state, || panic!("not asked once told")));
        state.turn_off();
    }

    #[test]
    fn the_tray_tooltip_adds_the_summary_and_restores_the_plain_one() {
        assert_eq!(
            tray_tooltip("VRCLibMan", Some("同期済み 1 件")),
            "VRCLibMan（プロジェクト同期：同期済み 1 件）"
        );
        assert_eq!(tray_tooltip("VRCLibMan", Some("")), "VRCLibMan");
        assert_eq!(tray_tooltip("LibManor", None), "LibManor");
    }
}
