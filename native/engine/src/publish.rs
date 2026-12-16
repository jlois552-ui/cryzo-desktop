//! Checks before an app goes live, as Cursor, Lovable and Replit run on every publish. They block
//! files that must never be served (env files, keys, credential files, source maps) and source
//! files that contain what looks like a secret. Problems go back to the agent to fix; nothing is
//! published until the checks pass.
//!
//! Publishing then sends the build output to Cloudflare: the gateway opens an upload for the
//! files Cloudflare doesn't already have, this uploads them straight to Cloudflare with that
//! short-lived token, and the gateway deploys the app at `<slug>.<app domain>`.
use crate::{remote, service::Engine};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{RawQuery, State},
    http::StatusCode,
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Debug, PartialEq, Serialize)]
pub struct Problem {
    pub path: String,
    pub reason: &'static str,
}

const SKIPPED: [&str; 4] = ["node_modules", ".git", ".cryzo", ".wrangler"];
const MAX_SCAN: u64 = 2 * 1024 * 1024;

/// The folder the publish tool publishes: `path` inside the project when given, else the project.
/// A home folder itself is never published, which would upload everything in it.
pub fn folder(root: &Path, path: Option<&str>) -> Result<std::path::PathBuf> {
    let folder = match path.map(str::trim).filter(|path| !path.is_empty()) {
        Some(path) => {
            let relative = Path::new(path);
            anyhow::ensure!(
                relative
                    .components()
                    .all(|part| matches!(part, std::path::Component::Normal(_))),
                "path must be a folder inside this project, such as Documents/Cryzo/my-app"
            );
            root.join(relative)
        }
        None => root.to_path_buf(),
    };
    anyhow::ensure!(folder.is_dir(), "{} is not a folder", folder.display());
    let home = std::env::home_dir().and_then(|home| home.canonicalize().ok());
    anyhow::ensure!(
        home.is_none() || folder.canonicalize().ok() != home,
        "This project is your home folder, which can't be published. Call publish again with path set to the app's folder, such as Documents/Cryzo/my-app."
    );
    Ok(folder)
}

/// Every problem in the folder that would be published.
pub fn check(root: &Path) -> Result<Vec<Problem>> {
    // Source maps only matter where they would be served; a Worker build keeps its own for
    // stack traces, and those never reach a visitor.
    let served = output(root).ok();
    let mut problems = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        // A folder the system won't let us read (macOS's protected ones) holds nothing we publish.
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name().to_string_lossy().into_owned();
            if kind.is_symlink() || SKIPPED.contains(&name.as_str()) {
                continue;
            }
            if kind.is_dir() {
                pending.push(entry.path());
                continue;
            }
            let path = entry
                .path()
                .strip_prefix(root)?
                .to_string_lossy()
                .replace('\\', "/");
            if name.to_lowercase().ends_with(".map")
                && !served
                    .as_ref()
                    .is_some_and(|folder| entry.path().starts_with(folder))
            {
                continue;
            }
            if let Some(reason) = forbidden(&name) {
                problems.push(Problem { path, reason });
                continue;
            }
            if entry.metadata()?.len() <= MAX_SCAN
                && let Ok(text) = std::fs::read_to_string(entry.path())
                && let Some(reason) = secret(&text)
            {
                problems.push(Problem { path, reason });
            }
        }
    }
    problems.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(problems)
}

/// Build folders, most specific first. A folder with `index.html` and no `package.json` is a
/// plain static site and is published as it is.
const OUTPUTS: [&str; 4] = ["dist/client", "dist", "build", "out"];
/// A server module next to the static files (the Cloudflare Pages convention). It becomes the
/// app's Worker code instead of being served.
const MODULE: &str = "_worker.js";

pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/cryzo/app", get(app))
        .route("/api/cryzo/publish", post(publish))
        .route("/api/cryzo/apps", get(apps))
        .route("/api/cryzo/apps/unpublish", post(unpublish))
        .route("/api/cryzo/apps/data", post(download_data))
        .route("/api/cryzo/apps/secrets", post(secrets))
        .route("/api/cryzo/apps/secrets/set", post(set_secret))
        .route("/api/cryzo/apps/secrets/delete", post(delete_secret))
        .route("/api/cryzo/apps/domains", post(domains))
        .route("/api/cryzo/apps/domains/add", post(add_domain))
        .route("/api/cryzo/apps/domains/remove", post(remove_domain))
        .route("/api/cryzo/apps/versions", pass("apps/versions"))
        .route(
            "/api/cryzo/apps/versions/restore",
            pass("apps/versions/restore"),
        )
        .route("/api/cryzo/apps/analytics", pass("apps/analytics"))
        .route("/api/cryzo/apps/invites", pass("apps/invites"))
        .route("/api/cryzo/apps/invites/add", pass("apps/invites/add"))
        .route(
            "/api/cryzo/apps/invites/remove",
            pass("apps/invites/remove"),
        )
        .route(
            "/api/cryzo/apps/domains/search",
            pass("apps/domains/search"),
        )
        .route("/api/cryzo/apps/domains/buy", pass("apps/domains/buy"))
        .route(
            "/api/cryzo/apps/domains/bought",
            pass("apps/domains/bought"),
        )
        .route(
            "/api/cryzo/apps/domains/bought/dismiss",
            pass("apps/domains/bought/dismiss"),
        )
        .with_state(engine)
}

