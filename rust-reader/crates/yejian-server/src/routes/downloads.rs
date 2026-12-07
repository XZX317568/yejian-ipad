//! Download queue HTTP routes (`GET /api/downloads`, `POST /api/downloads/enqueue`,
//! `POST /api/downloads/:id/action`, and convenience action/delete endpoints).

use std::sync::Arc;

use http::{Request, Response, StatusCode};
use hyper::body::Incoming;
use serde::Deserialize;

use crate::downloads::EnqueueDownloadItem;
use crate::http_util::{ServerBody, error_response, ok_json, read_json_body};
use crate::state::AppState;

/// `GET /api/downloads`
pub async fn handle_list_downloads(state: Arc<AppState>) -> Response<ServerBody> {
    match state.downloads.list_tasks() {
        Ok(tasks) => ok_json(&serde_json::json!({ "tasks": tasks })),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "downloads_list_error",
            format!("{err:#}"),
        ),
    }
}

/// `POST /api/downloads/enqueue` (also aliased at `POST /api/downloads`)
///
/// Accepts either a single chapter JSON object or `{ "chapters": [ ... ] }`.
pub async fn handle_enqueue_downloads(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let raw: serde_json::Value = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    if let Some(arr) = raw.get("chapters").and_then(|v| v.as_array()) {
        let mut tasks = Vec::new();
        let mut failed = Vec::new();
        for entry in arr {
            match serde_json::from_value::<EnqueueDownloadItem>(entry.clone()) {
                Ok(item) => match state.downloads.enqueue(item) {
                    Ok(task) => tasks.push(task),
                    Err(err) => failed.push(serde_json::json!({ "error": format!("{err:#}") })),
                },
                Err(err) => failed.push(serde_json::json!({ "error": format!("{err}") })),
            }
        }
        return ok_json(&serde_json::json!({
            "tasks": tasks,
            "failed": failed,
        }));
    }

    let item: EnqueueDownloadItem = match serde_json::from_value(raw) {
        Ok(v) => v,
        Err(err) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_enqueue_payload",
                format!("invalid download request: {err}"),
            );
        }
    };

    match state.downloads.enqueue(item) {
        Ok(task) => ok_json(&serde_json::json!({
            "task": task,
            "tasks": [task],
        })),
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "enqueue_failed",
            format!("{err:#}"),
        ),
    }
}

#[derive(Debug, Deserialize)]
struct DownloadActionRequest {
    action: String,
}

/// `POST /api/downloads/:id/action`
pub async fn handle_download_action(
    state: Arc<AppState>,
    task_id: &str,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let body: DownloadActionRequest = match read_json_body(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    apply_named_action(state, task_id, body.action.trim())
}

/// Direct action endpoints: `POST /api/downloads/:id/pause|resume|retry|prioritize|cancel`
pub async fn handle_download_named_action(
    state: Arc<AppState>,
    task_id: &str,
    action: &str,
) -> Response<ServerBody> {
    apply_named_action(state, task_id, action)
}

fn apply_named_action(
    state: Arc<AppState>,
    task_id: &str,
    action: &str,
) -> Response<ServerBody> {
    match state.downloads.apply_action(task_id, action) {
        Ok(Some(task)) => ok_json(&serde_json::json!({
            "ok": true,
            "task": task,
        })),
        Ok(None) => error_response(
            StatusCode::NOT_FOUND,
            "download_not_found",
            format!("download task not found: {task_id}"),
        ),
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            "download_action_failed",
            format!("{err:#}"),
        ),
    }
}

/// `DELETE /api/downloads/:id`
pub async fn handle_delete_download(
    state: Arc<AppState>,
    task_id: &str,
) -> Response<ServerBody> {
    match state.downloads.remove_task(task_id) {
        Ok(true) => ok_json(&serde_json::json!({
            "ok": true,
            "id": task_id,
            "deleted": true,
        })),
        Ok(false) => error_response(
            StatusCode::NOT_FOUND,
            "download_not_found",
            format!("download task not found: {task_id}"),
        ),
        Err(err) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "download_delete_failed",
            format!("{err:#}"),
        ),
    }
}
