//! Native browser surface. Each page tab belongs to one host: the right panel or its own window.
//! Several hosts can be open at once. Moving a tab reparents that webview, so history and sign-in stay.
use crate::{
    browser, browser_dark,
    browser_tabs::{self, Bookmark, BrowserState, HostKind, MoveToken, PANEL_HOST_ID, TabSession},
};
use std::collections::BTreeMap;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Webview, WebviewBuilder, WebviewUrl,
    Window, WindowBuilder,
};
use url::Url;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(test, target_os = "macos"))]
mod macos_geometry;

const CHANGED: &str = "browser-state-changed";
/// Asks the main window to show the page tab in its right panel.
pub const PANEL_REQUESTED: &str = "browser-panel-requested";
/// The docked host is the main window; it never owns or destroys it.
pub const PANEL_WINDOW_LABEL: &str = crate::presence::MAIN_WINDOW;
pub const PANEL_UNSUPPORTED: &str =
    "この環境ではブラウザを右パネルに表示できません。別ウィンドウで開きます";
/// Largest panel rectangle accepted from the main window, in logical pixels.
const MAX_PANEL_EDGE: f64 = 16384.0;

/// The docked page is a child webview of the main window.
/// Windows uses WebView2. macOS uses the same rectangle, hide, and reparent path.
/// Linux uses a GtkOverlay with the main webview as its full-size primary child.
pub const fn panel_supported() -> bool {
    cfg!(any(windows, target_os = "macos", target_os = "linux"))
}

/// The user moved a page to its own window in this session, so a later empty open uses a window.
/// Kept in memory only.
static PREFER_WINDOW: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SurfaceArea {
    pub left: f64,
    pub top: f64,
    pub width: f64,
    pub height: f64,
}
impl SurfaceArea {
    /// A rectangle measured by the main window's right panel. Rejects non-finite values and
    /// keeps the rectangle inside a sane range.
    pub fn from_panel(left: f64, top: f64, width: f64, height: f64) -> Result<Self, String> {
        if ![left, top, width, height]
            .iter()
            .all(|value| value.is_finite())
        {
            return Err("ブラウザの表示位置が不正です".into());
        }
        Ok(Self {
            left: left.clamp(0.0, MAX_PANEL_EDGE),
            top: top.clamp(0.0, MAX_PANEL_EDGE),
            width: width.clamp(0.0, MAX_PANEL_EDGE),
            height: height.clamp(0.0, MAX_PANEL_EDGE),
        })
    }
    pub fn split(self, toolbar_height: f64) -> (Self, Self) {
        let height = toolbar_height.max(0.0).min((self.height - 1.0).max(0.0));
        (
            Self { height, ..self },
            Self {
                top: self.top + height,
                height: (self.height - height).max(1.0),
                ..self
            },
        )
    }
    #[cfg(not(target_os = "linux"))]
    fn rect(self) -> tauri::Rect {
        // CSS pixels are already logical points. Do not multiply by the backing scale.
        tauri::Rect {
            position: LogicalPosition::new(self.left, self.top).into(),
            size: LogicalSize::new(self.width.max(1.0), self.height.max(1.0)).into(),
        }
    }
}

/// Wry on macOS casts a child webview's bounds to integer points and truncates.
/// Round the edges first so a fractional CSS pixel is not short by almost 1pt.
/// The backing scale is not applied; these values stay logical points.
pub(crate) fn snap_logical_points(area: SurfaceArea) -> SurfaceArea {
    let left = area.left.round();
    let top = area.top.round();
    let right = (area.left + area.width).round();
    let bottom = (area.top + area.height).round();
    SurfaceArea {
        left,
        top,
        width: (right - left).max(1.0),
        height: (bottom - top).max(1.0),
    }
}

/// macOS child bounds are snapped. Windows keeps the fractional DIP it already uses.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn child_bounds(area: SurfaceArea) -> SurfaceArea {
    #[cfg(target_os = "macos")]
    {
        snap_logical_points(area)
    }
    #[cfg(not(target_os = "macos"))]
    {
        area
    }
}

/// Where the active tab goes in a docked host. None hides every tab of that host.
fn panel_content(area: Option<SurfaceArea>, visible: bool) -> Option<SurfaceArea> {
    let area = area?;
    (visible && area.width >= 2.0 && area.height >= 2.0).then_some(area)
}

/// Which host a new browser session starts in.
fn start_in_panel(supported: bool, prefer_window: bool, main_visible: bool) -> bool {
    supported && !prefer_window && main_visible
}

#[derive(Clone)]
struct LiveHost {
    id: String,
    kind: HostKind,
    window_label: String,
    toolbar_label: Option<String>,
    generation: u64,
    area: Option<SurfaceArea>,
    visible: bool,
    toolbar_height: f64,
}

/// Where a page was last put, so an unchanged rectangle or visibility is not sent to the
/// native view again. Forgotten when the page moves to another window or the window resizes.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Placed {
    bounds: Option<SurfaceArea>,
    shown: Option<bool>,
}

struct Surface {
    session: TabSession,
    live: Vec<LiveHost>,
    next_generation: u64,
    /// The saved bookmarks, read from the database once. Bookmark commands replace it.
    bookmarks: Option<Vec<Bookmark>>,
    placed: BTreeMap<String, Placed>,
    tab_generations: BTreeMap<String, (String, u64)>,
}

impl Surface {
    fn forget_tab_generations(&mut self, ids: &[String]) {
        for id in ids {
            self.tab_generations.remove(id);
        }
    }

    fn take_host(&mut self, host_id: &str) -> Vec<String> {
        let ids = self.session.take_host(host_id);
        self.forget_tab_generations(&ids);
        ids
    }

    fn remove_tab(&mut self, id: &str) -> Result<Option<String>, String> {
        let emptied = self.session.remove(id)?;
        self.tab_generations.remove(id);
        Ok(emptied)
    }

    fn rebind_account_tabs_generation(&mut self, account_id: &str, new_generation: u64) {
        let live_ids: std::collections::HashSet<&str> = self
            .session
            .tabs
            .iter()
            .map(|tab| tab.id.as_str())
            .collect();
        self.tab_generations
            .retain(|tab_id, _| live_ids.contains(tab_id.as_str()));
        for tab in &self.session.tabs {
            if tab.account_id == account_id {
                self.tab_generations
                    .insert(tab.id.clone(), (account_id.to_string(), new_generation));
            }
        }
    }
}
static SURFACE: Mutex<Surface> = Mutex::new(Surface {
    session: TabSession::new(),
    live: Vec::new(),
    next_generation: 1,
    bookmarks: None,
    placed: BTreeMap::new(),
    tab_generations: BTreeMap::new(),
});
fn surface() -> std::sync::MutexGuard<'static, Surface> {
    SURFACE.lock().unwrap_or_else(|error| error.into_inner())
}

/// Numbers every state handed out. Taken while the surface is locked, so a larger number is
/// never an older state.
static REVISION: AtomicU64 = AtomicU64::new(1);

/// The state the controls show, without asking the pages or the database. None until the
/// bookmarks have been read once.
fn snapshot() -> Option<BrowserState> {
    let busy = browser::library_walk_running() || browser::download_job_armed();
    let badges = browser::cached_account_badges();
    let state = surface();
    let bookmarks = state.bookmarks.clone()?;
    let tabs = state
        .session
        .tabs
        .iter()
        .cloned()
        .map(|mut tab| {
            if let Some((color, name)) = badges.get(&tab.account_id) {
                tab.account_color = Some(color.clone());
                tab.account_name = Some(name.clone());
            } else {
                tab.account_color = None;
                tab.account_name = None;
            }
            tab
        })
        .collect();
    Some(BrowserState {
        revision: REVISION.fetch_add(1, Ordering::Relaxed),
        open: !state.session.tabs.is_empty(),
        tabs,
        active_id: state.session.focused_tab(),
        hosts: state.session.host_states(),
        bookmarks,
        busy,
        host: state.session.coarse_host(),
        panel_supported: panel_supported(),
    })
}

/// Reads the bookmarks once. Never call this while the database is locked.
fn ensure_bookmarks(app: &AppHandle) -> Result<(), String> {
    if surface().bookmarks.is_some() {
        return Ok(());
    }
    let loaded = {
        let app_state = app.state::<crate::AppState>();
        let connection = app_state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        crate::db::browser_bookmarks(&connection)?
    };
    let mut state = surface();
    if state.bookmarks.is_none() {
        state.bookmarks = Some(loaded);
    }
    Ok(())
}

/// The bookmarks were saved. Every window gets the new list with the next state.
pub fn set_bookmarks(app: &AppHandle, bookmarks: Vec<Bookmark>) {
    surface().bookmarks = Some(bookmarks);
    changed(app);
}

pub fn notify_accounts_changed(app: &AppHandle) {
    changed(app);
}

pub fn tab_account_and_generation(tab_id: &str) -> Option<(String, u64)> {
    surface().tab_generations.get(tab_id).cloned()
}

pub(crate) fn rebind_account_tabs_generation(account_id: &str, new_generation: u64) {
    surface().rebind_account_tabs_generation(account_id, new_generation);
}

pub fn has_live_tab_for_account(app: &AppHandle, account_id: &str) -> bool {
    let ids = surface().session.tabs_for_account(account_id);
    ids.into_iter().any(|id| app.get_webview(&id).is_some())
}

pub fn live_tab_for_account(app: &AppHandle, account_id: &str) -> Option<Webview> {
    let ids = {
        let state = surface();
        let mut ids = Vec::new();
        if let Some(focused) = state.session.focused_tab()
            && state.session.account_of(&focused).as_deref() == Some(account_id)
        {
            ids.push(focused);
        }
        for tab in state.session.tabs.iter().rev() {
            if tab.account_id == account_id && !ids.iter().any(|id| id == &tab.id) {
                ids.push(tab.id.clone());
            }
        }
        ids
    };
    ids.into_iter().find_map(|id| app.get_webview(&id))
}

pub fn booth_view_for_account(app: &AppHandle, account_id: &str) -> Option<Webview> {
    let ids = {
        let state = surface();
        let mut ids = Vec::new();
        if let Some(focused) = state.session.focused_tab()
            && state.session.account_of(&focused).as_deref() == Some(account_id)
        {
            ids.push(focused);
        }
        for tab in state.session.tabs.iter().rev() {
            if tab.account_id == account_id && !ids.iter().any(|id| id == &tab.id) {
                ids.push(tab.id.clone());
            }
        }
        ids
    };
    ids.into_iter()
        .filter_map(|id| app.get_webview(&id))
        .find(|view| {
            crate::browser_url::current_url(view)
                .ok()
                .is_some_and(|url| {
                    let host = url.host_str().unwrap_or("");
                    url.scheme() == "https" && (host == "booth.pm" || host.ends_with(".booth.pm"))
                })
        })
}

/// Sends the new state with the event, so no window has to ask for it again. Before the
/// bookmarks are known the event carries nothing and the windows read the state instead.
/// Never call this while holding the surface lock.
fn changed(app: &AppHandle) {
    match snapshot() {
        Some(state) => {
            let _ = app.emit(CHANGED, state);
        }
        None => {
            let _ = app.emit(CHANGED, ());
        }
    }
}
fn mutable() -> Result<(), String> {
    if browser::library_walk_running() || browser::download_job_armed() {
        return Err(crate::db::BROWSER_BUSY_MESSAGE.into());
    }
    Ok(())
}

