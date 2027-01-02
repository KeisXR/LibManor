//! Sync server registration. Never cache the pasted value or echo Git,
//! Forgejo, or credential-helper messages across the host boundary.
use super::{CHANGED, FAILED, Source, Trial, config_digest, isolated, projects, revision};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use vcc_git_sync::{
    autosync::{AutoSettings, settings_path},
    connection::ConnectionString,
    credentials::CredentialStore,
    forgejo::{DEFAULT_OWNER, normalize_passphrase, server_base},
    process,
    registry::RegistryOptions,
    service::{AppService, TokenState},
    transport::{Transport, root_url_key, token_transport},
};

const INVALID_URL: &str = "サーバーのアドレスを確認してください。認証情報、空白、クエリを含まない https:// または http:// の URL を入力してください。";
const INVALID_USER: &str =
    "ユーザー名を確認してください。英数字、ハイフン、ピリオド、下線を使用できます。";
const INVALID_CONNECTION: &str =
    "接続文字列を読み取れません。vccsync1: で始まる文字列全体を貼り付けてください。";
const INVALID_SETTINGS: &str = "同期設定を読み取れません。通常版で設定を確認してください。";
const HELPER: &str =
    "Git の資格情報を安全に保存できません。Git Credential Manager の設定を確認してください。";
const UNCONFIRMED: &str = "登録の変更結果を確認できません。登録状態を読み直してください。";
const HTTP_DENIED: &str = "このサーバーへの接続には HTTPS を使うか、このサーバーに限って暗号化されていない HTTP を許可してください。";
const INVALID_CODE: &str = "サーバーに表示された英数字のペアリングコードを入力してください。";
const PAIR_FAILED: &str = "登録を確認できません。アドレスとコードの有効期限を確認してください。サーバーにトークンだけが作成された場合は、サーバーの設定から削除できます。";
const CONNECT_FAILED: &str = "接続文字列での登録を確認できません。トークンの有効期限や権限、Git の資格情報ストアを確認してください。";

pub(super) struct Review {
    revision: String,
    when: Instant,
    snapshot: Snapshot,
    registered: bool,
    preview: Option<Destination>,
}

#[derive(PartialEq)]
pub(super) struct Snapshot {
    path: PathBuf,
    config: [u8; 32],
    settings: Option<[u8; 32]>,
}

pub(super) fn address(raw: &str) -> Result<String, String> {
    let base = server_base(raw).map_err(|_| INVALID_URL)?;
    let url = url::Url::parse(&base).map_err(|_| INVALID_URL)?;
    // Git and the HTTP client must agree with the engine about the site.
    let key = root_url_key(&base).ok_or(INVALID_URL)?;
    if base.chars().any(|c| c.is_control() || c.is_whitespace())
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str().is_none_or(|h| h.starts_with('-'))
        || root_url_key(url.as_str()).as_ref() != Some(&key)
    {
        return Err(INVALID_URL.into());
    }
    Ok(base)
}

fn user(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
    {
        return Err(INVALID_USER.into());
    }
    Ok(name)
}

// AppService falls back to defaults on a parse error. Never overwrite
// unreadable settings or ask a helper about a malformed saved endpoint.
pub(super) fn read(opts: &RegistryOptions) -> Result<(Snapshot, AutoSettings), String> {
    let path = settings_path(&opts.config_path);
    let (digest, settings) = match path.symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (None, AutoSettings::default()),
        Ok(meta) if meta.is_file() && !meta.is_symlink() => {
            let bytes = fs::read(&path).map_err(|_| INVALID_SETTINGS)?;
            let settings: AutoSettings =
                serde_json::from_slice(&bytes).map_err(|_| INVALID_SETTINGS)?;
            if !settings.server_url.is_empty() {
                let base = address(&settings.server_url).map_err(|_| INVALID_SETTINGS)?;
                token_transport(&base, &settings.plain_http_allowed)
                    .map_err(|_| INVALID_SETTINGS)?;
            }
            if !settings.username.is_empty()
                && user(&settings.username).ok() != Some(settings.username.as_str())
            {
                return Err(INVALID_SETTINGS.into());
            }
            (Some(Sha256::digest(bytes).into()), settings)
        }
        _ => return Err(INVALID_SETTINGS.into()),
    };
    Ok((
        Snapshot {
            path,
            config: config_digest(opts)?,
            settings: digest,
        },
        settings,
    ))
}

