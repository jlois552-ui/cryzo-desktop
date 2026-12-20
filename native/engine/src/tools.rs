use crate::store::Store;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "tool", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Read {
        path: String,
    },
    List {
        path: String,
    },
    Write {
        path: String,
        content: String,
    },
    Shell {
        program: String,
        args: Vec<String>,
        /// What the command does, in the agent's words, for the approval card.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Diff,
    /// A tool of an MCP server the user installed, by the name the model sees
    /// (`mcp__{server}__{tool}`). It runs in the session runner.
    Mcp {
        name: String,
        arguments: Value,
    },
    /// A tool from `crate::addons`, by the name the model sees. It runs in the session runner.
    Addon {
        name: String,
        arguments: Value,
    },
    /// Desktop control (text-first UI Automation) runs on the desktop-control thread in the
    /// session runner, not in the workspace. `command` is a desktop-control tool name.
    Desktop {
        command: String,
        args: Value,
    },
    /// The project's dev server, shown in the browser pane. It runs in the session runner.
    Preview {
        program: String,
        args: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    PreviewLogs {
        lines: Option<usize>,
    },
    PreviewStop {},
    /// Opens a website in the browser pane, after the user allows the site for this session.
    PageOpen {
        url: String,
    },
    /// The page tools work on the browser pane's page: the project's running preview, or a site
    /// the user allowed.
    PageRead {},
    PageAct {
        element: String,
        action: String,
        text: Option<String>,
    },
    PageErrors {},
    /// A picture of the preview, for models that see images.
    PageScreenshot {},
    /// Checks the app and publishes it privately, so only its owner can open it. An app that is
    /// public, or a publish that would delete live data, gets a Publish card for the user's click
    /// instead, so nothing others can see changes without them. `path` is the app's folder inside
    /// the project, when the app isn't the project folder itself.
    Publish {
        path: Option<String>,
    },
    /// The custom domains of the user's published apps and whether each works yet.
    AppDomains {
        app: Option<String>,
    },
    /// Starts a new app from the Cryzo app starter, so an app asked for in a plain chat is built and
    /// published the same way as one started with @App: here when the project folder is empty,
    /// otherwise in a new folder of the user's Cryzo Apps that the conversation moves to.
    AppStarter {
        name: String,
    },
    /// Asks the user one to four multiple-choice questions in a card and waits for the answers.
    /// It runs in the session runner and works in plan mode, which asks before it plans.
    Question {
        questions: Vec<QuestionPrompt>,
    },
}

/// One question for the `question` tool. The card always lets the user type their own answer.
#[derive(Debug, Serialize, Deserialize)]
pub struct QuestionPrompt {
    pub question: String,
    pub header: Option<String>,
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub multiple: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    pub description: Option<String>,
}

impl Operation {
    pub fn needs_approval(&self) -> bool {
        matches!(
            self,
            Self::Write { .. }
                | Self::Shell { .. }
                | Self::Preview { .. }
                | Self::Mcp { .. }
                | Self::AppStarter { .. }
        ) || self.reads_secret()
            || matches!(self, Self::Desktop { command, .. } if cryzo_desktop_control::acts(command))
            || matches!(self, Self::Addon { name, arguments } if crate::addons::needs_approval(name, arguments))
    }

    /// The outside account a command creates, deploys, changes or deletes things in, such as the
    /// user's Netlify or Cloudflare account. Full access answers other approvals by itself, but
    /// these always wait for the user, since the agent would be acting as them somewhere else.
    pub fn outside_account(&self) -> Option<&'static str> {
        let (Self::Shell { program, args, .. } | Self::Preview { program, args, .. }) = self else {
            return None;
        };
        // Commands often arrive wrapped (`cmd /c "npx netlify deploy"`), so every word counts,
        // and `&&`, `;` and `|` start a new command.
        let line = std::iter::once(program)
            .chain(args)
            .map(|part| part.to_lowercase())
            .collect::<Vec<_>>()
            .join(" ");
        line.split(['&', ';', '|', '\n']).find_map(|command| {
            let words = command
                .split(|c: char| c.is_whitespace() || "\"'`()".contains(c))
                .filter(|word| !word.is_empty())
                .collect::<Vec<_>>();
            // A tool's name counts only where a command starts: first in the command, or after a
            // launcher (`npx`, `cmd /c`, `bash -c`) or an `env` setting. Elsewhere it's an argument,
            // such as a file named after the tool.
            let launcher = |word: &str| {
                [
                    "npx", "bunx", "pnpx", "dlx", "x", "exec", "sudo", "env", "call", "start",
                    "/c", "/k", "-c", "-lc", "-command",
                ]
                .contains(&word)
                    || word.contains('=')
            };
            (0..words.len())
                .filter(|&at| at == 0 || launcher(words[at - 1]))
                .find_map(|at| account_change(&words[at..]))
        })
    }

    /// Reading a file that usually holds keys or passwords, such as `.env`, would send them to the
    /// model's provider, so it waits for the user, even in Full access. Commands like `cat .env`
    /// are not caught here: approvals are a guardrail, not a sandbox.
    pub fn reads_secret(&self) -> bool {
        matches!(self, Self::Read { path } if secret_file(path))
    }

    /// Reading or replacing a file that usually holds keys or passwords.
    pub(crate) fn touches_secret(&self) -> bool {
        matches!(self, Self::Read { path } | Self::Write { path, .. } if secret_file(path))
    }

    pub fn is_desktop(&self) -> bool {
        matches!(self, Self::Desktop { .. })
    }

    pub fn is_preview(&self) -> bool {
        matches!(
            self,
            Self::Preview { .. }
                | Self::PreviewLogs { .. }
                | Self::PreviewStop {}
                | Self::PageOpen { .. }
                | Self::PageRead {}
                | Self::PageAct { .. }
                | Self::PageErrors {}
                | Self::PageScreenshot {}
        )
    }
}

