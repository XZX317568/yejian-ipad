//! A manual check uses a fresh instance of the installed JS adapter. An extension
//! may cache its catalogue for hours. Never share that cache or write its prefs.
use super::*;

impl UnifiedSourceHub {
    pub fn with_watch_source<T>(
        &self,
        selected: &UnifiedSourceInfo,
        instance: u64,
        read: impl FnOnce(&JsSourceRuntime) -> Result<T>,
    ) -> Result<T> {
        let current = || -> Result<JsSourceMeta> {
            let state = self.inner.state.lock();
            let mut matches = state.js_sources.iter().filter(|m| m.full_id == selected.id);
            let meta = matches.next().ok_or_else(|| anyhow!("missing source"))?;
            if matches.next().is_some()
                || !selected.enabled
                || state.js_instances.get(&selected.id) != Some(&instance)
                || state.enabled_overrides.get(&selected.id) == Some(&false)
                || meta.to_source_info(true, selected.health, selected.last_error.clone())
                    != *selected
            {
                return Err(anyhow!("changed source"));
            }
            Ok(meta.clone())
        };
        let (meta, script, prefs) = {
            let _writer = self.inner.install_writer.lock();
            let meta = current()?;
            let script = std::fs::read_to_string(self.inner.js_dir.join(&meta.script_file))?;
            let prefs = JsPrefsStore::snapshot(
                self.inner
                    .js_dir
                    .join(format!("{}.prefs.json", meta.raw_id)),
            );
            (meta, script, prefs)
        };
        // No database, install or hub lock during extension code or network I/O.
        let result = with_source_context(&selected.id, || {
            let runtime = JsSourceRuntime::from_script_checked(
                &script,
                Some(&meta.script_file),
                prefs,
                DEFAULT_JS_TIMEOUT,
                Some(&selected.id),
            )?;
            if runtime.meta().base_url != meta.base_url
                || runtime.meta().dialect != meta.dialect
                || runtime.meta().version != meta.version
                || runtime.meta().lang != meta.lang
            {
                return Err(anyhow!("changed source"));
            }
            current()?;
            read(&runtime)
        })?;
        let _writer = self.inner.install_writer.lock();
        let latest = current()?;
        if std::fs::read_to_string(self.inner.js_dir.join(latest.script_file))? != script {
            return Err(anyhow!("replaced source"));
        }
        Ok(result)
    }
}
