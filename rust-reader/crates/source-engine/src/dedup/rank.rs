use super::{DedupMangaItem, DedupRankContext};
use crate::unified::{GlobalSearchSourceResult, SourceEcosystem, SourceHealthState, UnifiedManga};
use serde_json::Value;
use std::cmp::Reverse;

pub(super) struct Ranked {
    pub item: DedupMangaItem,
    // Keep unclamped values for comparisons even at the ends of a score band.
    pub order: (i32, i32, i32, Reverse<u64>, bool),
}

pub(super) fn rank(
    source: &GlobalSearchSourceResult,
    manga: &UnifiedManga,
    ctx: &DedupRankContext,
) -> Ranked {
    let id = &source.source_id;
    let health = source
        .error
        .as_ref()
        .map(|err| err.to_health_state())
        .or_else(|| ctx.source_health.get(id).copied())
        .unwrap_or(SourceHealthState::Healthy);
    let telemetry = ctx.source_telemetry.get(id);
    let probe = ctx.probe_results.get(id).unwrap_or(&Value::Null);
    // An unverified attempt may also have ok=false. Only an explicit failure
    // demotes it. A successful search alone says nothing about page access.
    let (status, band, label) = match probe["status"].as_str() {
        Some("failed") => ("failed", 0, "适配器抽检失败"),
        Some("readable") if probe["ok"] == true => ("readable", 2, "适配器抽检可读"),
        _ => ("unverified", 1, "阅读未验证"),
    };
    let mut reasons = vec![label.to_owned()];
    let priority = ctx.source_priorities.get(id).copied().unwrap_or(0);
    let mut points = priority.clamp(-30, 30) / 2;
    if priority != 0 {
        reasons.push(
            if priority > 0 {
                "用户首选"
            } else {
                "已降权"
            }
            .into(),
        );
    }
    let (penalty, diagnosis) = match health {
        SourceHealthState::Healthy => (0, ""),
        SourceHealthState::Degraded => (4, "近期有波动"),
        SourceHealthState::ChallengeRequired => (16, "需网页验证"),
        SourceHealthState::AuthRequired => (18, "需登录"),
        SourceHealthState::Offline | SourceHealthState::Broken => (26, "源异常"),
    };
    points -= penalty;
    if penalty > 0 {
        reasons.push(diagnosis.into());
    }

    let avg_latency_ms = telemetry.and_then(|t| t.avg_latency_ms);
    let timing = probe["first_page_ms"]
        .as_u64()
        .map(|ms| ("抽检首图", ms))
        .or_else(|| probe["latency_ms"].as_u64().map(|ms| ("抽检耗时", ms)))
        .or_else(|| avg_latency_ms.map(|ms| ("历史平均响应", ms)))
        .or_else(|| (source.elapsed_ms > 0).then_some(("搜索耗时", source.elapsed_ms)));
    if let Some((what, ms)) = timing {
        reasons.push(format!("{what} {ms}ms"));
        let speed = match ms {
            0..=350 => 6,
            351..=800 => 4,
            801..=1800 => 2,
            1801..=3500 => 0,
            _ => -5,
        };
        points += speed * if ctx.strategy == "speed" { 2 } else { 1 };
    }
    if let Some(t) = telemetry.filter(|t| t.total_requests >= 2) {
        let pct = (t.success_rate().unwrap_or_default() * 100.0).round() as i32;
        points += match pct {
            95.. => 6,
            80.. => 2,
            60.. => -3,
            _ => -10,
        };
        if status != "failed" {
            reasons.push(format!("历史 HTTP 请求成功率 {pct}%（不含解码）"));
        }
    }
    // Never project the sampled book's chapter_count/latest_at onto this work.
    if status == "readable" {
        let pages = probe["pages_ok"].as_u64().unwrap_or(0);
        if pages > 0 {
            points += pages.min(3) as i32;
            reasons.push(format!("抽检成功 {pages} 页"));
        }
        let w = probe["width"].as_u64().unwrap_or(0);
        let h = probe["height"].as_u64().unwrap_or(0);
        if w > 0 && h > 0 {
            let quality = match w.min(h) {
                1200.. => 7,
                800.. => 4,
                500.. => 1,
                _ => -5,
            };
            points += quality * if ctx.strategy == "quality" { 2 } else { 1 };
            reasons.push(format!("抽检画幅 {w}×{h}"));
        }
    }
    if source.ecosystem == SourceEcosystem::OpdsServer {
        points += if ctx.strategy == "self_hosted" { 12 } else { 3 };
        reasons.push("OPDS 自建库".into());
    }
    let cover_url = manga
        .cover_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if cover_url.is_some() {
        points += 2;
        reasons.push("含封面".into());
    }
    if !manga.authors.is_empty()
        || manga
            .description
            .as_deref()
            .is_some_and(|d| !d.trim().is_empty())
    {
        points += 1;
    }
    let score = match band {
        0 => (10 + points / 2).clamp(0, 24),
        1 => (45 + points).clamp(25, 64),
        _ => (72 + points).clamp(65, 100),
    };
    let route_used = probe["route_used"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| telemetry.and_then(|t| t.last_route_used.clone()));
    Ranked {
        order: (
            band,
            priority,
            points,
            Reverse(timing.map_or(u64::MAX, |(_, ms)| ms)),
            cover_url.is_some(),
        ),
        item: DedupMangaItem {
            source_id: id.clone(),
            source_name: source.source_name.clone(),
            ecosystem: source.ecosystem,
            key: manga.key.clone(),
            title: manga.title.clone(),
            authors: manga.authors.clone(),
            url: manga.url.clone(),
            cover_url: cover_url.map(str::to_owned),
            site_key: ctx
                .source_sites
                .get(id)
                .filter(|key| !key.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| super::site::fallback(id)),
            probe_status: status.into(),
            is_recommended: false,
            score,
            reasons,
            health,
            avg_latency_ms,
            route_used,
        },
    }
}