/// Whether a file's name says it holds secrets: env files (but not their examples), Wrangler's
/// `.dev.vars`, registry and Git credentials, and private keys.
fn secret_file(path: &str) -> bool {
    let name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_lowercase();
    let example = ["example", "sample", "template", "dist"]
        .iter()
        .any(|end| name.ends_with(end));
    ((name == ".env" || name.starts_with(".env.") || name.starts_with(".dev.vars")) && !example)
        || [
            ".npmrc",
            ".netrc",
            ".pypirc",
            ".git-credentials",
            "id_rsa",
            "id_ecdsa",
            "id_ed25519",
        ]
        .contains(&name.as_str())
        || [".pem", ".key", ".p12", ".pfx"]
            .iter()
            .any(|end| name.ends_with(end))
}

/// The account a command changes when `words` starts with a hosting or publishing tool, by the
/// tool's name and what it is asked to do. Unknown subcommands of tools that deploy by default
/// count as changes, so a new one asks rather than slipping through.
fn account_change(words: &[&str]) -> Option<&'static str> {
    let name = words[0].rsplit(['/', '\\']).next().unwrap_or(words[0]);
    let name = [".cmd", ".exe", ".ps1"]
        .iter()
        .fold(name, |name, end| name.strip_suffix(end).unwrap_or(name));
    // `npx wrangler@4 deploy` runs wrangler.
    let name = name.split('@').next().unwrap_or(name);
    let rest = &words[1..];
    let verbs = rest
        .iter()
        .copied()
        .filter(|word| !word.starts_with('-'))
        .collect::<Vec<_>>();
    let first = verbs.first().copied().unwrap_or("");
    let second = verbs.get(1).copied().unwrap_or("");
    let flag = |wanted: &str| {
        rest.iter().any(|word| {
            *word == wanted
                || word
                    .strip_prefix(wanted)
                    .is_some_and(|end| end.starts_with('='))
        })
    };
    let any = |list: &[&str]| verbs.iter().any(|verb| list.contains(verb));
    // `hosting:channel:deploy` does what its last part says.
    let action = first.rsplit(':').next().unwrap_or(first);
    let changes = |list: &[&str]| list.contains(&action);
    let only_info = rest
        .iter()
        .all(|word| ["--version", "-v", "--help", "-h"].contains(word));
    match name {
        "netlify" | "ntl" if !only_info => (![
            "", "status", "login", "logout", "dev", "build", "serve", "help", "link", "unlink",
            "open", "watch", "logs", "switch",
        ]
        .contains(&first)
            && !changes(&["list", "get"]))
        .then_some("your Netlify account"),
        "vercel" | "vc" if !only_info => (![
            "dev", "build", "whoami", "login", "logout", "help", "ls", "list", "inspect", "logs",
            "pull", "switch",
        ]
        .contains(&first)
            && !(first == "env" && ["ls", "list", "pull"].contains(&second)))
        .then_some("your Vercel account"),
        "wrangler" => {
            let remote = !flag("--local");
            let group = [
                "kv",
                "kv:namespace",
                "kv:key",
                "kv:bulk",
                "r2",
                "queues",
                "vectorize",
                "hyperdrive",
                "pages",
                "workflows",
            ];
            ([
                "deploy", "publish", "delete", "rollback", "secret", "triggers",
            ]
            .contains(&first)
                || (first == "versions" && ["deploy", "upload", "secret"].contains(&second))
                || (first == "d1"
                    && (["create", "delete"].contains(&second)
                        || (["execute", "migrations"].contains(&second) && flag("--remote"))))
                || (group.contains(&first)
                    && remote
                    && verbs.iter().skip(1).any(|verb| {
                        [
                            "create", "delete", "put", "deploy", "rename", "purge", "upload",
                        ]
                        .contains(verb)
                    })))
            .then_some("your Cloudflare account")
        }
        "firebase" => changes(&[
            "deploy",
            "create",
            "delete",
            "remove",
            "set",
            "push",
            "update",
            "import",
            "install",
            "uninstall",
            "disable",
            "clone",
        ])
        .then_some("your Firebase account"),
        "gh" => (match first {
            "repo" => [
                "create",
                "delete",
                "edit",
                "rename",
                "archive",
                "unarchive",
                "fork",
                "sync",
            ]
            .contains(&second),
            "release" => ["create", "delete", "edit", "upload", "delete-asset"].contains(&second),
            "secret" | "variable" => ["set", "delete"].contains(&second),
            "pr" => [
                "create", "merge", "close", "reopen", "comment", "review", "edit",
            ]
            .contains(&second),
            "issue" => [
                "create", "close", "reopen", "comment", "edit", "delete", "transfer",
            ]
            .contains(&second),
            "gist" => ["create", "delete", "edit"].contains(&second),
            "workflow" => ["run", "enable", "disable"].contains(&second),
            "api" => {
                rest.windows(2)
                    .any(|pair| ["-x", "--method"].contains(&pair[0]) && pair[1] != "get")
                    || ["-f", "--field", "--raw-field", "--input"]
                        .iter()
                        .any(|wanted| flag(wanted))
            }
            _ => false,
        })
        .then_some("your GitHub account"),
        "git" => (first == "push" && !flag("--dry-run") && !flag("-n")).then_some("your Git host"),
        "supabase" => (first == "deploy"
            || (first == "db" && (second == "push" || (second == "reset" && flag("--linked"))))
            || (first == "functions" && ["deploy", "delete"].contains(&second))
            || (first == "secrets" && ["set", "unset"].contains(&second))
            || (["projects", "branches"].contains(&first)
                && ["create", "delete"].contains(&second)))
        .then_some("your Supabase account"),
        "railway" if !only_info => (![
            "", "status", "logs", "whoami", "login", "logout", "help", "list", "open", "link",
            "unlink", "run", "shell",
        ]
        .contains(&first))
        .then_some("your Railway account"),
        "fly" | "flyctl" => any(&[
            "deploy", "launch", "create", "destroy", "delete", "set", "unset", "scale", "import",
            "attach",
        ])
        .then_some("your Fly.io account"),
        "heroku" => changes(&[
            "create", "destroy", "set", "unset", "add", "deploy", "promote", "rollback", "remove",
        ])
        .then_some("your Heroku account"),
        "aws" if !only_info => (!["", "sts", "configure", "help"].contains(&first)
            && !["describe", "list", "get", "help", "ls", "wait", "presign"]
                .iter()
                .any(|safe| second.starts_with(safe)))
        .then_some("your AWS account"),
        "gcloud" => any(&[
            "deploy",
            "create",
            "delete",
            "update",
            "set-iam-policy",
            "add-iam-policy-binding",
            "remove-iam-policy-binding",
            "enable",
            "disable",
            "submit",
            "import",
            "patch",
            "resize",
        ])
        .then_some("your Google Cloud account"),
        "az" => any(&[
            "create", "delete", "deploy", "up", "update", "set", "start", "stop", "restart",
            "import", "purge",
        ])
        .then_some("your Azure account"),
        "doctl" => {
            any(&["create", "delete", "deploy", "update"]).then_some("your DigitalOcean account")
        }
        "terraform" | "tofu" => (["apply", "destroy", "import"].contains(&first)
            || (first == "state" && ["rm", "mv", "push"].contains(&second)))
        .then_some("your cloud account"),
        "pulumi" => (["up", "update", "destroy", "import", "refresh"].contains(&first)
            || (first == "stack" && second == "rm"))
            .then_some("your cloud account"),
        "npm" | "pnpm" | "yarn" | "bun" => {
            // A project's own deploy script, such as the app starter's `wrangler deploy`.
            let script = if first == "run" { second } else { first };
            if ["deploy", "release"]
                .iter()
                .any(|word| script.contains(word))
            {
                return Some("your hosting account");
            }
            (["publish", "unpublish", "deprecate", "owner", "access"].contains(&first)
                || (first == "npm" && second == "publish"))
                .then_some("the npm registry")
        }
        "docker" | "podman" => {
            (any(&["push"]) || flag("--push")).then_some("your container registry")
        }
        "convex" => (["deploy", "import"].contains(&first) || flag("--prod"))
            .then_some("your Convex account"),
        "cloudflared" => (first == "tunnel" && ["create", "delete", "route"].contains(&second))
            .then_some("your Cloudflare account"),
        "surge" if !only_info => (!["login", "logout", "whoami", "list", "help"].contains(&first))
            .then_some("your Surge account"),
        "deployctl" => (first == "deploy").then_some("your Deno Deploy account"),
        "eas" => (["build", "submit", "update", "deploy"].contains(&first))
            .then_some("your Expo account"),
        _ => None,
    }
}

