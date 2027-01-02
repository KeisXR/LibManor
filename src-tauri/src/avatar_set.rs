//! Unity sends evidence, never product IDs or a write request. Only a complete
//! selection can become a review, and only the main window can commit it.
use crate::avatar_set_match::{self, Matches, Observation, Tool, ToolObservation};
use crate::db::asset_sets::{self, Entry, Mutation};
use crate::progress::ProgressGuard;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(test)]
mod tests;

const EVENT: &str = "avatar-set-pending";
const MAX_OPERATIONS: usize = 4;
const MAX_REFS: usize = 16_384;
const MAX_CHUNKS: u32 = 256;
const MAX_TOOLS: usize = 16;
const RECEIVING: Duration = Duration::from_secs(180);
const REVIEW: Duration = Duration::from_secs(15 * 60);
const EXPIRED: &str = "確認の期限が切れたか、すでに処理されました。もう一度候補を取得してください";
const CHANGED: &str = "商品の照合結果が変わりました。もう一度候補を取得してください";
const INVALID: &str = "アバターの参照情報が正しくありません";
const ORDER: &str = "アバターの情報がそろっていません。Unity からもう一度お試しください";
const BUSY: &str = "確認待ちのアバターが多すぎます。先にアプリで確認してください";
const TOO_BIG: &str = "アバターの参照が多すぎます。対象を確認してください";
const LOCKED: &str = "マイセットの確認情報を読み取れません";
type HttpError = (u16, String);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Chunk {
    request_id: String,
    #[serde(default)]
    sequence: u32,
    #[serde(default)]
    last: bool,
    #[serde(default)]
    cancel: bool,
    #[serde(default)]
    project: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    refs: Vec<Observation>,
    #[serde(default)]
    tools: Vec<ToolObservation>,
}

fn guid(value: &str) -> bool {
    crate::mcp_api::token_ok(value)
        && !value.bytes().any(|b| b.is_ascii_uppercase())
        && value.bytes().any(|b| b != b'0')
}

