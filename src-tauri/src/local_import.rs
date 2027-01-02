use crate::AppState;
use crate::db;
use crate::model::ImportReport;
use http::Request;
use std::collections::HashMap;
use std::io::Read;
use crate::changes::{Change, NotifyChange};
use tauri::{AppHandle, Emitter, Manager};
use tiny_http::{Header, Response, StatusCode};

/// Fixed loopback port. Vite uses 1420, and VRCVideoCacher uses 9696.
pub const LOCAL_IMPORT_PORT: u16 = 17321;
pub const AUTH_FAIL_LIMIT: u32 = 5;
pub const AUTH_LOCK_SECS: u64 = 30;
const MAX_BODY: usize = 16 * 1024 * 1024;
/// サイドパネルのライブラリの問い合わせ（ID かアバター 1 つ）の本文の上限。
const LIBRARY_BODY: usize = 4096;
/// 拡張ブリッジの進捗・結果報告の本文の上限。
const BRIDGE_REPORT_BODY: usize = 64 * 1024;
const LIBRARY_THUMB_WORKERS: usize = 4;
const LIBRARY_THUMB_QUEUE: usize = 64;
const TOKEN_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// 同梱版と手動 ZIP の manifest.json の key から決まる固定 ID。
pub const OFFICIAL_EXTENSION_ID: &str = "ljogdbanapchdibbojckfaifjceffigj";
/// ストアへのリンクと同じ公開 ID をビルド時に取り込む。
const CHROME_WEB_STORE_ID: &str = include_str!("../../src/chromeWebStoreId.txt");

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ExtensionSource {
    Manual,
    ChromeWebStore,
}

/// 公式 ID は既存の固定先と併用できる。認証はどの ID でも classify で行う。
/// ブラウザの種類や、手動版の読み込み元フォルダまでは区別できない。
fn extension_source(origin: &str) -> Option<ExtensionSource> {
    match origin.strip_prefix("chrome-extension://")? {
        OFFICIAL_EXTENSION_ID => Some(ExtensionSource::Manual),
        id if id == CHROME_WEB_STORE_ID.trim() => Some(ExtensionSource::ChromeWebStore),
        _ => None,
    }
}

fn is_official_origin(origin: &str) -> bool {
    extension_source(origin).is_some()
}

pub fn bind_addr() -> String {
    format!("127.0.0.1:{LOCAL_IMPORT_PORT}")
}

pub fn generate_token() -> String {
    let mut chars = Vec::with_capacity(8);
    let mut buf = [0u8; 8];
    getrandom::fill(&mut buf).expect("OS entropy");
    for byte in buf {
        chars.push(TOKEN_ALPHABET[(byte % 32) as usize] as char);
    }
    chars.into_iter().collect()
}

pub fn stored_token_ok(value: &str) -> bool {
    let normalized = normalize_token(value);
    normalized.len() == 8
        && normalized
            .bytes()
            .all(|byte| TOKEN_ALPHABET.contains(&byte))
}

pub fn display_token(stored: &str) -> String {
    let normalized = normalize_token(stored);
    if normalized.len() == 8 {
        format!("{}-{}", &normalized[..4], &normalized[4..])
    } else {
        normalized
    }
}

fn thumb_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
        std::sync::OnceLock::new();
    CLIENT
        .get_or_init(crate::thumb::download_client)
        .as_ref()
        .map_err(Clone::clone)
}

pub fn start_receiver(app: AppHandle) -> Result<(), String> {
    let listener = bind_receiver()?;
    let requests = receiver_queue(app)?;
    std::thread::Builder::new()
        .name("vrclibman-http".into())
        .spawn(move || http::serve(listener, requests))
        .map_err(|err| {
            format!("拡張機能との接続を開始できません。アプリを再起動してください: {err}")
        })?;
    Ok(())
}

fn bind_receiver() -> Result<std::net::TcpListener, String> {
    std::net::TcpListener::bind(bind_addr()).map_err(|err| {
        if err.kind() == std::io::ErrorKind::AddrInUse {
            "接続用のポートが使用中です。トレイにある別の本体も終了し、使う本体だけを起動してください。".to_string()
        } else {
            format!("拡張機能との接続を開始できません。アプリを再起動してください（{err}）")
        }
    })
}

#[cfg(feature = "uno-host")]
pub(crate) type DesktopReceiver =
    libmanor_host::receiver::Receivers<std::sync::mpsc::Sender<Request>>;

#[cfg(feature = "uno-host")]
pub(crate) fn start_desktop_receiver(app: &AppHandle) -> Result<(), String> {
    app.state::<DesktopReceiver>().start(
        || {
            // An isolated debug host must not compete with the installed app.
            if cfg!(debug_assertions) && std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some() {
                std::net::TcpListener::bind("127.0.0.1:0")
                    .map_err(|_| "試験用の受信を開始できません。".into())
            } else {
                bind_receiver()
            }
        },
        || receiver_queue(app.clone()),
        |listener, requests, signal| {
            http::serve_until(listener, requests, || signal.try_recv().is_ok())
        },
    )
}

fn receiver_queue(app: AppHandle) -> Result<std::sync::mpsc::Sender<Request>, String> {
    let (request_tx, request_rx) = std::sync::mpsc::channel::<Request>();
    let requeue_tx = request_tx.clone();
    let (thumb_tx, thumb_rx) = std::sync::mpsc::sync_channel::<Request>(LIBRARY_THUMB_QUEUE);
    let thumb_rx = std::sync::Arc::new(std::sync::Mutex::new(thumb_rx));
    for _ in 0..LIBRARY_THUMB_WORKERS {
        let app = app.clone();
        let thumb_rx = thumb_rx.clone();
        std::thread::Builder::new()
            .name("vrclibman-ext-thumb".into())
            .spawn(move || {
                loop {
                    let received = {
                        let Ok(guard) = thumb_rx.lock() else {
                            break;
                        };
                        guard.recv()
                    };
                    let Ok(mut request) = received else {
                        break;
                    };
                    #[cfg(feature = "uno-host")]
                    if !crate::uno_host::allows_request(&app, "/library/thumb") {
                        let _ = request.respond(mcp_error(403, "この連携はオフです"));
                        continue;
                    }
                    let response = respond(&app, &mut request);
                    let _ = request.respond(response);
                }
            })
            .map_err(|err| {
                format!("拡張機能との接続を開始できません。アプリを再起動してください: {err}")
            })?;
    }
    std::thread::Builder::new()
        .name("vrclibman-import".into())
        .spawn(move || {
            for mut request in request_rx {
                if crate::edition::restricted(&app) {
                    discard_body(&mut request);
                    let _ = request.respond(mcp_error(503, "配布版を確認してください"));
                    continue;
                }
                #[cfg(feature = "uno-host")]
                if !crate::uno_host::allows_request(
                    &app,
                    request.url().split('?').next().unwrap_or(""),
                ) {
                    discard_body(&mut request);
                    let _ = request.respond(mcp_error(403, "この連携はオフです"));
                    continue;
                }
                if request.method().as_str().eq_ignore_ascii_case("POST")
                    && request.url().split('?').next() == Some("/library/thumb")
                {
                    if let Err(
                        std::sync::mpsc::TrySendError::Full(mut request)
                        | std::sync::mpsc::TrySendError::Disconnected(mut request),
                    ) = thumb_tx.try_send(request)
                    {
                        let origin = header(&request, "Origin").map(str::to_string);
                        discard_body(&mut request);
                        let _ = request.respond(cors_json(
                            origin.as_deref(),
                            503,
                            r#"{"error":"サムネイルの読み込みが混み合っています"}"#.into(),
                        ));
                    }
                    continue;
                }
                // 待ち時間の長い操作（AI エージェントのダウンロード・Unity へのインポート、Unity の
                // エディタ拡張の問い合わせ）は、別のスレッドで答える。拡張の受信を止めないため。
                // それぞれ同時に 1 件だけで、2 件目はすぐ断る。「処理中」の枠は、ヘッダーだけで
                // 認証を通った要求にだけ取らせる（認証前の要求で正しい相手を 409 にさせないため）。
                let path = request.url().split('?').next().unwrap_or("").to_string();
                // 受信口が本物かの確かめ（コードを使わない）。「処理中」の枠も締め出しも使わない。
                if let Some(surface) = hello_surface(&path) {
                    serve_hello(&app, request, surface);
                    continue;
                }
                // 拡張ブリッジのロングポーリングは最大 20 秒待つため、認証を通った要求だけを
                // 専用スレッドへ渡してメインの受信口を止めない。
                if request.method().as_str().eq_ignore_ascii_case("POST")
                    && path == "/extension/bridge/poll"
                {
                    serve_bridge_poll(&app, request);
                    continue;
                }
                if let Some(slot) = busy_slot(&path) {
                    let authorized = match authorize_agent(&app, &request, &path) {
                        Ok(authorized) => authorized,
                        Err(response) => {
                            discard_body(&mut request);
                            let _ = request.respond(response);
                            continue;
                        }
                    };
                    if slot.flag.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        discard_body(&mut request);
                        let _ = request.respond(mcp_error(409, slot.message));
                        continue;
                    }
                    let app = app.clone();
                    let flag = slot.flag;
                    let spawned =
                        std::thread::Builder::new()
                            .name(slot.thread.into())
                            .spawn(move || {
                                let response = serve_agent(&app, &mut request, authorized);
                                let _ = request.respond(response);
                                flag.store(false, std::sync::atomic::Ordering::SeqCst);
                            });
                    if spawned.is_err() {
                        flag.store(false, std::sync::atomic::Ordering::SeqCst);
                    }
                    continue;
                }
                // 認証を通る相手の本文がまだ届いていなければ、別のスレッドで読み切ってから列に戻す。
                // 本文の遅い（途中で止まった）要求に、ほかの要求を待たせないため。
                if !request.body_ready()
                    && let Some(limit) = prefetch_limit(&app, &request, &path)
                {
                    prefetch_off_thread(request, limit, &requeue_tx);
                    continue;
                }
                let response = respond(&app, &mut request);
                let _ = request.respond(response);
            }
        })
        .map_err(|err| {
            format!("拡張機能との接続を開始できません。アプリを再起動してください: {err}")
        })?;
    Ok(request_tx)
}

/// 本文を受け口のスレッドの外で先に読むか。読むなら上限を返す。
///
/// ヘッダーだけで認証を通る相手に限る（認証前の相手の本文は読まない。`discard_body`）。拡張は
/// `respond` と同じ締め出しの状態で `classify` を通すので、締め出し中はペアリングコードを確かめず、
/// 先に読むかどうかの違いからコードの当たり外れは分からない（締め出し中でなければ、外れたコードは
/// このあとすぐ `respond` で 401 になり数えられる）。締め出しの記録はしない。
/// `/unity/` は「処理中」の枠で別のスレッドが答えるので、ここでは扱わない。
fn prefetch_limit(app: &AppHandle, request: &Request, path: &str) -> Option<usize> {
    // 宣言された長さが上限を超える本文は、どの受け口も読まずに 413 を返すので先に読まない。
    trusted_body_limit(app, request, path)
        .filter(|limit| !declared_length(request).is_some_and(|length| length > *limit))
}

fn trusted_body_limit(app: &AppHandle, request: &Request, path: &str) -> Option<usize> {
    let method = request.method().as_str();
    let origin = header(request, "Origin");
    let authorization = header(request, "Authorization");
    if path.starts_with("/mcp/") {
        let (enabled, expected) = agent_access(app, false)?;
        crate::mcp_api::gate(
            method,
            request.url(),
            origin,
            authorization,
            enabled,
            &expected,
            false,
        )
        .ok()?;
        return Some(crate::mcp_api::BODY_LIMIT);
    }
    if path.starts_with("/unity/") || !origin.is_some_and(is_extension_origin) {
        return None;
    }
    let state = app.state::<AppState>();
    let (token, key, pinned) = {
        let connection = state.db.lock().ok()?;
        (
            db::extension_token(&connection).ok()?,
            db::extension_key(&connection).ok()?,
            db::extension_origin(&connection).ok()?,
        )
    };
    let origin_key = origin.unwrap_or_default();
    let now = now_ms();
    let locked = state
        .import_guard
        .lock()
        .map(|mut guard| {
            guard.is_locked(origin_key, now) || guard.extension_failures_exhausted(now)
        })
        .unwrap_or(false);
    let gate = classify(
        RequestView {
            method,
            path,
            origin,
            authorization,
        },
        Access {
            token: &token,
            key: key.as_deref(),
            pinned: pinned.as_deref(),
            locked,
        },
    );
    match gate {
        Gate::Reject { .. } | Gate::Preflight => None,
        Gate::Library(_) | Gate::BridgePoll => Some(LIBRARY_BODY),
        Gate::BridgeReport => Some(BRIDGE_REPORT_BODY),
        _ => Some(MAX_BODY),
    }
}

/// 本文を別のスレッドで先に読み（`http::Request::prefetch_body`）、読み終えた要求を受け口の列へ戻す。
fn prefetch_off_thread(
    mut request: Request,
    limit: usize,
    requeue: &std::sync::mpsc::Sender<Request>,
) {
    let requeue = requeue.clone();
    // スレッドを作れなければ要求は捨てられ、500 を返す。
    let _ = std::thread::Builder::new()
        .name("vrclibman-body".into())
        .spawn(move || {
            request.prefetch_body(limit);
            let _ = requeue.send(request);
        });
}