/// A project folder. Files are always read and written here; a folder linked to Cryzo Cloud
/// runs its commands in a cloud workspace (see `cloud.rs`).
pub struct Workspace(PathBuf, Option<String>);

impl Workspace {
    pub fn open(path: &Path) -> Result<Self> {
        let path = path.canonicalize().context("open workspace")?;
        ensure!(path.is_dir(), "workspace must be a directory");
        let cloud = crate::cloud::project(&path);
        Ok(Self(path, cloud))
    }

    /// Resolve existing ancestors too: lexical checks alone do not contain symlinks/junctions.
    pub fn resolve(&self, relative: &str) -> Result<PathBuf> {
        let relative = Path::new(relative);
        ensure!(
            !relative.is_absolute(),
            "absolute paths are not workspace-relative"
        );
        ensure!(
            relative
                .components()
                .all(|part| matches!(part, Component::Normal(_) | Component::CurDir)),
            "path escapes workspace"
        );
        let mut path = self.0.clone();
        for part in relative.components() {
            if part == Component::CurDir {
                continue;
            }
            path.push(part);
            // symlink_metadata detects dangling links too; never write through them.
            if std::fs::symlink_metadata(&path).is_ok() {
                path = path.canonicalize().context("resolve workspace path")?;
                ensure!(
                    path.starts_with(&self.0),
                    "path escapes workspace through a link"
                );
            }
        }
        Ok(path)
    }

