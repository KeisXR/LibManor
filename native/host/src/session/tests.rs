use super::*;
use std::collections::HashSet;

const TRIAL: Build = Build {
    version: "2.3.0-test",
    trial: true,
    isolated: true,
    history_build: "test-history",
};

fn hello() -> Value {
    json!({"op":"hello", "trial":true, "protocol":PROTOCOL, "version":TRIAL.version})
}

fn connect(client: &mut Connection) -> Value {
    client
        .hello(&hello(), || Ok(Library::Present(true)))
        .unwrap()
}

fn request(op: &str) -> Value {
    json!({"op":op,"confirmed":true})
}

#[test]
fn bad_retries_revoke_access_before_any_library_probe() {
    let mut client = Connection::new(TRIAL);
    for (field, invalid) in [
        ("protocol", json!("1")),
        ("protocol", json!(2)),
        ("trial", json!(false)),
        ("trial", Value::Null),
        ("version", json!("0.0.0")),
        ("version", Value::Null),
    ] {
        connect(&mut client);
        let mut packet = hello();
        packet[field] = invalid;
        assert!(
            client
                .hello(&packet, || panic!("probed on a mismatch"))
                .is_err()
        );
        for op in [
            "load",
            "trialEditions",
            "trialStart",
            "historyRecovery",
            "enableExtension",
        ] {
            assert!(client.route(&request(op)).is_err(), "{op}");
        }
    }
    connect(&mut client);
    assert_eq!(
        client
            .hello(&hello(), || Err("unavailable".into()))
            .unwrap_err(),
        "unavailable"
    );
    assert!(client.route(&request("load")).is_err());
    let reply = client
        .hello(&hello(), || Ok(Library::Present(false)))
        .unwrap();
    assert_eq!(reply["ready"], false);
    assert_eq!(reply["version"], TRIAL.version);
    assert_eq!(reply["protocol"], PROTOCOL);
    assert_eq!(reply["historyBuild"], TRIAL.history_build);
    assert_eq!(reply["trial"], true);
    assert_eq!(reply["isolated"], true);
    assert_eq!(reply["recoveryOnly"], false);
    assert!(reply["recoveryReason"].is_null());
}

#[test]
fn extension_approval_is_specific_to_a_live_receiver_and_its_connection() {
    let mut client = Connection::new(TRIAL);
    let offline = connect(&mut client);
    for op in [
        "connect",
        "download",
        "pairingCode",
        "disableExtension",
        "unknown",
    ] {
        assert!(client.route(&request(op)).is_err(), "{op}");
    }
    for bad in [Value::Null, json!(false), json!("true"), json!(1)] {
        assert!(
            client
                .route(&json!({"op":"enableExtension","confirmed":bad}))
                .is_err()
        );
    }
    assert_eq!(
        client.route(&request("enableExtension")),
        Ok(Route::EnableExtension)
    );
    // Merely authorizing an attempt must not grant rights if the start fails.
    assert_eq!(connect(&mut client), offline);
    client.receiver_changed(true);
    let online = connect(&mut client);
    assert!(client.route(&json!({"op":"disableExtension"})).is_err());
    assert_eq!(connect(&mut client), online);
    assert_eq!(connect(&mut Connection::new(TRIAL)), offline);
    assert_eq!(
        client.route(&request("disableExtension")),
        Ok(Route::DisableExtension)
    );
    client.receiver_changed(false);
    assert_eq!(connect(&mut client), offline);
    assert!(client.route(&request("download")).is_err());
}

#[test]
fn advertised_and_dispatched_commands_agree_with_and_without_extension() {
    let mut client = Connection::new(TRIAL);
    for connected in [false, true] {
        client.receiver_changed(connected);
        let reply = connect(&mut client);
        let names = reply["capabilities"].as_array().unwrap();
        let unique: HashSet<_> = names.iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(unique.len(), names.len());
        assert!(unique.contains("load") && unique.contains("enableExtension"));
        assert_eq!(unique.contains("disableExtension"), connected);
        for &name in OFFLINE.iter().chain(CONNECTED) {
            assert_eq!(
                unique.contains(name),
                connected || OFFLINE.contains(&name),
                "{name}"
            );
            assert_eq!(
                client.route(&request(name)).is_ok(),
                unique.contains(name),
                "{name}"
            );
        }
        for name in unique {
            assert!(client.route(&request(name)).is_ok(), "{name}");
        }
        for name in ["cancel", "shutdown", "hello", "unknown"] {
            assert!(client.route(&request(name)).is_err(), "{name}");
        }
    }
}

#[test]
fn recovery_never_reopens_the_library_or_inherits_other_permissions() {
    for during_hello in [false, true] {
        let mut client = Connection::new(TRIAL);
        let reply = if during_hello {
            client
                .hello(&hello(), || Ok(Library::Recovery("broken".into())))
                .unwrap()
        } else {
            connect(&mut client);
            client.recover("broken".into());
            connect(&mut client)
        };
        assert_eq!(reply["capabilities"], json!(["historyRecovery"]));
        assert_eq!(reply["recoveryOnly"], true);
        assert_eq!(reply["recoveryReason"], "broken");
        assert_eq!(reply["ready"], true);
        assert_eq!(
            client.hello(&hello(), || panic!("reopened")).unwrap(),
            reply
        );
        assert_eq!(
            client.route(&request("historyRecovery")),
            Ok(Route::Library)
        );
        for name in OFFLINE.iter().chain(CONNECTED).copied().chain([
            "enableExtension",
            "disableExtension",
            "trialEditions",
            "trialInspect",
            "trialStart",
            "trialCompare",
            "trialTransferInspect",
            "trialTransferExport",
            "trialTransferRestore",
            "trialSourceStatus",
            "trialSourceAcknowledge",
        ]) {
            if name != "historyRecovery" {
                assert!(client.route(&request(name)).is_err(), "{name}");
            }
        }
    }
}

#[test]
fn plain_development_client_never_probes_a_trial_database() {
    let mut client = Connection::new(Build {
        trial: false,
        ..TRIAL
    });
    assert_eq!(client.route(&request("load")), Ok(Route::Library));
    assert!(client.route(&request("trialEditions")).is_err());
    let reply = client
        .hello(&json!({"op":"hello","protocol":1,"trial":false}), || {
            panic!("trial probe")
        })
        .unwrap();
    assert_eq!(reply["trial"], false);
    assert_eq!(reply["ready"], true);
    assert_eq!(reply["capabilities"], json!([]));
}