fn new_tab_host(state: &Mutex<Surface>, requested: Option<String>) -> String {
    requested.unwrap_or_else(|| {
        let state = state.lock().unwrap_or_else(|error| error.into_inner());
        state
            .session
            .focused_host()
            .filter(|id| state.session.kind_of(id).is_some())
            .or_else(|| state.session.primary_host().map(str::to_string))
            .unwrap_or_else(|| PANEL_HOST_ID.to_string())
    })
}

/// Native actions may read the surface again, so release its lock before calling them.
fn with_active_tab<T>(
    state: &Mutex<Surface>,
    host_id: &str,
    action: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    let id = {
        let state = state.lock().unwrap_or_else(|error| error.into_inner());
        state.session.active_of(host_id)
    }
    .ok_or_else(|| "タブが見つかりません".to_string())?;
    action(&id)
}

fn live_label(state: &Surface, host_id: &str) -> Option<String> {
    state
        .live
        .iter()
        .find(|host| host.id == host_id)
        .map(|host| host.window_label.clone())
        .or_else(|| (host_id == PANEL_HOST_ID).then(|| PANEL_WINDOW_LABEL.to_string()))
}

/// The window of the focused host, or of the panel when that is where the pages are.
pub fn host_window(app: &AppHandle) -> Option<Window> {
    let label = {
        let state = surface();
        let host_id = state
            .session
            .focused_host()
            .filter(|id| state.session.active_of(id).is_some())
            .or_else(|| state.session.primary_host().map(str::to_string))?;
        live_label(&state, &host_id)?
    };
    app.get_window(&label)
}

pub fn active_view(app: &AppHandle) -> Result<Webview, String> {
    let id = surface()
        .session
        .focused_tab()
        .ok_or("ブラウザを開いてから操作してください")?;
    app.get_webview(&id)
        .ok_or_else(|| "選択中のタブが見つかりません".into())
}

pub fn view_for(app: &AppHandle, tab_id: &str) -> Result<Webview, String> {
    if !surface().session.has(tab_id) {
        return Err("タブが見つかりません".into());
    }
    app.get_webview(tab_id)
        .ok_or_else(|| "選択中のタブが見つかりません".into())
}

/// Host implied by the webview that sent the command. The main window means the right panel.
pub fn host_id_for_label(label: &str) -> Option<String> {
    let state = surface();
    if let Some(host) = state
        .live
        .iter()
        .find(|host| host.toolbar_label.as_deref() == Some(label))
    {
        return Some(host.id.clone());
    }
    if label == PANEL_WINDOW_LABEL {
        return Some(PANEL_HOST_ID.to_string());
    }
    None
}

pub fn tab_for_caller(
    caller: &str,
    explicit_tab: Option<String>,
    explicit_host: Option<String>,
) -> Result<String, String> {
    if let Some(id) = explicit_tab {
        if surface().session.has(&id) {
            return Ok(id);
        }
        return Err("タブが見つかりません".into());
    }
    let host = explicit_host.or_else(|| host_id_for_label(caller));
    let state = surface();
    if let Some(host) = host.as_deref()
        && let Some(id) = state.session.active_of(host)
    {
        return Ok(id);
    }
    state
        .session
        .focused_tab()
        .ok_or_else(|| "ブラウザを開いてから操作してください".into())
}

pub fn booth_view(app: &AppHandle) -> Option<Webview> {
    let ids = {
        let state = surface();
        let mut ids = Vec::new();
        if let Some(id) = state.session.focused_tab() {
            ids.push(id);
        }
        for tab in state.session.tabs.iter().rev() {
            if !ids.iter().any(|id| id == &tab.id) {
                ids.push(tab.id.clone());
            }
        }
        ids
    };
    ids.into_iter()
        .filter_map(|id| app.get_webview(&id))
        .find(|view| {
            crate::browser_url::current_url(view)
                .ok()
                .is_some_and(|url| {
                    let host = url.host_str().unwrap_or("");
                    url.scheme() == "https" && (host == "booth.pm" || host.ends_with(".booth.pm"))
                })
        })
}

fn checked_url(app: &AppHandle, input: &str) -> Result<Url, String> {
    let url = browser_tabs::navigation_url(input)?;
    if app.config().build.dev_url.as_ref().is_some_and(|local| {
        let loopback = |url: &Url| {
            url.host_str()
                .is_some_and(|host| host == "localhost" || host == "127.0.0.1" || host == "[::1]")
        };
        local.origin() == url.origin()
            || (loopback(local)
                && loopback(&url)
                && local.port_or_known_default() == url.port_or_known_default())
    }) {
        return Err("アプリ内部のURLはブラウザでは開けません".into());
    }
    Ok(url)
}

fn update_page(
    app: &AppHandle,
    id: &str,
    url: Option<&Url>,
    title: Option<String>,
    loading: Option<bool>,
) {
    let updated = {
        let mut state = surface();
        state.session.update(id, |tab| {
            if let Some(url) = url {
                tab.url = url.to_string();
            }
            if let Some(title) = title {
                tab.title = title.chars().take(100).collect();
            }
            if let Some(loading) = loading {
                tab.loading = loading;
            }
        })
    };
    if updated {
        changed(app);
    }
}

fn refresh_history(view: &Webview) {
    let app = view.app_handle().clone();
    let id = view.label().to_string();
    let _ = view.with_webview(move |native| {
        let zoom = native_zoom(&native)
            .ok()
            .filter(|zoom| zoom.is_finite() && *zoom > 0.0);
        if let Ok((back, forward)) = native_history(&native, None) {
            let updated = {
                let mut state = surface();
                if let Some(tab) = state.session.tabs.iter_mut().find(|tab| tab.id == id) {
                    let different = tab.can_go_back != back
                        || tab.can_go_forward != forward
                        || zoom.is_some_and(|zoom| (tab.zoom_factor - zoom).abs() > 0.001);
                    tab.can_go_back = back;
                    tab.can_go_forward = forward;
                    if let Some(zoom) = zoom {
                        tab.zoom_factor = zoom;
                    }
                    different
                } else {
                    false
                }
            };
            if updated {
                changed(&app);
            }
        }
    });
}

fn native_zoom(native: &tauri::webview::PlatformWebview) -> Result<f64, String> {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::WebViewExt;
        Ok(native.inner().zoom_level())
    }
    #[cfg(windows)]
    unsafe {
        let mut zoom = 1.0;
        native
            .controller()
            .ZoomFactor(&mut zoom)
            .map_err(|error| error.to_string())?;
        Ok(zoom)
    }
    #[cfg(target_os = "macos")]
    unsafe {
        let view = native.inner().cast::<objc2::runtime::AnyObject>();
        Ok(objc2::msg_send![view, pageZoom])
    }
}

fn native_history(
    native: &tauri::webview::PlatformWebview,
    action: Option<bool>,
) -> Result<(bool, bool), String> {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::WebViewExt;
        let view = native.inner();
        if let Some(forward) = action {
            if forward {
                view.go_forward();
            } else {
                view.go_back();
            }
        }
        Ok((view.can_go_back(), view.can_go_forward()))
    }
    #[cfg(windows)]
    unsafe {
        let view = native
            .controller()
            .CoreWebView2()
            .map_err(|error| format!("履歴を確認できません: {error}"))?;
        if let Some(forward) = action {
            if forward {
                view.GoForward()
            } else {
                view.GoBack()
            }
            .map_err(|error| format!("履歴を移動できません: {error}"))?;
        }
        let mut back = Default::default();
        let mut forward = Default::default();
        view.CanGoBack(&mut back)
            .map_err(|error| error.to_string())?;
        view.CanGoForward(&mut forward)
            .map_err(|error| error.to_string())?;
        Ok((back.as_bool(), forward.as_bool()))
    }
    #[cfg(target_os = "macos")]
    unsafe {
        let view = native.inner().cast::<objc2::runtime::AnyObject>();
        if let Some(forward) = action {
            let _: *mut objc2::runtime::AnyObject = if forward {
                objc2::msg_send![view, goForward]
            } else {
                objc2::msg_send![view, goBack]
            };
        }
        let back: objc2::runtime::Bool = objc2::msg_send![view, canGoBack];
        let forward: objc2::runtime::Bool = objc2::msg_send![view, canGoForward];
        Ok((back.as_bool(), forward.as_bool()))
    }
}

/// Pages shown in some host. A page that changed its address without loading (history.pushState)
/// sends no event; its address is read here. Pages behind other tabs are read when they are chosen.
fn shown_tab_ids() -> Vec<String> {
    surface()
        .session
        .host_states()
        .into_iter()
        .filter_map(|host| host.active_id)
        .collect()
}

/// The state with the shown pages' addresses and history read again (the controls' slow re-read).
pub fn state(app: &AppHandle) -> Result<BrowserState, String> {
    let mut moved = false;
    for id in shown_tab_ids() {
        if let Some(view) = app.get_webview(&id)
            && let Ok(url) = crate::browser_url::current_url(&view)
        {
            let url = url.to_string();
            moved |= {
                let mut state = surface();
                let before = state
                    .session
                    .tabs
                    .iter()
                    .find(|tab| tab.id == id)
                    .map(|tab| tab.url.clone());
                state
                    .session
                    .update(view.label(), |tab| tab.url = url.clone());
                before.is_some_and(|before| before != url)
            };
            refresh_history(&view);
        }
    }
    if moved {
        // Other windows show the same address; tell them now rather than at their next read.
        changed(app);
    }
    current_state(app)
}

/// The state as the app knows it, without asking the pages. For results of commands that only
/// place pages (the right panel's rectangle), where nothing about the pages changed.
pub fn current_state(app: &AppHandle) -> Result<BrowserState, String> {
    ensure_bookmarks(app)?;
    snapshot().ok_or_else(|| "ブックマークを読めません".to_string())
}

