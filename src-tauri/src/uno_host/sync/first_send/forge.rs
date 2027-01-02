//! A preview cannot write. A confirmed send can either create one private
//! repository or resume against the exact repository in the journal.
use super::super::receive::pinned::{account, endpoint};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use vcc_git_sync::{
    Error, Result,
    autosync::AutoSettings,
    credentials::CredentialStore,
    forgejo::{
        CreateOutcome, ForgejoClient, Protection, RootUrlCheck, RootUrlStatus, ServerApi,
        ServerRepo, repo_name_ok, server_base,
    },
    onboard::{self, Journal},
    service::ApiFactory,
};

fn changed() -> Error {
    Error::safety("確認した送信先と一致しません。サーバーの登録とリポジトリ名を確認してください。")
}

fn unavailable() -> Error {
    Error::message("サーバーに接続できません。接続先と登録したユーザーの権限を確認してください。")
}

pub(super) fn factory(settings: &AutoSettings, creating: Option<&str>) -> ApiFactory {
    guarded(settings, creating, None)
}

fn clone_url_ok(base: &str, owner: &str, name: &str, remote: &str) -> bool {
    !remote.ends_with('/') && endpoint(remote) == Some(format!("{base}{owner}/{name}.git/"))
}

pub(in crate::uno_host::sync) fn valid_journal(settings: &AutoSettings, journal: &Journal) -> bool {
    let Some(base) = endpoint(&settings.server_url) else {
        return false;
    };
    if journal.v != 1
        || !account(&journal.owner)
        || !journal.owner.eq_ignore_ascii_case(&settings.username)
        || !repo_name_ok(&journal.repo_name)
    {
        return false;
    }
    // Abandoning releases the lock but preserves the last known destination.
    match (
        journal.state.as_str(),
        journal.repo_id,
        journal.remote.as_deref(),
    ) {
        (
            onboard::STATE_STARTED
            | onboard::STATE_INITIALIZED
            | onboard::STATE_MARKED
            | onboard::STATE_ABANDONED,
            None,
            None,
        ) => !journal.lock_held,
        (
            onboard::STATE_REPO | onboard::STATE_COMMITTED | onboard::STATE_ABANDONED,
            Some(id),
            Some(remote),
        ) => id > 0 && clone_url_ok(&base, &journal.owner, &journal.repo_name, remote),
        _ => false,
    }
}

#[derive(Clone)]
struct Prior {
    id: i64,
    owner: String,
    remote: String,
}

pub(super) fn resume(settings: &AutoSettings, journal: &Journal, name: &str) -> ApiFactory {
    match prior_for(settings, journal, name) {
        Ok(prior) => guarded(settings, Some(name), prior),
        Err(_) => Arc::new(|_, _| Err(changed())),
    }
}

fn prior_for(settings: &AutoSettings, journal: &Journal, name: &str) -> Result<Option<Prior>> {
    if !valid_journal(settings, journal) || !repo_name_ok(name) {
        return Err(changed());
    }
    match (journal.repo_id, &journal.remote) {
        // Before the first creation the operator can still approve a new name.
        (None, None) => Ok(None),
        (Some(id), Some(remote)) if name == journal.repo_name => Ok(Some(Prior {
            id,
            owner: journal.owner.clone(),
            remote: remote.clone(),
        })),
        _ => Err(changed()),
    }
}