fn respond(app: &AppHandle, request: &mut Request) -> Response<std::io::Cursor<Vec<u8>>> {
    let method = request.method().as_str().to_string();
    let path = request.url().to_string();
    let origin = header(request, "Origin").map(str::to_string);
    let authorization = header(request, "Authorization").map(str::to_string);
    let content_length = declared_length(request);
    let view = RequestView {
        method: &method,
        path: &path,
        origin: origin.as_deref(),
        authorization: authorization.as_deref(),
    };
    // AI エージェント連携（`VRCLibMan --mcp`）と Unity のエディタ拡張（docs/unity-projects.md の段階 4）。
    // 拡張とは別の認証で、Origin の無い要求だけを受ける。
    let bare_path = path.split('?').next().unwrap_or("");
    if bare_path.starts_with("/mcp/") || bare_path.starts_with("/unity/") {
        return match authorize_agent(app, request, bare_path) {
            Ok(authorized) => serve_agent(app, request, authorized),
            Err(response) => {
                discard_body(request);
                response
            }
        };
    }
    if !view.origin.is_some_and(is_extension_origin) {
        discard_body(request);
        return response_for(
            origin.as_deref(),
            Gate::reject(403, "ブラウザの拡張機能から接続してください"),
            None,
        );
    }
    if view.method.eq_ignore_ascii_case("OPTIONS") {
        discard_body(request);
        return response_for(origin.as_deref(), Gate::Preflight, None);
    }
    let state = app.state::<AppState>();
    let (expected, pinned, key) = match state.db.lock() {
        Ok(connection) => match (
            db::extension_token(&connection),
            db::extension_origin(&connection),
            db::extension_key(&connection),
        ) {
            (Ok(token), Ok(pinned), Ok(key)) => (token, pinned, key),
            (Err(err), _, _) | (_, Err(err), _) | (_, _, Err(err)) => {
                discard_body(request);
                return response_for(
                    origin.as_deref(),
                    Gate::Reject {
                        status: 500,
                        message: "",
                        message_owned: Some(err),
                    },
                    None,
                );
            }
        },
        Err(_) => {
            discard_body(request);
            return response_for(
                origin.as_deref(),
                Gate::reject(500, "データベースをロックできません"),
                None,
            );
        }
    };
    let origin_key = origin.clone().unwrap_or_default();
    let now = now_ms();
    // ペアリングコードは 40 ビットしかないので、Origin ごとの締め出しに加えて、Origin を替えながらの
    // 総当たりにも全体の失敗回数で上限をかける。締め出し中はコードを確かめない（当たり外れを漏らさない）。
    // 128 ビットの接続鍵は締め出し中も確かめる（`classify`）。
    let locked = state
        .import_guard
        .lock()
        .map(|mut guard| {
            guard.is_locked(&origin_key, now) || guard.extension_failures_exhausted(now)
        })
        .unwrap_or(false);
    let gate = classify(
        view,
        Access {
            token: &expected,
            key: key.as_deref(),
            pinned: pinned.as_deref(),
            locked,
        },
    );
    if matches!(gate, Gate::Reject { status: 401, .. })
        && let Ok(mut guard) = state.import_guard.lock()
    {
        guard.record_failure(&origin_key, now);
        guard.record_extension_failure(now);
    }
    if matches!(
        gate,
        Gate::Health
            | Gate::Import
            | Gate::KnownIds
            | Gate::ProductStatus
            | Gate::DownloadFinished
            | Gate::RouteRead
            | Gate::RouteWrite
            | Gate::Purchases(_)
            | Gate::Library(_)
            | Gate::Pair
            | Gate::BridgePoll
            | Gate::BridgeReport
    ) {
        if let Ok(mut guard) = state.import_guard.lock() {
            guard.record_success(&origin_key);
        }
        if let Ok(connection) = state.db.lock() {
            record_authenticated_extension(
                &connection,
                &origin_key,
                header(request, "X-VRCLibMan-Extension-Version"),
            );
        }
    }
    if matches!(gate, Gate::Pair) {
        discard_body(request);
        // 拡張はこの鍵を Bearer にして、以後ペアリングコードを送らない。鍵は記録にも画面にも出さない。
        let key = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())
            .and_then(|connection| db::extension_key_or_create(&connection));
        return match key {
            Ok(key) => cors_json(
                origin.as_deref(),
                200,
                serde_json::json!({ "key": key }).to_string(),
            ),
            Err(err) => response_for(
                origin.as_deref(),
                Gate::Reject {
                    status: 500,
                    message: "",
                    message_owned: Some(err),
                },
                None,
            ),
        };
    }
    if matches!(gate, Gate::Health) {
        discard_body(request);
        // 手動版だけに展開済みの版を通知する。ストアの公開時期は本体と異なる。
        let latest = if extension_source(&origin_key) == Some(ExtensionSource::Manual) {
            crate::extension_package::installed_version(app)
        } else {
            None
        };
        return cors_json(
            origin.as_deref(),
            200,
            serde_json::json!({ "ok": true, "extension": latest }).to_string(),
        );
    }
    if matches!(gate, Gate::KnownIds) {
        discard_body(request);
        let (ids, files) = {
            let connection = match state.db.lock() {
                Ok(connection) => connection,
                Err(_) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(500, "データベースをロックできません"),
                        None,
                    );
                }
            };
            match db::extension_known_booth_ids(&connection).and_then(|ids| {
                let files = db::extension_known_files_map(&connection, &ids)?;
                Ok((ids, files))
            }) {
                Ok(result) => result,
                Err(err) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::Reject {
                            status: 500,
                            message: "",
                            message_owned: Some(err),
                        },
                        None,
                    );
                }
            }
        };
        let body = serde_json::json!({ "ids": ids, "files": files }).to_string();
        return cors_json(origin.as_deref(), 200, body);
    }
    if matches!(gate, Gate::RouteRead) {
        discard_body(request);
        let enabled = {
            let connection = match state.db.lock() {
                Ok(connection) => connection,
                Err(_) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(500, "データベースをロックできません"),
                        None,
                    );
                }
            };
            match db::settings(&connection) {
                Ok(settings) => settings.route_downloads,
                Err(err) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::Reject {
                            status: 500,
                            message: "",
                            message_owned: Some(err),
                        },
                        None,
                    );
                }
            }
        };
        let route_rev = state.extension_bridge.route_rev();
        return cors_json(
            origin.as_deref(),
            200,
            serde_json::json!({ "enabled": enabled, "routeRev": route_rev, "instanceId": state.extension_bridge.instance_id }).to_string(),
        );
    }
    if let Gate::Library(route) = &gate {
        let route = *route;
        let text = if route.reads_body() {
            // 指定は ID かアバターだけなので、小さい本文しか受けない。
            if content_length.is_some_and(|length| length > LIBRARY_BODY) {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(413, "JSONが大きすぎます"),
                    None,
                );
            }
            match read_limited(request.as_reader(), LIBRARY_BODY).map(String::from_utf8) {
                Ok(Ok(text)) => text,
                Ok(Err(_)) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(400, "JSONを読めません"),
                        None,
                    );
                }
                Err(()) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(413, "JSONが大きすぎます"),
                        None,
                    );
                }
            }
        } else {
            discard_body(request);
            String::new()
        };
        use crate::extension_library::{Reply, Route};
        // サムネイルは保存済みなら DB ロックを取らず、未保存の取得時も外部通信中はロックを離す。
        let reply = if route == Route::Thumb {
            Ok(crate::extension_library::thumbnail_with_fetch(
                &state.db,
                &state.thumbs_dir,
                &text,
                |url| {
                    let client = thumb_client()?;
                    tauri::async_runtime::block_on(crate::thumb::fetch_card_image(client, url))
                },
            ))
        } else {
            state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())
                .and_then(|connection| crate::extension_library::handle(&connection, route, &text))
        };
        return match reply {
            Ok(Reply::Json { status, body }) => cors_json(origin.as_deref(), status, body),
            Ok(Reply::Image {
                content_type,
                bytes,
            }) => {
                let mut response = Response::from_data(bytes);
                for (name, value) in [
                    ("Content-Type", content_type),
                    ("X-Content-Type-Options", "nosniff"),
                ] {
                    if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
                        response = response.with_header(header);
                    }
                }
                match origin
                    .as_deref()
                    .filter(|origin| is_extension_origin(origin))
                {
                    Some(origin) => add_cors(response, origin),
                    None => response,
                }
            }
            Ok(Reply::Open { route }) => {
                // 行き先は画面が受け取りに来る。常駐中で窓が無いときも、作り直した画面が読める。
                if let Ok(mut pending) = state.extension_route.lock() {
                    *pending = Some(route);
                }
                let _ = app.emit_to("main", "extension-open-product", ());
                crate::presence::show_main_later(app);
                cors_json(origin.as_deref(), 200, r#"{"ok":true}"#.into())
            }
            Ok(Reply::RevealFile { path }) => {
                match tauri_plugin_opener::reveal_item_in_dir(&path) {
                    Ok(()) => cors_json(origin.as_deref(), 200, r#"{"ok":true}"#.into()),
                    Err(_) => cors_json(
                        origin.as_deref(),
                        500,
                        r#"{"error":"保存先のフォルダを開けませんでした"}"#.into(),
                    ),
                }
            }
            Ok(Reply::UnityOpenFile { path, booth_id }) => {
                if let Ok(mut pending) = state.extension_unity_open.lock() {
                    *pending = Some(crate::extension_bridge::ExtensionUnityOpen { path, booth_id });
                }
                let _ = app.emit_to("main", "extension-unity-open", ());
                crate::presence::show_main_later(app);
                cors_json(origin.as_deref(), 200, r#"{"ok":true}"#.into())
            }
            Err(error) => cors_json(
                origin.as_deref(),
                500,
                serde_json::json!({ "error": error }).to_string(),
            ),
        };
    }
    if let Gate::Purchases(route) = &gate {
        let route = *route;
        let text = if route.reads_body() {
            if content_length.is_some_and(|length| length > MAX_BODY) {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(413, "JSONが大きすぎます"),
                    None,
                );
            }
            match read_limited(request.as_reader(), MAX_BODY).map(String::from_utf8) {
                Ok(Ok(text)) => text,
                Ok(Err(_)) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(400, "JSONを読めません"),
                        None,
                    );
                }
                Err(()) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(413, "JSONが大きすぎます"),
                        None,
                    );
                }
            }
        } else {
            discard_body(request);
            String::new()
        };
        let outcome = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())
            .and_then(|mut connection| {
                crate::extension_purchases::handle(&mut connection, route, &text)
            });
        return match outcome {
            Ok(outcome) => {
                if outcome.purchases_changed {
                    app.notify_change(Change::Purchases);
                    state.extension_bridge.notify_purchases_changed();
                }
                if outcome.library_changed {
                    app.notify_change(Change::Library);
                    state.extension_bridge.notify_library_changed();
                }
                if outcome.prompt {
                    let _ = app.emit_to("main", "browser-auto-pending", ());
                    crate::arrival_notice::ask_to_classify(app);
                }
                cors_json(origin.as_deref(), outcome.status, outcome.body)
            }
            Err(error) => cors_json(
                origin.as_deref(),
                500,
                serde_json::json!({ "error": error }).to_string(),
            ),
        };
    }
    if matches!(gate, Gate::BridgePoll) {
        if content_length.is_some_and(|length| length > LIBRARY_BODY) {
            return response_for(
                origin.as_deref(),
                Gate::reject(413, "JSONが大きすぎます"),
                None,
            );
        }
        let body = match read_limited(request.as_reader(), LIBRARY_BODY).map(String::from_utf8) {
            Ok(Ok(text)) => text,
            Ok(Err(_)) => {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(400, "JSONを読めません"),
                    None,
                );
            }
            Err(()) => {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(413, "JSONが大きすぎます"),
                    None,
                );
            }
        };
        let poll_req = if body.trim().is_empty() {
            crate::extension_bridge::PollRequest::default()
        } else {
            match serde_json::from_str::<crate::extension_bridge::PollRequest>(&body) {
                Ok(parsed) => parsed,
                Err(_) => {
                    return cors_json(
                        origin.as_deref(),
                        400,
                        r#"{"error":"問い合わせを読めません"}"#.into(),
                    );
                }
            }
        };
        let reply = state.extension_bridge.poll(Some(app), poll_req, || {
            state
                .db
                .lock()
                .ok()
                .and_then(|c| db::settings(&c).ok())
                .map(|s| s.route_downloads)
                .unwrap_or(false)
        });
        return cors_json(origin.as_deref(), 200, reply.to_string());
    }
    if matches!(gate, Gate::BridgeReport) {
        if content_length.is_some_and(|length| length > BRIDGE_REPORT_BODY) {
            return response_for(
                origin.as_deref(),
                Gate::reject(413, "JSONが大きすぎます"),
                None,
            );
        }
        let body =
            match read_limited(request.as_reader(), BRIDGE_REPORT_BODY).map(String::from_utf8) {
                Ok(Ok(text)) => text,
                Ok(Err(_)) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(400, "JSONを読めません"),
                        None,
                    );
                }
                Err(()) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(413, "JSONが大きすぎます"),
                        None,
                    );
                }
            };
        let report = match serde_json::from_str::<crate::extension_bridge::ReportRequest>(&body) {
            Ok(parsed) => parsed,
            Err(_) => {
                return cors_json(
                    origin.as_deref(),
                    400,
                    r#"{"error":"報告の内容を読めません"}"#.into(),
                );
            }
        };
        return match state.extension_bridge.report(report) {
            Ok(()) => cors_json(origin.as_deref(), 200, r#"{"ok":true}"#.into()),
            Err(err) => cors_json(
                origin.as_deref(),
                400,
                serde_json::json!({ "error": err }).to_string(),
            ),
        };
    }
    if !matches!(
        gate,
        Gate::Import | Gate::DownloadFinished | Gate::RouteWrite | Gate::ProductStatus
    ) {
        discard_body(request);
        return response_for(origin.as_deref(), gate, None);
    }
    if content_length.is_some_and(|length| length > MAX_BODY) {
        return response_for(
            origin.as_deref(),
            Gate::reject(413, "JSONが大きすぎます"),
            None,
        );
    }
    let body = match read_limited(request.as_reader(), MAX_BODY) {
        Ok(body) => body,
        Err(()) => {
            return response_for(
                origin.as_deref(),
                Gate::reject(413, "JSONが大きすぎます"),
                None,
            );
        }
    };
    let text = match String::from_utf8(body) {
        Ok(text) => text,
        Err(_) => {
            return response_for(
                origin.as_deref(),
                Gate::reject(400, "JSONを読めません"),
                None,
            );
        }
    };
    if matches!(gate, Gate::ProductStatus) {
        let query = match serde_json::from_str::<crate::extension_status::Query>(&text) {
            Ok(query) => query,
            Err(_) => {
                return cors_json(
                    origin.as_deref(),
                    400,
                    r#"{"error":"商品IDを読めません"}"#.into(),
                );
            }
        };
        let result = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())
            .and_then(|connection| crate::extension_status::query(&connection, query));
        return match result {
            Ok(products) => cors_json(
                origin.as_deref(),
                200,
                serde_json::json!({"products":products}).to_string(),
            ),
            Err(error) => cors_json(
                origin.as_deref(),
                400,
                serde_json::json!({"error":error}).to_string(),
            ),
        };
    }
    if matches!(gate, Gate::RouteWrite) {
        let enabled = match serde_json::from_str::<RouteUpdate>(&text) {
            Ok(update) => update.enabled,
            Err(_) => {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(400, "設定を読めません"),
                    None,
                );
            }
        };
        let saved = {
            let connection = match state.db.lock() {
                Ok(connection) => connection,
                Err(_) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(500, "データベースをロックできません"),
                        None,
                    );
                }
            };
            match save_route_downloads(&connection, enabled) {
                Ok(()) => enabled,
                Err(err) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::Reject {
                            status: 400,
                            message: "",
                            message_owned: Some(err),
                        },
                        None,
                    );
                }
            }
        };
        let route_rev = state.extension_bridge.notify_route_changed();
        return cors_json(
            origin.as_deref(),
            200,
            serde_json::json!({ "enabled": saved, "routeRev": route_rev, "instanceId": state.extension_bridge.instance_id }).to_string(),
        );
    }
    if matches!(gate, Gate::DownloadFinished) {
        // Durable receipt makes a lost HTTP response safe to retry after the file moved.
        let notification_id = match serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v.get("notificationId").cloned())
        {
            None => None,
            Some(serde_json::Value::String(id))
                if !id.is_empty()
                    && id.len() <= 64
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') =>
            {
                Some(id)
            }
            _ => {
                return cors_json(
                    origin.as_deref(),
                    400,
                    r#"{"error":"通知IDを読めません"}"#.into(),
                );
            }
        };
        if let Some(id) = notification_id.as_deref() {
            let receipt = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())
                .and_then(|c| delivery_received(&c, id));
            match receipt {
                Ok(true) => return cors_json(origin.as_deref(), 200, r#"{"ok":true}"#.into()),
                Ok(false) => {}
                Err(error) => {
                    return cors_json(
                        origin.as_deref(),
                        500,
                        serde_json::json!({"error":error}).to_string(),
                    );
                }
            }
        }
        let notice = match serde_json::from_str::<crate::model::DownloadFinished>(&text) {
            Ok(notice) => notice,
            Err(_) => {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(400, "ダウンロードの通知を読めません"),
                    None,
                );
            }
        };
        let downloadable_id = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v.get("downloadableId").cloned());
        let downloadable_id = match downloadable_id {
            None => None,
            Some(serde_json::Value::String(id))
                if (4..=12).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) =>
            {
                Some(id)
            }
            _ => {
                return cors_json(
                    origin.as_deref(),
                    400,
                    r#"{"error":"ファイルIDを読めません"}"#.into(),
                );
            }
        };
        let bridge_command_id = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|value| {
                value
                    .get("bridgeCommandId")
                    .and_then(|v| v.as_str())
                    .filter(|id| !id.is_empty() && id.len() <= 64)
                    .map(str::to_string)
            });
        let started_at = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|value| {
                value
                    .get("startedAt")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            });
        let recovered = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())
            .and_then(|connection| {
                crate::extension_delivery::recovered(&connection, &notice, started_at.as_deref())
            });
        let recovered = match recovered {
            Ok(path) => path,
            Err(error) => {
                return cors_json(
                    origin.as_deref(),
                    500,
                    serde_json::json!({"error":error}).to_string(),
                );
            }
        };
        let plan = {
            let mut connection = match state.db.lock() {
                Ok(connection) => connection,
                Err(_) => {
                    return response_for(
                        origin.as_deref(),
                        Gate::reject(500, "データベースをロックできません"),
                        None,
                    );
                }
            };
            let prepared = if recovered.is_some() {
                Ok(db::DownloadPlan {
                    source: notice.path.clone().into(),
                    library: None,
                    booth_id: notice.booth_id.clone(),
                    variation: crate::library_files::clean_variation(&notice.variation)
                        .unwrap_or_default(),
                })
            } else {
                db::prepare_download(&mut connection, &notice)
            };
            match prepared {
                Ok(plan) => plan,
                Err(err) => {
                    if let Some(cmd_id) = bridge_command_id.as_deref() {
                        state
                            .extension_bridge
                            .complete_download(cmd_id, Err(err.clone()));
                    }
                    return response_for(
                        origin.as_deref(),
                        Gate::Reject {
                            status: 400,
                            message: "",
                            message_owned: Some(err),
                        },
                        None,
                    );
                }
            }
        };
        if let Some(id) = downloadable_id.as_deref() {
            let resolved = state.db.lock().ok().and_then(|connection| {
                db::resolve_download_filename_for_id(
                    &connection,
                    &plan.booth_id,
                    &plan.variation,
                    id,
                )
                .ok()
                .flatten()
            });
            if resolved.is_none() {
                let err = "どのファイルか確かめられません。ページを再読み込みしてください";
                if let Some(cmd_id) = bridge_command_id.as_deref() {
                    state
                        .extension_bridge
                        .complete_download(cmd_id, Err(err.to_string()));
                }
                return cors_json(
                    origin.as_deref(),
                    400,
                    serde_json::json!({ "error": err }).to_string(),
                );
            }
        }
        let placed_result = if let Some(path) = recovered {
            Ok(path)
        } else {
            crate::library_files::place_into_library(
                &plan.source,
                plan.library.as_deref(),
                &plan.booth_id,
            )
        };
        let placed = match placed_result {
            Ok(path) => path,
            Err(err) => {
                if let Some(cmd_id) = bridge_command_id.as_deref() {
                    state
                        .extension_bridge
                        .complete_download(cmd_id, Err(err.clone()));
                }
                return response_for(
                    origin.as_deref(),
                    Gate::Reject {
                        status: 400,
                        message: "",
                        message_owned: Some(err),
                    },
                    None,
                );
            }
        };
        let recorded = (|| -> Result<(), String> {
            let mut connection = state
                .db
                .lock()
                .map_err(|_| "データベースをロックできません".to_string())?;
            let transaction = connection
                .transaction()
                .map_err(|_| "ダウンロードを記録できません".to_string())?;
            db::record_extension_download(
                &transaction,
                &plan.booth_id,
                &plan.variation,
                &placed,
                notice.size,
                downloadable_id.as_deref(),
            )?;
            if let Some(id) = notification_id.as_deref() {
                record_delivery(&transaction, id)?;
            }
            transaction
                .commit()
                .map_err(|_| "ダウンロードを記録できません".to_string())
        })();
        return match recorded {
            Ok(()) => {
                if let Some(cmd_id) = bridge_command_id.as_deref() {
                    state
                        .extension_bridge
                        .complete_download(cmd_id, Ok(placed.display().to_string()));
                }
                app.notify_change(Change::Library);
                state.extension_bridge.notify_library_changed();
                crate::unity_index_jobs::wake(app);
                crate::arrival_notice::file_added(app, &plan.booth_id);
                cors_json(
                    origin.as_deref(),
                    200,
                    // 拡張への応答には手元のパスを含めない（拡張はこの応答の中身を使わない）。
                    serde_json::json!({
                        "ok": true,
                        "boothId": plan.booth_id,
                    })
                    .to_string(),
                )
            }
            Err(err) => {
                if let Some(cmd_id) = bridge_command_id.as_deref() {
                    state
                        .extension_bridge
                        .complete_download(cmd_id, Err(err.clone()));
                }
                response_for(
                    origin.as_deref(),
                    Gate::Reject {
                        status: 500,
                        message: "",
                        message_owned: Some(err),
                    },
                    None,
                )
            }
        };
    }
    let (imported, detail_ids, scan_folder) = {
        let mut connection = match state.db.lock() {
            Ok(connection) => connection,
            Err(_) => {
                return response_for(
                    origin.as_deref(),
                    Gate::reject(500, "データベースをロックできません"),
                    None,
                );
            }
        };
        let complete = request.url().split('?').next() != Some("/import-download")
            && complete_library_export(&text);
        let imported = if request.url().split('?').next() == Some("/import-download") {
            db::extension_import_product(&mut connection, &text)
        } else {
            // 拡張がライブラリ・ギフト・無料ダウンロードを最後まで読めたときだけ、
            // 拡張側の現行ファイル集合と更新比較に使う（内蔵ブラウザ枠の所有記録は置換しない）。
            db::import_export_json_for_origin(
                &mut connection,
                &text,
                complete,
                db::ImportOrigin::Extension,
            )
        };
        let mut detail_ids = Vec::new();
        let mut scan_folder = None;
        if let Ok(ref report) = imported {
            let _ = crate::integration::record_import(&connection, "extension", report);
            if complete && report.inserted + report.updated + report.unchanged > 0 {
                let _ = crate::integration::mark_library_complete(&connection);
                // アプリ起点の全取得（extension_bridge が実行中）では commands::import_booth_library
                // 側で 1 回だけスキャンするため、ここでは拡張単体実行時のみスキャンを予約する。
                if !state.extension_bridge.library_walk_running()
                    && let Ok(saved) = db::settings(&connection)
                {
                    let trimmed = saved.library_folder.trim();
                    if !trimmed.is_empty() && std::path::Path::new(trimmed).is_dir() {
                        scan_folder = Some(trimmed.to_string());
                    }
                }
            } else if partial_library_export(&text) && report.inserted + report.updated > 0 {
                // 拡張が途中までしか読めなかった一覧を取り込んだ。次の新着確認が
                // ここで入った商品で止まらないよう、次はすべて取り込むように戻す。
                let _ = crate::integration::clear_library_complete(&connection);
            }
            if request.url().split('?').next() != Some("/import-download")
                && report.inserted + report.updated > 0
            {
                let imported_ids = imported_booth_ids(&text);
                if !imported_ids.is_empty()
                    && let Ok(needing) = db::products_needing_booth_detail(&connection)
                {
                    detail_ids = needing
                        .into_iter()
                        .filter(|id| imported_ids.contains(id))
                        .collect();
                }
            }
        }
        (imported, detail_ids, scan_folder)
    };
    match imported {
        Ok(report) => {
            app.notify_change(Change::Library);
            state.extension_bridge.notify_library_changed();
            let download = request.url().split('?').next() == Some("/import-download");
            // 拡張から受け取った商品は、公開情報が未取得なら補完したうえで未分類を分類する。
            // ダウンロードから届いた 1 件は「取得した商品の分類」で本人が決めるので、ここでは分類しない。
            if !download && report.inserted + report.updated > 0 {
                if detail_ids.is_empty() {
                    crate::auto_classify::request(app);
                } else {
                    crate::browser::fill_page_details_later(app, detail_ids, true);
                }
                crate::arrival_notice::products_received(app, report.inserted, report.updated);
            }
            if let Some(folder) = scan_folder {
                let app_for_scan = app.clone();
                tauri::async_runtime::spawn(async move {
                    if crate::commands::run_library_scan(&app_for_scan, &folder)
                        .await
                        .is_ok()
                    {
                        app_for_scan.notify_change(Change::Library);
                        app_for_scan
                            .state::<AppState>()
                            .extension_bridge
                            .notify_library_changed();
                    }
                });
            }
            if download {
                let _ = app.emit_to("main", "browser-auto-pending", ());
                if let Ok(product) = serde_json::from_str::<serde_json::Value>(&text)
                    && let Some(id) = product.get("boothId").and_then(|v| v.as_str())
                {
                    let _ = app.emit_to("main", "extension-import-prompt", id);
                }
                crate::arrival_notice::ask_to_classify(app);
            }
            response_for(origin.as_deref(), Gate::Import, Some(report))
        }
        Err(err) => response_for(
            origin.as_deref(),
            Gate::Reject {
                status: 400,
                message_owned: Some(err),
                message: "",
            },
            None,
        ),
    }
}

fn imported_booth_ids(text: &str) -> std::collections::HashSet<String> {
    let mut ids = std::collections::HashSet::new();
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return ids;
    };
    let collect_one = |item: &serde_json::Value, out: &mut std::collections::HashSet<String>| {
        let raw = match item.get("boothId") {
            Some(serde_json::Value::String(id)) => Some(id.trim().to_string()),
            Some(serde_json::Value::Number(n)) => n.as_u64().map(|v| v.to_string()),
            _ => None,
        };
        if let Some(id) = raw
            && crate::library_files::valid_booth_id(&id)
        {
            out.insert(id);
        }
    };
    if let Some(products) = value.get("products").and_then(|v| v.as_array()) {
        for item in products {
            collect_one(item, &mut ids);
        }
    } else {
        collect_one(&value, &mut ids);
    }
    ids
}

