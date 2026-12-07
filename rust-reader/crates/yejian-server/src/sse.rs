//! Real-time Server-Sent Events (SSE) broadcaster for `GET /api/events`.
//!
//! Uses a `tokio::sync::broadcast` channel to fan out server notifications
//! (`download_updated`, `translate_done`, `translate_failed`, `updates_checked`,
//! `library_changed`) to all connected WebUI clients, with periodic keep-alive
//! comment pings (`: ping\n\n`) and automatic cleanup when subscribers disconnect.

use std::convert::Infallible;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_util::Stream;
use http::{Response, StatusCode, header};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use tokio::sync::{broadcast, mpsc};

use crate::http_util::{ServerBody, now_millis};

const BROADCAST_CAPACITY: usize = 256;
const CLIENT_QUEUE_CAPACITY: usize = 64;
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Debug, Clone)]
pub struct SseMessage {
    pub event_type: String,
    pub data_json: String,
}

impl SseMessage {
    fn format_frame(&self) -> Bytes {
        let safe_event = self.event_type.replace(['\r', '\n'], "");
        let mut out = String::with_capacity(safe_event.len() + self.data_json.len() + 24);
        out.push_str("event: ");
        out.push_str(&safe_event);
        out.push('\n');
        for line in self.data_json.lines() {
            out.push_str("data: ");
            out.push_str(line);
            out.push('\n');
        }
        out.push('\n');
        Bytes::from(out)
    }
}

/// Shared SSE hub attached to [`crate::state::AppState`].
#[derive(Debug, Clone)]
pub struct SseHub {
    tx: broadcast::Sender<SseMessage>,
}

impl SseHub {
    pub fn new() -> Self {
        let (tx, _rx) = broadcast::channel(BROADCAST_CAPACITY);
        Self { tx }
    }

    /// Publishes an event to all currently connected SSE listeners.
    pub fn emit(&self, event_type: impl Into<String>, payload: serde_json::Value) {
        let data_json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
        let _ = self.tx.send(SseMessage {
            event_type: event_type.into(),
            data_json,
        });
    }

    /// Returns the number of active subscribers (approximate until disconnected tasks exit).
    pub fn subscriber_count(&self) -> usize {
        self.tx.receiver_count()
    }

    /// Subscribes to raw SSE messages (useful for in-process listeners and tests).
    pub fn subscribe(&self) -> broadcast::Receiver<SseMessage> {
        self.tx.subscribe()
    }

    /// Constructs a streaming HTTP SSE response for `GET /api/events`.
    pub fn into_response(&self) -> Response<ServerBody> {
        let mut rx = self.tx.subscribe();
        let (chunk_tx, chunk_rx) = mpsc::channel::<Bytes>(CLIENT_QUEUE_CAPACITY);

        tokio::spawn(async move {
            let hello = SseMessage {
                event_type: "connected".to_string(),
                data_json: serde_json::json!({
                    "ok": true,
                    "ts": now_millis(),
                })
                .to_string(),
            };
            if chunk_tx.send(hello.format_frame()).await.is_err() {
                return;
            }

            let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
            heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Consume the immediate first tick.
            heartbeat.tick().await;

            loop {
                tokio::select! {
                    _ = chunk_tx.closed() => {
                        break;
                    }
                    _ = heartbeat.tick() => {
                        if chunk_tx.send(Bytes::from_static(b": ping\n\n")).await.is_err() {
                            break;
                        }
                    }
                    recv = rx.recv() => {
                        match recv {
                            Ok(msg) => {
                                if chunk_tx.send(msg.format_frame()).await.is_err() {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(skipped)) => {
                                let note = format!(": lagged {skipped}\n\n");
                                if chunk_tx.send(Bytes::from(note)).await.is_err() {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => {
                                break;
                            }
                        }
                    }
                }
            }
        });

        let body_stream = ChannelFrameStream { rx: chunk_rx };
        let body = StreamBody::new(body_stream).boxed_unsync();
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache, no-transform")
            .header(header::CONNECTION, "keep-alive")
            .header("x-accel-buffering", "no")
            .body(body)
            .expect("valid SSE response")
    }
}

struct ChannelFrameStream {
    rx: mpsc::Receiver<Bytes>,
}

impl Stream for ChannelFrameStream {
    type Item = Result<Frame<Bytes>, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => Poll::Ready(Some(Ok(Frame::data(chunk)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Default for SseHub {
    fn default() -> Self {
        Self::new()
    }
}