fn guarded(settings: &AutoSettings, approved: Option<&str>, prior: Option<Prior>) -> ApiFactory {
    let server = settings.server_url.clone();
    let user = settings.username.clone();
    let allowed = settings.plain_http_allowed.clone();
    let name = approved.map(str::to_owned);
    // The service can open more than one API. They share one permission.
    let attempted = Arc::new(AtomicBool::new(false));
    Arc::new(move |url, username| {
        let base = endpoint(&server).ok_or_else(changed)?;
        if !account(&user)
            || username != Some(user.as_str())
            || url != server_base(&server).map_err(|_| changed())?
            || name.as_ref().is_some_and(|n| !repo_name_ok(n))
        {
            return Err(changed());
        }
        let inner =
            ForgejoClient::from_credentials(&CredentialStore::default(), url, username, &allowed)
                .map_err(|_| unavailable())?;
        Ok(Box::new(FirstSend {
            inner,
            base,
            user: user.clone(),
            name: name.clone(),
            prior: prior.clone(),
            attempted: Arc::clone(&attempted),
            verified: OnceLock::new(),
        }))
    })
}

struct FirstSend<A> {
    inner: A,
    base: String,
    user: String,
    name: Option<String>,
    prior: Option<Prior>,
    attempted: Arc<AtomicBool>,
    verified: OnceLock<ServerRepo>,
}

impl<A: ServerApi> FirstSend<A> {
    fn check_identity(&self, repo: &ServerRepo) -> Result<()> {
        // Forgejo can update "empty" asynchronously. Check immutable identity,
        // privacy and branch on every response used to authorize a send.
        if repo.id <= 0
            || !repo.private
            || repo.default_branch != "main"
            || !repo.owner.eq_ignore_ascii_case(&self.user)
            || self.name.as_deref() != Some(repo.name.as_str())
            || !clone_url_ok(&self.base, &repo.owner, &repo.name, &repo.clone_url)
            || self.prior.as_ref().is_some_and(|prior| {
                repo.id != prior.id || repo.owner != prior.owner || repo.clone_url != prior.remote
            })
        {
            return Err(changed());
        }
        Ok(())
    }

    fn verify(&self, repo: &ServerRepo) -> Result<()> {
        self.check_identity(repo)?;
        let current = self
            .inner
            .get_repo(&repo.owner, &repo.name)
            .map_err(|_| unavailable())?
            .ok_or_else(changed)?;
        if current.id != repo.id
            || current.owner != repo.owner
            || current.name != repo.name
            || current.clone_url != repo.clone_url
            || current.default_branch != "main"
            || !current.private
        {
            return Err(changed());
        }
        Ok(())
    }
}

impl<A: ServerApi> ServerApi for FirstSend<A> {
    fn login(&self) -> Result<String> {
        let login = self.inner.login().map_err(|_| unavailable())?;
        if !login.eq_ignore_ascii_case(&self.user)
            || self
                .prior
                .as_ref()
                .is_some_and(|prior| prior.owner != login)
        {
            return Err(changed());
        }
        Ok(login)
    }

    fn get_repo(&self, owner: &str, name: &str) -> Result<Option<ServerRepo>> {
        if !owner.eq_ignore_ascii_case(&self.user)
            || !repo_name_ok(name)
            || self.name.as_ref().is_some_and(|approved| name != approved)
        {
            return Err(changed());
        }
        let result = self
            .inner
            .get_repo(owner, name)
            .map_err(|_| unavailable())?;
        if self.prior.is_some() {
            let repo = result.as_ref().ok_or_else(changed)?;
            self.check_identity(repo)?;
            if self.root_url_check().status == RootUrlStatus::Mismatch {
                return Err(changed());
            }
            self.verified.get_or_init(|| repo.clone());
        } else if let Some(repo) = &result {
            // Never let a late journal file turn this into resume/reuse.
            if self.name.is_some()
                || !owner.eq_ignore_ascii_case(&repo.owner)
                || !name.eq_ignore_ascii_case(&repo.name)
            {
                return Err(changed());
            }
        }
        Ok(result)
    }

