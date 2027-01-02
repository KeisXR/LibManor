//! Report the two installed Windows editions independently. Never forward an
//! uninstall command, installation path, raw registry value or system error.
use serde_json::{Value, json};

type Registration = Result<Option<String>, ()>;

pub(super) fn read() -> Value {
    #[cfg(windows)]
    {
        use crate::edition::detection;
        use crate::uno_host::{history, pictures};

        // An uninstall key is not a trusted local directory. Check the volume
        // and ancestors before looking at the executable's version resources.
        let github = detection::github(|dir| {
            history::local(dir).is_ok() && pictures::real(&dir.join("LibManor.exe"), false)
        });
        report(github, detection::store(true))
    }
    #[cfg(not(windows))]
    report(Err(()), Err(()))
}

fn report(github: Registration, msstore: Registration) -> Value {
    fn channel(result: Registration, fields: usize) -> Value {
        match result {
            Ok(None) => json!({"state":"absent"}),
            Ok(Some(version)) if valid(&version, fields) => {
                json!({"state":"installed","version":version})
            }
            _ => json!({"state":"unknown"}),
        }
    }
    json!({"github":channel(github, 3), "msstore":channel(msstore, 4)})
}

fn valid(version: &str, fields: usize) -> bool {
    let mut parts = version.split('.');
    (0..fields).all(|_| {
        parts.next().is_some_and(|part| {
            (part == "0" || !part.starts_with('0'))
                && part.bytes().all(|c| c.is_ascii_digit())
                && part.parse::<u16>().is_ok()
        })
    }) && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trial_editions_preserve_independent_registration_states() {
        let github = Ok(Some("2.3.0".to_owned()));
        let store = Ok(Some("2.3.1.0".to_owned()));
        assert_eq!(
            report(github.clone(), store.clone()),
            json!({"github":{"state":"installed","version":"2.3.0"},
                   "msstore":{"state":"installed","version":"2.3.1.0"}})
        );
        assert_eq!(
            report(Err(()), store),
            json!({"github":{"state":"unknown"},
                   "msstore":{"state":"installed","version":"2.3.1.0"}})
        );
        assert_eq!(
            report(github, Ok(None)),
            json!({"github":{"state":"installed","version":"2.3.0"},
                   "msstore":{"state":"absent"}})
        );
        assert_eq!(
            report(Ok(None), Err(())),
            json!({"github":{"state":"absent"},"msstore":{"state":"unknown"}})
        );
    }

    #[test]
    fn trial_editions_never_forward_unverified_text() {
        for bad in [
            "",
            "1.2",
            "2..3",
            "2.3.4-beta",
            "+1.2.3",
            "65536.2.3",
            "1.02.3",
            "2.3.0\n",
            r"C:\path\to\app",
        ] {
            assert_eq!(
                report(Ok(Some(bad.into())), Ok(Some(format!("{bad}.0")))),
                json!({"github":{"state":"unknown"},"msstore":{"state":"unknown"}})
            );
        }
        assert_eq!(
            report(Ok(Some("2.3.0.0".into())), Ok(Some("2.3.0".into()))),
            json!({"github":{"state":"unknown"},"msstore":{"state":"unknown"}})
        );
    }
}
