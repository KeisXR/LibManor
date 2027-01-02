use super::*;
use Link::*;
use std::time::Instant;

fn bind() -> Result<TcpListener, String> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|e| e.to_string())
}

fn accept(listener: TcpListener, _: (), stop: mpsc::Receiver<()>) {
    for _ in listener.incoming() {
        if stop.try_recv().is_ok() {
            return;
        }
    }
}

#[test]
fn only_enabled_links_reach_the_authentication_layer() {
    for mask in 0..8 {
        let links = Receivers::<()>::default();
        let enabled = |link: Link| mask & link as u8 != 0;
        for link in [Extension, Mcp, Unity] {
            links.set(link, enabled(link));
        }
        let normal = |path| links.allows(path, || panic!("ordinary request queried history"));
        assert_eq!(normal("/library/thumb"), enabled(Extension));
        assert_eq!(normal("/extension/hello"), enabled(Extension));
        assert_eq!(normal("/unity/hello"), enabled(Unity));
        assert_eq!(normal("/mcp/hello"), enabled(Mcp));
        assert_eq!(
            normal("/mcp/download_file"),
            enabled(Mcp) && enabled(Extension)
        );
        for trial in [false, true] {
            for history in [false, true] {
                let allows = |path| links.allows(path, || (trial, history));
                assert_eq!(allows("/unity/history-status"), enabled(Unity) && trial);
                for path in [
                    "/unity/history-begin",
                    "/unity/history-poll",
                    "/unity/history-end",
                    "/unity/history-import-plan",
                    "/unity/history-import-mark",
                    "/unity/visual-config",
                    "/unity/visual-capture",
                ] {
                    assert_eq!(allows(path), enabled(Unity) && trial && history);
                }
                assert!(!allows("/unity/history-unknown"));
                assert!(!allows("/unity/visual-unknown"));
            }
        }
    }
}

#[test]
fn socket_is_shared_until_last_opt_out_and_reuses_workers() {
    let links = Receivers::default();
    assert!(!links.listening().unwrap());
    links.start(bind, || Ok(()), accept).unwrap();
    let port = links.port();
    assert_ne!(port, 0);
    assert!(links.listening().unwrap());
    assert!(!links.allows("/library/thumb", || unreachable!()));
    for link in [Extension, Unity, Mcp] {
        links.set(link, true);
        links
            .start(|| panic!("second bind"), || panic!("second queue"), accept)
            .unwrap();
        assert_eq!(links.port(), port);
    }
    links.set(Extension, false);
    assert!(!links.release_idle());
    assert!(!links.allows("/mcp/download_file", || unreachable!()));
    links.set(Mcp, false);
    assert!(!links.release_idle());
    assert!(links.listening().unwrap());
    links.set(Unity, false);
    assert!(links.release_idle());
    assert!(!links.release_idle());
    assert!(!links.listening().unwrap());
    assert_eq!(links.port(), 0);
    links
        .start(bind, || panic!("recreated workers"), accept)
        .unwrap();
    assert!(links.release_idle());
}

#[test]
fn failed_setup_does_not_claim_a_port_or_enable_routes() {
    let links = Receivers::default();
    assert_eq!(
        links.start(|| Err("busy".into()), || panic!("no workers"), accept),
        Err("busy".into())
    );
    assert_eq!(
        links.start(bind, || Err("queue".into()), accept),
        Err("queue".into())
    );
    assert_eq!(links.port(), 0);
    assert!(!links.listening().unwrap());
    links.start(bind, || Ok(()), accept).unwrap();
    // Credential setup can still fail before the caller enables a link.
    assert!(!links.allows("/mcp/hello", || unreachable!()));
    assert!(links.release_idle());
}

#[test]
fn retry_replaces_a_finished_listener_but_keeps_the_dispatcher() {
    let links = Receivers::default();
    links.start(bind, || Ok(()), |_, _, _| {}).unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    while links.listening().unwrap() {
        assert!(Instant::now() < until);
        thread::yield_now();
    }
    assert!(
        links
            .start(|| Err("busy".into()), || unreachable!(), accept)
            .is_err()
    );
    assert_eq!(links.port(), 0);
    links
        .start(bind, || panic!("second queue"), accept)
        .unwrap();
    assert!(links.listening().unwrap());
    assert!(links.release_idle());
}
