use super::{Counts, model::Reading};
use crate::extra_db::ExtraDb;
use anyhow::Result;
use std::collections::{HashMap, HashSet};

impl Counts {
    fn skip(&mut self, conflict: bool) {
        if conflict {
            self.conflicts += 1;
        } else {
            self.unchanged += 1;
        }
    }
}

impl Reading {
    /// The preview does no writes, even transiently. The restore recomputes
    /// this plan after obtaining the writer lock, never trusting an old preview.
    pub(crate) fn merge(&self, db: &ExtraDb, apply: bool) -> Result<Counts> {
        let mut conn = db.lock_conn()?;
        let tx = conn.transaction_with_behavior(if apply {
            rusqlite::TransactionBehavior::Immediate
        } else {
            rusqlite::TransactionBehavior::Deferred
        })?;
        let local = Reading::snapshot(&tx)?;
        let mut report = Counts::default();
        let works: HashMap<_, _> = local.works.iter().map(|r| (&r.work_key, r)).collect();
        let follows: HashMap<_, _> = local.follows.iter().map(|r| (&r.work_key, r)).collect();
        let chapters: HashMap<_, _> = local.chapters.iter().map(|r| (r.key(), r)).collect();
        let anchors: HashMap<_, _> = local.anchors.iter().map(|r| (r.key(), r)).collect();
        let editions: HashMap<_, _> = local.editions.iter().map(|r| (&r.work_key, r)).collect();

        for work in &self.works {
            if let Some(stored) = works.get(&work.work_key) {
                report.skip(*stored != work);
            } else {
                if apply {
                    work.insert(&tx)?;
                }
                report.works += 1;
            }
        }
        for follow in &self.follows {
            if let Some(stored) = follows.get(&follow.work_key) {
                report.skip(*stored != follow);
            } else if works.get(&follow.work_key).is_some_and(|w| !w.in_library) {
                // A locally unfollowed book must not be silently followed again.
                report.skip(true);
            } else {
                if apply {
                    follow.insert(&tx)?;
                }
                report.follows += 1;
            }
        }

        // Check all member identities before importing any part of a group.
        // Never reparent an existing member or choose a second active edition.
        let active: HashMap<_, _> = local
            .editions
            .iter()
            .filter(|e| e.active)
            .map(|e| (&e.stable_key, &e.work_key))
            .collect();
        let blocked: HashSet<_> = self
            .editions
            .iter()
            .filter(|e| {
                editions
                    .get(&e.work_key)
                    .is_some_and(|l| l.stable_key != e.stable_key)
                    || e.active && active.get(&e.stable_key).is_some_and(|&k| k != &e.work_key)
            })
            .map(|e| &e.stable_key)
            .collect();
        for edition in &self.editions {
            if blocked.contains(&edition.stable_key) {
                report.skip(true);
            } else if let Some(stored) = editions.get(&edition.work_key) {
                report.skip(*stored != edition);
            } else {
                if apply {
                    edition.insert(&tx)?;
                }
                report.editions += 1;
            }
        }
        let mut different = HashSet::new();
        for chapter in &self.chapters {
            if let Some(stored) = chapters.get(&chapter.key()) {
                let conflict = *stored != chapter;
                if conflict {
                    different.insert(chapter.key());
                }
                report.skip(conflict);
            } else {
                if apply {
                    chapter.insert(&tx)?;
                }
                report.chapters += 1;
            }
        }
        for anchor in &self.anchors {
            if different.contains(&anchor.key()) {
                report.skip(true);
            } else if let Some(stored) = anchors.get(&anchor.key()) {
                report.skip(*stored != anchor);
            } else {
                if apply {
                    anchor.insert(&tx)?;
                }
                report.anchors += 1;
            }
        }
        tx.commit()?;
        Ok(report)
    }
}
