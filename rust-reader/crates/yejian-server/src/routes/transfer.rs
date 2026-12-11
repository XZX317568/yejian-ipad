//! LAN Wi-Fi wireless book transfer (`GET /api/system/transfer-info` & `GET /transfer`).
//!
//! Pure Rust standard-library implementation with zero extra crate dependencies:
//! - Detects the primary non-loopback LAN IPv4 address (gracefully falling back to `127.0.0.1`).
//! - Built-in ISO/IEC 18004 QR Code (Version 1..=6, Byte Mode, ECL L) SVG generator.
//! - Self-contained Apple-style single-page HTML uploader with drag-and-drop, multi-file queue,
//!   and real-time `XMLHttpRequest` progress bars posting directly to `/api/library/import`.

use std::net::{IpAddr, UdpSocket};
use std::sync::Arc;

use http::{Request, Response, StatusCode, header};
use hyper::body::Incoming;

use crate::http_util::{ServerBody, attach_cookie, bytes_response, ok_json, parse_query};
use crate::state::AppState;

/// `GET /api/system/transfer-info`
///
/// Returns `{ url, ip, port, token, qr_svg }` for displaying the LAN Wi-Fi transfer
/// QR code modal on iPad.
pub async fn handle_transfer_info(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let ip = detect_lan_ipv4_string();
    let port = extract_port_from_request(&req);
    let token = state.auth.token().to_string();
    let url = format!("http://{ip}:{port}/transfer?token={token}");
    let qr_svg = generate_qr_svg_or_fallback(&url);

    ok_json(&serde_json::json!({
        "url": url,
        "ip": ip,
        "port": port,
        "token": token,
        "qr_svg": qr_svg,
    }))
}

/// `GET /transfer`
///
/// Validates `?token=` (or session cookie / `X-Yejian-Token` header) and serves a
/// self-contained Apple-style HTML upload page for PC/phone browsers on the same LAN.
pub async fn handle_transfer_page(
    state: Arc<AppState>,
    req: Request<Incoming>,
) -> Response<ServerBody> {
    let query = req.uri().query();
    if !state.auth.is_authorized(req.headers(), query) {
        let mut resp = bytes_response(
            StatusCode::UNAUTHORIZED,
            "text/html; charset=utf-8",
            render_unauthorized_html(),
        );
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            http::HeaderValue::from_static("no-store"),
        );
        return resp;
    }

    let qmap = parse_query(query);
    let token = qmap
        .get("token")
        .filter(|t| !t.is_empty())
        .cloned()
        .unwrap_or_else(|| state.auth.token().to_string());

    let html = render_transfer_html(&token);
    let mut resp = bytes_response(StatusCode::OK, "text/html; charset=utf-8", html);
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        http::HeaderValue::from_static("no-store"),
    );
    if state.auth.has_valid_query_token(query) {
        attach_cookie(&mut resp, &state.auth.cookie_header_value());
    }
    resp
}

/// Best-effort non-loopback LAN IPv4 detection via UDP route lookup (no packets sent).
/// Falls back to `127.0.0.1` when offline or sandboxed.
fn detect_lan_ipv4_string() -> String {
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() && !v4.is_unspecified() {
                        return v4.to_string();
                    }
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

/// Extracts the listening port from the incoming HTTP `Host` header (or URI authority),
/// falling back to `18620` if unavailable.
fn extract_port_from_request(req: &Request<Incoming>) -> u16 {
    if let Some(host_val) = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()) {
        if let Some(port) = parse_host_port(host_val) {
            return port;
        }
        return 80;
    }
    if let Some(port) = req.uri().port_u16() {
        return port;
    }
    18620
}

fn parse_host_port(host: &str) -> Option<u16> {
    let trimmed = host.trim();
    if let Some(rest) = trimmed.strip_prefix('[') {
        let (_, after) = rest.split_once("]:")?;
        return after.parse::<u16>().ok();
    }
    let (_, port_str) = trimmed.rsplit_once(':')?;
    port_str.parse::<u16>().ok()
}

