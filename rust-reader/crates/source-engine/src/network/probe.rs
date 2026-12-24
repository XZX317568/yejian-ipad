//! Scoped network context. Worker jobs carry a snapshot, never a thread's
//! previous job or a process-wide route override.
use super::*;
use std::cell::RefCell;

#[derive(Clone, Default)]
pub(crate) struct RequestContext {
    source_id: Option<String>,
    probe: Option<Arc<Probe>>,
}

struct Probe {
    route: String,
    deadline: Instant,
    attempts: Mutex<Option<Vec<String>>>,
}

thread_local! {
    static ACTIVE: RefCell<RequestContext> = RefCell::new(RequestContext::default());
}

pub(crate) fn capture_context() -> RequestContext {
    ACTIVE.with(|cell| cell.borrow().clone())
}

impl RequestContext {
    pub(crate) fn run<T>(self, f: impl FnOnce() -> T) -> T {
        struct Restore(RequestContext);
        impl Drop for Restore {
            fn drop(&mut self) {
                ACTIVE.with(|cell| cell.replace(std::mem::take(&mut self.0)));
            }
        }
        let _restore = Restore(ACTIVE.with(|cell| cell.replace(self)));
        f()
    }
}

pub fn current_source_id() -> Option<String> {
    ACTIVE.with(|cell| cell.borrow().source_id.clone())
}

/// Nested provider calls keep the benchmark's canonical source ID and route.
pub fn with_source_context<T>(source_id: &str, f: impl FnOnce() -> T) -> T {
    let mut context = capture_context();
    if context.probe.is_none() {
        context.source_id = Some(source_id.to_owned());
    }
    context.run(f)
}

/// Run synchronous source work on `direct`, `proxy:<id>` or `configured`.
/// Finish/await worker jobs inside `f`. Only dispatched attempts are returned,
/// in first-use order. A rejected route surfaces as a NativeHttp transport error.
pub fn with_probe_route<T>(
    source_id: &str,
    route: &str,
    f: impl FnOnce() -> T,
) -> (T, Vec<String>) {
    struct Close(Arc<Probe>);
    impl Drop for Close {
        fn drop(&mut self) {
            self.0.attempts.lock().take();
        }
    }
    let scope = Close(Arc::new(Probe {
        route: route.to_owned(),
        deadline: Instant::now() + Duration::from_secs(15),
        attempts: Mutex::new(Some(Vec::new())),
    }));
    let result = RequestContext {
        source_id: Some(source_id.to_owned()),
        probe: Some(scope.0.clone()),
    }
    .run(f);
    let routes = scope.0.attempts.lock().take().unwrap_or_default();
    (result, routes)
}

pub(crate) fn probing() -> bool {
    ACTIVE.with(|cell| cell.borrow().probe.is_some())
}

pub(super) fn requested_route() -> Option<String> {
    ACTIVE.with(|cell| cell.borrow().probe.as_ref().map(|p| p.route.clone()))
}

/// Called after URL, client and header validation, just before client.execute.
pub(crate) fn begin_attempt(label: &str, timeout: Duration) -> Result<Duration, String> {
    let Some(probe) = ACTIVE.with(|cell| cell.borrow().probe.clone()) else {
        return Ok(timeout);
    };
    let mut guard = probe.attempts.lock();
    let attempts = guard.as_mut().ok_or("probe scope closed")?;
    let remaining = probe.deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("probe timed out".into());
    }
    if !attempts.iter().any(|item| item == label) {
        attempts.push(label.to_owned());
    }
    Ok(timeout.min(remaining).min(Duration::from_secs(8)))
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Winner {
    route: String,
    expires: Instant,
}

/// Remember only a concrete measured route. Policy is rechecked per URL.
pub fn remember_probe_winner(source_id: &str, route: &str) {
    let cfg = RUNTIME.config.read();
    if source_id.trim().is_empty()
        || !matches!(
            concrete_route(&cfg, route),
            RoutePlan::Direct | RoutePlan::Proxy(_)
        )
    {
        return;
    }
    let now = Instant::now();
    let mut winners = RUNTIME.winners.lock();
    winners.retain(|_, w| w.expires > now);
    winners.insert(
        source_id.to_owned(),
        Winner {
            route: route.to_owned(),
            expires: now + Duration::from_secs(AUTO_ROUTE_TTL_SECS),
        },
    );
}

pub(super) fn winner(source_id: &str) -> Option<Winner> {
    let mut winners = RUNTIME.winners.lock();
    let winner = winners.get(source_id)?;
    if winner.expires > Instant::now() {
        return Some(winner.clone());
    }
    winners.remove(source_id);
    None
}

impl Winner {
    pub(super) fn plan(&self, cfg: &NetworkConfig) -> RoutePlan {
        concrete_route(cfg, &self.route)
    }

    pub(crate) fn invalidate(&self, source_id: &str) {
        let mut winners = RUNTIME.winners.lock();
        if winners.get(source_id) == Some(self) {
            winners.remove(source_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_unwind_restores_parent_and_late_jobs_cannot_dispatch() {
        with_source_context("daily", || {
            let (late, labels) = with_probe_route("outer", "configured", || {
                let result = std::panic::catch_unwind(|| {
                    with_probe_route("inner", "direct", || panic!("fixture"));
                });
                assert!(result.is_err());
                assert_eq!(current_source_id().as_deref(), Some("outer"));
                assert_eq!(requested_route().as_deref(), Some("configured"));
                capture_context()
            });
            assert!(labels.is_empty());
            assert_eq!(current_source_id().as_deref(), Some("daily"));
            assert!(!probing());
            late.run(|| assert!(begin_attempt("direct", Duration::from_secs(1)).is_err()));
        });
        assert_eq!(current_source_id(), None);
    }

    #[test]
    fn concurrent_probes_have_independent_labels_and_bounded_timeouts() {
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for route in ["direct", "proxy:fixture"] {
                let barrier = &barrier;
                scope.spawn(move || {
                    let (_, labels) = with_probe_route(route, route, || {
                        barrier.wait();
                        assert_eq!(requested_route().as_deref(), Some(route));
                        assert_eq!(current_source_id().as_deref(), Some(route));
                        let timeout = begin_attempt(route, Duration::from_secs(100)).unwrap();
                        assert!(timeout <= Duration::from_secs(8));
                        assert_eq!(
                            begin_attempt(route, Duration::from_millis(1)).unwrap(),
                            Duration::from_millis(1)
                        );
                    });
                    assert_eq!(labels, [route]);
                });
            }
        });
    }
}
