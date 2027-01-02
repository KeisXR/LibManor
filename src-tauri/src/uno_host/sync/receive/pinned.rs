//! The selected project must still be the one returned by the clone
//! endpoint. A second listing alone cannot establish that.
use std::sync::Arc;
use vcc_git_sync::{
    Error, Result,
    autosync::AutoSettings,
    credentials::CredentialStore,
    forgejo::{
        CreateOutcome, ForgejoClient, Protection, RootUrlCheck, ServerApi, ServerRepo,
        repo_name_ok, server_base,
    },
    onboard::{ServerProject, parse_marker},
    service::ApiFactory,
    transport::root_url_key,
};

fn changed() -> Error {
    Error::safety("サーバーまたはプロジェクトが変わりました。一覧を読み直してください。")
}

pub(in crate::uno_host::sync) fn account(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

pub(in crate::uno_host::sync) fn endpoint(raw: &str) -> Option<String> {
    // Compare the original path too. URL normalization must not turn
    // a different path (e.g. a dot segment) into the confirmed one.
    if raw.contains(['%', '\\']) || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let key = root_url_key(raw)?;
    let url = url::Url::parse(raw).ok()?;
    (root_url_key(url.as_str())? == key).then_some(key)
}

pub(super) fn eligible(server: &str, owner: &str, row: &ServerProject) -> bool {
    let repo = &row.repo;
    let Some(base) = endpoint(server) else {
        return false;
    };
    if row.local_path.is_some()
        || repo.id <= 0
        || repo.default_branch != "main"
        || !account(owner)
        || !repo.owner.eq_ignore_ascii_case(owner)
        || !repo_name_ok(&repo.name)
        || crate::library_files::safe_filename(&repo.name).as_ref() != Some(&repo.name)
        || repo.clone_url.ends_with('/')
        || endpoint(&repo.clone_url) != Some(format!("{base}{}/{}.git/", repo.owner, repo.name))
    {
        return false;
    }
    // Use the engine's marker parser for the same UUID rules as listing.
    let marker =
        serde_json::json!({"v":1,"project_id":row.project_id,"created_by":"","created_at":""});
    parse_marker(marker.to_string().as_bytes()).is_some()
}

pub(super) fn factory(settings: &AutoSettings, expected: Option<&ServerProject>) -> ApiFactory {
    let server = settings.server_url.clone();
    let user = settings.username.clone();
    let allowed = settings.plain_http_allowed.clone();
    let expected = expected.cloned();
    Arc::new(move |url, username| {
        if !account(&user)
            || username != Some(user.as_str())
            || endpoint(&server).is_none()
            || url != server_base(&server)?
            || expected
                .as_ref()
                .is_some_and(|row| !eligible(url, &user, row))
        {
            return Err(changed());
        }
        let inner =
            ForgejoClient::from_credentials(&CredentialStore::default(), url, username, &allowed)?;
        Ok(Box::new(Pinned {
            inner,
            user: user.clone(),
            expected: expected.clone(),
        }))
    })
}

struct Pinned<A> {
    inner: A,
    user: String,
    // Listing is read-only. Only a confirmed clone may protect main.
    expected: Option<ServerProject>,
}

impl<A: ServerApi> Pinned<A> {
    fn check_repo(&self, repo: &ServerRepo) -> Result<&ServerProject> {
        let row = self.expected.as_ref().ok_or_else(changed)?;
        let target = &row.repo;
        if repo.id != target.id
            || repo.owner != target.owner
            || repo.name != target.name
            || repo.clone_url != target.clone_url
            || repo.default_branch != "main"
        {
            return Err(changed());
        }
        Ok(row)
    }

    fn verified_marker(&self, repo: &ServerRepo) -> Result<Vec<u8>> {
        let row = self.check_repo(repo)?;
        let owner = self.login()?;
        self.get_repo(&owner, &repo.name)?.ok_or_else(changed)?;
        let bytes = self.inner.project_file(repo)?.ok_or_else(changed)?;
        let marker = parse_marker(&bytes).ok_or_else(changed)?;
        if marker.project_id != row.project_id {
            return Err(changed());
        }
        Ok(bytes)
    }
}

impl<A: ServerApi> ServerApi for Pinned<A> {
    fn login(&self) -> Result<String> {
        let owner = self.inner.login()?;
        if !self.user.eq_ignore_ascii_case(&owner) {
            return Err(changed());
        }
        Ok(owner)
    }

    fn list_repos(&self) -> Result<Vec<ServerRepo>> {
        if self.expected.is_some() {
            return Err(changed());
        }
        self.inner.list_repos()
    }

    fn get_repo(&self, owner: &str, name: &str) -> Result<Option<ServerRepo>> {
        let row = self.expected.as_ref().ok_or_else(changed)?;
        if !row.repo.owner.eq_ignore_ascii_case(owner) || row.repo.name != name {
            return Err(changed());
        }
        let repo = self.inner.get_repo(owner, name)?.ok_or_else(changed)?;
        self.check_repo(&repo)?;
        Ok(Some(repo))
    }

    fn project_file(&self, repo: &ServerRepo) -> Result<Option<Vec<u8>>> {
        if self.expected.is_none() {
            if !self.user.eq_ignore_ascii_case(&repo.owner) {
                return Err(changed());
            }
            return self.inner.project_file(repo);
        }
        // The engine reads the marker again just before invoking Git.
        self.verified_marker(repo).map(Some)
    }

    fn create_repo(&self, _: &str) -> Result<CreateOutcome> {
        Err(changed())
    }
    fn cannot_create(&self) -> bool {
        true
    }

    fn main_protected(&self, repo: &ServerRepo) -> Result<bool> {
        self.check_repo(repo)?;
        self.inner.main_protected(repo)
    }

    fn protect_main(&self, repo: &ServerRepo) -> Result<Protection> {
        self.verified_marker(repo)?;
        self.inner.protect_main(repo)
    }

    fn root_url_check(&self) -> RootUrlCheck {
        self.inner.root_url_check()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    const SITE: &str = "https://forge.example.test/sub/";
    const ID: &str = "11111111-2222-4333-8444-555555555555";

    fn project() -> ServerProject {
        ServerProject {
            repo: ServerRepo {
                id: 42,
                owner: "alice".into(),
                name: "MyWorld".into(),
                clone_url: format!("{SITE}alice/MyWorld.git"),
                default_branch: "main".into(),
                empty: false,
                private: true,
                updated_at: String::new(),
                size_kb: 0,
            },
            project_id: ID.into(),
            created_at: String::new(),
            created_by: String::new(),
            local_path: None,
        }
    }

    #[test]
    fn target_is_the_configured_repository_and_a_safe_folder() {
        let mut row = project();
        assert!(eligible(SITE, "alice", &row));
        assert!(eligible(
            "https://FORGE.example.test:443/sub",
            "Alice",
            &row
        ));
        assert!(!eligible(SITE, "eve", &row));
        row.local_path = Some(String::new());
        assert!(!eligible(SITE, "alice", &row));
        row.local_path = None;
        row.project_id = "bad-id".into();
        assert!(!eligible(SITE, "alice", &row));
        row = project();
        for name in [
            "..", "a/b", "NUL", "com1.zip", "widget.", ".git", "a\\b", "x:stream",
        ] {
            row.repo.name = name.into();
            row.repo.clone_url = format!("{SITE}alice/{name}.git");
            assert!(!eligible(SITE, "alice", &row));
        }
        row = project();
        for url in [
            "https://elsewhere.test/sub/alice/MyWorld.git",
            "https://forge.example.test/alice/MyWorld.git",
            "http://forge.example.test/sub/alice/MyWorld.git",
            "https://u@forge.example.test/sub/alice/MyWorld.git",
            "https://forge.example.test/sub/../sub/alice/MyWorld.git",
            "https://forge.example.test/sub/alt/%2e%2e/alice/MyWorld.git",
            "https://forge.example.test/sub/alice/MyWorld.git?param",
            "https://forge.example.test/sub/alice/MyWorld.git#fragment",
            "https://forge.example.test/sub/eve/MyWorld.git",
            "https://forge.example.test/sub/alice/Other.git",
        ] {
            row.repo.clone_url = url.into();
            assert!(!eligible(SITE, "alice", &row));
        }
    }

    struct Fake {
        login: String,
        project: ServerProject,
        protected: AtomicBool,
    }

    impl ServerApi for Fake {
        fn login(&self) -> Result<String> {
            Ok(self.login.clone())
        }
        fn list_repos(&self) -> Result<Vec<ServerRepo>> {
            Ok(vec![self.project.repo.clone()])
        }
        fn get_repo(&self, _: &str, _: &str) -> Result<Option<ServerRepo>> {
            Ok(Some(self.project.repo.clone()))
        }
        fn project_file(&self, _: &ServerRepo) -> Result<Option<Vec<u8>>> {
            Ok(Some(
                serde_json::json!({"v":1,"project_id":self.project.project_id,
            "created_by":"test","created_at":""})
                .to_string()
                .into_bytes(),
            ))
        }
        fn create_repo(&self, _: &str) -> Result<CreateOutcome> {
            panic!("create was called")
        }
        fn protect_main(&self, _: &ServerRepo) -> Result<Protection> {
            self.protected.store(true, Ordering::SeqCst);
            Ok(Protection::Applied)
        }
        fn main_protected(&self, _: &ServerRepo) -> Result<bool> {
            Ok(self.protected.load(Ordering::SeqCst))
        }
    }

    #[test]
    fn listing_is_read_only_and_clone_checks_the_project_again() {
        let mut api = Pinned {
            inner: Fake {
                login: "alice".into(),
                project: project(),
                protected: AtomicBool::new(false),
            },
            user: "alice".into(),
            expected: None,
        };
        let row = project();
        let repo = &row.repo;
        assert_eq!(api.list_repos().unwrap(), vec![repo.clone()]);
        assert!(api.project_file(repo).unwrap().is_some());
        assert!(api.create_repo("new").is_err());
        assert!(api.protect_main(repo).is_err());
        api.expected = Some(row.clone());
        assert!(api.create_repo("new").is_err());
        assert!(api.get_repo("alice", "Other").is_err());
        assert!(api.get_repo("eve", "MyWorld").is_err());
        assert!(api.project_file(repo).unwrap().is_some());
        api.inner.login = "eve".into();
        assert!(api.login().is_err());
        assert!(api.protect_main(repo).is_err());
        api.inner.login = "alice".into();
        for change in 0..6 {
            let mut other = project();
            match change {
                0 => other.repo.id += 1,
                1 => other.repo.owner = "eve".into(),
                2 => other.repo.name = "Other".into(),
                3 => other.repo.clone_url = format!("{SITE}alice/Other.git"),
                4 => other.repo.default_branch = "next".into(),
                _ => other.project_id = "11111111-2222-4333-8444-555555555556".into(),
            }
            api.inner.project = other;
            assert!(api.project_file(repo).is_err());
            assert!(api.protect_main(repo).is_err());
        }
        api.inner.project = project();
        assert!(!api.main_protected(repo).unwrap());
        assert_eq!(api.protect_main(repo).unwrap(), Protection::Applied);
        assert!(api.main_protected(repo).unwrap());
    }
}