    pub async fn execute(
        &self,
        store: &Store,
        session: &str,
        operation: &Operation,
        approval: Option<&str>,
    ) -> Result<Value> {
        if operation.needs_approval() {
            store.consume_approval(
                session,
                approval.context("operation needs approval")?,
                &serde_json::to_value(operation)?,
            )?;
        }
        match operation {
            Operation::Read { path } => {
                let path = self.resolve(path)?;
                ensure!(
                    std::fs::metadata(&path)?.len() <= 2_000_000,
                    "file is too large for a tool read"
                );
                Ok(json!({"content":tokio::fs::read_to_string(path).await?}))
            }
            Operation::List { path } => {
                let mut entries = tokio::fs::read_dir(self.resolve(path)?).await?;
                let mut result = Vec::new();
                while let Some(entry) = entries.next_entry().await? {
                    ensure!(result.len() < 5000, "directory exceeds listing limit");
                    result.push(json!({"name":entry.file_name().to_string_lossy(),"directory":entry.file_type().await?.is_dir()}));
                }
                result.sort_by_key(|entry| entry["name"].as_str().unwrap_or_default().to_owned());
                Ok(json!(result))
            }
            Operation::Write { path, content } => {
                ensure!(content.len() <= 2_000_000, "write exceeds size limit");
                let path = self.resolve(path)?;
                if let Some(parent) = path.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                tokio::fs::write(path, content).await?;
                Ok(json!({"written":true}))
            }
            // A new app's packages may still be installing; commands like `npm run check` need them.
            Operation::Shell { program, args, .. } => match &self.1 {
                Some(project) => crate::cloud::run(&self.0, project, program, args).await,
                None => {
                    crate::starter::installed(&self.0).await;
                    self.process(program, args).await
                }
            },
            Operation::Addon { .. } => anyhow::bail!("add-on tools run in the session runner"),
            Operation::Desktop { .. } => anyhow::bail!("desktop tools run in the session runner"),
            Operation::Preview { .. }
            | Operation::PreviewLogs { .. }
            | Operation::PreviewStop {}
            | Operation::PageOpen { .. }
            | Operation::PageRead {}
            | Operation::PageAct { .. }
            | Operation::PageErrors {}
            | Operation::PageScreenshot {} => {
                anyhow::bail!("preview tools run in the session runner")
            }
            Operation::AppStarter { name, .. } => {
                crate::starter::start_here(&self.0, name)?;
                // Hand the agent a folder that is ready to run, so its first command doesn't race
                // the install (and hit the shell's time limit running its own).
                crate::starter::install(&self.0);
                crate::starter::installed(&self.0).await;
                Ok(
                    json!({"next":"The Cryzo app starter is in this folder: a React site, a Worker API, a D1 database and sign-in. Read AGENTS.md, build what the user asked for on it, check it with preview, then build and publish."}),
                )
            }
            Operation::Publish { .. } | Operation::AppDomains { .. } => {
                anyhow::bail!("publishing tools run in the session runner")
            }
            Operation::Mcp { .. } => anyhow::bail!("MCP tools run in the session runner"),
            Operation::Question { .. } => anyhow::bail!("questions run in the session runner"),
            Operation::Diff => {
                self.process(
                    "git",
                    &[
                        "--no-pager".into(),
                        "diff".into(),
                        "--no-ext-diff".into(),
                        "--no-textconv".into(),
                    ],
                )
                .await
            }
        }
    }

