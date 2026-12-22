//! Sign-in for remote MCP servers, as the MCP authorization spec describes and Cursor does it:
//! find the authorization server from the server's protected resource metadata (RFC 9728),
//! register Cryzo as a public client (RFC 7591), and sign in with PKCE through a loopback
//! redirect. Tokens stay in the OS credential store and refresh before they expire.
use crate::{credentials::Credentials, service::Engine, session_store};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Router,
    extract::{Query, State},
    http::StatusCode,
    response::Html,
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{Mutex, Notify};

/// What a finished sign-in leaves in the credential store, as one line of JSON.
#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    access: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh: Option<String>,
    /// Epoch milliseconds; 0 when the server didn't say.
    expires: u64,
    client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
    token_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resource: Option<String>,
}

pub struct Attempt {
    pub server: String,
    pub status: &'static str,
    pub message: Option<String>,
    expires: u64,
    done: Arc<Notify>,
}

#[derive(Default)]
pub struct Auth {
    pub attempts: Mutex<HashMap<String, Attempt>>,
    /// Signed-in servers' grants, read from the credential store once. The lock also serializes
    /// refreshes, since a refresh can rotate the refresh token.
    grants: Mutex<HashMap<String, Grant>>,
}

fn key(server: &str) -> String {
    format!("mcp:{server}")
}

/// The access token for a server, refreshed when it is about to expire. None when the user
/// hasn't signed in, or must sign in again.
pub async fn token(engine: &Engine, server: &str) -> Result<Option<String>> {
    let mut grants = engine.mcp.auth.grants.lock().await;
    if !grants.contains_key(server) {
        let name = key(server);
        let Ok(saved) = tokio::task::spawn_blocking(move || Credentials::get(&name)).await? else {
            return Ok(None);
        };
        let Ok(grant) = serde_json::from_str::<Grant>(&saved) else {
            return Ok(None);
        };
        grants.insert(server.to_owned(), grant);
    }
    let grant = grants.get(server).unwrap().clone();
    if grant.expires == 0 || grant.expires > session_store::now() + 60_000 {
        return Ok(Some(grant.access));
    }
    let Some(refresh) = grant.refresh.clone() else {
        return Ok(None);
    };
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh),
        ("client_id", &grant.client),
    ];
    if let Some(secret) = grant.client_secret.as_deref() {
        form.push(("client_secret", secret));
    }
    let Ok(tokens) = token_request(&grant.token_endpoint, &form, grant.resource.as_deref()).await
    else {
        grants.remove(server);
        return Ok(None);
    };
    let renewed = keep(
        server,
        &tokens,
        &grant.client,
        grant.client_secret.as_deref(),
        &grant.token_endpoint,
        grant.resource.as_deref(),
    )
    .await?;
    let access = renewed.access.clone();
    grants.insert(server.to_owned(), renewed);
    Ok(Some(access))
}

/// Forgets a server's sign-in, here and in the credential store.
pub async fn forget(engine: &Engine, server: &str) -> Result<()> {
    engine.mcp.auth.grants.lock().await.remove(server);
    let name = key(server);
    tokio::task::spawn_blocking(move || Credentials::remove(&name)).await?
}

/// Starts signing in to a remote server: returns the attempt and the page to open.
pub async fn begin(
    engine: Arc<Engine>,
    server: &str,
    name: &str,
    url: &str,
) -> Result<(String, String)> {
    let metadata = discover(url).await?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let (client, client_secret) = register(&metadata, &redirect).await?;
    let verifier = URL_SAFE_NO_PAD.encode(random(32));
    let state = URL_SAFE_NO_PAD.encode(random(32));
    let mut authorize = url::Url::parse(&metadata.authorization_endpoint)?;
    {
        let mut pairs = authorize.query_pairs_mut();
        pairs
            .append_pair("response_type", "code")
            .append_pair("client_id", &client)
            .append_pair("redirect_uri", &redirect)
            .append_pair("state", &state)
            .append_pair("code_challenge_method", "S256")
            .append_pair(
                "code_challenge",
                &URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())),
            );
        if let Some(resource) = &metadata.resource {
            pairs.append_pair("resource", resource);
        }
        if !metadata.scopes.is_empty() {
            pairs.append_pair("scope", &metadata.scopes.join(" "));
        }
    }
    let attempt = session_store::id("mcpauth");
    let expires = session_store::now() + 600_000;
    let done = Arc::new(Notify::new());
    {
        let mut attempts = engine.mcp.auth.attempts.lock().await;
        let now = session_store::now();
        attempts.retain(|_, attempt| attempt.expires > now);
        ensure!(attempts.len() < 8, "Too many sign-ins in progress.");
        attempts.insert(
            attempt.clone(),
            Attempt {
                server: server.to_owned(),
                status: "pending",
                message: None,
                expires,
                done: done.clone(),
            },
        );
    }
    let flow = Arc::new(Flow {
        engine,
        attempt: attempt.clone(),
        server: server.to_owned(),
        name: name.to_owned(),
        state,
        verifier,
        redirect,
        client,
        client_secret,
        token_endpoint: metadata.token_endpoint,
        resource: metadata.resource,
    });
    let callback = Router::new()
        .route("/callback", get(callback))
        .with_state(flow);
    tokio::spawn(async move {
        let _ = axum::serve(listener, callback)
            .with_graceful_shutdown(async move {
                tokio::select! {
                    _ = done.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(600)) => {}
                }
            })
            .await;
    });
    Ok((attempt, authorize.to_string()))
}

