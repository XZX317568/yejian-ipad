//! A bounded, complete projection per request, over the existing authenticated
//! transport. Positions are exact (zero based); no path, title, settings, URL,
//! source id, credential, reading timestamp or image crosses this boundary.
//! The conflict's creation time is descriptive, never a merge criterion.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub(super) const BATCH: usize = 32;
pub(super) const MAX_BODY: usize = 64 * 1024;
pub(super) const VERSION: u32 = 2;
pub(super) fn nonce() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}
pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
pub(super) fn book_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Position {
    pub page: u32,
    pub page_fraction: f32,
}
impl Position {
    pub fn valid(self, count: u32) -> bool {
        self.page < count
            && self.page_fraction.is_finite()
            && (0.0..=1.0).contains(&self.page_fraction)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Entity {
    ReadingProgress,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Op {
    Upsert,
    Delete,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    pub change_id: String,
    pub entity: Entity,
    pub entity_key: String,
    pub base_revision: Option<u64>,
    pub operation: Op,
    pub value: Option<Position>,
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolves: Option<String>,
}
impl Change {
    pub fn new(
        id: &str,
        base_revision: Option<u64>,
        value: Option<Position>,
        resolves: Option<String>,
    ) -> Self {
        Self {
            change_id: nonce(),
            entity: Entity::ReadingProgress,
            entity_key: id.to_owned(),
            base_revision,
            operation: if value.is_some() {
                Op::Upsert
            } else {
                Op::Delete
            },
            value,
            deleted: value.is_none(),
            resolves,
        }
    }
    pub fn valid(&self) -> bool {
        valid_id(&self.change_id)
            && book_id(&self.entity_key)
            && self.base_revision != Some(0)
            && self.resolves.as_deref().is_none_or(valid_id)
            && self.deleted == self.value.is_none()
            && self.deleted == (self.operation == Op::Delete)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Head {
    pub revision: u64,
    pub value: Option<Position>,
    pub change_id: String,
    pub from_joiner: bool,
    // Carried through later reading, so a retry can distinguish a resolution
    // from a peer that simply omitted a still-open fork.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Conflict {
    pub conflict_id: String,
    pub entity_key: String,
    pub base_revision: Option<u64>,
    pub created_at: i64,
    pub proposal: Change,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    pub format_version: u32,
    pub device_id: String,
    pub request_id: String,
    pub cursor: String,
    // Explicit intersection of the two native selections. Never broadcast
    // an inventory or discover other records just by advancing a cursor.
    pub books: Vec<String>,
    pub changes: Vec<Change>,
}
impl Request {
    pub fn parse(body: &[u8], expected_device: &str) -> Result<Self, u16> {
        if body.len() > MAX_BODY {
            return Err(413);
        }
        #[derive(Deserialize)]
        struct Version {
            format_version: Option<u32>,
        }
        let version = serde_json::from_slice::<Version>(body).map_err(|_| 400u16)?;
        if version.format_version != Some(VERSION) {
            return Err(426);
        }
        let req: Self = serde_json::from_slice(body).map_err(|_| 400u16)?;
        if req.device_id != expected_device {
            return Err(403);
        }
        if req.books.len() > BATCH || req.changes.len() > BATCH {
            return Err(413);
        }
        let keys: BTreeSet<_> = req.books.iter().collect();
        let mut ids = BTreeSet::new();
        let mut changed = BTreeSet::new();
        if !valid_id(&req.request_id)
            || req.cursor.parse::<u64>().is_err()
            || keys.len() != req.books.len()
            || keys.iter().any(|k| !book_id(k))
            || req.changes.iter().any(|c| {
                !c.valid()
                    || !keys.contains(&c.entity_key)
                    || !ids.insert(&c.change_id)
                    || !changed.insert(&c.entity_key)
            })
        {
            return Err(400);
        }
        Ok(req)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Remote {
    pub entity_key: String,
    pub head: Option<Head>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Outcome>,
}
/// The original decision, not a description of the latest head on a retry.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Outcome {
    pub revision: u64,
    pub conflict_id: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reject {
    pub change_id: String,
    pub code: String,
    pub reason: String,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Response {
    pub format_version: u32,
    pub request_id: String,
    pub accepted_change_ids: Vec<String>,
    pub rejected_changes: Vec<Reject>,
    pub remote_changes: Vec<Remote>,
    pub conflicts: Vec<Conflict>,
    pub next_cursor: String,
    pub has_more: bool,
}
impl Response {
    pub fn new(req: &Request) -> Self {
        Self {
            format_version: VERSION,
            request_id: req.request_id.clone(),
            accepted_change_ids: vec![],
            rejected_changes: vec![],
            remote_changes: vec![],
            conflicts: vec![],
            next_cursor: req.cursor.clone(),
            has_more: false,
        }
    }
    pub fn reject(&mut self, c: &Change, code: &str, reason: &str) {
        self.rejected_changes.push(Reject {
            change_id: c.change_id.clone(),
            code: code.into(),
            reason: reason.into(),
        });
    }
}