    pub fn root(&self) -> &Path {
        &self.0
    }

    async fn process(&self, program: &str, args: &[String]) -> Result<Value> {
        let mut command = command(program, args, &self.0)?;
        command
            .kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().context("command has no stdout")?;
        let stderr = child.stderr.take().context("command has no stderr")?;
        let output = tokio::time::timeout(std::time::Duration::from_secs(120), async {
            let (stdout, stderr) = tokio::try_join!(capture(stdout), capture(stderr))?;
            let status = child.wait().await?;
            Ok::<_, anyhow::Error>((status, stdout, stderr))
        })
        .await
        .context("command exceeded 120 seconds")??;
        Ok(
            json!({"exit_code":output.0.code(),"stdout":String::from_utf8_lossy(&output.1),"stderr":String::from_utf8_lossy(&output.2)}),
        )
    }
}

/// A command for `program` with `args` in the project folder, without a console window.
/// On Windows a bare name is looked up on PATH with PATHEXT as a shell would (so `npm` finds
/// `npm.cmd`), never in the project folder itself, so a file there can't stand in for a real
/// program. Rust runs `.cmd`/`.bat` files through `cmd.exe` with safe escaping and refuses
/// arguments it can't escape.
pub(crate) fn command(program: &str, args: &[String], root: &Path) -> Result<Command> {
    ensure!(!program.is_empty(), "program is required");
    #[cfg(windows)]
    let program = resolve(
        program,
        root,
        &std::env::var_os("PATH").unwrap_or_default(),
        &std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()),
    )
    .with_context(|| format!("program not found: {program}"))?;
    let mut command = Command::new(program);
    command.args(args).current_dir(root);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    Ok(command)
}