#[derive(PartialEq)]
enum Method {
    Pair,
    Save,
    Connect([u8; 32]),
}

#[derive(PartialEq)]
struct Destination {
    method: Method,
    url: String,
    username: String,
    allow: bool,
    transport: Transport,
}

impl Destination {
    fn parse(req: &Value, operation: &str, settings: &AutoSettings) -> Result<Self, String> {
        let allow = req["allowPlainHttp"].as_bool().ok_or(CHANGED)?;
        let (method, url, username) = match operation {
            "serverConnect" => {
                let raw = req["connection"].as_str().ok_or(INVALID_CONNECTION)?;
                let parts = ConnectionString::parse(raw).map_err(|_| INVALID_CONNECTION)?;
                let token = parts.token();
                if token.len() < 8
                    || token.chars().any(|c| c.is_control() || c.is_whitespace())
                    || parts.url().contains(token)
                    || parts.username().contains(token)
                {
                    return Err(INVALID_CONNECTION.into());
                }
                (
                    Method::Connect(Sha256::digest(raw.as_bytes()).into()),
                    address(parts.url())?,
                    user(parts.username())?.to_owned(),
                )
            }
            "serverPair" | "serverSave" => {
                let url = address(req["serverUrl"].as_str().ok_or(INVALID_URL)?)?;
                let name = req["username"].as_str().unwrap_or("").trim();
                let method = if operation == "serverPair" {
                    Method::Pair
                } else {
                    Method::Save
                };
                let username = if method == Method::Pair && name.is_empty() {
                    DEFAULT_OWNER
                } else {
                    user(name)?
                };
                (method, url, username.to_owned())
            }
            _ => return Err(CHANGED.into()),
        };
        let mut allowed = settings.plain_http_allowed.clone();
        if allow {
            allowed.push(url.clone())
        }
        let transport = token_transport(&url, &allowed).map_err(|_| HTTP_DENIED)?;
        Ok(Self {
            method,
            url,
            username,
            allow,
            transport,
        })
    }

    fn view(&self) -> Value {
        let transport = match self.transport {
            Transport::Https => "https",
            Transport::LanHttp => "lan-http",
            Transport::AllowedHttp => "allowed-http",
        };
        json!({"serverUrl":self.url,"username":self.username,"transport":transport})
    }
}

fn state_view(state: &TokenState, revision: &str) -> Value {
    let check = match &state.check {
        None => "",
        Some(report) if !report.reachable => "offline",
        Some(report) if report.ok() => "ok",
        Some(_) => "warning",
    };
    json!({"serverUrl":state.server_url,"username":state.username,"registered":state.registered,
        "signedIn":state.signed_in,"helperProblem":state.helper_problem.is_some(),"transport":state.transport,
        "plainHttpAllowed":state.plain_http_allowed,"revision":revision,"check":check})
}

pub(super) fn service(opts: &RegistryOptions) -> Result<AppService, String> {
    process::hide_child_consoles();
    process::use_standard_tool_dirs();
    Ok(AppService::new(
        opts.clone(),
        std::env::current_exe().map_err(|_| FAILED)?,
    ))
}

impl Review {
    fn current(&self, req: &Value, snapshot: &Snapshot) -> bool {
        req["revision"] == self.revision
            && self.when.elapsed() < Duration::from_secs(300)
            && self.snapshot == *snapshot
    }

