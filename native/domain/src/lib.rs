//! Domain rules shared by the desktop hosts and the offline library.
//! Callers supply data or an open connection. No app handle or UI runtime.
#![forbid(unsafe_code)]

pub mod archive;
pub mod asset_sets;
pub mod asset_watch;
pub mod booth_category;
pub mod catalog;
pub mod classifier;
pub mod compat;
pub mod download_names;
pub mod edition_choice;
pub mod existing_import;
#[cfg(feature = "unity-index")]
pub mod file_browser;
pub mod genre;
pub mod import_data;
pub mod knowledge;
pub mod library;
pub mod library_files;
pub mod local_files;
pub mod matching;
pub mod model;
pub mod normalize;
pub mod progress;
pub mod purchased_editions;
pub mod purchases;
pub mod received_gifts;
pub mod resolve;
pub mod scan;
pub mod schema;
pub mod search;
pub mod storage;
pub mod thumbnail;
#[cfg(feature = "unity-index")]
pub mod unity;
#[cfg(feature = "unity-index")]
pub mod unity_import;
#[cfg(feature = "unity-index")]
pub mod unity_index;
#[cfg(feature = "unity-index")]
pub mod unity_index_store;
#[cfg(feature = "unity-index")]
pub mod unity_projects;
#[cfg(feature = "unity-index")]
pub mod unity_wrap;
pub mod view;

use storage::{Sql, set_setting, setting};
