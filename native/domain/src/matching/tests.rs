//! The original exhaustive comparison is a test oracle for the scan index.
use super::*;

#[derive(Debug, Clone)]
pub struct LabelScore {
    pub product_id: String,
    pub score: f64,
    pub id_hit: bool,
}

pub fn contains_booth_id(label: &str, booth_id: &str) -> bool {
    if booth_id.len() < 5 || !booth_id.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    let label = nfkc(label);
    let chars: Vec<char> = label.chars().collect();
    let id: Vec<char> = booth_id.chars().collect();
    if chars.len() < id.len() {
        return false;
    }
    for index in 0..=chars.len() - id.len() {
        if chars[index..index + id.len()] != id[..] {
            continue;
        }
        let left_digit = index > 0 && chars[index - 1].is_ascii_digit();
        let right_digit =
            index + id.len() < chars.len() && chars[index + id.len()].is_ascii_digit();
        if !left_digit && !right_digit {
            return true;
        }
    }
    false
}

pub fn score_label(label: &str, title: &str, booth_id: &str) -> (f64, bool) {
    if contains_booth_id(label, booth_id) {
        return (1.0, true);
    }
    let file_spaced = normalize_match_text(label);
    let title_spaced = normalize_match_text(title);
    let file_compact = compact(&file_spaced);
    let title_compact = compact(&title_spaced);
    let mut best: f64 = 0.0;

    if title_compact.chars().count() >= 4 && file_compact.contains(&title_compact) {
        best = best.max(0.94);
    }
    if file_compact.chars().count() >= 6 && title_compact.contains(&file_compact) {
        best = best.max(0.86);
    }
    if ascii_token_hit(&title_spaced, &file_spaced) {
        best = best.max(0.90);
    }
    if title_compact.chars().count() >= 4 && file_compact.chars().count() >= 4 {
        best = best.max(dice(&file_compact, &title_compact));
    }
    (best, false)
}

pub fn choose_match(scores: &[LabelScore]) -> Option<(String, f64)> {
    let mut rows: Vec<&LabelScore> = scores.iter().filter(|score| score.score > 0.0).collect();
    if rows.is_empty() {
        return None;
    }
    rows.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let best = rows[0];
    if best.score < 0.85 {
        return None;
    }
    let second = rows.get(1).map(|score| score.score).unwrap_or(0.0);
    if !best.id_hit && (best.score - second) < 0.04 {
        return None;
    }
    Some((best.product_id.clone(), best.score))
}

fn ascii_token_hit(title_spaced: &str, file_spaced: &str) -> bool {
    let needles = significant_ascii_tokens(title_spaced);
    if needles.is_empty() {
        return false;
    }
    let haystack: HashSet<String> = file_spaced
        .split_whitespace()
        .filter_map(ascii_token)
        .collect();
    needles.iter().any(|token| haystack.contains(token))
}

fn dice(left: &str, right: &str) -> f64 {
    let left_grams = bigrams(left);
    let right_grams = bigrams(right);
    if left_grams.is_empty() || right_grams.is_empty() {
        return 0.0;
    }
    let mut counts = std::collections::HashMap::<String, i32>::new();
    for gram in &left_grams {
        *counts.entry(gram.clone()).or_insert(0) += 1;
    }
    let mut overlap = 0;
    for gram in &right_grams {
        if let Some(count) = counts.get_mut(gram)
            && *count > 0
        {
            overlap += 1;
            *count -= 1;
        }
    }
    (2.0 * overlap as f64) / (left_grams.len() + right_grams.len()) as f64
}

fn bigrams(input: &str) -> Vec<String> {
    let chars: Vec<char> = input.chars().collect();
    if chars.len() < 2 {
        return Vec::new();
    }
    chars
        .windows(2)
        .map(|pair| format!("{}{}", pair[0], pair[1]))
        .collect()
}

#[test]
fn booth_id_must_be_bounded_by_non_digits() {
    assert!(contains_booth_id("item-4876459.zip", "4876459"));
    assert!(!contains_booth_id("148764599.zip", "4876459"));
    assert!(!contains_booth_id("48764590.zip", "4876459"));
}