    fn create_repo(&self, name: &str) -> Result<CreateOutcome> {
        if self.prior.is_some()
            || self.name.as_deref() != Some(name)
            || self.attempted.swap(true, Ordering::AcqRel)
        {
            return Err(changed());
        }
        let owner = self.login()?;
        if self.cannot_create() || self.root_url_check().status == RootUrlStatus::Mismatch {
            return Err(changed());
        }
        // Check the name again immediately before the POST. An intervening
        // creation still returns Exists and is never accepted.
        self.get_repo(&owner, name)?;
        let CreateOutcome::Created(repo) =
            self.inner.create_repo(name).map_err(|_| unavailable())?
        else {
            return Err(changed());
        };
        self.verify(&repo)?;
        self.verified.set(repo.clone()).map_err(|_| changed())?;
        Ok(CreateOutcome::Created(repo))
    }

    fn protect_main(&self, repo: &ServerRepo) -> Result<Protection> {
        // A subsequent GET may report a different size or timestamp. Only the
        // verified identity matters, and verify() rechecks the live repository.
        let verified = self.verified.get().ok_or_else(changed)?;
        if verified.id != repo.id
            || verified.owner != repo.owner
            || verified.clone_url != repo.clone_url
        {
            return Err(changed());
        }
        self.login()?;
        self.verify(repo)?;
        self.inner.protect_main(repo).map_err(|_| unavailable())
    }

    fn cannot_create(&self) -> bool {
        // The plan needs to know the real user's scope even in preview.
        self.inner.cannot_create()
    }

    fn root_url_check(&self) -> RootUrlCheck {
        self.inner.root_url_check()
    }

