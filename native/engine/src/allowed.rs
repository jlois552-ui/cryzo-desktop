//! What "Allow in this chat" covers, like ChatGPT's "Allow this conversation". Each operation that
//! may be widened has a rule, and once the user allows it, later operations with the same rule in
//! the same conversation run without asking.
use crate::{store::Store, tools::Operation};
use anyhow::Result;
use serde_json::{Value, json};

/// Where the rules a conversation's user allowed are kept.
const ALLOWED: &str = "allowed";
/// The rule for writing files, which Cryzo only does inside the project folder.
const WRITE: &str = "write";

/// The rule "Allow in this chat" would add for this operation, or nothing when every one of them
/// needs its own yes: changes in the user's outside accounts, files that hold secrets, control of
/// the computer (which has its own setting) and anything scheduled to post.
pub(crate) fn rule(operation: &Operation) -> Option<String> {
    if operation.outside_account().is_some() || operation.touches_secret() {
        return None;
    }
    match operation {
        Operation::Write { .. } => Some(WRITE.into()),
        Operation::Shell { program, args, .. } | Operation::Preview { program, args, .. } => {
            Some(command(program, args))
        }
        // Remembered with the MCP servers, by `mcp::allow`.
        Operation::Mcp { name, .. } => Some(name.clone()),
        _ => None,
    }
}

/// The words a command must start with. Only for tools whose first words say what they do: a shell
/// or an interpreter (`cmd /c …`, `node -e …`) runs anything, so it's allowed word for word.
fn command(program: &str, args: &[String]) -> String {
    let file = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let name = file.to_lowercase();
    let name = [".exe", ".cmd", ".bat"]
        .iter()
        .find_map(|end| name.strip_suffix(end))
        .unwrap_or(&name);
    let word = |at: usize| args.get(at).map(String::as_str).unwrap_or_default();
    let bare = file == program;
    let words = match (name, word(0)) {
        ("npm" | "pnpm" | "yarn" | "bun", "run" | "run-script") if !word(1).is_empty() => 2,
        ("npm" | "pnpm" | "yarn" | "bun", "install" | "i" | "ci" | "add" | "test" | "build") => 1,
        ("git", "add" | "commit" | "status" | "diff" | "log" | "show") => 1,
        ("cargo" | "go" | "dotnet", "build" | "check" | "test" | "fmt" | "vet" | "clippy") => 1,
        _ => args.len(),
    };
    let (shown, words) = if bare && words < args.len() {
        (name, words)
    } else {
        (program, args.len())
    };
    std::iter::once(shown)
        .chain(args[..words].iter().map(String::as_str))
        .collect::<Vec<_>>()
        .join(" ")
}

impl Store {
    /// Whether the user allowed `rule` for the rest of this conversation.
    pub(crate) fn allowed_in_chat(&self, session: &str, rule: &str) -> Result<bool> {
        Ok(self
            .desktop_meta_value(ALLOWED, session)?
            .is_some_and(|rules| {
                rules
                    .as_array()
                    .is_some_and(|rules| rules.iter().any(|known| known == rule))
            }))
    }

    pub(crate) fn allow_in_chat(&self, session: &str, rule: &str) -> Result<()> {
        if self.allowed_in_chat(session, rule)? {
            return Ok(());
        }
        let mut rules = match self.desktop_meta_value(ALLOWED, session)? {
            Some(Value::Array(rules)) => rules,
            _ => Vec::new(),
        };
        rules.push(json!(rule));
        self.desktop_put_meta(ALLOWED, session, Some(&Value::Array(rules)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell(program: &str, args: &[&str]) -> Option<String> {
        rule(&Operation::Shell {
            program: program.into(),
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            reason: None,
        })
    }

    #[test]
    fn commands_widen_only_as_far_as_their_first_words_say_what_they_do() {
        assert_eq!(shell("npm", &["run", "build"]).unwrap(), "npm run build");
        // The same script with other options, but not another script.
        assert_eq!(
            shell("npm.cmd", &["run", "build", "--", "--watch"]).unwrap(),
            "npm run build"
        );
        assert_ne!(
            shell("npm", &["run", "deploy", "x"]),
            shell("npm", &["run", "build", "x"])
        );
        assert_eq!(shell("git", &["commit", "-m", "a"]).unwrap(), "git commit");
        // Anything that can run anything, push or delete is allowed word for word.
        for (program, args) in [
            ("cmd", vec!["/c", "del a"]),
            ("powershell", vec!["-Command", "ls"]),
            ("node", vec!["-e", "1"]),
            ("npx", vec!["some-tool", "x"]),
            ("git", vec!["-C", "..", "commit"]),
            ("rm", vec!["-rf", "dist"]),
            ("./npm", vec!["install", "x"]),
        ] {
            let expected = std::iter::once(program)
                .chain(args.iter().copied())
                .collect::<Vec<_>>()
                .join(" ");
            assert_eq!(shell(program, &args).unwrap(), expected);
        }
    }

    #[test]
    fn outside_accounts_and_secret_files_always_ask() {
        assert_eq!(shell("netlify", &["deploy"]), None);
        assert_eq!(shell("git", &["push", "origin"]), None);
        assert_eq!(shell("npx", &["wrangler", "deploy"]), None);
        assert_eq!(
            rule(&Operation::Read {
                path: ".env".into()
            }),
            None
        );
        let write = |path: &str| {
            rule(&Operation::Write {
                path: path.into(),
                content: String::new(),
            })
        };
        assert_eq!(write("config/.env.local"), None);
        assert_eq!(write("src/App.tsx"), write("index.html"));
        assert!(write("index.html").is_some());
    }
}