// =============================================================================
// Lightweight Pure-Rust QR Code (Version 1..=6, Byte Mode, ECL L) SVG Generator
// =============================================================================

struct QrVersionSpec {
    version: u8,
    size: usize,
    total_data_cw: usize,
    ec_cw_per_block: usize,
    num_blocks: usize,
    alignment: &'static [usize],
}

const QR_SPECS_L: &[QrVersionSpec] = &[
    QrVersionSpec {
        version: 1,
        size: 21,
        total_data_cw: 19,
        ec_cw_per_block: 7,
        num_blocks: 1,
        alignment: &[],
    },
    QrVersionSpec {
        version: 2,
        size: 25,
        total_data_cw: 34,
        ec_cw_per_block: 10,
        num_blocks: 1,
        alignment: &[6, 18],
    },
    QrVersionSpec {
        version: 3,
        size: 29,
        total_data_cw: 55,
        ec_cw_per_block: 15,
        num_blocks: 1,
        alignment: &[6, 22],
    },
    QrVersionSpec {
        version: 4,
        size: 33,
        total_data_cw: 80,
        ec_cw_per_block: 20,
        num_blocks: 1,
        alignment: &[6, 26],
    },
    QrVersionSpec {
        version: 5,
        size: 37,
        total_data_cw: 108,
        ec_cw_per_block: 26,
        num_blocks: 1,
        alignment: &[6, 30],
    },
    QrVersionSpec {
        version: 6,
        size: 41,
        total_data_cw: 136,
        ec_cw_per_block: 18,
        num_blocks: 2,
        alignment: &[6, 34],
    },
];

/// Generates a clean `<svg>` QR code for `text`, or a graceful fallback card SVG if `text`
/// exceeds Version 6-L byte capacity (134 bytes).
fn generate_qr_svg_or_fallback(text: &str) -> String {
    match encode_qr_matrix(text.as_bytes()) {
        Some((size, modules)) => render_qr_svg(size, &modules),
        None => render_qr_fallback_svg(),
    }
}

fn render_qr_svg(size: usize, modules: &[bool]) -> String {
    let quiet = 4usize;
    let total = size + quiet * 2;
    let mut path = String::with_capacity(size * size * 6);
    for y in 0..size {
        for x in 0..size {
            if modules[y * size + x] {
                let px = x + quiet;
                let py = y + quiet;
                use std::fmt::Write;
                let _ = write!(path, "M{px},{py}h1v1h-1z");
            }
        }
    }
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" shape-rendering="crispEdges" role="img" aria-label="Wi-Fi 传书二维码"><rect width="{total}" height="{total}" fill="#ffffff"/><path fill="#111111" d="{path}"/></svg>"##
    )
}

fn render_qr_fallback_svg() -> String {
    r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240" role="img" aria-label="请复制下方局域网地址"><rect width="240" height="240" rx="16" fill="#f5f5f7"/><rect x="14" y="14" width="212" height="212" rx="12" fill="#ffffff" stroke="#d2d2d7" stroke-width="1.5"/><text x="120" y="108" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="14" font-weight="600" fill="#1d1d1f">网址较长</text><text x="120" y="132" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,sans-serif" font-size="12" fill="#6e6e73">请直接复制下方地址访问</text></svg>"##.to_string()
}