    fn list_repos(&self) -> Result<Vec<ServerRepo>> {
        Err(changed())
    }
    fn project_file(&self, _: &ServerRepo) -> Result<Option<Vec<u8>>> {
        Err(changed())
    }
    fn main_protected(&self, _: &ServerRepo) -> Result<bool> {
        Err(changed())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const SITE: &str = "https://example.invalid/forge/";
    const NAME: &str = "Sandbox";

    fn fresh() -> ServerRepo {
        ServerRepo {
            id: 3,
            owner: "Alice".into(),
            name: NAME.into(),
            clone_url: format!("{SITE}Alice/{NAME}.git"),
            default_branch: "main".into(),
            private: true,
            empty: true,
            updated_at: String::new(),
            size_kb: 0,
        }
    }

    struct Fake {
        owner: &'static str,
        reply: CreateOutcome,
        current: Mutex<Option<ServerRepo>>,
        attempted: AtomicBool,
        protected: AtomicBool,
    }
    impl ServerApi for Fake {
        fn login(&self) -> Result<String> {
            Ok(self.owner.into())
        }
        fn get_repo(&self, _: &str, _: &str) -> Result<Option<ServerRepo>> {
            Ok(self.current.lock().unwrap().clone())
        }
        fn create_repo(&self, name: &str) -> Result<CreateOutcome> {
            assert_eq!(name, NAME);
            assert!(!self.attempted.swap(true, Ordering::SeqCst));
            if let CreateOutcome::Created(repo) = &self.reply {
                *self.current.lock().unwrap() = Some(repo.clone());
            }
            Ok(self.reply.clone())
        }
        fn protect_main(&self, _: &ServerRepo) -> Result<Protection> {
            self.protected.store(true, Ordering::SeqCst);
            Ok(Protection::Applied)
        }
        fn list_repos(&self) -> Result<Vec<ServerRepo>> {
            panic!()
        }
        fn project_file(&self, _: &ServerRepo) -> Result<Option<Vec<u8>>> {
            panic!()
        }
        fn main_protected(&self, _: &ServerRepo) -> Result<bool> {
            panic!()
        }
    }

    fn api(name: Option<&str>) -> FirstSend<Fake> {
        FirstSend {
            inner: Fake {
                owner: "Alice",
                reply: CreateOutcome::Created(fresh()),
                current: Mutex::new(None),
                attempted: AtomicBool::new(false),
                protected: AtomicBool::new(false),
            },
            base: SITE.into(),
            user: "alice".into(),
            name: name.map(str::to_owned),
            prior: None,
            attempted: Arc::new(AtomicBool::new(false)),
            verified: OnceLock::new(),
        }
    }

    fn settings() -> AutoSettings {
        AutoSettings {
            server_url: SITE.into(),
            username: "alice".into(),
            ..Default::default()
        }
    }

    fn interrupted() -> Journal {
        Journal {
            v: 1,
            state: onboard::STATE_REPO.into(),
            owner: "Alice".into(),
            repo_name: NAME.into(),
            repo_id: Some(3),
            remote: Some(fresh().clone_url),
            ..Default::default()
        }
    }

    #[test]
    fn retry_requires_a_consistent_interrupted_journal_on_this_server() {
        let settings = settings();
        assert!(valid_journal(&settings, &interrupted()));
        assert!(!valid_journal(
            &AutoSettings {
                server_url: "https://example.invalid/other/".into(),
                ..self::settings()
            },
            &interrupted()
        ));
        for rejected in [
            Journal {
                v: 2,
                ..interrupted()
            },
            Journal {
                state: onboard::STATE_DONE.into(),
                ..interrupted()
            },
            Journal {
                state: "unknown".into(),
                ..interrupted()
            },
            Journal {
                state: onboard::STATE_STARTED.into(),
                ..interrupted()
            },
            Journal {
                repo_id: Some(0),
                ..interrupted()
            },
            Journal {
                repo_id: None,
                ..interrupted()
            },
            Journal {
                remote: None,
                ..interrupted()
            },
            Journal {
                remote: None,
                repo_id: None,
                ..interrupted()
            },
            Journal {
                owner: "Bob".into(),
                remote: Some(format!("{SITE}Bob/{NAME}.git")),
                ..interrupted()
            },
            Journal {
                repo_name: "Other".into(),
                ..interrupted()
            },
            Journal {
                remote: Some(format!("{SITE}Alice/{NAME}.git/")),
                ..interrupted()
            },
            Journal {
                remote: Some(format!("{SITE}Alice/{NAME}.git?x")),
                ..interrupted()
            },
        ] {
            assert!(!valid_journal(&settings, &rejected));
            assert!(resume(&settings, &rejected, NAME)(SITE, Some("alice")).is_err());
        }
    }

    #[test]
    fn retry_allows_a_new_name_only_before_creation() {
        let settings = settings();
        let mut journal = Journal {
            state: onboard::STATE_MARKED.into(),
            repo_id: None,
            remote: None,
            repo_name: "Taken".into(),
            ..interrupted()
        };
        let mut retry = api(Some(NAME));
        retry.prior = prior_for(&settings, &journal, NAME).unwrap();
        assert_eq!(
            retry.create_repo(NAME).unwrap(),
            CreateOutcome::Created(fresh())
        );
        assert!(retry.create_repo(NAME).is_err());
        assert!(prior_for(&settings, &journal, "../invalid").is_err());
        journal.lock_held = true;
        assert!(!valid_journal(&settings, &journal));
        assert!(prior_for(&settings, &interrupted(), "Other").is_err());
    }

    #[test]
    fn retry_cannot_create_or_protect_a_replacement() {
        for state in [
            onboard::STATE_REPO,
            onboard::STATE_COMMITTED,
            onboard::STATE_ABANDONED,
        ] {
            let mut retry = api(Some(NAME));
            retry.prior = prior_for(
                &settings(),
                &Journal {
                    state: state.into(),
                    ..interrupted()
                },
                NAME,
            )
            .unwrap();
            assert!(retry.get_repo("Alice", NAME).is_err());
            assert!(retry.create_repo(NAME).is_err());
            assert!(!retry.inner.attempted.load(Ordering::SeqCst));
            *retry.inner.current.lock().unwrap() = Some(fresh());
            assert!(retry.protect_main(&fresh()).is_err());
            assert_eq!(retry.get_repo("Alice", NAME).unwrap(), Some(fresh()));
            for wrong in [
                ServerRepo { id: 4, ..fresh() },
                ServerRepo {
                    private: false,
                    ..fresh()
                },
                ServerRepo {
                    name: "Other".into(),
                    ..fresh()
                },
                ServerRepo {
                    owner: "alice".into(),
                    clone_url: format!("{SITE}alice/{NAME}.git"),
                    ..fresh()
                },
                ServerRepo {
                    default_branch: "other".into(),
                    ..fresh()
                },
                ServerRepo {
                    clone_url: format!("https://other.invalid/forge/Alice/{NAME}.git"),
                    ..fresh()
                },
            ] {
                *retry.inner.current.lock().unwrap() = Some(wrong.clone());
                assert!(retry.get_repo("Alice", NAME).is_err());
                assert!(retry.protect_main(&wrong).is_err());
                assert!(retry.protect_main(&fresh()).is_err());
            }
            assert!(!retry.inner.protected.load(Ordering::SeqCst));
            *retry.inner.current.lock().unwrap() = Some(fresh());
            assert_eq!(retry.protect_main(&fresh()).unwrap(), Protection::Applied);
        }
    }

    #[test]
    fn preview_can_check_alternatives_but_cannot_write() {
        let preview = api(None);
        assert!(preview.get_repo("Alice", "Sandbox-2").unwrap().is_none());
        assert!(preview.create_repo(NAME).is_err());
        assert!(preview.protect_main(&fresh()).is_err());
        assert!(!preview.inner.attempted.load(Ordering::SeqCst));
        assert!(!preview.inner.protected.load(Ordering::SeqCst));
    }

    #[test]
    fn new_private_main_only_and_never_an_existing_repo() {
        let mut wrong = api(Some(NAME));
        wrong.inner.owner = "other";
        assert!(wrong.create_repo(NAME).is_err());
        assert!(!wrong.inner.attempted.load(Ordering::SeqCst));
        let taken = api(Some(NAME));
        *taken.inner.current.lock().unwrap() = Some(fresh());
        assert!(taken.create_repo(NAME).is_err());
        assert!(!taken.inner.attempted.load(Ordering::SeqCst));
        for reply in [
            CreateOutcome::Exists,
            CreateOutcome::Created(ServerRepo {
                private: false,
                ..fresh()
            }),
            CreateOutcome::Created(ServerRepo {
                default_branch: "other".into(),
                ..fresh()
            }),
            CreateOutcome::Created(ServerRepo {
                clone_url: format!("{SITE}other/{NAME}.git"),
                ..fresh()
            }),
            CreateOutcome::Created(ServerRepo {
                clone_url: format!("https://other.invalid/forge/Alice/{NAME}.git"),
                ..fresh()
            }),
            CreateOutcome::Created(ServerRepo {
                owner: "other".into(),
                ..fresh()
            }),
        ] {
            let mut guarded = api(Some(NAME));
            guarded.inner.reply = reply;
            assert!(guarded.create_repo(NAME).is_err());
            assert!(guarded.create_repo(NAME).is_err());
            assert!(guarded.protect_main(&fresh()).is_err());
        }
    }

    #[test]
    fn protection_is_bound_to_the_created_id_and_url() {
        let guarded = api(Some(NAME));
        assert!(guarded.protect_main(&fresh()).is_err());
        assert!(guarded.create_repo("other").is_err());
        assert_eq!(
            guarded.create_repo(NAME).unwrap(),
            CreateOutcome::Created(fresh())
        );
        assert!(guarded.create_repo(NAME).is_err());
        *guarded.inner.current.lock().unwrap() = Some(ServerRepo { id: 99, ..fresh() });
        assert!(guarded.protect_main(&fresh()).is_err());
        assert!(!guarded.inner.protected.load(Ordering::SeqCst));
        *guarded.inner.current.lock().unwrap() = Some(fresh());
        assert_eq!(guarded.protect_main(&fresh()).unwrap(), Protection::Applied);
    }
}
