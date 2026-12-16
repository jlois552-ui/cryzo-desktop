//! New apps start from the Cryzo app starter (`templates/app-starter`): a React site, a Worker
//! API, a D1 database and Better Auth sign-in, already set up so publishing gives the user a
//! working app with accounts. The files are built into the engine, so a new app needs no download.
use anyhow::{Context, Result};
use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tokio::sync::watch;

macro_rules! starter {
    ($($path:literal),* $(,)?) => {
        [$(($path, include_str!(concat!("../templates/app-starter/", $path)))),*]
    };
}

const FILES: [(&str, &str); 19] = starter![
    ".gitignore",
    "AGENTS.md",
    "index.html",
    "package.json",
    "tsconfig.client.json",
    "tsconfig.worker.json",
    "vite.config.ts",
    "wrangler.jsonc",
    "migrations/0001_auth.sql",
    "migrations/0002_notes.sql",
    "src/client/App.tsx",
    "src/client/auth.ts",
    "src/client/index.css",
    "src/client/main.tsx",
    "src/worker/auth.ts",
    "src/worker/db.ts",
    "src/worker/env.d.ts",
    "src/worker/index.ts",
    "src/worker/migrate.ts",
];

pub fn router() -> Router {
    Router::new()
        .route("/api/cryzo/apps/new", post(new_app))
        .route("/api/cryzo/apps/local", get(local_apps))
}

/// Creates the app in the user's Cryzo Apps folder and returns where, for the app to open. Its
/// packages start installing right away, so the agent's first preview doesn't wait on npm.
async fn new_app(Json(input): Json<Value>) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let name = input["name"].as_str().unwrap_or_default().trim();
    let created = apps_folder().and_then(|parent| create(&parent, name));
    match created {
        Ok(directory) => {
            install(&directory);
            Ok(Json(json!({"directory":directory})))
        }
        Err(error) => Err((
            StatusCode::BAD_REQUEST,
            Json(json!({"_tag":"InvalidRequestError","message":format!("{error:#}")})),
        )),
    }
}

/// The apps in the user's Cryzo Apps folder, newest first, for `@` and the Apps page.
async fn local_apps() -> Json<Value> {
    let apps = apps_folder()
        .map(|folder| list(&folder))
        .unwrap_or_default();
    Json(json!({"apps":apps}))
}

fn list(folder: &Path) -> Vec<Value> {
    let mut apps: Vec<(std::time::SystemTime, Value)> = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.join("package.json").is_file())
        .map(|path| {
            let modified = std::fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            let title = title(&path);
            let folder = path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default();
            let app = json!({
                "name": title.unwrap_or_else(|| folder.clone()),
                "directory": path,
                "slug": crate::publish::slug(&path),
                "modified": modified.duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis() as u64).unwrap_or(0),
            });
            (modified, app)
        })
        .collect();
    apps.sort_by_key(|app| std::cmp::Reverse(app.0));
    apps.into_iter().map(|(_, app)| app).collect()
}

pub(crate) fn title(path: &Path) -> Option<String> {
    std::fs::read_to_string(path.join("index.html"))
        .ok()
        .and_then(|html| {
            let start = html.find("<title>")? + "<title>".len();
            let end = start + html[start..].find("</title>")?;
            Some(unescape(html[start..end].trim()))
        })
        .filter(|title| !title.is_empty())
}

fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Installs running for new apps, by folder. The flag turns true when one ends, either way.
static INSTALLS: LazyLock<Mutex<HashMap<PathBuf, watch::Receiver<bool>>>> =
    LazyLock::new(Default::default);

pub(crate) fn install(directory: &Path) {
    let Ok(mut command) = crate::tools::command("npm", &["install".into()], directory) else {
        return;
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let Ok(mut child) = command.spawn() else {
        return;
    };
    let (done, waiting) = watch::channel(false);
    let directory = key(directory);
    INSTALLS.lock().unwrap().insert(directory.clone(), waiting);
    tokio::spawn(async move {
        let _ = child.wait().await;
        let _ = done.send(true);
        INSTALLS.lock().unwrap().remove(&directory);
    });
}

/// The same folder arrives as a plain path from the new-app dialog and canonical (`\\?\C:\...` on
/// Windows) from a session's workspace, so installs are tracked by the canonical one.
fn key(directory: &Path) -> PathBuf {
    directory
        .canonicalize()
        .unwrap_or_else(|_| directory.to_path_buf())
}

/// Waits for the packages a new app is still installing, so its dev server finds them. A failed
/// install shows up when the dev server starts, which the agent then fixes.
pub async fn installed(directory: &Path) {
    let waiting = INSTALLS.lock().unwrap().get(&key(directory)).cloned();
    if let Some(mut waiting) = waiting {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(300),
            waiting.wait_for(|done| *done),
        )
        .await;
    }
}

/// `Documents/Cryzo Apps`, or `Cryzo Apps` in the home folder when there is no Documents folder.
pub(crate) fn apps_folder() -> Result<PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .context("no home folder")?;
    let documents = home.join("Documents");
    let base = if documents.is_dir() { documents } else { home };
    Ok(base.join("Cryzo Apps"))
}

