//! Shared library views for the desktop hosts, extension and Unity.
use crate::model::{
    Avatar, BaseBody, Category, DownloadFact, FilePlace, Link, LocalFile, PlacedDownload, Product,
    ProductFlag, VariationFact,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Clone, Debug, Default)]
pub struct ProductFileWatch {
    pub new_files: HashSet<String>,
    pub current_files: Option<HashSet<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProductRemoteProbe {
    pub booth_id: String,
    pub remote_checked: bool,
    pub remote_reachable: bool,
}

#[derive(Debug, Clone)]
pub struct Snapshot {
    pub purchased_editions: HashMap<String, crate::purchased_editions::Choice>,
    pub manual_editions: HashMap<String, crate::purchased_editions::Choice>,
    pub products: Vec<Product>,
    pub files: Vec<LocalFile>,
    pub avatars: Vec<Avatar>,
    pub base_bodies: Vec<BaseBody>,
    pub links: Vec<Link>,
    pub variations: Vec<VariationFact>,
    pub download_rows: Vec<DownloadFact>,
    pub placed_downloads: Vec<PlacedDownload>,
    pub product_flags: Vec<ProductFlag>,
    pub default_account_id: String,
    pub file_watches: HashMap<String, ProductFileWatch>,
    pub file_account_owners: HashMap<(String, String, String), Vec<String>>,
    pub file_account_downloads: HashMap<(String, String, String), Vec<(String, String)>>,
    pub account_badges: HashMap<String, (String, String)>,
    pub remote_configured: bool,
    pub remote_checked: bool,
    pub remote_reachable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBrief {
    pub path: String,
    pub filename: String,
    pub is_dir: bool,
    pub size: u64,
    pub match_score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VariationView {
    pub name: String,
    pub owned: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadView {
    pub variation: String,
    pub filename: String,
    pub size_bytes: Option<u64>,
    pub state: FilePlace,
    pub local_path: Option<String>,
    pub remote_path: Option<String>,
    pub downloadable_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
    pub is_new: bool,
    pub superseded: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarLink {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemView {
    pub purchased_editions: crate::purchased_editions::Choice,
    /// 商品カードの「対応版未設定」の印。対応先のアバターがあって、買った対応版を判定できないときだけ。
    /// 対応先の無いワールド・ギミック・汎用品や、アバター本体には付けない。
    pub edition_unset: bool,
    /// 対応先として登録されているアバター（所持アバター先頭・表示名順）。
    pub compatible_avatars: Vec<AvatarLink>,
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub url: String,
    pub description_snippet: String,
    pub thumbnail_url: Option<String>,
    pub thumbnail_path: Option<String>,
    pub category: Option<Category>,
    pub genre: Option<String>,
    /// True when both category and genre were locked by a manual placement.
    pub classification_pinned: bool,
    pub is_generic: bool,
    pub confidence: Option<f64>,
    pub via_base_body: bool,
    pub local_files: Vec<FileBrief>,
    pub local_file_count: u32,
    pub variations: Vec<VariationView>,
    pub downloads: Vec<DownloadView>,
    pub is_free: bool,
    pub is_adult: bool,
    /// Library badge「非公開」. False when the flag was never set. Not「公開終了」.
    pub unpublished: bool,
    /// 購入履歴に、贈ったギフトでない注文として載っている。ファイル情報が無いとき、カードは
    /// 「無料配布のファイルを探す」ではなく「購入したファイルを読み込む」を出す。
    pub purchased: bool,
    /// 購入完了だけを記録し、ギフトかどうかをまだ確かめていない注文に載っている。カードは
    /// 「無料配布のファイルを探す」を出さない（買った商品を無料の商品として扱わないため）。
    pub purchase_unverified: bool,
    pub remote_configured: bool,
    pub remote_checked: bool,
    pub remote_reachable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GenreProducts {
    pub items: Vec<ItemView>,
    pub counts: HashMap<String, u32>,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProductProbe {
    pub booth_id: String,
    pub remote_checked: bool,
    pub remote_reachable: bool,
    pub downloads: Vec<DownloadView>,
}

pub fn remote_product_probes(
    snapshot: &Snapshot,
    probes: &[ProductRemoteProbe],
) -> Vec<RemoteProductProbe> {
    let lookup = Lookup::new(snapshot);
    probes
        .iter()
        .map(|probe| RemoteProductProbe {
            booth_id: probe.booth_id.clone(),
            remote_checked: probe.remote_checked,
            remote_reachable: probe.remote_reachable,
            downloads: download_views(snapshot, &lookup, &probe.booth_id),
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    pub category: String,
    pub items: Vec<ItemView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sibling {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarCard {
    pub id: String,
    pub display_name: String,
    pub base_body: Option<String>,
    pub base_body_name: Option<String>,
    pub aliases: Vec<String>,
    pub is_builtin: bool,
    pub is_placeholder: bool,
    pub owned: bool,
    pub thumbnail_path: Option<String>,
    pub thumbnail_url: Option<String>,
    pub outfit_count: u32,
    pub hair_count: u32,
    pub gimmick_count: u32,
    pub generic_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarDetail {
    pub id: String,
    pub display_name: String,
    pub base_body: Option<String>,
    pub base_body_name: Option<String>,
    pub base_body_note: Option<String>,
    pub aliases: Vec<String>,
    pub is_builtin: bool,
    pub is_placeholder: bool,
    pub owned: bool,
    pub thumbnail_path: Option<String>,
    pub thumbnail_url: Option<String>,
    /// Custom hero image only. The thumbnail fields stay as they are, and the screen picks.
    pub hero_image_path: Option<String>,
    /// Changes when the file is replaced. Set by `hero_image::fill_display`.
    pub hero_image_version: Option<u64>,
    pub siblings: Vec<Sibling>,
    pub owned_products: Vec<ItemView>,
    pub sections: Vec<Section>,
    pub generic_items: Vec<ItemView>,
    pub unsupported_outfits: Vec<ItemView>,
    pub unset_edition_items: Vec<ItemView>,
}

/// What the product editor needs. Saving goes through `update_product`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductEditView {
    pub purchased_editions: crate::purchased_editions::Choice,
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub url: String,
    pub thumbnail_url: Option<String>,
    pub thumbnail_path: Option<String>,
    pub category: Option<Category>,
    pub genre: Option<String>,
    /// The genre was fixed by hand. Otherwise the dialog shows it as 「自動」.
    pub genre_locked: bool,
    pub is_generic: bool,
    pub linked_avatar_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedFile {
    pub path: String,
    pub filename: String,
    pub is_dir: bool,
    pub size: u64,
    pub match_score: f64,
    pub candidate_product_id: Option<String>,
    pub candidate_title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkedFilesPage {
    pub total: u32,
    pub files: Vec<UnlinkedFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductOption {
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub category: Option<Category>,
}

/// What lands on an avatar's page, as products. Cards only count them; the detail page turns
/// them into `ItemView`s.
struct Classified<'s> {
    owned: Vec<&'s Product>,
    /// Category key → products and whether each one comes through the shared base body.
    sections: Vec<(&'static str, Vec<(&'s Product, bool)>)>,
    generic: Vec<&'s Product>,
    unset: Vec<&'s Product>,
}

impl Classified<'_> {
    fn thumbnail_path(&self) -> Option<String> {
        self.owned
            .iter()
            .find_map(|body| body.thumbnail_path.clone())
    }

    fn thumbnail_url(&self) -> Option<String> {
        self.owned
            .iter()
            .find_map(|body| body.thumbnail_url.clone())
    }

    fn section_len(&self, key: &str) -> u32 {
        self.sections
            .iter()
            .find(|(category, _)| *category == key)
            .map(|(_, items)| items.len() as u32)
            .unwrap_or(0)
    }
}

/// The snapshot's rows grouped by product (and links by avatar), built once per command.
///
/// The views used to scan every row of the snapshot for each product, and every product for
/// each avatar, which grew with the square (the avatar list took seconds on a large library).
/// Each group keeps the snapshot's order, so every view comes out the same as from the scans.
struct Lookup<'s> {
    products: HashMap<&'s str, &'s Product>,
    avatars: HashMap<&'s str, &'s Avatar>,
    /// Position in `snapshot.products`, the order the pages list products in.
    positions: HashMap<&'s str, usize>,
    avatars_of: HashMap<&'s str, Vec<&'s str>>,
    products_of: HashMap<&'s str, Vec<&'s str>>,
    files_of: HashMap<&'s str, Vec<&'s LocalFile>>,
    placed_of: HashMap<&'s str, Vec<&'s PlacedDownload>>,
    rows_of: HashMap<&'s str, Vec<&'s DownloadFact>>,
    variations_of: HashMap<&'s str, Vec<&'s VariationFact>>,
    /// The first flag row of each product, as `find` would return.
    flags: HashMap<&'s str, &'s ProductFlag>,
    /// Generic products without any compatible avatar, by position.
    generic_unlinked: Vec<usize>,
}

impl<'s> Lookup<'s> {
    fn new(snapshot: &'s Snapshot) -> Self {
        fn group<'s, T>(
            rows: &'s [T],
            key: impl Fn(&'s T) -> Option<&'s str>,
        ) -> HashMap<&'s str, Vec<&'s T>> {
            let mut grouped: HashMap<&str, Vec<&T>> = HashMap::new();
            for row in rows {
                if let Some(key) = key(row) {
                    grouped.entry(key).or_default().push(row);
                }
            }
            grouped
        }
        let mut avatars_of: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut products_of: HashMap<&str, Vec<&str>> = HashMap::new();
        for link in &snapshot.links {
            avatars_of
                .entry(link.product_id.as_str())
                .or_default()
                .push(link.avatar_id.as_str());
            products_of
                .entry(link.avatar_id.as_str())
                .or_default()
                .push(link.product_id.as_str());
        }
        let mut flags = HashMap::new();
        for flag in &snapshot.product_flags {
            flags.entry(flag.booth_id.as_str()).or_insert(flag);
        }
        let generic_unlinked = snapshot
            .products
            .iter()
            .enumerate()
            .filter(|(_, product)| {
                product.is_generic && !avatars_of.contains_key(product.booth_id.as_str())
            })
            .map(|(position, _)| position)
            .collect();
        Self {
            products: snapshot
                .products
                .iter()
                .map(|product| (product.booth_id.as_str(), product))
                .collect(),
            avatars: snapshot
                .avatars
                .iter()
                .map(|avatar| (avatar.id.as_str(), avatar))
                .collect(),
            positions: snapshot
                .products
                .iter()
                .enumerate()
                .map(|(position, product)| (product.booth_id.as_str(), position))
                .collect(),
            avatars_of,
            products_of,
            files_of: group(&snapshot.files, |file| file.linked_product_id.as_deref()),
            placed_of: group(&snapshot.placed_downloads, |row| {
                Some(row.booth_id.as_str())
            }),
            rows_of: group(&snapshot.download_rows, |row| Some(row.booth_id.as_str())),
            variations_of: group(&snapshot.variations, |row| Some(row.booth_id.as_str())),
            flags,
            generic_unlinked,
        }
    }

    fn avatars_of(&self, booth_id: &str) -> &[&'s str] {
        self.avatars_of
            .get(booth_id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn files_of(&self, booth_id: &str) -> &[&'s LocalFile] {
        self.files_of
            .get(booth_id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn placed_of(&self, booth_id: &str) -> &[&'s PlacedDownload] {
        self.placed_of
            .get(booth_id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }

    fn rows_of(&self, booth_id: &str) -> &[&'s DownloadFact] {
        self.rows_of
            .get(booth_id)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

pub fn avatar_cards(snapshot: &Snapshot) -> Vec<AvatarCard> {
    let lookup = Lookup::new(snapshot);
    let mut cards = Vec::new();
    for avatar in &snapshot.avatars {
        if !avatar.owned && !referenced_only(&lookup, &avatar.id) {
            continue;
        }
        let classified = classify(snapshot, &lookup, avatar);
        cards.push(AvatarCard {
            id: avatar.id.clone(),
            display_name: avatar.display_name.clone(),
            base_body: avatar.base_body.clone(),
            base_body_name: base_name(snapshot, avatar.base_body.as_deref()),
            aliases: avatar.aliases.clone(),
            is_builtin: avatar.is_builtin,
            is_placeholder: avatar.id.starts_with("owned-"),
            owned: avatar.owned,
            thumbnail_path: classified.thumbnail_path(),
            thumbnail_url: classified.thumbnail_url(),
            outfit_count: classified.section_len("outfit"),
            hair_count: classified.section_len("hair"),
            gimmick_count: classified.section_len("gimmick"),
            generic_count: classified.generic.len() as u32,
        });
    }
    cards
}

pub fn avatar_detail(snapshot: &Snapshot, id: &str) -> Option<AvatarDetail> {
    let avatar = snapshot.avatars.iter().find(|avatar| avatar.id == id)?;
    let lookup = Lookup::new(snapshot);
    let classified = classify(snapshot, &lookup, avatar);
    let views = |products: &[&Product]| -> Vec<ItemView> {
        products
            .iter()
            .map(|product| item_view(snapshot, &lookup, product, false))
            .collect()
    };
    let mut siblings: Vec<Sibling> = snapshot
        .avatars
        .iter()
        .filter(|other| other.id != avatar.id && other.owned && shared_base(avatar, other))
        .map(|other| Sibling {
            id: other.id.clone(),
            display_name: other.display_name.clone(),
        })
        .collect();
    siblings.sort_by(|left, right| left.display_name.cmp(&right.display_name));
    let base = avatar
        .base_body
        .as_deref()
        .and_then(|base_id| snapshot.base_bodies.iter().find(|body| body.id == base_id));
    Some(AvatarDetail {
        id: avatar.id.clone(),
        display_name: avatar.display_name.clone(),
        base_body: avatar.base_body.clone(),
        base_body_name: base.map(|body| body.display_name.clone()),
        base_body_note: base.map(|body| body.note.clone()),
        aliases: avatar.aliases.clone(),
        is_builtin: avatar.is_builtin,
        is_placeholder: avatar.id.starts_with("owned-"),
        owned: avatar.owned,
        thumbnail_path: classified.thumbnail_path(),
        thumbnail_url: classified.thumbnail_url(),
        hero_image_path: avatar.hero_image_path.clone(),
        hero_image_version: None,
        siblings,
        owned_products: views(&classified.owned),
        sections: classified
            .sections
            .iter()
            .map(|(category, items)| Section {
                category: category.to_string(),
                items: items
                    .iter()
                    .map(|(product, via_base_body)| {
                        item_view(snapshot, &lookup, product, *via_base_body)
                    })
                    .collect(),
            })
            .collect(),
        generic_items: views(&classified.generic),
        unsupported_outfits: outfits_for_adjustment(snapshot, &lookup, avatar),
        unset_edition_items: views(&classified.unset),
    })
}

pub fn products_by_ids(snapshot: &Snapshot, ids: &[String]) -> Vec<ItemView> {
    items_by_ids(snapshot, &Lookup::new(snapshot), ids)
}

/// BOOTH に無かったファイル（本人が押して 404 / 410 になったもの）。
/// 代わりのファイルは商品とバリエーションで探すので、ファイル名は受け取っても使わない。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRequest {
    pub booth_id: String,
    #[serde(default)]
    pub variation: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub generation: Option<u64>,
}

/// 読み直したライブラリで見つかった、受け取り直すファイル。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTarget {
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloadable_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}

/// 消えていたファイルの代わりに受け取るファイル。頼まれた商品だけを見て、
/// 新しく見つかった（`is_new`）まだ手元にもリモートにも無いファイルを返す。以前のファイルは返さない。
/// 同じバリエーションに新しいファイルがあればそれだけにし、無ければ（バリエーション名が変わったとき）
/// その商品の新しいファイルをすべて返す。ほかの商品の新しいファイルは足さない。
/// `request.account_id` が指定されたときは、その枠が所有するファイルだけに絞り込む。
pub fn update_download_targets(
    snapshot: &Snapshot,
    requests: &[UpdateRequest],
) -> Vec<UpdateTarget> {
    let lookup = Lookup::new(snapshot);
    let mut targets: Vec<UpdateTarget> = Vec::new();
    for request in requests {
        let Some(product) = lookup.products.get(request.booth_id.as_str()) else {
            continue;
        };
        let requested_account = request
            .account_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let watch = snapshot.file_watches.get(&request.booth_id);
        let fresh: Vec<(DownloadView, Option<String>)> =
            download_views(snapshot, &lookup, &request.booth_id)
                .into_iter()
                .filter_map(|row| {
                    if row.state != FilePlace::Missing {
                        return None;
                    }
                    if let Some(acc) = requested_account {
                        let key = (
                            request.booth_id.clone(),
                            row.variation.clone(),
                            row.filename.clone(),
                        );
                        let acc_dl = snapshot
                            .file_account_downloads
                            .get(&key)?
                            .iter()
                            .find(|(owner, _)| owner == acc)
                            .map(|(_, dl)| dl.trim())?;
                        let acc_dl_opt = (!acc_dl.is_empty()).then_some(acc_dl);
                        let is_new = watch.is_some_and(|w| {
                            file_matches_set(&w.new_files, acc_dl_opt, &row.filename)
                        });
                        let superseded =
                            watch
                                .and_then(|w| w.current_files.as_ref())
                                .is_some_and(|current| {
                                    !current.is_empty()
                                        && !file_matches_set(current, acc_dl_opt, &row.filename)
                                });
                        if !is_new || superseded {
                            return None;
                        }
                        let dl_id = acc_dl_opt
                            .map(str::to_string)
                            .or_else(|| row.downloadable_id.clone());
                        return Some((row, dl_id));
                    }
                    if !row.is_new || row.superseded {
                        return None;
                    }
                    let dl_id = row.downloadable_id.clone();
                    Some((row, dl_id))
                })
                .collect();
        let same_variation = fresh
            .iter()
            .any(|(row, _)| row.variation == request.variation);
        for (row, downloadable_id) in fresh {
            if same_variation && row.variation != request.variation {
                continue;
            }
            let target = UpdateTarget {
                booth_id: request.booth_id.clone(),
                variation: row.variation,
                filename: row.filename,
                title: product.title.clone(),
                account_id: requested_account.map(str::to_string).or(row.account_id),
                downloadable_id,
                generation: None,
            };
            if !targets.contains(&target) {
                targets.push(target);
            }
        }
    }
    targets
}

fn items_by_ids(snapshot: &Snapshot, lookup: &Lookup<'_>, ids: &[String]) -> Vec<ItemView> {
    ids.iter()
        .filter_map(|id| lookup.products.get(id.as_str()))
        .map(|product| item_view(snapshot, lookup, product, false))
        .collect()
}

/// `all_ids` is every product of the kind, in list order.
/// `selected` is the browse key (`None` lists every product of the kind).
/// A genre missing or outside `genres` is counted under `genre::UNSET`.
/// Undownloaded free products that are not classification-pinned leave that
/// genre and are counted only under `genre::FREE`.
pub fn genre_products(
    snapshot: &Snapshot,
    genres: &[(&str, &str)],
    all_ids: &[String],
    selected: Option<&str>,
) -> GenreProducts {
    let lookup = Lookup::new(snapshot);
    let wanted: HashSet<&str> = all_ids.iter().map(String::as_str).collect();
    let mut counts: HashMap<String, u32> = HashMap::new();
    let mut buckets: HashMap<&str, String> = HashMap::new();
    let mut total = 0;
    for product in snapshot
        .products
        .iter()
        .filter(|product| wanted.contains(product.booth_id.as_str()))
    {
        total += 1;
        let key = browse_bucket(snapshot, &lookup, product, genres);
        *counts.entry(key.clone()).or_insert(0) += 1;
        buckets.insert(product.booth_id.as_str(), key);
    }
    let ids: Vec<String> = all_ids
        .iter()
        .filter(|id| match selected {
            None => buckets.contains_key(id.as_str()),
            Some(genre) => buckets.get(id.as_str()).map(String::as_str) == Some(genre),
        })
        .cloned()
        .collect();
    GenreProducts {
        items: items_by_ids(snapshot, &lookup, &ids),
        counts,
        total,
    }
}

fn browse_bucket(
    snapshot: &Snapshot,
    lookup: &Lookup<'_>,
    product: &Product,
    genres: &[(&str, &str)],
) -> String {
    if free_shelf(snapshot, lookup, product) {
        return crate::genre::FREE.to_string();
    }
    product
        .genre
        .as_deref()
        .filter(|genre| genres.iter().any(|(known, _)| known == genre))
        .unwrap_or(crate::genre::UNSET)
        .to_string()
}

/// Free products stay out of the ordinary genres until a local copy exists.
/// A manual placement (both locks) keeps the genre the user chose.
fn free_shelf(snapshot: &Snapshot, lookup: &Lookup<'_>, product: &Product) -> bool {
    if product.category_locked && product.genre_locked {
        return false;
    }
    let free = lookup
        .flags
        .get(product.booth_id.as_str())
        .and_then(|flag| flag.is_free)
        .unwrap_or(false);
    free && !product_has_local_copy(snapshot, lookup, &product.booth_id)
}

/// Same local signal the item card uses: a download placed locally, a linked
/// file that is not one of those downloads, or the stored downloaded flag
/// when placement has not been filled in yet.
fn product_has_local_copy(snapshot: &Snapshot, lookup: &Lookup<'_>, booth_id: &str) -> bool {
    let downloads = download_views(snapshot, lookup, booth_id);
    if downloads.iter().any(|row| row.state == FilePlace::Local) {
        return true;
    }
    let names: HashSet<&str> = downloads.iter().map(|row| row.filename.as_str()).collect();
    if lookup
        .files_of(booth_id)
        .iter()
        .any(|file| !names.contains(file.filename.as_str()))
    {
        return true;
    }
    if !lookup.placed_of(booth_id).is_empty() {
        return false;
    }
    lookup
        .rows_of(booth_id)
        .iter()
        .any(|row| row.downloaded || row.local_path.is_some())
}

pub fn product_edit_view(snapshot: &Snapshot, booth_id: &str) -> Option<ProductEditView> {
    let product = snapshot
        .products
        .iter()
        .find(|product| product.booth_id == booth_id)?;
    Some(ProductEditView {
        purchased_editions: snapshot
            .manual_editions
            .get(booth_id)
            .cloned()
            .unwrap_or_default(),
        booth_id: product.booth_id.clone(),
        title: product.title.clone(),
        shop: product.shop.clone(),
        url: product.url.clone(),
        thumbnail_url: product.thumbnail_url.clone(),
        thumbnail_path: product.thumbnail_path.clone(),
        category: product.category,
        genre: product.genre.clone(),
        genre_locked: product.genre_locked,
        is_generic: product.is_generic,
        linked_avatar_ids: snapshot
            .links
            .iter()
            .filter(|link| link.product_id == product.booth_id)
            .map(|link| link.avatar_id.clone())
            .collect(),
    })
}

pub fn unlinked_files_page(snapshot: &Snapshot, offset: u32, limit: u32) -> UnlinkedFilesPage {
    let mut rows: Vec<&LocalFile> = snapshot
        .files
        .iter()
        .filter(|file| file.linked_product_id.is_none())
        .collect();
    rows.sort_by(|left, right| left.filename.cmp(&right.filename));
    let titles: HashMap<&str, &str> = snapshot
        .products
        .iter()
        .map(|product| (product.booth_id.as_str(), product.title.as_str()))
        .collect();
    let total = rows.len() as u32;
    let files = rows
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .map(|file| UnlinkedFile {
            path: file.path.clone(),
            filename: file.filename.clone(),
            is_dir: file.is_dir,
            size: file.size,
            match_score: file.match_score,
            candidate_product_id: file.candidate_product_id.clone(),
            candidate_title: file
                .candidate_product_id
                .as_deref()
                .and_then(|id| titles.get(id).copied())
                .map(str::to_string),
        })
        .collect();
    UnlinkedFilesPage { total, files }
}

/// 拡張のサイドパネルに出す 1 商品。ID・名前・ショップ・印だけで、パス・説明・URL は持たない。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PanelItem {
    pub booth_id: String,
    pub title: String,
    pub shop: String,
    pub is_adult: bool,
    pub unpublished: bool,
    pub via_base_body: bool,
    /// 保存済みのサムネイルがある。画像そのものは別の受信口が ID で返す。
    pub has_thumbnail: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PanelSection {
    pub key: String,
    pub label: String,
    pub items: Vec<PanelItem>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PanelAvatar {
    pub id: String,
    pub display_name: String,
    pub owned: bool,
    /// サムネイルを持つ本体の商品 ID。
    pub thumbnail_id: Option<String>,
    pub item_count: u32,
}

fn has_panel_thumbnail(product: &Product) -> bool {
    product
        .thumbnail_path
        .as_deref()
        .is_some_and(|path| !path.is_empty())
        || product
            .thumbnail_url
            .as_deref()
            .is_some_and(crate::thumbnail::is_allowed_url)
}

fn panel_item(lookup: &Lookup<'_>, product: &Product, via_base_body: bool) -> PanelItem {
    let flag = lookup.flags.get(product.booth_id.as_str()).copied();
    PanelItem {
        booth_id: product.booth_id.clone(),
        title: product.title.clone(),
        shop: product.shop.clone(),
        is_adult: flag.and_then(|flag| flag.is_adult).unwrap_or(false),
        unpublished: flag.and_then(|flag| flag.unpublished).unwrap_or(false),
        via_base_body,
        has_thumbnail: has_panel_thumbnail(product),
    }
}

fn panel_genre_label(genres: &[(&str, &str)], key: &str) -> String {
    genres
        .iter()
        .find(|(known, _)| *known == key)
        .map(|(_, label)| *label)
        .unwrap_or(match key {
            crate::genre::FREE => "無料",
            _ => "ジャンル未設定",
        })
        .to_string()
}

/// `genres` の順に見出しを並べ、そのあとに無料・ジャンル未設定を置く。空の見出しは出さない。
fn panel_genre_sections(
    genres: &[(&str, &str)],
    rows: Vec<(String, PanelItem)>,
) -> Vec<PanelSection> {
    let mut groups: HashMap<String, Vec<PanelItem>> = HashMap::new();
    for (key, item) in rows {
        groups.entry(key).or_default().push(item);
    }
    genres
        .iter()
        .map(|(key, _)| *key)
        .chain([crate::genre::FREE, crate::genre::UNSET])
        .filter_map(|key| {
            groups.remove(key).map(|items| PanelSection {
                key: key.to_string(),
                label: panel_genre_label(genres, key),
                items,
            })
        })
        .collect()
}

pub struct PanelLibrary<'s> {
    pub avatars: Vec<PanelAvatar>,
    pub compatible_asset_ids: BTreeSet<&'s str>,
}

/// 所持アバターの詳細画面の「対応アイテム」を集約する。本体・汎用・対応版未設定は含めない。
pub fn panel_library(snapshot: &Snapshot) -> PanelLibrary<'_> {
    let lookup = Lookup::new(snapshot);
    let mut compatible_asset_ids = BTreeSet::new();
    let avatars = snapshot
        .avatars
        .iter()
        .filter(|avatar| avatar.owned || referenced_only(&lookup, &avatar.id))
        .map(|avatar| {
            let classified = classify(snapshot, &lookup, avatar);
            if avatar.owned {
                for (_, items) in &classified.sections {
                    compatible_asset_ids
                        .extend(items.iter().map(|(product, _)| product.booth_id.as_str()));
                }
            }
            PanelAvatar {
                id: avatar.id.clone(),
                display_name: avatar.display_name.clone(),
                owned: avatar.owned,
                thumbnail_id: classified
                    .owned
                    .iter()
                    .find(|body| {
                        body.thumbnail_path
                            .as_deref()
                            .is_some_and(|path| !path.is_empty())
                    })
                    .or_else(|| {
                        classified
                            .owned
                            .iter()
                            .find(|body| has_panel_thumbnail(body))
                    })
                    .map(|body| body.booth_id.clone()),
                item_count: classified
                    .sections
                    .iter()
                    .map(|(_, items)| items.len() as u32)
                    .sum(),
            }
        })
        .collect();
    PanelLibrary {
        avatars,
        compatible_asset_ids,
    }
}

/// アバター詳細と同じ並び：本体、ジャンルごとの対応アイテム、汎用、対応版未設定。
pub fn panel_avatar_sections(snapshot: &Snapshot, id: &str) -> Option<Vec<PanelSection>> {
    let avatar = snapshot.avatars.iter().find(|avatar| avatar.id == id)?;
    let lookup = Lookup::new(snapshot);
    let classified = classify(snapshot, &lookup, avatar);
    let plain = |key: &str, label: &str, products: &[&Product]| PanelSection {
        key: key.into(),
        label: label.into(),
        items: products
            .iter()
            .map(|product| panel_item(&lookup, product, false))
            .collect(),
    };
    let genres = crate::genre::ASSET_GENRES;
    let mut seen = HashSet::new();
    let rows = classified
        .sections
        .iter()
        .flat_map(|(_, items)| items.iter())
        .filter(|(product, _)| seen.insert(product.booth_id.as_str()))
        .map(|(product, via_base_body)| {
            let key = product
                .genre
                .as_deref()
                .filter(|genre| genres.iter().any(|(known, _)| known == genre))
                .unwrap_or(crate::genre::UNSET);
            (
                key.to_string(),
                panel_item(&lookup, product, *via_base_body),
            )
        })
        .collect();
    let mut sections = vec![plain("avatar", "アバター本体", &classified.owned)];
    sections.extend(panel_genre_sections(genres, rows));
    sections.push(plain("generic", "汎用", &classified.generic));
    sections.push(plain("edition_unset", "対応版未設定", &classified.unset));
    sections.retain(|section| !section.items.is_empty());
    Some(sections)
}

/// アセット・ワールドの一覧と同じ分け方（ダウンロードしていない無料商品は「無料」）。
pub fn panel_kind_sections(
    snapshot: &Snapshot,
    genres: &[(&str, &str)],
    all_ids: &[String],
) -> Vec<PanelSection> {
    let lookup = Lookup::new(snapshot);
    let rows = all_ids
        .iter()
        .filter_map(|id| lookup.products.get(id.as_str()).copied())
        .map(|product| {
            (
                browse_bucket(snapshot, &lookup, product, genres),
                panel_item(&lookup, product, false),
            )
        })
        .collect();
    panel_genre_sections(genres, rows)
}

/// Index the existing avatar detail sections once for the native library.
/// Compatibility links remain available for editing even when a particular
/// edition wasn't purchased. A generic item doesn't need one ID per avatar.
pub fn attach_native_coverage(snapshot: &Snapshot, library: &mut serde_json::Value) {
    #[derive(Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Coverage<'a> {
        linked: Vec<&'a str>,
        eligible: Vec<&'a str>,
        inherited: Vec<&'a str>,
        unset: Vec<&'a str>,
        generic: bool,
    }
    let mut lookup = Lookup::new(snapshot);
    let mut by_product = HashMap::new();
    for product in &snapshot.products {
        let id = product.booth_id.as_str();
        by_product.insert(
            id,
            Coverage {
                linked: lookup.avatars_of(id).to_vec(),
                ..Coverage::default()
            },
        );
    }
    // Generic products always occupy a separate section. Avoid sorting the
    // same potentially long list for each avatar.
    for index in std::mem::take(&mut lookup.generic_unlinked) {
        let product = &snapshot.products[index];
        if !matches!(product.category, Some(Category::World | Category::Avatar))
            && let Some(entry) = by_product.get_mut(product.booth_id.as_str())
        {
            entry.generic = true;
        }
    }
    for avatar in &snapshot.avatars {
        let classified = classify(snapshot, &lookup, avatar);
        for (_, items) in classified.sections {
            for (product, inherited) in items {
                if let Some(entry) = by_product.get_mut(product.booth_id.as_str()) {
                    entry.eligible.push(&avatar.id);
                    if inherited {
                        entry.inherited.push(&avatar.id);
                    }
                }
            }
        }
        for product in classified.unset {
            if let Some(entry) = by_product.get_mut(product.booth_id.as_str()) {
                entry.unset.push(&avatar.id);
            }
        }
    }
    for category in ["items", "worlds"] {
        if let Some(items) = library[category].as_array_mut() {
            for item in items {
                if let Some(id) = item["id"].as_str()
                    && let Some(coverage) = by_product.get(id)
                {
                    let free = lookup
                        .products
                        .get(id)
                        .is_some_and(|p| free_shelf(snapshot, &lookup, p));
                    // Old name-based labels also feed text search. Restrict them to
                    // the purchased section and keep compatibility IDs for editing.
                    let names: Vec<_> = coverage
                        .eligible
                        .iter()
                        .filter_map(|id| lookup.avatars.get(id).map(|avatar| &avatar.display_name))
                        .collect();
                    if free {
                        item["genre"] = serde_json::json!("無料");
                    }
                    item["avatars"] = serde_json::json!(names);
                    item["coverage"] = serde_json::json!(coverage);
                }
            }
        }
    }
    if let Some(avatars) = library["avatars"].as_array_mut() {
        for row in avatars {
            if let Some(id) = row["id"].as_str()
                && let Some(avatar) = lookup.avatars.get(id)
            {
                row["bodyId"] = serde_json::json!(avatar.base_body.as_deref().unwrap_or(""));
                row["aliases"] = serde_json::json!(avatar.aliases);
                row["isBuiltin"] = serde_json::json!(avatar.is_builtin);
            }
        }
    }
}

fn classify<'s>(snapshot: &'s Snapshot, lookup: &Lookup<'s>, avatar: &Avatar) -> Classified<'s> {
    let family = family_ids(snapshot, avatar);
    let mut unset = Vec::new();
    let mut specific: Vec<(&'static str, &'s Product, bool)> = Vec::new();
    let mut generic = Vec::new();
    let mut owned = Vec::new();
    // Only products linked to this avatar or one of its family, and generic products without
    // any link, can land on the page. Taken in the snapshot's order, as a full scan would.
    let mut candidates: Vec<usize> = family
        .iter()
        .filter_map(|id| lookup.products_of.get(id.as_str()))
        .flatten()
        .filter_map(|product_id| lookup.positions.get(product_id).copied())
        .chain(lookup.generic_unlinked.iter().copied())
        .collect();
    candidates.sort_unstable();
    candidates.dedup();
    for product in candidates
        .into_iter()
        .map(|position| &snapshot.products[position])
    {
        if product.category == Some(Category::World) {
            continue;
        }
        let linked: HashSet<&str> = lookup
            .avatars_of(&product.booth_id)
            .iter()
            .copied()
            .collect();
        let compatibility_linked = linked.contains(avatar.id.as_str());
        let scope = snapshot.purchased_editions.get(&product.booth_id);
        let purchased: HashSet<&str> = scope
            .map(|s| s.avatar_ids.iter().map(String::as_str).collect())
            .unwrap_or_default();
        let in_family = purchased
            .iter()
            .any(|id| linked.contains(id) && family.contains(*id));
        let directly_linked = linked.contains(avatar.id.as_str());
        if product.category == Some(Category::Avatar) {
            if directly_linked {
                owned.push(product);
            }
            continue;
        }
        if scope.is_none_or(|s| s.mode == "unknown") && compatibility_linked {
            unset.push(product);
            continue;
        }
        let directly_linked = compatibility_linked && purchased.contains(avatar.id.as_str());
        // Sharing a body does not establish compatibility with another head.
        if directly_linked
            || (!compatibility_linked && in_family && product.category != Some(Category::Hair))
        {
            let key = product
                .category
                .map(Category::as_str)
                .unwrap_or("uncategorized");
            specific.push((key, product, !directly_linked));
        } else if product.is_generic && linked.is_empty() {
            generic.push(product);
        }
    }
    specific.sort_by(|left, right| {
        left.1
            .title
            .cmp(&right.1.title)
            .then_with(|| left.1.booth_id.cmp(&right.1.booth_id))
    });
    generic.sort_by(|left, right| left.title.cmp(&right.title));
    let mut sections = Vec::new();
    for key in [
        "outfit",
        "hair",
        "accessory",
        "texture",
        "gimmick",
        "other",
        "uncategorized",
    ] {
        let items: Vec<(&Product, bool)> = specific
            .iter()
            .filter(|(category, _, _)| *category == key)
            .map(|(_, product, via_base_body)| (*product, *via_base_body))
            .collect();
        if !items.is_empty() {
            sections.push((key, items));
        }
    }
    Classified {
        owned,
        sections,
        generic,
        unset,
    }
}

fn outfits_for_adjustment(
    snapshot: &Snapshot,
    lookup: &Lookup<'_>,
    avatar: &Avatar,
) -> Vec<ItemView> {
    let family = family_ids(snapshot, avatar);
    let linked: HashSet<&str> = snapshot
        .links
        .iter()
        .map(|link| link.product_id.as_str())
        .collect();
    let supported: HashSet<&str> = snapshot
        .links
        .iter()
        .filter(|link| family.contains(&link.avatar_id))
        .map(|link| link.product_id.as_str())
        .collect();
    let mut outfits: Vec<_> = snapshot
        .products
        .iter()
        .filter(|product| {
            product.category == Some(Category::Outfit)
                && !supported.contains(product.booth_id.as_str())
                && !(product.is_generic && !linked.contains(product.booth_id.as_str()))
        })
        .map(|product| item_view(snapshot, lookup, product, false))
        .collect();
    outfits.sort_by(|left, right| {
        left.title
            .cmp(&right.title)
            .then_with(|| left.booth_id.cmp(&right.booth_id))
    });
    outfits
}

/// アバター詳細の「対応版未設定」の欄と同じ条件（対応先があり、対応版を判定できない）。
fn edition_unset(
    product: &Product,
    scope: Option<&crate::purchased_editions::Choice>,
    linked: bool,
) -> bool {
    product.category != Some(Category::Avatar)
        && linked
        && scope.is_none_or(|choice| choice.mode == "unknown")
}

/// `downloads`（BOOTH のファイル一覧）のうち手元にある件数と、`downloads` 外のスキャン済み
/// ファイル件数（`local_file_count`）の合計。Unity 連携などで「手元にファイルがあるか」を数えるときに使う。
pub fn available_local_file_count(item: &ItemView) -> u32 {
    let downloaded = item
        .downloads
        .iter()
        .filter(|file| file.state == FilePlace::Local)
        .count() as u32;
    downloaded.saturating_add(item.local_file_count)
}

fn item_view(
    snapshot: &Snapshot,
    lookup: &Lookup<'_>,
    product: &Product,
    via_base_body: bool,
) -> ItemView {
    let mut files: Vec<FileBrief> = lookup
        .files_of(&product.booth_id)
        .iter()
        .map(|file| FileBrief {
            path: file.path.clone(),
            filename: file.filename.clone(),
            is_dir: file.is_dir,
            size: file.size,
            match_score: file.match_score,
        })
        .collect();
    let downloads = download_views(snapshot, lookup, &product.booth_id);
    let download_names: HashSet<&str> = downloads
        .iter()
        .map(|file| file.filename.as_str())
        .collect();
    files.retain(|file| !download_names.contains(file.filename.as_str()));
    let local_file_count = files.len() as u32;
    files.truncate(8);
    let flag = lookup.flags.get(product.booth_id.as_str()).copied();
    let scope = snapshot.purchased_editions.get(&product.booth_id);
    let linked_avatar_ids = lookup.avatars_of(&product.booth_id);
    let edition_unset = edition_unset(product, scope, !linked_avatar_ids.is_empty());
    let mut seen_avatars = HashSet::new();
    let mut compatible: Vec<&Avatar> = linked_avatar_ids
        .iter()
        .filter(|id| seen_avatars.insert(**id))
        .filter_map(|id| lookup.avatars.get(*id).copied())
        .collect();
    compatible.sort_by(|left, right| {
        right
            .owned
            .cmp(&left.owned)
            .then_with(|| left.display_name.cmp(&right.display_name))
            .then_with(|| left.id.cmp(&right.id))
    });
    let compatible_avatars = compatible
        .into_iter()
        .map(|avatar| AvatarLink {
            id: avatar.id.clone(),
            display_name: avatar.display_name.clone(),
        })
        .collect();
    ItemView {
        purchased_editions: scope
            .cloned()
            .unwrap_or_else(crate::purchased_editions::Choice::unknown),
        edition_unset,
        compatible_avatars,
        booth_id: product.booth_id.clone(),
        title: product.title.clone(),
        shop: product.shop.clone(),
        url: product.url.clone(),
        description_snippet: product.description_snippet.chars().take(500).collect(),
        thumbnail_url: product.thumbnail_url.clone(),
        thumbnail_path: product.thumbnail_path.clone(),
        category: product.category,
        genre: product.genre.clone(),
        classification_pinned: product.category_locked && product.genre_locked,
        is_generic: product.is_generic,
        confidence: product.confidence,
        via_base_body,
        local_files: files,
        local_file_count,
        variations: variation_views(lookup, &product.booth_id),
        downloads,
        is_free: flag.and_then(|flag| flag.is_free).unwrap_or(false),
        is_adult: flag.and_then(|flag| flag.is_adult).unwrap_or(false),
        unpublished: flag.and_then(|flag| flag.unpublished).unwrap_or(false),
        purchased: flag.is_some_and(|flag| flag.purchased),
        purchase_unverified: flag.is_some_and(|flag| flag.purchase_unverified),
        remote_configured: snapshot.remote_configured,
        remote_checked: snapshot.remote_checked,
        remote_reachable: snapshot.remote_reachable,
    }
}

fn variation_views(lookup: &Lookup<'_>, booth_id: &str) -> Vec<VariationView> {
    let mut rows: Vec<VariationView> = lookup
        .variations_of
        .get(booth_id)
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .map(|row| VariationView {
            name: row.name.clone(),
            owned: row.owned,
        })
        .collect();
    rows.sort_by(|left, right| {
        right
            .owned
            .cmp(&left.owned)
            .then_with(|| left.name.cmp(&right.name))
    });
    rows
}

fn numeric_downloadable_id(id: Option<&str>) -> Option<u64> {
    id?.trim().parse::<u64>().ok()
}

pub(crate) fn file_matches_set(
    set: &HashSet<String>,
    downloadable_id: Option<&str>,
    filename: &str,
) -> bool {
    if let Some(id) = downloadable_id.map(str::trim).filter(|id| !id.is_empty())
        && set.contains(id)
    {
        return true;
    }
    set.contains(filename.trim())
}

fn valid_downloadable_id(id: &str) -> bool {
    let id = id.trim();
    !id.is_empty() && id.len() <= 12 && id.bytes().all(|b| b.is_ascii_digit())
}

fn resolve_owner_download<'a>(
    owners: &'a [(String, String)],
    default_account_id: &str,
) -> Option<(&'a str, Option<&'a str>)> {
    let picked = owners
        .iter()
        .find(|(acc, dl)| acc == default_account_id && valid_downloadable_id(dl))
        .or_else(|| owners.iter().find(|(_, dl)| valid_downloadable_id(dl)))
        .or_else(|| owners.iter().find(|(acc, _)| acc == default_account_id))
        .or_else(|| owners.first())?;
    let dl = picked.1.trim();
    Some((picked.0.as_str(), (!dl.is_empty()).then_some(dl)))
}

fn build_download_view(
    snapshot: &Snapshot,
    booth_id: &str,
    watch: Option<&ProductFileWatch>,
    variation: String,
    filename: String,
    size_bytes: Option<u64>,
    state: FilePlace,
    local_path: Option<String>,
    remote_path: Option<String>,
    downloadable_id: Option<String>,
) -> DownloadView {
    let key = (booth_id.to_string(), variation.clone(), filename.clone());
    let owner_downloads = snapshot.file_account_downloads.get(&key);
    let (account_id, resolved_downloadable_id) = if let Some(owners) = owner_downloads
        && !owners.is_empty()
    {
        if let Some((acc, dl)) = resolve_owner_download(owners, &snapshot.default_account_id) {
            (
                Some(acc.to_string()),
                dl.map(str::to_string).or(downloadable_id),
            )
        } else {
            (None, downloadable_id)
        }
    } else {
        let fallback_acc = snapshot.file_account_owners.get(&key).and_then(|owners| {
            owners
                .iter()
                .find(|acc| acc.as_str() == snapshot.default_account_id)
                .or_else(|| owners.first())
                .cloned()
        });
        (fallback_acc, downloadable_id)
    };
    let matches_any = |set: &HashSet<String>| -> bool {
        if file_matches_set(set, resolved_downloadable_id.as_deref(), &filename) {
            return true;
        }
        owner_downloads.is_some_and(|owners| {
            owners.iter().any(|(_, dl)| {
                let trimmed = dl.trim();
                !trimmed.is_empty() && file_matches_set(set, Some(trimmed), &filename)
            })
        })
    };
    let is_new = watch.is_some_and(|w| matches_any(&w.new_files));
    let superseded = state == FilePlace::Missing
        && watch
            .and_then(|w| w.current_files.as_ref())
            .is_some_and(|current| !current.is_empty() && !matches_any(current));
    let (account_color, account_name) = if snapshot.account_badges.len() > 1 {
        account_id
            .as_deref()
            .and_then(|id| snapshot.account_badges.get(id))
            .map(|(color, name)| (Some(color.clone()), Some(name.clone())))
            .unwrap_or((None, None))
    } else {
        (None, None)
    };
    DownloadView {
        variation,
        filename,
        size_bytes,
        state,
        local_path,
        remote_path,
        downloadable_id: resolved_downloadable_id,
        account_id,
        account_color,
        account_name,
        is_new,
        superseded,
    }
}

fn download_views(snapshot: &Snapshot, lookup: &Lookup<'_>, booth_id: &str) -> Vec<DownloadView> {
    let watch = snapshot.file_watches.get(booth_id);
    let mut rows: Vec<DownloadView> = lookup
        .placed_of(booth_id)
        .iter()
        .map(|row| {
            build_download_view(
                snapshot,
                booth_id,
                watch,
                row.variation.clone(),
                row.filename.clone(),
                row.size_bytes,
                row.state,
                row.local_path.clone(),
                row.remote_path.clone(),
                row.downloadable_id.clone(),
            )
        })
        .collect();
    if rows.is_empty() {
        rows = lookup
            .rows_of(booth_id)
            .iter()
            .map(|row| {
                build_download_view(
                    snapshot,
                    booth_id,
                    watch,
                    row.variation.clone(),
                    row.filename.clone(),
                    row.size_bytes,
                    FilePlace::Missing,
                    row.local_path.clone(),
                    None,
                    row.downloadable_id.clone(),
                )
            })
            .collect();
    }
    rows.sort_by(|left, right| {
        left.superseded
            .cmp(&right.superseded)
            .then_with(|| right.is_new.cmp(&left.is_new))
            .then_with(|| {
                match (
                    numeric_downloadable_id(left.downloadable_id.as_deref()),
                    numeric_downloadable_id(right.downloadable_id.as_deref()),
                ) {
                    (Some(l), Some(r)) => r.cmp(&l),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => std::cmp::Ordering::Equal,
                }
            })
            .then_with(|| left.filename.cmp(&right.filename))
    });
    rows
}

fn family_ids(snapshot: &Snapshot, avatar: &Avatar) -> HashSet<String> {
    let mut ids = HashSet::new();
    ids.insert(avatar.id.clone());
    if let Some(base) = avatar.base_body.as_ref().filter(|base| !base.is_empty()) {
        for other in &snapshot.avatars {
            if other.base_body.as_ref() == Some(base) {
                ids.insert(other.id.clone());
            }
        }
    }
    ids
}

fn referenced_only(lookup: &Lookup<'_>, avatar_id: &str) -> bool {
    lookup.products_of.get(avatar_id).is_some_and(|products| {
        products.iter().any(|product_id| {
            lookup.products.get(product_id).is_some_and(|product| {
                !matches!(product.category, Some(Category::Avatar | Category::World))
            })
        })
    })
}

fn shared_base(left: &Avatar, right: &Avatar) -> bool {
    match (&left.base_body, &right.base_body) {
        (Some(left_base), Some(right_base)) => !left_base.is_empty() && left_base == right_base,
        _ => false,
    }
}

fn base_name(snapshot: &Snapshot, id: Option<&str>) -> Option<String> {
    let id = id?;
    snapshot
        .base_bodies
        .iter()
        .find(|body| body.id == id)
        .map(|body| body.display_name.clone())
}
