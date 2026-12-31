use std::collections::HashSet;
use std::fmt;

use super::{
    MAX_TEXT, Shelf,
    projection::{Field, MAX_DEPTH, MAX_KEYS, MAX_NODES},
};
use anyhow::Result;
use serde::de::{DeserializeSeed, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::Value;

pub(super) fn decode(bytes: &[u8], shelf: &mut Shelf) -> Result<()> {
    let mut parser = serde_json::Deserializer::from_slice(bytes);
    let mut remaining = MAX_NODES;
    Read {
        shelf,
        remaining: &mut remaining,
        depth: 0,
        field: Field::Root,
    }
    .deserialize(&mut parser)
    .and_then(|_| parser.end())
    .map_err(|_| anyhow::anyhow!("invalid Aidoku JSON"))?;
    Ok(())
}

struct Read<'a> {
    shelf: &'a mut Shelf,
    remaining: &'a mut usize,
    depth: usize,
    field: Field,
}

impl Read<'_> {
    fn child(&mut self, field: Field) -> Read<'_> {
        Read {
            shelf: self.shelf,
            remaining: self.remaining,
            depth: self.depth + 1,
            field,
        }
    }
}

impl<'de> DeserializeSeed<'de> for Read<'_> {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Value, D::Error> {
        if self.depth > MAX_DEPTH || *self.remaining == 0 {
            return Err(Error::custom("Aidoku JSON limit"));
        }
        *self.remaining -= 1;
        de.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Read<'_> {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Aidoku data")
    }
    fn visit_unit<E: Error>(self) -> Result<Value, E> {
        self.field.scalar(Value::Null).map_err(E::custom)
    }
    fn visit_bool<E: Error>(self, v: bool) -> Result<Value, E> {
        self.field.scalar(v.into()).map_err(E::custom)
    }
    fn visit_i64<E: Error>(self, v: i64) -> Result<Value, E> {
        self.field.scalar(v.into()).map_err(E::custom)
    }
    fn visit_u64<E: Error>(self, v: u64) -> Result<Value, E> {
        self.field.scalar(v.into()).map_err(E::custom)
    }
    fn visit_f64<E: Error>(self, v: f64) -> Result<Value, E> {
        self.field.scalar(v.into()).map_err(E::custom)
    }
    fn visit_str<E: Error>(self, v: &str) -> Result<Value, E> {
        if matches!(self.field, Field::Skip) {
            return Ok(Value::Null);
        }
        if v.len() > MAX_TEXT {
            return Err(E::custom("Aidoku text limit"));
        }
        self.field.scalar(v.into()).map_err(E::custom)
    }
    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<Value, A::Error> {
        let mut out = self.field.object().map_err(Error::custom)?;
        let mut seen = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if key.len() > MAX_TEXT || seen.len() >= MAX_KEYS || !seen.insert(key.clone()) {
                return Err(Error::custom("invalid Aidoku key"));
            }
            let field = self.field.member(&key);
            let value = map.next_value_seed(self.child(field))?;
            if !matches!(field, Field::Skip)
                && let Value::Object(fields) = &mut out
            {
                fields.insert(key, value);
            }
        }
        Ok(out)
    }
    fn visit_seq<A: SeqAccess<'de>>(mut self, mut seq: A) -> Result<Value, A::Error> {
        let (item, limit, mut out) = self.field.array().map_err(Error::custom)?;
        let mut count = 0;
        while let Some(value) = seq.next_element_seed(self.child(item))? {
            count += 1;
            if count > limit {
                return Err(Error::custom("Aidoku array limit"));
            }
            item.push(self.shelf, &mut out, value)
                .map_err(Error::custom)?;
        }
        Ok(out)
    }
}