    fn approved(
        &self,
        req: &Value,
        snapshot: &Snapshot,
        settings: &AutoSettings,
    ) -> Result<Option<Destination>, String> {
        if req["confirmed"] != true || !self.current(req, snapshot) {
            return Err(CHANGED.into());
        }
        if req["action"] == "serverForget" {
            if !self.registered || settings.server_url.is_empty() || settings.username.is_empty() {
                return Err(CHANGED.into());
            }
            return Ok(None);
        }
        let target = Destination::parse(req, req["action"].as_str().ok_or(CHANGED)?, settings)?;
        if self.preview.as_ref() != Some(&target) {
            return Err(CHANGED.into());
        }
        Ok(Some(target))
    }
}

fn apply(
    service: &AppService,
    req: &Value,
    target: Option<Destination>,
) -> Result<TokenState, String> {
    let Some(target) = target else {
        if !service.token_state().registered {
            return Err(CHANGED.into());
        }
        let state = service.token_forget().map_err(|_| UNCONFIRMED)?;
        if state.registered {
            return Err(UNCONFIRMED.into());
        }
        return Ok(state);
    };
    let Destination {
        method,
        url,
        username,
        allow,
        ..
    } = target;
    if method != Method::Save {
        CredentialStore::default()
            .check_helper()
            .map_err(|_| HELPER)?;
    }
    let state = match method {
        Method::Pair => {
            let code = req["passphrase"].as_str().unwrap_or("");
            if normalize_passphrase(code).is_none() {
                return Err(INVALID_CODE.into());
            }
            service
                .pair(&url, Some(&username), code, allow)
                .map_err(|_| PAIR_FAILED)?
                .state
        }
        Method::Connect(_) => service
            .connect_with(req["connection"].as_str().ok_or(INVALID_CONNECTION)?, allow)
            .map_err(|_| CONNECT_FAILED)?,
        Method::Save => service
            .set_server_with(&url, &username, allow)
            .map_err(|_| UNCONFIRMED)?,
    };
    if state.server_url != url
        || state.username != username
        || method != Method::Save && !state.registered
    {
        return Err(UNCONFIRMED.into());
    }
    Ok(state)
}

