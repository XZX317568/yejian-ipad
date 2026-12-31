//! Shared schema for both readers. Validate discarded subtrees too, without
//! building a general-purpose object tree or retaining settings / source data.
use super::{MAX_BOOKS, MAX_CHAPTERS, MAX_TEXT, Shelf, Table};
use anyhow::{Result, bail, ensure};
use serde_json::Value;

pub(super) const MAX_DEPTH: usize = 24;
pub(super) const MAX_NODES: usize = 6_000_000;
pub(super) const MAX_KEYS: usize = 16_384;

#[derive(Clone, Copy)]
pub(super) enum Field {
    Root,
    Rows(Table),
    Row(Table),
    Labels,
    Label,
    Text,
    Date,
    Integer,
    Number,
    Flag,
    Skip,
}

impl Field {
    pub fn member(self, key: &str) -> Self {
        use Field::*;
        use Table::*;
        match (self, key) {
            (Root, "manga") => Rows(Manga),
            (Root, "library") => Rows(Library),
            (Root, "chapters") => Rows(Chapters),
            (Root, "history") => Rows(History),
            (Root, "date") => Date,
            (Row(_), "sourceId")
            | (Row(Manga | Chapters), "id" | "title")
            | (Row(Manga), "author" | "artist" | "cover")
            | (Row(Library | Chapters | History), "mangaId")
            | (Row(History), "chapterId") => Text,
            (Row(Library), "categories") => Labels,
            (Row(Library), "dateAdded" | "lastUpdated" | "lastOpened" | "lastRead")
            | (Row(History), "dateRead") => Date,
            (Row(Chapters), "volume" | "chapter") => Number,
            (Row(History), "progress" | "total") => Integer,
            (Row(History), "completed") => Flag,
            _ => Skip,
        }
    }

    pub fn object(self) -> Result<Value> {
        match self {
            Self::Root | Self::Skip => Ok(Value::Null),
            Self::Row(_) => Ok(Value::Object(Default::default())),
            _ => bail!("unexpected Aidoku dictionary"),
        }
    }

    pub fn array(self) -> Result<(Field, usize, Value)> {
        match self {
            Self::Rows(table) => Ok((
                Self::Row(table),
                match table {
                    Table::Manga | Table::Library => MAX_BOOKS,
                    _ => MAX_CHAPTERS,
                },
                Value::Null,
            )),
            Self::Labels => Ok((Self::Label, 256, Value::Array(Vec::new()))),
            Self::Skip => Ok((Self::Skip, MAX_NODES, Value::Null)),
            _ => bail!("unexpected Aidoku array"),
        }
    }

    pub fn push(self, shelf: &mut Shelf, out: &mut Value, value: Value) -> Result<()> {
        if let Self::Row(table) = self {
            shelf.add(table, value)?;
        } else if let Value::Array(items) = out {
            items.push(value);
        }
        Ok(())
    }

    pub fn scalar(self, value: Value) -> Result<Value> {
        use Field::*;
        if matches!(self, Skip) {
            return Ok(Value::Null);
        }
        let valid = match self {
            Root | Row(_) => false,
            Label => value.is_string(),
            _ if value.is_null() => true,
            Text => value.is_string(),
            Integer => value.as_i64().is_some(),
            Flag => value.is_boolean(),
            Number | Date => value.is_number(),
            _ => false,
        };
        ensure!(
            valid
                && value
                    .as_str()
                    .is_none_or(|s| s.len() <= MAX_TEXT && !s.contains('\0')),
            "invalid Aidoku field"
        );
        if matches!(self, Date) && !value.is_null() {
            super::timestamp(&value)?;
        }
        Ok(value)
    }
}