#[cfg(not(target_os = "linux"))]
fn set_view_bounds(
    view: &Webview,
    area: SurfaceArea,
    _toolbar: bool,
    _fill_host: bool,
) -> Result<(), String> {
    let area = child_bounds(area);
    #[cfg(target_os = "macos")]
    if !_fill_host {
        return macos::set_panel_bounds(view, area);
    }
    // Standalone browser windows deliberately use an overlay titlebar; their
    // toolbar and page rectangles already include that area. Windows is unchanged.
    view.set_bounds(area.rect())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
fn set_view_bounds(
    view: &Webview,
    area: SurfaceArea,
    toolbar: bool,
    fill_host: bool,
) -> Result<(), String> {
    crate::browser_linux::set_view_bounds(view, area, toolbar, fill_host)
}

pub fn layout(app: &AppHandle) -> Result<(), String> {
    let (live, tabs) = {
        let state = surface();
        (state.live.clone(), state.session.tabs.clone())
    };
    for host in live {
        let mine = tabs
            .iter()
            .filter(|tab| tab.host_id == host.id)
            .cloned()
            .collect::<Vec<_>>();
        let active = surface().session.active_of(&host.id);
        match host.kind {
            HostKind::Window => layout_window(app, &host, &mine, active.as_deref())?,
            HostKind::Panel => layout_panel(app, &host, &mine, active.as_deref())?,
        }
    }
    Ok(())
}

fn layout_window(
    app: &AppHandle,
    host: &LiveHost,
    tabs: &[browser_tabs::BrowserTab],
    active: Option<&str>,
) -> Result<(), String> {
    let Some(window) = app.get_window(&host.window_label) else {
        return Ok(());
    };
    let size = window
        .inner_size()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(window.scale_factor().map_err(|error| error.to_string())?);
    let area = SurfaceArea {
        left: 0.0,
        top: 0.0,
        width: size.width,
        height: size.height,
    };
    let (toolbar, content) = area.split(host.toolbar_height);
    if let Some(label) = &host.toolbar_label
        && let Some(view) = app.get_webview(label)
    {
        set_view_bounds(&view, toolbar, true, true)?;
    }
    place_tabs(app, tabs, Some(content), true, active)
}

fn layout_panel(
    app: &AppHandle,
    host: &LiveHost,
    tabs: &[browser_tabs::BrowserTab],
    active: Option<&str>,
) -> Result<(), String> {
    if !host.visible {
        // Hidden pages keep the panel's rectangle, so showing them again moves nothing.
        if let (Some(area), Some(active)) = (panel_content(host.area, true), active)
            && let Some(view) = app.get_webview(active)
        {
            let _ = place_view(&view, Some(area), false, false);
        }
    }
    place_tabs(
        app,
        tabs,
        panel_content(host.area, host.visible),
        false,
        active,
    )
}

fn place_tabs(
    app: &AppHandle,
    tabs: &[browser_tabs::BrowserTab],
    content: Option<SurfaceArea>,
    fill_host: bool,
    active: Option<&str>,
) -> Result<(), String> {
    for tab in tabs {
        let Some(view) = app.get_webview(&tab.id) else {
            continue;
        };
        let shown = content.is_some() && active == Some(tab.id.as_str());
        place_view(&view, content, shown, fill_host)?;
    }
    Ok(())
}

/// What a page needs from `before` to be at `bounds` with `shown`: a new rectangle, a new
/// visibility, both or neither. `bounds` None leaves the rectangle as it is.
fn placement_steps(
    before: Placed,
    bounds: Option<SurfaceArea>,
    shown: bool,
) -> (Option<SurfaceArea>, Option<bool>) {
    let move_to = bounds.filter(|bounds| before.bounds != Some(*bounds));
    let show = (before.shown != Some(shown)).then_some(shown);
    (move_to, show)
}

/// Puts one page at `bounds` and shows or hides it, sending only what changed since the last
/// time. Each call into a native view is a message to its process; a panel with many tabs
/// otherwise sends one per tab on every rectangle report. A failed step is forgotten, so the
/// next layout sends it again.
fn place_view(
    view: &Webview,
    bounds: Option<SurfaceArea>,
    shown: bool,
    fill_host: bool,
) -> Result<(), String> {
    let id = view.label().to_string();
    let before = surface().placed.get(&id).copied().unwrap_or_default();
    let (move_to, show) = placement_steps(before, bounds, shown);
    let result = (|| {
        if let Some(bounds) = move_to {
            set_view_bounds(view, bounds, false, fill_host)?;
        }
        match show {
            Some(true) => view.show().map_err(|error| error.to_string()),
            Some(false) => view.hide().map_err(|error| error.to_string()),
            None => Ok(()),
        }
    })();
    let mut state = surface();
    if result.is_ok() {
        state.placed.insert(
            id,
            Placed {
                bounds: bounds.or(before.bounds),
                shown: Some(shown),
            },
        );
    } else {
        state.placed.remove(&id);
    }
    result
}

/// The page moved to another window or closed: its next placement is sent in full.
fn forget_placement(ids: &[String]) {
    let mut state = surface();
    for id in ids {
        state.placed.remove(id);
    }
}

/// Lays every page out again in full. For a resized window or a new scale factor: the native
/// views do not follow those by themselves, and the same CSS rectangle may need a new frame.
pub fn relayout(app: &AppHandle) -> Result<(), String> {
    surface().placed.clear();
    layout(app)
}

fn measured_toolbar_height(height: f64) -> Result<f64, String> {
    if !height.is_finite() {
        return Err("操作バーの高さが不正です".into());
    }
    Ok(height.clamp(1.0, 420.0))
}

pub fn toolbar_height(app: &AppHandle, height: f64, host_id: Option<String>) -> Result<(), String> {
    let height = measured_toolbar_height(height)?;
    let host_id = host_id.or_else(|| {
        let state = surface();
        state
            .session
            .focused_host()
            .filter(|id| state.session.kind_of(id) == Some(HostKind::Window))
    });
    if let Some(host_id) = host_id
        && let Some(host) = surface().live.iter_mut().find(|host| host.id == host_id)
    {
        host.toolbar_height = height;
    }
    layout(app)
}

fn register_live(host: LiveHost) -> u64 {
    let mut state = surface();
    let generation = state.next_generation;
    state.next_generation = state.next_generation.wrapping_add(1);
    state.live.push(LiveHost { generation, ..host });
    generation
}

fn ensure_panel_live(area: Option<SurfaceArea>, visible: bool) -> u64 {
    {
        let mut state = surface();
        state.session.ensure_panel();
        if let Some(host) = state.live.iter_mut().find(|host| host.id == PANEL_HOST_ID) {
            if let Some(area) = area {
                host.area = Some(area);
                host.visible = visible;
            }
            return host.generation;
        }
    }
    register_live(LiveHost {
        id: PANEL_HOST_ID.into(),
        kind: HostKind::Panel,
        window_label: PANEL_WINDOW_LABEL.into(),
        toolbar_label: None,
        generation: 0,
        area,
        visible: visible && area.is_some(),
        toolbar_height: browser_tabs::DEFAULT_TOOLBAR_HEIGHT,
    })
}

fn forget_live(host_id: &str) -> Option<LiveHost> {
    let mut state = surface();
    state
        .live
        .iter()
        .position(|host| host.id == host_id)
        .map(|index| state.live.remove(index))
}

/// Drops an empty host. A window is destroyed only after it is no longer registered,
/// so a late Destroyed event cannot remove tabs that already moved.
fn retire_if_empty(app: &AppHandle, host_id: &str) {
    let retired = {
        let mut state = surface();
        if !state.session.drop_host_if_empty(host_id) {
            return;
        }
        state
            .live
            .iter()
            .position(|host| host.id == host_id)
            .map(|index| state.live.remove(index))
    };
    if let Some(host) = retired
        && host.kind == HostKind::Window
        && let Some(source) = app.get_window(&host.window_label)
    {
        let _ = source.destroy();
    }
}

/// Applies the saved force-dark setting to page tabs that are already open.
/// New tabs read the same flag when they are created. The account probe is not a page tab.
pub fn sync_force_dark(app: &AppHandle, enabled: bool) {
    browser_dark::set_enabled(enabled);
    let ids: Vec<String> = surface()
        .session
        .tabs
        .iter()
        .map(|tab| tab.id.clone())
        .filter(|id| browser_dark::is_page_webview(id))
        .collect();
    let script = browser_dark::force_dark_script(enabled);
    for id in ids {
        if let Some(view) = app.get_webview(&id) {
            let _ = view.eval(&script);
        }
    }
}

fn close_webviews(app: &AppHandle, ids: &[String]) {
    forget_placement(ids);
    for id in ids {
        if let Some(view) = app.get_webview(id) {
            let _ = view.close();
        }
    }
}

/// What a page in the built-in browser may ask the device for. BOOTH needs none of these, and
/// without an answer macOS grants camera and microphone requests without asking.
fn page_permission(kind: tauri::webview::PermissionKind) -> tauri::webview::PermissionResponse {
    use tauri::webview::{PermissionKind, PermissionResponse};
    match kind {
        PermissionKind::Microphone
        | PermissionKind::Camera
        | PermissionKind::Geolocation
        | PermissionKind::Notifications
        | PermissionKind::DisplayCapture
        | PermissionKind::Midi
        | PermissionKind::Sensors => PermissionResponse::Deny,
        _ => PermissionResponse::Default,
    }
}

fn new_window_source(
    session: &TabSession,
    source_tab_id: &str,
) -> Option<(Option<String>, String)> {
    let account_id = session.account_of(source_tab_id)?;
    let host = session.host_of(source_tab_id);
    Some((host, account_id))
}

fn mount_tab(
    app: &AppHandle,
    host_id: &str,
    window: &Window,
    url: Url,
    account_id: &str,
) -> Result<String, String> {
    if browser::account_is_clearing(account_id) {
        return Err("ログアウト中です".into());
    }
    let store_id = browser::store_id_for_account(app, account_id)?;
    let tab_generation = browser::account_generation(account_id);
    browser::release_probe_for_account(app, account_id);
    #[cfg(target_os = "linux")]
    if window.label() == PANEL_WINDOW_LABEL {
        crate::browser_linux::prepare_panel(app)?;
    }
    let id = {
        let mut state = surface();
        let id = state.session.add_for_account(host_id, &url, account_id)?;
        state
            .tab_generations
            .insert(id.clone(), (account_id.to_string(), tab_generation));
        id
    };
    // A new view starts where the builder put it, whatever an earlier page with this label had.
    forget_placement(std::slice::from_ref(&id));
    let navigation_app = app.clone();
    let navigation_id = id.clone();
    let popup_app = app.clone();
    let popup_source = id.clone();
    let load_account = account_id.to_string();
    let mut builder = WebviewBuilder::new(&id, WebviewUrl::External(url.clone()))
        .initialization_script_for_all_frames(browser_dark::force_dark_script(
            browser_dark::enabled(),
        ))
        .initialization_script(crate::browser_auto::initialization_script())
        .on_navigation(move |url| {
            if url.as_str() == "about:blank" {
                return true;
            }
            if checked_url(&navigation_app, url.as_str()).is_err() {
                return false;
            }
            update_page(&navigation_app, &navigation_id, Some(url), None, Some(true));
            true
        })
        .on_document_title_changed(|view, title| {
            update_page(view.app_handle(), view.label(), None, Some(title), None)
        })
        .on_page_load(move |view, payload| {
            let loading = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
            update_page(
                view.app_handle(),
                view.label(),
                Some(payload.url()),
                None,
                Some(loading),
            );
            browser::browser_log(
                view.app_handle(),
                &format!(
                    "{} {}",
                    if loading {
                        "読み始め"
                    } else {
                        "読み終わり"
                    },
                    payload.url().origin().ascii_serialization()
                ),
            );
            if !loading {
                crate::browser_auto::page_loaded(&view, payload.url());
                let _ = view.eval(browser_dark::force_dark_script(browser_dark::enabled()));
                refresh_history(&view);
                if !browser::library_walk_running()
                    && payload
                        .url()
                        .host_str()
                        .is_some_and(|host| host == "booth.pm" || host.ends_with(".booth.pm"))
                {
                    let _ = view
                        .app_handle()
                        .emit("booth-browser-used", load_account.clone());
                }
            }
        })
        .on_new_window(move |url, _| {
            if checked_url(&popup_app, url.as_str()).is_ok() && mutable().is_ok() {
                let handle = popup_app.clone();
                let source = popup_source.clone();
                tauri::async_runtime::spawn(async move {
                    let input = url.to_string();
                    let login = browser_tabs::login_popup_in_same_tab(&url);
                    let _ = browser::dispatch_ui(handle, move |app| {
                        if login && let Some(view) = app.get_webview(&source) {
                            return view
                                .navigate(checked_url(app, &input)?)
                                .map_err(|error| error.to_string());
                        }
                        let Some((host, account_id)) = ({
                            let state = surface();
                            new_window_source(&state.session, &source)
                        }) else {
                            return Ok(());
                        };
                        new_tab_on_for_account(app, Some(&input), host, Some(&account_id))
                    })
                    .await;
                });
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(|view, mut event| {
            // カードのダウンロード中は、ページが始めた新しいダウンロードを自動登録に回さない。
            // ただし先に始まっていたページのダウンロードの完了は、カードのダウンロードが後から
            // 始まっても必ず受け取る（受け取らないと、その自動登録が 1 時間待ちのまま残る）。
            let observe = match &event {
                tauri::webview::DownloadEvent::Requested { .. } => !browser::download_job_armed(),
                tauri::webview::DownloadEvent::Finished { .. } => true,
                _ => false,
            };
            if observe {
                crate::browser_auto::handle_download(&view, &mut event);
            }
            browser::handle_booth_download(event)
        })
        .on_permission_request(|_, kind| page_permission(kind));
    #[cfg(not(target_os = "macos"))]
    {
        let root = browser::local_data_dir(app)?;
        let dir = browser::session_dir_for(&root, &store_id)?;
        if !browser::session_dir_is_safe_for(&root, &dir, &store_id) {
            let mut state = surface();
            let _ = state.session.remove(&id);
            state.tab_generations.remove(&id);
            return Err("セッションの場所が不正です".into());
        }
        if let Err(error) = browser::create_session_dir(&dir) {
            let mut state = surface();
            let _ = state.session.remove(&id);
            state.tab_generations.remove(&id);
            return Err(format!("セッション用のフォルダを作れません: {error}"));
        }
        builder = builder.data_directory(dir);
    }
    #[cfg(target_os = "macos")]
    {
        let store_bytes = match crate::db::macos_data_store_bytes(&store_id) {
            Ok(bytes) => bytes,
            Err(error) => {
                let mut state = surface();
                let _ = state.session.remove(&id);
                state.tab_generations.remove(&id);
                return Err(error);
            }
        };
        builder = builder.data_store_identifier(store_bytes);
    }
    let view = match window.add_child(
        builder,
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(1100.0, 650.0),
    ) {
        Ok(view) => view,
        Err(error) => {
            let mut state = surface();
            let _ = state.session.remove(&id);
            state.tab_generations.remove(&id);
            return Err(format!("タブを開けません: {error}"));
        }
    };
    #[cfg(target_os = "linux")]
    if let Err(error) = crate::browser_linux::remember_profile(account_id, &view) {
        let _ = view.close();
        let mut state = surface();
        let _ = state.session.remove(&id);
        state.tab_generations.remove(&id);
        return Err(error);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = view;
    layout(app)?;
    changed(app);
    Ok(id)
}

fn shortcut_name(id: &str) -> Option<&str> {
    const NAMES: &[&str] = &[
        "browser-new-tab",
        "browser-close-tab",
        "browser-address",
        "browser-reload",
        "browser-back",
        "browser-forward",
        "browser-zoom-in",
        "browser-zoom-out",
        "browser-zoom-reset",
    ];
    NAMES.iter().copied().find(|name| {
        id == *name
            || id
                .strip_prefix(name)
                .is_some_and(|rest| rest.starts_with('-'))
    })
}

fn install_browser_menu(
    app: &AppHandle,
    window: &Window,
    host_id: &str,
    slot: u64,
) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
    let item = |name: &str, title: &str, key: &str| {
        MenuItem::with_id(app, format!("{name}-{slot}"), title, true, Some(key))
    };
    let new_item =
        item("browser-new-tab", "新しいタブ", "CmdOrCtrl+T").map_err(|error| error.to_string())?;
    let close_item = item("browser-close-tab", "タブを閉じる", "CmdOrCtrl+W")
        .map_err(|error| error.to_string())?;
    let address = item("browser-address", "アドレスバー", "CmdOrCtrl+L")
        .map_err(|error| error.to_string())?;
    let reload_item =
        item("browser-reload", "再読み込み", "CmdOrCtrl+R").map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    let keys = ("Cmd+[", "Cmd+]");
    #[cfg(not(target_os = "macos"))]
    let keys = ("Alt+Left", "Alt+Right");
    let back = item("browser-back", "戻る", keys.0).map_err(|error| error.to_string())?;
    let forward = item("browser-forward", "進む", keys.1).map_err(|error| error.to_string())?;
    let zoom_in = item("browser-zoom-in", "拡大", "CmdOrCtrl+Shift+Equal")
        .map_err(|error| error.to_string())?;
    let zoom_in_equal = item("browser-zoom-in-equal", "拡大", "CmdOrCtrl+Equal")
        .map_err(|error| error.to_string())?;
    let zoom_out =
        item("browser-zoom-out", "縮小", "CmdOrCtrl+Minus").map_err(|error| error.to_string())?;
    let zoom_reset = item("browser-zoom-reset", "実際のサイズ", "CmdOrCtrl+0")
        .map_err(|error| error.to_string())?;
    let menu = Menu::new(app).map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    menu.append(
        &Submenu::with_items(
            app,
            crate::presence::product_name(app),
            true,
            &[
                &PredefinedMenuItem::about(app, None, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::services(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::hide(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::hide_others(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::quit(app, None).map_err(|error| error.to_string())?,
            ],
        )
        .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    menu.append(
        &Submenu::with_items(
            app,
            "編集",
            true,
            &[
                &PredefinedMenuItem::undo(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::redo(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::cut(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::copy(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::paste(app, None).map_err(|error| error.to_string())?,
                &PredefinedMenuItem::select_all(app, None).map_err(|error| error.to_string())?,
            ],
        )
        .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let controls = Submenu::with_items(
        app,
        "ブラウザ",
        true,
        &[
            &new_item,
            &close_item,
            &address,
            &reload_item,
            &back,
            &forward,
            &zoom_in,
            &zoom_in_equal,
            &zoom_out,
            &zoom_reset,
        ],
    )
    .map_err(|error| error.to_string())?;
    menu.append(&controls).map_err(|error| error.to_string())?;
    window.set_menu(menu).map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "macos"))]
    window.hide_menu().map_err(|error| error.to_string())?;
    let host_id = host_id.to_string();
    let app_handle = app.clone();
    window.on_menu_event(move |window, event| {
        if !window.is_focused().unwrap_or(false) {
            return;
        }
        let Some(action) = shortcut_name(event.id().as_ref()) else {
            return;
        };
        dispatch_shortcut_on(&app_handle, &host_id, action);
    });
    Ok(())
}

pub(crate) fn dispatch_shortcut(app: &AppHandle, action: &str) {
    let host = surface()
        .session
        .focused_host()
        .unwrap_or_else(|| PANEL_HOST_ID.to_string());
    dispatch_shortcut_on(app, &host, action);
}

fn dispatch_shortcut_on(app: &AppHandle, host_id: &str, action: &str) {
    let app = app.clone();
    let action = action.to_string();
    let host_id = host_id.to_string();
    tauri::async_runtime::spawn(async move {
        let _ = browser::dispatch_ui(app, move |handle| {
            surface().session.focus_host(&host_id);
            let result = match action.as_str() {
                "browser-new-tab" => new_tab_on(handle, None, Some(host_id.clone())),
                "browser-close-tab" => {
                    with_active_tab(&SURFACE, &host_id, |id| close_tab(handle, id))
                }
                "browser-reload" => reload_host(handle, &host_id),
                "browser-back" => history_host(handle, &host_id, false),
                "browser-forward" => history_host(handle, &host_id, true),
                "browser-zoom-in" | "browser-zoom-out" | "browser-zoom-reset" => {
                    let change = match action.as_str() {
                        "browser-zoom-in" => browser_tabs::ZoomChange::In,
                        "browser-zoom-out" => browser_tabs::ZoomChange::Out,
                        _ => browser_tabs::ZoomChange::Reset,
                    };
                    with_active_tab(&SURFACE, &host_id, |id| zoom_tab(handle, id, change))
                }
                "browser-address" => Ok(()),
                _ => Ok(()),
            };
            if action == "browser-address" || action == "browser-new-tab" {
                let toolbar_label = surface()
                    .live
                    .iter()
                    .find(|host| host.id == host_id)
                    .and_then(|host| host.toolbar_label.clone());
                if let Some(label) = toolbar_label {
                    if let Some(view) = handle.get_webview(&label) {
                        let _ = view.set_focus();
                    }
                    let _ = handle.emit_to(&label, "browser-focus-address", ());
                }
            }
            if let Err(error) = result {
                let _ = handle.emit("browser-operation-error", error);
            }
            Ok(())
        })
        .await;
    });
}

fn raise(window: &Window) {
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn request_panel(app: &AppHandle, tab_id: &str) {
    let _ = app.emit_to(PANEL_WINDOW_LABEL, PANEL_REQUESTED, tab_id.to_string());
}

fn raise_focused(app: &AppHandle) {
    let (label, panel_tab) = {
        let state = surface();
        let host_id = state
            .session
            .focused_host()
            .filter(|id| state.session.active_of(id).is_some())
            .or_else(|| state.session.primary_host().map(str::to_string));
        let Some(host_id) = host_id else {
            return;
        };
        let label = live_label(&state, &host_id);
        let panel_tab = (host_id == PANEL_HOST_ID)
            .then(|| state.session.active_of(PANEL_HOST_ID))
            .flatten();
        (label, panel_tab)
    };
    if let Some(label) = label
        && let Some(window) = app.get_window(&label)
    {
        raise(&window);
    }
    if let Some(id) = panel_tab {
        request_panel(app, &id);
    }
}

fn build_browser_window(
    app: &AppHandle,
    slot: u64,
    position: Option<(f64, f64)>,
    size: (f64, f64),
) -> Result<(Window, String), String> {
    crate::browser::release_probe_for_displayed_browser(app);
    let label = browser_tabs::window_label_for(slot);
    let toolbar = browser_tabs::toolbar_label_for(slot);
    let mut builder = WindowBuilder::new(app, &label)
        .title(format!("ブラウザ — {}", crate::presence::product_name(app)))
        .inner_size(size.0, size.1)
        .min_inner_size(
            browser_tabs::WINDOW_MIN_SIZE.0,
            browser_tabs::WINDOW_MIN_SIZE.1,
        );
    if let Some((x, y)) = position {
        builder = builder.position(x, y);
    }
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);
    let window = builder
        .build()
        .map_err(|error| format!("ブラウザを開けません: {error}"))?;
    let toolbar_url = format!("index.html?browserToolbar=1&browserHost=window-{slot}");
    let result = (|| {
        window
            .add_child(
                WebviewBuilder::new(&toolbar, WebviewUrl::App(toolbar_url.into())),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(size.0, browser_tabs::DEFAULT_TOOLBAR_HEIGHT),
            )
            .map_err(|error| format!("操作バーを開けません: {error}"))?;
        #[cfg(windows)]
        window
            .set_resizable(true)
            .map_err(|error| error.to_string())?;
        Ok::<_, String>(())
    })();
    if let Err(error) = result {
        let _ = window.destroy();
        return Err(error);
    }
    Ok((window, toolbar))
}

fn watch_browser_window(app: &AppHandle, window: &Window, host_id: &str, generation: u64) {
    let handle = app.clone();
    let host_id = host_id.to_string();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
            let _ = relayout(&handle);
        }
        tauri::WindowEvent::Focused(true) => {
            surface().session.focus_host(&host_id);
            changed(&handle);
        }
        tauri::WindowEvent::Destroyed => {
            let ids = {
                let mut state = surface();
                let current = state
                    .live
                    .iter()
                    .find(|host| host.id == host_id)
                    .map(|host| host.generation);
                if !browser_tabs::destroy_matches(current, generation) {
                    return;
                }
                state.live.retain(|host| host.id != host_id);
                state.take_host(&host_id)
            };
            close_webviews(&handle, &ids);
            if ids.iter().any(|id| browser::walk_uses_tab(id)) {
                browser::request_library_walk_cancel();
            }
            changed(&handle);
            let _ = handle.emit("booth-browser-used", ());
        }
        _ => {}
    });
}

/// The main window went away. Only the pages docked in it go with it.
pub fn handle_window_event(window: &Window, event: &tauri::WindowEvent) {
    if window.label() != PANEL_WINDOW_LABEL {
        return;
    }
    match event {
        tauri::WindowEvent::Focused(true) => {
            surface().session.focus_host(PANEL_HOST_ID);
        }
        // A child webview's autoresizing mask does not follow the panel rectangle.
        // Put the last CSS rectangle back until the page measures a new one.
        // Resizing or a scale change does not close pages.
        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
            let _ = relayout(window.app_handle());
        }
        tauri::WindowEvent::Destroyed => {
            let ids = {
                let mut state = surface();
                state.live.retain(|host| host.id != PANEL_HOST_ID);
                state.take_host(PANEL_HOST_ID)
            };
            if ids.iter().any(|id| browser::walk_uses_tab(id)) {
                browser::request_library_walk_cancel();
            }
            #[cfg(target_os = "windows")]
            if browser::library_walk_running() {
                browser::request_library_walk_cancel();
            }
            if !ids.is_empty() {
                changed(window.app_handle());
            }
        }
        _ => {}
    }
}

fn discard_host(app: &AppHandle, host_id: &str, window: Option<&Window>) {
    let ids = surface().take_host(host_id);
    close_webviews(app, &ids);
    if let Some(host) = forget_live(host_id)
        && let Some(label) = host.toolbar_label
        && let Some(view) = app.get_webview(&label)
    {
        let _ = view.close();
    }
    if let Some(window) = window {
        let _ = window.destroy();
    }
}

fn open_window_at(app: &AppHandle, position: Option<(f64, f64)>) -> Result<String, String> {
    let account_id = browser::default_account_id_cached(app);
    open_window_at_for_account(app, position, &account_id, browser::LIBRARY_URL)
}

fn open_window_at_for_account(
    app: &AppHandle,
    position: Option<(f64, f64)>,
    account_id: &str,
    url: &str,
) -> Result<String, String> {
    let host_id = surface().session.add_window();
    let slot = surface()
        .session
        .slot_of(&host_id)
        .ok_or("表示先が見つかりません")?;
    let (window, toolbar) =
        match build_browser_window(app, slot, position, browser_tabs::WINDOW_SIZE) {
            Ok(built) => built,
            Err(error) => {
                surface().take_host(&host_id);
                return Err(error);
            }
        };
    let generation = register_live(LiveHost {
        id: host_id.clone(),
        kind: HostKind::Window,
        window_label: window.label().to_string(),
        toolbar_label: Some(toolbar),
        generation: 0,
        area: None,
        visible: true,
        toolbar_height: browser_tabs::DEFAULT_TOOLBAR_HEIGHT,
    });
    let result = (|| {
        mount_tab(app, &host_id, &window, checked_url(app, url)?, account_id)?;
        install_browser_menu(app, &window, &host_id, slot)?;
        Ok::<_, String>(())
    })();
    if let Err(error) = result {
        discard_host(app, &host_id, Some(&window));
        return Err(error);
    }
    watch_browser_window(app, &window, &host_id, generation);
    Ok(host_id)
}

fn open_window(app: &AppHandle) -> Result<(), String> {
    open_window_at(app, None).map(|_| ())
}

fn open_panel(app: &AppHandle, area: Option<SurfaceArea>) -> Result<(), String> {
    let account_id = browser::default_account_id_cached(app);
    open_panel_for_account(app, area, &account_id, browser::LIBRARY_URL)
}

fn open_panel_for_account(
    app: &AppHandle,
    area: Option<SurfaceArea>,
    account_id: &str,
    url: &str,
) -> Result<(), String> {
    let main = app
        .get_window(PANEL_WINDOW_LABEL)
        .ok_or("メインウィンドウが見つかりません")?;
    crate::browser::release_probe_for_displayed_browser(app);
    ensure_panel_live(area, area.is_some());
    if let Err(error) = checked_url(app, url)
        .and_then(|target| mount_tab(app, PANEL_HOST_ID, &main, target, account_id))
    {
        let ids = surface().take_host(PANEL_HOST_ID);
        forget_live(PANEL_HOST_ID);
        close_webviews(app, &ids);
        changed(app);
        return Err(error);
    }
    if let Some(id) = surface().session.active_of(PANEL_HOST_ID) {
        request_panel(app, &id);
    }
    Ok(())
}

pub fn open(app: &AppHandle) -> Result<(), String> {
    let account_id = browser::default_account_id_cached(app);
    open_for_account(app, &account_id, None)
}

pub fn open_for_account(
    app: &AppHandle,
    account_id: &str,
    url: Option<&str>,
) -> Result<(), String> {
    browser::browser_enabled(app)?;
    if let Some(existing_id) = {
        let state = surface();
        state
            .session
            .tabs
            .iter()
            .rev()
            .find(|tab| tab.account_id == account_id && app.get_webview(&tab.id).is_some())
            .map(|tab| tab.id.clone())
    } {
        let _ = select(app, &existing_id);
        if let Some(target_url) = url
            && let Ok(parsed) = checked_url(app, target_url)
            && let Some(view) = app.get_webview(&existing_id)
        {
            let _ = view.navigate(parsed);
        }
        raise_focused(app);
        return Ok(());
    }
    let target_url = url.unwrap_or(browser::LIBRARY_URL);
    if surface()
        .session
        .tabs
        .iter()
        .any(|tab| app.get_webview(&tab.id).is_some())
    {
        return new_tab_on_for_account(app, Some(target_url), None, Some(account_id));
    }
    if !surface().session.tabs.is_empty() {
        close(app)?;
    }
    let main_visible = app
        .get_window(PANEL_WINDOW_LABEL)
        .and_then(|main| main.is_visible().ok())
        .unwrap_or(false);
    if start_in_panel(
        panel_supported(),
        PREFER_WINDOW.load(Ordering::Relaxed),
        main_visible,
    ) {
        return open_panel_for_account(app, None, account_id, target_url);
    }
    open_window_at_for_account(app, None, account_id, target_url).map(|_| ())
}

pub fn close_account_tabs(app: &AppHandle, account_id: &str) -> Result<bool, String> {
    let tab_ids = surface().session.tabs_for_account(account_id);
    if tab_ids.is_empty() {
        return Ok(false);
    }
    let mut closed_any = false;
    for tab_id in tab_ids {
        let removed_host = {
            let mut state = surface();
            state.tab_generations.remove(&tab_id);
            state.session.remove(&tab_id).ok().flatten()
        };
        if let Some(view) = app.get_webview(&tab_id) {
            let _ = view.close();
            closed_any = true;
        }
        forget_placement(std::slice::from_ref(&tab_id));
        if let Some(empty_host) = removed_host
            && let Some(host) = forget_live(&empty_host)
        {
            if let Some(toolbar) = host.toolbar_label
                && let Some(view) = app.get_webview(&toolbar)
            {
                let _ = view.close();
            }
            if host.kind == HostKind::Window
                && let Some(win) = app.get_window(&host.window_label)
            {
                let _ = win.destroy();
            }
        }
    }
    let _ = layout(app);
    changed(app);
    Ok(closed_any)
}

fn reparent_tab(app: &AppHandle, tab_id: &str, target: &Window) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if target.label() == PANEL_WINDOW_LABEL {
        crate::browser_linux::prepare_panel(app)?;
    }
    let zoom = surface()
        .session
        .tabs
        .iter()
        .find(|tab| tab.id == tab_id)
        .map(|tab| tab.zoom_factor);
    let view = app.get_webview(tab_id).ok_or("タブが見つかりません")?;
    forget_placement(&[tab_id.to_string()]);
    // The same webview moves, so its history and the shared data store stay.
    // Reapply the stored page zoom in case the new host reset it. Do not navigate.
    view.reparent(target)
        .map_err(|error| format!("ブラウザを移せません: {error}"))?;
    if let Some(zoom) = zoom {
        let _ = view.set_zoom(zoom);
    }
    Ok(())
}

fn restore_moves(tokens: Vec<MoveToken>) {
    for token in tokens.into_iter().rev() {
        let _ = surface().session.restore(token);
    }
}

fn move_ids(tab_ids: &[String], to_host: &str) -> Result<Vec<MoveToken>, String> {
    let mut tokens = Vec::new();
    for id in tab_ids {
        let moved = surface().session.move_tab(id, to_host, usize::MAX);
        match moved {
            Ok(token) => tokens.push(token),
            Err(error) => {
                restore_moves(tokens);
                return Err(error);
            }
        }
    }
    Ok(tokens)
}

fn reparent_ids(
    app: &AppHandle,
    tab_ids: &[String],
    target: &Window,
    source: Option<&Window>,
    tokens: Vec<MoveToken>,
) -> Result<(), String> {
    let mut moved: Vec<String> = Vec::new();
    for id in tab_ids {
        if let Err(error) = reparent_tab(app, id, target) {
            if let Some(source) = source {
                for id in moved.iter().rev() {
                    let _ = reparent_tab(app, id, source);
                }
            }
            restore_moves(tokens);
            return Err(error);
        }
        moved.push(id.clone());
    }
    Ok(())
}

/// Moves every page of one window onto the right panel, or starts a panel session.
pub fn dock(
    app: &AppHandle,
    area: Option<SurfaceArea>,
    from_host: Option<String>,
) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    if !panel_supported() {
        return Err(PANEL_UNSUPPORTED.into());
    }
    PREFER_WINDOW.store(false, Ordering::Relaxed);
    let sources = {
        let state = surface();
        if let Some(id) = from_host {
            vec![id]
        } else {
            state
                .session
                .hosts
                .iter()
                .filter(|host| host.kind == HostKind::Window && !host.order.is_empty())
                .map(|host| host.id.clone())
                .collect::<Vec<_>>()
        }
    };
    let pending = sources
        .iter()
        .filter(|id| surface().session.active_of(id).is_some())
        .cloned()
        .collect::<Vec<_>>();
    if pending.is_empty() {
        if surface().session.coarse_host() == Some("panel") {
            if let Some(area) = area
                && let Some(host) = surface()
                    .live
                    .iter_mut()
                    .find(|host| host.id == PANEL_HOST_ID)
            {
                host.area = Some(area);
                host.visible = true;
            }
            layout(app)?;
            if let Some(id) = surface().session.active_of(PANEL_HOST_ID) {
                request_panel(app, &id);
            }
            changed(app);
            return Ok(());
        }
        return open_panel(app, area);
    }
    let main = app
        .get_window(PANEL_WINDOW_LABEL)
        .ok_or("メインウィンドウが見つかりません")?;
    ensure_panel_live(area, area.is_some());
    for source_id in pending {
        let ids = surface()
            .session
            .hosts
            .iter()
            .find(|host| host.id == source_id)
            .map(|host| host.order.clone())
            .unwrap_or_default();
        let window_label = live_label(&surface(), &source_id);
        let source = window_label
            .as_ref()
            .and_then(|label| app.get_window(label));
        let tokens = move_tab_ids(app, &ids, PANEL_HOST_ID)?;
        if let Err(error) = reparent_ids(app, &ids, &main, source.as_ref(), tokens) {
            layout(app)?;
            changed(app);
            return Err(error);
        }
        // The session already lists these tabs on the panel. Forget the window
        // before destroy so its Destroyed handler cannot drop the moved tabs.
        {
            let mut state = surface();
            state.live.retain(|host| host.id != source_id);
            let _ = state.session.drop_host_if_empty(&source_id);
        }
        if let Some(source) = source {
            let _ = source.destroy();
        }
    }
    layout(app)?;
    raise(&main);
    if let Some(id) = surface().session.active_of(PANEL_HOST_ID) {
        request_panel(app, &id);
    }
    changed(app);
    Ok(())
}

fn move_tab_ids(app: &AppHandle, ids: &[String], to_host: &str) -> Result<Vec<MoveToken>, String> {
    let _ = app;
    move_ids(ids, to_host)
}

/// Moves every page that is in the right panel into one new window.
pub fn undock(app: &AppHandle) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    PREFER_WINDOW.store(true, Ordering::Relaxed);
    let ids = surface()
        .session
        .hosts
        .iter()
        .find(|host| host.id == PANEL_HOST_ID)
        .map(|host| host.order.clone())
        .unwrap_or_default();
    if ids.is_empty() {
        if surface().session.tabs.is_empty() {
            return open_window(app);
        }
        raise_focused(app);
        return Ok(());
    }
    let host_id = surface().session.add_window();
    let slot = surface()
        .session
        .slot_of(&host_id)
        .ok_or("表示先が見つかりません")?;
    let (window, toolbar) = match build_browser_window(app, slot, None, browser_tabs::WINDOW_SIZE) {
        Ok(built) => built,
        Err(error) => {
            surface().take_host(&host_id);
            return Err(error);
        }
    };
    let generation = register_live(LiveHost {
        id: host_id.clone(),
        kind: HostKind::Window,
        window_label: window.label().to_string(),
        toolbar_label: Some(toolbar),
        generation: 0,
        area: None,
        visible: true,
        toolbar_height: browser_tabs::DEFAULT_TOOLBAR_HEIGHT,
    });
    let main = app.get_window(PANEL_WINDOW_LABEL);
    let tokens = match move_ids(&ids, &host_id) {
        Ok(tokens) => tokens,
        Err(error) => {
            discard_host(app, &host_id, Some(&window));
            return Err(error);
        }
    };
    if let Err(error) = reparent_ids(app, &ids, &window, main.as_ref(), tokens) {
        discard_host(app, &host_id, Some(&window));
        layout(app)?;
        changed(app);
        return Err(error);
    }
    if let Err(error) = install_browser_menu(app, &window, &host_id, slot) {
        browser::browser_log(app, &format!("メニューを設定できません {error}"));
    }
    watch_browser_window(app, &window, &host_id, generation);
    {
        let mut state = surface();
        let _ = state.session.drop_host_if_empty(PANEL_HOST_ID);
        if state.session.kind_of(PANEL_HOST_ID).is_none() {
            state.live.retain(|host| host.id != PANEL_HOST_ID);
        }
    }
    layout(app)?;
    raise(&window);
    changed(app);
    Ok(())
}

pub fn panel_area(app: &AppHandle, area: Option<SurfaceArea>, visible: bool) -> Result<(), String> {
    let docked = {
        let mut state = surface();
        let Some(host) = state.live.iter_mut().find(|host| host.id == PANEL_HOST_ID) else {
            return Ok(());
        };
        if area.is_some() {
            host.area = area;
        }
        host.visible = visible && area.is_some();
        true
    };
    if docked {
        layout(app)?;
    }
    Ok(())
}

pub fn new_tab_on(
    app: &AppHandle,
    url: Option<&str>,
    host_id: Option<String>,
) -> Result<(), String> {
    new_tab_on_for_account(app, url, host_id, None)
}

pub fn new_tab_on_for_account(
    app: &AppHandle,
    url: Option<&str>,
    host_id: Option<String>,
    explicit_account: Option<&str>,
) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let account_id = explicit_account
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| browser::default_account_id_cached(app));
    let target = checked_url(app, url.unwrap_or(browser::LIBRARY_URL))?;
    if surface().session.tabs.is_empty() {
        match host_id.as_deref() {
            Some(PANEL_HOST_ID) if !panel_supported() => return Err(PANEL_UNSUPPORTED.into()),
            Some(PANEL_HOST_ID) => open_panel_for_account(app, None, &account_id, target.as_str())?,
            Some(_) => return Err("表示先が見つかりません".into()),
            None => open_for_account(app, &account_id, Some(target.as_str()))?,
        }
        return Ok(());
    }
    let host = new_tab_host(&SURFACE, host_id);
    if surface().session.kind_of(&host).is_none() {
        if host == PANEL_HOST_ID {
            if !panel_supported() {
                return Err(PANEL_UNSUPPORTED.into());
            }
            ensure_panel_live(None, false);
        } else {
            return Err("表示先が見つかりません".into());
        }
    } else if host == PANEL_HOST_ID {
        ensure_panel_live(None, false);
    }
    let label = live_label(&surface(), &host).ok_or("表示先が見つかりません")?;
    let window = app.get_window(&label).ok_or("表示先が見つかりません")?;
    mount_tab(app, &host, &window, target, &account_id)?;
    if host == PANEL_HOST_ID
        && let Some(id) = surface().session.active_of(PANEL_HOST_ID)
    {
        request_panel(app, &id);
    }
    Ok(())
}

pub fn new_tab(app: &AppHandle, url: Option<&str>) -> Result<(), String> {
    new_tab_on(app, url, None)?;
    // An already-open window does not come forward when a tab is added.
    // Match open(): show and focus. Do not navigate to an age-gate URL from here.
    if let Some(window) = host_window(app) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    Ok(())
}

pub fn navigate_tab(app: &AppHandle, tab_id: &str, input: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let url = checked_url(app, input)?;
    view_for(app, tab_id)?
        .navigate(url)
        .map_err(|error| format!("ページを開けません: {error}"))
}

pub fn navigate(app: &AppHandle, input: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let url = checked_url(app, input)?;
    if host_window(app).is_none() && surface().session.tabs.is_empty() {
        open(app)?;
    }
    active_view(app)?
        .navigate(url)
        .map_err(|error| format!("ページを開けません: {error}"))
}

pub fn select(app: &AppHandle, id: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    surface().session.select(id)?;
    layout(app)?;
    if let Ok(view) = view_for(app, id) {
        let _ = view.set_focus();
    }
    changed(app);
    Ok(())
}

pub fn close_tab(app: &AppHandle, id: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    if !surface().session.has(id) {
        return Err("タブが見つかりません".into());
    }
    if let Some(view) = app.get_webview(id) {
        view.close().map_err(|error| error.to_string())?;
    }
    forget_placement(&[id.to_string()]);
    let emptied = surface().remove_tab(id)?;
    if let Some(host_id) = emptied {
        // The tab is already gone. Drop the window only when it was the last page there.
        retire_if_empty(app, &host_id);
        if surface().session.kind_of(&host_id).is_none()
            && let Some(host) = forget_live(&host_id)
            && host.kind == HostKind::Window
            && let Some(source) = app.get_window(&host.window_label)
        {
            let _ = source.destroy();
        }
    } else {
        layout(app)?;
    }
    changed(app);
    Ok(())
}

pub fn reorder(app: &AppHandle, host_id: &str, ids: &[String]) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    surface().session.reorder(host_id, ids)?;
    changed(app);
    Ok(())
}

/// Every monitor's work area in logical pixels, each converted with its own scale factor.
fn work_areas(app: &AppHandle) -> Vec<browser_tabs::WorkArea> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| {
            let scale = monitor.scale_factor().max(f64::MIN_POSITIVE);
            let area = monitor.work_area();
            browser_tabs::WorkArea {
                x: f64::from(area.position.x) / scale,
                y: f64::from(area.position.y) / scale,
                width: f64::from(area.size.width) / scale,
                height: f64::from(area.size.height) / scale,
            }
        })
        .collect()
}

