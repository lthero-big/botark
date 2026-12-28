//! Text anchors use folded UTF-16 offsets, including overlapping occurrences.
use crate::models::MessageTextQuoteSelector as Selector;
use crate::security::assert_no_secrets;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

fn fold(text: &str) -> String {
    text.split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn rendered(text: &str) -> String {
    let mut out = String::new();
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    for event in Parser::new_ext(text, options) {
        match event {
            Event::Text(s) | Event::Code(s) => out.push_str(&s),
            Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::End(TagEnd::CodeBlock | TagEnd::TableCell | TagEnd::TableRow)
            | Event::Start(
                Tag::Paragraph
                | Tag::TableHead
                | Tag::TableRow
                | Tag::TableCell
                | Tag::Item
                | Tag::Heading { .. }
                | Tag::CodeBlock(_)
                | Tag::BlockQuote(_),
            ) => out.push(' '),
            _ => {}
        }
    }
    fold(&out)
}

fn context(chars: impl Iterator<Item = char>) -> String {
    let mut remaining = 32usize;
    chars
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}

fn locate(text: &str, q: &Selector, version: u32) -> Option<Selector> {
    let mut best = None;
    let mut rank = 0;
    let mut offset = 0;
    let mut previous = 0;
    let mut index = 0;
    let len = q.exact.encode_utf16().count();
    for (pos, _) in text.char_indices() {
        if !text[pos..].starts_with(&q.exact) {
            continue;
        }
        let before = &text[..pos];
        let after = &text[pos + q.exact.len()..];
        offset += text[previous..pos].encode_utf16().count();
        previous = pos;
        let same = q.source_version == Some(version) && q.occurrence_index == Some(index);
        let score = 1
            + u8::from(!q.prefix.is_empty() && before.ends_with(&q.prefix))
            + u8::from(!q.suffix.is_empty() && after.starts_with(&q.suffix));
        if same || score > rank {
            best = Some(Selector {
                version: 1,
                exact: q.exact.clone(),
                prefix: context(before.chars().rev()).chars().rev().collect(),
                suffix: context(after.chars()),
                start: offset,
                end: offset + len,
                occurrence_index: Some(index),
                source_version: Some(version),
            });
            if same {
                return best;
            }
            rank = score;
        } else if score == rank {
            best = None;
        }
        index += 1;
    }
    best
}

pub(super) fn resolve(text: &str, q: &Selector, version: u32) -> Option<Selector> {
    if q.version != 1
        || q.exact.is_empty()
        || q.exact.encode_utf16().count() > 4000
        || q.prefix.encode_utf16().count() > 32
        || q.suffix.encode_utf16().count() > 32
        || fold(&q.exact) != q.exact
    {
        return None;
    }
    // Never retry an ambiguous rendered match against a different representation.
    let plain = rendered(text);
    let found = if plain.contains(&q.exact) {
        locate(&plain, q, version)
    } else {
        locate(&fold(text), q, version)
    }?;
    for s in [&found.exact, &found.prefix, &found.suffix] {
        assert_no_secrets(s, None).ok()?;
    }
    Some(found)
}