/// Writes the starter into a new folder named after the app, never into an existing one.
pub fn create(parent: &Path, name: &str) -> Result<PathBuf> {
    let name = if name.is_empty() { "My app" } else { name };
    let slug = slug(name);
    std::fs::create_dir_all(parent)?;
    let directory = (1..1000)
        .map(|n| {
            parent.join(if n == 1 {
                slug.clone()
            } else {
                format!("{slug}-{n}")
            })
        })
        .find(|candidate| !candidate.exists())
        .context("too many apps with this name")?;
    write(&directory, name)?;
    Ok(directory)
}

/// Whether a folder is empty enough to take the starter: nothing in it but hidden files like `.git`.
pub fn empty(directory: &Path) -> bool {
    std::fs::read_dir(directory).is_ok_and(|entries| {
        !entries
            .flatten()
            .any(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
    })
}

/// Writes the starter into the folder an agent is already working in, for an app asked for in a
/// plain chat. Only an empty folder takes it (hidden files such as `.git` aside), so it never
/// overwrites a project.
pub fn start_here(directory: &Path, name: &str) -> Result<()> {
    let taken = std::fs::read_dir(directory)?
        .flatten()
        .any(|entry| !entry.file_name().to_string_lossy().starts_with('.'));
    anyhow::ensure!(
        !taken,
        "This folder already has files, so the app starter can't go here. Build on what is here, or tell the user to start a new app with @App."
    );
    write(
        directory,
        if name.trim().is_empty() {
            "My app"
        } else {
            name.trim()
        },
    )
}

fn write(directory: &Path, name: &str) -> Result<()> {
    let slug = slug(name);
    for (path, text) in FILES {
        let target = directory.join(path);
        std::fs::create_dir_all(target.parent().context("file without a folder")?)?;
        let text = match path {
            "package.json" => text.replace(r#""name": "app""#, &format!(r#""name": "{slug}""#)),
            "wrangler.jsonc" => text
                .replace(r#""name": "app""#, &format!(r#""name": "{slug}""#))
                .replace(
                    r#""database_name": "app""#,
                    &format!(r#""database_name": "{slug}""#),
                ),
            "index.html" => text.replace(
                "<title>App</title>",
                &format!("<title>{}</title>", html(name)),
            ),
            // A JSON string is a valid JSX expression, whatever the name contains.
            "src/client/App.tsx" => text.replace(">My app<", &format!(">{{{}}}<", json!(name))),
            _ => text.to_owned(),
        };
        std::fs::write(target, text)?;
    }
    Ok(())
}

fn slug(name: &str) -> String {
    let mut slug = String::new();
    for char in name.to_lowercase().chars() {
        if char.is_ascii_alphanumeric() {
            slug.push(char);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_end_matches('-').chars().take(40).collect();
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "my-app".to_owned()
    } else {
        slug.to_owned()
    }
}

fn html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_app_is_the_starter_named_after_it() {
        let parent = tempfile::tempdir().unwrap();
        let first = create(parent.path(), "Habit <Tracker>").unwrap();
        assert_eq!(first, parent.path().join("habit-tracker"));
        let read = |path: &str| std::fs::read_to_string(first.join(path)).unwrap();
        assert!(read("package.json").contains(r#""name": "habit-tracker""#));
        assert!(read("wrangler.jsonc").contains(r#""database_name": "habit-tracker""#));
        assert!(read("index.html").contains("<title>Habit &lt;Tracker&gt;</title>"));
        assert!(read("src/client/App.tsx").contains(r#">{"Habit <Tracker>"}<"#));
        assert!(read("migrations/0001_auth.sql").contains(r#"create table "user""#));
        assert!(first.join(".gitignore").is_file() && first.join("AGENTS.md").is_file());

        let second = create(parent.path(), "habit tracker").unwrap();
        assert_eq!(second, parent.path().join("habit-tracker-2"));
        assert_eq!(slug("  !!  "), "my-app");
    }

    #[test]
    fn the_starter_goes_only_into_an_empty_folder() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::create_dir(folder.path().join(".git")).unwrap();
        start_here(folder.path(), "Streaks").unwrap();
        assert!(
            std::fs::read_to_string(folder.path().join("package.json"))
                .unwrap()
                .contains(r#""name": "streaks""#)
        );
        let error = start_here(folder.path(), "Again").unwrap_err();
        assert!(error.to_string().contains("already has files"));
    }

    #[test]
    fn the_apps_folder_lists_each_app_by_its_title() {
        let parent = tempfile::tempdir().unwrap();
        create(parent.path(), "Habit <Tracker>").unwrap();
        std::fs::create_dir(parent.path().join("not-an-app")).unwrap();
        let apps = list(parent.path());
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0]["name"], "Habit <Tracker>");
        assert_eq!(apps[0]["slug"], "habit-tracker");
    }

    #[test]
    fn the_starter_passes_the_publish_checks() {
        let parent = tempfile::tempdir().unwrap();
        let app = create(parent.path(), "Checked").unwrap();
        assert_eq!(crate::publish::check(&app).unwrap(), []);
    }
}