#[test]
fn title_containment_and_english_token() {
    let (contained, id_hit) = score_label(
        "しなの対応ワンピース.zip",
        "しなの対応ワンピース",
        "1000001",
    );
    assert!(!id_hit);
    assert!(contained >= 0.94);

    let (token, _) = score_label(
        "Lime_outfit_v2.unitypackage",
        "ライム -Lime- / オリジナル3Dモデル",
        "1000002",
    );
    assert!(token >= 0.90);

    let (stone, _) = score_label("limestone_pack.zip", "ライム -Lime-", "1000002");
    assert!(stone < 0.85);

    let (short, _) = score_label("服.zip", "服", "1000003");
    assert!(short < 0.85);
}

#[test]
fn ambiguous_scores_are_not_linked() {
    let scores = vec![
        LabelScore {
            product_id: "a".into(),
            score: 0.94,
            id_hit: false,
        },
        LabelScore {
            product_id: "b".into(),
            score: 0.94,
            id_hit: false,
        },
    ];
    assert!(choose_match(&scores).is_none());

    let identified = vec![
        LabelScore {
            product_id: "a".into(),
            score: 1.0,
            id_hit: true,
        },
        LabelScore {
            product_id: "b".into(),
            score: 0.94,
            id_hit: false,
        },
    ];
    assert_eq!(choose_match(&identified).unwrap().0, "a");
}

#[test]
fn indexed_and_exhaustive_results_agree_including_tied_candidates() {
    let mut products = [
        ("12345", "赤い星のマント"),
        ("34567", "赤い星のマント"),
        ("45678", "こもれび Lime"),
        ("56789", "髪"),
        ("66666", "abababab"),
        ("77777", "VRChat Avatar Dress"),
        ("88888", "しなの向け 春のワンピース"),
        ("99999", "猫ねこネコ"),
        ("11111", "素材 鈴🪄"),
        ("123", "A"),
    ];
    let names = [
        "",
        "０１２３４５",
        "１２３４５",
        "34567.56789",
        "赤い星のマント",
        "Lime_outfit_v2.unitypackage",
        "春のワンピース",
        "髪",
        "素材 鈴🪄",
        "Dress",
        "Avatar",
        "abababa",
        "ababa",
        "Limestone",
        "星のマント専用",
        "猫ねこネコ.zip",
        "赤い星の髪",
        "こもれび",
        "123",
        "VRChat-45678-ver.4.1",
    ];
    for _ in 0..2 {
        products.reverse();
        let index = FileMatcher::new(products);
        for file in names {
            for parent in names {
                let labels = [file.to_owned(), parent.to_owned()];
                let mut scores = Vec::new();
                for (id, title) in products {
                    let mut best = (0.0, false);
                    for name in &labels {
                        let score = score_label(name, title, id);
                        if score.0 > best.0 {
                            best = score;
                        }
                    }
                    if best.0 > 0.0 {
                        scores.push(LabelScore {
                            product_id: id.to_owned(),
                            score: best.0,
                            id_hit: best.1,
                        });
                    }
                }
                let chosen = choose_match(&scores);
                let top = scores.iter().max_by(|a, b| a.score.total_cmp(&b.score));
                let linked = chosen.as_ref().map(|(id, _)| id.as_str());
                let expected = FileMatch {
                    linked,
                    candidate: linked.or_else(|| {
                        top.filter(|s| s.score >= 0.5)
                            .map(|s| s.product_id.as_str())
                    }),
                    score: top.map_or(0.0, |s| s.score),
                };
                assert_eq!(index.match_labels(&labels), expected, "{labels:?}");
            }
        }
    }
}

#[test]
fn exact_directory_wins_and_otherwise_a_single_distinct_id_is_required() {
    let ids = HashSet::from(["12345".to_owned(), "55555".to_owned(), "42".to_owned()]);
    for (path, expected) in [
        ("55555/42/12345.zip", Some("42")),
        (r"library\55555\12345\55555.zip", Some("12345")),
        ("item-１２３４５/item-12345.zip", Some("12345")),
        ("item-12345/item-55555.zip", None),
        ("item-012345/file-42.zip", None),
    ] {
        assert_eq!(booth_id_in_path(path, &ids).as_deref(), expected);
        assert_eq!(
            mentions_excluded(&[path.to_owned()], &ids),
            ids.iter().any(|id| contains_booth_id(path, id))
        );
    }
}