/// An attempt's status: pending, complete, failed or expired.
pub async fn status(engine: &Engine, attempt: &str) -> Result<Value> {
    let mut attempts = engine.mcp.auth.attempts.lock().await;
    let entry = attempts
        .get_mut(attempt)
        .context("This sign-in is no longer pending.")?;
    if entry.status == "pending" && session_store::now() >= entry.expires {
        entry.status = "expired";
        entry.done.notify_one();
    }
    Ok(json!({"server":entry.server,"status":entry.status,"message":entry.message}))
}

pub async fn cancel(engine: &Engine, attempt: &str) {
    if let Some(attempt) = engine.mcp.auth.attempts.lock().await.remove(attempt) {
        attempt.done.notify_one();
    }
}

struct Flow {
    engine: Arc<Engine>,
    attempt: String,
    server: String,
    name: String,
    state: String,
    verifier: String,
    redirect: String,
    client: String,
    client_secret: Option<String>,
    token_endpoint: String,
    resource: Option<String>,
}

async fn callback(
    State(flow): State<Arc<Flow>>,
    Query(params): Query<HashMap<String, String>>,
) -> (StatusCode, Html<String>) {
    let pending = flow
        .engine
        .mcp
        .auth
        .attempts
        .lock()
        .await
        .get(&flow.attempt)
        .is_some_and(|attempt| attempt.status == "pending");
    if !pending {
        return (
            StatusCode::CONFLICT,
            Html(page(&flow.name, Some("This sign-in already finished."))),
        );
    }
    let message = complete(&flow, &params)
        .await
        .err()
        .map(|error| error.to_string());
    if let Some(attempt) = flow
        .engine
        .mcp
        .auth
        .attempts
        .lock()
        .await
        .get_mut(&flow.attempt)
    {
        attempt.status = if message.is_none() {
            "complete"
        } else {
            "failed"
        };
        attempt.message = message.clone();
        attempt.done.notify_one();
    }
    if message.is_none() {
        // The next use connects with the new token.
        crate::mcp::disconnect(&flow.engine, &flow.server).await;
    }
    let code = if message.is_none() {
        StatusCode::OK
    } else {
        StatusCode::BAD_REQUEST
    };
    (code, Html(page(&flow.name, message.as_deref())))
}

async fn complete(flow: &Flow, params: &HashMap<String, String>) -> Result<()> {
    if let Some(error) = params.get("error_description").or(params.get("error")) {
        bail!("{error}");
    }
    let code = params
        .get("code")
        .context("The sign-in returned no authorization code.")?;
    ensure!(
        params.get("state") == Some(&flow.state),
        "The sign-in returned a different state. Try again."
    );
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", &flow.redirect),
        ("client_id", &flow.client),
        ("code_verifier", &flow.verifier),
    ];
    if let Some(secret) = flow.client_secret.as_deref() {
        form.push(("client_secret", secret));
    }
    let tokens = token_request(&flow.token_endpoint, &form, flow.resource.as_deref()).await?;
    let grant = keep(
        &flow.server,
        &tokens,
        &flow.client,
        flow.client_secret.as_deref(),
        &flow.token_endpoint,
        flow.resource.as_deref(),
    )
    .await?;
    flow.engine
        .mcp
        .auth
        .grants
        .lock()
        .await
        .insert(flow.server.clone(), grant);
    Ok(())
}

async fn keep(
    server: &str,
    tokens: &Value,
    client: &str,
    client_secret: Option<&str>,
    token_endpoint: &str,
    resource: Option<&str>,
) -> Result<Grant> {
    let grant = Grant {
        access: tokens["access_token"]
            .as_str()
            .context("The sign-in returned no access token.")?
            .to_owned(),
        refresh: tokens["refresh_token"].as_str().map(str::to_owned),
        expires: tokens["expires_in"]
            .as_u64()
            .map_or(0, |seconds| session_store::now() + seconds * 1000),
        client: client.to_owned(),
        client_secret: client_secret.map(str::to_owned),
        token_endpoint: token_endpoint.to_owned(),
        resource: resource.map(str::to_owned),
    };
    let (name, line) = (key(server), serde_json::to_string(&grant)?);
    tokio::task::spawn_blocking(move || Credentials::set(&name, &line)).await??;
    Ok(grant)
}