impl Chunk {
    fn parse(json: &str) -> Result<Self, HttpError> {
        if json.len() > crate::unity_bridge::BODY_LIMIT {
            return Err((413, TOO_BIG.into()));
        }
        let invalid = || (400, INVALID.to_string());
        let chunk: Self = serde_json::from_str(json).map_err(|_| invalid())?;
        if !guid(&chunk.request_id) || chunk.sequence >= MAX_CHUNKS {
            return Err(invalid());
        }
        let initial = chunk.sequence == 0 && !chunk.cancel;
        if initial {
            if chunk.project.trim().is_empty()
                || chunk.project.contains('\0')
                || chunk.name.trim().is_empty()
                || chunk.name.chars().count() > 100
                || chunk.name.chars().any(char::is_control)
            {
                return Err(invalid());
            }
        } else if !chunk.project.is_empty() || !chunk.name.is_empty() {
            return Err(invalid());
        }
        if chunk.cancel && (chunk.last || !chunk.refs.is_empty() || !chunk.tools.is_empty()) {
            return Err(invalid());
        }
        if chunk.refs.iter().any(|r| {
            r.part > 1_000_000
                || !guid(&r.guid)
                || !matches!(
                    r.kind.as_str(),
                    "root"
                        | "prefab"
                        | "mesh"
                        | "material"
                        | "texture"
                        | "controller"
                        | "clip"
                        | "tool"
                )
                || !matches!(
                    r.state.as_str(),
                    "active" | "toggle" | "hidden" | "uncertain"
                )
        }) || chunk.tools.iter().any(|t| {
            t.kind != "faceEmo" || !(t.target || t.output) || (!t.guid.is_empty() && !guid(&t.guid))
        }) {
            return Err(invalid());
        }
        Ok(chunk)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Draft {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    saved_source: Option<String>,
    project_id: String,
    project_name: String,
    name: String,
    #[serde(flatten)]
    matches: Matches,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Selection {
    id: String,
    name: String,
    avatar_id: Option<String>,
    booth_ids: Vec<String>,
    tool_kinds: Vec<String>,
}

struct Input {
    saved_key: Option<String>,
    saved_source: Option<String>,
    project: (String, String),
    name: String,
    next: u32,
    refs: Vec<Observation>,
    tools: Vec<ToolObservation>,
}

struct Ready {
    input: Input,
    draft: Draft,
}

enum Phase {
    Upload(Input),
    Resolving,
    Review(Arc<Ready>),
    // Keep a short-lived tombstone so a late first/last chunk cannot re-open a dismissed review.
    Closed,
}

struct Session {
    request: String,
    id: String,
    expires: Instant,
    phase: Phase,
}

impl Session {
    fn close(&mut self) {
        self.phase = Phase::Closed;
        self.expires = Instant::now() + RECEIVING;
    }
}

#[derive(Default)]
pub(crate) struct Inbox(Mutex<Vec<Session>>);

impl Inbox {
    pub(crate) fn has_pending_work(&self) -> bool {
        let Ok(sessions) = self.sessions() else {
            return true;
        };
        sessions.iter().any(|s| !matches!(s.phase, Phase::Closed))
    }

    fn sessions(&self) -> Result<MutexGuard<'_, Vec<Session>>, String> {
        let mut sessions = self.0.lock().map_err(|_| LOCKED.to_string())?;
        let now = Instant::now();
        sessions.retain(|s| s.expires > now);
        Ok(sessions)
    }

    pub(crate) fn pending(&self) -> Result<Vec<Draft>, String> {
        Ok(self
            .sessions()?
            .iter()
            .filter_map(|s| match &s.phase {
                Phase::Review(ready) => Some(ready.draft.clone()),
                _ => None,
            })
            .collect())
    }

    pub(crate) fn dismiss(&self, id: &str) -> Result<(), String> {
        if let Some(s) = self
            .sessions()?
            .iter_mut()
            .find(|s| s.id == id && matches!(s.phase, Phase::Review(_)))
        {
            s.close();
        }
        Ok(())
    }

    fn cancel(&self, request: &str) -> Result<bool, String> {
        let mut sessions = self.sessions()?;
        if let Some(s) = sessions.iter_mut().find(|s| s.request == request) {
            let visible = matches!(s.phase, Phase::Review(_));
            s.close();
            return Ok(visible);
        }
        Ok(false)
    }

    // Never hold the inbox lock while discovering projects or resolving GUIDs.
    fn push(
        &self,
        chunk: Chunk,
        project: Option<(String, String)>,
    ) -> Result<Option<(String, Input)>, HttpError> {
        let mut sessions = self.sessions().map_err(|e| (500, e))?;
        let found = sessions.iter().position(|s| s.request == chunk.request_id);
        let index = match (found, project) {
            (None, Some(project)) if chunk.sequence == 0 => {
                if crate::migration_bridge::running() {
                    return Err((409, crate::migration_bridge::BUSY.into()));
                }
                if sessions
                    .iter()
                    .filter(|s| !matches!(s.phase, Phase::Closed))
                    .count()
                    >= MAX_OPERATIONS
                    || sessions.len() >= 128
                {
                    return Err((429, BUSY.into()));
                }
                sessions.push(Session {
                    request: chunk.request_id,
                    id: crate::mcp_api::generate_token(),
                    expires: Instant::now() + RECEIVING,
                    phase: Phase::Upload(Input {
                        saved_key: None,
                        saved_source: None,
                        name: chunk.name.trim().to_string(),
                        project,
                        next: 0,
                        refs: vec![],
                        tools: vec![],
                    }),
                });
                sessions.len() - 1
            }
            (Some(i), None) if chunk.sequence > 0 => i,
            _ => return Err((409, ORDER.into())),
        };
        let session = &mut sessions[index];
        let Phase::Upload(input) = &mut session.phase else {
            return Err((409, ORDER.into()));
        };
        if input.next != chunk.sequence {
            session.close();
            return Err((409, ORDER.into()));
        }
        if input.refs.len() + chunk.refs.len() > MAX_REFS
            || input.tools.len() + chunk.tools.len() > MAX_TOOLS
            || (!chunk.last && chunk.sequence + 1 == MAX_CHUNKS)
        {
            session.close();
            return Err((413, TOO_BIG.into()));
        }
        input.refs.extend(chunk.refs);
        input.tools.extend(chunk.tools);
        input.next += 1;
        if !chunk.last {
            return Ok(None);
        }
        let Phase::Upload(input) = std::mem::replace(&mut session.phase, Phase::Resolving) else {
            unreachable!()
        };
        Ok(Some((session.id.clone(), input)))
    }

    fn publish(&self, id: String, input: Input, matches: Matches) -> Result<(), String> {
        let mut sessions = self.sessions()?;
        let slot = sessions
            .iter_mut()
            .find(|s| s.id == id && matches!(s.phase, Phase::Resolving))
            .ok_or(EXPIRED)?;
        let draft = Draft {
            id,
            saved_source: input.saved_source.clone(),
            project_id: input.project.0.clone(),
            project_name: input.project.1.clone(),
            name: input.name.clone(),
            matches,
        };
        slot.expires = Instant::now() + REVIEW;
        slot.phase = Phase::Review(Arc::new(Ready { input, draft }));
        Ok(())
    }

    fn review(&self, id: &str) -> Result<Arc<Ready>, String> {
        self.sessions()?
            .iter()
            .find_map(|s| match &s.phase {
                Phase::Review(ready) if s.id == id => Some(ready.clone()),
                _ => None,
            })
            .ok_or_else(|| EXPIRED.into())
    }

    // Recheck after the slow work. Serialize only the short, local commit against
    // dismissal and a second click. A failed transaction leaves the review open.
    fn commit<T>(
        &self,
        ready: &Arc<Ready>,
        save: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let mut sessions = self.sessions()?;
        let slot = sessions
            .iter_mut()
            .find(|s| matches!(&s.phase,Phase::Review(current) if Arc::ptr_eq(current,ready)))
            .ok_or(EXPIRED)?;
        let result = save()?;
        slot.close();
        Ok(result)
    }
}

fn notify(app: &AppHandle) {
    let _ = app.emit_to("main", EVENT, ());
}

fn expire_later(app: &AppHandle, ttl: Duration) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(ttl).await;
        let inbox = app.state::<Inbox>();
        drop(inbox.sessions());
        if ttl == REVIEW {
            notify(&app);
        }
    });
}

