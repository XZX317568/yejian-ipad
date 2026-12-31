//! Authenticated, read-only server shelf. Never forward resolver messages,
// upstream addresses or credentials into the WebView.
use crate::http_util::{ServerBody, error_response, ok_json, parse_query};
use crate::state::AppState;
use http::{Response, StatusCode, header};
use std::sync::Arc;
use yejian_sources::unified::SourceDiagnosis;

pub(super) async fn handle(
    state: Arc<AppState>,
    server: &str,
    query: Option<&str>,
) -> Response<ServerBody> {
    let mut args = parse_query(query);
    let q = args.remove("q").unwrap_or_default();
    let first = args.get("first").map_or(Ok(24), |s| s.parse::<usize>());
    let after = args.get("after").map(|s| s.parse::<i32>()).transpose();
    let (Ok(first @ 1..=48), Ok(after)) = (first, after) else {
        return error_response(StatusCode::BAD_REQUEST, "invalid_paging", "请重新打开书架");
    };
    if after.is_some_and(|n| n < 1) || q.chars().count() > 200 {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_query",
            "请检查搜索词或重新打开书架",
        );
    }
    let hub = state.sources.clone();
    let id = server.to_owned();
    let result =
        tokio::task::spawn_blocking(move || hub.suwayomi_library(&id, &q, first, after)).await;
    let mut response = match result {
        Ok(Ok(page)) => ok_json(&page),
        Ok(Err(err)) => {
            let d = err.downcast_ref::<SourceDiagnosis>();
            let (code, message) = match d.map(|d| d.kind.as_str()) {
                Some("auth") => ("shelf_auth", "请检查服务器的登录信息"),
                Some("network") => ("shelf_offline", "暂时连不上服务器，请检查连接后重试"),
                Some("not_found") => ("shelf_changed", "服务器已更换或移除，请重新打开发现"),
                Some("rate_limit") => ("shelf_busy", "服务器繁忙，请稍后重试"),
                Some("broken") if d.is_some_and(|d| d.message == "当前服务不支持读取书架") => {
                    (
                        "shelf_unavailable",
                        "此版本不支持服务器书架，仍可按来源浏览",
                    )
                }
                _ => ("shelf_invalid", "未能读取完整书架，请刷新后重试"),
            };
            error_response(StatusCode::BAD_GATEWAY, code, message)
        }
        Err(_) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "shelf_failed",
            "书架加载失败，请重试",
        ),
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

/// Reads only on a possible move/reuse. Exact prefix comparison is
/// essential: '_' in a generated server id must not behave like SQL LIKE.
pub(super) fn in_use(state: &AppState, id: &str) -> anyhow::Result<bool> {
    let prefix = format!("mihon:{id}:");
    let recorded: bool = state.extra_db.lock_conn()?.query_row(
        "SELECT EXISTS(SELECT 1 FROM online_works WHERE instr(source_id, ?1)=1)
             OR EXISTS(SELECT 1 FROM online_editions WHERE instr(source_id, ?1)=1)
             OR EXISTS(SELECT 1 FROM download_tasks WHERE instr(source_id, ?1)=1)
             OR EXISTS(SELECT 1 FROM followed_works WHERE instr(source_id, ?1)=1)
             OR EXISTS(SELECT 1 FROM chapter_read_states WHERE instr(work_key, ?1)=1)",
        [&prefix],
        |row| row.get(0),
    )?;
    Ok(recorded || state.library.uses_source_prefix(&prefix)?)
}