pub(super) fn dispatch(
    app: &AppHandle,
    req: &Value,
    active: bool,
    pending: &mut Option<Review>,
) -> Result<Value, String> {
    let action = req["action"].as_str().unwrap_or_default();
    let previous = if action == "serverPreview" {
        if let Some(review) = pending.as_mut() {
            review.preview = None
        }
        None
    } else {
        pending.take()
    };
    if app.try_state::<Trial>().is_none() || isolated() {
        return Err("分離した確認用の環境では同期サーバーと資格情報にアクセスできません。".into());
    }
    if active {
        return Err("同期を停止してからサーバーの登録を確認してください。".into());
    }
    if !req["id"].is_null() {
        return Err(CHANGED.into());
    }
    let source = app.try_state::<Source>().ok_or(FAILED)?;
    let _lease = crate::library_migration::sync_lease(source.0.parent().ok_or(FAILED)?)
        .map_err(|_| "通常版、Preview、旧版をトレイからも終了して、もう一度お試しください。")?;
    let opts = projects::sync_options().map_err(|_| FAILED)?;
    let (snapshot, settings) = read(&opts)?;
    match action {
        "serverState" => {
            let service = service(&opts)?;
            let revision = revision()?;
            // No saved site means there is no registration to forget. Do not
            // fall back to looking up credentials for an unrelated project.
            let result = if settings.server_url.is_empty() {
                json!({"serverUrl":"","username":"","registered":false,"signedIn":false,
                "helperProblem":CredentialStore::default().check_helper().is_err(),"transport":"",
                "plainHttpAllowed":false,"revision":revision,"check":""})
            } else {
                state_view(&service.token_state(), &revision)
            };
            if read(&opts)?.0 != snapshot {
                return Err(CHANGED.into());
            }
            *pending = Some(Review {
                revision,
                when: Instant::now(),
                snapshot,
                registered: result["registered"] == true,
                preview: None,
            });
            Ok(result)
        }
        "serverPreview" => {
            let review = pending
                .as_mut()
                .filter(|r| r.current(req, &snapshot))
                .ok_or(CHANGED)?;
            let dest =
                Destination::parse(req, req["operation"].as_str().ok_or(CHANGED)?, &settings)?;
            let view = dest.view();
            review.preview = Some(dest);
            Ok(view)
        }
        _ => {
            let review = previous.ok_or(CHANGED)?;
            let target = review.approved(req, &snapshot, &settings)?;
            let state = apply(&service(&opts)?, req, target)?;
            Ok(state_view(&state, ""))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcc_git_sync::forgejo::AccessReport;

    fn preview(req: &Value) -> Result<Value, String> {
        Destination::parse(req, "serverConnect", &AutoSettings::default()).map(|d| d.view())
    }

    #[test]
    fn pasted_connection_previews_only_validated_public_fields() {
        let secret = "sample-token";
        let mut req = json!({"connection":ConnectionString::new("https://forge.example.test/sub","alice",secret).encode(),"allowPlainHttp":false});
        assert_eq!(
            preview(&req).unwrap(),
            json!({"serverUrl":"https://forge.example.test/sub/","username":"alice","transport":"https"})
        );
        for (site, name) in [
            ("https://name:sample-token@forge.example.test/", "alice"),
            ("https://forge.example.test/?token=sample-token", "alice"),
            ("https://forge.example.test/sample-token", "alice"),
            ("https://forge.example.test/", "sample-token"),
            (
                "https://forge.example.test/",
                "alice\npassword=sample-token",
            ),
            ("https://forge.example.test/", "alice:pass"),
            ("https://forge.example.test\\other", "alice"),
        ] {
            req["connection"] = json!(ConnectionString::new(site, name, secret).encode());
            let error = preview(&req).unwrap_err();
            assert!(!error.contains(secret));
        }
        req["connection"] = json!("vccsync1:sample-token");
        assert_eq!(preview(&req).unwrap_err(), INVALID_CONNECTION);
    }

    #[test]
    fn transport_and_default_owner_follow_the_sync_engine() {
        let mut req =
            json!({"serverUrl":"http://forge.example.test","username":"","allowPlainHttp":false});
        let mut settings = AutoSettings::default();
        assert!(Destination::parse(&req, "serverPair", &settings).is_err());
        req["allowPlainHttp"] = json!(true);
        let target = Destination::parse(&req, "serverPair", &settings).unwrap();
        assert_eq!(target.username, DEFAULT_OWNER);
        assert_eq!(target.transport, Transport::AllowedHttp);
        assert!(Destination::parse(&req, "serverSave", &settings).is_err());
        req["allowPlainHttp"] = json!(false);
        settings.plain_http_allowed.push(target.url);
        assert_eq!(
            Destination::parse(&req, "serverPair", &settings)
                .unwrap()
                .transport,
            Transport::AllowedHttp
        );
        req["serverUrl"] = json!("http://other.example.test/");
        assert!(Destination::parse(&req, "serverPair", &settings).is_err());
        req["serverUrl"] = json!("http://192.168.1.42:3000/");
        assert_eq!(
            Destination::parse(&req, "serverPair", &settings)
                .unwrap()
                .transport,
            Transport::LanHttp
        );
    }

    #[test]
    fn approval_requires_fresh_matching_registration_and_settings() {
        let dir = tempfile::tempdir().unwrap();
        let opts = RegistryOptions {
            config_path: dir.path().join("config.toml"),
            vcc_root: dir.path().join("vcc"),
        };
        let (snapshot, settings) = read(&opts).unwrap();
        let req = json!({"action":"serverSave","serverUrl":"https://forge.example.test","username":"alice","allowPlainHttp":false,"confirmed":true,"revision":"old"});
        let mut review = Review {
            revision: "old".into(),
            snapshot,
            when: Instant::now(),
            registered: false,
            preview: None,
        };
        let current = read(&opts).unwrap().0;
        assert!(review.approved(&req, &current, &settings).is_err());
        review.preview = Some(Destination::parse(&req, "serverSave", &settings).unwrap());
        assert!(review.approved(&req, &current, &settings).is_ok());
        for (field, value) in [
            ("serverUrl", json!("https://different.example.test")),
            ("username", json!("bob")),
            ("action", json!("serverPair")),
            ("action", json!("serverForget")),
            ("confirmed", json!(false)),
            ("revision", json!("other")),
            ("allowPlainHttp", json!(true)),
        ] {
            let mut other = req.clone();
            other[field] = value;
            assert!(review.approved(&other, &current, &settings).is_err());
        }
        settings.save(&opts.config_path).unwrap();
        assert!(
            review
                .approved(&req, &read(&opts).unwrap().0, &settings)
                .is_err()
        );
        review.when -= Duration::from_secs(301);
        assert!(review.approved(&req, &current, &settings).is_err());
        let path = settings_path(&opts.config_path);
        fs::write(&path, b"not JSON").unwrap();
        assert!(read(&opts).is_err());
        fs::write(
            &path,
            br#"{"server_url":"https://user:pass@forge.example.test/"}"#,
        )
        .unwrap();
        assert!(read(&opts).is_err());
    }

    #[test]
    fn approval_binds_even_the_hidden_part_of_the_connection() {
        let dir = tempfile::tempdir().unwrap();
        let opts = RegistryOptions {
            config_path: dir.path().join("config.toml"),
            vcc_root: dir.path().join("vcc"),
        };
        let (snapshot, settings) = read(&opts).unwrap();
        let url = "https://forge.example.test/";
        let request = |token: &str| {
            json!({
                "action":"serverConnect", "confirmed":true, "revision":"view",
                "connection":ConnectionString::new(url, "alice", token).encode(),
                "allowPlainHttp":false
            })
        };
        let first = request("fixture-one");
        let second = request("fixture-two");
        assert_eq!(preview(&first).unwrap(), preview(&second).unwrap());
        let review = Review {
            revision: "view".into(),
            when: Instant::now(),
            snapshot,
            registered: false,
            preview: Some(Destination::parse(&first, "serverConnect", &settings).unwrap()),
        };
        let current = read(&opts).unwrap().0;
        assert!(review.approved(&first, &current, &settings).is_ok());
        assert!(review.approved(&second, &current, &settings).is_err());
        fs::write(&opts.config_path, "# edited").unwrap();
        assert!(
            review
                .approved(&first, &read(&opts).unwrap().0, &settings)
                .is_err()
        );
    }

    #[test]
    fn report_never_forwards_remote_or_helper_messages() {
        let mut state = TokenState {
            server_url: "https://forge.example.test/".into(),
            username: "alice".into(),
            registered: true,
            signed_in: false,
            transport: "https".into(),
            plain_http_allowed: false,
            helper_problem: Some("opaque helper response".into()),
            unencrypted_note: None,
            check: Some(AccessReport {
                problems: vec!["opaque message".into()],
                login: Some("opaque login".into()),
                ..Default::default()
            }),
        };
        let view = state_view(&state, "");
        assert!(!view.to_string().contains("opaque"));
        assert_eq!(view["helperProblem"], true);
        assert_eq!(view["check"], "offline");
        state.check.as_mut().unwrap().reachable = true;
        assert_eq!(state_view(&state, "")["check"], "warning");
        state.check = Some(AccessReport {
            reachable: true,
            token_valid: Some(true),
            ..Default::default()
        });
        assert_eq!(state_view(&state, "")["check"], "ok");
    }
}
