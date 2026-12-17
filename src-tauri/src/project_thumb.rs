//! Unity プロジェクトごとのサムネイル画像（`app_data_dir/project_thumbs`）。
//! ローカルのプロジェクトに紐づく画像なので、データ移行の ZIP には含めない。
//! アプリの画面で選んだ画像（`manual`）と Unity 窓の「サムネを撮影」で保存した画像（`unity_manual`）は、
//! Unity 拡張からの自動取得（`unity`）で上書きしない。Unity 窓からの撮影は、アプリで選んだ画像だけを
//! 確認（`overwrite`）のうえで上書きする。

use crate::db;
use crate::unity_projects::{UnityProject, valid_project_id};
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use rusqlite::Connection;
use std::collections::HashSet;
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};

pub(crate) const MAX_SOURCE_BYTES: u64 = 20 * 1024 * 1024;
pub(crate) const MAX_BRIDGE_BYTES: usize = 6 * 1024 * 1024;
/// VRChat のアップロード画像（1200×900）をそのまま保てる幅の上限。
pub(crate) const MAX_WIDTH: u32 = 1200;
/// 展開前にヘッダーで弾く画素数の上限。
const MAX_PIXELS: u64 = 64_000_000;
const JPEG_QUALITY: u8 = 90;
const SUPPORTED: [&str; 4] = ["png", "jpg", "jpeg", "webp"];
const WRONG_TYPE: &str = "PNG / JPEG / WebP の画像を選んでください";
const UNREADABLE: &str = "画像を読み込めませんでした。ファイルが壊れている可能性があります";
const SAVE_FAILED: &str = "画像を保存できませんでした";

/// アプリの画面で選んだ画像。
pub(crate) const SOURCE_MANUAL: &str = "manual";
/// Unity 拡張がアップロード時に自動で取得した画像。
pub(crate) const SOURCE_UNITY: &str = "unity";
/// Unity 窓の「サムネを撮影」で保存した画像。
pub(crate) const SOURCE_UNITY_MANUAL: &str = "unity_manual";

/// いまの出どころ `current` の画像を、出どころ `incoming` の画像で置き換えないか。
/// `overwrite` は利用者が上書きを確認したことを表し、Unity 窓からの撮影でだけ意味を持つ。
pub(crate) fn keeps_current(current: Option<&str>, incoming: &str, overwrite: bool) -> bool {
    match incoming {
        SOURCE_MANUAL => false,
        SOURCE_UNITY_MANUAL => current == Some(SOURCE_MANUAL) && !overwrite,
        _ => matches!(current, Some(SOURCE_MANUAL) | Some(SOURCE_UNITY_MANUAL)),
    }
}

pub(crate) struct Prepared {
    pub(crate) bytes: Vec<u8>,
    pub(crate) extension: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StoreOutcome {
    Saved(PathBuf),
    /// 守るべきサムネイル（`keeps_current`）があるため、上書きしなかった。
    SkippedManual,
}

/// 選択された画像ファイルを検証し、必要なら縮小する。DB のロックの外で呼ぶ。
pub(crate) fn prepare_file(source: &Path) -> Result<Prepared, String> {
    let extension = source
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if !SUPPORTED.contains(&extension.as_str()) {
        return Err(WRONG_TYPE.into());
    }
    let bytes = read_limited(source)?;
    prepare_bytes(&bytes)
}

/// バイト列（PNG / JPEG / WebP）を検証し、必要なら幅 `MAX_WIDTH` 以下に縮小する。
pub(crate) fn prepare_bytes(bytes: &[u8]) -> Result<Prepared, String> {
    if bytes.is_empty() {
        return Err(UNREADABLE.into());
    }
    if bytes.len() as u64 > MAX_SOURCE_BYTES {
        return Err("画像が大きすぎます。20MB 以下の画像を選んでください".into());
    }
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| UNREADABLE.to_string())?;
    let (format, stored_extension) = match reader.format() {
        Some(ImageFormat::Png) => (ImageFormat::Png, "png"),
        Some(ImageFormat::Jpeg) => (ImageFormat::Jpeg, "jpg"),
        Some(ImageFormat::WebP) => (ImageFormat::WebP, "webp"),
        _ => return Err(WRONG_TYPE.into()),
    };
    let mut decoder = reader.into_decoder().map_err(|_| UNREADABLE.to_string())?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err("画像の画素数が大きすぎます。小さくしてから選んでください".into());
    }
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| UNREADABLE.to_string())?;
    image.apply_orientation(orientation);
    if image.width() <= MAX_WIDTH {
        return Ok(Prepared {
            bytes: bytes.to_vec(),
            extension: stored_extension,
        });
    }
    Ok(Prepared {
        bytes: shrink(&image, format)?,
        extension: stored_extension,
    })
}

