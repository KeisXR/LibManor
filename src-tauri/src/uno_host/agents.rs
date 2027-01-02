//! MCP for the native desktop. The relay reads the token on every request.
//! The UI gets status and configuration snippets, never a bearer credential.
use super::*;
use crate::{agent_setup, mcp_api};
use std::path::Path;

pub(super) fn reset(conn: &mut rusqlite::Connection, root: &Path) -> Result<(), String> {
    if mcp_api::enabled(conn)? {
        db::set_setting(conn, "mcp_enabled", "0")?;
    }
    mcp_api::sync_token_file(conn, root)
}

pub(super) fn shutdown(app: &AppHandle, root: &Path) {
    app.state::<Receivers>().set(Link::Mcp, false);
    app.state::<unity_handoff::Registry>().cancel_mcp();
    if let Ok(mut conn) = database(&app.state::<AppState>()) {
        let _ = reset(&mut conn, root);
    }
}

fn command() -> Result<String, String> {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.into_os_string().into_string().ok())
        .ok_or_else(|| "連携用ホストの場所を確認できません。".into())
}

fn status(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let conn = database(&state)?;
    let enabled = app.state::<Receivers>().enabled(Link::Mcp) && mcp_api::enabled(&conn)?;
    let permissions = mcp_api::permissions(&conn)?;
    drop(conn);
    let trial = app.try_state::<Trial>().is_some();
    Ok(json!({"enabled":enabled, "permissions":permissions,
        "command":command()?, "argument":if trial {"--mcp"} else {"--mcp-dev"},
        "extensionEnabled":extension::listening(app), "canConfigure":trial,
        "port":enabled.then(|| extension::port(app))}))
}

fn clients(root: &Path) -> Result<(agent_setup::Env, bool), String> {
    if cfg!(debug_assertions) && std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some() {
        let home = root.join("test-home");
        return Ok((
            agent_setup::Env {
                app_config: home.join("Roaming"),
                local_config: home.join("Local"),
                claude_msix_roaming: vec![],
                home,
            },
            false,
        ));
    }
    Ok((
        agent_setup::Env::current().ok_or("ホームフォルダが見つかりません。")?,
        true,
    ))
}

fn configure(root: &Path, op: &str, request: &Value) -> Result<Value, String> {
    use agent_setup::{ConfigState, SkillState};
    let (env, allow_cli) = clients(root)?;
    let exe = command()?;
    let version = env!("CARGO_PKG_VERSION");
    if op == "agentClients" {
        return Ok(json!(agent_setup::selected_statuses(
            &env, &exe, version, None, allow_cli
        )));
    }
    let id = request["id"]
        .as_str()
        .ok_or("エージェントを選んでください。")?;
    let add = request["add"].as_bool().ok_or("操作を選んでください。")?;
    let client = agent_setup::selected_statuses(&env, &exe, version, Some(id), allow_cli)
        .pop()
        .ok_or("このエージェントには対応していません。")?;
    if !client.installed {
        return Err("対象のエージェントを確認できません。".into());
    }
    let changed = "設定が変わりました。もう一度状態を確認してください。";
    if op == "agentConfig" {
        // Do not remove 2.x or third party entries. Replacing another install
        // requires a separate explicit choice, including after a folder move.
        if request["expected"] != json!(client.config) {
            return Err(changed.into());
        }
        let valid = match client.config {
            ConfigState::None => add,
            ConfigState::Current => !add,
            ConfigState::OtherPath => add && request["replace"] == true,
            _ => false,
        };
        if !client.automatic || !valid {
            return Err("登録先を確認してください。ほかの設定は削除できません。".into());
        }
        return Ok(json!(agent_setup::change_config(&env, id, &exe, add)?));
    }
    if op != "agentSkill" || request["expected"] != json!(client.skill) {
        return Err(changed.into());
    }
    if !matches!(
        (client.skill, add),
        (SkillState::None | SkillState::Outdated, true) | (SkillState::Current, false)
    ) {
        return Err("この手順書は変更できません。".into());
    }
    let source = Path::new(&exe)
        .with_file_name("agent-skill")
        .join("vrclibman");
    #[cfg(debug_assertions)]
    let source = if !allow_cli && !source.is_dir() {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("agent-skill/vrclibman")
    } else {
        source
    };
    Ok(json!(agent_setup::change_skill(
        &env, id, &source, version, add
    )?))
}

pub(super) fn execute(
    app: &AppHandle,
    root: &Path,
    op: &str,
    req: &Value,
) -> Result<Value, String> {
    if op == "mcpStatus" {
        return status(app);
    }
    if op != "agentClients" && req["confirmed"] != true {
        return Err("操作内容を確認してください。".into());
    }
    let active = app.state::<Receivers>();
    let state = app.state::<AppState>();
    let enabled = active.enabled(Link::Mcp);
    if op == "mcpSettings" {
        let next = req["enabled"]
            .as_bool()
            .ok_or("連携の状態を選んでください。")?;
        if next {
            let permissions: mcp_api::McpPermissions =
                serde_json::from_value(req["permissions"].clone())
                    .map_err(|_| "許可する操作を確認してください。")?;
            if permissions.download.is_allowed() && !extension::listening(app) {
                return Err("BOOTH のダウンロードは先にインポート画面から拡張機能の受信を開始してください。".into());
            }
            start_receiver(app)?;
            let mut conn = database(&state)?;
            let previous = mcp_api::permissions(&conn)?;
            if !enabled {
                // Never reuse a previous launch's credential, even after a crash.
                mcp_api::regenerate(&conn, root)?;
            }
            if let Err(e) = mcp_api::save(&mut conn, root, true, &permissions) {
                active.set(Link::Mcp, false);
                app.state::<unity_handoff::Registry>().cancel_mcp();
                let _ = reset(&mut conn, root);
                return Err(e);
            }
            if !permissions.allow_unity_import
                || previous.include_adult && !permissions.include_adult
            {
                app.state::<unity_handoff::Registry>().cancel_mcp();
            }
            active.set(Link::Mcp, true);
        } else {
            active.set(Link::Mcp, false);
            app.state::<unity_handoff::Registry>().cancel_mcp();
            reset(&mut *database(&state)?, root)?;
        }
        return status(app);
    }
    if !enabled || !mcp_api::enabled(&*database(&state)?)? {
        return Err("先に AI エージェント連携をオンにしてください。".into());
    }
    if op == "mcpRenew" {
        app.state::<unity_handoff::Registry>().cancel_mcp();
        let mut conn = database(&state)?;
        if let Err(error) = mcp_api::regenerate(&conn, root) {
            active.set(Link::Mcp, false);
            let _ = reset(&mut conn, root);
            return Err(error);
        }
        drop(conn);
        return status(app);
    }
    if app.try_state::<Trial>().is_none() {
        return Err("開発用ライブラリでは手動設定を使ってください。".into());
    }
    configure(root, op, req)
}