/// 拡張ブリッジのロングポーリングを認証通過後だけ専用スレッドで処理する。
/// 未認証の要求ではスレッドを作らず、その場で `respond`（締め出し記録込み）で返す。
fn serve_bridge_poll(app: &AppHandle, mut request: Request) {
    if trusted_body_limit(app, &request, "/extension/bridge/poll").is_none() {
        let response = respond(app, &mut request);
        let _ = request.respond(response);
        return;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new()
        .name("vrclibman-ext-poll".into())
        .spawn(move || {
            let response = respond(&app, &mut request);
            let _ = request.respond(response);
        });
    if spawned.is_err() {
        // スレッド生成失敗時は Drop で 500 が返る。
    }
}

fn complete_library_export(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text).is_ok_and(|value| {
        value.get("complete") == Some(&serde_json::Value::Bool(true))
            && value.get("source").and_then(|source| source.as_str()) == Some("library")
    })
}

/// 拡張のライブラリ巡回が途中で止まり、読めた分だけを送ってきたもの。
fn partial_library_export(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text).is_ok_and(|value| {
        value.get("complete") != Some(&serde_json::Value::Bool(true))
            && value.get("source").and_then(|source| source.as_str()) == Some("library")
    })
}

fn record_authenticated_extension(
    connection: &rusqlite::Connection,
    origin: &str,
    version: Option<&str>,
) {
    // 同時に初回接続しても、最初の固定先を上書きしない。
    if let Ok(None) = db::extension_origin(connection) {
        let _ = db::set_extension_origin(connection, origin);
    }
    let _ =
        crate::integration::record_extension_seen(connection, version, extension_source(origin));
}

fn delivery_received(connection: &rusqlite::Connection, id: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key=?1)",
            [format!("extension_delivery:{id}")],
            |r| r.get(0),
        )
        .map_err(|_| "通知の受信記録を読めません".into())
}
fn record_delivery(connection: &rusqlite::Connection, id: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES (?1,?2)",
            rusqlite::params![format!("extension_delivery:{id}"), now_ms().to_string()],
        )
        .map_err(|_| "通知の受信を記録できません".to_string())?;
    // No names, paths, tokens or product text in receipts. Keep bounded recent receipts.
    connection.execute("DELETE FROM settings WHERE key IN (SELECT key FROM settings WHERE key GLOB 'extension_delivery:*' ORDER BY CAST(value AS INTEGER) DESC, rowid DESC LIMIT -1 OFFSET 2000)", [])
        .map_err(|_| "通知の受信を記録できません".to_string())?;
    Ok(())
}

#[derive(serde::Deserialize)]
struct RouteUpdate {
    enabled: bool,
}

fn cors_json(
    origin: Option<&str>,
    status: u16,
    body: String,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut response = Response::from_string(body).with_status_code(StatusCode(status));
    if let Some(origin) = origin.filter(|origin| is_extension_origin(origin)) {
        response = add_cors(response, origin);
    }
    response
}

/// AI エージェントのダウンロードを受けている間。同時に 1 件だけ。
static MCP_DOWNLOADING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// AI エージェントから Unity へ渡している間。同時に 1 件だけ。
static MCP_IMPORTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 鍵 `mcp` で `ImportGuard` を共用する。拡張の Origin と重ならない。
const MCP_GUARD_KEY: &str = "mcp";

/// Unity のエディタ拡張の問い合わせに答えている間。同時に 1 件だけ。
static UNITY_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
// 検査中でも中止は受け付ける。Origin・認証と要求数の制限は共通。
static UNITY_CANCEL_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Unity の窓のサムネイルに答えている間。同時に 1 件だけ（ほかの問い合わせとは別）。
static UNITY_THUMB_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 鍵 `unity` で `ImportGuard` を共用する。
const UNITY_GUARD_KEY: &str = "unity";

/// 「処理中」の枠を使う経路。枠は認証を通ってから取る。
struct BusySlot {
    flag: &'static std::sync::atomic::AtomicBool,
    thread: &'static str,
    message: &'static str,
}

fn busy_slot(path: &str) -> Option<BusySlot> {
    match path {
        "/mcp/download_file" => Some(BusySlot {
            flag: &MCP_DOWNLOADING,
            thread: "vrclibman-agent-download",
            message: "別のファイルをダウンロードしています。終わってからもう一度お試しください",
        }),
        "/mcp/import_to_unity" => Some(BusySlot {
            flag: &MCP_IMPORTING,
            thread: "vrclibman-agent-import",
            message: "別のパッケージを Unity に渡しています。終わってからもう一度お試しください",
        }),
        "/unity/cancel" => Some(BusySlot {
            flag: &UNITY_CANCEL_BUSY,
            thread: "vrclibman-unity-cancel",
            message: "別の検査を中止しています。少し待ってからもう一度お試しください",
        }),
        // サムネイルはほかの問い合わせ（打つたびの検索）を待たせないよう、別の枠で 1 件ずつ答える。
        "/unity/thumb"
        | "/unity/project-thumb"
        | "/unity/avatar-portrait"
        | "/unity/avatar-portraits"
        | "/unity/visual-config"
        | "/unity/visual-capture" => Some(BusySlot {
            flag: &UNITY_THUMB_BUSY,
            thread: "vrclibman-unity",
            message: "アプリが前の操作を続けています。終わってからもう一度お試しください",
        }),
        path if path.starts_with("/unity/") => Some(BusySlot {
            flag: &UNITY_BUSY,
            thread: "vrclibman-unity",
            message: "アプリが前の操作を続けています。終わってからもう一度お試しください",
        }),
        _ => None,
    }
}

/// 認証を通った AI エージェント・Unity の要求。
#[derive(Clone, Copy)]
enum AgentRoute {
    Mcp(crate::mcp_api::Route),
    Unity(crate::unity_bridge::Route),
}

/// `/mcp/` と `/unity/` の入口の検査。ヘッダーだけで決め、本文は読まない。
fn authorize_agent(
    app: &AppHandle,
    request: &Request,
    path: &str,
) -> Result<AgentRoute, Response<std::io::Cursor<Vec<u8>>>> {
    let state = app.state::<AppState>();
    let unity = path.starts_with("/unity/");
    let (enabled, expected) =
        agent_access(app, unity).ok_or_else(|| mcp_error(500, "データベースをロックできません"))?;
    let method = request.method().as_str();
    let url = request.url();
    let origin = header(request, "Origin");
    let authorization = header(request, "Authorization");
    let now = now_ms();
    // 締め出し中かどうかは渡さずに検査し、結果を `agent_lockout` で締め出しと突き合わせる。
    if unity {
        let checked = crate::unity_bridge::gate(
            method,
            url,
            origin,
            authorization,
            enabled,
            &expected,
            false,
        );
        agent_lockout(&state.import_guard, UNITY_GUARD_KEY, now, checked)
            .map(AgentRoute::Unity)
            .map_err(|(status, message)| mcp_error(status, message))
    } else {
        let checked = crate::mcp_api::gate(
            method,
            url,
            origin,
            authorization,
            enabled,
            &expected,
            false,
        );
        agent_lockout(&state.import_guard, MCP_GUARD_KEY, now, checked)
            .map(AgentRoute::Mcp)
            .map_err(|(status, message)| mcp_error(status, message))
    }
}

/// `/mcp/` か `/unity/` の設定（オンか）と保存したコード。データベースをロックできなければ `None`。
fn agent_access(app: &AppHandle, unity: bool) -> Option<(bool, String)> {
    let state = app.state::<AppState>();
    let connection = state.db.lock().ok()?;
    Some(if unity {
        (
            crate::unity_bridge::enabled(&connection).unwrap_or(false),
            crate::unity_bridge::stored_token(&connection),
        )
    } else {
        (
            crate::mcp_api::enabled(&connection).unwrap_or(false),
            db::setting(&connection, "mcp_token")
                .ok()
                .flatten()
                .unwrap_or_default(),
        )
    })
}

// ---- 受信口が本物であることの証明（`/mcp/hello`・`/unity/hello`・`/extension/hello`、`mcp_api::server_proof`） ----
//
// `--mcp` と Unity のエディタ拡張は、コードを送る前にここで nonce を送り、証明が合うときだけコードを送る。
// ブラウザ拡張は、`POST /pair` で受け取った 128 ビットの接続鍵を送る前に同じことをする。40 ビットの
// ペアリングコードそのものには証明を作らない（HMAC を見せると手元で総当たりできるため）。
// コード・鍵は受け取らず返さない。Origin・POST・設定の条件は各面の `gate` と同じ。締め出しには数えず、
// 締め出しを解きもしない。本文は小さく、読むのは別のスレッドなので、受け口のスレッドを待たせない。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HelloSurface {
    Mcp,
    Unity,
    Extension,
}

fn hello_surface(path: &str) -> Option<HelloSurface> {
    match path {
        "/mcp/hello" => Some(HelloSurface::Mcp),
        "/unity/hello" => Some(HelloSurface::Unity),
        "/extension/hello" => Some(HelloSurface::Extension),
        _ => None,
    }
}

/// 拡張の `/extension/hello` の証明のラベル。`/mcp/hello`・`/unity/hello` とは別にする。
pub(crate) const EXTENSION_PROOF_LABEL: &[u8] = b"vrclibman-extension-server-proof-v1";

/// hello に答えるのに使う設定。`key` は証明の鍵（AI エージェント・Unity はそれぞれのコード、拡張は接続鍵）。
struct HelloAccess {
    enabled: bool,
    /// 拡張の固定した Origin（拡張の面だけ）。
    pinned: Option<String>,
    key: String,
}

/// 拡張の hello の Origin・POST の検査。ほかの拡張向けの受け口（`classify`）と同じ Origin の決まりで断る。
fn extension_hello_gate(
    method: &str,
    origin: Option<&str>,
    pinned: Option<&str>,
) -> Result<(), (u16, &'static str)> {
    let Some(origin) = origin.filter(|origin| is_extension_origin(origin)) else {
        return Err((403, "ブラウザの拡張機能から接続してください"));
    };
    if pinned.is_some_and(|pinned| pinned != origin) && !is_official_origin(origin) {
        return Err((
            403,
            "別の拡張機能と接続済みです。アプリの設定でペアリングコードを作り直して接続してください",
        ));
    }
    if !method.eq_ignore_ascii_case("POST") {
        return Err((405, "この操作には対応していません"));
    }
    Ok(())
}

/// hello の本文の上限。`{"nonce":"<16 進数 64 文字>"}` に余裕を足した大きさ。
const HELLO_BODY: usize = 256;
/// 面ごとに 1 秒あたり受ける hello の数。本物の相手は数秒に 1 回ほどしか送らない。
const HELLO_PER_SECOND: u32 = 20;

#[derive(Debug, Default, Clone, Copy)]
struct HelloWindow {
    started_ms: u64,
    count: u32,
}

impl HelloWindow {
    fn allow(&mut self, now_ms: u64) -> bool {
        if now_ms.saturating_sub(self.started_ms) >= 1000 {
            *self = HelloWindow {
                started_ms: now_ms,
                count: 0,
            };
        }
        if self.count >= HELLO_PER_SECOND {
            return false;
        }
        self.count += 1;
        true
    }
}

/// hello を受ける面の数。
const HELLO_SURFACES: usize = 3;

/// 面ごとの hello の数（`[Mcp, Unity, Extension]`）。
static HELLO_WINDOWS: std::sync::Mutex<[HelloWindow; HELLO_SURFACES]> = std::sync::Mutex::new(
    [HelloWindow {
        started_ms: 0,
        count: 0,
    }; HELLO_SURFACES],
);

fn hello_allowed(
    windows: &std::sync::Mutex<[HelloWindow; HELLO_SURFACES]>,
    surface: HelloSurface,
    now_ms: u64,
) -> bool {
    let index = match surface {
        HelloSurface::Mcp => 0,
        HelloSurface::Unity => 1,
        HelloSurface::Extension => 2,
    };
    windows
        .lock()
        .map(|mut windows| windows[index].allow(now_ms))
        .unwrap_or(false)
}

/// ヘッダーだけで決める hello の検査。本文は読まない。
fn hello_gate(
    surface: HelloSurface,
    method: &str,
    origin: Option<&str>,
    enabled: bool,
    pinned: Option<&str>,
    content_length: Option<usize>,
) -> Result<(), (u16, &'static str)> {
    match surface {
        HelloSurface::Mcp => crate::mcp_api::hello_gate(method, origin, enabled)?,
        HelloSurface::Unity => crate::unity_bridge::hello_gate(method, origin, enabled)?,
        HelloSurface::Extension => extension_hello_gate(method, origin, pinned)?,
    }
    if content_length.is_some_and(|length| length > HELLO_BODY) {
        return Err((413, "指定が大きすぎます"));
    }
    Ok(())
}

/// 本文の nonce に対する証明を返す。コードが保存されていない（作り直し中など）ときも、このプロセスだけの
/// 乱数の鍵で同じ形の答えを返し、コードの有無を漏らさない（相手の確かめは失敗する）。
fn hello_reply(
    surface: HelloSurface,
    body: &mut dyn Read,
    token: &str,
) -> Response<std::io::Cursor<Vec<u8>>> {
    use crate::mcp_api;
    static UNSET_KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let text = match read_limited(body, HELLO_BODY).map(String::from_utf8) {
        Ok(Ok(text)) => text,
        Ok(Err(_)) => return mcp_error(400, "指定を読めません"),
        Err(()) => return mcp_error(413, "指定が大きすぎます"),
    };
    let Some(nonce) = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| value.get("nonce")?.as_str().and_then(mcp_api::decode_hex32))
    else {
        return mcp_error(400, "指定を読めません");
    };
    let key = if mcp_api::token_ok(token) {
        token
    } else {
        UNSET_KEY.get_or_init(mcp_api::generate_token).as_str()
    };
    let label = match surface {
        HelloSurface::Mcp => mcp_api::PROOF_LABEL,
        HelloSurface::Unity => crate::unity_bridge::PROOF_LABEL,
        HelloSurface::Extension => EXTENSION_PROOF_LABEL,
    };
    let proof = mcp_api::server_proof(label, key, &nonce);
    let mut reply = serde_json::json!({ "proof": mcp_api::hex(&proof) });
    if surface == HelloSurface::Unity {
        reply["importProtocol"] = serde_json::json!(crate::unity_bridge::IMPORT_PROTOCOL);
    }
    plain_json(200, reply.to_string())
}

fn serve_hello(app: &AppHandle, mut request: Request, surface: HelloSurface) {
    let access = match surface {
        HelloSurface::Extension => {
            let state = app.state::<AppState>();
            let connection = state.db.lock().ok();
            connection.and_then(|connection| {
                Some(HelloAccess {
                    enabled: true,
                    pinned: db::extension_origin(&connection).ok()?,
                    key: db::extension_key(&connection).ok()?.unwrap_or_default(),
                })
            })
        }
        surface => {
            agent_access(app, surface == HelloSurface::Unity).map(|(enabled, token)| HelloAccess {
                enabled,
                pinned: None,
                key: token,
            })
        }
    };
    let Some(access) = access else {
        let origin = header(&request, "Origin").map(str::to_string);
        discard_body(&mut request);
        let _ = request.respond(hello_cors(
            surface,
            origin.as_deref(),
            mcp_error(500, "データベースをロックできません"),
        ));
        return;
    };
    answer_hello(request, surface, access, &HELLO_WINDOWS);
}

/// 拡張の hello の応答には、ほかの拡張向けの受け口と同じ CORS のヘッダーを付ける。
fn hello_cors(
    surface: HelloSurface,
    origin: Option<&str>,
    response: Response<std::io::Cursor<Vec<u8>>>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    match origin.filter(|origin| surface == HelloSurface::Extension && is_extension_origin(origin))
    {
        Some(origin) => add_cors(response, origin),
        None => response,
    }
}

/// hello に答える。締め出し（`ImportGuard`）も「処理中」の枠も受け取らない。
fn answer_hello(
    mut request: Request,
    surface: HelloSurface,
    access: HelloAccess,
    windows: &std::sync::Mutex<[HelloWindow; HELLO_SURFACES]>,
) {
    let origin = header(&request, "Origin").map(str::to_string);
    if surface == HelloSurface::Extension
        && request.method().as_str().eq_ignore_ascii_case("OPTIONS")
        && origin.as_deref().is_some_and(is_extension_origin)
    {
        discard_body(&mut request);
        let _ = request.respond(response_for(origin.as_deref(), Gate::Preflight, None));
        return;
    }
    let checked = hello_gate(
        surface,
        request.method().as_str(),
        origin.as_deref(),
        access.enabled,
        access.pinned.as_deref(),
        declared_length(&request),
    );
    if let Err((status, message)) = checked {
        discard_body(&mut request);
        let _ = request.respond(hello_cors(
            surface,
            origin.as_deref(),
            mcp_error(status, message),
        ));
        return;
    }
    if !hello_allowed(windows, surface, now_ms()) {
        discard_body(&mut request);
        let _ = request.respond(hello_cors(
            surface,
            origin.as_deref(),
            mcp_error(
                503,
                "アプリが混み合っています。少し待ってからもう一度お試しください",
            ),
        ));
        return;
    }
    // 本文は上限と期限つきで読むが、届くのを受け口のスレッドで待たない。
    let _ = std::thread::Builder::new()
        .name("vrclibman-hello".into())
        .spawn(move || {
            let response = hello_reply(surface, request.as_reader(), &access.key);
            let _ = request.respond(hello_cors(surface, origin.as_deref(), response));
        });
}

