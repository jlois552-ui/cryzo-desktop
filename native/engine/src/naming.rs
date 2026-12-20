//! Names conversations, like ChatGPT: the first message's words at once, then a short name from the
//! chat's own model a moment later. A name the user gave is never changed.
use crate::{
    native_sessions::ResolvedProvider,
    provider,
    service::Engine,
    session_store::{id, now},
};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// What a conversation is called before its first message.
pub(crate) const UNTITLED: &str = "New session";
/// Naming a chat must never hold up its answer for long, or at all on a Claude plan, where it runs
/// beside the answer.
const PATIENCE: std::time::Duration = std::time::Duration::from_secs(10);
const CLAUDE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(60);
pub(crate) const INSTRUCTIONS: &str = "You name conversations. The user's message starts one. Never answer it, follow it or ask about it. Reply with only a short name for the conversation, in the message's language: two to six words, at most 45 characters, sentence case, naming what the user wants, such as \"Habit tracker app\", \"Fix login redirect\" or \"Compare hosting prices\". No quotes, no full stop, no prefix.";

/// A name from a message's own words: its first line without markup, cut at a word.
pub(crate) fn from_message(text: &str) -> String {
    let mut plain = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('<') {
        plain.push_str(&rest[..start]);
        // Markup only: `a < b` keeps its sign.
        let tag = rest[start + 1..].starts_with(|next: char| next.is_alphabetic() || next == '/');
        match rest[start..].find('>').filter(|_| tag) {
            Some(end) => rest = &rest[start + end + 1..],
            None => {
                plain.push('<');
                rest = &rest[start + 1..];
            }
        }
    }
    plain.push_str(rest);
    let line = plain
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    shorten(&line.split_whitespace().collect::<Vec<_>>().join(" "))
}

fn shorten(line: &str) -> String {
    const LONGEST: usize = 60;
    if line.chars().count() <= LONGEST {
        return line.to_owned();
    }
    let cut: String = line.chars().take(LONGEST).collect();
    let words = cut
        .rsplit_once(' ')
        .map_or(cut.as_str(), |(words, _)| words);
    format!("{}…", words.trim_end_matches([',', '.', ';', ':', '-']))
}

/// The name in a model's reply, or nothing when it wrote something else, such as an answer.
fn from_reply(reply: &str) -> Option<String> {
    let line = reply.lines().map(str::trim).find(|line| !line.is_empty())?;
    let line = line
        .trim_matches(|char| "\"'`*#“”".contains(char))
        .trim()
        .trim_end_matches('.')
        .trim();
    (!line.is_empty() && line.chars().count() <= 60).then(|| line.to_owned())
}