fn encode_qr_matrix(data: &[u8]) -> Option<(usize, Vec<bool>)> {
    // Byte mode header for Version 1..=6 is 4-bit mode (0100) + 8-bit length = 12 bits,
    // plus at least 4 bits for padding alignment -> max payload = total_data_cw - 2.
    let spec = QR_SPECS_L
        .iter()
        .find(|s| data.len() + 2 <= s.total_data_cw)?;

    let mut bits = Vec::with_capacity(spec.total_data_cw * 8);
    // Mode indicator: Byte mode = 0100
    push_bits(&mut bits, 0b0100, 4);
    // Character count indicator (8 bits for Versions 1..=9)
    push_bits(&mut bits, data.len() as u32, 8);
    for &b in data {
        push_bits(&mut bits, b as u32, 8);
    }

    let capacity_bits = spec.total_data_cw * 8;
    let terminator_len = (capacity_bits - bits.len()).min(4);
    push_bits(&mut bits, 0, terminator_len);
    while bits.len() % 8 != 0 {
        bits.push(false);
    }

    let mut data_codewords = Vec::with_capacity(spec.total_data_cw);
    for chunk in bits.chunks(8) {
        let mut byte = 0u8;
        for &bit in chunk {
            byte = (byte << 1) | u8::from(bit);
        }
        data_codewords.push(byte);
    }
    let pad_bytes = [0xECu8, 0x11u8];
    let mut pad_idx = 0usize;
    while data_codewords.len() < spec.total_data_cw {
        data_codewords.push(pad_bytes[pad_idx % 2]);
        pad_idx += 1;
    }

    // Split into blocks, compute Reed-Solomon EC codewords, and interleave.
    let block_data_len = spec.total_data_cw / spec.num_blocks;
    let mut data_blocks: Vec<&[u8]> = Vec::with_capacity(spec.num_blocks);
    let mut ec_blocks: Vec<Vec<u8>> = Vec::with_capacity(spec.num_blocks);
    let gen_poly = rs_generator_poly(spec.ec_cw_per_block);

    for i in 0..spec.num_blocks {
        let start = i * block_data_len;
        let block = &data_codewords[start..start + block_data_len];
        data_blocks.push(block);
        ec_blocks.push(rs_compute_remainder(block, &gen_poly));
    }

    let mut final_codewords =
        Vec::with_capacity(spec.total_data_cw + spec.ec_cw_per_block * spec.num_blocks);
    for i in 0..block_data_len {
        for block in &data_blocks {
            final_codewords.push(block[i]);
        }
    }
    for i in 0..spec.ec_cw_per_block {
        for block in &ec_blocks {
            final_codewords.push(block[i]);
        }
    }

    let size = spec.size;
    let mut base_modules = vec![false; size * size];
    let mut is_function = vec![false; size * size];

    place_function_patterns(spec, &mut base_modules, &mut is_function);
    place_data_bits(size, &final_codewords, &mut base_modules, &is_function);

    // Evaluate all 8 mask patterns and select the lowest-penalty mask.
    let mut best_modules = Vec::new();
    let mut best_penalty = u32::MAX;
    for mask in 0u8..8 {
        let mut candidate = base_modules.clone();
        apply_mask(size, mask, &mut candidate, &is_function);
        draw_format_bits(size, mask, &mut candidate);
        let penalty = compute_penalty(size, &candidate);
        if penalty < best_penalty {
            best_penalty = penalty;
            best_modules = candidate;
        }
    }

    Some((size, best_modules))
}

fn push_bits(out: &mut Vec<bool>, val: u32, count: usize) {
    for i in (0..count).rev() {
        out.push(((val >> i) & 1) != 0);
    }
}

fn gf_mul(mut x: u8, mut y: u8) -> u8 {
    let mut z = 0u8;
    for _ in 0..8 {
        if (y & 1) != 0 {
            z ^= x;
        }
        let carry = (x & 0x80) != 0;
        x <<= 1;
        if carry {
            x ^= 0x1D;
        }
        y >>= 1;
    }
    z
}

fn rs_generator_poly(degree: usize) -> Vec<u8> {
    let mut poly = vec![0u8; degree];
    poly[degree - 1] = 1;
    let mut root = 1u8;
    for _ in 0..degree {
        for j in 0..degree {
            poly[j] = gf_mul(poly[j], root);
            if j + 1 < degree {
                poly[j] ^= poly[j + 1];
            }
        }
        root = gf_mul(root, 0x02);
    }
    poly
}