/// 標準 Base64 をバイト列へ戻す（Unity 拡張の JSON 送信から読む）。上限を超えたら拒む。
pub(crate) fn decode_base64(input: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((input.len() / 4).saturating_mul(3).min(max_bytes));
    let mut chunk = [0u8; 4];
    let mut count = 0usize;
    let mut padding = 0usize;
    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        if padding > 0 && byte != b'=' {
            return Err(UNREADABLE.into());
        }
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                padding += 1;
                if count < 2 || padding > 2 {
                    return Err(UNREADABLE.into());
                }
                0
            }
            _ => return Err(UNREADABLE.into()),
        };
        chunk[count] = value;
        count += 1;
        if count == 4 {
            let push_len = 3 - padding;
            if out.len() + push_len > max_bytes {
                return Err("画像が大きすぎます".into());
            }
            out.push((chunk[0] << 2) | (chunk[1] >> 4));
            if padding < 2 {
                out.push((chunk[1] << 4) | (chunk[2] >> 2));
            }
            if padding == 0 {
                out.push((chunk[2] << 6) | chunk[3]);
            }
            count = 0;
        }
    }
    if count != 0 {
        return Err(UNREADABLE.into());
    }
    Ok(out)
}

fn read_limited(source: &Path) -> Result<Vec<u8>, String> {
    let too_large = || "画像が大きすぎます。20MB 以下の画像を選んでください".to_string();
    let unreadable = || "画像ファイルを開けませんでした".to_string();
    let file = std::fs::File::open(source).map_err(|_| unreadable())?;
    let metadata = file.metadata().map_err(|_| unreadable())?;
    if !metadata.is_file() {
        return Err(unreadable());
    }
    if metadata.len() > MAX_SOURCE_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_SOURCE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| unreadable())?;
    if bytes.len() as u64 > MAX_SOURCE_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

fn shrink(image: &DynamicImage, format: ImageFormat) -> Result<Vec<u8>, String> {
    let height = (f64::from(image.height()) * f64::from(MAX_WIDTH) / f64::from(image.width()))
        .round()
        .max(1.0) as u32;
    let resized = image.resize_exact(MAX_WIDTH, height, FilterType::Lanczos3);
    let failed = |_| "画像を縮小できませんでした".to_string();
    let mut out = Cursor::new(Vec::new());
    match format {
        ImageFormat::Jpeg => {
            DynamicImage::ImageRgb8(resized.to_rgb8())
                .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                    &mut out,
                    JPEG_QUALITY,
                ))
                .map_err(failed)?;
        }
        ImageFormat::WebP => DynamicImage::ImageRgba8(resized.to_rgba8())
            .write_to(&mut out, ImageFormat::WebP)
            .map_err(failed)?,
        _ => resized
            .write_to(&mut out, ImageFormat::Png)
            .map_err(failed)?,
    }
    Ok(out.into_inner())
}

fn remove_variants(directory: &Path, project_id: &str, keep: Option<&Path>) {
    if !valid_project_id(project_id) {
        return;
    }
    for extension in SUPPORTED {
        let stale = directory.join(format!("{project_id}.{extension}"));
        if keep != Some(stale.as_path()) {
            let _ = std::fs::remove_file(stale);
        }
    }
}