fn resolve(app: &AppHandle, input: &Input) -> Result<Matches, String> {
    let guard = ProgressGuard::new(app.clone(), "avatar-set");
    let total = input.refs.len() as u32;
    guard.update(
        0,
        total,
        format!("アバターの商品を照合しています（0 / {total}）"),
    );
    let result = avatar_set_match::resolve(app, &input.refs, &input.tools)?;
    guard.done_with(
        total,
        format!("{} 商品の候補が見つかりました", result.items.len()),
    );
    Ok(result)
}

// Browsing a project must not occupy a review slot or open a save dialog.
pub(crate) fn inspect_saved(
    app: &AppHandle,
    project: (String, String),
    evidence: crate::saved_avatar::Evidence,
) -> Result<Draft, String> {
    let input = Input {
        saved_key: None,
        saved_source: Some(evidence.source),
        project,
        name: evidence.name,
        next: 0,
        refs: evidence.refs,
        tools: evidence.tools,
    };
    let mut matches = resolve(app, &input)?;
    matches.warnings.extend(evidence.warnings);
    Ok(Draft {
        id: String::new(),
        saved_source: input.saved_source,
        project_id: input.project.0,
        project_name: input.project.1,
        name: input.name,
        matches,
    })
}

// A saved scene is another source of observations, with the same limits,
// review lifetime and revalidation at commit. The bridge cannot cancel these IDs.
pub(crate) fn receive_saved(
    app: &AppHandle,
    project: (String, String),
    evidence: crate::saved_avatar::Evidence,
    key: &str,
) -> Result<String, String> {
    let inbox = app.state::<Inbox>();
    let request = format!("saved-{}", crate::mcp_api::generate_token());
    let chunk = Chunk {
        request_id: request.clone(),
        sequence: 0,
        last: true,
        cancel: false,
        name: evidence.name,
        project: String::new(),
        refs: evidence.refs,
        tools: evidence.tools,
    };
    let (id, mut input) = inbox
        .push(chunk, Some(project))
        .map_err(|(_, msg)| msg)?
        .ok_or(INVALID)?;
    input.saved_key = Some(key.to_owned());
    input.saved_source = Some(evidence.source);
    let mut matches = resolve(app, &input).inspect_err(|_| {
        let _ = inbox.cancel(&request);
    })?;
    matches.warnings.extend(evidence.warnings);
    inbox.publish(id.clone(), input, matches)?;
    expire_later(app, REVIEW);
    notify(app);
    Ok(id)
}

pub(crate) fn receive(
    app: &AppHandle,
    body: &str,
    project: impl FnOnce(&str) -> Result<(String, String), HttpError>,
) -> Result<(), HttpError> {
    let chunk = Chunk::parse(body)?;
    let inbox = app.state::<Inbox>();
    if chunk.cancel {
        if inbox.cancel(&chunk.request_id).map_err(|e| (500, e))? {
            notify(app);
        }
        return Ok(());
    }
    let first = chunk.sequence == 0;
    let registered = if first {
        Some(project(&chunk.project)?)
    } else {
        None
    };
    let request = chunk.request_id.clone();
    let finished = inbox.push(chunk, registered)?;
    if first {
        expire_later(app, RECEIVING);
    }
    if let Some((id, input)) = finished {
        let matches = resolve(app, &input).map_err(|e| {
            let _ = inbox.cancel(&request);
            (500, e)
        })?;
        inbox.publish(id, input, matches).map_err(|e| (409, e))?;
        expire_later(app, REVIEW);
        notify(app);
        crate::presence::show_main_later(app);
    }
    Ok(())
}