fn rs_compute_remainder(data: &[u8], gen_poly: &[u8]) -> Vec<u8> {
    let mut rem = vec![0u8; gen_poly.len()];
    for &b in data {
        let factor = b ^ rem[0];
        rem.rotate_left(1);
        rem[gen_poly.len() - 1] = 0;
        for (r, &g) in rem.iter_mut().zip(gen_poly.iter()) {
            *r ^= gf_mul(g, factor);
        }
    }
    rem
}

fn set_func(
    size: usize,
    x: isize,
    y: isize,
    dark: bool,
    modules: &mut [bool],
    is_func: &mut [bool],
) {
    if x >= 0 && y >= 0 && (x as usize) < size && (y as usize) < size {
        let idx = (y as usize) * size + (x as usize);
        modules[idx] = dark;
        is_func[idx] = true;
    }
}

fn draw_finder(size: usize, cx: isize, cy: isize, modules: &mut [bool], is_func: &mut [bool]) {
    for dy in -4isize..=4 {
        for dx in -4isize..=4 {
            let dist = dx.abs().max(dy.abs());
            let dark = dist != 2 && dist != 4;
            set_func(size, cx + dx, cy + dy, dark, modules, is_func);
        }
    }
}

fn draw_alignment(size: usize, cx: isize, cy: isize, modules: &mut [bool], is_func: &mut [bool]) {
    for dy in -2isize..=2 {
        for dx in -2isize..=2 {
            let dist = dx.abs().max(dy.abs());
            let dark = dist != 1;
            set_func(size, cx + dx, cy + dy, dark, modules, is_func);
        }
    }
}

fn place_function_patterns(spec: &QrVersionSpec, modules: &mut [bool], is_func: &mut [bool]) {
    let size = spec.size;
    let s = size as isize;

    // Timing patterns
    for i in 0..size {
        let dark = i % 2 == 0;
        set_func(size, 6, i as isize, dark, modules, is_func);
        set_func(size, i as isize, 6, dark, modules, is_func);
    }

    // Three finder patterns + separators
    draw_finder(size, 3, 3, modules, is_func);
    draw_finder(size, s - 4, 3, modules, is_func);
    draw_finder(size, 3, s - 4, modules, is_func);

    // Alignment patterns
    let align = spec.alignment;
    for (i, &ay) in align.iter().enumerate() {
        for (j, &ax) in align.iter().enumerate() {
            let overlaps_finder = (i == 0 && j == 0)
                || (i == 0 && j == align.len() - 1)
                || (i == align.len() - 1 && j == 0);
            if !overlaps_finder {
                draw_alignment(size, ax as isize, ay as isize, modules, is_func);
            }
        }
    }

    // Reserve format info areas + dark module
    for i in 0..=8 {
        if i != 6 {
            set_func(size, 8, i, false, modules, is_func);
            set_func(size, i, 8, false, modules, is_func);
        }
    }
    for i in 0..8 {
        set_func(size, s - 1 - i, 8, false, modules, is_func);
    }
    for i in 0..7 {
        set_func(size, 8, s - 1 - i, false, modules, is_func);
    }
    // Dark module at (8, 4*version + 9)
    set_func(size, 8, (spec.version as isize) * 4 + 9, true, modules, is_func);
}

fn place_data_bits(size: usize, codewords: &[u8], modules: &mut [bool], is_func: &[bool]) {
    let mut bit_idx = 0usize;
    let total_bits = codewords.len() * 8;
    let mut right = (size as isize) - 1;
    let mut upward = true;

    while right >= 1 {
        if right == 6 {
            right -= 1;
        }
        for step in 0..size {
            let y = if upward { size - 1 - step } else { step };
            for dx in 0..2 {
                let x = (right - dx) as usize;
                let idx = y * size + x;
                if !is_func[idx] {
                    let dark = if bit_idx < total_bits {
                        let byte = codewords[bit_idx / 8];
                        ((byte >> (7 - (bit_idx % 8))) & 1) != 0
                    } else {
                        false
                    };
                    modules[idx] = dark;
                    bit_idx += 1;
                }
            }
        }
        right -= 2;
        upward = !upward;
    }
}

