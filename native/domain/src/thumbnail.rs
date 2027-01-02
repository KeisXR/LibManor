//! BOOTH image URL policy shared by library views and thumbnail downloads.
use url::Url;

pub fn is_allowed_url(raw: &str) -> bool {
    card_image_url(raw).is_ok()
}

pub fn card_image_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "サムネイルURLが不正です".to_string())?;
    ensure_allowed_host(&url)?;
    if is_pximg(&url) {
        Ok(resize_pximg(&url))
    } else {
        Ok(url)
    }
}

pub fn ensure_allowed_host(url: &Url) -> Result<(), String> {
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
        Err("サムネイルの配布元がBoothではありません".into())
    }
}

pub fn is_pximg(url: &Url) -> bool {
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
