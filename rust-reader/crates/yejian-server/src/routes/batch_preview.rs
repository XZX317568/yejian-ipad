//! Read-only, connection-guarded browsing for migration batch preview.

use std::sync::{Arc, LazyLock};

use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;

use crate::auth::generate_session_token;
use crate::http_util::{ServerBody, error_response, ok_json, read_json_body};
use crate::state::AppState;

// Distinct from the API session token; never sent to the browser.
pub(super) static GUARD_KEY: LazyLock<String> = LazyLock::new(generate_session_token);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BatchQuery {
    query: String,
    guard: String,
}

pub(super) async fn browse(
    state: Arc<AppState>,
    source_id: &str,
    request: Request<Incoming>,
) -> Response<ServerBody> {
    let body: BatchQuery = match read_json_body(request).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if body.query.trim().is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_batch_query",
            "缺少作品查询内容",
        );
    }

    let hub = state.sources.clone();
    let source_id = source_id.to_owned();
    match tokio::task::spawn_blocking(move || {
        hub.browse_batch_preview(&source_id, &body.guard, GUARD_KEY.as_bytes(), &body.query)
    })
    .await
    {
        Ok(Ok(Some(page))) => ok_json(&page),
        Ok(Ok(None)) => error_response(
            StatusCode::CONFLICT,
            "batch_source_changed",
            "来源已停用或连接已变更，请返回重新选择",
        ),
        Ok(Err(error)) => error_response(
            StatusCode::BAD_GATEWAY,
            "browse_failed",
            format!("{error:#}"),
        ),
        Err(error) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "browse_failed",
            error.to_string(),
        ),
    }
}