async fn token_request(
    endpoint: &str,
    base_form: &[(&str, &str)],
    resource: Option<&str>,
) -> Result<Value> {
    let send = |with_resource: bool| {
        let mut form = base_form.to_vec();
        if with_resource
            && let Some(resource) = resource
        {
            form.push(("resource", resource));
        }
        async move {
            client()?
                .post(endpoint)
                .header("Accept", "application/json")
                .form(&form)
                .send()
                .await
                .context("Could not reach the sign-in server.")
        }
    };
    let mut response = send(resource.is_some()).await?;
    // Some OAuth 2.0 servers reject RFC 8707 `resource` on token exchange; retry once without it.
    if response.status() == StatusCode::BAD_REQUEST && resource.is_some() {
        let fallback = send(false).await?;
        if fallback.status().is_success() {
            response = fallback;
        }
    }
    // Never show token endpoint bodies: they can contain credentials.
    ensure!(
        response.status().is_success(),
        "The sign-in server returned HTTP {}.",
        response.status().as_u16()
    );
    Ok(response.json().await?)
}

#[derive(Debug, PartialEq)]
struct Metadata {
    resource: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    scopes: Vec<String>,
}

/// Finds where to sign in for a server: the resource metadata named by its 401, or at the
/// well-known path, then that authorization server's metadata. Servers from before RFC 9728
/// keep their authorization server at their own origin.
async fn discover(url: &str) -> Result<Metadata> {
    let server = url::Url::parse(url)?;
    let challenge = client()?
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Cryzo","version":env!("CARGO_PKG_VERSION")}}}))
        .send()
        .await
        .context("Could not reach the MCP server.")?
        .headers()
        .get("www-authenticate")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut candidates = Vec::new();
    if let Some(named) = challenge.as_deref().and_then(resource_metadata_url) {
        candidates.push(named);
    }
    candidates.push(well_known(&server, "oauth-protected-resource"));
    candidates.push(format!(
        "{}/.well-known/oauth-protected-resource",
        origin(&server)
    ));
    let mut resource = None;
    for candidate in candidates {
        if let Some(found) = fetch_json(&candidate).await {
            resource = Some(found);
            break;
        }
    }
    let issuer = resource
        .as_ref()
        .and_then(|found| found["authorization_servers"][0].as_str())
        .map_or_else(|| origin(&server), str::to_owned);
    let issuer = url::Url::parse(&issuer)?;
    let mut authorization = None;
    for candidate in [
        well_known(&issuer, "oauth-authorization-server"),
        well_known(&issuer, "openid-configuration"),
        format!(
            "{}/.well-known/openid-configuration",
            issuer.as_str().trim_end_matches('/')
        ),
    ] {
        if let Some(found) = fetch_json(&candidate).await {
            authorization = Some(found);
            break;
        }
    }
    let authorization = authorization.context("This server doesn't say where to sign in.")?;
    metadata(url, resource.as_ref(), challenge.as_deref(), &authorization)
}