/// A request the Apps page makes of the user's Cryzo cloud as it is: versions, analytics, sharing
/// and buying domains. Contact details for a purchase pass through without being stored or logged.
fn pass(path: &'static str) -> axum::routing::MethodRouter<Arc<Engine>> {
    post(move |Json(input): Json<Value>| async move {
        gateway(path, input)
            .await
            .map(|result| Json(json!({"result":result})))
    })
}

/// The names of a published app's secrets. Values are never read back.
async fn secrets(Json(input): Json<Value>) -> ApiResult {
    let names = gateway("apps/secrets", json!({"slug":input["slug"]})).await?;
    Ok(Json(json!({"secrets":names})))
}

/// Saves a secret straight to the app's host. The value passes through without being stored,
/// logged or shown to the agent.
async fn set_secret(Json(input): Json<Value>) -> ApiResult {
    let body = json!({"slug":input["slug"],"name":input["name"],"value":input["value"]});
    gateway("apps/secrets/set", body).await?;
    Ok(Json(json!({"ok":true})))
}

async fn delete_secret(Json(input): Json<Value>) -> ApiResult {
    let body = json!({"slug":input["slug"],"name":input["name"]});
    gateway("apps/secrets/delete", body).await?;
    Ok(Json(json!({"ok":true})))
}

/// The app's own domains, with the DNS records each needs and whether it works yet.
async fn domains(Json(input): Json<Value>) -> ApiResult {
    let domains = gateway("apps/domains", json!({"slug":input["slug"]})).await?;
    Ok(Json(json!({"domains":domains})))
}

/// The agent's app_domains tool: the custom domains of one published app, or of every one, with
/// each domain's status, the DNS records a pending one still needs and Cloudflare's problems.
/// Checking asks Cloudflare to look again, as Check again does, so the agent can finish adding a
/// domain without reaching for the Publish dialog.
pub async fn app_domains(app: Option<&str>) -> Result<Value> {
    let account = remote::account()?;
    let slugs = match app {
        Some(app) => vec![app.to_owned()],
        None => remote::call(
            reqwest::Method::GET,
            "apps",
            Some(account.clone()),
            Value::Null,
        )
        .await?
        .as_array()
        .into_iter()
        .flatten()
        .filter(|app| app["url"].is_string())
        .filter_map(|app| app["slug"].as_str().map(str::to_owned))
        .collect(),
    };
    let mut apps = Vec::new();
    for slug in slugs {
        let domains = remote::call(
            reqwest::Method::POST,
            "apps/domains",
            Some(account.clone()),
            json!({"slug":slug}),
        )
        .await?;
        if app.is_some() || domains.as_array().is_some_and(|list| !list.is_empty()) {
            apps.push(json!({"app":slug,"domains":domains}));
        }
    }
    // Without the note an agent read the list as all of the user's apps.
    Ok(match app {
        Some(_) => json!({"apps":apps}),
        None => {
            json!({"apps":apps,"note":"Only published apps that have custom domains are listed."})
        }
    })
}

async fn add_domain(Json(input): Json<Value>) -> ApiResult {
    let body = json!({"slug":input["slug"],"hostname":input["hostname"]});
    let domain = gateway("apps/domains/add", body).await?;
    Ok(Json(json!({"domain":domain})))
}

async fn remove_domain(Json(input): Json<Value>) -> ApiResult {
    let body = json!({"slug":input["slug"],"hostname":input["hostname"]});
    gateway("apps/domains/remove", body).await?;
    Ok(Json(json!({"ok":true})))
}

async fn gateway(path: &str, body: Value) -> std::result::Result<Value, (StatusCode, Json<Value>)> {
    let account = remote::account().map_err(invalid)?;
    remote::call(reqwest::Method::POST, path, Some(account), body)
        .await
        .map_err(invalid)
}

type ApiResult = std::result::Result<Json<Value>, (StatusCode, Json<Value>)>;

fn invalid(error: impl std::fmt::Display) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"_tag":"InvalidRequestError","message":format!("{error:#}")})),
    )
}

/// Whether a folder is an app Cryzo publishes with its own database and sign-in: Cloudflare
/// settings with a D1 database, as the starter has, and migrations for it.
pub fn is_app(root: &Path) -> bool {
    root.join("migrations").is_dir()
        && ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]
            .iter()
            .any(|name| {
                std::fs::read_to_string(root.join(name))
                    .is_ok_and(|text| text.contains("d1_databases"))
            })
}

/// Where an app's chosen address is kept after it first goes live. Publishing skips `.cryzo`.
const CHOSEN: &str = ".cryzo/app.json";