pub fn detach_tab(app: &AppHandle, tab_id: &str, x: f64, y: f64) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let pointer = (x, y);
    let position = browser_tabs::detach_position(x, y)?;
    let (position, size) = browser_tabs::fit_detached_window(
        pointer,
        position,
        browser_tabs::WINDOW_SIZE,
        &work_areas(app),
    );
    let from = surface()
        .session
        .host_of(tab_id)
        .ok_or("タブが見つかりません")?;
    let host_id = surface().session.add_window();
    let slot = surface()
        .session
        .slot_of(&host_id)
        .ok_or("表示先が見つかりません")?;
    let (window, toolbar) = match build_browser_window(app, slot, Some(position), size) {
        Ok(built) => built,
        Err(error) => {
            surface().take_host(&host_id);
            return Err(error);
        }
    };
    let generation = register_live(LiveHost {
        id: host_id.clone(),
        kind: HostKind::Window,
        window_label: window.label().to_string(),
        toolbar_label: Some(toolbar),
        generation: 0,
        area: None,
        visible: true,
        toolbar_height: browser_tabs::DEFAULT_TOOLBAR_HEIGHT,
    });
    let moved = surface().session.move_tab(tab_id, &host_id, 0);
    let token = match moved {
        Ok(token) => token,
        Err(error) => {
            discard_host(app, &host_id, Some(&window));
            return Err(error);
        }
    };
    if let Err(error) = reparent_tab(app, tab_id, &window) {
        let _ = surface().session.restore(token);
        discard_host(app, &host_id, Some(&window));
        layout(app)?;
        changed(app);
        return Err(error);
    }
    if let Err(error) = install_browser_menu(app, &window, &host_id, slot) {
        browser::browser_log(app, &format!("メニューを設定できません {error}"));
    }
    watch_browser_window(app, &window, &host_id, generation);
    retire_if_empty(app, &from);
    PREFER_WINDOW.store(true, Ordering::Relaxed);
    layout(app)?;
    raise(&window);
    changed(app);
    Ok(())
}