/// AI エージェントと Unity の認証コード（128 ビット）の失敗による締め出し。
///
/// 締め出しの鍵は相手ごとに分けられない（どちらも Origin の無いローカルの要求）ので、正しいコードは
/// 締め出し中でも通す。間違ったコードだけが締め出しの対象になり、別のプロセスが間違ったコードを
/// 送り続けても、本物の AI エージェントや Unity の窓は 429 にならない。コードは定数時間で比べている
/// （`gate`）ので、先に確かめても総当たりの手がかりにはならない。
fn agent_lockout<R>(
    guard: &std::sync::Mutex<ImportGuard>,
    key: &str,
    now: u64,
    checked: Result<R, (u16, &'static str)>,
) -> Result<R, (u16, &'static str)> {
    match checked {
        Ok(route) => {
            if let Ok(mut guard) = guard.lock() {
                guard.record_success(key);
            }
            Ok(route)
        }
        Err((401, message)) => {
            let locked = guard
                .lock()
                .map(|mut guard| {
                    let locked = guard.is_locked(key, now);
                    if !locked {
                        guard.record_failure(key, now);
                    }
                    locked
                })
                .unwrap_or(false);
            if locked {
                Err((
                    429,
                    "接続の試行が多すぎます。30 秒待ってからもう一度お試しください",
                ))
            } else {
                Err((401, message))
            }
        }
        Err(rejected) => Err(rejected),
    }
}

fn serve_agent(
    app: &AppHandle,
    request: &mut Request,
    route: AgentRoute,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let content_length = declared_length(request);
    match route {
        AgentRoute::Mcp(route) => serve_mcp(route, request, content_length, app),
        AgentRoute::Unity(route) => serve_unity(route, request, content_length, app),
    }
}

fn serve_unity(
    route: crate::unity_bridge::Route,
    request: &mut Request,
    content_length: Option<usize>,
    app: &AppHandle,
) -> Response<std::io::Cursor<Vec<u8>>> {
    use crate::unity_bridge;
    let state = app.state::<AppState>();
    let limit = route.body_limit();
    if content_length.is_some_and(|length| length > limit) {
        discard_body(request);
        return mcp_error(413, "指定が大きすぎます");
    }
    let text = match read_limited(request.as_reader(), limit).map(String::from_utf8) {
        Ok(Ok(text)) => text,
        Ok(Err(_)) => return mcp_error(400, "指定を読めません"),
        Err(()) => return mcp_error(413, "指定が大きすぎます"),
    };
    // 記録は問い合わせの種類だけ。プロジェクト・商品名・パスは残さない。
    eprintln!("Unity の連携: {}", route.name());
    match unity_bridge::handle(app, route, &text) {
        Ok(unity_bridge::BridgeReply::Json(value)) => plain_json(200, value.to_string()),
        Ok(unity_bridge::BridgeReply::Open { route }) => {
            #[cfg(feature = "uno-host")]
            if app.try_state::<crate::uno_host::Desktop>().is_some() {
                return match crate::uno_host::editor::open(app, route) {
                    Ok(()) => plain_json(200, r#"{"ok":true}"#.into()),
                    Err(()) => mcp_error(403, "Unity 連携を確認してください"),
                };
            }
            if let Ok(mut pending) = state.extension_route.lock() {
                *pending = Some(route);
            }
            let _ = app.emit_to("main", "extension-open-product", ());
            crate::presence::show_main_later(app);
            plain_json(200, r#"{"ok":true}"#.into())
        }
        Ok(unity_bridge::BridgeReply::Png(bytes)) => {
            let mut response = Response::from_data(bytes);
            for (name, value) in [("Content-Type", "image/png"), ("Cache-Control", "no-store")] {
                if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
                    response = response.with_header(header);
                }
            }
            response
        }
        Err((status, message)) => mcp_error(status, &message),
    }
}

fn plain_json(status: u16, body: String) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut response = Response::from_string(body).with_status_code(StatusCode(status));
    for (name, value) in [
        ("Content-Type", "application/json; charset=utf-8"),
        ("Cache-Control", "no-store"),
    ] {
        if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    if status == 429
        && let Ok(header) =
            Header::from_bytes(b"Retry-After", AUTH_LOCK_SECS.to_string().as_bytes())
    {
        response = response.with_header(header);
    }
    response
}

fn mcp_error(status: u16, message: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    plain_json(status, serde_json::json!({ "error": message }).to_string())
}

fn serve_mcp(
    route: crate::mcp_api::Route,
    request: &mut Request,
    content_length: Option<usize>,
    app: &AppHandle,
) -> Response<std::io::Cursor<Vec<u8>>> {
    use crate::mcp_api;
    let state = app.state::<AppState>();
    if content_length.is_some_and(|length| length > mcp_api::BODY_LIMIT) {
        discard_body(request);
        return mcp_error(413, "指定が大きすぎます");
    }
    let text = match read_limited(request.as_reader(), mcp_api::BODY_LIMIT).map(String::from_utf8) {
        Ok(Ok(text)) => text,
        Ok(Err(_)) => return mcp_error(400, "指定を読めません"),
        Err(()) => return mcp_error(413, "指定が大きすぎます"),
    };
    let reply = state
        .db
        .lock()
        .map_err(|_| "データベースをロックできません".to_string())
        .and_then(|connection| mcp_api::handle(&connection, route, &text));
    // 記録は問い合わせの種類だけ。検索語・商品名・パスは残さない。
    eprintln!("AI エージェント連携: {}", route.name());
    match reply {
        #[cfg(feature = "uno-host")]
        Ok(mcp_api::Reply::Json {
            status: 200,
            mut body,
        }) if route == mcp_api::Route::Capabilities
            && !crate::uno_host::allows_request(app, "/mcp/download_file") =>
        {
            body["download"] = serde_json::json!("off");
            body["downloadFile"] = serde_json::json!(false);
            plain_json(200, body.to_string())
        }
        Ok(mcp_api::Reply::Json { status, body }) => plain_json(status, body.to_string()),
        // パスの確認と zip の目次はファイルを読むので、データベースのロックの外で行う。
        Ok(mcp_api::Reply::Files(pending)) => {
            plain_json(200, mcp_api::finish_files(pending).to_string())
        }
        // プロジェクトの一覧（ALCOM の設定）と索引は、データベースのロックの外で読む。
        Ok(mcp_api::Reply::UnityProject(query)) => {
            match crate::commands::agent_unity_project(app, &query) {
                Ok(value) => plain_json(200, value.to_string()),
                Err((status, message)) => mcp_error(status, &message),
            }
        }
        // 画面の「ダウンロード」と同じ経路と条件。進み具合はサイドバーのダウンロード一覧にも出る。
        // 内蔵ブラウザが無効（拡張機能モード）のときは、拡張ブリッジ経由で受け取る。
        Ok(mcp_api::Reply::Download(plan)) => {
            #[cfg(feature = "uno-host")]
            if !crate::uno_host::allows_request(app, "/mcp/download_file") {
                return mcp_error(403, "ブラウザ拡張の受信がオフです");
            }
            let builtin_on = state
                .db
                .lock()
                .ok()
                .and_then(|c| db::settings(&c).ok())
                .map(|s| s.builtin_browser)
                .unwrap_or(false);
            // A desktop host has no built-in browser, even when a copied
            // database retains that preference. Keep the web app's choice.
            #[cfg(feature = "uno-host")]
            let builtin_on =
                builtin_on && app.try_state::<crate::changes::DesktopEvents>().is_none();
            let result = if builtin_on {
                tauri::async_runtime::block_on(crate::browser::download_one_file(
                    app.clone(),
                    plan.booth_id.clone(),
                    plan.variation.clone(),
                    plan.filename.clone(),
                ))
            } else {
                tauri::async_runtime::block_on(crate::extension_bridge::download_one_file(
                    app.clone(),
                    plan.booth_id.clone(),
                    plan.variation.clone(),
                    plan.filename.clone(),
                    None,
                    crate::extension_bridge::DownloadSource::Agent,
                ))
            };
            match result {
                Ok(path) => plain_json(200, mcp_api::downloaded(&plan, &path).to_string()),
                Err(error) => mcp_error(409, &error),
            }
        }
        // 「Unityで開く」と同じ検査・取り出し・受け渡し。データベースのロックの外で行う。
        Ok(mcp_api::Reply::CancelUnityImport(id)) => {
            app.state::<crate::unity_handoff::Registry>()
                .cancel_mcp_request(&id);
            plain_json(200, "{}".into())
        }
        Ok(mcp_api::Reply::ImportToUnity(plan)) => {
            match crate::commands::agent_import_to_unity(app, plan) {
                Ok(value) => plain_json(200, value.to_string()),
                Err((status, message)) => mcp_error(status, &message),
            }
        }
        Err(error) => mcp_error(500, &error),
    }
}

struct RequestView<'a> {
    method: &'a str,
    path: &'a str,
    origin: Option<&'a str>,
    authorization: Option<&'a str>,
}

enum Gate {
    Preflight,
    Health,
    Import,
    KnownIds,
    ProductStatus,
    DownloadFinished,
    RouteRead,
    RouteWrite,
    Purchases(crate::extension_purchases::Route),
    Library(crate::extension_library::Route),
    /// `POST /pair`: 拡張に接続鍵を渡す。
    Pair,
    /// `POST /extension/bridge/poll`: アプリからの指示と変更通知をロングポーリングで待つ。
    BridgePoll,
    /// `POST /extension/bridge/report`: 拡張からの進捗・結果を報告する。
    BridgeReport,
    Reject {
        status: u16,
        message: &'static str,
        message_owned: Option<String>,
    },
}

impl Gate {
    fn reject(status: u16, message: &'static str) -> Self {
        Self::Reject {
            status,
            message,
            message_owned: None,
        }
    }
}

struct Access<'a> {
    /// ペアリングコード（40 ビット）。古い拡張は今もこれを Bearer にして送る。
    token: &'a str,
    /// `POST /pair` で渡した接続鍵（128 ビット）。まだ渡していなければ `None`。
    key: Option<&'a str>,
    pinned: Option<&'a str>,
    locked: bool,
}

/// Bearer が接続鍵と一致するか。鍵は 16 進数の小文字のまま、定数時間で比べる。
fn key_ok(authorization: Option<&str>, key: Option<&str>) -> bool {
    let (Some(provided), Some(key)) = (bearer_token(authorization), key) else {
        return false;
    };
    crate::mcp_api::token_ok(key)
        && crate::mcp_api::constant_eq(provided.as_bytes(), key.as_bytes())
}

fn classify(request: RequestView<'_>, access: Access<'_>) -> Gate {
    let Some(origin) = request.origin.filter(|origin| is_extension_origin(origin)) else {
        return Gate::reject(403, "ブラウザの拡張機能から接続してください");
    };
    if access.pinned.is_some_and(|pinned| pinned != origin) && !is_official_origin(origin) {
        return Gate::reject(
            403,
            "別の拡張機能と接続済みです。アプリの設定でペアリングコードを作り直して接続してください",
        );
    }
    if request.method.eq_ignore_ascii_case("OPTIONS") {
        return Gate::Preflight;
    }
    // 接続鍵は 128 ビットなので、締め出し中も確かめる（別の拡張が間違ったコードを送り続けても、
    // 鍵を持つ拡張は止まらない）。締め出し中はコードを確かめない（当たり外れを漏らさない）。
    let by_key = key_ok(request.authorization, access.key);
    if access.locked && !by_key {
        return Gate::reject(
            429,
            "接続の試行が多すぎます。30 秒待ってからもう一度お試しください",
        );
    }
    if !by_key && !token_ok(request.authorization, access.token) {
        return Gate::reject(
            401,
            "ペアリングコードを確認し、拡張機能に入力し直してください",
        );
    }
    let path = request.path.split('?').next().unwrap_or("");
    if request.method.eq_ignore_ascii_case("POST") && path == "/pair" {
        return Gate::Pair;
    }
    if request.method.eq_ignore_ascii_case("POST") && path == "/extension/bridge/poll" {
        return Gate::BridgePoll;
    }
    if request.method.eq_ignore_ascii_case("POST") && path == "/extension/bridge/report" {
        return Gate::BridgeReport;
    }
    if let Some(route) = crate::extension_purchases::route(request.method, path) {
        return Gate::Purchases(route);
    }
    if let Some(route) = crate::extension_library::route(request.method, path) {
        return Gate::Library(route);
    }
    // Chrome は、ホスト権限で送る拡張の GET に Origin を付けない。今の拡張は読み取りも POST で送る。
    // GET は Origin を付けて送る相手のために残す（Origin の無い要求は上で 403 になる）。
    let read =
        request.method.eq_ignore_ascii_case("GET") || request.method.eq_ignore_ascii_case("POST");
    if read && path == "/health" {
        return Gate::Health;
    }
    if request.method.eq_ignore_ascii_case("POST") && matches!(path, "/import" | "/import-download")
    {
        return Gate::Import;
    }
    if request.method.eq_ignore_ascii_case("POST") && path == "/product-status" {
        return Gate::ProductStatus;
    }
    if read && path == "/known-ids" {
        return Gate::KnownIds;
    }
    if request.method.eq_ignore_ascii_case("POST") && path == "/download-finished" {
        return Gate::DownloadFinished;
    }
    if (request.method.eq_ignore_ascii_case("GET") && path == "/route-downloads")
        || (request.method.eq_ignore_ascii_case("POST") && path == "/route-downloads/state")
    {
        return Gate::RouteRead;
    }
    if request.method.eq_ignore_ascii_case("POST") && path == "/route-downloads" {
        return Gate::RouteWrite;
    }
    if !matches!(request.method.to_ascii_uppercase().as_str(), "GET" | "POST") {
        return Gate::reject(
            405,
            "この操作には対応していません。アプリと拡張機能を更新してください",
        );
    }
    Gate::reject(
        404,
        "この操作には対応していません。アプリと拡張機能を更新してください",
    )
}

fn token_ok(authorization: Option<&str>, expected: &str) -> bool {
    let Some(provided) = bearer_token(authorization) else {
        return false;
    };
    tokens_match(&provided, expected)
}

fn response_for(
    origin: Option<&str>,
    gate: Gate,
    report: Option<ImportReport>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let (status, body) = match gate {
        Gate::Preflight => (204, String::new()),
        Gate::Health => (200, r#"{"ok":true}"#.to_string()),
        Gate::KnownIds => (200, r#"{"ids":[]}"#.to_string()),
        Gate::DownloadFinished
        | Gate::RouteRead
        | Gate::RouteWrite
        | Gate::ProductStatus
        | Gate::Purchases(_)
        | Gate::Library(_)
        | Gate::Pair
        | Gate::BridgePoll
        | Gate::BridgeReport => (200, "{}".to_string()),
        Gate::Import => (
            200,
            serde_json::to_string(&report.expect("import report")).unwrap_or_else(|_| "{}".into()),
        ),
        Gate::Reject {
            status,
            message,
            message_owned,
        } => {
            let text = message_owned.unwrap_or_else(|| message.to_string());
            (status, serde_json::json!({ "error": text }).to_string())
        }
    };
    let mut response = Response::from_string(body).with_status_code(StatusCode(status));
    if status == 429
        && let Ok(header) =
            Header::from_bytes(b"Retry-After", AUTH_LOCK_SECS.to_string().as_bytes())
    {
        response = response.with_header(header);
    }
    if origin.is_some_and(is_extension_origin)
        && let Some(origin) = origin
    {
        response = add_cors(response, origin);
    }
    response
}

fn add_cors(
    response: Response<std::io::Cursor<Vec<u8>>>,
    origin: &str,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let mut response = response;
    for (name, value) in [
        ("Access-Control-Allow-Origin", origin),
        (
            "Access-Control-Allow-Headers",
            "authorization, content-type, x-vrclibman-extension-version",
        ),
        ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
        ("Access-Control-Allow-Private-Network", "true"),
        ("Vary", "Origin"),
        ("Cache-Control", "no-store"),
    ] {
        if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            response = response.with_header(header);
        }
    }
    response
}

/// 読まない本文を捨てる。1 バイトも読まない（認証前の相手に本文を待たされないため）。
/// 応答を送ったあと接続は閉じるので、読み残しが次の要求として読まれることもない（`http`）。
fn discard_body(_request: &mut Request) {}

/// 宣言された本文の長さ。`usize` に収まらない値は上限を超えたものとして扱う
/// （数字だけかどうかは `http` がヘッダーを読むときに確かめている）。
fn declared_length(request: &Request) -> Option<usize> {
    header(request, "Content-Length").map(|value| value.parse::<usize>().unwrap_or(usize::MAX))
}

fn header<'a>(request: &'a Request, name: &'static str) -> Option<&'a str> {
    request
        .headers()
        .iter()
        .find(|header| header.field.equiv(name))
        .map(|header| header.value.as_str())
}

fn read_limited(reader: &mut dyn Read, limit: usize) -> Result<Vec<u8>, ()> {
    let mut body = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let read = reader.read(&mut chunk).map_err(|_| ())?;
        if read == 0 {
            break;
        }
        if body.len() + read > limit {
            return Err(());
        }
        body.extend_from_slice(&chunk[..read]);
    }
    Ok(body)
}

pub fn is_extension_origin(origin: &str) -> bool {
    let Some(id) = origin.strip_prefix("chrome-extension://") else {
        return false;
    };
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

fn bearer_token(authorization: Option<&str>) -> Option<String> {
    let value = authorization?.trim();
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))?;
    let token = token.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

fn normalize_token(value: &str) -> String {
    value
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(|ch| ch.to_uppercase())
        .collect()
}

/// 締め出しの記録を持つ相手の数の上限。Origin を替えながら送られても記録が増え続けないようにする。
const GUARD_ENTRIES: usize = 256;
/// 拡張のペアリングコードの失敗を、Origin を問わず数える上限（`AUTH_LOCK_SECS` ごと）。
/// 40 ビットのコードに対し、1 日あたり約 5 万 7 千回までしか試せない。
pub const EXTENSION_FAIL_BUDGET: u32 = 20;

#[derive(Debug, Default)]
pub struct ImportGuard {
    failures: HashMap<String, OriginFailures>,
    /// 拡張のコードの失敗の、Origin を問わない合計（`AUTH_LOCK_SECS` の区切りごと）。
    extension_window: FailureWindow,
}

#[derive(Debug, Default)]
struct OriginFailures {
    count: u32,
    locked_until_ms: Option<u64>,
    last_failure_ms: u64,
}

#[derive(Debug, Default)]
struct FailureWindow {
    started_ms: u64,
    count: u32,
}

impl ImportGuard {
    pub fn clear(&mut self) {
        self.failures.clear();
        self.extension_window = FailureWindow::default();
    }

    /// 拡張のコードの失敗が、いまの区切りで上限に達したか。
    pub fn extension_failures_exhausted(&mut self, now_ms: u64) -> bool {
        let window = &mut self.extension_window;
        if now_ms.saturating_sub(window.started_ms) >= AUTH_LOCK_SECS * 1000 {
            *window = FailureWindow {
                started_ms: now_ms,
                count: 0,
            };
        }
        window.count >= EXTENSION_FAIL_BUDGET
    }

    pub fn record_extension_failure(&mut self, now_ms: u64) {
        if !self.extension_failures_exhausted(now_ms) {
            self.extension_window.count += 1;
        }
    }

    pub fn is_locked(&mut self, origin: &str, now_ms: u64) -> bool {
        let Some(entry) = self.failures.get_mut(origin) else {
            return false;
        };
        match entry.locked_until_ms {
            Some(until) if now_ms < until => true,
            Some(_) => {
                entry.count = 0;
                entry.locked_until_ms = None;
                false
            }
            None => false,
        }
    }