fn apply_mask(size: usize, mask: u8, modules: &mut [bool], is_func: &[bool]) {
    for y in 0..size {
        for x in 0..size {
            let idx = y * size + x;
            if is_func[idx] {
                continue;
            }
            let invert = match mask {
                0 => (x + y) % 2 == 0,
                1 => y % 2 == 0,
                2 => x % 3 == 0,
                3 => (x + y) % 3 == 0,
                4 => (x / 3 + y / 2) % 2 == 0,
                5 => (x * y) % 2 + (x * y) % 3 == 0,
                6 => ((x * y) % 2 + (x * y) % 3) % 2 == 0,
                7 => ((x + y) % 2 + (x * y) % 3) % 2 == 0,
                _ => false,
            };
            if invert {
                modules[idx] = !modules[idx];
            }
        }
    }
}

fn draw_format_bits(size: usize, mask: u8, modules: &mut [bool]) {
    // Error correction level L format bits = 01
    let data = (0b01u32 << 3) | u32::from(mask & 7);
    let mut rem = data;
    for _ in 0..10 {
        rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    }
    let bits = ((data << 10) | rem) ^ 0x5412;

    // First copy around top-left finder
    for i in 0..=5 {
        modules[i * size + 8] = ((bits >> i) & 1) != 0;
    }
    modules[7 * size + 8] = ((bits >> 6) & 1) != 0;
    modules[8 * size + 8] = ((bits >> 7) & 1) != 0;
    modules[8 * size + 7] = ((bits >> 8) & 1) != 0;
    for i in 9..15 {
        modules[8 * size + (14 - i)] = ((bits >> i) & 1) != 0;
    }

    // Second copy along top-right & bottom-left
    for i in 0..8 {
        modules[8 * size + (size - 1 - i)] = ((bits >> i) & 1) != 0;
    }
    for i in 8..15 {
        modules[(size - 15 + i) * size + 8] = ((bits >> i) & 1) != 0;
    }
}

fn compute_penalty(size: usize, modules: &[bool]) -> u32 {
    let mut penalty = 0u32;

    // Rule 1: adjacent modules in row/column with same color
    for y in 0..size {
        let mut run_color = modules[y * size];
        let mut run_len = 1u32;
        for x in 1..size {
            let c = modules[y * size + x];
            if c == run_color {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    penalty += 3 + (run_len - 5);
                }
                run_color = c;
                run_len = 1;
            }
        }
        if run_len >= 5 {
            penalty += 3 + (run_len - 5);
        }
    }
    for x in 0..size {
        let mut run_color = modules[x];
        let mut run_len = 1u32;
        for y in 1..size {
            let c = modules[y * size + x];
            if c == run_color {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    penalty += 3 + (run_len - 5);
                }
                run_color = c;
                run_len = 1;
            }
        }
        if run_len >= 5 {
            penalty += 3 + (run_len - 5);
        }
    }

    // Rule 2: 2x2 blocks of same color
    for y in 0..(size - 1) {
        for x in 0..(size - 1) {
            let c = modules[y * size + x];
            if c == modules[y * size + x + 1]
                && c == modules[(y + 1) * size + x]
                && c == modules[(y + 1) * size + x + 1]
            {
                penalty += 3;
            }
        }
    }

    // Rule 4: dark module ratio balance
    let dark_count = modules.iter().filter(|&&m| m).count() as i32;
    let total = (size * size) as i32;
    let k = ((dark_count * 20 - total * 10).abs() + total - 1) / total - 1;
    if k > 0 {
        penalty += (k as u32) * 10;
    }

    penalty
}

// =============================================================================
// Self-contained Apple-style Single-Page HTML Uploader (`GET /transfer`)
// =============================================================================

fn escape_js_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\'' => out.push_str("\\'"),
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            _ => out.push(ch),
        }
    }
    out
}