/// The app's address: the one it went live with, else one made from the folder name the way the
/// Publish dialog suggests it.
pub fn slug(root: &Path) -> String {
    let chosen = std::fs::read_to_string(root.join(CHOSEN))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value["slug"].as_str().map(str::to_owned))
        .filter(|slug| !slug.is_empty());
    if let Some(slug) = chosen {
        return slug;
    }
    let folder = root
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let slug: String = folder
        .split(|char: char| !char.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(40)
        .collect();
    if slug.is_empty() {
        return "my-app".into();
    }
    slug
}

/// The user's published app with this slug (its address and who can open it), when they're
/// signed in and it's published.
async fn live(slug: &str) -> Option<Value> {
    let apps = remote::call(
        reqwest::Method::GET,
        "apps",
        Some(remote::account().ok()?),
        Value::Null,
    )
    .await
    .ok()?;
    apps.as_array()?
        .iter()
        .find(|app| app["slug"] == slug && app["url"].is_string())
        .cloned()
}

/// The owner's way in: a fresh private link for a private app, or its public address. Links are
/// made when asked for and never given to the agent, since one lets a browser into the app.
async fn view(slug: &str) -> Option<String> {
    let opened = remote::call(
        reqwest::Method::POST,
        "apps/view",
        Some(remote::account().ok()?),
        json!({"slug":slug}),
    )
    .await
    .ok()?;
    opened["url"].as_str().map(str::to_owned)
}

/// What the session's Publish button and card need: whether the folder is an app with a database
/// and sign-in, whether it's built, its address, who can open it, and the owner's link.
async fn app(RawQuery(query): RawQuery) -> ApiResult {
    let root = crate::desktop_api::directory(query.as_deref()).map_err(invalid)?;
    let slug = slug(&root);
    let app = live(&slug).await;
    let open = match app {
        Some(_) => view(&slug).await,
        None => None,
    };
    Ok(Json(json!({
        "app": is_app(&root),
        "name": crate::starter::title(&root),
        "built": output(&root).is_ok(),
        "slug": slug,
        "url": app.as_ref().map(|app| app["url"].clone()),
        "visibility": app.as_ref().map(|app| app["visibility"].clone()),
        "view": open,
    })))
}

/// The agent's `publish` tool. Like ChatGPT Sites, a finished app goes live privately without a
/// click: only the owner can open it, through the card in the chat. It runs every check a publish
/// would, so the agent fixes problems first. Anything others could see stays the user's click on
/// the card: updating an app that is already public, or a publish that would delete live data.
pub async fn prepare(root: &Path) -> Result<Value> {
    let problems = check(root)?;
    ensure!(problems.is_empty(), "{}", listed(&problems));
    output(root)?;
    let slug = slug(root);
    let account = remote::account().context("Sign in to Cryzo to publish apps.")?;
    let live_migrations: Vec<Value> = serde_json::from_value(
        remote::call(
            reqwest::Method::POST,
            "apps/migrations",
            Some(account),
            json!({"slug":slug}),
        )
        .await?,
    )
    .unwrap_or_default();
    let local = migrations(root)?;
    let problems = migration_problems(&local, &live_migrations);
    ensure!(problems.is_empty(), "{}", listed(&problems));
    let existing = live(&slug).await;
    let public = existing
        .as_ref()
        .is_some_and(|app| app["visibility"] == "public");
    let risky = risky_migrations(&local, &live_migrations);
    if public || !risky.is_empty() {
        let why = if public {
            "This app is public, so updating it is the user's choice."
        } else {
            "This publish would delete live data, so it needs the user's yes."
        };
        return Ok(json!({
            "ready": true,
            "slug": slug,
            "url": existing.map(|app| app["url"].clone()),
            "next": format!("{why} The chat now shows a Publish card; tell them to click it. You can't publish this yourself."),
        }));
    }
    let published = match deploy(root, &slug, &local, "private").await {
        Ok(published) => published,
        Err(error) => return slot_taken(&error, &slug).ok_or(error),
    };
    remember(root, &slug);
    Ok(json!({
        "published": true,
        "visibility": "private",
        "slug": slug,
        "url": published["url"],
        "warning": published["warning"],
        "next": "The app is live privately: only the user can open it, with the Open button on the card now in the chat, on this computer or their phone. Anyone else who visits the address is turned away. Tell them it's published privately and that they can make it public from the card. Don't offer the address as a way to open it.",
    }))
}

/// When the plan's published-app slot holds another app, the chat gets the Publish card instead of
/// an error: its dialog lists the user's apps, and unpublishing one stays the user's click.
fn slot_taken(error: &anyhow::Error, slug: &str) -> Option<Value> {
    let refused = error.downcast_ref::<remote::Refused>()?;
    (refused.code.as_deref() == Some("app_limit")).then(|| json!({
        "ready": true,
        "slug": slug,
        "url": null,
        "next": format!("{} The chat now shows a Publish card. Tell the user to click Publish on it, unpublish the other app under Your published apps (that deletes it and its data), then publish this one from there. You can't unpublish apps yourself.", refused.message),
    }))
}

/// Remembered so the Publish button and the agent's card use this address next time. The app
/// is already live, so failing to remember it isn't an error.
fn remember(root: &Path, slug: &str) {
    let _ = std::fs::create_dir_all(root.join(".cryzo"))
        .and_then(|()| std::fs::write(root.join(CHOSEN), json!({"slug":slug}).to_string()));
}