    pub fn record_failure(&mut self, origin: &str, now_ms: u64) {
        if self.is_locked(origin, now_ms) {
            return;
        }
        if !self.failures.contains_key(origin) && self.failures.len() >= GUARD_ENTRIES {
            // 最後の失敗がいちばん古い相手から忘れる。締め出し中の相手は残す。
            let oldest = self
                .failures
                .iter()
                .filter(|(_, entry)| entry.locked_until_ms.is_none_or(|until| now_ms >= until))
                .min_by_key(|(_, entry)| entry.last_failure_ms)
                .or_else(|| {
                    self.failures
                        .iter()
                        .min_by_key(|(_, entry)| entry.last_failure_ms)
                })
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                self.failures.remove(&oldest);
            }
        }
        let entry = self.failures.entry(origin.to_string()).or_default();
        entry.last_failure_ms = now_ms;
        entry.count += 1;
        if entry.count >= AUTH_FAIL_LIMIT {
            entry.locked_until_ms = Some(now_ms.saturating_add(AUTH_LOCK_SECS * 1000));
        }
    }

    pub fn record_success(&mut self, origin: &str) {
        self.failures.remove(origin);
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn tokens_match(provided: &str, expected: &str) -> bool {
    let provided = normalize_token(provided);
    let expected = normalize_token(expected);
    if expected.is_empty() {
        return false;
    }
    let mut diff = u8::from(provided.len() != expected.len());
    let length = provided.len().max(expected.len());
    let provided = provided.as_bytes();
    let expected = expected.as_bytes();
    for index in 0..length {
        let left = provided.get(index).copied().unwrap_or(0);
        let right = expected.get(index).copied().unwrap_or(0);
        diff |= left ^ right;
    }
    diff == 0
}

/// 拡張からの「自動整理」切り替えを保存する。ほかの設定はいまの値をそのまま保つ。
fn save_route_downloads(connection: &rusqlite::Connection, enabled: bool) -> Result<(), String> {
    db::update_settings(
        connection,
        &crate::model::SettingsPatch {
            route_downloads: Some(enabled),
            ..Default::default()
        },
    )?;
    Ok(())
}

/// 受信口の HTTP の読み書き。
///
/// tiny_http 0.12 の `Request` は、1024 バイトを超える Content-Length の本文を読み残したまま捨てると、
/// 残りの長さ（相手が決めた値）の領域を一度に確保しようとする（`EqualReader` の `Drop`）。値が大きいと
/// panic か確保の失敗になり、`panic = "abort"` のリリース版では認証前の 1 件の要求でアプリごと落ちた。
/// 読み残しを安全に手放す方法が tiny_http の公開 API に無いので、要求の読み取りはここで行う。
/// 応答の組み立てには引き続き tiny_http の `Response` と `Header` を使う。
///
/// - 1 接続 1 要求。応答には `Connection: close` を付けて閉じる（読み残しを次の要求として読まない）。
/// - ヘッダーは 1 行の長さ・総量・個数と、届くまでの時間に上限がある。
/// - 本文は受け口が読むと決めた分だけ読む。宣言された長さに比例して確保せず、読み取り全体に期限がある。
/// - 応答の書き込みと、読み残しがあるときの短い受け流し（相手が応答を読む前に接続がリセットされない
///   ように）は接続ごとのスレッドで行い、受け口のスレッドを待たせない。
mod http {
    use std::io::{self, BufRead, BufReader, Cursor, Read, Write};
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::str::FromStr;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use tiny_http::{Header, Method, Response, StatusCode};

    /// 接続してからヘッダーを送り終えるまでの期限。
    const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
    /// 本文を読み始めてから読み終えるまでの期限（16 MiB の取り込みもループバックでは一瞬で届く）。
    #[cfg(not(test))]
    const BODY_TIMEOUT: Duration = Duration::from_secs(30);
    #[cfg(test)]
    const BODY_TIMEOUT: Duration = Duration::from_secs(2);
    const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
    /// 読み残しを受け流す時間と量。相手が応答を受け取って接続を閉じるまでの猶予。
    const LINGER_TIMEOUT: Duration = Duration::from_secs(2);
    const LINGER_BYTES: u64 = 64 * 1024 * 1024;
    const MAX_LINE: usize = 8 * 1024;
    const MAX_HEAD: usize = 32 * 1024;
    const MAX_HEADERS: usize = 64;
    /// 同時に開いておく接続の上限。超えた接続はすぐ閉じる（1 接続 1 スレッドのため）。
    const MAX_CONNECTIONS: usize = 128;

    type Reply = Response<Cursor<Vec<u8>>>;

    enum Body {
        Empty,
        Length(u64),
        Chunked(Chunk),
    }

    #[derive(Clone, Copy)]
    enum Chunk {
        Size,
        Data(u64),
        DataEnd,
        Done,
    }

    impl Body {
        fn finished(&self) -> bool {
            matches!(
                self,
                Body::Empty | Body::Length(0) | Body::Chunked(Chunk::Done)
            )
        }
    }

    struct Finished {
        response: Reply,
        head: bool,
        reader: BufReader<TcpStream>,
        unread: bool,
    }

    /// 受け取った 1 件の要求。`respond` で答える（答えずに捨てると 500 を返す）。
    pub struct Request {
        method: Method,
        url: String,
        headers: Vec<Header>,
        body: Body,
        expect_continue: bool,
        deadline: Option<Instant>,
        /// `prefetch_body` で先に読んだ本文。読み終えたら続きを接続から読む。
        prefetched: Option<Cursor<Vec<u8>>>,
        /// 先に読む途中で起きたエラー。先に読んだ分を渡し終えたあとに返す。
        prefetch_error: Option<io::ErrorKind>,
        reader: Option<BufReader<TcpStream>>,
        done: Option<mpsc::Sender<Finished>>,
    }

    impl Request {
        pub fn method(&self) -> &Method {
            &self.method
        }

        pub fn url(&self) -> &str {
            &self.url
        }

        pub fn headers(&self) -> &[Header] {
            &self.headers
        }

        /// 本文。宣言された長さ（または chunked の終わり）で EOF になる。途中で切れたときと
        /// 期限を過ぎたときはエラーになる。
        pub fn as_reader(&mut self) -> &mut dyn Read {
            self
        }

        pub fn respond(mut self, response: Reply) -> io::Result<()> {
            self.finish(response)
        }

        /// 本文を読むときに接続を待たないか。本文が無いか、すでに全部届いて手元にあるか、先に読んだあと。
        pub fn body_ready(&self) -> bool {
            if self.prefetched.is_some() || self.body.finished() {
                return true;
            }
            match (&self.body, &self.reader) {
                (Body::Length(left), Some(reader)) => {
                    !self.expect_continue && reader.buffer().len() as u64 >= *left
                }
                _ => false,
            }
        }

        /// 本文を `limit` より 1 バイト多くまで、期限つきで先に読んでおく。受け口のスレッドの外で呼び、
        /// 届くのが遅い本文で受け口を待たせないために使う。読んだ分は `as_reader` が先に返し、
        /// 上限を超えた続きと、読めなかったときのエラーはそのあとに返す。
        pub fn prefetch_body(&mut self, limit: usize) {
            let cap = match self.body {
                Body::Length(left) => usize::try_from(left).unwrap_or(usize::MAX),
                _ => 0,
            }
            .min(limit.saturating_add(1));
            let mut body = Vec::with_capacity(cap);
            let mut chunk = [0u8; 8192];
            while body.len() <= limit {
                let want = chunk.len().min(limit + 1 - body.len());
                match self.read(&mut chunk[..want]) {
                    Ok(0) => break,
                    Ok(read) => body.extend_from_slice(&chunk[..read]),
                    Err(error) => {
                        self.prefetch_error = Some(error.kind());
                        break;
                    }
                }
            }
            self.prefetched = Some(Cursor::new(body));
        }

        fn finish(&mut self, response: Reply) -> io::Result<()> {
            let (Some(done), Some(reader)) = (self.done.take(), self.reader.take()) else {
                return Ok(());
            };
            done.send(Finished {
                response,
                head: self.method == Method::Head,
                reader,
                unread: !self.body.finished(),
            })
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
        }
    }

    impl Drop for Request {
        fn drop(&mut self) {
            if self.done.is_some() {
                let _ = self.finish(Response::from_string(String::new()).with_status_code(500));
            }
        }
    }

    impl Read for Request {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if let Some(prefetched) = self.prefetched.as_mut() {
                let read = prefetched.read(buf)?;
                if read > 0 || buf.is_empty() {
                    return Ok(read);
                }
                if let Some(kind) = self.prefetch_error {
                    return Err(kind.into());
                }
            }
            if buf.is_empty() || self.body.finished() {
                return Ok(0);
            }
            let deadline = *self
                .deadline
                .get_or_insert_with(|| Instant::now() + BODY_TIMEOUT);
            let Some(reader) = self.reader.as_mut() else {
                return Ok(0);
            };
            if self.expect_continue {
                self.expect_continue = false;
                reader
                    .get_mut()
                    .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")?;
            }
            loop {
                match self.body {
                    Body::Empty | Body::Length(0) | Body::Chunked(Chunk::Done) => return Ok(0),
                    Body::Length(left) => {
                        let read = read_some(reader, buf, left, deadline)?;
                        self.body = Body::Length(left - read as u64);
                        return Ok(read);
                    }
                    Body::Chunked(Chunk::Data(left)) => {
                        let read = read_some(reader, buf, left, deadline)?;
                        let left = left - read as u64;
                        self.body = Body::Chunked(if left == 0 {
                            Chunk::DataEnd
                        } else {
                            Chunk::Data(left)
                        });
                        return Ok(read);
                    }
                    Body::Chunked(Chunk::DataEnd) => {
                        if !read_line(reader, deadline, &mut MAX_LINE.clone())?.is_empty() {
                            return Err(invalid());
                        }
                        self.body = Body::Chunked(Chunk::Size);
                    }
                    Body::Chunked(Chunk::Size) => {
                        let line = read_line(reader, deadline, &mut MAX_LINE.clone())?;
                        let size = line.split(';').next().unwrap_or("").trim();
                        if size.is_empty() || !size.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                            return Err(invalid());
                        }
                        let size = u64::from_str_radix(size, 16).map_err(|_| invalid())?;
                        if size == 0 {
                            // 末尾のヘッダー（trailer）を読み飛ばす。
                            let mut budget = MAX_HEAD;
                            while !read_line(reader, deadline, &mut budget)?.is_empty() {}
                            self.body = Body::Chunked(Chunk::Done);
                            return Ok(0);
                        }
                        self.body = Body::Chunked(Chunk::Data(size));
                    }
                }
            }
        }
    }

    fn invalid() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, "本文を読めません")
    }

    fn set_deadline(stream: &TcpStream, deadline: Instant) -> io::Result<()> {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        stream.set_read_timeout(Some(left))
    }

    fn read_some(
        reader: &mut BufReader<TcpStream>,
        buf: &mut [u8],
        left: u64,
        deadline: Instant,
    ) -> io::Result<usize> {
        let want = buf.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        set_deadline(reader.get_ref(), deadline)?;
        let read = reader.read(&mut buf[..want])?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(read)
    }

    /// CRLF（または LF）までの 1 行。行の長さと、`budget`（ヘッダー全体の残り）を超えたらエラー。
    fn read_line(
        reader: &mut BufReader<TcpStream>,
        deadline: Instant,
        budget: &mut usize,
    ) -> io::Result<String> {
        let mut line = Vec::new();
        loop {
            set_deadline(reader.get_ref(), deadline)?;
            let available = reader.fill_buf()?;
            if available.is_empty() {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let (take, done) = match available.iter().position(|byte| *byte == b'\n') {
                Some(index) => (index + 1, true),
                None => (available.len(), false),
            };
            if take > *budget || line.len() + take > MAX_LINE {
                return Err(io::Error::new(io::ErrorKind::OutOfMemory, "行が長すぎます"));
            }
            line.extend_from_slice(&available[..take]);
            *budget -= take;
            reader.consume(take);
            if done {
                break;
            }
        }
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        String::from_utf8(line).map_err(|_| invalid())
    }

    struct Head {
        method: Method,
        url: String,
        headers: Vec<Header>,
        body: Body,
        expect_continue: bool,
    }

    /// ヘッダーを読めなかったときの応答。`None` は何も返さずに閉じる。
    type HeadError = Option<(u16, &'static str)>;

    const BAD_REQUEST: (u16, &str) = (400, "要求を読めません");

    fn head_error(error: io::Error) -> HeadError {
        match error.kind() {
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => {
                Some((408, "要求が時間内に届きませんでした"))
            }
            io::ErrorKind::OutOfMemory => Some((431, "要求のヘッダーが大きすぎます")),
            io::ErrorKind::InvalidData => Some(BAD_REQUEST),
            _ => None,
        }
    }

    fn read_head(reader: &mut BufReader<TcpStream>) -> Result<Head, HeadError> {
        let deadline = Instant::now() + HEADER_TIMEOUT;
        let mut budget = MAX_HEAD;
        let line = read_line(reader, deadline, &mut budget).map_err(head_error)?;
        let mut parts = line.split(' ');
        let (Some(method), Some(url), Some(version), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(Some(BAD_REQUEST));
        };
        if method.is_empty() || url.is_empty() || !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
            return Err(Some(BAD_REQUEST));
        }
        let method = Method::from_str(method).map_err(|_| Some(BAD_REQUEST))?;
        let url = url.to_string();
        let mut headers = Vec::new();
        loop {
            let line = read_line(reader, deadline, &mut budget).map_err(head_error)?;
            if line.is_empty() {
                break;
            }
            if headers.len() >= MAX_HEADERS {
                return Err(Some((431, "要求のヘッダーが大きすぎます")));
            }
            headers.push(Header::from_str(&line).map_err(|_| Some(BAD_REQUEST))?);
        }
        let values = |name: &'static str| {
            headers
                .iter()
                .filter(move |header| header.field.equiv(name))
                .map(|header| header.value.as_str())
        };
        // 長さは数字だけ。食い違う複数の長さ、長さと chunked の併用、chunked 以外の転送符号化は断る。
        let mut lengths = values("Content-Length");
        let length = match lengths.next() {
            None => None,
            Some(first) => {
                if first.is_empty() || !first.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(Some(BAD_REQUEST));
                }
                if lengths.any(|other| other != first) {
                    return Err(Some(BAD_REQUEST));
                }
                Some(first.parse::<u64>().unwrap_or(u64::MAX))
            }
        };
        let mut encodings = values("Transfer-Encoding");
        let chunked = match encodings.next() {
            None => false,
            Some(value) if value.trim().eq_ignore_ascii_case("chunked") => {
                if encodings.next().is_some() {
                    return Err(Some(BAD_REQUEST));
                }
                true
            }
            Some(_) => return Err(Some((501, "この転送の形式には対応していません"))),
        };
        if chunked && length.is_some() {
            return Err(Some(BAD_REQUEST));
        }
        let body = if chunked {
            Body::Chunked(Chunk::Size)
        } else {
            match length {
                None | Some(0) => Body::Empty,
                Some(length) => Body::Length(length),
            }
        };
        let expect_continue = !body.finished()
            && values("Expect").any(|value| value.trim().eq_ignore_ascii_case("100-continue"));
        Ok(Head {
            method,
            url,
            headers,
            body,
            expect_continue,
        })
    }

    fn write_response(writer: &mut TcpStream, response: Reply, head: bool) -> io::Result<()> {
        let status = response.status_code();
        let mut out = format!(
            "HTTP/1.1 {} {}\r\n",
            status.0,
            status.default_reason_phrase()
        )
        .into_bytes();
        for header in response.headers() {
            if ["Content-Length", "Connection", "Transfer-Encoding"]
                .iter()
                .any(|name| header.field.equiv(name))
            {
                continue;
            }
            out.extend_from_slice(format!("{header}\r\n").as_bytes());
        }
        let body = response.into_reader().into_inner();
        let bodiless = matches!(status.0, 100..=199 | 204 | 304);
        if !bodiless {
            out.extend_from_slice(format!("Content-Length: {}\r\n", body.len()).as_bytes());
        }
        out.extend_from_slice(b"Connection: close\r\n\r\n");
        writer.write_all(&out)?;
        if !bodiless && !head {
            writer.write_all(&body)?;
        }
        writer.flush()
    }

    fn error_reply(status: u16, message: &str) -> Reply {
        let mut response =
            Response::from_string(serde_json::json!({ "error": message }).to_string())
                .with_status_code(StatusCode(status));
        if let Ok(header) = Header::from_bytes(
            &b"Content-Type"[..],
            &b"application/json; charset=utf-8"[..],
        ) {
            response = response.with_header(header);
        }
        response
    }

    /// 読み残しを、期限と量の上限までだけ読み捨ててから閉じる。
    fn linger(mut reader: BufReader<TcpStream>) {
        let deadline = Instant::now() + LINGER_TIMEOUT;
        let mut left = LINGER_BYTES;
        let mut buf = [0u8; 8192];
        while left > 0 {
            if set_deadline(reader.get_ref(), deadline).is_err() {
                break;
            }
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(read) => left = left.saturating_sub(read as u64),
            }
        }
    }

    fn connection(stream: TcpStream, requests: &mpsc::Sender<Request>) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
        let Ok(mut writer) = stream.try_clone() else {
            return;
        };
        let mut reader = BufReader::with_capacity(8 * 1024, stream);
        let head = match read_head(&mut reader) {
            Ok(head) => head,
            Err(rejected) => {
                if let Some((status, message)) = rejected {
                    let _ = write_response(&mut writer, error_reply(status, message), false);
                    let _ = writer.shutdown(Shutdown::Write);
                    if status != 408 {
                        linger(reader);
                    }
                }
                return;
            }
        };
        let (done, finished) = mpsc::channel();
        let request = Request {
            method: head.method,
            url: head.url,
            headers: head.headers,
            body: head.body,
            expect_continue: head.expect_continue,
            deadline: None,
            prefetched: None,
            prefetch_error: None,
            reader: Some(reader),
            done: Some(done),
        };
        // 受け口が止まっていて渡せなかったときも、捨てた要求が 500 を返してくる。
        let _ = requests.send(request);
        let Ok(finished) = finished.recv() else {
            return;
        };
        let _ = write_response(&mut writer, finished.response, finished.head);
        let _ = writer.shutdown(Shutdown::Write);
        if finished.unread {
            linger(finished.reader);
        }
    }

    struct Slot(Arc<AtomicUsize>);

    impl Drop for Slot {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// 接続を受け、ヘッダーを読み終えた要求を `requests` へ渡す。戻らない。
    pub fn serve(listener: TcpListener, requests: mpsc::Sender<Request>) {
        serve_until(listener, requests, || false);
    }

    pub(super) fn serve_until(
        listener: TcpListener,
        requests: mpsc::Sender<Request>,
        stopped: impl Fn() -> bool,
    ) {
        let active = Arc::new(AtomicUsize::new(0));
        for stream in listener.incoming() {
            if stopped() {
                break;
            }
            let stream = match stream {
                Ok(stream) => stream,
                Err(_) => {
                    // 開けるファイルの上限などで受けられないときに、空回りしない。
                    std::thread::sleep(Duration::from_millis(50));
                    continue;
                }
            };
            if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                active.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let slot = Slot(active.clone());
            let requests = requests.clone();
            let _ = std::thread::Builder::new()
                .name("vrclibman-http-conn".into())
                .spawn(move || {
                    let _slot = slot;
                    connection(stream, &requests);
                });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    const EXTENSION: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

    fn view<'a>(
        method: &'a str,
        path: &'a str,
        origin: Option<&'a str>,
        authorization: Option<&'a str>,
    ) -> RequestView<'a> {
        RequestView {
            method,
            path,
            origin,
            authorization,
        }
    }

    #[test]
    fn receiver_uses_fixed_loopback_port() {
        assert_eq!(bind_addr(), "127.0.0.1:17321");
        assert_ne!(LOCAL_IMPORT_PORT, 1420);
        assert_ne!(LOCAL_IMPORT_PORT, 9696);
    }

    #[test]
    fn official_extensions_can_switch_both_ways_without_replacing_the_pin_or_key() {
        let manual = format!("chrome-extension://{OFFICIAL_EXTENSION_ID}");
        let store = "chrome-extension://gngehcinnoepbclfdenmnicbdbhpchol";
        assert_eq!(extension_source(&manual), Some(ExtensionSource::Manual));
        assert_eq!(
            extension_source(store),
            Some(ExtensionSource::ChromeWebStore)
        );
        for (first, second) in [(manual.as_str(), store), (store, manual.as_str())] {
            let mut conn = db::open_memory().unwrap();
            let token = db::extension_token(&conn).unwrap();
            let code = format!("Bearer {token}");
            let mut key = None;
            for (index, origin) in [first, second].into_iter().enumerate() {
                let pin = db::extension_origin(&conn).unwrap();
                let gate = |path: &str, auth: Option<&str>| {
                    classify(
                        view("POST", path, Some(origin), auth),
                        Access {
                            token: &token,
                            key: key.as_deref(),
                            pinned: pin.as_deref(),
                            locked: false,
                        },
                    )
                };
                for path in ["/pair", "/health", "/import", "/extension/bridge/poll"] {
                    for bad in [
                        None,
                        Some("Bearer WRONG234"),
                        Some("Bearer 00000000000000000000000000000000"),
                    ] {
                        assert!(matches!(gate(path, bad), Gate::Reject { status: 401, .. }));
                    }
                }
                assert!(matches!(gate("/pair", Some(&code)), Gate::Pair));
                record_authenticated_extension(&conn, origin, Some("2.2.0"));
                let paired = db::extension_key_or_create(&conn).unwrap();
                if let Some(old) = &key {
                    assert_eq!(old, &paired);
                }
                key = Some(paired.clone());
                assert!(extension_hello_gate("POST", Some(origin), Some(first)).is_ok());
                let auth = format!("Bearer {paired}");
                let access = || Access {
                    token: &token,
                    key: Some(&paired),
                    pinned: Some(first),
                    locked: false,
                };
                assert!(matches!(
                    classify(view("POST", "/import", Some(origin), Some(&auth)), access()),
                    Gate::Import
                ));
                assert!(matches!(
                    classify(view("POST", "/health", Some(origin), Some(&auth)), access()),
                    Gate::Health
                ));
                for bad in [
                    None,
                    Some(EXTENSION),
                    Some("https://booth.pm"),
                    Some(&format!("{origin}/")),
                    Some(&format!("{origin}.example")),
                ] {
                    assert!(matches!(
                        classify(view("POST", "/pair", bad, Some(&code)), access()),
                        Gate::Reject { status: 403, .. }
                    ));
                    assert!(matches!(
                        extension_hello_gate("POST", bad, Some(first)),
                        Err((403, _))
                    ));
                }
                assert_eq!(db::extension_origin(&conn).unwrap().as_deref(), Some(first));
                assert_eq!(db::extension_token(&conn).unwrap(), token);
                assert_eq!(
                    crate::integration::status(&conn).unwrap().extension_source,
                    extension_source(origin)
                );
                let payload = r#"{"format":"vrclibman.booth-export","version":1,"products":[{"boothId":"1357246","title":"届いた服"}]}"#;
                let report = db::import_export_json_for_origin(
                    &mut conn,
                    payload,
                    false,
                    db::ImportOrigin::Extension,
                )
                .unwrap();
                assert_eq!(report.inserted, u32::from(index == 0));
                assert_eq!(report.inserted + report.updated + report.unchanged, 1);
            }
        }
    }

    #[test]
    fn the_official_extension_id_is_accepted_beside_a_pinned_origin_but_still_needs_the_code() {
        let official = format!("chrome-extension://{OFFICIAL_EXTENSION_ID}");
        assert!(is_extension_origin(&official));
        let pinned = Some(EXTENSION);
        assert!(matches!(
            classify(
                view("GET", "/health", Some(&official), Some("Bearer ABCD2345")),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned,
                    locked: false
                }
            ),
            Gate::Health
        ));
        assert!(matches!(
            classify(
                view("GET", "/health", Some(&official), Some("Bearer WRONG234")),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned,
                    locked: false
                }
            ),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            classify(
                view(
                    "GET",
                    "/health",
                    Some("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
                    Some("Bearer ABCD2345")
                ),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned,
                    locked: false
                }
            ),
            Gate::Reject { status: 403, .. }
        ));
    }

    #[test]
    fn purchase_routes_share_the_origin_and_token_boundary() {
        let access = || Access {
            token: "ABCD2345",
            key: None,
            pinned: None,
            locked: false,
        };
        for (method, path) in [
            ("GET", "/purchases/state"),
            ("POST", "/purchases/list"),
            ("POST", "/purchases/checkout"),
        ] {
            assert!(matches!(
                classify(
                    view(
                        method,
                        path,
                        Some("https://booth.pm"),
                        Some("Bearer ABCD2345")
                    ),
                    access()
                ),
                Gate::Reject { status: 403, .. }
            ));
            assert!(matches!(
                classify(view(method, path, Some(EXTENSION), None), access()),
                Gate::Reject { status: 401, .. }
            ));
            assert!(matches!(
                classify(
                    view(method, path, Some(EXTENSION), Some("Bearer ABCD-2345")),
                    access()
                ),
                Gate::Purchases(_)
            ));
        }
        assert!(matches!(
            classify(
                view(
                    "GET",
                    "/purchases/list",
                    Some(EXTENSION),
                    Some("Bearer ABCD2345")
                ),
                access()
            ),
            Gate::Reject { status: 404, .. }
        ));
    }

    #[test]
    fn side_panel_library_routes_share_the_origin_and_token_boundary() {
        let access = || Access {
            token: "ABCD2345",
            key: None,
            pinned: None,
            locked: false,
        };
        for path in [
            "/library/avatars",
            "/library/items",
            "/library/thumb",
            "/library/product",
            "/library/open",
            "/library/open-file",
        ] {
            // ウェブページからは、コードが合っていても商品名もサムネイルも読めない。
            assert!(matches!(
                classify(
                    view(
                        "POST",
                        path,
                        Some("https://booth.pm"),
                        Some("Bearer ABCD2345")
                    ),
                    access()
                ),
                Gate::Reject { status: 403, .. }
            ));
            assert!(matches!(
                classify(view("POST", path, None, Some("Bearer ABCD2345")), access()),
                Gate::Reject { status: 403, .. }
            ));
            assert!(matches!(
                classify(view("POST", path, Some(EXTENSION), None), access()),
                Gate::Reject { status: 401, .. }
            ));
            assert!(matches!(
                classify(
                    view("POST", path, Some(EXTENSION), Some("Bearer ABCD-2345")),
                    access()
                ),
                Gate::Library(_)
            ));
            assert!(matches!(
                classify(
                    view("GET", path, Some(EXTENSION), Some("Bearer ABCD2345")),
                    access()
                ),
                Gate::Reject { status: 404, .. }
            ));
        }
    }

    #[test]
    fn bridge_routes_share_the_origin_and_token_boundary() {
        let access = || Access {
            token: "ABCD2345",
            key: None,
            pinned: None,
            locked: false,
        };
        for path in ["/extension/bridge/poll", "/extension/bridge/report"] {
            assert!(matches!(
                classify(
                    view(
                        "POST",
                        path,
                        Some("https://booth.pm"),
                        Some("Bearer ABCD2345")
                    ),
                    access()
                ),
                Gate::Reject { status: 403, .. }
            ));
            assert!(matches!(
                classify(view("POST", path, None, Some("Bearer ABCD2345")), access()),
                Gate::Reject { status: 403, .. }
            ));
            assert!(matches!(
                classify(view("POST", path, Some(EXTENSION), None), access()),
                Gate::Reject { status: 401, .. }
            ));
            assert!(matches!(
                classify(
                    view("GET", path, Some(EXTENSION), Some("Bearer ABCD2345")),
                    access()
                ),
                Gate::Reject { status: 404, .. }
            ));
        }
        assert!(matches!(
            classify(
                view(
                    "POST",
                    "/extension/bridge/poll",
                    Some(EXTENSION),
                    Some("Bearer ABCD-2345")
                ),
                access()
            ),
            Gate::BridgePoll
        ));
        assert!(matches!(
            classify(
                view(
                    "POST",
                    "/extension/bridge/report",
                    Some(EXTENSION),
                    Some("Bearer ABCD-2345")
                ),
                access()
            ),
            Gate::BridgeReport
        ));
    }

    #[test]
    fn only_a_finished_library_walk_counts_as_a_complete_file_list() {
        assert!(complete_library_export(
            r#"{"source":"library","complete":true,"products":[]}"#
        ));
        assert!(!complete_library_export(
            r#"{"source":"library-update","complete":true,"products":[]}"#
        ));
        assert!(!complete_library_export(
            r#"{"source":"library","complete":"true","products":[]}"#
        ));
        assert!(!complete_library_export(
            r#"{"source":"library","products":[]}"#
        ));
        assert!(!complete_library_export("[]"));
        // 個別補完（source: "purchased-files"）は中断した全取得とは見なさず完了印を消さない。
        assert!(partial_library_export(
            r#"{"source":"library","complete":false,"products":[]}"#
        ));
        assert!(!partial_library_export(
            r#"{"source":"purchased-files","complete":false,"products":[]}"#
        ));
    }

    #[test]
    fn download_import_uses_the_same_origin_and_token_boundary() {
        for (origin, auth, status) in [
            (Some("https://booth.pm"), Some("Bearer ABCD2345"), 403),
            (Some(EXTENSION), None, 401),
        ] {
            assert!(
                matches!(classify(view("POST", "/import-download", origin, auth), Access {
                token: "ABCD2345", key: None, pinned: None, locked: false,
            }), Gate::Reject { status: actual, .. } if actual == status)
            );
        }
        assert!(matches!(
            classify(
                view(
                    "POST",
                    "/import-download",
                    Some(EXTENSION),
                    Some("Bearer ABCD2345")
                ),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned: Some(EXTENSION),
                    locked: false,
                }
            ),
            Gate::Import
        ));
    }

    #[test]
    fn token_and_origin_gates() {
        let expected = "ABCD2345";
        let gate = |method, path, origin, authorization| {
            classify(
                view(method, path, origin, authorization),
                Access {
                    token: expected,
                    key: None,
                    pinned: None,
                    locked: false,
                },
            )
        };
        assert!(matches!(
            gate("GET", "/health", None, Some("Bearer ABCD2345")),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            gate(
                "POST",
                "/import",
                Some("https://booth.pm"),
                Some("Bearer ABCD2345")
            ),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            gate("POST", "/import", Some("null"), Some("Bearer ABCD2345")),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            gate(
                "GET",
                "/health",
                Some("chrome-extension://not-an-id"),
                Some("Bearer ABCD2345")
            ),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            gate("OPTIONS", "/import", Some("https://evil.example"), None),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            gate("OPTIONS", "/import", Some(EXTENSION), None),
            Gate::Preflight
        ));
        assert!(matches!(
            gate("GET", "/health", Some(EXTENSION), None),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            gate("GET", "/health", Some(EXTENSION), Some("Bearer nope")),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            gate("GET", "/health", Some(EXTENSION), Some("Bearer ABCD-2345")),
            Gate::Health
        ));
        assert!(matches!(
            gate("POST", "/import", Some(EXTENSION), None),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            gate("POST", "/import", Some(EXTENSION), Some("Bearer ABCD-2345")),
            Gate::Import
        ));
        assert!(matches!(
            gate(
                "GET",
                "/known-ids",
                Some(EXTENSION),
                Some("Bearer ABCD-2345")
            ),
            Gate::KnownIds
        ));
        assert!(matches!(
            gate(
                "POST",
                "/download-finished",
                Some(EXTENSION),
                Some("Bearer ABCD-2345")
            ),
            Gate::DownloadFinished
        ));
        assert!(matches!(
            gate(
                "GET",
                "/route-downloads",
                Some(EXTENSION),
                Some("Bearer ABCD-2345")
            ),
            Gate::RouteRead
        ));
        assert!(matches!(
            gate(
                "POST",
                "/route-downloads",
                Some(EXTENSION),
                Some("Bearer ABCD-2345")
            ),
            Gate::RouteWrite
        ));
        assert!(matches!(
            gate("POST", "/download-finished", Some(EXTENSION), None),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            gate("GET", "/known-ids", Some(EXTENSION), None),
            Gate::Reject { status: 401, .. }
        ));
        // The extension sends reads as POST, because Chrome leaves Origin off its GET requests.
        for (path, expected) in [
            ("/health", "health"),
            ("/known-ids", "known"),
            ("/route-downloads/state", "route"),
        ] {
            let actual = gate("POST", path, Some(EXTENSION), Some("Bearer ABCD-2345"));
            assert!(
                matches!(
                    (expected, &actual),
                    ("health", Gate::Health)
                        | ("known", Gate::KnownIds)
                        | ("route", Gate::RouteRead)
                ),
                "{path}"
            );
            assert!(
                matches!(
                    gate("POST", path, None, Some("Bearer ABCD-2345")),
                    Gate::Reject { status: 403, .. }
                ),
                "{path} without Origin"
            );
        }
        assert!(matches!(
            gate(
                "GET",
                "/route-downloads/state",
                Some(EXTENSION),
                Some("Bearer ABCD-2345")
            ),
            Gate::Reject { status: 404, .. }
        ));
        assert!(token_ok(Some("Bearer ABCD-2345"), expected));
        assert!(token_ok(Some("bearer abcd2345"), expected));
        assert!(!token_ok(None, expected));
        assert!(!token_ok(Some("Bearer XXXX9999"), expected));
        assert!(!token_ok(Some("ABCD2345"), expected));
        assert!(matches!(
            gate(
                "DELETE",
                "/import",
                Some(EXTENSION),
                Some("Bearer ABCD2345")
            ),
            Gate::Reject { status: 405, .. }
        ));
    }

    #[test]
    fn first_successful_origin_is_pinned_until_the_code_changes() {
        const OTHER: &str = "chrome-extension://pppppppppppppppppppppppppppppppp";
        let allow = |origin: &str, pinned: Option<&str>, locked: bool| {
            classify(
                view("GET", "/health", Some(origin), Some("Bearer ABCD-2345")),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned,
                    locked,
                },
            )
        };
        assert!(matches!(allow(EXTENSION, None, false), Gate::Health));
        assert!(matches!(allow(OTHER, None, false), Gate::Health));
        assert!(matches!(
            allow(OTHER, Some(EXTENSION), false),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            allow(EXTENSION, Some(EXTENSION), false),
            Gate::Health
        ));
        assert!(matches!(
            allow(EXTENSION, Some(EXTENSION), true),
            Gate::Reject { status: 429, .. }
        ));

        let connection = temp_db();
        assert!(db::extension_origin(&connection).unwrap().is_none());
        db::set_extension_origin(&connection, EXTENSION).unwrap();
        assert_eq!(
            db::extension_origin(&connection).unwrap().as_deref(),
            Some(EXTENSION)
        );
        db::regenerate_extension_token(&connection).unwrap();
        assert!(db::extension_origin(&connection).unwrap().is_none());
    }

    #[test]
    fn repeated_401s_lock_that_origin_for_a_short_time() {
        let mut guard = ImportGuard::default();
        let now = 1_000_000_u64;
        assert!(!guard.is_locked(EXTENSION, now));
        for _ in 0..AUTH_FAIL_LIMIT - 1 {
            guard.record_failure(EXTENSION, now);
            assert!(!guard.is_locked(EXTENSION, now));
        }
        guard.record_failure(EXTENSION, now);
        assert!(guard.is_locked(EXTENSION, now));
        assert!(guard.is_locked(EXTENSION, now + AUTH_LOCK_SECS * 1000 - 1));
        assert!(!guard.is_locked(EXTENSION, now + AUTH_LOCK_SECS * 1000));
        guard.record_success(EXTENSION);
        assert!(!guard.is_locked(EXTENSION, now));
        guard.record_failure(EXTENSION, now);
        guard.clear();
        assert!(!guard.is_locked(EXTENSION, now));
    }

    #[test]
    fn payload_import_matches_file_import() {
        let json = r#"{
            "format": "vrclibman.booth-export",
            "version": 1,
            "source": "library",
            "products": [
                {"boothId":"2468135","title":"架空の服","shop":"工房","descriptionSnippet":"架空ちゃん対応の衣装","url":"https://booth.pm/ja/items/2468135"}
            ]
        }"#;
        let mut direct = temp_db();
        let mut received = temp_db();
        let from_file = db::import_export_json(&mut direct, json).unwrap();
        let from_receiver = db::import_export_json(&mut received, json).unwrap();
        assert_eq!(from_file, from_receiver);
        assert_eq!(from_receiver.inserted, 1);
        assert_eq!(row(&direct, "2468135"), row(&received, "2468135"));
        let (needs_review, category, extracted_at) = row(&received, "2468135");
        assert_eq!(needs_review, 1);
        assert!(category.is_none());
        assert!(extracted_at.is_none());
    }

    #[test]
    fn live_receiver_checks_origin_and_token_then_imports() {
        let dir = temp_dir();
        let connection = db::open(&dir.0.join("library.sqlite")).unwrap();
        let token = db::extension_token(&connection).unwrap();
        drop(connection);
        let imported = Arc::new(Mutex::new(Vec::<String>::new()));
        let imported_thread = imported.clone();
        let (addr, requests) = live_server();
        let expected = token.clone();
        std::thread::spawn(move || {
            for mut request in requests {
                let method = request.method().as_str().to_string();
                let path = request.url().to_string();
                let origin = header(&request, "Origin").map(str::to_string);
                let authorization = header(&request, "Authorization").map(str::to_string);
                let gate = classify(
                    RequestView {
                        method: &method,
                        path: &path,
                        origin: origin.as_deref(),
                        authorization: authorization.as_deref(),
                    },
                    Access {
                        token: &expected,
                        key: None,
                        pinned: None,
                        locked: false,
                    },
                );
                let response = if matches!(gate, Gate::Import) {
                    let mut body = String::new();
                    request.as_reader().read_to_string(&mut body).unwrap();
                    let mut connection = db::open(&dir.0.join("library.sqlite")).unwrap();
                    match db::import_export_json(&mut connection, &body) {
                        Ok(report) => {
                            imported_thread.lock().unwrap().push(body);
                            response_for(origin.as_deref(), Gate::Import, Some(report))
                        }
                        Err(err) => response_for(
                            origin.as_deref(),
                            Gate::Reject {
                                status: 400,
                                message: "",
                                message_owned: Some(err),
                            },
                            None,
                        ),
                    }
                } else {
                    response_for(origin.as_deref(), gate, None)
                };
                let _ = request.respond(response);
            }
        });

        let (status, _) = exchange(
            addr,
            "GET",
            "/health",
            Some("https://booth.pm"),
            Some(&format!("Bearer {token}")),
            "",
        );
        assert_eq!(status, 403);

        let (status, _) = exchange(addr, "GET", "/health", Some(EXTENSION), None, "");
        assert_eq!(status, 401);
        let (status, body) = exchange(
            addr,
            "GET",
            "/health",
            Some(EXTENSION),
            Some(&format!("Bearer {}", display_token(&token))),
            "",
        );
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("\"ok\":true"), "{body}");
        let (status, body) = exchange(
            addr,
            "POST",
            "/health",
            Some(EXTENSION),
            Some(&format!("Bearer {}", display_token(&token))),
            "",
        );
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("\"ok\":true"), "{body}");

        let (status, _) = exchange(
            addr,
            "POST",
            "/import",
            Some(EXTENSION),
            Some("Bearer NOPE9999"),
            "{}",
        );
        assert_eq!(status, 401);

        let payload = r#"{"format":"vrclibman.booth-export","version":1,"products":[{"boothId":"1357246","title":"届いた服","descriptionSnippet":"説明"}]}"#;
        let (status, body) = exchange(
            addr,
            "POST",
            "/import",
            Some(EXTENSION),
            Some(&format!("Bearer {}", display_token(&token))),
            payload,
        );
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("\"inserted\":1"), "{body}");
        assert_eq!(imported.lock().unwrap().len(), 1);
    }

    /// 本物の受信口（`http::serve`）を空いているポートで動かす。
    fn live_server() -> (SocketAddr, std::sync::mpsc::Receiver<Request>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || http::serve(listener, sender));
        (addr, receiver)
    }

    /// 正しい相手が本文の途中で止まっても、受け口（1 本のスレッド）はほかの要求に答え続ける。
    /// 先に読んだ本文の続き（上限を超えた分）は接続から読み、全体が欠けずに届く。
    #[test]
    fn a_trusted_sender_that_stalls_mid_body_does_not_hold_up_the_receiver() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (sender, receiver) = std::sync::mpsc::channel::<Request>();
        let requeue = sender.clone();
        std::thread::spawn(move || http::serve(listener, sender));
        std::thread::spawn(move || {
            for mut request in receiver {
                let trusted = header(&request, "Authorization") == Some("Bearer ok");
                if trusted && !request.body_ready() {
                    // 上限を小さくして、先に読んだ分のあとに接続から続きを読む道も通す。
                    prefetch_off_thread(request, 16, &requeue);
                    continue;
                }
                let response = if trusted {
                    match read_limited(request.as_reader(), MAX_BODY) {
                        Ok(body) => plain_json(200, format!("{{\"bytes\":{}}}", body.len())),
                        Err(()) => plain_json(400, "{}".into()),
                    }
                } else {
                    plain_json(200, "{}".into())
                };
                let _ = request.respond(response);
            }
        });

        // 100 バイトと宣言して 10 バイトで止まる。
        let mut stalled = TcpStream::connect(addr).unwrap();
        stalled
            .write_all(b"POST /import HTTP/1.1\r\nAuthorization: Bearer ok\r\nContent-Length: 100\r\n\r\n0123456789")
            .unwrap();
        std::thread::sleep(Duration::from_millis(100));

        let started = std::time::Instant::now();
        let (status, _) = raw_exchange(
            addr,
            "GET /health HTTP/1.1\r\n\r\n".into(),
            Vec::new(),
            false,
        );
        assert_eq!(status, 200);
        assert!(
            started.elapsed() < Duration::from_millis(1000),
            "waited {:?}",
            started.elapsed()
        );

        // 本文が 2 回に分かれて遅れて届いても、100 バイトすべてを受け取る。
        let mut late = TcpStream::connect(addr).unwrap();
        late.set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        late.write_all(
            b"POST /import HTTP/1.1\r\nAuthorization: Bearer ok\r\nContent-Length: 100\r\n\r\n",
        )
        .unwrap();
        late.write_all(&[b'a'; 40]).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        late.write_all(&[b'b'; 60]).unwrap();
        let mut bytes = Vec::new();
        let _ = late.read_to_end(&mut bytes);
        let (status, body) = parse_reply(&bytes);
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("\"bytes\":100"), "{body}");

        // 止まった側は本文の期限で切られる。
        stalled
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut bytes = Vec::new();
        let _ = stalled.read_to_end(&mut bytes);
        assert_eq!(parse_reply(&bytes).0, 400);
    }

    /// `respond` と同じ順で答える受け口（1 本のスレッド）。認証前は本文を読まず、
    /// 通ったら宣言された長さを確かめてから上限つきで読む。
    fn spawn_dispatcher(requests: std::sync::mpsc::Receiver<Request>, token: &str) {
        let token = token.to_string();
        std::thread::spawn(move || {
            for mut request in requests {
                let method = request.method().as_str().to_string();
                let path = request.url().to_string();
                let origin = header(&request, "Origin").map(str::to_string);
                let authorization = header(&request, "Authorization").map(str::to_string);
                let gate = classify(
                    RequestView {
                        method: &method,
                        path: &path,
                        origin: origin.as_deref(),
                        authorization: authorization.as_deref(),
                    },
                    Access {
                        token: &token,
                        key: None,
                        pinned: None,
                        locked: false,
                    },
                );
                let response = if matches!(gate, Gate::Import) {
                    if declared_length(&request).is_some_and(|length| length > MAX_BODY) {
                        response_for(
                            origin.as_deref(),
                            Gate::reject(413, "JSONが大きすぎます"),
                            None,
                        )
                    } else {
                        match read_limited(request.as_reader(), MAX_BODY) {
                            Ok(body) => cors_json(
                                origin.as_deref(),
                                200,
                                serde_json::json!({ "bytes": body.len() }).to_string(),
                            ),
                            Err(()) => response_for(
                                origin.as_deref(),
                                Gate::reject(413, "JSONが大きすぎます"),
                                None,
                            ),
                        }
                    }
                } else {
                    discard_body(&mut request);
                    response_for(origin.as_deref(), gate, None)
                };
                let _ = request.respond(response);
            }
        });
    }

    /// 生のバイト列を送って応答を読む。本文は別のスレッドで送る（受け口が読まなくても詰まらない）。
    fn raw_exchange(
        addr: SocketAddr,
        head: String,
        body: Vec<u8>,
        close_write: bool,
    ) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        let mut writer = stream.try_clone().unwrap();
        let sender = std::thread::spawn(move || {
            let _ = writer.write_all(head.as_bytes());
            let _ = writer.write_all(&body);
            if close_write {
                let _ = writer.shutdown(std::net::Shutdown::Write);
            }
        });
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
        let _ = sender.join();
        parse_reply(&bytes)
    }

    fn parse_reply(bytes: &[u8]) -> (u16, String) {
        let text = String::from_utf8_lossy(bytes).to_string();
        let status = text
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse()
            .unwrap_or(0);
        let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, body)
    }

    #[test]
    fn hostile_lengths_on_every_route_neither_crash_nor_allocate() {
        let token = "ABCD2345";
        let (addr, requests) = live_server();
        spawn_dispatcher(requests, token);
        let auth = format!("Authorization: Bearer {token}\r\n");
        let ext = format!("Origin: {EXTENSION}\r\n");
        let healthy = || {
            let (status, body) = exchange(
                addr,
                "POST",
                "/health",
                Some(EXTENSION),
                Some(&format!("Bearer {token}")),
                "",
            );
            assert_eq!(status, 200, "{body}");
        };
        // 認証前に断る経路（Origin なし・別の Origin・コードなし）、プリフライト、認証を通った取り込み、
        // サムネイル、AI エージェント・Unity の経路。tiny_http なら、どれも宣言された長さの確保で落ちた。
        let routes: [(&str, &str, String); 8] = [
            ("POST", "/", String::new()),
            ("POST", "/import", "Origin: https://booth.pm\r\n".into()),
            ("POST", "/import", ext.clone()),
            ("OPTIONS", "/import", ext.clone()),
            ("POST", "/import", format!("{ext}{auth}")),
            ("POST", "/library/thumb", format!("{ext}{auth}")),
            ("POST", "/mcp/search", auth.clone()),
            ("POST", "/unity/project", auth.clone()),
        ];
        for (method, path, extra) in &routes {
            for length in [
                "18446744073709551615",
                "340282366920938463463374607431768211456",
                "16777217",
                "2000",
            ] {
                let head = format!(
                    "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{extra}Content-Length: {length}\r\n\r\n"
                );
                let (status, body) = raw_exchange(addr, head, b"{}".to_vec(), true);
                assert!(
                    matches!(status, 200 | 204 | 401 | 403 | 404 | 413),
                    "{method} {path} {length}: {status} {body}"
                );
            }
        }
        // 長さと本文が食い違う・形式の違うヘッダーは、受け口に渡す前に断る。
        for (head, expected) in [
            (
                "POST /import HTTP/1.1\r\nContent-Length: 12abc\r\n\r\n".to_string(),
                400,
            ),
            (
                "POST /import HTTP/1.1\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n".into(),
                400,
            ),
            (
                "POST /import HTTP/1.1\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n"
                    .into(),
                400,
            ),
            (
                "POST /import HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n".into(),
                501,
            ),
            (
                format!("GET /{} HTTP/1.1\r\n\r\n", "a".repeat(20 * 1024)),
                431,
            ),
            (
                format!("GET / HTTP/1.1\r\n{}\r\n", "X-A: b\r\n".repeat(100)),
                431,
            ),
        ] {
            let (status, body) = raw_exchange(addr, head, Vec::new(), true);
            assert_eq!(status, expected, "{body}");
        }
        // chunked: 大きさのあふれ、宣言より短い本文、上限を超える本文は 413。
        let chunked =
            format!("POST /import HTTP/1.1\r\n{ext}{auth}Transfer-Encoding: chunked\r\n\r\n");
        for body in [
            b"ffffffffffffffffffffffff\r\nab".to_vec(),
            b"fffffffffffffff\r\nab".to_vec(),
            b"zz\r\n".to_vec(),
        ] {
            let (status, reply) = raw_exchange(addr, chunked.clone(), body, true);
            assert_eq!(status, 413, "{reply}");
        }
        let mut too_large = Vec::new();
        for _ in 0..17 {
            too_large.extend_from_slice(b"100000\r\n");
            too_large.extend(std::iter::repeat_n(b'a', 0x10_0000));
            too_large.extend_from_slice(b"\r\n");
        }
        too_large.extend_from_slice(b"0\r\n\r\n");
        let (status, reply) = raw_exchange(addr, chunked.clone(), too_large, false);
        assert_eq!(status, 413, "{reply}");
        let (status, reply) = raw_exchange(
            addr,
            chunked,
            b"3\r\n{\"a\r\n4\r\n\":1}\r\n0\r\nX-Trailer: 1\r\n\r\n".to_vec(),
            false,
        );
        assert_eq!(status, 200, "{reply}");
        assert!(reply.contains("\"bytes\":7"), "{reply}");
        // 正しい 16 MiB の取り込みは通る。1 バイト超えると、送り切る前でも 413 が相手に届く。
        let exact =
            format!("POST /import HTTP/1.1\r\n{ext}{auth}Content-Length: {MAX_BODY}\r\n\r\n");
        let (status, reply) = raw_exchange(addr, exact, vec![b'a'; MAX_BODY], false);
        assert_eq!(status, 200, "{reply}");
        assert!(reply.contains(&format!("\"bytes\":{MAX_BODY}")), "{reply}");
        let over = format!(
            "POST /import HTTP/1.1\r\n{ext}{auth}Content-Length: {}\r\n\r\n",
            MAX_BODY + 1
        );
        let (status, reply) = raw_exchange(addr, over, vec![b'a'; MAX_BODY + 1], false);
        assert_eq!(status, 413, "{reply}");
        healthy();
    }

    #[test]
    fn stalled_peers_do_not_hold_up_other_requests() {
        let token = "ABCD2345";
        let (addr, requests) = live_server();
        spawn_dispatcher(requests, token);
        let healthy = || {
            let started = std::time::Instant::now();
            let (status, body) = exchange(
                addr,
                "POST",
                "/health",
                Some(EXTENSION),
                Some(&format!("Bearer {token}")),
                "",
            );
            assert_eq!(status, 200, "{body}");
            started.elapsed()
        };
        // ヘッダーの途中で止まる接続と、認証前に本文の途中で止まる接続を開いたままにする。
        let mut half_head = TcpStream::connect(addr).unwrap();
        half_head
            .write_all(b"POST /import HTTP/1.1\r\nContent-Length: 2000\r\n")
            .unwrap();
        let mut unauthenticated = TcpStream::connect(addr).unwrap();
        unauthenticated
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let started = std::time::Instant::now();
        unauthenticated
            .write_all(
                format!(
                    "POST /unity/project HTTP/1.1\r\nOrigin: {EXTENSION}\r\nAuthorization: Bearer NOPE9999\r\nContent-Length: 2000\r\n\r\n{{"
                )
                .as_bytes(),
            )
            .unwrap();
        // 本文を待たずに、ヘッダーだけで断る。
        let mut reply = Vec::new();
        let _ = unauthenticated.read_to_end(&mut reply);
        assert_eq!(parse_reply(&reply).0, 401);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(healthy() < Duration::from_secs(1));
        // 認証を通った相手が本文の途中で止まっても、期限で打ち切る。
        let mut authenticated = TcpStream::connect(addr).unwrap();
        authenticated
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        authenticated
            .write_all(
                format!(
                    "POST /import HTTP/1.1\r\nOrigin: {EXTENSION}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2000\r\n\r\n{{"
                )
                .as_bytes(),
            )
            .unwrap();
        let mut reply = Vec::new();
        let _ = authenticated.read_to_end(&mut reply);
        assert_eq!(parse_reply(&reply).0, 413);
        assert!(healthy() < Duration::from_secs(1));
        // `Expect: 100-continue` の相手には、本文を読む前に 100 を送る。
        let mut expecting = TcpStream::connect(addr).unwrap();
        expecting
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        expecting
            .write_all(
                format!(
                    "POST /import HTTP/1.1\r\nOrigin: {EXTENSION}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
        let mut interim = [0u8; 25];
        expecting.read_exact(&mut interim).unwrap();
        assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
        expecting.write_all(b"{}").unwrap();
        let mut reply = Vec::new();
        let _ = expecting.read_to_end(&mut reply);
        let (status, body) = parse_reply(&reply);
        assert_eq!(status, 200, "{body}");
        assert!(body.contains("\"bytes\":2"), "{body}");
        drop(half_head);
    }

    #[test]
    fn correct_agent_codes_pass_while_wrong_ones_are_locked_out() {
        let guard = Mutex::new(ImportGuard::default());
        let now = 5_000_000_u64;
        let wrong = || Err::<(), _>((401, "認証コードが違います"));
        for _ in 0..AUTH_FAIL_LIMIT {
            assert_eq!(
                agent_lockout(&guard, MCP_GUARD_KEY, now, wrong())
                    .unwrap_err()
                    .0,
                401
            );
        }
        assert_eq!(
            agent_lockout(&guard, MCP_GUARD_KEY, now, wrong())
                .unwrap_err()
                .0,
            429
        );
        // 正しいコードは締め出し中でも通り、ほかの断り（403 など）はそのまま返す。
        assert_eq!(agent_lockout(&guard, MCP_GUARD_KEY, now, Ok(())), Ok(()));
        assert_eq!(
            agent_lockout(&guard, MCP_GUARD_KEY, now, Err::<(), _>((403, "オフ"))).unwrap_err(),
            (403, "オフ")
        );
        // Unity の鍵は別に数える。
        assert_eq!(
            agent_lockout(&guard, UNITY_GUARD_KEY, now, wrong())
                .unwrap_err()
                .0,
            401
        );
    }

    fn reply_parts(response: Response<std::io::Cursor<Vec<u8>>>) -> (u16, String) {
        let status = response.status_code().0;
        let body = String::from_utf8(response.into_reader().into_inner()).unwrap();
        (status, body)
    }

    fn hello_json(nonce: &[u8; 32]) -> String {
        serde_json::json!({ "nonce": crate::mcp_api::hex(nonce) }).to_string()
    }

    fn proof_of(body: &str) -> [u8; 32] {
        let value: serde_json::Value = serde_json::from_str(body).unwrap();
        crate::mcp_api::decode_hex32(value["proof"].as_str().unwrap()).unwrap()
    }

    const AGENT_TOKEN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn hello_proves_the_code_for_each_nonce_and_never_returns_it() {
        use crate::mcp_api::{PROOF_LABEL, server_proof};
        let first = [1u8; 32];
        let second = [2u8; 32];
        let (status, body) = reply_parts(hello_reply(
            HelloSurface::Mcp,
            &mut hello_json(&first).as_bytes(),
            AGENT_TOKEN,
        ));
        assert_eq!(status, 200, "{body}");
        assert!(!body.contains(AGENT_TOKEN));
        assert_eq!(
            proof_of(&body),
            server_proof(PROOF_LABEL, AGENT_TOKEN, &first)
        );
        let (_, again) = reply_parts(hello_reply(
            HelloSurface::Mcp,
            &mut hello_json(&second).as_bytes(),
            AGENT_TOKEN,
        ));
        assert_ne!(proof_of(&again), proof_of(&body), "nonce ごとに違う");
        // Unity は別のラベル。
        let (_, unity) = reply_parts(hello_reply(
            HelloSurface::Unity,
            &mut hello_json(&first).as_bytes(),
            AGENT_TOKEN,
        ));
        assert_eq!(
            proof_of(&unity),
            server_proof(crate::unity_bridge::PROOF_LABEL, AGENT_TOKEN, &first)
        );
        assert_ne!(proof_of(&unity), proof_of(&body));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&unity).unwrap()["importProtocol"],
            crate::unity_bridge::IMPORT_PROTOCOL
        );
        assert!(!body.contains("importProtocol"));
        assert!(!std::ptr::eq(
            busy_slot("/unity/inspect").unwrap().flag,
            busy_slot("/unity/cancel").unwrap().flag
        ));
        // コードが保存されていなくても同じ形で答え、有無を漏らさない（どのコードの証明とも合わない）。
        let (status, unset) = reply_parts(hello_reply(
            HelloSurface::Mcp,
            &mut hello_json(&first).as_bytes(),
            "",
        ));
        assert_eq!(status, 200);
        assert_ne!(proof_of(&unset), server_proof(PROOF_LABEL, "", &first));
        // 壊れた・短い・長い nonce と、上限を超える本文。
        for bad in [
            "{}".to_string(),
            "not json".into(),
            r#"{"nonce":12}"#.into(),
            format!(r#"{{"nonce":"{}"}}"#, "ab".repeat(31)),
            format!(r#"{{"nonce":"{}"}}"#, "ab".repeat(33)),
            format!(r#"{{"nonce":"{}"}}"#, "zz".repeat(32)),
        ] {
            let (status, body) = reply_parts(hello_reply(
                HelloSurface::Mcp,
                &mut bad.as_bytes(),
                AGENT_TOKEN,
            ));
            assert_eq!(status, 400, "{bad}: {body}");
        }
        let huge = format!(r#"{{"nonce":"{}"}}"#, "a".repeat(HELLO_BODY));
        assert_eq!(
            reply_parts(hello_reply(
                HelloSurface::Mcp,
                &mut huge.as_bytes(),
                AGENT_TOKEN
            ))
            .0,
            413
        );
    }

    #[test]
    fn hello_keeps_the_origin_method_switch_and_size_gates() {
        for surface in [HelloSurface::Mcp, HelloSurface::Unity] {
            assert_eq!(
                hello_gate(surface, "POST", None, true, None, Some(80)),
                Ok(())
            );
            assert_eq!(
                hello_gate(surface, "POST", Some(EXTENSION), true, None, Some(80))
                    .unwrap_err()
                    .0,
                403
            );
            assert_eq!(
                hello_gate(
                    surface,
                    "POST",
                    Some("https://example.com"),
                    true,
                    None,
                    None
                )
                .unwrap_err()
                .0,
                403
            );
            assert_eq!(
                hello_gate(surface, "GET", None, true, None, None)
                    .unwrap_err()
                    .0,
                405
            );
            assert_eq!(
                hello_gate(surface, "POST", None, false, None, Some(80))
                    .unwrap_err()
                    .0,
                403
            );
            assert_eq!(
                hello_gate(surface, "POST", None, true, None, Some(HELLO_BODY + 1))
                    .unwrap_err()
                    .0,
                413
            );
        }
        assert_eq!(hello_surface("/mcp/hello"), Some(HelloSurface::Mcp));
        assert_eq!(hello_surface("/unity/hello"), Some(HelloSurface::Unity));
        assert_eq!(hello_surface("/hello"), None);
        // 拡張の hello は接続鍵の証明。ペアリングコードには作らない（`extension_hello_*` のテスト）。
        assert_eq!(
            hello_surface("/extension/hello"),
            Some(HelloSurface::Extension)
        );
        assert!(crate::mcp_api::route("/mcp/hello").is_none());
        assert!(crate::unity_bridge::route("/unity/hello").is_none());
    }

    #[test]
    fn hello_is_rate_limited_per_surface() {
        let windows = Mutex::new([HelloWindow::default(); HELLO_SURFACES]);
        let now = 1_000_000_u64;
        for _ in 0..HELLO_PER_SECOND {
            assert!(hello_allowed(&windows, HelloSurface::Mcp, now));
        }
        assert!(!hello_allowed(&windows, HelloSurface::Mcp, now + 999));
        assert!(hello_allowed(&windows, HelloSurface::Unity, now + 999));
        assert!(hello_allowed(&windows, HelloSurface::Extension, now + 999));
        assert!(hello_allowed(&windows, HelloSurface::Mcp, now + 1000));
    }

    /// `start_receiver` と同じ順の受け口: hello は認証の前に `answer_hello` へ回し、
    /// `/mcp/*` は `mcp_api::gate` と `agent_lockout` で確かめる。
    fn spawn_agent_dispatcher(
        requests: std::sync::mpsc::Receiver<Request>,
        enabled: bool,
        guard: Arc<Mutex<ImportGuard>>,
    ) {
        static WINDOWS: Mutex<[HelloWindow; HELLO_SURFACES]> = Mutex::new(
            [HelloWindow {
                started_ms: 0,
                count: 0,
            }; HELLO_SURFACES],
        );
        std::thread::spawn(move || {
            for mut request in requests {
                let path = request.url().split('?').next().unwrap_or("").to_string();
                if let Some(surface) = hello_surface(&path) {
                    let access = HelloAccess {
                        enabled,
                        pinned: None,
                        key: AGENT_TOKEN.into(),
                    };
                    answer_hello(request, surface, access, &WINDOWS);
                    continue;
                }
                let checked = crate::mcp_api::gate(
                    request.method().as_str(),
                    request.url(),
                    header(&request, "Origin"),
                    header(&request, "Authorization"),
                    enabled,
                    AGENT_TOKEN,
                    false,
                );
                let response = match agent_lockout(&guard, MCP_GUARD_KEY, now_ms(), checked) {
                    Ok(_) => plain_json(200, r#"{"ok":true}"#.into()),
                    Err((status, message)) => mcp_error(status, message),
                };
                discard_body(&mut request);
                let _ = request.respond(response);
            }
        });
    }

    #[test]
    fn live_hello_answers_without_the_code_and_leaves_the_lockout_alone() {
        let guard = Arc::new(Mutex::new(ImportGuard::default()));
        let (addr, requests) = live_server();
        spawn_agent_dispatcher(requests, true, guard.clone());
        let nonce = [9u8; 32];
        let hello = |origin: Option<&str>| {
            exchange(
                addr,
                "POST",
                "/mcp/hello",
                origin,
                None,
                &hello_json(&nonce),
            )
        };
        // コードの無い hello は何度送っても締め出しに数えない。
        for _ in 0..AUTH_FAIL_LIMIT * 2 {
            let (status, body) = hello(None);
            assert_eq!(status, 200, "{body}");
            assert_eq!(
                proof_of(&body),
                crate::mcp_api::server_proof(crate::mcp_api::PROOF_LABEL, AGENT_TOKEN, &nonce)
            );
        }
        assert!(guard.lock().unwrap().failures.is_empty());
        assert_eq!(hello(Some(EXTENSION)).0, 403);
        // 間違ったコードで締め出しても、hello は答え続け、締め出しを解かない。
        for _ in 0..AUTH_FAIL_LIMIT {
            let (status, _) = exchange(
                addr,
                "POST",
                "/mcp/search_library",
                None,
                Some("Bearer nope"),
                "{}",
            );
            assert_eq!(status, 401);
        }
        assert_eq!(
            exchange(
                addr,
                "POST",
                "/mcp/search_library",
                None,
                Some("Bearer nope"),
                "{}"
            )
            .0,
            429
        );
        assert_eq!(hello(None).0, 200);
        assert!(guard.lock().unwrap().is_locked(MCP_GUARD_KEY, now_ms()));
        // 本文の途中で止まる hello も、受け口を待たせない。
        let mut stalled = TcpStream::connect(addr).unwrap();
        stalled
            .write_all(b"POST /mcp/hello HTTP/1.1\r\nContent-Length: 80\r\n\r\n{")
            .unwrap();
        let started = std::time::Instant::now();
        assert_eq!(hello(None).0, 200);
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(stalled);
    }

    #[test]
    fn live_hello_is_refused_while_the_surface_is_off() {
        let (addr, requests) = live_server();
        spawn_agent_dispatcher(
            requests,
            false,
            Arc::new(Mutex::new(ImportGuard::default())),
        );
        let (status, body) = exchange(
            addr,
            "POST",
            "/unity/hello",
            None,
            None,
            &hello_json(&[3u8; 32]),
        );
        assert_eq!(status, 403, "{body}");
        assert!(!body.contains("proof"));
    }

    const EXTENSION_KEY: &str = "fedcba9876543210fedcba9876543210";

    #[test]
    fn pair_hands_out_the_key_only_for_the_code_from_an_extension_origin() {
        let classify_pair = |origin: Option<&str>, auth: Option<&str>, pinned: Option<&str>| {
            classify(
                view("POST", "/pair", origin, auth),
                Access {
                    token: "ABCD2345",
                    key: Some(EXTENSION_KEY),
                    pinned,
                    locked: false,
                },
            )
        };
        assert!(matches!(
            classify_pair(Some(EXTENSION), Some("Bearer ABCD-2345"), None),
            Gate::Pair
        ));
        for (origin, auth, pinned, status) in [
            (Some(EXTENSION), Some("Bearer WXYZ-6789"), None, 401),
            (Some(EXTENSION), None, None, 401),
            (None, Some("Bearer ABCD-2345"), None, 403),
            (
                Some("https://booth.pm"),
                Some("Bearer ABCD-2345"),
                None,
                403,
            ),
            (
                Some("chrome-extension://pppppppppppppppppppppppppppppppp"),
                Some("Bearer ABCD-2345"),
                Some(EXTENSION),
                403,
            ),
        ] {
            assert!(
                matches!(classify_pair(origin, auth, pinned), Gate::Reject { status: actual, .. } if actual == status),
                "{origin:?} {auth:?} {status}"
            );
        }
        // GET の /pair は無い（Origin を付けない GET では受けない）。
        assert!(matches!(
            classify(
                view("GET", "/pair", Some(EXTENSION), Some("Bearer ABCD-2345")),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned: None,
                    locked: false,
                },
            ),
            Gate::Reject { status: 404, .. }
        ));
    }

    #[test]
    fn the_key_and_the_old_code_both_open_extension_routes_and_only_the_key_passes_a_lockout() {
        let health = |auth: &str, locked: bool| {
            classify(
                view("POST", "/health", Some(EXTENSION), Some(auth)),
                Access {
                    token: "ABCD2345",
                    key: Some(EXTENSION_KEY),
                    pinned: Some(EXTENSION),
                    locked,
                },
            )
        };
        let key = format!("Bearer {EXTENSION_KEY}");
        assert!(matches!(health(&key, false), Gate::Health));
        // 古い拡張（ストアの版はアプリより遅れることがある）は、今までどおりコードを送る。
        assert!(matches!(health("Bearer ABCD-2345", false), Gate::Health));
        assert!(matches!(
            health("Bearer fedcba9876543210fedcba9876543211", false),
            Gate::Reject { status: 401, .. }
        ));
        // 鍵は大文字にしたり区切ったりしたものを受けない（コードのような正規化をしない）。
        assert!(matches!(
            health("Bearer FEDCBA9876543210FEDCBA9876543210", false),
            Gate::Reject { status: 401, .. }
        ));
        // 締め出し中は、コードは確かめずに断り、128 ビットの鍵だけを通す。
        assert!(matches!(health(&key, true), Gate::Health));
        assert!(matches!(
            health("Bearer ABCD-2345", true),
            Gate::Reject { status: 429, .. }
        ));
        // 鍵がまだ無いときは、鍵らしい値でも通さない。
        assert!(matches!(
            classify(
                view("POST", "/health", Some(EXTENSION), Some(&key)),
                Access {
                    token: "ABCD2345",
                    key: None,
                    pinned: None,
                    locked: false,
                },
            ),
            Gate::Reject { status: 401, .. }
        ));
        // 鍵があっても、固定した Origin 以外からは通さない。
        assert!(matches!(
            classify(
                view(
                    "POST",
                    "/health",
                    Some("chrome-extension://pppppppppppppppppppppppppppppppp"),
                    Some(&key)
                ),
                Access {
                    token: "ABCD2345",
                    key: Some(EXTENSION_KEY),
                    pinned: Some(EXTENSION),
                    locked: false,
                },
            ),
            Gate::Reject { status: 403, .. }
        ));
    }

    #[test]
    fn regenerating_the_code_invalidates_the_key() {
        let connection = temp_db();
        assert!(db::extension_key(&connection).unwrap().is_none());
        let key = db::extension_key_or_create(&connection).unwrap();
        assert!(crate::mcp_api::token_ok(&key));
        // 同じコードで何度ペアリングしても同じ鍵（未送信の通知を鍵ごとに保留にしないため）。
        assert_eq!(db::extension_key_or_create(&connection).unwrap(), key);
        assert_eq!(
            db::extension_key(&connection).unwrap().as_deref(),
            Some(key.as_str())
        );
        db::set_extension_origin(&connection, EXTENSION).unwrap();
        db::regenerate_extension_token(&connection).unwrap();
        assert!(db::extension_key(&connection).unwrap().is_none());
        assert!(db::extension_origin(&connection).unwrap().is_none());
        let next = db::extension_key_or_create(&connection).unwrap();
        assert_ne!(next, key);
        // 保存したコードが壊れていて作り直したときも、前の鍵は使えなくなる。
        db::set_setting(&connection, "extension_token", "broken").unwrap();
        let _ = db::extension_token(&connection).unwrap();
        assert!(db::extension_key(&connection).unwrap().is_none());
        // 形の違う値は鍵として使わない。
        db::set_setting(&connection, "extension_key", "ABCD2345").unwrap();
        assert!(db::extension_key(&connection).unwrap().is_none());
    }

    #[test]
    fn extension_hello_proves_the_key_for_each_nonce_and_never_returns_it() {
        let first = [1u8; 32];
        let second = [2u8; 32];
        let (status, body) = reply_parts(hello_reply(
            HelloSurface::Extension,
            &mut hello_json(&first).as_bytes(),
            EXTENSION_KEY,
        ));
        assert_eq!(status, 200, "{body}");
        assert!(!body.contains(EXTENSION_KEY));
        let proof = proof_of(&body);
        assert_eq!(
            proof,
            crate::mcp_api::hmac_sha256(
                EXTENSION_KEY.as_bytes(),
                &[b"vrclibman-extension-server-proof-v1", &first]
            )
        );
        let (_, again) = reply_parts(hello_reply(
            HelloSurface::Extension,
            &mut hello_json(&second).as_bytes(),
            EXTENSION_KEY,
        ));
        assert_ne!(proof_of(&again), proof);
        // ラベルが違うので、AI エージェント・Unity の証明とは一致しない。
        for label in [
            crate::mcp_api::PROOF_LABEL,
            crate::unity_bridge::PROOF_LABEL,
        ] {
            assert_ne!(
                proof,
                crate::mcp_api::server_proof(label, EXTENSION_KEY, &first)
            );
        }
        // 鍵が無い（まだペアリングしていない・コードを作り直した）ときも同じ形で答え、有無を漏らさない。
        for missing in ["", "ABCD2345"] {
            let (status, unset) = reply_parts(hello_reply(
                HelloSurface::Extension,
                &mut hello_json(&first).as_bytes(),
                missing,
            ));
            assert_eq!(status, 200);
            let unset = proof_of(&unset);
            assert_ne!(unset, proof);
            assert_ne!(
                unset,
                crate::mcp_api::server_proof(EXTENSION_PROOF_LABEL, missing, &first)
            );
        }
    }

    #[test]
    fn extension_hello_keeps_the_extension_origin_rules() {
        const OTHER: &str = "chrome-extension://pppppppppppppppppppppppppppppppp";
        let official = format!("chrome-extension://{OFFICIAL_EXTENSION_ID}");
        let gate = |method: &str, origin: Option<&str>, pinned: Option<&str>, length| {
            hello_gate(
                HelloSurface::Extension,
                method,
                origin,
                true,
                pinned,
                length,
            )
        };
        assert_eq!(gate("POST", Some(EXTENSION), None, Some(80)), Ok(()));
        assert_eq!(
            gate("POST", Some(EXTENSION), Some(EXTENSION), Some(80)),
            Ok(())
        );
        assert_eq!(
            gate("POST", Some(&official), Some(EXTENSION), Some(80)),
            Ok(())
        );
        for (method, origin, pinned, length, status) in [
            ("POST", None, None, Some(80), 403),
            ("POST", Some("https://booth.pm"), None, Some(80), 403),
            ("POST", Some("null"), None, Some(80), 403),
            ("POST", Some(OTHER), Some(EXTENSION), Some(80), 403),
            ("GET", Some(EXTENSION), None, None, 405),
            ("POST", Some(EXTENSION), None, Some(HELLO_BODY + 1), 413),
        ] {
            assert_eq!(
                gate(method, origin, pinned, length).unwrap_err().0,
                status,
                "{method} {origin:?} {pinned:?}"
            );
        }
    }

    /// 拡張向けの受け口と同じ順: hello は認証の前に `answer_hello` へ回し、ほかは `classify` と締め出し。
    fn spawn_extension_dispatcher(
        requests: std::sync::mpsc::Receiver<Request>,
        guard: Arc<Mutex<ImportGuard>>,
    ) {
        static WINDOWS: Mutex<[HelloWindow; HELLO_SURFACES]> = Mutex::new(
            [HelloWindow {
                started_ms: 0,
                count: 0,
            }; HELLO_SURFACES],
        );
        std::thread::spawn(move || {
            for mut request in requests {
                let path = request.url().split('?').next().unwrap_or("").to_string();
                if let Some(surface) = hello_surface(&path) {
                    let access = HelloAccess {
                        enabled: true,
                        pinned: Some(EXTENSION.into()),
                        key: EXTENSION_KEY.into(),
                    };
                    answer_hello(request, surface, access, &WINDOWS);
                    continue;
                }
                let method = request.method().as_str().to_string();
                let url = request.url().to_string();
                let origin = header(&request, "Origin").map(str::to_string);
                let authorization = header(&request, "Authorization").map(str::to_string);
                let origin_key = origin.clone().unwrap_or_default();
                let now = now_ms();
                let locked = {
                    let mut guard = guard.lock().unwrap();
                    guard.is_locked(&origin_key, now) || guard.extension_failures_exhausted(now)
                };
                let gate = classify(
                    RequestView {
                        method: &method,
                        path: &url,
                        origin: origin.as_deref(),
                        authorization: authorization.as_deref(),
                    },
                    Access {
                        token: "ABCD2345",
                        key: Some(EXTENSION_KEY),
                        pinned: Some(EXTENSION),
                        locked,
                    },
                );
                if matches!(gate, Gate::Reject { status: 401, .. }) {
                    let mut guard = guard.lock().unwrap();
                    guard.record_failure(&origin_key, now);
                    guard.record_extension_failure(now);
                }
                discard_body(&mut request);
                let _ = request.respond(response_for(origin.as_deref(), gate, None));
            }
        });
    }

    fn exchange_head(addr: SocketAddr, request: &str) -> String {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut bytes = Vec::new();
        let _ = stream.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    }

    #[test]
    fn live_extension_hello_needs_an_extension_origin_and_leaves_the_lockout_alone() {
        let guard = Arc::new(Mutex::new(ImportGuard::default()));
        let (addr, requests) = live_server();
        spawn_extension_dispatcher(requests, guard.clone());
        let nonce = [7u8; 32];
        let hello = |origin: Option<&str>| {
            exchange(
                addr,
                "POST",
                "/extension/hello",
                origin,
                None,
                &hello_json(&nonce),
            )
        };
        let expected = crate::mcp_api::server_proof(EXTENSION_PROOF_LABEL, EXTENSION_KEY, &nonce);
        for _ in 0..AUTH_FAIL_LIMIT * 2 {
            let (status, body) = hello(Some(EXTENSION));
            assert_eq!(status, 200, "{body}");
            assert_eq!(proof_of(&body), expected);
        }
        assert!(guard.lock().unwrap().failures.is_empty());
        // Web ページ（Origin が拡張でない）・Origin の無いプロセス・固定した Origin 以外は断る。
        for origin in [
            None,
            Some("https://evil.example"),
            Some("chrome-extension://pppppppppppppppppppppppppppppppp"),
        ] {
            let (status, body) = hello(origin);
            assert_eq!(status, 403, "{origin:?}");
            assert!(!body.contains("proof"));
        }
        assert!(guard.lock().unwrap().failures.is_empty());
        // 間違ったコードで締め出しても、hello は答え続け、締め出しを解かない。鍵は締め出し中も通る。
        for _ in 0..AUTH_FAIL_LIMIT {
            let (status, _) = exchange(
                addr,
                "POST",
                "/health",
                Some(EXTENSION),
                Some("Bearer WXYZ-6789"),
                "",
            );
            assert_eq!(status, 401);
        }
        assert_eq!(
            exchange(
                addr,
                "POST",
                "/health",
                Some(EXTENSION),
                Some("Bearer ABCD-2345"),
                ""
            )
            .0,
            429
        );
        assert_eq!(hello(Some(EXTENSION)).0, 200);
        assert!(guard.lock().unwrap().is_locked(EXTENSION, now_ms()));
        assert_eq!(
            exchange(
                addr,
                "POST",
                "/health",
                Some(EXTENSION),
                Some(&format!("Bearer {EXTENSION_KEY}")),
                ""
            )
            .0,
            200
        );
        // 拡張の preflight と応答には、ほかの拡張向けの受け口と同じ CORS のヘッダーが付く。
        let preflight = exchange_head(
            addr,
            &format!(
                "OPTIONS /extension/hello HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {EXTENSION}\r\nAccess-Control-Request-Method: POST\r\nContent-Length: 0\r\n\r\n"
            ),
        );
        assert!(preflight.starts_with("HTTP/1.1 204"), "{preflight}");
        assert!(preflight.contains(&format!("Access-Control-Allow-Origin: {EXTENSION}")));
        let body = hello_json(&nonce);
        let answered = exchange_head(
            addr,
            &format!(
                "POST /extension/hello HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {EXTENSION}\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        );
        assert!(answered.contains(&format!("Access-Control-Allow-Origin: {EXTENSION}")));
    }

    #[test]
    fn rotating_extension_origins_hit_the_global_budget_and_stay_bounded() {
        let mut guard = ImportGuard::default();
        let now = 9_000_000_u64;
        let origin = |index: usize| {
            let id: String = format!("{index:032x}")
                .bytes()
                .map(|byte| match byte {
                    b'0'..=b'9' => (b'a' + (byte - b'0')) as char,
                    other => (b'k' + (other - b'a')) as char,
                })
                .collect();
            format!("chrome-extension://{id}")
        };
        for index in 0..EXTENSION_FAIL_BUDGET as usize {
            assert!(!guard.extension_failures_exhausted(now));
            guard.record_failure(&origin(index), now);
            guard.record_extension_failure(now);
        }
        // 1 回ずつ別の Origin でも、全体の上限で締め出す。区切りが変われば戻る。
        assert!(guard.extension_failures_exhausted(now + 1));
        assert!(!guard.extension_failures_exhausted(now + AUTH_LOCK_SECS * 1000));
        // 記録する相手の数には上限がある。締め出し中の相手は追い出さない。
        let locked = origin(100_000);
        for _ in 0..AUTH_FAIL_LIMIT {
            guard.record_failure(&locked, now);
        }
        for index in 0..GUARD_ENTRIES * 4 {
            guard.record_failure(&origin(index), now + 1 + index as u64);
        }
        assert!(guard.failures.len() <= GUARD_ENTRIES);
        assert!(guard.is_locked(&locked, now + 10));
    }

    fn exchange(
        addr: SocketAddr,
        method: &str,
        path: &str,
        origin: Option<&str>,
        authorization: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: {}\r\n",
            body.len()
        );
        if let Some(origin) = origin {
            request.push_str(&format!("Origin: {origin}\r\n"));
        }
        if let Some(authorization) = authorization {
            request.push_str(&format!("Authorization: {authorization}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(body);
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => bytes.extend_from_slice(&chunk[..read]),
            }
        }
        let text = String::from_utf8_lossy(&bytes).to_string();
        let status = text
            .split_whitespace()
            .nth(1)
            .unwrap_or("0")
            .parse()
            .unwrap_or(0);
        let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
        (status, body)
    }

    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir() -> Temp {
        let path = std::env::temp_dir().join(format!(
            "vrclibman-link-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Temp(path)
    }

    fn temp_db() -> rusqlite::Connection {
        let dir = temp_dir();
        let connection = db::open(&dir.0.join("library.sqlite")).unwrap();
        std::mem::forget(dir);
        connection
    }

    fn row(
        connection: &rusqlite::Connection,
        booth_id: &str,
    ) -> (i64, Option<String>, Option<String>) {
        connection
            .query_row(
                "SELECT needs_review, category, extracted_at FROM products WHERE booth_id = ?1",
                [booth_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    }
}

#[cfg(test)]
mod companion_tests {
    use super::*;
    #[test]
    fn product_status_has_the_same_authentication_boundary() {
        let extension = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let access = || Access {
            token: "ABCD2345",
            key: None,
            pinned: Some(extension),
            locked: false,
        };
        let view = |origin, authorization| RequestView {
            method: "POST",
            path: "/product-status",
            origin,
            authorization,
        };
        assert!(matches!(
            classify(view(Some(extension), Some("Bearer ABCD2345")), access()),
            Gate::ProductStatus
        ));
        assert!(matches!(
            classify(view(Some(extension), None), access()),
            Gate::Reject { status: 401, .. }
        ));
        assert!(matches!(
            classify(
                view(Some("https://booth.pm"), Some("Bearer ABCD2345")),
                access()
            ),
            Gate::Reject { status: 403, .. }
        ));
        assert!(matches!(
            classify(
                view(
                    Some("chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
                    Some("Bearer ABCD2345")
                ),
                access()
            ),
            Gate::Reject { status: 403, .. }
        ));
    }
    #[test]
    fn durable_delivery_receipt_is_replayable_without_a_source_file() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            .unwrap();
        assert!(!delivery_received(&c, "notification-1").unwrap());
        record_delivery(&c, "notification-1").unwrap();
        assert!(delivery_received(&c, "notification-1").unwrap());
        // 別の拡張が独立に発行した通知 ID は同じ再送とは判別できない。
        assert!(!delivery_received(&c, "notification-2").unwrap());
        record_delivery(&c, "notification-1").unwrap();
        let count: i64 = c
            .query_row("SELECT COUNT(*) FROM settings", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    /// 拡張から自動整理を切り替えても、利用者が選んだアバター見出しの表示は残る。
    #[test]
    fn toggling_route_downloads_keeps_the_avatar_hero_setting() {
        let connection = crate::db::open_memory().unwrap();
        crate::db::update_settings(
            &connection,
            &crate::model::SettingsPatch {
                avatar_hero: Some("large".into()),
                preview_pane_width: Some(720),
                ..Default::default()
            },
        )
        .unwrap();
        let library = tempfile::tempdir().unwrap();
        let library_path = library.path().to_string_lossy().to_string();
        crate::db::update_settings(
            &connection,
            &crate::model::SettingsPatch {
                library_folder: Some(library_path.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        save_route_downloads(&connection, true).unwrap();
        let on = crate::db::settings(&connection).unwrap();
        assert!(on.route_downloads);
        assert_eq!(on.avatar_hero, "large");
        assert_eq!(on.preview_pane_width, 720);
        assert_eq!(on.library_folder, library_path);
        save_route_downloads(&connection, false).unwrap();
        let off = crate::db::settings(&connection).unwrap();
        assert!(!off.route_downloads);
        assert_eq!(off.avatar_hero, "large");
        assert_eq!(off.preview_pane_width, 720);
        let production = include_str!("local_import.rs")
            .split("mod tests")
            .next()
            .unwrap();
        assert!(!production.contains("avatar_hero: crate::model::DEFAULT_AVATAR_HERO"));
    }
}