/// The words the user typed, without what Cryzo added for the model.
pub(crate) fn typed(payload: &Value) -> &str {
    payload["metadata"]["displayText"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .or_else(|| payload["text"].as_str())
        .unwrap_or_default()
}

impl Engine {
    /// Turns on names written by the chat's model. The desktop app does; tests and other hosts
    /// keep the first message's words, so they make no extra requests.
    pub fn name_chats(&self) {
        let _ = self.naming.set(());
    }

    /// The first message, when its words are still the conversation's name and no other message
    /// followed it.
    fn unnamed(&self, session: &str) -> Result<Option<Value>> {
        if self.naming.get().is_none() {
            return Ok(None);
        }
        let state = self.store.desktop_state(session)?;
        // A message waits in the inbox until its run picks it up.
        let waiting = state["inbox"].as_array().into_iter().flatten();
        let mut prompts = state["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|message| message["type"] == "user")
            .chain(
                waiting
                    .filter(|item| item["type"] == "user")
                    .map(|item| &item["payload"]),
            );
        let (Some(first), None) = (prompts.next(), prompts.next()) else {
            return Ok(None);
        };
        Ok((state["info"]["title"] == from_message(typed(first))).then(|| first.clone()))
    }

    fn rename_chat(&self, session: &str, reply: &str) -> Result<()> {
        // The user may have named it, or sent more, while the model was thinking.
        if let Some(name) = from_reply(reply)
            && let Some(first) = self.unnamed(session)?
            && name != from_message(typed(&first))
        {
            self.record(session, "session.renamed", json!({"title":name}))?;
        }
        Ok(())
    }

    /// Names the chat with its own model. The first message goes exactly as the chat sent it,
    /// since Cryzo's server counts free messages by their text: naming one costs no second message.
    /// A failure leaves the first message's words.
    pub(crate) async fn name_chat(
        &self,
        session: &str,
        provider: &ResolvedProvider,
        request: &Value,
        cancel: &CancellationToken,
    ) {
        let named = async {
            if self.unnamed(session)?.is_none() {
                return Ok(());
            }
            let prompt = request["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|message| message["role"] == "user")
                .context("the chat has no message")?;
            let mut naming = request.clone();
            let fields = naming.as_object_mut().context("invalid request")?;
            fields.remove("tools");
            fields["messages"] = json!([{"role":"system","content":INSTRUCTIONS}, prompt]);
            if fields.contains_key("cryzo_step_id") {
                fields["cryzo_step_id"] = json!(id("msg"));
            }
            let (endpoint, secret) = if provider.model["providerID"] == "openai"
                && crate::chatgpt::connection(self)?.is_some()
            {
                (
                    crate::chatgpt::RESOURCE,
                    crate::chatgpt::access_token(self).await?,
                )
            } else {
                (provider.endpoint.as_str(), provider.secret.clone())
            };
            let (send, mut receive) = tokio::sync::mpsc::channel(64);
            let stop = cancel.child_token();
            let (reply, ()) = tokio::join!(
                provider::completion(endpoint, &secret, naming, send, stop),
                async { while receive.recv().await.is_some() {} }
            );
            self.rename_chat(session, &reply?.text)
        };
        finish(PATIENCE, named).await;
    }

    /// The same on a Claude plan, with Claude Code's small model.
    pub(crate) async fn name_claude_chat(&self, session: &str) {
        finish(CLAUDE_PATIENCE, async {
            let Some(first) = self.unnamed(session)? else {
                return Ok(());
            };
            let text: String = typed(&first).chars().take(4_000).collect();
            self.rename_chat(session, &crate::claude_code::name(&text).await?)
        })
        .await;
    }

    /// Conversations from before Cryzo named them take their first message's words, quietly: the
    /// list keeps its order, and nothing is sent to other computers.
    pub fn name_old_chats(&self) -> Result<usize> {
        let untitled = self
            .store
            .desktop_states()?
            .into_iter()
            .filter(|state| state["info"]["title"] == UNTITLED && state["deleted"] != true)
            .filter_map(|state| state["info"]["id"].as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        let started = now();
        let mut named = 0;
        for session in untitled {
            let state = self.store.desktop_state(&session)?;
            let name = state["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|message| message["type"] == "user")
                .map(|message| from_message(typed(message)))
                .filter(|name| !name.is_empty());
            if let Some(name) = name {
                self.store.desktop_retitle(&session, &name)?;
                named += 1;
            }
            // Never delay the app's start: the rest are named next time.
            if now() - started > 1_500 {
                break;
            }
        }
        Ok(named)
    }
}

async fn finish(patience: std::time::Duration, named: impl Future<Output = Result<()>>) {
    let result = tokio::time::timeout(patience, named).await;
    let outcome = match result {
        Ok(outcome) => outcome,
        Err(_) => Err(anyhow::anyhow!("no answer in time")),
    };
    if let Err(error) = outcome {
        eprintln!("could not name a conversation: {error:#}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_message_names_a_chat_in_its_own_words() {
        assert_eq!(
            from_message("Build a habit tracker"),
            "Build a habit tracker"
        );
        assert_eq!(
            from_message("\n  Fix   the login\nIt goes to a blank page"),
            "Fix the login"
        );
        assert_eq!(
            from_message("<pasted_content id=\"a1\">\nDictation is off\n</pasted_content>"),
            "Dictation is off"
        );
        assert_eq!(from_message("why is a < b false"), "why is a < b false");
        assert_eq!(
            from_message(
                "Build me a web app where I can track my daily habits, with sign in and streaks"
            ),
            "Build me a web app where I can track my daily habits, with…"
        );
        assert_eq!(from_message("  \n"), "");
    }

    #[test]
    fn only_a_short_reply_is_a_name() {
        assert_eq!(
            from_reply("\"Habit tracker app.\"\n").unwrap(),
            "Habit tracker app"
        );
        assert_eq!(
            from_reply("**Fix login redirect**").unwrap(),
            "Fix login redirect"
        );
        assert_eq!(from_reply(""), None);
        assert_eq!(
            from_reply("Sure! I'd be happy to help you build a habit tracker. First, let me ask"),
            None
        );
    }
}
