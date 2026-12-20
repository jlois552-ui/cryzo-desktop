use crate::store::Store;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::collections::HashMap;

pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn id(prefix: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static LAST: AtomicU64 = AtomicU64::new(0);
    let current = now() << 12;
    let mut previous = LAST.load(Ordering::SeqCst);
    let stamp = loop {
        let next = current.max(previous + 1);
        match LAST.compare_exchange_weak(previous, next, Ordering::SeqCst, Ordering::SeqCst) {
            Ok(_) => break next & 0xffffffffffff,
            Err(value) => previous = value,
        }
    };
    format!(
        "{prefix}_{stamp:012x}{}",
        &uuid::Uuid::new_v4().simple().to_string()[..14]
    )
}
pub fn tokens() -> Value {
    json!({"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}})
}

impl Store {
    /// Every session without its conversation, which lives one message per row in desktop_message.
    pub fn desktop_states(&self) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT data FROM desktop_state ORDER BY rowid DESC")?;
        query
            .query_map([], |row| row.get::<_, String>(0))?
            .map(|row| Ok(serde_json::from_str(&row?)?))
            .collect()
    }
    /// A session's info, inbox and forms, without reading its conversation.
    pub fn desktop_head(&self, id: &str) -> Result<Value> {
        head(&self.0.lock().unwrap(), id)
    }
    /// A whole session, conversation included.
    pub fn desktop_state(&self, id: &str) -> Result<Value> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        let mut state = head(&db, id)?;
        let mut query =
            db.prepare("SELECT data FROM desktop_message WHERE session_id=?1 ORDER BY idx")?;
        state["messages"] = query
            .query_map([id], |r| r.get::<_, String>(0))?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect::<Result<Vec<Value>>>()?
            .into();
        Ok(state)
    }
    /// One message of a session, or None when the session has no message with that ID.
    pub fn desktop_message(&self, id: &str, message: &str) -> Result<Option<Value>> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        head(&db, id)?;
        let raw: Option<String> = db
            .query_row(
                "SELECT data FROM desktop_message WHERE session_id=?1 AND id=?2 ORDER BY idx LIMIT 1",
                params![id, message],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw.map(|raw| serde_json::from_str(&raw)).transpose()?)
    }
    /// A page of a session's messages, optionally of one type, after the message `after` in the
    /// given order. Returns None when `after` isn't one of those messages, and whether more follow.
    pub fn desktop_message_page(
        &self,
        id: &str,
        kind: Option<&str>,
        descending: bool,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Option<(Vec<Value>, bool)>> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        head(&db, id)?;
        let filter = "session_id=?1 AND (?2 IS NULL OR json_extract(data,'$.type')=?2)";
        let from = match after {
            Some(after) => {
                let found: Option<i64> = db
                    .query_row(
                        &format!("SELECT idx FROM desktop_message WHERE {filter} AND id=?3 ORDER BY idx LIMIT 1"),
                        params![id, kind, after],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(found) = found else { return Ok(None) };
                found
            }
            None if descending => i64::MAX,
            None => -1,
        };
        let (compare, order) = if descending {
            ("<", "DESC")
        } else {
            (">", "ASC")
        };
        let mut query = db.prepare(&format!(
            "SELECT data FROM desktop_message WHERE {filter} AND idx{compare}?3 ORDER BY idx {order} LIMIT ?4"
        ))?;
        let mut page = query
            .query_map(params![id, kind, from, limit as i64 + 1], |r| {
                r.get::<_, String>(0)
            })?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect::<Result<Vec<Value>>>()?;
        let more = page.len() > limit;
        page.truncate(limit);
        Ok(Some((page, more)))
    }
    /// Sessions saved before messages had their own rows (schema version 1) keep them inside
    /// desktop_state. Noting them is instant; each moves when it's next used, or in the background.
    pub(crate) fn desktop_mark_legacy(&self) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        if db.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))? >= 2 {
            return Ok(());
        }
        let tx = db.transaction()?;
        tx.execute_batch(
            "INSERT OR IGNORE INTO desktop_legacy(id) SELECT id FROM desktop_state;
             PRAGMA user_version=2;",
        )?;
        tx.commit()?;
        Ok(())
    }
    /// Moves one old-format session's messages into their own rows. False once none are left.
    pub fn desktop_split_next(&self) -> Result<bool> {
        let mut db = self.0.lock().unwrap();
        let id: Option<String> = db
            .query_row("SELECT id FROM desktop_legacy LIMIT 1", [], |r| r.get(0))
            .optional()?;
        let Some(id) = id else { return Ok(false) };
        ready(&mut db, &id)?;
        Ok(true)
    }
    pub fn desktop_create(&self, info: Value) -> Result<Value> {
        let id = info["id"].as_str().context("session ID missing")?;
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        ensure!(
            tx.query_row("SELECT 1 FROM desktop_state WHERE id=?1", [id], |_| Ok(()))
                .optional()?
                .is_none(),
            "session already exists"
        );
        tx.execute(
            "INSERT INTO sessions(id,directory,title) VALUES(?1,?2,?3)",
            params![
                id,
                info["location"]["directory"].as_str(),
                info["title"].as_str().unwrap_or("New session")
            ],
        )?;
        let mut data = info.clone();
        data["sessionID"] = json!(id);
        data["slug"] = json!(id);
        data["version"] = json!(env!("CARGO_PKG_VERSION"));
        for key in ["id", "time", "cost", "tokens", "outcome"] {
            data.as_object_mut().unwrap().remove(key);
        }
        let event = log(&tx, id, "session.created", data)?;
        let state = json!({"info":info,"messages":[],"inbox":[],"forms":[],"status":"idle"});
        save(&tx, id, state, &[])?;
        tx.commit()?;
        Ok(event)
    }
    /// A session with a conversation brought from another agent, written in one transaction. Each
    /// event keeps the time it originally happened, so the history reads as it was.
    pub fn desktop_import(
        &self,
        info: Value,
        events: Vec<(&str, Value, u64)>,
        origin: Option<(&str, &str, &Value)>,
    ) -> Result<Value> {
        let id = info["id"].as_str().context("session ID missing")?;
        let mut db = self.0.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO sessions(id,directory,title) VALUES(?1,?2,?3)",
            params![
                id,
                info["location"]["directory"].as_str(),
                info["title"].as_str().unwrap_or("New session")
            ],
        )?;
        let mut data = info.clone();
        data["sessionID"] = json!(id);
        data["slug"] = json!(id);
        data["version"] = json!(env!("CARGO_PKG_VERSION"));
        for key in ["id", "time", "cost", "tokens", "outcome"] {
            data.as_object_mut().unwrap().remove(key);
        }
        let created = info["time"]["created"].as_u64().unwrap_or_else(now);
        let event = log_at(&tx, id, "session.created", data, created)?;
        let mut state = json!({"info":info,"messages":[],"inbox":[],"forms":[],"status":"idle"});
        for (kind, mut data, at) in events {
            if kind == "session.inbox.enqueued" {
                tx.execute(
                    "INSERT INTO desktop_prompt_owners(id,session_id) VALUES(?1,?2)",
                    params![data["inboxID"].as_str(), id],
                )?;
            }
            data["sessionID"] = json!(id);
            project(&mut state, &log_at(&tx, id, kind, data, at)?)?;
        }
        save(&tx, id, state, &[])?;
        if let Some((namespace, path, source)) = origin {
            tx.execute(
                "INSERT INTO desktop_meta(namespace,key,data) VALUES(?1,?2,?3) ON CONFLICT(namespace,key) DO UPDATE SET data=excluded.data",
                params![namespace, path, source.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(event)
    }
    /// Gives a conversation a new title without an event, so its place in the list doesn't change.
    pub(crate) fn desktop_retitle(&self, id: &str, title: &str) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        let tx = db.transaction()?;
        let mut state = head(&tx, id)?;
        state["info"]["title"] = json!(title);
        tx.execute(
            "UPDATE desktop_state SET data=?2 WHERE id=?1",
            params![id, state.to_string()],
        )?;
        tx.execute(
            "UPDATE sessions SET title=?2 WHERE id=?1",
            params![id, title],
        )?;
        tx.commit()?;
        Ok(())
    }
    /// The conversations where one message, the user's or the agent's reply, has every word of
    /// `search`, each with the newest such message's words around the match.
    pub fn desktop_search(&self, search: &str) -> Result<HashMap<String, String>> {
        let words = search.split_whitespace().collect::<Vec<_>>();
        if words.is_empty() {
            return Ok(HashMap::new());
        }
        let patterns = words.iter().map(|word| {
            let word = word
                .replace('^', "^^")
                .replace('%', "^%")
                .replace('_', "^_");
            format!("%{word}%")
        });
        let db = self.0.lock().unwrap();
        let mut query = db.prepare(&format!(
            "SELECT session_id,text FROM desktop_words WHERE {} ORDER BY session_id,idx DESC",
            vec!["text LIKE ? ESCAPE '^'"; words.len()].join(" AND ")
        ))?;
        let mut rows = query.query(rusqlite::params_from_iter(patterns))?;
        let mut found = HashMap::new();
        while let Some(row) = rows.next()? {
            let session = row.get_ref(0)?.as_str()?;
            if !found.contains_key(session)
                && let Some(shown) = around(row.get_ref(1)?.as_str()?, search, &words)
            {
                found.insert(session.to_owned(), shown);
            }
        }
        Ok(found)
    }
    /// Notes the words of up to 200 messages saved before search looked at them, from the message
    /// after `last`. Returns where to carry on, or nothing once all are noted.
    pub(crate) fn desktop_note_words(&self, last: i64) -> Result<Option<i64>> {
        let db = self.0.lock().unwrap();
        let batch = db
            .prepare("SELECT rowid,session_id,idx,data FROM desktop_message WHERE rowid>?1 ORDER BY rowid LIMIT 200")?
            .query_map([last], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let tx = db.unchecked_transaction()?;
        for (_, session, idx, data) in &batch {
            note_words(&tx, session, *idx, &serde_json::from_str(data)?)?;
        }
        tx.commit()?;
        Ok(batch.last().map(|(row, ..)| *row))
    }
    /// Deletes a session's messages from `message` on, which commits a rewind to that message.
    pub fn desktop_truncate(&self, id: &str, message: &str) -> Result<()> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        let idx: i64 = db
            .query_row(
                "SELECT idx FROM desktop_message WHERE session_id=?1 AND id=?2",
                params![id, message],
                |r| r.get(0),
            )
            .optional()?
            .context("message not found")?;
        db.execute(
            "DELETE FROM desktop_message WHERE session_id=?1 AND idx>=?2",
            params![id, idx],
        )?;
        Ok(())
    }
    pub fn desktop_append(&self, id: &str, kind: &str, mut data: Value) -> Result<Value> {
        let mut db = self.0.lock().unwrap();
        ready(&mut db, id)?;
        let tx = db.transaction()?;
        if kind == "session.inbox.enqueued" {
            let input = data["inboxID"].as_str().context("prompt ID missing")?;
            let owner: Option<String> = tx
                .query_row(
                    "SELECT session_id FROM desktop_prompt_owners WHERE id=?1",
                    [input],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(owner) = owner {
                ensure!(owner == id, "prompt ID belongs to another session");
                let previous:String=tx.query_row("SELECT data FROM desktop_log WHERE session_id=?1 AND json_extract(data,'$.type')='session.inbox.enqueued' AND json_extract(data,'$.data.inboxID')=?2",params![id,input],|r|r.get(0))?;
                return Ok(serde_json::from_str(&previous)?);
            }
            tx.execute(
                "INSERT INTO desktop_prompt_owners(id,session_id) VALUES(?1,?2)",
                params![input, id],
            )?;
        }
        let mut state = head(&tx, id)?;
        // Only the message this event can change is read back; the rest stays on disk untouched.
        let target = match kind {
            "session.inbox.enqueued" => data["inboxID"].as_str(),
            _ => data["assistantMessageID"].as_str(),
        };
        let loaded: Option<(i64, String)> = match target {
            Some(message) => tx
                .query_row(
                    "SELECT idx,data FROM desktop_message WHERE session_id=?1 AND id=?2 ORDER BY idx LIMIT 1",
                    params![id, message],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?,
            None => None,
        };
        state["messages"] = match &loaded {
            Some((_, raw)) => json!([serde_json::from_str::<Value>(raw)?]),
            None => json!([]),
        };
        data["sessionID"] = json!(id);
        let event = log(&tx, id, kind, data)?;
        project(&mut state, &event)?;
        tx.execute(
            "UPDATE sessions SET title=?2,status=?3 WHERE id=?1",
            params![
                id,
                state["info"]["title"].as_str().unwrap_or("New session"),
                state["status"].as_str()
            ],
        )?;
        let loaded: Vec<i64> = loaded.into_iter().map(|(idx, _)| idx).collect();
        save(&tx, id, state, &loaded)?;
        tx.commit()?;
        Ok(event)
    }
    /// The number of the newest event in each session's log.
    pub fn desktop_log_heads(&self) -> Result<std::collections::HashMap<String, u64>> {
        let db = self.0.lock().unwrap();
        let mut query =
            db.prepare("SELECT session_id, MAX(seq) FROM desktop_log GROUP BY session_id")?;
        query
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u64>(1)?)))?
            .map(|row| Ok(row?))
            .collect()
    }
    /// A session's events after `after`, as stored, up to about `bytes` of JSON but at least one.
    pub fn desktop_log_raw(
        &self,
        id: &str,
        after: u64,
        bytes: usize,
    ) -> Result<Vec<(u64, String)>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare(
            "SELECT seq, data FROM desktop_log WHERE session_id=?1 AND seq>?2 ORDER BY seq",
        )?;
        let mut rows = query.query(params![id, after])?;
        let (mut events, mut size) = (Vec::new(), 0);
        while let Some(row) = rows.next()? {
            let data: String = row.get(1)?;
            size += data.len();
            events.push((row.get(0)?, data));
            if size >= bytes {
                break;
            }
        }
        Ok(events)
    }
    /// Whether the user sent a message in session `id` after its event `after`.
    pub fn desktop_prompted_after(&self, id: &str, after: u64) -> Result<bool> {
        let db = self.0.lock().unwrap();
        Ok(db
            .query_row(
                "SELECT 1 FROM desktop_log WHERE session_id=?1 AND seq>?2 AND json_extract(data,'$.type')='session.inbox.enqueued' LIMIT 1",
                params![id, after],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }
    /// Adds events recorded on another computer to this computer's copy of that chat, with their
    /// original times, creating the copy first when `info` is given. Returns the events as stored.
    pub fn desktop_replay(
        &self,
        id: &str,
        info: Option<Value>,
        events: Vec<(String, Value, u64)>,
    ) -> Result<Vec<Value>> {
        let mut db = self.0.lock().unwrap();
        if info.is_none() {
            ready(&mut db, id)?;
        }
        let tx = db.transaction()?;
        let mut stored = Vec::new();
        let (mut state, loaded) = match info {
            Some(info) => {
                tx.execute(
                    "INSERT INTO sessions(id,directory,title) VALUES(?1,?2,?3)",
                    params![
                        id,
                        info["location"]["directory"].as_str(),
                        info["title"].as_str().unwrap_or("New session")
                    ],
                )?;
                let mut data = info.clone();
                data["sessionID"] = json!(id);
                data["slug"] = json!(id);
                data["version"] = json!(env!("CARGO_PKG_VERSION"));
                for key in ["id", "time", "cost", "tokens", "outcome"] {
                    data.as_object_mut().unwrap().remove(key);
                }
                let created = info["time"]["created"].as_u64().unwrap_or_else(now);
                stored.push(log_at(&tx, id, "session.created", data, created)?);
                (
                    json!({"info":info,"messages":[],"inbox":[],"forms":[],"status":"idle"}),
                    Vec::new(),
                )
            }
            None => {
                let mut state = head(&tx, id)?;
                let rows = tx
                    .prepare(
                        "SELECT idx,data FROM desktop_message WHERE session_id=?1 ORDER BY idx",
                    )?
                    .query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                state["messages"] = rows
                    .iter()
                    .map(|(_, raw)| serde_json::from_str(raw))
                    .collect::<serde_json::Result<Vec<Value>>>()?
                    .into();
                (state, rows.into_iter().map(|(idx, _)| idx).collect())
            }
        };
        let mut truncated = false;
        for (kind, mut data, at) in events {
            if kind == "session.created" {
                continue;
            }
            // A message ID can already be known here, from an older copy of the same chat.
            if kind == "session.inbox.enqueued" {
                tx.execute(
                    "INSERT OR IGNORE INTO desktop_prompt_owners(id,session_id) VALUES(?1,?2)",
                    params![data["inboxID"].as_str(), id],
                )?;
            }
            // The other computer deleted the rewound messages before recording the commit.
            if kind == "session.revert.committed"
                && let Some(message) = state["info"]["revert"]["messageID"]
                    .as_str()
                    .map(str::to_owned)
            {
                let messages = state["messages"].as_array_mut().unwrap();
                if let Some(cut) = messages.iter().position(|item| item["id"] == message) {
                    messages.truncate(cut);
                    truncated = true;
                }
            }
            data["sessionID"] = json!(id);
            let event = log_at(&tx, id, &kind, data, at)?;
            project(&mut state, &event)?;
            stored.push(event);
        }
        tx.execute(
            "UPDATE sessions SET title=?2,status=?3 WHERE id=?1",
            params![
                id,
                state["info"]["title"].as_str().unwrap_or("New session"),
                state["status"].as_str()
            ],
        )?;
        if truncated {
            tx.execute("DELETE FROM desktop_message WHERE session_id=?1", [id])?;
            save(&tx, id, state, &[])?;
        } else {
            save(&tx, id, state, &loaded)?;
        }
        tx.commit()?;
        Ok(stored)
    }
    pub fn desktop_log(&self, id: &str, after: u64) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare(
            "SELECT data FROM desktop_log WHERE session_id=?1 AND seq>?2 ORDER BY seq LIMIT 500",
        )?;
        query
            .query_map(params![id, after], |r| r.get::<_, String>(0))?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect()
    }
    pub fn desktop_meta(&self, namespace: &str) -> Result<Vec<Value>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT data FROM desktop_meta WHERE namespace=?1")?;
        query
            .query_map([namespace], |r| r.get::<_, String>(0))?
            .map(|r| Ok(serde_json::from_str(&r?)?))
            .collect()
    }
    pub fn desktop_meta_entries(&self, namespace: &str) -> Result<Vec<(String, Value)>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT key, data FROM desktop_meta WHERE namespace=?1")?;
        query
            .query_map([namespace], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .map(|r| {
                let (key, data) = r?;
                Ok((key, serde_json::from_str(&data)?))
            })
            .collect()
    }
    pub fn desktop_meta_value(&self, namespace: &str, key: &str) -> Result<Option<Value>> {
        let db = self.0.lock().unwrap();
        let raw: Option<String> = db
            .query_row(
                "SELECT data FROM desktop_meta WHERE namespace=?1 AND key=?2",
                params![namespace, key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.map(|json| serde_json::from_str(&json)).transpose()?)
    }
    pub fn desktop_put_meta(&self, namespace: &str, key: &str, data: Option<&Value>) -> Result<()> {
        let db = self.0.lock().unwrap();
        if let Some(data) = data {
            db.execute("INSERT INTO desktop_meta(namespace,key,data) VALUES(?1,?2,?3) ON CONFLICT(namespace,key) DO UPDATE SET data=excluded.data",params![namespace,key,data.to_string()])?;
        } else {
            db.execute(
                "DELETE FROM desktop_meta WHERE namespace=?1 AND key=?2",
                params![namespace, key],
            )?;
        }
        Ok(())
    }
}
/// Keeps what a message says where search looks.
fn note_words(db: &Connection, session: &str, idx: i64, message: &Value) -> Result<()> {
    let text = said(message).collect::<Vec<_>>().join("\n");
    if text.trim().is_empty() {
        return Ok(());
    }
    db.prepare_cached(
        "INSERT INTO desktop_words(session_id,idx,text) VALUES(?1,?2,?3) ON CONFLICT(session_id,idx) DO UPDATE SET text=excluded.text WHERE text<>excluded.text",
    )?
    .execute(params![session, idx, text])?;
    Ok(())
}
/// What a message says in the chat: the user's typed words, or the agent's reply without its
/// thinking and tools.
fn said(message: &Value) -> impl Iterator<Item = &str> {
    let typed = (message["type"] == "user").then(|| crate::naming::typed(message));
    let replies = (message["type"] == "assistant")
        .then(|| message["content"].as_array())
        .flatten()
        .into_iter()
        .flatten()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str());
    typed.into_iter().chain(replies)
}
/// The words around `search` in `text`, or around its first word, when `text` has every word.
fn around(text: &str, search: &str, words: &[&str]) -> Option<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    // Lowercase by character, so positions in it are positions in the text.
    let lower = |text: &str| {
        text.chars()
            .map(|char| char.to_lowercase().next().unwrap_or(char))
            .collect::<Vec<_>>()
    };
    let (chars, plain) = (text.chars().collect::<Vec<_>>(), lower(&text));
    let find = |word: &str| {
        let word = lower(word);
        plain.windows(word.len().max(1)).position(|at| at == word)
    };
    let firsts = words
        .iter()
        .map(|word| find(word))
        .collect::<Option<Vec<_>>>()?;
    let at = find(&search.split_whitespace().collect::<Vec<_>>().join(" "))
        .or(firsts.first().copied())?;
    // Back a few words, starting on a whole one.
    let from = at.saturating_sub(24);
    let start = match from {
        0 => 0,
        _ => (from..at)
            .find(|&start| chars[start - 1] == ' ')
            .unwrap_or(at),
    };
    let end = (at + 120).min(chars.len());
    let shown: String = chars[start..end].iter().collect();
    Some(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        shown.trim(),
        if end < chars.len() { "…" } else { "" }
    ))
}
/// Moves a session saved in the old format, with its messages inside desktop_state, to one row per
/// message. Does nothing for a session already in the new format.
fn ready(db: &mut Connection, id: &str) -> Result<()> {
    let legacy = db
        .query_row("SELECT 1 FROM desktop_legacy WHERE id=?1", [id], |_| Ok(()))
        .optional()?;
    if legacy.is_none() {
        return Ok(());
    }
    let tx = db.transaction()?;
    let state = head(&tx, id)?;
    if state["messages"].as_array().is_some_and(|m| !m.is_empty()) {
        save(&tx, id, state, &[])?;
    }
    tx.execute("DELETE FROM desktop_legacy WHERE id=?1", [id])?;
    tx.commit()?;
    Ok(())
}
fn head(db: &Connection, id: &str) -> Result<Value> {
    let data: String = db
        .query_row("SELECT data FROM desktop_state WHERE id=?1", [id], |r| {
            r.get(0)
        })
        .context("session not found")?;
    Ok(serde_json::from_str(&data)?)
}
/// Writes a session whose `messages` hold the rows at `loaded` (in order) followed by new messages:
/// the loaded rows are updated, the rest appended, and the session row keeps no messages.
fn save(tx: &Transaction<'_>, id: &str, mut state: Value, loaded: &[i64]) -> Result<()> {
    let messages = std::mem::replace(&mut state["messages"], json!([]));
    let mut next: i64 = tx.query_row(
        "SELECT COALESCE(MAX(idx)+1,0) FROM desktop_message WHERE session_id=?1",
        [id],
        |r| r.get(0),
    )?;
    for (position, message) in messages.as_array().into_iter().flatten().enumerate() {
        match loaded.get(position) {
            Some(idx) => {
                tx.prepare_cached(
                    "UPDATE desktop_message SET data=?3 WHERE session_id=?1 AND idx=?2",
                )?
                .execute(params![id, idx, message.to_string()])?;
                note_words(tx, id, *idx, message)?;
            }
            None => {
                next += 1;
                tx.prepare_cached(
                    "INSERT INTO desktop_message(session_id,idx,id,data) VALUES(?1,?2,?3,?4)",
                )?
                .execute(params![
                    id,
                    next - 1,
                    message["id"].as_str().unwrap_or_default(),
                    message.to_string()
                ])?;
                note_words(tx, id, next - 1, message)?;
            }
        };
    }
    tx.execute(
        "INSERT INTO desktop_state(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        params![id, state.to_string()],
    )?;
    Ok(())
}
fn log(tx: &Transaction<'_>, id: &str, kind: &str, data: Value) -> Result<Value> {
    log_at(tx, id, kind, data, now())
}
fn log_at(tx: &Transaction<'_>, id: &str, kind: &str, data: Value, created: u64) -> Result<Value> {
    let seq: u64 = tx.query_row(
        "SELECT COALESCE(MAX(seq),0)+1 FROM desktop_log WHERE session_id=?1",
        [id],
        |r| r.get(0),
    )?;
    let version = if matches!(
        kind,
        "session.tool.success" | "session.tool.failed" | "session.deleted"
    ) {
        2
    } else {
        1
    };
    let event = json!({"id":self::id("evt"),"created":created,"type":kind,"data":data,"durable":{"aggregateID":id,"seq":seq,"version":version}});
    tx.execute(
        "INSERT INTO desktop_log(session_id,seq,data) VALUES(?1,?2,?3)",
        params![id, seq, event.to_string()],
    )?;
    Ok(event)
}
fn project(state: &mut Value, event: &Value) -> Result<()> {
    let data = &event["data"];
    let at = &event["created"];
    state["info"]["time"]["updated"] = at.clone();
    match event["type"].as_str().unwrap_or_default() {
        "session.renamed"=>state["info"]["title"]=data["title"].clone(),
        "session.model.selected"=>{state["info"]["model"]=data["model"].clone();state["messages"].as_array_mut().unwrap().push(json!({"id":event["id"].as_str().unwrap().replacen("evt_","msg_",1),"type":"model-switched","model":data["model"],"time":{"created":at}}));},
        "session.agent.selected"=>{state["info"]["agent"]=data["agent"].clone();state["messages"].as_array_mut().unwrap().push(json!({"id":event["id"].as_str().unwrap().replacen("evt_","msg_",1),"type":"agent-switched","agent":data["agent"],"time":{"created":at}}));},
        "session.viewed"=>state["info"]["time"]["viewed"]=data["idle"].clone(),
        "session.archived"=>state["info"]["time"]["archived"]=at.clone(),
        "session.unarchived"=>{state["info"]["time"].as_object_mut().unwrap().remove("archived");},
        "session.deleted"=>state["deleted"]=json!(true),
        "session.inbox.enqueued"=>{
            let inbox=data["inboxID"].as_str().context("missing inbox ID")?;
            ensure!(!state["inbox"].as_array().unwrap().iter().any(|item|item["id"]==inbox) && !state["messages"].as_array().unwrap().iter().any(|item|item["id"]==inbox),"duplicate prompt ID");
            let mut item=data["item"].clone(); item["id"]=json!(inbox);item["sessionID"]=data["sessionID"].clone();item["time"]=json!({"created":at});
            state["inbox"].as_array_mut().unwrap().push(item);
        }
        "session.inbox.delivered"=>{
            let inbox=state["inbox"].as_array_mut().unwrap();
            let index=inbox.iter().position(|item|item["id"]==data["inboxID"]).context("inbox item missing")?;
            let item=inbox.remove(index); let mut message=item["payload"].clone();
            message["id"]=item["id"].clone();message["type"]=item["type"].clone();message["time"]=item["time"].clone();
            state["messages"].as_array_mut().unwrap().push(message);
        }
        "session.inbox.cancelled"=>state["inbox"].as_array_mut().unwrap().retain(|item|item["id"]!=data["inboxID"]),
        "session.revert.staged"=>state["info"]["revert"]=data["revert"].clone(),
        "session.moved"=>{
            let previous=json!({"location":state["info"]["location"].clone(),"projectID":state["info"]["projectID"].clone()});
            state["info"]["location"]=data["location"].clone();state["info"]["projectID"]=data["projectID"].clone();
            state["messages"].as_array_mut().unwrap().push(json!({"id":event["id"].as_str().unwrap().replacen("evt_","msg_",1),"type":"location-switched","location":data["location"],"projectID":data["projectID"],"previous":previous,"time":{"created":at}}));
        }
        "session.revert.cleared"|"session.revert.committed"=>{state["info"].as_object_mut().unwrap().remove("revert");},
        "session.execution.started"=>{state["status"]=json!("running");state["info"].as_object_mut().unwrap().remove("outcome");},
        "session.execution.succeeded"|"session.execution.failed"|"session.execution.interrupted"=>{
            let outcome=event["type"].as_str().unwrap().rsplit('.').next().unwrap();
            state["status"]=json!("idle");state["info"]["outcome"]=json!(outcome);state["info"]["time"]["idle"]=at.clone();
            if data["reason"] != "shutdown" {
                let mut message = json!({"id":event["id"].as_str().unwrap().replacen("evt_","msg_",1),"type":"idle","outcome":outcome,"time":{"created":at}});
                if let Some(error) = data.get("error") { message["error"]=error.clone(); }
                state["messages"].as_array_mut().unwrap().push(message);
            }
            for form in state["forms"].as_array_mut().unwrap() { if form["state"]["status"]=="pending" {form["state"]=json!({"status":"cancelled"});} }
        }
        "session.synthetic"=>state["messages"].as_array_mut().unwrap().push(json!({"id":event["id"].as_str().unwrap().replacen("evt_","msg_",1),"type":"synthetic","text":data["text"],"metadata":data["metadata"],"time":{"created":at}})),
        "session.step.started"=>state["messages"].as_array_mut().unwrap().push(json!({"id":data["assistantMessageID"],"type":"assistant","agent":data["agent"],"model":data["model"],"content":[],"time":{"created":at}})),
        kind if kind.starts_with("session.reasoning.") || kind.starts_with("session.text.") || kind.starts_with("session.tool.") || kind.starts_with("session.step.")=>{
            let message=state["messages"].as_array_mut().unwrap().iter_mut().find(|message|message["id"]==data["assistantMessageID"]).context("assistant message missing")?;
            match kind {
                "session.reasoning.started"=>message["content"].as_array_mut().unwrap().push(json!({"type":"reasoning","text":""})),
                "session.reasoning.ended"=>{let index=data["ordinal"].as_u64().context("reasoning ordinal missing")? as usize;message["content"][index]=json!({"type":"reasoning","text":data["text"],"native":data.get("native").filter(|v|v.is_object()).cloned().unwrap_or(json!({}))});},
                "session.text.started"=>message["content"].as_array_mut().unwrap().push(json!({"type":"text","text":""})),
                "session.text.ended"=>{let index=data["ordinal"].as_u64().context("text ordinal missing")? as usize;message["content"][index]=json!({"type":"text","text":data["text"],"native":data.get("native").filter(|v|v.is_object()).cloned().unwrap_or(json!({}))});},
                "session.step.streamed"=>message["time"]["streamed"]=at.clone(),
                "session.step.ended"=>{
                    message["finish"]=data["finish"].clone();message["time"]["completed"]=at.clone();message["tokens"]=data["tokens"].clone();message["cost"]=data["cost"].clone();
                    state["info"]["cost"]=json!(state["info"]["cost"].as_f64().unwrap_or(0.0)+data["cost"].as_f64().unwrap_or(0.0));
                    for key in ["input","output","reasoning"] {state["info"]["tokens"][key]=json!(state["info"]["tokens"][key].as_f64().unwrap_or(0.0)+data["tokens"][key].as_f64().unwrap_or(0.0));}
                    for key in ["read","write"] {state["info"]["tokens"]["cache"][key]=json!(state["info"]["tokens"]["cache"][key].as_f64().unwrap_or(0.0)+data["tokens"]["cache"][key].as_f64().unwrap_or(0.0));}
                }
                "session.step.failed"=>{message["error"]=data["error"].clone();message["time"]["completed"]=at.clone();},
                "session.tool.input.started"=>message["content"].as_array_mut().unwrap().push(json!({"type":"tool","native":data.get("native").filter(|v|v.is_object()).cloned().unwrap_or(json!({})),"id":data["id"],"name":data["name"],"state":{"status":"streaming","input":""},"time":{"created":at}})),
                _=>{
                    let tool=message["content"].as_array_mut().unwrap().iter_mut().find(|tool|tool["type"]=="tool" && tool["id"]==data["id"]).context("tool call missing")?;
                    match kind {
                        "session.tool.input.ended"=>tool["state"]["input"]=data["text"].clone(),
                        "session.tool.called"=>{tool["state"]=json!({"status":"running","input":data["input"],"metadata":{}});tool["time"]["ran"]=at.clone();},
                        "session.tool.success"=>{tool["state"]=json!({"status":"completed","input":tool["state"]["input"],"content":data["content"]});tool["time"]["completed"]=at.clone();},
                        "session.tool.failed"=>{tool["state"]=json!({"status":"error","input":tool["state"]["input"],"error":data["error"]});tool["time"]["completed"]=at.clone();},
                        _=>anyhow::bail!("unsupported session projection: {kind}"),
                    }
                }
            }
        }
        _=>anyhow::bail!("unsupported session event"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(store: &Store, id: &str) {
        store
            .desktop_create(json!({"id":id,"title":"Test","location":{"directory":"."},"time":{"created":1,"updated":1},"cost":0,"tokens":tokens()}))
            .unwrap();
    }
    fn prompt(store: &Store, id: &str, inbox: &str) {
        store
            .desktop_append(
                id,
                "session.inbox.enqueued",
                json!({"inboxID":inbox,"item":{"type":"user","payload":{"text":inbox}}}),
            )
            .unwrap();
        store
            .desktop_append(id, "session.inbox.delivered", json!({"inboxID":inbox}))
            .unwrap();
    }
    #[test]
    fn a_conversation_moves_to_a_new_folder_and_notes_where_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("test.sqlite")).unwrap();
        session(&store, "ses_1");
        store
            .desktop_append(
                "ses_1",
                "session.moved",
                json!({"sessionID":"ses_1","location":{"directory":"/apps/dogs"},"projectID":"prj_dogs"}),
            )
            .unwrap();
        let state = store.desktop_state("ses_1").unwrap();
        assert_eq!(state["info"]["location"]["directory"], "/apps/dogs");
        assert_eq!(state["info"]["projectID"], "prj_dogs");
        let note = state["messages"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .clone();
        assert_eq!(note["type"], "location-switched");
        assert_eq!(note["previous"]["location"]["directory"], ".");
    }

    #[test]
    fn a_committed_rewind_deletes_the_messages_from_its_boundary_on() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("test.sqlite")).unwrap();
        session(&store, "ses_1");
        for inbox in ["msg_a", "msg_b", "msg_c"] {
            prompt(&store, "ses_1", inbox);
        }
        store
            .desktop_append(
                "ses_1",
                "session.revert.staged",
                json!({"sessionID":"ses_1","revert":{"messageID":"msg_b"}}),
            )
            .unwrap();
        assert_eq!(
            store.desktop_head("ses_1").unwrap()["info"]["revert"]["messageID"],
            "msg_b"
        );
        store.desktop_truncate("ses_1", "msg_b").unwrap();
        store
            .desktop_append(
                "ses_1",
                "session.revert.committed",
                json!({"sessionID":"ses_1"}),
            )
            .unwrap();
        let state = store.desktop_state("ses_1").unwrap();
        let ids: Vec<_> = state["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["id"].clone())
            .collect();
        assert_eq!(ids, vec![json!("msg_a")]);
        assert!(state["info"]["revert"].is_null());
    }

    fn reply(store: &Store, id: &str, message: &str, text: &str) {
        let data = |extra: Value| {
            let mut data = json!({"assistantMessageID":message});
            data.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            data
        };
        for (kind, extra) in [
            ("session.step.started", json!({"agent":"build","model":{}})),
            ("session.text.started", json!({"ordinal":0})),
            ("session.text.ended", json!({"ordinal":0,"text":text})),
            (
                "session.step.ended",
                json!({"finish":"stop","cost":0.5,"tokens":tokens()}),
            ),
        ] {
            store.desktop_append(id, kind, data(extra)).unwrap();
        }
    }

    #[test]
    fn a_conversation_is_saved_one_message_at_a_time() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("test.sqlite")).unwrap();
        session(&store, "ses_a");
        prompt(&store, "ses_a", "msg_1");
        reply(&store, "ses_a", "msg_2", "first answer");
        prompt(&store, "ses_a", "msg_3");
        reply(&store, "ses_a", "msg_4", "second answer");

        let state = store.desktop_state("ses_a").unwrap();
        let ids: Vec<_> = state["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["msg_1", "msg_2", "msg_3", "msg_4"]);
        assert_eq!(state["messages"][3]["content"][0]["text"], "second answer");
        assert_eq!(state["messages"][3]["finish"], "stop");
        assert_eq!(state["info"]["cost"], 1.0);
        // The session row itself no longer carries the conversation.
        assert_eq!(store.desktop_head("ses_a").unwrap()["messages"], json!([]));
        assert_eq!(store.desktop_states().unwrap()[0]["messages"], json!([]));
        assert_eq!(
            store.desktop_message("ses_a", "msg_2").unwrap().unwrap()["content"][0]["text"],
            "first answer"
        );
        assert!(store.desktop_message("ses_a", "msg_9").unwrap().is_none());
        // A prompt ID that is already a delivered message is still refused.
        assert!(
            store
                .desktop_append(
                    "ses_a",
                    "session.inbox.enqueued",
                    json!({"inboxID":"msg_2","item":{"type":"user","payload":{}}})
                )
                .is_err()
        );

        let page = |kind, descending, after, limit| {
            let (page, more) = store
                .desktop_message_page("ses_a", kind, descending, after, limit)
                .unwrap()
                .unwrap();
            (
                page.iter()
                    .map(|m| m["id"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>(),
                more,
            )
        };
        assert_eq!(
            page(None, false, None, 3),
            (vec!["msg_1".into(), "msg_2".into(), "msg_3".into()], true)
        );
        assert_eq!(
            page(None, false, Some("msg_3"), 3),
            (vec!["msg_4".into()], false)
        );
        assert_eq!(
            page(None, true, None, 2),
            (vec!["msg_4".into(), "msg_3".into()], true)
        );
        assert_eq!(
            page(None, true, Some("msg_2"), 2),
            (vec!["msg_1".into()], false)
        );
        assert_eq!(
            page(Some("assistant"), true, None, 5),
            (vec!["msg_4".into(), "msg_2".into()], false)
        );
        assert!(
            store
                .desktop_message_page("ses_a", Some("assistant"), false, Some("msg_1"), 5)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .desktop_message_page("ses_missing", None, false, None, 5)
                .is_err()
        );
    }

    #[test]
    fn conversations_saved_the_old_way_move_to_their_own_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.sqlite");
        let old = |id: &str| json!({"info":{"id":id,"title":"Old"},"messages":[{"id":"msg_1","type":"user","text":id},{"id":"msg_2","type":"assistant","content":[]}],"inbox":[],"forms":[],"status":"idle"});
        {
            let store = Store::open(&path).unwrap();
            let db = store.0.lock().unwrap();
            for id in ["ses_opened", "ses_waiting"] {
                db.execute(
                    "INSERT INTO desktop_state(id,data) VALUES(?1,?2)",
                    params![id, old(id).to_string()],
                )
                .unwrap();
            }
            // As an engine from before messages had their own rows left it.
            db.execute_batch("PRAGMA user_version=1").unwrap();
        }
        let store = Store::open(&path).unwrap();
        // Opening a chat moves it first.
        assert_eq!(
            store.desktop_state("ses_opened").unwrap()["messages"][0]["text"],
            "ses_opened"
        );
        assert_eq!(
            store.desktop_head("ses_opened").unwrap()["messages"],
            json!([])
        );
        assert_eq!(
            store
                .desktop_message("ses_opened", "msg_2")
                .unwrap()
                .unwrap()["type"],
            "assistant"
        );
        prompt(&store, "ses_opened", "msg_3");
        let ids: Vec<_> = store.desktop_state("ses_opened").unwrap()["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, ["msg_1", "msg_2", "msg_3"]);
        // The rest move in the background, one at a time.
        assert!(store.desktop_split_next().unwrap());
        assert!(!store.desktop_split_next().unwrap());
        assert_eq!(
            store.desktop_head("ses_waiting").unwrap()["messages"],
            json!([])
        );
        assert_eq!(
            store.desktop_state("ses_waiting").unwrap()["messages"][0]["text"],
            "ses_waiting"
        );
        drop(store);
        // Opening again finds nothing left to move.
        assert!(!Store::open(&path).unwrap().desktop_split_next().unwrap());
    }
}
