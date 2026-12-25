use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;

pub(crate) const USER_AGENT: &str = "VRCLibMan/0.1 (local asset organizer)";
pub(crate) const MAX_BYTES: usize = 4_000_000;
const THUMB_EXTENSIONS: [&str; 5] = ["jpg", "jpeg", "png", "webp", "gif"];

const MAX_REDIRECTS: usize = 5;

/// Every hop of a redirect must stay on BOOTH's image hosts over https, not only the first
/// and the last address. Used by all callers of `download_client`, which fetch only BOOTH
/// thumbnails and preview images.
fn redirect_allowed(next: &Url, previous: usize) -> Result<(), String> {
    if previous > MAX_REDIRECTS {
        return Err("サムネイルの転送が多すぎます".into());
    }
    ensure_allowed_host(next)
}

pub fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::custom(
            |attempt| match redirect_allowed(attempt.url(), attempt.previous().len()) {
                Ok(()) => attempt.follow(),
                Err(reason) => attempt.error(reason),
            },
        ))
        .build()
        .map_err(|err| format!("HTTPクライアントを初期化できません: {err}"))
}

fn valid_booth_id(booth_id: &str) -> bool {
    !booth_id.is_empty() && booth_id.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn save_bytes(
    directory: &Path,
    booth_id: &str,
    bytes: &[u8],
    extension: &str,
) -> Result<PathBuf, String> {
    if !valid_booth_id(booth_id) {
        return Err("商品IDが不正です".into());
    }
    if !THUMB_EXTENSIONS.contains(&extension) {
        return Err("サムネイルの種類が不正です".into());
    }
    std::fs::create_dir_all(directory)
        .map_err(|err| format!("サムネイルフォルダを作れません: {err}"))?;
    let destination = directory.join(format!("{booth_id}.{extension}"));
    let mut temp = tempfile::NamedTempFile::new_in(directory)
        .map_err(|err| format!("サムネイルを保存できません: {err}"))?;
    temp.write_all(bytes)
        .and_then(|()| temp.flush())
        .map_err(|err| format!("サムネイルを保存できません: {err}"))?;
    temp.persist(&destination)
        .map_err(|err| format!("サムネイルを保存できません: {}", err.error))?;
    for old in THUMB_EXTENSIONS {
        if old != extension {
            let _ = std::fs::remove_file(directory.join(format!("{booth_id}.{old}")));
        }
    }
    Ok(destination)
}

pub async fn download_thumbnail(
    client: &reqwest::Client,
    raw_url: &str,
    directory: &Path,
    booth_id: &str,
) -> Result<PathBuf, String> {
    if !valid_booth_id(booth_id) {
        return Err("商品IDが不正です".into());
    }
    let (bytes, extension) = fetch_card_image(client, raw_url).await?;
    save_bytes(directory, booth_id, &bytes, extension)
}

pub(crate) fn valid_card_content_type(content_type: Option<&str>) -> bool {
    let Some(mime) = content_type
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        })
        .filter(|mime| !mime.is_empty())
    else {
        return true;
    };
    mime.starts_with("image/") || mime == "application/octet-stream"
}

/// 一覧用の小さい画像（pximg は 150x150）を取ってくる。Cookie は送らない。保存はしない。
/// 返すのは中身と拡張子（`jpg`・`png`・`webp` など）。
pub(crate) async fn fetch_card_image(
    client: &reqwest::Client,
    raw_url: &str,
) -> Result<(Vec<u8>, &'static str), String> {
    let url = card_image_url(raw_url)?;
    let response = client
        .get(url.clone())
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://booth.pm/")
        .send()
        .await
        .map_err(|err| format!("サムネイルを取得できません: {err}"))?;
    let status = response.status();
    let final_url = response.url().clone();
    ensure_allowed_host(&final_url)?;
    if !status.is_success() {
        return Err(format!("サムネイルの取得に失敗しました ({status})"));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    if !valid_card_content_type(content_type.as_deref()) {
        return Err("サムネイルが画像ではありません".into());
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|err| format!("サムネイルを読めません: {err}"))?;
    if bytes.len() > MAX_BYTES {
        return Err("サムネイルが大きすぎます".into());
    }
    if bytes.is_empty() {
        return Err("サムネイルが空です".into());
    }
    let extension = extension_for(content_type.as_deref(), &final_url);
    Ok((bytes.to_vec(), extension))
}

pub(crate) fn is_allowed_url(raw: &str) -> bool {
    card_image_url(raw).is_ok()
}

fn card_image_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "サムネイルURLが不正です".to_string())?;
    ensure_allowed_host(&url)?;
    if is_pximg(&url) {
        Ok(resize_pximg(&url))
    } else {
        Ok(url)
    }
}

pub(crate) fn ensure_allowed_host(url: &Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err("サムネイルは https だけを保存します".into());
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return Err("サムネイルURLが不正です".into());
    }
    let host = url.host_str().unwrap_or("");
    let allowed = host == "booth.pximg.net"
        || host.ends_with(".pximg.net")
        || host == "booth.pm"
        || host.ends_with(".booth.pm");
    if allowed {
        Ok(())
    } else {
        Err("サムネイルの配布元がBOOTHではありません".into())
    }
}

pub(crate) fn is_pximg(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("");
    host == "booth.pximg.net" || host.ends_with(".pximg.net")
}