fn metadata(
    _url: &str,
    resource: Option<&Value>,
    challenge: Option<&str>,
    authorization: &Value,
) -> Result<Metadata> {
    let text = |value: &Value, field: &str| value[field].as_str().map(str::to_owned);
    let mut scopes: Vec<String> = resource
        .and_then(|found| found["scopes_supported"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    if scopes.is_empty()
        && let Some(scope) = challenge.and_then(|hdr| challenge_param(hdr, "scope"))
    {
        scopes = scope.split_whitespace().map(str::to_owned).collect();
    }
    Ok(Metadata {
        resource: resource.and_then(|found| text(found, "resource")),
        authorization_endpoint: text(authorization, "authorization_endpoint")
            .context("The sign-in server has no authorization endpoint.")?,
        token_endpoint: text(authorization, "token_endpoint")
            .context("The sign-in server has no token endpoint.")?,
        registration_endpoint: text(authorization, "registration_endpoint"),
        scopes,
    })
}

/// Registers Cryzo with the authorization server as a public client for this redirect.
async fn register(metadata: &Metadata, redirect: &str) -> Result<(String, Option<String>)> {
    let endpoint = metadata.registration_endpoint.as_deref().context(
        "This server doesn't let apps register to sign in. Add it with a token instead.",
    )?;
    let response = client()?
        .post(endpoint)
        .json(&json!({
            "client_name":"Cryzo",
            "client_uri":"https://cryzo.dev",
            "redirect_uris":[redirect],
            "grant_types":["authorization_code","refresh_token"],
            "response_types":["code"],
            "token_endpoint_auth_method":"none",
        }))
        .send()
        .await
        .context("Could not reach the sign-in server.")?;
    ensure!(
        response.status().is_success(),
        "The sign-in server refused to register Cryzo (HTTP {}).",
        response.status().as_u16()
    );
    let registered: Value = response.json().await?;
    let client_id = registered["client_id"]
        .as_str()
        .map(str::to_owned)
        .context("The sign-in server returned no client ID.")?;
    let client_secret = registered["client_secret"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    Ok((client_id, client_secret))
}

/// The `resource_metadata` parameter of a `WWW-Authenticate: Bearer` challenge.
fn resource_metadata_url(header: &str) -> Option<String> {
    challenge_param(header, "resource_metadata")
}

fn challenge_param(header: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=");
    let start = header.find(&needle)? + needle.len();
    let rest = &header[start..];
    let value = match rest.strip_prefix('"') {
        Some(quoted) => &quoted[..quoted.find('"')?],
        None => rest.split([',', ' ']).next()?,
    };
    (!value.is_empty()).then(|| value.to_owned())
}

/// RFC 8414 / 9728 well-known URL: the suffix goes between the origin and the path.
fn well_known(url: &url::Url, suffix: &str) -> String {
    let path = url.path().trim_end_matches('/');
    format!("{}/.well-known/{suffix}{path}", origin(url))
}

fn origin(url: &url::Url) -> String {
    url.origin().ascii_serialization()
}

async fn fetch_json(url: &str) -> Option<Value> {
    let response = client().ok()?.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json().await.ok().filter(Value::is_object)
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()?)
}

/// Random bytes from v4 UUIDs (122 random bits each), which the engine already depends on.
fn random(length: usize) -> Vec<u8> {
    (0..length.div_ceil(16))
        .flat_map(|_| *uuid::Uuid::new_v4().as_bytes())
        .take(length)
        .collect()
}

fn page(name: &str, error: Option<&str>) -> String {
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let (title, body) = match error {
        None => (
            format!("{} connected", escape(name)),
            "You can close this window and return to Cryzo.".to_owned(),
        ),
        Some(error) => (format!("{} sign-in failed", escape(name)), escape(error)),
    };
    format!(
        "<!doctype html><meta charset=utf-8><title>{title}</title><body style=\"font-family:system-ui;margin:4rem auto;max-width:32rem\"><h1>{title}</h1><p>{body}</p></body>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_resource_metadata_named_in_a_challenge() {
        assert_eq!(
            resource_metadata_url(r#"Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp""#).as_deref(),
            Some("https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
        );
        assert_eq!(
            resource_metadata_url("Bearer resource_metadata=https://a.example/meta, scope=x")
                .as_deref(),
            Some("https://a.example/meta")
        );
        assert_eq!(resource_metadata_url("Bearer realm=\"x\""), None);
    }

    #[test]
    fn well_known_urls_insert_the_suffix_before_the_path() {
        let url = url::Url::parse("https://mcp.example.com/v1/mcp").unwrap();
        assert_eq!(
            well_known(&url, "oauth-protected-resource"),
            "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp"
        );
        let root = url::Url::parse("https://auth.example.com/").unwrap();
        assert_eq!(
            well_known(&root, "oauth-authorization-server"),
            "https://auth.example.com/.well-known/oauth-authorization-server"
        );
    }

    #[test]
    fn metadata_uses_resource_and_challenge_scope_when_present() {
        let authorization = json!({"authorization_endpoint":"https://a.example/authorize","token_endpoint":"https://a.example/token","registration_endpoint":"https://a.example/register"});
        let found = metadata(
            "https://mcp.example.com/mcp",
            None,
            Some(r#"Bearer error="invalid_token", scope="mcp:read mcp:write""#),
            &authorization,
        )
        .unwrap();
        assert_eq!(found.resource, None);
        assert_eq!(found.scopes, ["mcp:read", "mcp:write"]);
        let resource =
            json!({"resource":"https://mcp.example.com","scopes_supported":["read","write"]});
        let found = metadata(
            "https://mcp.example.com/mcp",
            Some(&resource),
            None,
            &authorization,
        )
        .unwrap();
        assert_eq!(found.resource.as_deref(), Some("https://mcp.example.com"));
        assert_eq!(found.scopes, ["read", "write"]);
        assert!(metadata("https://x", None, None, &json!({})).is_err());
    }
}
