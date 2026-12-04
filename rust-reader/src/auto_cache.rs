use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const FILE: &str = "auto-cache.json";
pub const EXPIRE_SECS: u64 = 30 * 24 * 60 * 60;

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutoCacheEntry {
    pub task_id: String,
    pub source_id: String,
    pub manga_id: String,
    pub chapter_id: String,
    #[serde(default)]
    pub book_id: Option<String>,
    #[serde(default)]
    pub cbz_name: Option<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub last_accessed_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct AutoCacheStore {
    #[serde(default)]
    entries: HashMap<String, AutoCacheEntry>,
}

#[derive(Clone, Debug, Default)]
pub struct AutoCache {
    root: PathBuf,
    pub entries: HashMap<String, AutoCacheEntry>,
}

impl AutoCache {
    pub fn new(root: PathBuf) -> Self {
        let entries = load(&root).unwrap_or_default();
        Self { root, entries }
    }

    pub fn save(&self) -> anyhow::Result<()> {
        save(&self.root, &self.entries)
    }

    pub fn record_auto(&mut self, task_id: &str, source_id: &str, manga_id: &str, chapter_id: &str) {
        let key = Self::key(source_id, manga_id, chapter_id);
        let ts = now();
        let entry = self.entries.entry(key).or_insert_with(|| AutoCacheEntry {
            task_id: task_id.to_string(),
            source_id: source_id.to_string(),
            manga_id: manga_id.to_string(),
            chapter_id: chapter_id.to_string(),
            book_id: None,
            cbz_name: None,
            created_at: ts,
            last_accessed_at: ts,
        });
        entry.task_id = task_id.to_string();
        entry.last_accessed_at = ts;
        let _ = self.save();
    }

    pub fn touch(&mut self, source_id: &str, manga_id: &str, chapter_id: &str) -> bool {
        let key = Self::key(source_id, manga_id, chapter_id);
        if let Some(entry) = self.entries.get_mut(&key) {
            entry.last_accessed_at = now();
            let _ = self.save();
            true
        } else {
            false
        }
    }

    pub fn remove_manual(&mut self, source_id: &str, manga_id: &str, chapter_id: &str) -> bool {
        let key = Self::key(source_id, manga_id, chapter_id);
        if self.entries.remove(&key).is_some() {
            let _ = self.save();
            true
        } else {
            false
        }
    }

    pub fn remove_task(&mut self, task_id: &str) -> bool {
        let before = self.entries.len();
        self.entries.retain(|_, entry| entry.task_id != task_id);
        if self.entries.len() != before {
            let _ = self.save();
            true
        } else {
            false
        }
    }

    pub fn update_imported(&mut self, task_id: &str, book_id: &str, cbz_name: &str) -> bool {
        if let Some(entry) = self.entries.values_mut().find(|e| e.task_id == task_id) {
            entry.book_id = Some(book_id.to_string());
            entry.cbz_name = Some(cbz_name.to_string());
            let _ = self.save();
            true
        } else {
            false
        }
    }

    #[allow(dead_code)]
    pub fn is_auto(&self, source_id: &str, manga_id: &str, chapter_id: &str) -> bool {
        self.entries.contains_key(&Self::key(source_id, manga_id, chapter_id))
    }

    pub fn expired_entries(&self, now: u64, ttl_secs: u64) -> Vec<AutoCacheEntry> {
        let cutoff = now.saturating_sub(ttl_secs);
        self.entries
            .values()
            .filter(|e| e.last_accessed_at < cutoff)
            .cloned()
            .collect()
    }

    pub fn remove_ids(&mut self, ids: &[String]) {
        let before = self.entries.len();
        self.entries.retain(|k, e| !ids.contains(k) && !ids.contains(&e.task_id) && !e.book_id.as_ref().map_or(false, |b| ids.contains(b)));
        if self.entries.len() != before {
            let _ = self.save();
        }
    }

    fn key(source_id: &str, manga_id: &str, chapter_id: &str) -> String {
        format!("{source_id}\x1f{manga_id}\x1f{chapter_id}")
    }
}

pub fn load(root: &Path) -> anyhow::Result<HashMap<String, AutoCacheEntry>> {
    let path = root.join(FILE);
    match std::fs::read(&path) {
        Ok(bytes) => Ok(serde_json::from_slice::<AutoCacheStore>(&bytes)
            .map_err(|e| anyhow::anyhow!("自动缓存文件损坏: {e}"))?
            .entries),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(anyhow::anyhow!("读取 {} 失败: {e}", path.display())),
    }
}

pub fn save(root: &Path, entries: &HashMap<String, AutoCacheEntry>) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec(&AutoCacheStore { entries: entries.clone() })?;
    std::fs::create_dir_all(root)?;
    let path = root.join(FILE);
    let tmp = root.join(format!("{FILE}.tmp"));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        anyhow::anyhow!("写入 {} 失败: {e}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_cache_round_trips_cleanly_and_handles_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let mut cache = AutoCache::new(dir.path().into());
        assert!(cache.entries.is_empty());

        cache.record_auto("t1", "src1", "m1", "c1");
        assert!(cache.is_auto("src1", "m1", "c1"));
        let loaded = AutoCache::new(dir.path().into());
        assert!(loaded.is_auto("src1", "m1", "c1"));
        let entry = loaded.entries.values().next().unwrap();
        assert_eq!((entry.task_id.as_str(), entry.chapter_id.as_str()), ("t1", "c1"));

        assert!(cache.touch("src1", "m1", "c1"));
        assert!(cache.remove_manual("src1", "m1", "c1"));
        assert!(!cache.is_auto("src1", "m1", "c1"));

        cache.record_auto("t2", "src2", "m2", "c2");
        assert!(cache.remove_task("t2"));
        assert!(cache.entries.is_empty());

        std::fs::write(dir.path().join(FILE), b"invalid json").unwrap();
        assert!(AutoCache::new(dir.path().into()).entries.is_empty());

        // 7. Expired entries returns entries older than ttl_secs
        let mut cache2 = AutoCache::new(dir.path().into());
        cache2.record_auto("t1", "src1", "m1", "c1");
        cache2.entries.get_mut("src1\x1fm1\x1fc1").unwrap().last_accessed_at = 1000;
        cache2.record_auto("t2", "src2", "m2", "c2");
        cache2.entries.get_mut("src2\x1fm2\x1fc2").unwrap().last_accessed_at = 5000;

        let expired = cache2.expired_entries(5000, EXPIRE_SECS);
        assert!(expired.is_empty(), "within 30d not expired");

        let expired = cache2.expired_entries(1000 + EXPIRE_SECS + 1, EXPIRE_SECS);
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].task_id, "t1");
        cache2.remove_ids(&[expired[0].task_id.clone()]);
        assert_eq!(cache2.entries.len(), 1);
    }
}
