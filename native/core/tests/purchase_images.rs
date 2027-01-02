use libmanor_core::purchase_thumbnail;
use std::fs;

#[test]
fn purchase_thumbnail_only_uses_a_regular_image_in_the_current_library() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let dir = root.join("thumbs");
    fs::create_dir(&dir).unwrap();
    let png = dir.join("123.png");
    fs::write(&png, b"\x89PNG\r\n\x1a\n1234").unwrap();
    fs::write(dir.join("123.jpg"), b"not a picture").unwrap();
    assert_eq!(purchase_thumbnail(root, "123").as_deref(), png.to_str());
    for id in ["", "../123", "123.png", "1234567890123", "456"] {
        assert_eq!(purchase_thumbnail(root, id), None);
    }
    fs::hard_link(&png, dir.join("456.png")).unwrap();
    assert_eq!(purchase_thumbnail(root, "456"), None);
    assert_eq!(purchase_thumbnail(root, "123"), None);
}