pub fn dock_tab(app: &AppHandle, tab_id: &str, index: Option<usize>) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    if !panel_supported() {
        return Err(PANEL_UNSUPPORTED.into());
    }
    let from = surface()
        .session
        .host_of(tab_id)
        .ok_or("タブが見つかりません")?;
    if from == PANEL_HOST_ID {
        if let Some(id) = Some(tab_id.to_string()) {
            request_panel(app, &id);
        }
        return Ok(());
    }
    PREFER_WINDOW.store(false, Ordering::Relaxed);
    let main = app
        .get_window(PANEL_WINDOW_LABEL)
        .ok_or("メインウィンドウが見つかりません")?;
    ensure_panel_live(None, false);
    let at = index.unwrap_or(usize::MAX);
    let token = surface().session.move_tab(tab_id, PANEL_HOST_ID, at)?;
    let source_label = live_label(&surface(), &from);
    let source = source_label
        .as_ref()
        .and_then(|label| app.get_window(label));
    if let Err(error) = reparent_tab(app, tab_id, &main) {
        let _ = surface().session.restore(token);
        layout(app)?;
        changed(app);
        return Err(error);
    }
    retire_if_empty(app, &from);
    let _ = source;
    layout(app)?;
    raise(&main);
    request_panel(app, tab_id);
    changed(app);
    Ok(())
}