fn render_unauthorized_html() -> String {
    r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>页间 · Wi-Fi 无线传书</title>
<style>
  :root { color-scheme: light dark; --bg: #f5f5f7; --card: #ffffff; --ink: #1d1d1f; --sub: #6e6e73; --border: rgba(0,0,0,0.08); }
  @media (prefers-color-scheme: dark) { :root { --bg: #000000; --card: #1c1c1e; --ink: #f5f5f7; --sub: #98989d; --border: rgba(255,255,255,0.12); } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; }
  .card { max-width: 420px; width: 100%; padding: 32px 24px; border-radius: 22px; background: var(--card); border: 1px solid var(--border); text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.08); }
  h1 { margin: 0 0 10px; font-size: 20px; font-weight: 700; }
  p { margin: 0; font-size: 14px; line-height: 1.6; color: var(--sub); }
</style>
</head>
<body>
  <main class="card">
    <h1>访问令牌无效或已过期</h1>
    <p>请在 iPad 端打开「页间」书库，点击顶部「Wi-Fi 传书」重新扫码或复制最新网址。</p>
  </main>
</body>
</html>"##.to_string()
}

fn render_transfer_html(token: &str) -> String {
    let escaped_token = escape_js_string(token);
    format!(
        r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>页间 · Wi-Fi 无线传书</title>
<style>
  :root {{
    color-scheme: light dark;
    --bg: #f5f5f7;
    --card: #ffffff;
    --card-2: #f2f2f7;
    --ink: #1d1d1f;
    --ink-2: #6e6e73;
    --accent: #007aff;
    --accent-hover: #0066d6;
    --green: #34c759;
    --red: #ff3b30;
    --border: rgba(0,0,0,0.08);
    --shadow: 0 12px 36px rgba(0,0,0,0.06);
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #000000;
      --card: #1c1c1e;
      --card-2: #2c2c2e;
      --ink: #f5f5f7;
      --ink-2: #98989d;
      --accent: #0a84ff;
      --accent-hover: #409cff;
      --green: #30d158;
      --red: #ff453a;
      --border: rgba(255,255,255,0.12);
      --shadow: 0 12px 36px rgba(0,0,0,0.45);
    }}
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0;
    min-height: 100vh;
    background: var(--bg);
    color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", sans-serif;
    padding: max(24px, env(safe-area-inset-top)) 16px max(32px, env(safe-area-inset-bottom));
    display: flex;
    flex-direction: column;
    align-items: center;
  }}
  .shell {{
    width: 100%;
    max-width: 580px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }}
  .header {{
    text-align: center;
    padding: 8px 0 4px;
  }}
  .badge {{
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 12px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    font-size: 12px;
    font-weight: 600;
    margin-bottom: 10px;
  }}
  .dot {{
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--green);
  }}
  h1 {{
    margin: 0;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }}
  .sub {{
    margin: 8px 0 0;
    font-size: 14px;
    color: var(--ink-2);
    line-height: 1.5;
  }}
  .dropzone {{
    position: relative;
    padding: 40px 24px;
    border-radius: 24px;
    background: var(--card);
    border: 2px dashed var(--border);
    box-shadow: var(--shadow);
    text-align: center;
    cursor: pointer;
    transition: border-color 0.18s ease, transform 0.18s ease, background 0.18s ease;
  }}
  .dropzone:hover, .dropzone.is-drag {{
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 5%, var(--card));
  }}
  .dropzone.is-drag {{
    transform: scale(1.01);
  }}
  .drop-icon {{
    width: 52px;
    height: 52px;
    margin: 0 auto 14px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    color: var(--accent);
    display: grid;
    place-items: center;
  }}
  .drop-title {{
    font-size: 17px;
    font-weight: 600;
    margin: 0 0 6px;
  }}
  .drop-hint {{
    font-size: 13px;
    color: var(--ink-2);
    margin: 0 0 18px;
  }}
  .pick-btn {{
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0 22px;
    border-radius: 999px;
    border: none;
    background: var(--accent);
    color: #fff;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.15s ease;
  }}
  .pick-btn:hover {{ background: var(--accent-hover); }}
  .pick-btn:active {{ transform: scale(0.97); }}
  .queue-card {{
    background: var(--card);
    border-radius: 20px;
    border: 1px solid var(--border);
    box-shadow: var(--shadow);
    padding: 14px 16px;
    display: none;
    flex-direction: column;
    gap: 12px;
  }}
  .queue-card.has-items {{ display: flex; }}
  .queue-head {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 13px;
    font-weight: 600;
    color: var(--ink-2);
  }}
  .clear-btn {{
    border: none;
    background: transparent;
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    padding: 4px 8px;
  }}
  .file-row {{
    padding: 12px;
    border-radius: 14px;
    background: var(--card-2);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }}
  .file-top {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }}
  .file-name {{
    font-size: 14px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }}
  .file-status {{
    font-size: 12px;
    font-weight: 600;
    color: var(--ink-2);
    flex-shrink: 0;
  }}
  .file-status.is-ok {{ color: var(--green); }}
  .file-status.is-err {{ color: var(--red); }}
  .bar-track {{
    height: 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ink) 10%, transparent);
    overflow: hidden;
  }}
  .bar-fill {{
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 0.12s linear;
  }}
  .bar-fill.is-ok {{ background: var(--green); }}
  .bar-fill.is-err {{ background: var(--red); }}
  .footer-note {{
    text-align: center;
    font-size: 12px;
    color: var(--ink-2);
    line-height: 1.6;
  }}
