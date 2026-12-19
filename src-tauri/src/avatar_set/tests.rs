use super::*;
use crate::avatar_set_match::Candidate;
use serde_json::{Value, json};

const REQUEST: &str = "11111111111111111111111111111111";
fn opening() -> Value {
    json!({"requestId":REQUEST,"project":"Registered","name":"春のマヌカ","sequence":0,"last":false,
        "refs":[{"guid":"aabbccddee11223344556677ff889900","kind":"mesh","state":"active","part":7}],
        "tools":[{"kind":"faceEmo","target":true,"output":true,"guid":""}]})
}
fn project() -> Option<(String, String)> {
    Some(("p".into(), "検証".into()))
}
fn parse(value: Value) -> Chunk {
    Chunk::parse(&value.to_string()).unwrap()
}
fn evidence() -> Matches {
    let candidate = |id: &str, body: bool| Candidate {
        booth_id: id.into(),
        title: format!("商品{id}"),
        files: vec![format!("{id}.zip")],
        file_hint: None,
        selected: !body,
        body,
        reason: "参照あり".into(),
        evidence: vec![],
    };
    Matches {
        avatar_id: Some("a".into()),
        items: vec![candidate("1", true), candidate("2", false)],
        tools: vec![Tool {
            kind: "faceEmo".into(),
            name: "FaceEmo".into(),
            relation: "both".into(),
            booth_id: None,
        }],
        warnings: vec![],
        unmatched: 0,
        unmatched_by_kind: Default::default(),
    }
}
fn begin(inbox: &Inbox) -> (String, Input) {
    let mut first = opening();
    first["last"] = json!(true);
    inbox.push(parse(first), project()).unwrap().unwrap()
}

#[test]
fn unsaved_review_blocks_bridge_exit() {
    let inbox = Inbox::default();
    let (id, input) = begin(&inbox);
    assert!(inbox.has_pending_work());
    inbox.publish(id.clone(), input, evidence()).unwrap();
    assert_eq!(inbox.pending().unwrap().len(), 1);
    crate::migration_bridge::assert_pending_blocks_migration(inbox, |inbox| {
        inbox.dismiss(&id).unwrap()
    });
}

#[test]
fn optional_observation_size_keeps_older_extensions_compatible() {
    let mut msg = opening();
    assert_eq!(parse(msg.clone()).refs[0].asset_bytes, 0);
    msg["refs"][0]["assetBytes"] = json!(4096);
    assert_eq!(parse(msg.clone()).refs[0].asset_bytes, 4096);
    msg["refs"][0]["assetBytes"] = json!(-1);
    assert!(Chunk::parse(&msg.to_string()).is_err());
}

#[test]
fn unity_cannot_choose_products_or_save_paths() {
    for (field, bad) in [
        ("boothIds", json!(["1"])),
        ("entries", json!([])),
        (
            "tools",
            json!([{"kind":"faceEmo","target":true,"output":true,"guid":"","boothId":"1"}]),
        ),
        ("project", json!("")),
        ("sequence", json!(256)),
        ("name", json!("a".repeat(101))),
        ("name", json!("a\nb")),
        ("requestId", json!("not an id")),
        ("last", json!("yes")),
    ] {
        let mut value = opening();
        value[field] = bad;
        assert!(Chunk::parse(&value.to_string()).is_err());
    }
    for (field, bad) in [
        ("path", json!("Assets/scene")),
        ("kind", json!("shader")),
        ("state", json!("maybe")),
        ("part", json!(-1)),
        ("guid", json!("z".repeat(32))),
    ] {
        let mut value = opening();
        value["refs"][0][field] = bad;
        assert!(Chunk::parse(&value.to_string()).is_err());
    }
    assert!(matches!(Chunk::parse(&" ".repeat(16385)), Err((413, _))));
    assert!(
        serde_json::from_value::<Selection>(
            json!({"id":"1","name":"n","boothIds":["1"],"toolKinds":[],"files":["x"]})
        )
        .is_err()
    );
}

#[test]
fn only_completed_ordered_uploads_can_be_reviewed() {
    let inbox = Inbox::default();
    let last = json!({"requestId":REQUEST,"last":true,"sequence":1,"name":"","project":"","tools":[],"refs":[]});
    assert!(inbox.push(parse(last.clone()), None).is_err());
    assert!(inbox.push(parse(opening()), project()).unwrap().is_none());
    assert!(inbox.pending().unwrap().is_empty());
    let (id, input) = inbox.push(parse(last), None).unwrap().unwrap();
    assert_ne!(id, REQUEST);
    assert_eq!((input.refs.len(), input.tools.len()), (1, 1));
    assert!(inbox.pending().unwrap().is_empty());
    inbox.publish(id.clone(), input, evidence()).unwrap();
    let view = serde_json::to_value(inbox.pending().unwrap()).unwrap();
    assert_eq!(view[0]["items"][0]["selected"], false);
    assert_eq!(view[0]["projectId"], "p");
    assert!(!view.to_string().contains("aabbccdd"));
    assert!(!view.to_string().contains("Registered"));
    let current = inbox.review(&id).unwrap();
    inbox.dismiss(&id).unwrap();
    assert!(inbox.commit(&current, || Ok(())).is_err());
    assert!(inbox.push(parse(opening()), project()).is_err());
}