pub fn close(app: &AppHandle) -> Result<(), String> {
    let (hosts, ids) = {
        let mut state = surface();
        let hosts = std::mem::take(&mut state.live);
        let ids = state
            .session
            .tabs
            .iter()
            .map(|tab| tab.id.clone())
            .collect::<Vec<_>>();
        state.session.clear();
        state.tab_generations.clear();
        (hosts, ids)
    };
    close_webviews(app, &ids);
    for host in hosts {
        if let Some(label) = host.toolbar_label
            && let Some(view) = app.get_webview(&label)
        {
            let _ = view.close();
        }
        if host.kind == HostKind::Window
            && let Some(source) = app.get_window(&host.window_label)
        {
            let _ = source.destroy();
        }
    }
    changed(app);
    Ok(())
}

fn history_on(app: &AppHandle, view: Webview, forward: bool) -> Result<(), String> {
    let handle = app.clone();
    view.with_webview(move |native| {
        if let Err(error) = native_history(&native, Some(forward)) {
            let _ = handle.emit("browser-operation-error", error);
        }
    })
    .map_err(|error| format!("履歴を移動できません: {error}"))
}

pub fn history_tab(app: &AppHandle, tab_id: &str, forward: bool) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    history_on(app, view_for(app, tab_id)?, forward)
}