/// The file a Windows shell would run for `program`: a path (relative to the project) with a
/// PATHEXT extension added when it has none, or the first match in the PATH folders.
#[cfg(windows)]
fn resolve(program: &str, root: &Path, path: &std::ffi::OsStr, pathext: &str) -> Option<PathBuf> {
    let extensions: Vec<&str> = pathext
        .split(';')
        .filter(|extension| !extension.is_empty())
        .collect();
    let candidates = |base: PathBuf| -> Vec<PathBuf> {
        if base.extension().is_some() {
            return vec![base];
        }
        extensions
            .iter()
            .map(|extension| base.with_extension(extension.trim_start_matches('.')))
            .collect()
    };
    if program.contains(['/', '\\']) {
        return candidates(root.join(program))
            .into_iter()
            .find(|path| path.is_file());
    }
    std::env::split_paths(path)
        .flat_map(|folder| candidates(folder.join(program)))
        .find(|path| path.is_file())
}

async fn capture(reader: impl tokio::io::AsyncRead + Unpin) -> Result<Vec<u8>> {
    let mut output = Vec::new();
    reader.take(2_000_001).read_to_end(&mut output).await?;
    ensure!(output.len() <= 2_000_000, "command output exceeded 2 MB");
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::Operation;
    use serde_json::json;

    // Windows only, like `resolve`: its file names ignore case, so npm.CMD finds npm.cmd.
    #[cfg(windows)]
    #[test]
    fn bare_names_find_scripts_on_path_like_a_shell() {
        use super::resolve;
        let folder = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("npm.cmd"), "@echo off").unwrap();
        std::fs::write(folder.path().join("node.exe"), "").unwrap();
        // A same-named file in the project never stands in for the real program.
        std::fs::write(project.path().join("node.cmd"), "").unwrap();
        std::fs::create_dir_all(project.path().join("bin")).unwrap();
        std::fs::write(project.path().join("bin/tool.cmd"), "").unwrap();
        let path = std::env::join_paths([folder.path()]).unwrap();
        let ext = ".COM;.EXE;.BAT;.CMD";
        let found = |program: &str| {
            resolve(program, project.path(), &path, ext)
                .map(|found| found.to_string_lossy().to_lowercase().replace('\\', "/"))
        };
        let expect = |path: std::path::PathBuf| {
            Some(path.to_string_lossy().to_lowercase().replace('\\', "/"))
        };
        assert_eq!(found("npm"), expect(folder.path().join("npm.cmd")));
        assert_eq!(found("node"), expect(folder.path().join("node.exe")));
        assert_eq!(found("npm.cmd"), expect(folder.path().join("npm.cmd")));
        assert_eq!(
            found("bin/tool"),
            expect(project.path().join("bin/tool.cmd"))
        );
        assert_eq!(found("missing"), None);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn batch_files_get_their_arguments_literally() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(
            folder.path().join("greet.cmd"),
            // %1 keeps the quotes Rust added, so `echo` prints the arguments without running them.
            "@echo off\r\necho %1^|%2\r\n",
        )
        .unwrap();
        let output = super::command(
            "./greet",
            &["big world".into(), "a&calc".into()],
            folder.path(),
        )
        .unwrap()
        .output()
        .await
        .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            r#""big world"|"a&calc""#
        );
    }

    #[test]
    fn desktop_actions_need_approval_and_reads_do_not() {
        let operation = |command: &str| {
            serde_json::from_value::<Operation>(
                json!({"tool":"desktop","command":command,"args":{}}),
            )
            .unwrap()
        };
        for command in ["act", "key", "focus", "launch", "click_at"] {
            assert!(operation(command).needs_approval(), "{command}");
        }
        for command in ["windows", "snapshot", "find", "ocr", "wait_for"] {
            assert!(!operation(command).needs_approval(), "{command}");
        }
    }

    #[test]
    fn commands_that_act_in_outside_accounts_name_the_account() {
        let shell = |program: &str, args: &[&str]| Operation::Shell {
            program: program.into(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            reason: None,
        };
        for (operation, account) in [
            (
                shell("netlify", &["sites:create", "--name", "streak-habits"]),
                "your Netlify account",
            ),
            (
                shell("cmd", &["/c", "npx netlify deploy --prod --dir dist"]),
                "your Netlify account",
            ),
            (
                shell("npx", &["wrangler@4", "d1", "create", "hearth-habits"]),
                "your Cloudflare account",
            ),
            (
                shell(
                    "powershell",
                    &["-Command", "npm run build; wrangler deploy"],
                ),
                "your Cloudflare account",
            ),
            (
                shell(
                    "wrangler",
                    &["d1", "execute", "app", "--remote", "--file", "x.sql"],
                ),
                "your Cloudflare account",
            ),
            (shell("vercel", &["--prod"]), "your Vercel account"),
            (
                shell(r"C:\tools\firebase.cmd", &["deploy", "--only", "hosting"]),
                "your Firebase account",
            ),
            (
                shell("gh", &["repo", "create", "habits", "--public"]),
                "your GitHub account",
            ),
            (
                shell("gh", &["api", "-X", "DELETE", "repos/a/b"]),
                "your GitHub account",
            ),
            (shell("git", &["push", "origin", "main"]), "your Git host"),
            (shell("bash", &["-lc", "npm publish"]), "the npm registry"),
            (shell("fly", &["deploy"]), "your Fly.io account"),
            (shell("npm", &["run", "deploy"]), "your hosting account"),
            (
                shell("bun", &["run", "deploy:prod"]),
                "your hosting account",
            ),
            (
                shell("pnpm", &["dlx", "vercel", "deploy"]),
                "your Vercel account",
            ),
            (
                shell("bash", &["-c", "CI=1 vercel deploy --prod"]),
                "your Vercel account",
            ),
        ] {
            assert_eq!(operation.outside_account(), Some(account), "{operation:?}");
        }
        for operation in [
            shell("netlify", &["status"]),
            shell("npx", &["wrangler", "dev"]),
            shell(
                "wrangler",
                &["d1", "execute", "app", "--local", "--command", "select 1"],
            ),
            shell("wrangler", &["kv", "key", "put", "a", "b", "--local"]),
            shell("vercel", &["--version"]),
            shell("gh", &["pr", "view", "7"]),
            shell("gh", &["api", "repos/a/b"]),
            shell("git", &["status"]),
            shell("npm", &["run", "build"]),
            shell("npm", &["install", "netlify-cli"]),
            shell("aws", &["s3", "ls"]),
            // The tool's name as an argument or a file name, not the command being run.
            shell(
                "powershell",
                &[
                    "-Command",
                    "python -I run.py vercel C:\\videos\\vercel-cursor.mp4",
                ],
            ),
            shell("ffmpeg", &["-i", "vercel", "out.mp4"]),
            Operation::Write {
                path: "netlify.toml".into(),
                content: "deploy".into(),
            },
        ] {
            assert_eq!(operation.outside_account(), None, "{operation:?}");
        }
    }

    #[test]
    fn reading_secret_files_needs_approval_and_examples_do_not() {
        let read = |path: &str| Operation::Read { path: path.into() };
        for path in [
            ".env",
            "services/api/.env.local",
            r"app\.env.production",
            ".dev.vars",
            ".npmrc",
            "certs/server.pem",
            "id_ed25519",
        ] {
            assert!(read(path).needs_approval(), "{path}");
            assert!(read(path).reads_secret(), "{path}");
        }
        for path in [
            ".env.example",
            ".dev.vars.example",
            "src/env.ts",
            "README.md",
            "keys.ts",
        ] {
            assert!(!read(path).needs_approval(), "{path}");
        }
    }

    #[test]
    fn checking_domains_names_an_app_or_none_and_needs_no_approval() {
        for (input, app) in [
            (
                json!({"tool":"app_domains","app":"signin-test"}),
                Some("signin-test"),
            ),
            (json!({"tool":"app_domains"}), None),
        ] {
            let operation = serde_json::from_value::<Operation>(input).unwrap();
            assert!(!operation.needs_approval());
            assert!(
                matches!(&operation, Operation::AppDomains { app: named } if named.as_deref() == app)
            );
        }
    }
}
