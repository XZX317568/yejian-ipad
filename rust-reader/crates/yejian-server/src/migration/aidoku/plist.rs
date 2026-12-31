//! Restricted binary plist reader. Objects occupy disjoint bounded slices;
//! never deserialize an archive, follow a UID or interpret opaque data.
use super::{
    MAX_BYTES, MAX_TEXT, Shelf,
    projection::{Field, MAX_DEPTH, MAX_KEYS, MAX_NODES},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::collections::HashSet;

const MAX_OBJECTS: usize = 2_000_000;
const APPLE_EPOCH: f64 = 978_307_200.0;

fn uint(bytes: &[u8]) -> u64 {
    debug_assert!((1..=8).contains(&bytes.len()));
    bytes.iter().fold(0, |v, &b| (v << 8) | u64::from(b))
}

fn index(bytes: &[u8]) -> Result<usize> {
    usize::try_from(uint(bytes)).context("invalid plist index")
}

struct Reader<'a> {
    bytes: &'a [u8],
    ranges: Vec<(u32, u32)>,
    seen: Vec<bool>,
    refs: usize,
    nodes: usize,
    budget: usize,
}

pub(super) fn decode(bytes: &[u8], shelf: &mut Shelf) -> Result<()> {
    ensure!(bytes.len() >= 42, "short plist");
    let (body, trailer) = bytes.split_at(bytes.len() - 32);
    let width = trailer[6] as usize;
    let refs = trailer[7] as usize;
    ensure!(
        trailer[..6] == [0; 6] && (1..=8).contains(&width) && (1..=8).contains(&refs),
        "invalid plist trailer"
    );
    let count = index(&trailer[8..16])?;
    let root = index(&trailer[16..24])?;
    let start = index(&trailer[24..])?;
    ensure!(
        root < count
            && count <= MAX_OBJECTS
            && start > 8
            && start <= body.len()
            && body.len() - start == count * width,
        "invalid plist table"
    );
    let mut offsets = Vec::with_capacity(count);
    for (i, raw) in body[start..].chunks_exact(width).enumerate() {
        let offset = index(raw)?;
        ensure!((8..start).contains(&offset), "invalid plist offset");
        offsets.push((offset as u32, i as u32));
    }
    offsets.sort_unstable();
    let mut ranges = vec![(0, 0); count];
    let mut end = start as u32;
    for (offset, i) in offsets.into_iter().rev() {
        ensure!(offset < end, "duplicate plist offset");
        ranges[i as usize] = (offset, end);
        end = offset;
    }
    ensure!(end == 8, "unexpected plist prefix");
    let mut reader = Reader {
        bytes,
        ranges,
        seen: vec![false; count],
        refs,
        nodes: MAX_NODES,
        // Small files should not be able to consume the whole import budget.
        budget: (bytes.len() * 16).clamp(1 << 20, MAX_BYTES * 2),
    };
    reader.read(root, Field::Root, 0, shelf)?;
    ensure!(reader.seen.iter().all(|&v| v), "unreachable plist object");
    Ok(())
}

// The integer following an extended marker is inline, never an object ref.
fn payload(raw: &[u8], unit: usize) -> Result<&[u8]> {
    let short = (raw[0] & 15) as usize;
    let (len, body) = if short == 15 {
        let marker = *raw.get(1).context("missing plist length")?;
        ensure!((0x10..=0x13).contains(&marker), "invalid plist length type");
        let stop = 2 + (1usize << (marker & 15));
        let n = index(raw.get(2..stop).context("truncated plist length")?)?;
        (n, &raw[stop..])
    } else {
        (short, &raw[1..])
    };
    ensure!(
        len.checked_mul(unit) == Some(body.len()),
        "invalid plist object extent"
    );
    Ok(body)
}

fn string(raw: &[u8], keep: bool) -> Result<String> {
    let mut text = String::new();
    match raw[0] >> 4 {
        5 => {
            let data = payload(raw, 1)?;
            ensure!(data.is_ascii(), "invalid plist ASCII");
            if keep {
                ensure!(data.len() <= MAX_TEXT, "oversized plist string");
                text.push_str(std::str::from_utf8(data)?);
            }
        }
        6 => {
            let data = payload(raw, 2)?;
            let units = data
                .chunks_exact(2)
                .map(|v| u16::from_be_bytes([v[0], v[1]]));
            for c in char::decode_utf16(units) {
                let c = c.context("invalid plist UTF-16")?;
                if keep {
                    text.push(c);
                    ensure!(text.len() <= MAX_TEXT, "oversized plist string");
                }
            }
        }
        _ => bail!("plist key is not text"),
    }
    Ok(text)
}