fn history_host(app: &AppHandle, host_id: &str, forward: bool) -> Result<(), String> {
    let id = surface()
        .session
        .active_of(host_id)
        .ok_or("ブラウザを開いてから操作してください")?;
    history_tab(app, &id, forward)
}

pub fn history(app: &AppHandle, forward: bool) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    history_on(app, active_view(app)?, forward)
}

pub fn zoom_tab(
    app: &AppHandle,
    tab_id: &str,
    change: browser_tabs::ZoomChange,
) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let current = surface()
        .session
        .tabs
        .iter()
        .find(|tab| tab.id == tab_id)
        .map(|tab| tab.zoom_factor)
        .ok_or("ブラウザのタブが見つかりません")?;
    let zoom = browser_tabs::next_zoom(current, change);
    view_for(app, tab_id)?
        .set_zoom(zoom)
        .map_err(|error| format!("表示倍率を変更できません: {error}"))?;
    surface()
        .session
        .update(tab_id, |tab| tab.zoom_factor = zoom);
    changed(app);
    Ok(())
}

pub fn reload_tab(app: &AppHandle, tab_id: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    view_for(app, tab_id)?
        .reload()
        .map_err(|error| format!("ページを読み直せません: {error}"))
}

fn reload_host(app: &AppHandle, host_id: &str) -> Result<(), String> {
    let id = surface()
        .session
        .active_of(host_id)
        .ok_or("ブラウザを開いてから操作してください")?;
    reload_tab(app, &id)
}

pub fn reload(app: &AppHandle) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    active_view(app)?
        .reload()
        .map_err(|error| format!("ページを読み直せません: {error}"))
}

pub fn stop_tab(app: &AppHandle, tab_id: &str) -> Result<(), String> {
    browser::browser_enabled(app)?;
    mutable()?;
    let view = view_for(app, tab_id)?;
    view.eval("window.stop() ")
        .map_err(|error| error.to_string())?;
    update_page(app, view.label(), None, None, Some(false));
    Ok(())
}

pub fn stop(app: &AppHandle) -> Result<(), String> {
    let id = surface()
        .session
        .focused_tab()
        .ok_or("ブラウザを開いてから操作してください")?;
    stop_tab(app, &id)
}