fn check_selection(
    selection: &Selection,
    original: &Matches,
    current: &Matches,
) -> Result<(Vec<Entry>, Vec<Tool>), String> {
    if selection.booth_ids.is_empty()
        || selection.booth_ids.len() > original.items.len()
        || selection.tool_kinds.len() > original.tools.len()
    {
        return Err("保存する商品を確認してください".into());
    }
    let before: HashMap<_, _> = original.items.iter().map(|c| (&c.booth_id, c)).collect();
    let after: HashMap<_, _> = current.items.iter().map(|c| (&c.booth_id, c)).collect();
    let mut selected = HashSet::new();
    let mut entries = Vec::new();
    for id in &selection.booth_ids {
        if !selected.insert(id) {
            return Err("商品が重複しています".into());
        }
        let old = before.get(id).ok_or(CHANGED)?;
        let new = after.get(id).ok_or(CHANGED)?;
        if old.files != new.files
            || old.body != new.body
            || old.title != new.title
            || old.selected != new.selected
            || (selection.avatar_id == original.avatar_id
                && original.avatar_id != current.avatar_id)
        {
            return Err(CHANGED.into());
        }
        entries.push(Entry {
            booth_id: id.clone(),
            files: new.files.clone(),
        });
    }
    let mut tools = vec![];
    for kind in &selection.tool_kinds {
        let tool = original
            .tools
            .iter()
            .find(|tool| &tool.kind == kind)
            .ok_or(CHANGED)?;
        if !current.tools.contains(tool) || tools.contains(tool) {
            return Err(CHANGED.into());
        }
        tools.push(tool.clone());
    }
    Ok((entries, tools))
}

#[cfg(feature = "uno-host")]
impl Inbox {
    pub(crate) fn editor_drafts(&self) -> Result<Vec<Draft>, String> {
        Ok(self
            .pending()?
            .into_iter()
            .filter(|draft| draft.saved_source.is_none())
            .collect())
    }

    pub(crate) fn dismiss_editor(&self, id: &str) -> Result<(), String> {
        if self.review(id)?.input.saved_key.is_some() {
            return Err(EXPIRED.into());
        }
        self.dismiss(id)
    }

    pub(crate) fn clear_editor(&self) -> Result<(), String> {
        // A wire request id is always a GUID. Saved reviews are local-only.
        for session in self
            .sessions()?
            .iter_mut()
            .filter(|s| !s.request.starts_with("saved-"))
        {
            session.close();
        }
        Ok(())
    }

    pub(crate) fn saved_draft(&self, id: &str) -> Result<Draft, String> {
        let ready = self.review(id)?;
        if ready.input.saved_key.is_none() {
            return Err(EXPIRED.into());
        }
        Ok(ready.draft.clone())
    }
}

#[cfg(feature = "uno-host")]
pub(crate) fn create_editor(app: &AppHandle, selection: Selection) -> Result<Mutation, String> {
    let ready = app.state::<Inbox>().review(&selection.id)?;
    if ready.input.saved_key.is_some() {
        return Err(EXPIRED.into());
    }
    crate::uno_host::projects::avatar_project(app, &ready.draft.project_id)?;
    create(app, selection)
}

#[cfg(feature = "uno-host")]
pub(crate) fn create_saved(app: &AppHandle, selection: Selection) -> Result<Mutation, String> {
    let ready = app.state::<Inbox>().review(&selection.id)?;
    let key = ready.input.saved_key.as_deref().ok_or(EXPIRED)?;
    let project = crate::uno_host::projects::avatar_project(app, &ready.draft.project_id)?;
    // Re-read the same graph by its original content-bound key after confirmation.
    crate::saved_avatar::evidence(app, &project, key)?;
    create(app, selection)
}

pub(crate) fn create(app: &AppHandle, selection: Selection) -> Result<Mutation, String> {
    let inbox = app.state::<Inbox>();
    let ready = inbox.review(&selection.id)?;
    if !crate::commands::unity_project_list_blocking(app)?
        .projects
        .iter()
        .any(|p| p.id == ready.draft.project_id)
    {
        return Err("プロジェクトの登録が変わりました。もう一度候補を取得してください".into());
    }
    let guard = ProgressGuard::new(app.clone(), "avatar-set-save");
    let count = selection.booth_ids.len() as u32;
    guard.update(
        0,
        count,
        format!("選んだ商品を再確認しています（0 / {count}）"),
    );
    let current = avatar_set_match::resolve(app, &ready.input.refs, &ready.input.tools)?;
    let (entries, tools) = check_selection(&selection, &ready.draft.matches, &current)?;
    let tool_count = tools.len();
    let result = {
        let state = app.state::<crate::AppState>();
        let mut db = state.db.lock().map_err(|_| LOCKED)?;
        inbox.commit(&ready, || {
            asset_sets::create_from_avatar(
                &mut db,
                selection.name,
                selection.avatar_id,
                entries,
                tools,
            )
        })?
    };
    guard.done_with(
        count,
        format!("マイセットを作成しました（商品 {count}点・使用ツール {tool_count}件）"),
    );
    Ok(result)
}