fn resize_pximg(url: &Url) -> Url {
    let path = url.path();
    // 360x360 と素の 300x300 は pximg が 403 を返す。150x150 は jpeg も png も返る。
    let resized = if let Some(rest) = path.strip_prefix("/c/") {
        match rest.find('/') {
            Some(index) => format!("/c/150x150{}", &rest[index..]),
            None => path.to_string(),
        }
    } else {
        format!("/c/150x150{path}")
    };
    let mut updated = url.clone();
    updated.set_path(&resized);
    updated
}

fn extension_for(content_type: Option<&str>, url: &Url) -> &'static str {
    let content_type = content_type.unwrap_or("").to_ascii_lowercase();
    if content_type.contains("png") {
        return "png";
    }
    if content_type.contains("webp") {
        return "webp";
    }
    if content_type.contains("gif") {
        return "gif";
    }
    let path = url.path().to_ascii_lowercase();
    if path.ends_with(".png") {
        return "png";
    }
    if path.ends_with(".webp") {
        return "webp";
    }
    if path.ends_with(".gif") {
        return "gif";
    }
    "jpg"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewrites_pximg_to_card_size_and_rejects_other_hosts() {
        let rewritten =
            card_image_url("https://booth.pximg.net/61a3b2d7/i/4876459/image_base_resized.jpg")
                .unwrap();
        assert_eq!(
            rewritten.path(),
            "/c/150x150/61a3b2d7/i/4876459/image_base_resized.jpg"
        );
        let already =
            card_image_url("https://booth.pximg.net/c/72x72_a2_g5/61a3b2d7/i/4876459/image.jpg")
                .unwrap();
        assert_eq!(already.path(), "/c/150x150/61a3b2d7/i/4876459/image.jpg");
        assert!(card_image_url("https://example.com/image.jpg").is_err());
        assert!(card_image_url("http://booth.pximg.net/a.jpg").is_err());
    }

    #[test]
    fn allowed_url_matches_host_and_rejects_credentials_or_ports() {
        assert!(is_allowed_url(
            "https://booth.pximg.net/61a3b2d7/i/4876459/image.jpg"
        ));
        assert!(is_allowed_url("https://booth.pm/images/a.png"));
        assert!(is_allowed_url("https://shop.booth.pm/images/a.png"));
        assert!(!is_allowed_url("https://user@booth.pximg.net/a.jpg"));
        assert!(!is_allowed_url("https://user:pass@booth.pximg.net/a.jpg"));
        assert!(!is_allowed_url("https://booth.pximg.net:8443/a.jpg"));
        assert!(!is_allowed_url("http://booth.pximg.net/a.jpg"));
        assert!(!is_allowed_url("https://example.com/a.jpg"));
        assert!(!is_allowed_url("not a url"));
    }

    #[test]
    fn every_redirect_hop_must_stay_on_booth_over_https() {
        let url = |raw: &str| Url::parse(raw).unwrap();
        assert!(redirect_allowed(&url("https://booth.pximg.net/c/150x150/a.jpg"), 1).is_ok());
        assert!(redirect_allowed(&url("https://s2.booth.pm/a.png"), 3).is_ok());
        assert!(redirect_allowed(&url("https://example.com/a.jpg"), 1).is_err());
        assert!(redirect_allowed(&url("http://booth.pximg.net/a.jpg"), 1).is_err());
        assert!(redirect_allowed(&url("https://127.0.0.1:17321/mcp/"), 1).is_err());
        assert!(redirect_allowed(&url("https://booth.pximg.net/a.jpg"), MAX_REDIRECTS).is_ok());
        assert!(
            redirect_allowed(&url("https://booth.pximg.net/a.jpg"), MAX_REDIRECTS + 1).is_err()
        );
        assert!(download_client().is_ok());
    }

    #[test]
    fn valid_card_content_type_accepts_images_and_rejects_html() {
        assert!(valid_card_content_type(None));
        assert!(valid_card_content_type(Some("")));
        assert!(valid_card_content_type(Some("image/jpeg")));
        assert!(valid_card_content_type(Some("IMAGE/PNG; charset=binary")));
        assert!(valid_card_content_type(Some("application/octet-stream")));
        assert!(!valid_card_content_type(Some("text/html; charset=utf-8")));
        assert!(!valid_card_content_type(Some("application/json")));
    }

    #[test]
    fn save_bytes_writes_atomically_and_replaces_stale_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        let first = save_bytes(&thumbs, "4876459", b"jpg-bytes", "jpg").unwrap();
        assert_eq!(first, thumbs.join("4876459.jpg"));
        assert_eq!(std::fs::read(&first).unwrap(), b"jpg-bytes");

        let second = save_bytes(&thumbs, "4876459", b"png-bytes", "png").unwrap();
        assert_eq!(second, thumbs.join("4876459.png"));
        assert_eq!(std::fs::read(&second).unwrap(), b"png-bytes");
        assert!(!first.exists());

        let entries: Vec<_> = std::fs::read_dir(&thumbs)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, ["4876459.png"]);

        assert!(save_bytes(&thumbs, "", b"x", "jpg").is_err());
        assert!(save_bytes(&thumbs, "../123", b"x", "jpg").is_err());
        assert!(save_bytes(&thumbs, "123", b"x", "svg").is_err());
    }
}