</style>
</head>
<body>
  <main class="shell">
    <header class="header">
      <div class="badge"><span class="dot"></span>已连接至页间书库</div>
      <h1>Wi-Fi 无线传书</h1>
      <p class="sub">选择或拖拽漫画归档，上传完成后 iPad 书库将自动刷新。</p>
    </header>

    <section class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="选择或拖拽漫画文件上传">
      <div class="drop-icon" aria-hidden="true">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 15.5V4.5M7.8 8.7 12 4.5l4.2 4.2"/>
          <path d="M4.5 18.5h15"/>
        </svg>
      </div>
      <p class="drop-title">拖拽文件到此处，或点击选取</p>
      <p class="drop-hint">支持 .cbz · .zip · .cbr · .tar · .js（支持多选）</p>
      <button type="button" class="pick-btn" id="pick-btn">选择文件上传</button>
      <input id="file-input" type="file" multiple accept=".cbz,.zip,.cbr,.cbt,.tar,.js" hidden />
    </section>

    <section class="queue-card" id="queue-card" aria-live="polite">
      <div class="queue-head">
        <span id="queue-summary">传输队列</span>
        <button type="button" class="clear-btn" id="clear-btn">清空记录</button>
      </div>
      <div id="queue-list" style="display:flex;flex-direction:column;gap:10px;"></div>
    </section>

    <p class="footer-note">请保持当前设备与 iPad 处于同一局域网 Wi-Fi 下，传输过程中请勿关闭页间。</p>
  </main>