fn listed(problems: &[Problem]) -> String {
    let lines: Vec<String> = problems
        .iter()
        .map(|problem| format!("{}: {}", problem.path, problem.reason))
        .collect();
    format!(
        "The app can't be published until these are fixed:\n{}",
        lines.join("\n")
    )
}

/// Runs the checks and, when they pass, publishes. Problems come back for the agent to fix.
async fn publish(
    State(_engine): State<Arc<Engine>>,
    RawQuery(query): RawQuery,
    Json(input): Json<Value>,
) -> ApiResult {
    let root = crate::desktop_api::directory(query.as_deref()).map_err(invalid)?;
    let problems = check(&root).map_err(invalid)?;
    if !problems.is_empty() {
        return Ok(Json(json!({"problems":problems})));
    }
    let slug = input["slug"].as_str().unwrap_or_default();
    // The local database (`npm run dev`) and the live one are separate. What reaches the live
    // one is the migrations, so they are checked against what already ran there.
    let local = migrations(&root).map_err(invalid)?;
    let live: Vec<Value> =
        serde_json::from_value(gateway("apps/migrations", json!({"slug":slug})).await?)
            .unwrap_or_default();
    let problems = migration_problems(&local, &live);
    if !problems.is_empty() {
        return Ok(Json(json!({"problems":problems})));
    }
    let risky = risky_migrations(&local, &live);
    if !risky.is_empty() && input["confirm"] != true {
        return Ok(Json(json!({"problems":[],"confirm":risky})));
    }
    let visibility = if input["visibility"] == "public" {
        "public"
    } else {
        "private"
    };
    let live = deploy(&root, slug, &local, visibility)
        .await
        .map_err(invalid)?;
    remember(&root, slug);
    Ok(Json(json!({
        "problems": [],
        "url": live["url"],
        "view": live["view"],
        "visibility": visibility,
        "warning": live["warning"],
    })))
}

struct Migration {
    name: String,
    hash: String,
    risky: bool,
}

/// The project's `migrations/*.sql`, each with a SHA-256 of its contents.
fn migrations(root: &Path) -> Result<Vec<Migration>> {
    let Ok(entries) = std::fs::read_dir(root.join("migrations")) else {
        return Ok(Vec::new());
    };
    let mut migrations = Vec::new();
    for entry in entries {
        let path = entry?.path();
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !path.is_file() || !name.ends_with(".sql") {
            continue;
        }
        let sql = std::fs::read_to_string(&path)?;
        migrations.push(Migration {
            hash: format!("{:x}", Sha256::digest(sql.as_bytes())),
            risky: deletes_data(&sql),
            name,
        });
    }
    migrations.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(migrations)
}

/// Migrations that already ran on the live database must stay exactly as they were: editing or
/// deleting one leaves the live database different from what the code expects.
fn migration_problems(local: &[Migration], live: &[Value]) -> Vec<Problem> {
    live.iter()
        .filter_map(|ran| {
            let name = ran["name"].as_str()?;
            let path = format!("migrations/{name}");
            match local.iter().find(|migration| migration.name == name) {
                None => Some(Problem {
                    path,
                    reason: "already ran on the live database: restore it, and add a new migration for any change",
                }),
                Some(migration) if ran["hash"].as_str() != Some(migration.hash.as_str()) => Some(Problem {
                    path,
                    reason: "changed after it ran on the live database: undo the edit, and add a new migration instead",
                }),
                Some(_) => None,
            }
        })
        .collect()
}

/// New migrations that would delete live data, which the user confirms before publishing.
fn risky_migrations(local: &[Migration], live: &[Value]) -> Vec<Problem> {
    local
        .iter()
        .filter(|migration| {
            migration.risky && !live.iter().any(|ran| ran["name"] == migration.name)
        })
        .map(|migration| Problem {
            path: format!("migrations/{}", migration.name),
            reason: "deletes tables, columns or rows on the live database",
        })
        .collect()
}

/// Whether SQL drops a table or column or deletes rows (comments aside).
fn deletes_data(sql: &str) -> bool {
    let words: Vec<String> = sql
        .lines()
        .map(|line| line.split("--").next().unwrap_or_default())
        .flat_map(|line| line.split(|char: char| !(char.is_ascii_alphanumeric() || char == '_')))
        .filter(|word| !word.is_empty())
        .map(str::to_uppercase)
        .collect();
    words.windows(2).any(|pair| {
        matches!(
            (pair[0].as_str(), pair[1].as_str()),
            ("DROP", "TABLE") | ("DROP", "COLUMN") | ("DELETE", "FROM")
        )
    })
}

