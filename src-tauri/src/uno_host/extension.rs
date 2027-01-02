//! WinUI's controls for the existing authenticated extension receiver.
//! The receiver is opt-in. Pairing, command execution and file placement stay in 2.x services.
use super::*;

pub(super) fn listening(app: &AppHandle) -> bool {
    app.state::<Receivers>().enabled(Link::Extension)
}

pub(super) fn port(app: &AppHandle) -> u16 {
    app.state::<Receivers>().port()
}

pub(super) fn can_incremental(conn: &rusqlite::Connection) -> Result<bool, String> {
    Ok(integration::status(conn)?.library_complete && db::library_stats(conn)?.products > 0)
}

pub(super) fn status(app: &AppHandle, connection_only: bool) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let listening = listening(app);
    let conn = database(&state)?;
    let mut info = integration::status(&conn)?;
    info.extension_bridge_connected = listening && state.extension_bridge.is_connected();
    if connection_only {
        return Ok(json!({"listening":listening, "integration":info}));
    }
    let port = port(app);
    let settings = db::settings(&conn)?;
    let stats = db::library_stats(&conn)?;
    let products = stats.products;
    let count = db::browser_auto_pending(&conn)?.len();
    Ok(json!({
        "integration":info,"folder":settings.library_folder,"remote":settings.remote_library_folder,
        "listening":listening,"port":if listening {Some(port)} else {None},
        "unityListening":unity_listening(app),
        "mcpListening":app.state::<Receivers>().enabled(Link::Mcp),
        "routeDownloads":settings.route_downloads,"interval":db::booth_page_interval_ms(&conn)?,
        "stats":stats,"products":products,"canIncremental":info.library_complete && products > 0,
        "classificationCount":count,"staleCount":db::classification_status(&conn)?.stale_count
    }))
}

pub(super) fn pairing_code(app: &AppHandle) -> Result<Value, String> {
    // The socket can also be open for Unity or MCP alone. Never start it
    // or opt in to extension traffic as a side effect of copying the code.
    if !listening(app) || !app.state::<Receivers>().listening()? {
        return Err("先に拡張機能の受信を開始してください。".into());
    }
    let state = app.state::<AppState>();
    let code = current_code(&*database(&state)?)?;
    Ok(json!({"code":code}))
}

fn current_code(conn: &rusqlite::Connection) -> Result<String, String> {
    // extension_token repairs damaged state by invalidating the old key.
    // Copy must never do that. Only a first pairing may create a code.
    let invalid = "ペアリングコードを確認できません。未送信の通知を確認してから、コードを作り直してください。";
    let code = match db::setting(conn, "extension_token")? {
        Some(value) if local_import::stored_token_ok(&value) => value,
        Some(_) => return Err(invalid.into()),
        None => {
            let value = local_import::generate_token();
            let created = conn
                .execute(
                    "INSERT INTO settings(key,value) SELECT 'extension_token', ?1
                     WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key IN
                         ('extension_token','extension_key','extension_origin'))",
                    [&value],
                )
                .map_err(|_| invalid)?;
            if created != 1 {
                return Err(invalid.into());
            }
            value
        }
    };
    Ok(local_import::display_token(&code))
}

pub(super) fn route(app: &AppHandle, state: &AppState, request: &Value) -> Result<Value, String> {
    let enabled = request["enabled"]
        .as_bool()
        .ok_or("自動整理の設定を選んでください。")?;
    if !listening(app) {
        return Err("先に拡張機能の受信を開始してください。".into());
    }
    let before = db::settings(&*database(state)?)?;
    if enabled {
        if request["confirmed"] != true || request["folder"] != before.library_folder {
            return Err("保存先を確認してから自動整理をオンにしてください。".into());
        }
        check_folder(&before.library_folder)?;
    }
    let conn = database(state)?;
    if enabled && db::settings(&conn)?.library_folder != before.library_folder {
        return Err("保存先が変更されました。もう一度確認してください。".into());
    }
    let saved = db::update_settings(
        &conn,
        &model::SettingsPatch {
            route_downloads: Some(enabled),
            ..Default::default()
        },
    )?;
    drop(conn);
    if saved.route_downloads != before.route_downloads {
        state.extension_bridge.notify_route_changed();
    }
    Ok(json!({"enabled":saved.route_downloads}))
}

fn check_folder(folder: &str) -> Result<(), String> {
    let path = std::path::Path::new(folder);
    if !path.is_absolute() || !path.is_dir() {
        return Err("「インポート」で使用できる保存先フォルダーを指定してください。".into());
    }
    Ok(())
}

pub(super) fn check_download(state: &AppState, request: &Value) -> Result<(), String> {
    let settings = db::settings(&*database(state)?)?;
    check_folder(&settings.library_folder)?;
    if !settings.route_downloads {
        return Err("「インポート」でダウンロードの自動整理をオンにしてください。".into());
    }
    if !state.extension_bridge.is_connected() {
        return Err("「インポート」で拡張機能の接続を確認してください。".into());
    }
    if request["confirmed"] != true || request["folder"] != settings.library_folder {
        return Err("ダウンロードする1件と保存先をもう一度確認してください。".into());
    }
    Ok(())
}

pub(super) fn options(state: &AppState, id: &str) -> Result<Value, String> {
    let conn = database(state)?;
    let product = db::browser_auto_pending(&conn)?
        .into_iter()
        .find(|p| p.booth_id == id)
        .ok_or("この商品は分類待ちではありません。一覧を読み直してください。")?;
    let mut genres = Vec::new();
    for kind in ["asset", "world"] {
        for (key, label) in genre::kind_genres(kind).unwrap_or_default() {
            genres.push(json!({"kind":kind,"key":key,"label":label}));
        }
    }
    Ok(
        json!({"product":product,"linksLocked":db::require_product(&conn,id)?.links_locked,
        "suggestion":db::product_genre_suggestion(&conn,id)?,
        "avatars":db::product_avatar_suggestions(&conn,id)?, "genres":genres}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copying_a_pairing_code_never_repairs_or_replaces_an_existing_pairing() {
        let conn = db::open_memory().unwrap();
        let first = current_code(&conn).unwrap();
        assert!(local_import::stored_token_ok(&first));
        let key = db::extension_key_or_create(&conn).unwrap();
        assert!(current_code(&conn).unwrap() == first);
        assert!(db::extension_key(&conn).unwrap().as_ref() == Some(&key));

        conn.execute("DELETE FROM settings WHERE key='extension_token'", [])
            .unwrap();
        assert!(current_code(&conn).is_err());
        assert!(db::setting(&conn, "extension_token").unwrap().is_none());
        assert!(db::extension_key(&conn).unwrap().as_ref() == Some(&key));
        db::clear_extension_key(&conn).unwrap();
        for field in ["extension_token", "extension_key", "extension_origin"] {
            db::set_setting(&conn, field, "").unwrap();
            assert!(current_code(&conn).is_err());
            assert!(db::setting(&conn, field).unwrap().as_deref() == Some(""));
            conn.execute("DELETE FROM settings WHERE key=?1", [field])
                .unwrap();
            assert!(db::setting(&conn, "extension_token").unwrap().is_none());
        }
    }
}