<script>
(function() {{
  const TOKEN = "{escaped_token}";
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("file-input");
  const pickBtn = document.getElementById("pick-btn");
  const queueCard = document.getElementById("queue-card");
  const queueList = document.getElementById("queue-list");
  const queueSummary = document.getElementById("queue-summary");
  const clearBtn = document.getElementById("clear-btn");

  let totalCount = 0;
  let doneCount = 0;

  function updateSummary() {{
    queueSummary.textContent = "传输队列（" + doneCount + " / " + totalCount + "）";
  }}

  function formatSize(bytes) {{
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let n = bytes;
    while (n >= 1024 && i < units.length - 1) {{ n /= 1024; i++; }}
    return n.toFixed(i === 0 ? 0 : 1) + " " + units[i];
  }}

  function createRow(file) {{
    queueCard.classList.add("has-items");
    const row = document.createElement("div");
    row.className = "file-row";
    const top = document.createElement("div");
    top.className = "file-top";
    const nameEl = document.createElement("div");
    nameEl.className = "file-name";
    nameEl.textContent = file.name + " (" + formatSize(file.size) + ")";
    const statusEl = document.createElement("div");
    statusEl.className = "file-status";
    statusEl.textContent = "等待上传…";
    top.appendChild(nameEl);
    top.appendChild(statusEl);
    const track = document.createElement("div");
    track.className = "bar-track";
    const fill = document.createElement("div");
    fill.className = "bar-fill";
    track.appendChild(fill);
    row.appendChild(top);
    row.appendChild(track);
    queueList.prepend(row);
    return {{ statusEl, fill }};
  }}

  function uploadFile(file) {{
    totalCount += 1;
    updateSummary();
    const ui = createRow(file);

    return new Promise((resolve) => {{
      const xhr = new XMLHttpRequest();
      const url = "/api/library/import?filename=" + encodeURIComponent(file.name);
      xhr.open("POST", url, true);
      xhr.setRequestHeader("X-Yejian-Token", TOKEN);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");

      xhr.upload.onprogress = function(ev) {{
        if (ev.lengthComputable && ev.total > 0) {{
          const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
          ui.fill.style.width = pct + "%";
          ui.statusEl.textContent = "上传中 " + pct + "%";
        }} else {{
          ui.statusEl.textContent = "上传中…";
        }}
      }};

      xhr.onload = function() {{
        doneCount += 1;
        updateSummary();
        let data = null;
        try {{ data = JSON.parse(xhr.responseText || "{{}}"); }} catch (_) {{}}
        if (xhr.status >= 200 && xhr.status < 300 && data && Array.isArray(data.imported) && data.imported.length > 0) {{
          ui.fill.style.width = "100%";
          ui.fill.classList.add("is-ok");
          ui.statusEl.classList.add("is-ok");
          ui.statusEl.textContent = "已入库";
        }} else {{
          const errMsg = (data && data.failed && data.failed[0] && data.failed[0].error)
            || (data && data.error)
            || ("HTTP " + xhr.status);
          ui.fill.style.width = "100%";
          ui.fill.classList.add("is-err");
          ui.statusEl.classList.add("is-err");
          ui.statusEl.textContent = "失败：" + errMsg;
        }}
        resolve();
      }};

      xhr.onerror = function() {{
        doneCount += 1;
        updateSummary();
        ui.fill.style.width = "100%";
        ui.fill.classList.add("is-err");
        ui.statusEl.classList.add("is-err");
        ui.statusEl.textContent = "网络中断";
        resolve();
      }};

      xhr.send(file);
    }});
  }}

  async function handleFiles(fileList) {{
    const files = Array.from(fileList || []);
    for (const f of files) {{
      await uploadFile(f);
    }}
  }}

  pickBtn.addEventListener("click", (e) => {{
    e.stopPropagation();
    fileInput.click();
  }});
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("keydown", (e) => {{
    if (e.key === "Enter" || e.key === " ") {{ e.preventDefault(); fileInput.click(); }}
  }});
  fileInput.addEventListener("change", () => {{
    if (fileInput.files && fileInput.files.length) {{
      handleFiles(fileInput.files);
      fileInput.value = "";
    }}
  }});

  ["dragenter", "dragover"].forEach((ev) => {{
    dropzone.addEventListener(ev, (e) => {{
      e.preventDefault();
      dropzone.classList.add("is-drag");
    }});
  }});
  ["dragleave", "drop"].forEach((ev) => {{
    dropzone.addEventListener(ev, (e) => {{
      e.preventDefault();
      dropzone.classList.remove("is-drag");
    }});
  }});
  dropzone.addEventListener("drop", (e) => {{
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {{
      handleFiles(e.dataTransfer.files);
    }}
  }});
  clearBtn.addEventListener("click", () => {{
    queueList.innerHTML = "";
    totalCount = 0;
    doneCount = 0;
    queueCard.classList.remove("has-items");
  }});
}})();
</script>
</body>
</html>"##
    )
}