/// Downloads the live database as SQL into the user's Downloads folder.
async fn download_data(Json(input): Json<Value>) -> ApiResult {
    let slug = input["slug"].as_str().unwrap_or_default();
    let export = gateway("apps/data/export", json!({"slug":slug})).await?;
    let link = export["url"]
        .as_str()
        .ok_or_else(|| invalid("the Cryzo cloud gave no download link"))?;
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .ok_or_else(|| invalid("no home folder"))?;
    let folder = [home.join("Downloads"), home]
        .into_iter()
        .find(|folder| folder.is_dir())
        .ok_or_else(|| invalid("no Downloads folder"))?;
    // App addresses are lowercase letters, digits and hyphens; anything else never names a file.
    let base: String = slug
        .chars()
        .filter(|char| char.is_ascii_lowercase() || char.is_ascii_digit() || *char == '-')
        .collect();
    let path = (1..1000)
        .map(|n| match n {
            1 => folder.join(format!("{base}-live-data.sql")),
            n => folder.join(format!("{base}-live-data-{n}.sql")),
        })
        .find(|path| !path.exists())
        .ok_or_else(|| invalid("too many downloads with this name"))?;
    let response = reqwest::get(link).await.map_err(invalid)?;
    if !response.status().is_success() {
        return Err(invalid(format!(
            "the download failed ({})",
            response.status()
        )));
    }
    let bytes = response.bytes().await.map_err(invalid)?;
    std::fs::write(&path, bytes).map_err(invalid)?;
    Ok(Json(json!({"path":path})))
}

async fn apps() -> ApiResult {
    let account = remote::account().map_err(invalid)?;
    let mut apps = remote::call(reqwest::Method::GET, "apps", Some(account), Value::Null)
        .await
        .map_err(invalid)?;
    // Private apps open through the owner's link, so the list carries a fresh one for each.
    for app in apps.as_array_mut().into_iter().flatten() {
        if app["visibility"] == "private"
            && let Some(slug) = app["slug"].as_str()
        {
            app["view"] = view(slug).await.map_or(Value::Null, Value::from);
        }
    }
    Ok(Json(json!({"apps":apps})))
}

async fn unpublish(Json(input): Json<Value>) -> ApiResult {
    let account = remote::account().map_err(invalid)?;
    remote::call(
        reqwest::Method::POST,
        "apps/unpublish",
        Some(account),
        json!({"slug":input["slug"]}),
    )
    .await
    .map_err(invalid)?;
    Ok(Json(json!({"ok":true})))
}

async fn deploy(
    root: &Path,
    slug: &str,
    migrations: &[Migration],
    visibility: &str,
) -> Result<Value> {
    let account = remote::account()?;
    let output = output(root)?;
    let server = worker(root, &output)?;
    let files = files(&output)?;
    let manifest: Map<String, Value> = files
        .iter()
        .map(|(path, file)| (path.clone(), json!({"hash":file.hash,"size":file.size})))
        .collect();
    let begun = remote::call(
        reqwest::Method::POST,
        "apps/publish/begin",
        Some(account.clone()),
        json!({"slug":slug,"manifest":manifest,"storage":server.storage}),
    )
    .await?;
    let upload = begun["upload"]
        .as_str()
        .context("the Cryzo cloud gave no upload address")?;
    let session = begun["jwt"].as_str().unwrap_or_default();
    let by_hash: HashMap<&str, &File> = files
        .values()
        .map(|file| (file.hash.as_str(), file))
        .collect();
    // With nothing new to upload, the session token already completes the upload; otherwise
    // the response to the last bucket carries the completion token.
    let mut token = session.to_owned();
    let client = reqwest::Client::new();
    for bucket in begun["buckets"].as_array().into_iter().flatten() {
        let mut form = reqwest::multipart::Form::new();
        for hash in bucket
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let file = by_hash
                .get(hash)
                .with_context(|| format!("Cloudflare asked for an unknown file {hash}"))?;
            let part = reqwest::multipart::Part::text(STANDARD.encode(std::fs::read(&file.path)?))
                .file_name(hash.to_owned())
                .mime_str(content_type(&file.path))?;
            form = form.part(hash.to_owned(), part);
        }
        let response = client
            .post(upload)
            .bearer_auth(session)
            .multipart(form)
            .send()
            .await?;
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        ensure!(
            status.is_success(),
            "uploading the app failed: {}",
            body["errors"][0]["message"]
                .as_str()
                .unwrap_or("Cloudflare refused the files")
        );
        if let Some(done) = body["result"]["jwt"].as_str() {
            token = done.to_owned();
        }
    }
    let migrations: Vec<Value> = migrations
        .iter()
        .map(|migration| json!({"name":migration.name,"hash":migration.hash}))
        .collect();
    let finished = remote::call(
        reqwest::Method::POST,
        "apps/publish/finish",
        Some(account),
        json!({"slug":slug,"jwt":token,"modules":server.modules,"assets":server.assets,"storage":server.storage,"schedules":server.schedules,"migrations":migrations,"visibility":visibility}),
    )
    .await?;
    let url = finished["url"]
        .as_str()
        .context("the Cryzo cloud did not return the app's address")?;
    // Something the app went live without, such as file storage, for the user to know about.
    Ok(json!({"url":url,"view":finished["view"],"warning":begun["warning"]}))
}

