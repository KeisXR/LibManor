//! Desktop callers and integration tests use the shared Unity index.
#[cfg(test)]
pub(crate) use libmanor_domain::unity_index::fixtures as tests;
pub(crate) use libmanor_domain::unity_index::*;

#[cfg(test)]
mod integration {
    use super::{
        read_source,
        tests::{guid, package},
    };
    use libmanor_domain::archive::MAX_ZIP_ENTRIES;
    use std::io::Write;

    #[test]
    fn zips_with_too_many_entries_are_not_read_to_the_end() {
        let dir = tempfile::tempdir().unwrap();
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        let path = dir.path().join("Many.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        zip.start_file("Body.unitypackage", options).unwrap();
        zip.write_all(&package(&[(guid(1), "Assets/A.fbx", Some(b"fbx"))]))
            .unwrap();
        for index in 0..MAX_ZIP_ENTRIES {
            zip.start_file(format!("Textures/{index}.png"), options)
                .unwrap();
        }
        zip.finish().unwrap();
        let found = read_source(&path, &|| false).unwrap().unwrap();
        assert_eq!(found.len(), 1);
        assert!(!found[0].index.as_ref().unwrap().complete);
        assert!(crate::unity_import::list_packages(&path).unwrap().truncated);
        assert!(
            crate::unity_import::extract_packages(
                &path,
                &["Body.unitypackage".into()],
                &dir.path().join("out"),
                1 << 20
            )
            .is_err()
        );
        // unitypackage が 1 つも見えないまま打ち切ったときは、無いとは言わない。
        let none = dir.path().join("None.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&none).unwrap());
        for index in 0..=MAX_ZIP_ENTRIES {
            zip.start_file(format!("Textures/{index}.png"), options)
                .unwrap();
        }
        zip.finish().unwrap();
        assert!(read_source(&none, &|| false).unwrap().is_err());
    }
}