#[test]
fn interruption_order_expiry_and_limits_never_leave_partial_reviews() {
    let inbox = Inbox::default();
    inbox.push(parse(opening()), project()).unwrap();
    assert!(
        inbox
            .push(
                parse(json!({"requestId":REQUEST,"sequence":2,"last":true})),
                None
            )
            .is_err()
    );
    assert!(
        inbox
            .push(
                parse(json!({"requestId":REQUEST,"sequence":1,"last":true})),
                None
            )
            .is_err()
    );
    let inbox = Inbox::default();
    let (id, input) = begin(&inbox);
    assert!(!inbox.cancel(REQUEST).unwrap());
    assert!(inbox.publish(id, input, evidence()).is_err());
    for i in 2..=MAX_OPERATIONS + 1 {
        let mut upload = opening();
        upload["requestId"] = json!(format!("{i:032x}"));
        inbox.push(parse(upload), project()).unwrap();
    }
    let mut extra = opening();
    extra["requestId"] = json!(format!("{:032x}", 99));
    assert!(matches!(
        inbox.push(parse(extra.clone()), project()),
        Err((429, _))
    ));
    for s in inbox.sessions().unwrap().iter_mut() {
        s.expires = Instant::now();
    }
    assert!(inbox.push(parse(extra), project()).is_ok());
    assert!(inbox.pending().unwrap().is_empty());
}

#[test]
fn only_reviewed_entries_and_tools_can_be_saved_once() {
    let inbox = Inbox::default();
    let (id, input) = begin(&inbox);
    inbox.publish(id.clone(), input, evidence()).unwrap();
    let state = inbox.review(&id).unwrap();
    let m = &state.draft.matches;
    let mut sel = Selection {
        id,
        name: "春のマヌカ".into(),
        avatar_id: Some("a".into()),
        booth_ids: vec!["2".into()],
        tool_kinds: vec!["faceEmo".into()],
    };
    let (entries, tools) = check_selection(&sel, m, m).unwrap();
    assert_eq!(entries[0].files, ["2.zip"]);
    assert_eq!(tools[0].name, "FaceEmo");
    let mut changed = evidence();
    changed.items[1].files.clear();
    assert!(check_selection(&sel, m, &changed).is_err());
    sel.tool_kinds = vec!["unknown".into()];
    assert!(check_selection(&sel, m, m).is_err());
    sel.tool_kinds.clear();
    for ids in [vec![], vec!["2", "2"], vec!["3"]] {
        sel.booth_ids = ids.into_iter().map(String::from).collect();
        assert!(check_selection(&sel, m, m).is_err());
    }
    assert!(
        inbox
            .commit(&state, || Err::<(), _>("error".to_string()))
            .is_err()
    );
    inbox.commit(&state, || Ok(())).unwrap();
    assert!(inbox.commit(&state, || Ok(())).is_err());
    assert!(inbox.pending().unwrap().is_empty());
}

#[test]
fn interleaved_streams_are_bounded_and_expired_reviews_cannot_commit() {
    let inbox = Inbox::default();
    let mut other = opening();
    other["requestId"] = json!("22222222222222222222222222222222");
    other["name"] = json!("冬");
    other["last"] = json!(true);
    let mut chunk = opening();
    let sample = chunk["refs"][0].clone();
    chunk["refs"] = Value::Array(vec![sample; 128]);
    inbox.push(parse(chunk.clone()), project()).unwrap();
    let (id, winter) = inbox.push(parse(other), project()).unwrap().unwrap();
    inbox.publish(id.clone(), winter, evidence()).unwrap();
    chunk["name"] = json!("");
    chunk["project"] = json!("");
    chunk["tools"] = json!([]);
    for n in 1..MAX_REFS / 128 {
        chunk["sequence"] = json!(n);
        inbox.push(parse(chunk.clone()), None).unwrap();
    }
    chunk["sequence"] = json!(MAX_REFS / 128);
    chunk["last"] = json!(true);
    assert!(matches!(inbox.push(parse(chunk), None), Err((413, _))));
    let pending = inbox.pending().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].name, "冬");
    let ready = inbox.review(&id).unwrap();
    inbox
        .sessions()
        .unwrap()
        .iter_mut()
        .find(|s| s.id == id)
        .unwrap()
        .expires = Instant::now();
    assert!(inbox.commit(&ready, || Ok(())).is_err());
}
