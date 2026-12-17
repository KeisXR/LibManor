//! Small, borrowing reader for Unity's text serialization. Only interpret known
//! fields in class-tagged documents. Never treat asset data as executable YAML.
pub(super) struct Doc<'a> {
    pub class: i32,
    pub id: i64,
    pub stripped: bool,
    pub body: &'a str,
}

pub(super) fn documents(text: &str) -> impl Iterator<Item = Doc<'_>> {
    let mut rest = text.trim_start_matches('\u{feff}');
    std::iter::from_fn(move || {
        loop {
            if rest.is_empty() {
                return None;
            }
            let (chunk, next) = rest
                .split_once("\n--- !u!")
                .map_or((rest, ""), |(chunk, _)| (chunk, &rest[chunk.len() + 1..]));
            rest = next;
            if let Some((head, body)) = chunk.split_once('\n')
                && let Some(meta) = head.strip_prefix("--- !u!")
                && let Some((class, id)) = meta.split_once(" &")
                && let (Ok(class), Some(id)) = (
                    class.parse(),
                    id.split_ascii_whitespace()
                        .next()
                        .and_then(|i| i.parse().ok()),
                )
            {
                return Some(Doc {
                    class,
                    id,
                    stripped: meta.trim_end().ends_with(" stripped"),
                    body,
                });
            }
        }
    })
}

pub(super) fn field<'a>(body: &'a str, key: &str) -> Option<&'a str> {
    body.lines().find_map(|line| {
        line.trim_start()
            .trim_start_matches("- ")
            .strip_prefix(key)?
            .strip_prefix(':')
            .map(str::trim)
    })
}

pub(super) fn reference(value: &str) -> (i64, &str) {
    let mut id = 0;
    let mut guid = "";
    for pair in value
        .trim()
        .trim_start_matches('{')
        .trim_end_matches('}')
        .split(',')
    {
        match pair.trim().split_once(':') {
            Some(("fileID", v)) => id = v.trim().parse().unwrap_or_default(),
            Some(("guid", v))
                if v.trim().len() == 32
                    && v.trim()
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) =>
            {
                guid = v.trim()
            }
            _ => {}
        }
    }
    (id, guid)
}

pub(super) fn scalar(value: &str) -> String {
    let value = value.trim();
    if value.starts_with('"') {
        if let Ok(v) = serde_json::from_str::<String>(value) {
            return v;
        }
    } else if let Some(v) = value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
        return v.replace("''", "'");
    }
    value.into()
}

// Unity YAML の配列要素を字下げで区切る。curve 内のキーを次の binding と混ぜない。
pub(super) fn items<'a>(body: &'a str, name: &str) -> impl Iterator<Item = &'a str> {
    let mut at = 0;
    let mut lines = body.split_inclusive('\n').peekable();
    let header = lines.by_ref().find_map(|line| {
        at += line.len();
        let key = line.trim_start();
        let value = key.strip_prefix(name)?.strip_prefix(':')?;
        Some((line.len() - key.len(), value.trim().is_empty()))
    });
    std::iter::from_fn(move || {
        let (depth, true) = header? else { return None };
        let first = lines.next()?;
        let trimmed = first.trim_start();
        let indent = first.len() - trimmed.len();
        if indent < depth {
            return None;
        }
        let tail = trimmed.strip_prefix("- ")?;
        at += first.len();
        let start = at - tail.len();
        while let Some(line) = lines
            .next_if(|line| line.len() - line.trim_start().len() > indent || line.trim().is_empty())
        {
            at += line.len();
        }
        Some(&body[start..at])
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unity_header_and_scalar() {
        let docs:Vec<_>=documents("%YAML 1.1\r\n--- !u!1 &-135 stripped\r\nGameObject:\r\n  m_Name: \"\\u6625\"\r\n--- !u!4 &8\nTransform:\n").collect();
        assert_eq!(docs.len(), 2);
        assert!(docs[0].stripped);
        assert_eq!(docs[0].id, -135);
        assert_eq!(scalar(field(docs[0].body, "m_Name").unwrap()), "春");
        assert_eq!(reference("{fileID: -2, type: 3}"), (-2, ""));
        assert_eq!(scalar("'a''b'"), "a'b");
    }
}