/// Returns an in-memory PNG data URL of the active docked page so the HTML viewport can display
/// the page while a menu, dialog, or drag temporarily hides the native WebView.
pub async fn panel_snapshot(app: &AppHandle) -> Result<Option<String>, String> {
    let active = surface().session.active_of(PANEL_HOST_ID);
    let Some(id) = active else {
        return Ok(None);
    };
    let Some(view) = app.get_webview(&id) else {
        return Ok(None);
    };
    #[cfg(target_os = "macos")]
    {
        return macos::capture_snapshot(&view).await;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = view;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_tabs::HostKind;

    #[test]
    fn measured_toolbar_can_shrink_when_status_or_editors_disappear() {
        assert_eq!(measured_toolbar_height(136.0).unwrap(), 136.0);
        assert_eq!(measured_toolbar_height(112.0).unwrap(), 112.0);
        assert_eq!(measured_toolbar_height(76.0).unwrap(), 76.0);
        assert!(measured_toolbar_height(f64::NAN).is_err());
        assert!(measured_toolbar_height(f64::INFINITY).is_err());
        assert_eq!(measured_toolbar_height(1000.0).unwrap(), 420.0);
    }

    fn test_surface() -> Surface {
        Surface {
            session: TabSession::new(),
            live: Vec::new(),
            next_generation: 1,
            bookmarks: None,
            placed: BTreeMap::new(),
            tab_generations: BTreeMap::new(),
        }
    }

    fn area(left: f64, width: f64) -> SurfaceArea {
        SurfaceArea {
            left,
            top: 40.0,
            width,
            height: 600.0,
        }
    }

    #[test]
    fn a_page_already_in_place_gets_no_native_call() {
        let placed = Placed {
            bounds: Some(area(800.0, 400.0)),
            shown: Some(true),
        };
        assert_eq!(
            placement_steps(placed, Some(area(800.0, 400.0)), true),
            (None, None)
        );
        // A tab change only flips visibility; a new rectangle only moves.
        assert_eq!(
            placement_steps(placed, Some(area(800.0, 400.0)), false),
            (None, Some(false))
        );
        assert_eq!(
            placement_steps(placed, Some(area(780.0, 420.0)), true),
            (Some(area(780.0, 420.0)), None)
        );
        // Hiding without a rectangle keeps the old one; a page never placed gets everything.
        assert_eq!(placement_steps(placed, None, false), (None, Some(false)));
        assert_eq!(
            placement_steps(Placed::default(), Some(area(800.0, 400.0)), false),
            (Some(area(800.0, 400.0)), Some(false))
        );
        assert_eq!(
            placement_steps(Placed::default(), None, false),
            (None, Some(false))
        );
    }

    #[test]
    fn pages_cannot_take_the_camera_microphone_location_or_notifications() {
        use tauri::webview::{PermissionKind, PermissionResponse};
        for kind in [
            PermissionKind::Microphone,
            PermissionKind::Camera,
            PermissionKind::Geolocation,
            PermissionKind::Notifications,
            PermissionKind::DisplayCapture,
            PermissionKind::Midi,
            PermissionKind::Sensors,
        ] {
            assert!(matches!(page_permission(kind), PermissionResponse::Deny));
        }
        // Pasting and protected video keep the engine's own behavior.
        for kind in [
            PermissionKind::ClipboardRead,
            PermissionKind::MediaKeySystemAccess,
        ] {
            assert!(matches!(page_permission(kind), PermissionResponse::Default));
        }
    }

    #[test]
    fn placements_are_forgotten_when_a_page_moves_closes_or_the_window_resizes() {
        let source = include_str!("browser_surface.rs");
        assert!(
            function_body(source, "fn reparent_tab")
                .contains("forget_placement(&[tab_id.to_string()])")
        );
        assert!(
            function_body(source, "pub fn close_tab")
                .contains("forget_placement(&[id.to_string()])")
        );
        assert!(function_body(source, "fn close_webviews").contains("forget_placement(ids)"));
        assert!(function_body(source, "fn mount_tab").contains("forget_placement("));
        assert!(function_body(source, "pub fn relayout").contains("placed.clear()"));
        let watch = function_body(source, "fn watch_browser_window");
        assert!(watch.contains("let _ = relayout(&handle);"));
        let main = function_body(source, "pub fn handle_window_event");
        assert!(main.contains("let _ = relayout(window.app_handle());"));
        assert!(
            include_str!("browser_linux.rs")
                .contains("dispatch_ui(handle, browser_surface::relayout)")
        );
    }

    #[test]
    fn every_state_is_numbered_newer_than_the_last_and_carries_no_database_read() {
        surface().bookmarks = Some(Vec::new());
        let first = snapshot().expect("bookmarks known");
        let second = snapshot().expect("bookmarks known");
        assert!(
            second.revision > first.revision,
            "a later state has a larger number"
        );
        let source = include_str!("browser_surface.rs");
        let snapshot_body = function_body(source, "fn snapshot");
        assert!(
            !snapshot_body.contains(".db"),
            "the event payload never waits for the database"
        );
        assert!(!snapshot_body.contains("current_url"), "nor for the pages");
        // The number is taken while the surface is locked, so it follows the order of changes.
        let lock = snapshot_body.find("let state = surface();").expect("lock");
        let number = snapshot_body.find("REVISION.fetch_add").expect("number");
        assert!(lock < number);
        assert!(function_body(source, "fn changed").contains("app.emit(CHANGED, state)"));
        // The slow re-read asks only the pages on screen, not every tab.
        assert!(function_body(source, "pub fn state").contains("shown_tab_ids()"));
    }

    #[test]
    fn new_tabs_resolve_their_host_without_relocking_the_surface() {
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let state = Mutex::new(test_surface());
            let first = state.lock().unwrap().session.add_window();
            let second = state.lock().unwrap().session.add_window();
            let url = Url::parse("https://example.com/").unwrap();
            state.lock().unwrap().session.add(&first, &url).unwrap();
            state.lock().unwrap().session.add(&second, &url).unwrap();

            assert_eq!(new_tab_host(&state, None), second);
            assert_eq!(new_tab_host(&state, Some(first.clone())), first);
            assert!(
                state.try_lock().is_ok(),
                "host lookup must release the lock"
            );

            state.lock().unwrap().session.take_host(&second);
            assert_eq!(new_tab_host(&state, None), first);
            state.lock().unwrap().session.take_host(&first);
            assert_eq!(new_tab_host(&state, None), PANEL_HOST_ID);
            sender.send(()).unwrap();
        });
        receiver
            .recv_timeout(std::time::Duration::from_secs(2))
            .expect("new-tab host lookup must not deadlock");
    }

    #[test]
    fn closing_a_host_tab_releases_the_surface_before_the_action() {
        let state = Mutex::new(test_surface());
        let host = state.lock().unwrap().session.add_window();
        let other = state.lock().unwrap().session.add_window();
        let url = Url::parse("https://example.com/").unwrap();
        let first = state.lock().unwrap().session.add(&host, &url).unwrap();
        let selected = state.lock().unwrap().session.add(&host, &url).unwrap();
        let unrelated = state.lock().unwrap().session.add(&other, &url).unwrap();

        with_active_tab(&state, &host, |id| {
            assert_eq!(id, selected);
            let mut state = state
                .try_lock()
                .expect("close action must be able to read the surface");
            state.session.remove(id)?;
            Ok(())
        })
        .unwrap();
        let session = &state.lock().unwrap().session;
        assert_eq!(session.active_of(&host).as_deref(), Some(first.as_str()));
        assert!(session.has(&unrelated));
    }

    fn function_body<'a>(source: &'a str, name: &str) -> &'a str {
        let start = source
            .find(name)
            .unwrap_or_else(|| panic!("missing {name}"));
        let rest = &source[start..];
        let after = rest.find('\n').unwrap() + 1;
        let tail = &rest[after..];
        let end = tail
            .find("\nfn ")
            .or_else(|| tail.find("\npub fn "))
            .or_else(|| tail.find("\npub(crate) fn "))
            .unwrap_or(tail.len());
        &rest[..after + end]
    }

    #[test]
    fn layout_uses_host_relative_coordinates_for_a_docked_panel() {
        let area = SurfaceArea {
            left: 500.0,
            top: 20.0,
            width: 700.0,
            height: 600.0,
        };
        let (bar, content) = area.split(136.0);
        assert_eq!(
            (bar.left, bar.top, bar.width, bar.height),
            (500.0, 20.0, 700.0, 136.0)
        );
        assert_eq!(
            (content.left, content.top, content.width, content.height),
            (500.0, 156.0, 700.0, 464.0)
        );
        let (_, tiny) = SurfaceArea {
            height: 50.0,
            ..area
        }
        .split(136.0);
        assert_eq!(tiny.height, 1.0);
    }

    #[test]
    fn docked_tabs_hide_until_the_panel_is_measured_and_uncovered() {
        let area = SurfaceArea::from_panel(820.0, 96.0, 420.0, 600.0).unwrap();
        assert!(panel_content(None, true).is_none());
        assert!(panel_content(Some(area), false).is_none());
        let shown = panel_content(Some(area), true).expect("shown");
        assert_eq!(
            (shown.left, shown.top, shown.width, shown.height),
            (820.0, 96.0, 420.0, 600.0)
        );
        let collapsed = SurfaceArea::from_panel(820.0, 96.0, 0.0, 600.0).unwrap();
        assert!(panel_content(Some(collapsed), true).is_none());
    }

    #[test]
    fn panel_rectangles_reject_non_finite_values_and_stay_in_range() {
        assert!(SurfaceArea::from_panel(f64::NAN, 0.0, 10.0, 10.0).is_err());
        assert!(SurfaceArea::from_panel(0.0, 0.0, f64::INFINITY, 10.0).is_err());
        let area = SurfaceArea::from_panel(-5.0, -1.0, 1e9, 30.0).unwrap();
        assert_eq!(
            (area.left, area.top, area.width),
            (0.0, 0.0, MAX_PANEL_EDGE)
        );
    }

    #[test]
    fn new_sessions_start_in_the_panel_only_where_it_is_supported() {
        assert!(start_in_panel(true, false, true));
        assert!(!start_in_panel(false, false, true));
        assert!(!start_in_panel(true, true, true));
        assert!(!start_in_panel(true, false, false));
        assert_eq!(
            panel_supported(),
            cfg!(any(windows, target_os = "macos", target_os = "linux"))
        );
        assert_eq!(HostKind::Window.name(), "window");
        assert_eq!(HostKind::Panel.name(), "panel");
    }

    #[test]
    fn the_panel_host_never_owns_or_destroys_the_main_window() {
        assert_eq!(PANEL_WINDOW_LABEL, crate::presence::MAIN_WINDOW);
        let source = include_str!("browser_surface.rs");
        let retire = function_body(source, "fn retire_if_empty");
        let destroyed = retire
            .find("source.destroy()")
            .expect("destroy empty window");
        let kind = retire.find("HostKind::Window").expect("only windows");
        assert!(kind < destroyed);
    }

    #[test]
    fn docking_moves_the_session_before_the_old_window_is_destroyed() {
        let source = include_str!("browser_surface.rs");
        let body = function_body(source, "pub fn dock");
        assert!(body.contains("mutable()?"));
        let moved = body.find("move_tab_ids(").expect("move tabs");
        let destroyed = body.find("source.destroy()").expect("close old window");
        assert!(moved < destroyed);
        assert!(body.contains("state.live.retain"));
        assert!(body.find("state.live.retain").unwrap() < destroyed);
    }

    #[test]
    fn detaching_reparents_before_retiring_and_restores_when_that_fails() {
        let source = include_str!("browser_surface.rs");
        let body = function_body(source, "pub fn detach_tab");
        let reparent = body.find("reparent_tab(").expect("reparent");
        let restore = body.find("session.restore").expect("restore");
        let retire = body.find("retire_if_empty").expect("retire");
        assert!(
            restore < reparent || body.find("if let Err(error) = reparent_tab").unwrap() < retire
        );
        assert!(reparent < retire);
        assert!(body.contains("session.restore"));
        assert!(!body.contains("age_verification"));
    }

    #[test]
    fn logical_points_are_rounded_before_macos_truncates_them() {
        let area = snap_logical_points(SurfaceArea {
            left: 10.6,
            top: 20.2,
            width: 30.4,
            height: 40.5,
        });
        assert_eq!(
            (area.left, area.top, area.width, area.height),
            (11.0, 20.0, 30.0, 41.0)
        );
        let exact = snap_logical_points(SurfaceArea {
            left: 10.0,
            top: 12.0,
            width: 20.0,
            height: 24.0,
        });
        assert_eq!(
            (exact.left, exact.top, exact.width, exact.height),
            (10.0, 12.0, 20.0, 24.0)
        );
        let sliver = snap_logical_points(SurfaceArea {
            left: 1.2,
            top: 1.2,
            width: 0.2,
            height: 0.2,
        });
        assert_eq!((sliver.width, sliver.height), (1.0, 1.0));
        let source = include_str!("browser_surface.rs");
        let bounds = function_body(source, "fn set_view_bounds");
        assert!(bounds.contains("child_bounds"));
        assert!(bounds.contains("area.rect()"));
        assert!(!bounds.contains("scale_factor"));
        let rect = function_body(source, "fn rect");
        assert!(rect.contains("LogicalPosition"));
        assert!(rect.contains("LogicalSize"));
        assert!(!rect.contains("scale_factor"));
        let adjust = function_body(source, "fn child_bounds");
        assert!(adjust.contains("target_os = \"macos\""));
        assert!(adjust.contains("snap_logical_points"));
    }

    #[test]
    fn resizing_the_main_window_reapplies_bounds_without_closing_pages() {
        let source = include_str!("browser_surface.rs");
        let body = function_body(source, "pub fn handle_window_event");
        let resized = body.find("WindowEvent::Resized").expect("resize");
        let scale = body.find("ScaleFactorChanged").expect("scale");
        let laid_out = body.find("layout(").expect("reapply the last rectangle");
        assert!(resized < laid_out);
        assert!(scale < laid_out);
        let destroyed = body.find("WindowEvent::Destroyed").expect("destroy");
        assert!(laid_out < destroyed);
        assert!(body[destroyed..].contains("take_host"));
        assert!(!body[destroyed..].contains("layout("));
        assert!(!body[destroyed..].contains(".close("));
    }

    #[test]
    fn moving_a_page_keeps_the_webview_and_reapplies_zoom() {
        let source = include_str!("browser_surface.rs");
        let body = function_body(source, "fn reparent_tab");
        assert!(body.contains(".reparent("));
        assert!(body.contains("set_zoom"));
        assert!(!body.contains("WebviewBuilder"));
        assert!(!body.contains(".navigate("));
        let panel_at = source.find("pub fn panel_area(").expect("panel_area");
        let panel = &source[panel_at
            ..source[panel_at..]
                .find("\npub fn new_tab_on")
                .expect("new_tab_on")
                + panel_at];
        assert!(panel.contains("layout(app)"));
        assert!(!panel.contains(".close("));
        assert!(!panel.contains("destroy"));
        let close_at = source.find("pub fn close_tab(").expect("close_tab");
        let close = &source[close_at
            ..source[close_at..]
                .find("\npub fn reorder")
                .expect("reorder")
                + close_at];
        assert!(close.contains(".close()"));
    }

    #[test]
    fn adding_a_tab_raises_an_existing_window() {
        let source = include_str!("browser_surface.rs");
        let start = source.find("pub fn new_tab(").expect("new_tab");
        let rest = &source[start..];
        let end = rest.find("\npub fn navigate_tab").expect("navigate");
        let body = &rest[..end];
        let raised = body
            .rfind("host_window(app)")
            .expect("focus the existing window");
        let focus = &body[raised..];
        assert!(focus.contains(".show()"));
        assert!(focus.contains("unminimize()"));
        assert!(focus.contains("set_focus()"));
        assert!(!body.contains("age_verification"));
    }

    #[test]
    fn rebind_account_tabs_generation_updates_live_tabs_and_prunes_closed_tabs() {
        let mut state = test_surface();
        let host = state.session.add_window();
        let url = Url::parse("https://accounts.booth.pm/library").unwrap();
        let acc_a = "test-rebind-account-a";
        let acc_b = "test-rebind-account-b";
        let initial_gen = browser::account_generation(acc_a);
        let gen_b = browser::account_generation(acc_b);

        let live_a = state
            .session
            .add_for_account(&host, &url, acc_a)
            .expect("add live_a");
        state
            .tab_generations
            .insert(live_a.clone(), (acc_a.to_string(), initial_gen));
        let closed_a = state
            .session
            .add_for_account(&host, &url, acc_a)
            .expect("add closed_a");
        state
            .tab_generations
            .insert(closed_a.clone(), (acc_a.to_string(), initial_gen));
        let live_b = state
            .session
            .add_for_account(&host, &url, acc_b)
            .expect("add live_b");
        state
            .tab_generations
            .insert(live_b.clone(), (acc_b.to_string(), gen_b));

        // Simulate a stale entry left behind for a closed tab.
        state.session.remove(&closed_a).expect("remove closed_a");
        assert!(state.tab_generations.contains_key(&closed_a));

        // Site-side user switch bumps generation and rebinds live tabs for acc_a.
        let new_gen = browser::bump_account_generation(acc_a);
        assert_ne!(new_gen, initial_gen);
        assert!(!browser::account_generation_matches(acc_a, initial_gen));
        assert!(browser::account_generation_matches(acc_a, new_gen));

        state.rebind_account_tabs_generation(acc_a, new_gen);

        assert_eq!(
            state.tab_generations.get(&live_a),
            Some(&(acc_a.to_string(), new_gen)),
            "live tab for switched account must be rebound to the new generation"
        );
        assert!(
            !state.tab_generations.contains_key(&closed_a),
            "closed tab entry must be pruned"
        );
        assert_eq!(
            state.tab_generations.get(&live_b),
            Some(&(acc_b.to_string(), gen_b)),
            "other account's live tab generation must remain unchanged"
        );

        // Removing a tab or host via Surface helpers also clears tab_generations.
        state.remove_tab(&live_a).expect("remove live_a");
        assert!(!state.tab_generations.contains_key(&live_a));
        let taken = state.take_host(&host);
        assert_eq!(taken, vec![live_b.clone()]);
        assert!(!state.tab_generations.contains_key(&live_b));
    }

    #[test]
    fn new_window_source_aborts_when_source_tab_is_missing() {
        let mut session = TabSession::new();
        let host = session.add_window();
        let url = Url::parse("https://booth.pm/ja").unwrap();
        let tab_id = session
            .add_for_account(&host, &url, "account-secondary")
            .expect("add tab");

        assert_eq!(
            new_window_source(&session, &tab_id),
            Some((Some(host.clone()), "account-secondary".to_string()))
        );
        assert_eq!(new_window_source(&session, "booth-tab-missing"), None);

        session.remove(&tab_id).expect("remove tab");
        assert_eq!(new_window_source(&session, &tab_id), None);

        let source = include_str!("browser_surface.rs");
        let mount = function_body(source, "fn mount_tab");
        assert!(mount.contains("new_window_source(&state.session, &source)"));
        assert!(
            mount.contains("new_tab_on_for_account(app, Some(&input), host, Some(&account_id))")
        );
    }
}

#[cfg(all(test, target_os = "linux"))]
#[path = "browser_surface/native_tests.rs"]
mod native_tests;
