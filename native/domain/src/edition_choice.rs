use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub mode: String,
    #[serde(default)]
    pub avatar_ids: Vec<String>,
}
impl Default for Choice {
    fn default() -> Self {
        Self {
            mode: "auto".into(),
            avatar_ids: vec![],
        }
    }
}
impl Choice {
    pub fn unknown() -> Self {
        Self {
            mode: "unknown".into(),
            avatar_ids: vec![],
        }
    }
}
