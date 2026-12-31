//! The same parser handles pasted and scanned invitations. The URI is
//! sensitive; deliberately no Debug, Display or Serde on this type.
use super::{runtime::local, wire::VERSION};
use crate::http_util::now_millis;
use anyhow::{Result, bail, ensure};
use std::{net::SocketAddr, time::Duration};
use url::form_urlencoded;

pub(super) const LIFETIME: Duration = Duration::from_secs(300);
const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PREFIX: &str = "yejian-sync://pair?";
const MAX_ADDRESSES: usize = 8;

pub(super) fn fingerprint(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_lowercase())
}

fn valid_code(s: &str) -> bool {
    let parts: Vec<_> = s.split('-').collect();
    (parts.len() == 1 && (6..=32).contains(&s.len())
        || parts.len() == 3 && parts.iter().all(|p| p.len() == 4))
        && parts
            .iter()
            .all(|p| p.bytes().all(|b| ALPHABET.contains(&b)))
}

fn address(value: &str) -> Result<SocketAddr> {
    let addr = value
        .strip_prefix("https://")
        .and_then(|s| s.parse::<SocketAddr>().ok())
        .ok_or_else(|| anyhow::anyhow!("邀请地址格式不正确"))?;
    ensure!(
        local(addr.ip())
            && addr.port() != 0
            && addr.ip() == addr.ip().to_canonical()
            && !value.contains('%')
            && format!("https://{addr}") == value,
        "邀请只支持本地网络地址"
    );
    Ok(addr)
}

pub struct Invite {
    addresses: Vec<SocketAddr>,
    fingerprint: String,
    pub(super) code: String,
    expires: i64,
}

impl Invite {
    pub(super) fn issue(addr: SocketAddr, host: &str) -> Result<Self> {
        ensure!(fingerprint(host), "本机身份无效");
        address(&format!("https://{addr}"))?;
        let code = rand::random::<[u8; 12]>()
            .chunks(4)
            .map(|bytes| {
                bytes
                    .iter()
                    .map(|b| ALPHABET[(b & 31) as usize] as char)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("-");
        Ok(Self {
            addresses: vec![addr],
            fingerprint: host.into(),
            code,
            expires: now_millis() + LIFETIME.as_millis() as i64,
        })
    }

    pub fn addresses(&self) -> &[SocketAddr] {
        &self.addresses
    }
    pub fn host_fingerprint(&self) -> &str {
        &self.fingerprint
    }
    pub fn expires_at(&self) -> i64 {
        self.expires
    }

    pub(super) fn remaining(&self) -> Result<Duration> {
        let ms = self.expires.saturating_sub(now_millis());
        ensure!(ms > 0, "邀请已过期，请重新生成");
        ensure!(
            ms <= LIFETIME.as_millis() as i64,
            "邀请时间异常，请核对两端时钟"
        );
        Ok(Duration::from_millis(ms as u64))
    }

    /// Supply directly to the native QR renderer or explicit copy action.
    pub fn to_uri(&self) -> String {
        let mut params = form_urlencoded::Serializer::new(String::new());
        for addr in &self.addresses {
            params.append_pair("u", &format!("https://{addr}"));
        }
        params
            .append_pair("f", &self.fingerprint)
            .append_pair("c", &self.code)
            .append_pair("p", &VERSION.to_string())
            .append_pair("e", &self.expires.to_string());
        format!("{PREFIX}{}", params.finish())
    }

    pub fn parse(uri: &str) -> Result<Self> {
        ensure!(
            uri.len() <= 2048 && uri.bytes().all(|c| c.is_ascii_graphic()),
            "邀请链接不完整"
        );
        let query = uri
            .strip_prefix(PREFIX)
            .ok_or_else(|| anyhow::anyhow!("不是页间配对邀请"))?;
        let mut addresses = vec![];
        let mut fields = std::collections::BTreeMap::new();
        for param in query.split('&') {
            let Some((k, v)) = param.split_once('=') else {
                bail!("邀请字段不完整")
            };
            if k == "u" {
                let (_, url) = form_urlencoded::parse(param.as_bytes()).next().unwrap();
                let addr = address(&url)?;
                ensure!(
                    addresses.len() < MAX_ADDRESSES && !addresses.contains(&addr),
                    "邀请地址重复或过多"
                );
                addresses.push(addr);
            } else {
                ensure!(
                    matches!(k, "f" | "c" | "e" | "p") && fields.insert(k, v).is_none(),
                    "邀请字段重复或不支持"
                );
            }
        }
        ensure!(!addresses.is_empty() && fields.len() == 4, "邀请字段不完整");
        ensure!(
            fields["p"] == VERSION.to_string(),
            "配对版本不兼容，请更新页间"
        );
        ensure!(
            fingerprint(fields["f"]) && valid_code(fields["c"]),
            "邀请校验信息格式不正确"
        );
        let expires = fields["e"]
            .parse::<i64>()
            .ok()
            .filter(|t| t.to_string() == fields["e"])
            .ok_or_else(|| anyhow::anyhow!("邀请时间无效"))?;
        let value = Self {
            addresses,
            fingerprint: fields["f"].into(),
            code: fields["c"].into(),
            expires,
        };
        value.remaining()?;
        Ok(value)
    }
}