/// DB のロックを持った状態で呼ぶ。`keeps_current` が真になる組み合わせでは上書きしない。
pub(crate) fn store(
    connection: &mut Connection,
    directory: &Path,
    project_id: &str,
    project_path: &str,
    prepared: &Prepared,
    source: &str,
    overwrite: bool,
) -> Result<StoreOutcome, String> {
    if !valid_project_id(project_id) {
        return Err("プロジェクトが見つかりません".into());
    }
    let current = db::unity_project_thumbnail_source(connection, project_id)?;
    if keeps_current(current.as_deref(), source, overwrite) {
        return Ok(StoreOutcome::SkippedManual);
    }
    let failed = |_: std::io::Error| SAVE_FAILED.to_string();
    std::fs::create_dir_all(directory).map_err(failed)?;
    let destination = directory.join(format!("{project_id}.{}", prepared.extension));
    let path = destination
        .to_str()
        .ok_or_else(|| SAVE_FAILED.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(failed)?;
    temporary.write_all(&prepared.bytes).map_err(failed)?;
    let transaction = connection
        .transaction()
        .map_err(|_| SAVE_FAILED.to_string())?;
    db::set_unity_project_thumbnail_in_tx(
        &transaction,
        project_id,
        project_path,
        Some(path),
        Some(source),
    )?;
    temporary
        .persist(&destination)
        .map_err(|_| SAVE_FAILED.to_string())?;
    transaction.commit().map_err(|_| SAVE_FAILED.to_string())?;
    remove_variants(directory, project_id, Some(&destination));
    Ok(StoreOutcome::Saved(destination))
}

/// DB のロックを持った状態で呼ぶ。サムネイルの記録とファイルを消す。
pub(crate) fn clear(
    connection: &mut Connection,
    directory: &Path,
    project_id: &str,
    project_path: &str,
) -> Result<(), String> {
    if !valid_project_id(project_id) {
        return Err("プロジェクトが見つかりません".into());
    }
    db::set_unity_project_thumbnail(connection, project_id, project_path, None, None)?;
    remove_variants(directory, project_id, None);
    Ok(())
}

/// プロジェクト行を消したときに呼ぶ。id から決めたファイルだけを消す。
pub(crate) fn remove_files(directory: &Path, project_id: &str) {
    remove_variants(directory, project_id, None);
}

/// DB のどの行も参照していないファイルを掃除する。起動時に DB ロックの下で呼ぶ。
pub(crate) fn prune(connection: &Connection, directory: &Path) -> Result<(), String> {
    let keep: HashSet<std::ffi::OsString> = db::unity_project_thumb_paths(connection)?
        .iter()
        .filter_map(|path| Path::new(path).file_name().map(ToOwned::to_owned))
        .collect();
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let is_file = entry.file_type().is_ok_and(|kind| kind.is_file());
        if is_file && !keep.contains(&entry.file_name()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// ファイルが実在すれば更新時刻（ms）を付け、無ければ未設定に落とす。
pub(crate) fn fill_display(project: &mut UnityProject) {
    let Some(path) = project.thumbnail_path.as_deref() else {
        project.thumbnail_version = None;
        project.thumbnail_source = None;
        return;
    };
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => {
            project.thumbnail_version = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|age| age.as_millis() as u64);
        }
        _ => {
            project.thumbnail_path = None;
            project.thumbnail_version = None;
            project.thumbnail_source = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GenericImageView, Rgb, RgbImage};

    const PROJECT_ID: &str = "a1b2c3d4e5f60001";
    const PROJECT_PATH: &str = "D:\\ALCOM\\Plum-Main";

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        RgbImage::from_pixel(width, height, Rgb([40, 120, 200]))
            .write_to(&mut out, ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn base64_decodes_standard_and_rejects_bad_input() {
        assert_eq!(decode_base64("aGVsbG8=", 64).unwrap(), b"hello");
        assert_eq!(decode_base64("YWJj\r\nZA==", 64).unwrap(), b"abcd");
        assert!(decode_base64("!!!", 64).is_err());
        assert!(decode_base64("aGVsbG8=", 3).is_err());
    }

    #[test]
    fn stores_manual_and_protects_from_auto_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("project_thumbs");
        let mut connection = db::open_memory().unwrap();
        let prepared = prepare_bytes(&png_bytes(1200, 900)).unwrap();

        let saved = store(
            &mut connection,
            &thumbs,
            PROJECT_ID,
            PROJECT_PATH,
            &prepared,
            SOURCE_UNITY,
            false,
        )
        .unwrap();
        assert_eq!(
            saved,
            StoreOutcome::Saved(thumbs.join(format!("{PROJECT_ID}.png")))
        );

        // 手動設定で上書きできる。
        let saved_manual = store(
            &mut connection,
            &thumbs,
            PROJECT_ID,
            PROJECT_PATH,
            &prepared,
            SOURCE_MANUAL,
            true,
        )
        .unwrap();
        assert!(matches!(saved_manual, StoreOutcome::Saved(_)));
        assert_eq!(
            db::unity_project_thumbnail_source(&connection, PROJECT_ID)
                .unwrap()
                .as_deref(),
            Some(SOURCE_MANUAL)
        );

        // 自動取得では手動設定を上書きしない。
        let skipped = store(
            &mut connection,
            &thumbs,
            PROJECT_ID,
            PROJECT_PATH,
            &prepared,
            SOURCE_UNITY,
            false,
        )
        .unwrap();
        assert_eq!(skipped, StoreOutcome::SkippedManual);

        // クリアするとファイルも DB の不要な行も消える。
        clear(&mut connection, &thumbs, PROJECT_ID, PROJECT_PATH).unwrap();
        assert!(!thumbs.join(format!("{PROJECT_ID}.png")).exists());
        assert!(db::stored_unity_projects(&connection).unwrap().is_empty());
    }

    #[test]
    fn unity_window_capture_only_asks_before_replacing_app_choice() {
        // アプリで選んだ画像は、Unity 窓からの撮影でも確認なしでは置き換えない。
        assert!(keeps_current(
            Some(SOURCE_MANUAL),
            SOURCE_UNITY_MANUAL,
            false
        ));
        assert!(!keeps_current(
            Some(SOURCE_MANUAL),
            SOURCE_UNITY_MANUAL,
            true
        ));
        // Unity 窓で前に撮った画像は、次の撮影でそのまま置き換える（確認しない）。
        assert!(!keeps_current(
            Some(SOURCE_UNITY_MANUAL),
            SOURCE_UNITY_MANUAL,
            false
        ));
        assert!(!keeps_current(
            Some(SOURCE_UNITY),
            SOURCE_UNITY_MANUAL,
            false
        ));
        assert!(!keeps_current(None, SOURCE_UNITY_MANUAL, false));
        // 自動取得は、アプリで選んだ画像も Unity 窓で撮った画像も上書きしない。
        assert!(keeps_current(Some(SOURCE_MANUAL), SOURCE_UNITY, true));
        assert!(keeps_current(Some(SOURCE_UNITY_MANUAL), SOURCE_UNITY, true));
        assert!(!keeps_current(Some(SOURCE_UNITY), SOURCE_UNITY, false));
        // アプリの画面で選んだ画像はいつでも置き換える。
        assert!(!keeps_current(
            Some(SOURCE_UNITY_MANUAL),
            SOURCE_MANUAL,
            false
        ));
    }

    #[test]
    fn unity_window_capture_is_protected_from_auto_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("project_thumbs");
        let mut connection = db::open_memory().unwrap();
        let prepared = prepare_bytes(&png_bytes(120, 90)).unwrap();
        let mut save = |source: &str, overwrite: bool| {
            store(
                &mut connection,
                &thumbs,
                PROJECT_ID,
                PROJECT_PATH,
                &prepared,
                source,
                overwrite,
            )
            .unwrap()
        };
        assert!(matches!(
            save(SOURCE_UNITY_MANUAL, false),
            StoreOutcome::Saved(_)
        ));
        assert!(matches!(
            save(SOURCE_UNITY_MANUAL, false),
            StoreOutcome::Saved(_)
        ));
        assert_eq!(save(SOURCE_UNITY, false), StoreOutcome::SkippedManual);
        assert!(matches!(save(SOURCE_MANUAL, false), StoreOutcome::Saved(_)));
        assert_eq!(
            save(SOURCE_UNITY_MANUAL, false),
            StoreOutcome::SkippedManual
        );
        assert!(matches!(
            save(SOURCE_UNITY_MANUAL, true),
            StoreOutcome::Saved(_)
        ));
        assert_eq!(
            db::unity_project_thumbnail_source(&connection, PROJECT_ID)
                .unwrap()
                .as_deref(),
            Some(SOURCE_UNITY_MANUAL)
        );
    }

    #[test]
    fn keeps_1200x900_as_is_and_shrinks_wider_images() {
        let exact = png_bytes(1200, 900);
        assert_eq!(prepare_bytes(&exact).unwrap().bytes, exact);

        let wide = png_bytes(2400, 1800);
        let prepared = prepare_bytes(&wide).unwrap();
        let decoded = image::load_from_memory(&prepared.bytes).unwrap();
        assert_eq!(decoded.dimensions(), (1200, 900));
    }

    #[test]
    fn prune_removes_unreferenced_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("project_thumbs");
        let mut connection = db::open_memory().unwrap();
        let prepared = prepare_bytes(&png_bytes(120, 90)).unwrap();
        store(
            &mut connection,
            &thumbs,
            PROJECT_ID,
            PROJECT_PATH,
            &prepared,
            SOURCE_MANUAL,
            true,
        )
        .unwrap();
        std::fs::write(thumbs.join("00000000000000ff.png"), b"old").unwrap();

        prune(&connection, &thumbs).unwrap();

        assert!(thumbs.join(format!("{PROJECT_ID}.png")).is_file());
        assert!(!thumbs.join("00000000000000ff.png").exists());
    }
}
