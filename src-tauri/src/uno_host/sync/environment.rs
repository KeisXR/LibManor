//! Local tool checks only. Do not create an AppService, read the registry,
//! call the credential helper, or contact a server to display these versions.
use serde_json::{Value, json};
use std::{
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use vcc_git_sync::process;

// Vendor builds can append platform, build, repository or user-specific data.
// Only report the three numeric components of a recognized version line.
fn version(stdout: &[u8], prefix: &str) -> Option<String> {
    let line = std::str::from_utf8(stdout).ok()?.lines().next()?;
    let token = line.strip_prefix(prefix)?.split_ascii_whitespace().next()?;
    let mut parts = token.split('.');
    let version = [parts.next()?, parts.next()?, parts.next()?];
    version
        .iter()
        .all(|part| {
            (1..=5).contains(&part.len()) && part.bytes().all(|digit| digit.is_ascii_digit())
        })
        .then(|| version.join("."))
}

fn probe(dir: &Path, args: &[&str], prefix: &str) -> Option<String> {
    let mut cmd = process::command("git");
    // Keep the engine's tool search path, but don't inherit repository
    // overrides, traces, injected Git options, tokens or prompt programs.
    let search_path = cmd
        .get_envs()
        .find(|(key, _)| *key == "PATH")
        .and_then(|(_, value)| value.map(|path| path.to_owned()))
        .or_else(|| std::env::var_os("PATH"))?;
    cmd.env_clear().env("PATH", search_path);
    #[cfg(windows)]
    for key in ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd.args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .env("HOME", dir)
        .env("USERPROFILE", dir)
        .env("GIT_CEILING_DIRECTORIES", dir.parent()?)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", dir.join("empty.gitconfig"))
        .env("GIT_TERMINAL_PROMPT", "0");
    let started = Instant::now();
    let output = process::output_with_stop(&mut cmd, Duration::from_millis(50), &mut || {
        started.elapsed() >= Duration::from_secs(15)
    })
    .ok()??;
    if !output.status.success() {
        return None;
    }
    version(&output.stdout, prefix)
}

pub(super) fn check() -> Result<Value, String> {
    let dir = tempfile::tempdir().map_err(|_| "環境を確認する一時フォルダーを作成できません。")?;
    process::hide_child_consoles();
    process::use_standard_tool_dirs();
    let git = probe(dir.path(), &["--version"], "git version ");
    let lfs = git
        .as_ref()
        .and_then(|_| probe(dir.path(), &["lfs", "version"], "git-lfs/"));
    Ok(json!({"git":git,"gitLfs":lfs}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_omit_build_details_and_extra_lines() {
        assert_eq!(
            version(b"git version 2.48.1.windows.1\r\nprivate", "git version ").as_deref(),
            Some("2.48.1")
        );
        assert_eq!(
            version(b"git-lfs/3.6.1 (GitHub; windows amd64; go)\n", "git-lfs/").as_deref(),
            Some("3.6.1")
        );
    }

    #[test]
    fn unexpected_output_never_becomes_display_text() {
        for raw in [
            "error: missing git\ngit version 2.3.4",
            "git version 1.2",
            "git version 1.2.3/private",
            "git version 1.123456.0",
            "git version private",
        ] {
            assert_eq!(version(raw.as_bytes(), "git version "), None);
        }
    }
}