impl<'a> Reader<'a> {
    fn object(&mut self, i: usize) -> Result<&'a [u8]> {
        let &(lo, hi) = self.ranges.get(i).context("invalid plist reference")?;
        let raw = &self.bytes[lo as usize..hi as usize];
        // Foundation interns scalar values, including dictionary keys. Charge
        // every occurrence before decoding, not just each object's first use.
        self.nodes = self.nodes.checked_sub(1).context("plist node limit")?;
        self.budget = self
            .budget
            .checked_sub(raw.len())
            .context("plist expansion limit")?;
        if self.seen[i] && matches!(raw[0] >> 4, 10 | 13) {
            ensure!(
                matches!(raw[0], 0xa0 | 0xd0),
                "cyclic or shared plist container"
            );
        }
        self.seen[i] = true;
        Ok(raw)
    }

    fn read(&mut self, i: usize, field: Field, depth: usize, shelf: &mut Shelf) -> Result<Value> {
        ensure!(depth <= MAX_DEPTH, "plist too deep");
        let raw = self.object(i)?;
        let skip = matches!(field, Field::Skip);
        let marker = raw[0];
        if matches!(field, Field::Date) {
            ensure!(marker == 0x33, "expected plist date");
        }
        let value = match marker {
            0x08 | 0x09 if raw.len() == 1 => Value::Bool(marker == 9),
            0x10..=0x13 if raw.len() == 1 + (1usize << (marker & 15)) => {
                // One-, two- and four-byte plist integers are unsigned.
                Value::from(uint(&raw[1..]) as i64)
            }
            0x22 if raw.len() == 5 => {
                let n = f32::from_bits(uint(&raw[1..]) as u32);
                ensure!(n.is_finite(), "invalid plist float");
                Value::from(n)
            }
            0x23 | 0x33 if raw.len() == 9 => {
                let n = f64::from_bits(uint(&raw[1..]));
                ensure!(n.is_finite(), "invalid plist real");
                if marker == 0x33 {
                    ensure!(
                        skip || matches!(field, Field::Date),
                        "unexpected plist date"
                    );
                    Value::from(n + APPLE_EPOCH)
                } else {
                    Value::from(n)
                }
            }
            0x40..=0x4f if skip => {
                payload(raw, 1)?;
                Value::Null
            }
            0x50..=0x6f => Value::String(string(raw, !skip)?),
            0xa0..=0xaf => {
                let (item, limit, mut out) = field.array()?;
                let refs = payload(raw, self.refs)?.chunks_exact(self.refs);
                ensure!(refs.len() <= limit, "oversized plist array");
                for r in refs {
                    let value = self.read(index(r)?, item, depth + 1, shelf)?;
                    item.push(shelf, &mut out, value)?;
                }
                return Ok(out);
            }
            0xd0..=0xdf => {
                let mut out = field.object()?;
                let body = payload(raw, 2 * self.refs)?;
                let (keys, values) = body.split_at(body.len() / 2);
                ensure!(
                    keys.len() / self.refs <= MAX_KEYS,
                    "oversized plist dictionary"
                );
                let mut seen = HashSet::new();
                for (key, value) in keys
                    .chunks_exact(self.refs)
                    .zip(values.chunks_exact(self.refs))
                {
                    let key = string(self.object(index(key)?)?, true)?;
                    ensure!(seen.insert(key.clone()), "duplicate plist key");
                    let child = field.member(&key);
                    let v = self.read(index(value)?, child, depth + 1, shelf)?;
                    if !matches!(child, Field::Skip)
                        && let Value::Object(fields) = &mut out
                    {
                        fields.insert(key, v);
                    }
                }
                return Ok(out);
            }
            _ => bail!("invalid or unsupported plist object"),
        };
        field.scalar(value)
    }
}