/// The folder to publish: the build output, or the project itself when it is a plain site.
fn output(root: &Path) -> Result<PathBuf> {
    if let Some(built) = OUTPUTS
        .iter()
        .map(|folder| root.join(folder))
        .find(|folder| folder.join("index.html").is_file())
    {
        return Ok(built);
    }
    if root.join("index.html").is_file() && !root.join("package.json").is_file() {
        return Ok(root.to_path_buf());
    }
    bail!("No built app to publish. Run the build first so dist, build or out has an index.html.")
}

#[derive(Default)]
struct Worker {
    /// Module name and code, the main module first. Empty for a static site.
    modules: Vec<Value>,
    /// How static files and the Worker share requests, from the app's own Wrangler settings.
    assets: Map<String, Value>,
    /// The binding names the code uses for its database and its file bucket, if it has one.
    storage: Value,
    /// Its scheduled jobs: Wrangler's `triggers.crons`, or null.
    schedules: Value,
}

/// The app's server code. The Cloudflare Vite plugin builds it into `dist/<name>/` next to the
/// site in `dist/client`, with a `wrangler.json` naming the main module; the older convention is
/// a single `_worker.js` among the static files.
fn worker(root: &Path, output: &Path) -> Result<Worker> {
    let built = std::fs::read_dir(root.join("dist"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .find(|folder| folder != output && folder.join("wrangler.json").is_file());
    let Some(folder) = built else {
        let modules = std::fs::read_to_string(output.join(MODULE))
            .map(|code| vec![json!({"name":"index.js","content":code})])
            .unwrap_or_default();
        return Ok(Worker {
            modules,
            storage: json!({"database":"DB"}),
            ..Worker::default()
        });
    };
    let settings: Value =
        serde_json::from_str(&std::fs::read_to_string(folder.join("wrangler.json"))?)
            .context("the Worker build has an unreadable wrangler.json")?;
    let main = settings["main"].as_str().unwrap_or("index.js");
    let mut modules = Vec::new();
    let mut pending = vec![folder.clone()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)? {
            let path = entry?.path();
            if path.is_dir() {
                pending.push(path);
                continue;
            }
            let name = path
                .strip_prefix(&folder)?
                .to_string_lossy()
                .replace('\\', "/");
            if name.ends_with(".js") || name.ends_with(".mjs") {
                modules.push(json!({"name":name,"content":std::fs::read_to_string(&path)?}));
            }
        }
    }
    ensure!(
        modules.iter().any(|module| module["name"] == main),
        "the Worker build is missing its main module {main}"
    );
    modules.sort_by_key(|module| module["name"] != main);
    let assets = ["not_found_handling", "run_worker_first", "html_handling"]
        .into_iter()
        .filter_map(|key| Some((key.to_owned(), settings["assets"].get(key)?.clone())))
        .collect();
    let storage = json!({
        "database": settings["d1_databases"][0]["binding"].as_str().unwrap_or("DB"),
        "files": settings["r2_buckets"][0]["binding"],
    });
    Ok(Worker {
        modules,
        assets,
        storage,
        schedules: settings["triggers"]["crons"].clone(),
    })
}

struct File {
    path: PathBuf,
    hash: String,
    size: u64,
}

/// The files to upload, keyed by their address in the app, with the hash Cloudflare expects:
/// the first 32 hex characters of SHA-256 over the base64 contents followed by the extension.
fn files(output: &Path) -> Result<HashMap<String, File>> {
    let mut files = HashMap::new();
    let mut pending = vec![output.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if kind.is_symlink() || SKIPPED.contains(&name.as_str()) {
                continue;
            }
            if kind.is_dir() {
                pending.push(entry.path());
                continue;
            }
            let relative = entry
                .path()
                .strip_prefix(output)?
                .to_string_lossy()
                .replace('\\', "/");
            // The Worker is uploaded as code, and `.assetsignore` only tells Wrangler what to skip.
            if relative == MODULE || name == ".assetsignore" {
                continue;
            }
            let bytes = std::fs::read(entry.path())?;
            let extension = entry
                .path()
                .extension()
                .map(|extension| extension.to_string_lossy().into_owned())
                .unwrap_or_default();
            let digest = Sha256::digest(format!("{}{extension}", STANDARD.encode(&bytes)));
            files.insert(
                format!("/{relative}"),
                File {
                    path: entry.path(),
                    hash: format!("{digest:x}")[..32].to_owned(),
                    size: bytes.len() as u64,
                },
            );
        }
    }
    ensure!(!files.is_empty(), "The build folder is empty.");
    Ok(files)
}

/// The type Cloudflare serves each file with.
fn content_type(path: &Path) -> &'static str {
    let extension = path
        .extension()
        .map(|extension| extension.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "application/javascript",
        "json" | "webmanifest" => "application/json",
        "txt" => "text/plain",
        "xml" => "application/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Files that must never be published, whatever they contain.
fn forbidden(name: &str) -> Option<&'static str> {
    let lower = name.to_lowercase();
    if lower == ".env" || (lower.starts_with(".env.") && !lower.ends_with(".example")) {
        return Some("environment file: put these values in Cryzo's app secrets instead");
    }
    if lower.ends_with(".map") {
        return Some("source map: it exposes the app's source code");
    }
    if [
        "id_rsa",
        "id_ed25519",
        ".npmrc",
        ".pypirc",
        "credentials.json",
    ]
    .contains(&lower.as_str())
        || [".pem", ".key", ".p12", ".pfx"]
            .iter()
            .any(|extension| lower.ends_with(extension))
    {
        return Some("credential file");
    }
    None
}

/// Text that looks like a real secret rather than a placeholder.
fn secret(text: &str) -> Option<&'static str> {
    if text.contains("-----BEGIN") && text.contains("PRIVATE KEY-----") {
        return Some("contains a private key");
    }
    let tokens = text.split(|char: char| !(char.is_ascii_alphanumeric() || "-_".contains(char)));
    for token in tokens {
        let starts = |prefix: &str, min: usize| token.starts_with(prefix) && token.len() >= min;
        if starts("AKIA", 20)
            && token[4..]
                .chars()
                .all(|char| char.is_ascii_uppercase() || char.is_ascii_digit())
        {
            return Some("contains an AWS access key");
        }
        if starts("sk_live_", 24) || starts("rk_live_", 24) {
            return Some("contains a live Stripe key");
        }
        if starts("sk-", 40) || starts("sk-ant-", 40) || starts("sk-proj-", 40) {
            return Some("contains an AI provider API key");
        }
        if starts("ghp_", 36) || starts("github_pat_", 40) || starts("xoxb-", 30) {
            return Some("contains an access token");
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishing_names_a_folder_inside_the_project_and_never_the_home_folder() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("apps").join("site")).unwrap();
        assert_eq!(
            folder(project.path(), Some("apps/site")).unwrap(),
            project.path().join("apps/site")
        );
        assert_eq!(folder(project.path(), None).unwrap(), project.path());
        assert!(folder(project.path(), Some("../elsewhere")).is_err());
        assert!(folder(project.path(), Some("missing")).is_err());
        if let Some(home) = std::env::home_dir() {
            assert!(folder(&home, None).is_err());
        }
    }

    #[test]
    fn a_full_plan_leaves_a_card_to_unpublish_from() {
        let limit = |code: Option<&str>| {
            anyhow::Error::from(remote::Refused {
                message: "The free plan includes 1 published app. Unpublish notes to publish a different one.".into(),
                code: code.map(String::from),
            })
            .context("publishing")
        };
        let card = slot_taken(&limit(Some("app_limit")), "site").unwrap();
        assert_eq!(card["ready"], true);
        assert_eq!(card["slug"], "site");
        assert!(card["next"].as_str().unwrap().contains("Unpublish notes"));
        assert!(slot_taken(&limit(None), "site").is_none());
        assert!(slot_taken(&anyhow::anyhow!("network down"), "site").is_none());
    }

    #[test]
    fn env_files_keys_and_source_maps_block_publishing() {
        let root = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let target = root.path().join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        };
        write("index.html", "<h1>Hello</h1>");
        write(".env", "DATABASE_URL=x");
        write(".env.example", "DATABASE_URL=");
        write("dist/app.js.map", "{}");
        write("keys/server.pem", "x");
        write(
            "src/config.ts",
            "const key = \"sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\"",
        );
        write("src/stripe.ts", "const key = process.env.STRIPE_SECRET_KEY");
        write("node_modules/pkg/.env", "ignored");
        let problems = check(root.path()).unwrap();
        let paths: Vec<_> = problems
            .iter()
            .map(|problem| problem.path.as_str())
            .collect();
        assert_eq!(
            paths,
            [
                ".env",
                "dist/app.js.map",
                "keys/server.pem",
                "src/config.ts"
            ]
        );
    }

    #[test]
    fn the_build_folder_is_published_with_cloudflare_hashes() {
        let root = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let target = root.path().join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        };
        write("index.html", "<script src=/src/main.ts></script>");
        write("package.json", "{}");
        assert!(
            output(root.path()).is_err(),
            "an unbuilt app is not published"
        );
        write("dist/index.html", "<h1>Hi</h1>");
        write("dist/assets/app.js", "console.log(1)");
        write("dist/_worker.js", "export default {}");
        let built = output(root.path()).unwrap();
        assert_eq!(built, root.path().join("dist"));
        let files = files(&built).unwrap();
        let mut paths: Vec<_> = files.keys().map(String::as_str).collect();
        paths.sort();
        assert_eq!(paths, ["/assets/app.js", "/index.html"]);
        let index = &files["/index.html"];
        let expected = format!(
            "{:x}",
            Sha256::digest(format!("{}html", STANDARD.encode("<h1>Hi</h1>")))
        );
        assert_eq!(index.hash, expected[..32]);
        assert_eq!(index.size, 11);
        assert_eq!(
            content_type(&files["/assets/app.js"].path),
            "application/javascript"
        );
    }

    #[test]
    fn a_vite_worker_build_is_published_as_modules_with_its_routing() {
        let root = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let target = root.path().join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        };
        write("package.json", "{}");
        write("dist/client/index.html", "<h1>Hi</h1>");
        write("dist/client/.assetsignore", "wrangler.json");
        write(
            "dist/app/wrangler.json",
            r#"{"main":"index.js","assets":{"not_found_handling":"single-page-application","run_worker_first":["/api/*"],"directory":"../client"},"d1_databases":[{"binding":"DATA"}],"r2_buckets":[{"binding":"FILES"}],"triggers":{"crons":["0 9 * * *"]}}"#,
        );
        write("dist/app/index.js", "import('./assets/a.js')");
        write("dist/app/index.js.map", "{}");
        write("dist/app/assets/a.js", "export {}");
        let output = output(root.path()).unwrap();
        assert_eq!(output, root.path().join("dist/client"));
        assert_eq!(
            check(root.path()).unwrap(),
            [],
            "Worker source maps are never served"
        );
        assert_eq!(
            files(&output).unwrap().keys().collect::<Vec<_>>(),
            ["/index.html"]
        );
        let server = worker(root.path(), &output).unwrap();
        let names: Vec<_> = server
            .modules
            .iter()
            .map(|module| module["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["index.js", "assets/a.js"]);
        assert_eq!(
            Value::Object(server.assets),
            json!({"not_found_handling":"single-page-application","run_worker_first":["/api/*"]})
        );
        assert_eq!(server.storage, json!({"database":"DATA","files":"FILES"}));
        assert_eq!(server.schedules, json!(["0 9 * * *"]));
    }

    #[test]
    fn live_migrations_must_stay_unchanged_and_deleting_data_needs_a_yes() {
        let root = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let target = root.path().join(path);
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            std::fs::write(target, text).unwrap();
        };
        write("migrations/0001_auth.sql", "create table user (id text);");
        write("migrations/0002_notes.sql", "create table note (id text);");
        write(
            "migrations/0003_drop.sql",
            "-- drop table note;\nALTER TABLE note DROP COLUMN text;",
        );
        write("migrations/README.md", "not a migration");
        let local = migrations(root.path()).unwrap();
        let names: Vec<_> = local
            .iter()
            .map(|migration| migration.name.as_str())
            .collect();
        assert_eq!(names, ["0001_auth.sql", "0002_notes.sql", "0003_drop.sql"]);
        let hash = |name: &str| local.iter().find(|m| m.name == name).unwrap().hash.clone();

        let live = [
            json!({"name":"0001_auth.sql","hash":hash("0001_auth.sql")}),
            json!({"name":"0002_notes.sql","hash":"0".repeat(64)}),
            json!({"name":"0000_gone.sql","hash":"0".repeat(64)}),
        ];
        let problems: Vec<_> = migration_problems(&local, &live)
            .into_iter()
            .map(|p| p.path)
            .collect();
        assert_eq!(
            problems,
            ["migrations/0002_notes.sql", "migrations/0000_gone.sql"]
        );

        let risky: Vec<_> = risky_migrations(&local, &live[..1])
            .into_iter()
            .map(|p| p.path)
            .collect();
        assert_eq!(
            risky,
            ["migrations/0003_drop.sql"],
            "only new migrations need a yes"
        );
        assert!(!deletes_data(
            "create table dropped_items (id text); -- delete from x"
        ));
        assert!(deletes_data("DELETE\n FROM note WHERE 1"));
        assert!(migrations(&root.path().join("missing")).unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_app_with_a_database_is_found_and_keeps_its_chosen_address() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().join("Calorie Tracker!");
        std::fs::create_dir_all(root.join("migrations")).unwrap();
        assert!(!is_app(&root), "migrations alone aren't a Cryzo app");
        std::fs::write(
            root.join("wrangler.jsonc"),
            r#"{"d1_databases":[{"binding":"DB"}]}"#,
        )
        .unwrap();
        assert!(is_app(&root));
        assert_eq!(
            slug(&root),
            "calorie-tracker",
            "as the Publish dialog suggests"
        );
        std::fs::create_dir_all(root.join(".cryzo")).unwrap();
        std::fs::write(root.join(CHOSEN), r#"{"slug":"my-calories"}"#).unwrap();
        assert_eq!(slug(&root), "my-calories");

        let error = prepare(&root).await.unwrap_err().to_string();
        assert!(error.contains("Run the build first"), "{error}");
        std::fs::write(root.join(".env"), "KEY=x").unwrap();
        let error = prepare(&root).await.unwrap_err().to_string();
        assert!(error.contains(".env: environment file"), "{error}");
    }

    #[test]
    fn a_plain_site_publishes_its_own_folder() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("index.html"), "<h1>Hi</h1>").unwrap();
        assert_eq!(output(root.path()).unwrap(), root.path());
    }

    #[test]
    fn placeholders_and_ordinary_words_pass() {
        assert_eq!(secret("sk-your-key-here and AKIA"), None);
        assert_eq!(secret("const skip = true"), None);
        assert!(secret("ghp_0123456789abcdefghijklmnopqrstuvwxyz").is_some());
        assert!(secret("-----BEGIN RSA PRIVATE KEY-----\nabc").is_some());
    }
}
