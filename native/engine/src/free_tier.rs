//! First-party device login. Cryzo's OpenRouter key stays on the gateway and never enters the
//! desktop process.
use crate::{
    catalog::{Catalog, Provider},
    credentials::Credentials,
    service::Engine,
    session_store,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{Path, RawQuery, State},
    http::StatusCode,
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Instant};
use tokio::sync::Mutex;

/// OpenRouter IDs in picker order; the renderer defaults to the first, DeepSeek V4.1 Flash 1214.
/// The gateway (`services/model-gateway/convex/lib/models.ts`) keeps the same list and decides
/// routing.
pub const MODELS: &[&str] = &[
    "deepseek/deepseek-v4.1-flash-1214",
    "recursive/flint-v1.1:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "nvidia/nemotron-3.5-super-vl:free",
];

/// The frontier models paid plans unlock, after the free ones in the picker. They run through the
/// same gateway, which spends the account's credits; `paidModelIDs` in the gateway is the same list.
pub const PAID_MODELS: &[&str] = &[
    "anthropic/claude-opus-5.6",
    "anthropic/claude-sonnet-5.6",
    "openai/gpt-6.3-astra",
    "openai/gpt-6.2-sol",
    "google/gemini-4-hydrogen",
    "moonshotai/kimi-k3.1-pro",
    "google/gemini-4-carbon",
    "google/gemini-4-neon",
];

const SAVED_MODELS: &str = "cryzo-models.json";

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ModelList {
    pub free: Vec<String>,
    pub paid: Vec<String>,
}

impl ModelList {
    pub fn builtin() -> Self {
        Self {
            free: MODELS.iter().map(|id| (*id).to_owned()).collect(),
            paid: PAID_MODELS.iter().map(|id| (*id).to_owned()).collect(),
        }
    }

    pub fn load_saved(directory: &std::path::Path) -> Self {
        std::fs::read_to_string(directory.join(SAVED_MODELS))
            .ok()
            .and_then(|text| serde_json::from_str::<Self>(&text).ok())
            .filter(Self::valid)
            .unwrap_or_else(Self::builtin)
    }

    fn valid(&self) -> bool {
        !self.free.is_empty()
            && self.free.len() <= 64
            && self.paid.len() <= 64
            && self
                .free
                .iter()
                .chain(&self.paid)
                .all(|id| !id.is_empty() && id.len() <= 120)
    }

    pub fn from_gateway_json(value: &Value) -> Option<Self> {
        let items = value["data"].as_array()?;
        let mut free = Vec::new();
        let mut paid = Vec::new();
        for item in items {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            match item["tier"].as_str() {
                Some("free") => free.push(id.to_owned()),
                Some("paid") => paid.push(id.to_owned()),
                _ => {
                    if MODELS.contains(&id) {
                        free.push(id.to_owned());
                    } else {
                        paid.push(id.to_owned());
                    }
                }
            }
        }
        let list = Self { free, paid };
        list.valid().then_some(list)
    }

    pub fn save(&self, directory: &std::path::Path) -> Result<()> {
        let partial = directory.join(format!("{SAVED_MODELS}.partial"));
        std::fs::write(&partial, serde_json::to_vec(self)?)?;
        std::fs::rename(&partial, directory.join(SAVED_MODELS))?;
        Ok(())
    }

    /// Fetches Cryzo's current free and paid model list from the gateway and caches it locally so
    /// new models reach installed desktops without waiting for an app release.
    pub async fn fetch(directory: &std::path::Path) -> Result<Self> {
        let base = gateway()?;
        let response = client()?
            .get(format!("{base}/catalog/models"))
            .send()
            .await?
            .error_for_status()?;
        let value: Value = response.json().await?;
        let list = Self::from_gateway_json(&value)
            .context("the live Cryzo model list looks incomplete")?;
        list.save(directory)?;
        Ok(list)
    }
}

pub struct Attempt {
    code: String,
    created: u64,
    expires: u64,
    next_poll: Instant,
    status: String,
}
pub type Attempts = Mutex<HashMap<String, Attempt>>;

pub fn gateway() -> Result<String> {
    let value = std::env::var("CRYZO_GATEWAY_URL").ok()
        .or_else(||option_env!("CRYZO_GATEWAY_URL").map(str::to_owned))
        .context("Cryzo Free is not configured in this development build. Personal provider keys are available through Connect provider.")?;
    let url = url::Url::parse(&value)?;
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))),
        "gateway must use HTTPS"
    );
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "invalid gateway URL"
    );
    Ok(value.trim_end_matches('/').to_owned())
}

pub const SIGN_IN_REQUIRED: &str = "Sign in with Google to use Cryzo Free models.";

/// Free models are listed before sign-in; running one needs a token issued by this gateway.
pub fn signed_in(engine: &Engine) -> Result<bool> {
    let origin = gateway()?;
    Ok(engine
        .store
        .desktop_meta("credentials")?
        .iter()
        .any(|entry| {
            entry["integrationID"] == "cryzo"
                && entry["active"] == true
                && issued_by(entry, &origin)
        }))
}

/// Gateways Cryzo has moved away from, with where each moved. Their sessions moved too (same
/// tokens, same accounts), so a sign-in made with the old address still belongs to the new one.
const MOVED: &[(&str, &str)] = &[(
    "https://benevolent-rhinoceros-399.convex.site",
    "https://api.cryzo.me",
)];

/// Whether a stored Cryzo credential was issued by `origin`, directly or before it moved there.
pub fn issued_by(entry: &serde_json::Value, origin: &str) -> bool {
    let Some(stored) = entry
        .pointer("/value/metadata/gateway")
        .and_then(|value| value.as_str())
    else {
        return false;
    };
    stored == origin
        || MOVED
            .iter()
            .any(|(old, new)| stored == *old && origin == *new)
}

pub fn configure(catalog: &mut Catalog) {
    configure_with(catalog, &ModelList::builtin());
}

pub fn configure_with(catalog: &mut Catalog, list: &ModelList) {
    catalog.providers.retain(|p| p.id != "cryzo");
    let Some(openrouter) = catalog.providers.iter().find(|p| p.id == "openrouter") else {
        return;
    };
    // Each model is its own family, so the picker shows all of them rather than only the newest
    // Nemotron. A model the catalog doesn't know yet appears once the live catalog refreshes.
    let models = list
        .free
        .iter()
        .chain(&list.paid)
        .filter_map(|id| openrouter.models.iter().find(|m| m.id == *id))
        .cloned()
        .map(|mut model| {
            model.details["family"] = json!(model.id);
            // Free-tier models cost the user nothing, so they carry no price; plan models keep
            // theirs, which is what the picker reads to tag them. Nor does a name say "(free)".
            if list.free.iter().any(|id| id == &model.id) {
                model.details["cost"] = Value::Null;
            }
            model.name = model.name.trim_end_matches(" (free)").to_owned();
            // The gateway serves only chat completions; OpenRouter's entries also list the
            // responses and messages APIs, which the engine would otherwise prefer.
            model.apis.retain(|api| api.protocol == "chat-completions");
            model
        })
        .collect();
    catalog.providers.insert(
        0,
        Provider {
            id: "cryzo".into(),
            name: "Cryzo".into(),
            credential_env: vec![],
            models,
        },
    );
}

pub fn endpoint(catalog: &Catalog, provider: &str, model: &str) -> Result<String> {
    let endpoint = catalog
        .native_api(provider, model)?
        .base_url
        .as_deref()
        .context("provider URL missing")?;
    if provider == "cryzo" {
        return Ok(format!("{}/v1", gateway()?));
    }
    Ok(endpoint.to_owned())
}

fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()?)
}

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;
fn error(error: impl ToString) -> (StatusCode, Json<Value>) {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({"_tag":"InvalidRequestError","message":error.to_string()})),
    )
}
pub fn router(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/cryzo/account", get(account))
        .route("/api/cryzo/billing", get(billing))
        .route("/api/cryzo/billing/{action}", post(billing_action))
        .route("/api/integration/cryzo/connect/oauth", post(begin))
        .route(
            "/api/integration/cryzo/connect/oauth/{attempt}",
            get(status).delete(cancel),
        )
        .with_state(engine)
}
/// The signed-in Cryzo account for the sidebar. When the gateway cannot be reached the user
/// stays signed in without a name; only a rejected session signs them out.
async fn account(State(engine): State<Arc<Engine>>) -> ApiResult {
    if !signed_in(&engine).unwrap_or(false) {
        return Ok(Json(json!({"signedIn":false})));
    }
    let token = tokio::task::spawn_blocking(|| Credentials::get("cryzo"))
        .await
        .map_err(error)?
        .map_err(error)?;
    let Ok(response) = client()
        .map_err(error)?
        .get(format!(
            "{}/api/auth/get-session",
            gateway().map_err(error)?
        ))
        .bearer_auth(token)
        .send()
        .await
    else {
        return Ok(Json(json!({"signedIn":true})));
    };
    let status = response.status();
    let data: Value = response.json().await.unwrap_or(Value::Null);
    if status == StatusCode::UNAUTHORIZED || (status.is_success() && data["user"].is_null()) {
        return Ok(Json(json!({"signedIn":false})));
    }
    let user = &data["user"];
    Ok(Json(
        json!({"signedIn":true,"name":user["name"],"email":user["email"],"image":user["image"]}),
    ))
}

/// The plan, credits and referral code, from the gateway; `{"signedIn":false}` before sign-in.
async fn billing(State(engine): State<Arc<Engine>>) -> ApiResult {
    forward(&engine, reqwest::Method::GET, "", None).await
}

/// Starts Checkout or opens the Customer Portal (both return a Stripe `url` the app opens in the
/// browser), sets a credit preference, or joins with a referral code.
async fn billing_action(
    State(engine): State<Arc<Engine>>,
    Path(action): Path<String>,
    Json(input): Json<Value>,
) -> ApiResult {
    if !matches!(
        action.as_str(),
        "checkout" | "portal" | "referral" | "sponsor-credits"
    ) {
        return Err(error("unknown billing action"));
    }
    forward(
        &engine,
        reqwest::Method::POST,
        &format!("/{action}"),
        Some(input),
    )
    .await
}

async fn forward(
    engine: &Engine,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> ApiResult {
    if !signed_in(engine).unwrap_or(false) {
        return Ok(Json(json!({"signedIn":false})));
    }
    let token = tokio::task::spawn_blocking(|| Credentials::get("cryzo"))
        .await
        .map_err(error)?
        .map_err(error)?;
    let request = client()
        .map_err(error)?
        .request(
            method,
            format!("{}/v1/billing{path}", gateway().map_err(error)?),
        )
        .bearer_auth(token);
    let response = match body {
        Some(body) => request.json(&body),
        None => request,
    }
    .send()
    .await
    .map_err(|_| error("cannot reach Cryzo billing"))?;
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        return Ok(Json(json!({"signedIn":false})));
    }
    let data: Value = response
        .json()
        .await
        .map_err(|_| error("invalid billing response"))?;
    if !status.is_success() {
        return Err(error(
            data["error"]
                .as_str()
                .unwrap_or("Cryzo billing refused the request"),
        ));
    }
    Ok(Json(json!({"signedIn":true,"data":data})))
}

fn located(query: &Option<String>, data: Value) -> ApiResult {
    let path = crate::desktop_api::directory(query.as_deref()).map_err(error)?;
    Ok(Json(
        json!({"location":{"directory":path.to_string_lossy().trim_start_matches(r"\\?\")},"data":data}),
    ))
}
async fn begin(
    State(engine): State<Arc<Engine>>,
    RawQuery(query): RawQuery,
    Json(input): Json<Value>,
) -> ApiResult {
    if input["methodID"] != "google" {
        return Err(error("unknown authentication method"));
    }
    let base = gateway().map_err(error)?;
    let response = client()
        .map_err(error)?
        .post(format!("{base}/api/auth/device/code"))
        .json(&json!({"client_id":"cryzo-desktop","scope":"inference"}))
        .send()
        .await
        .map_err(|_| error("cannot reach Cryzo sign-in"))?;
    if !response.status().is_success() {
        return Err(error(format!(
            "sign-in returned HTTP {}",
            response.status()
        )));
    }
    let data: Value = response
        .json()
        .await
        .map_err(|_| error("invalid sign-in response"))?;
    let code = data["device_code"]
        .as_str()
        .context("device authorization missing")
        .map_err(error)?
        .to_owned();
    let user_code = data["user_code"]
        .as_str()
        .context("verification code missing")
        .map_err(error)?;
    let url = format!(
        "{base}/device?user_code={}",
        url::form_urlencoded::byte_serialize(user_code.as_bytes()).collect::<String>()
    );
    let id = session_store::id("con");
    let created = session_store::now();
    let expires = created + data["expires_in"].as_u64().unwrap_or(600).min(1800) * 1000;
    let mut attempts = engine.login_attempts.lock().await;
    attempts.retain(|_, attempt| attempt.expires > created);
    ensure_capacity(&attempts).map_err(error)?;
    attempts.insert(
        id.clone(),
        Attempt {
            code,
            created,
            expires,
            next_poll: Instant::now(),
            status: "pending".into(),
        },
    );
    located(
        &query,
        json!({"attemptID":id,"url":url,"instructions":format!("Sign in with Google and approve code {user_code} to connect this desktop."),"mode":"auto","time":{"created":created,"expires":expires}}),
    )
}
fn ensure_capacity(attempts: &HashMap<String, Attempt>) -> Result<()> {
    ensure!(attempts.len() < 8, "too many pending sign-ins");
    Ok(())
}
async fn status(
    State(engine): State<Arc<Engine>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> ApiResult {
    let mut attempts = engine.login_attempts.lock().await;
    let attempt = attempts
        .get_mut(&id)
        .context("sign-in attempt not found")
        .map_err(error)?;
    if session_store::now() >= attempt.expires {
        attempt.status = "expired".into();
        attempt.code.clear();
    }
    if attempt.status == "pending" && Instant::now() >= attempt.next_poll {
        attempt.next_poll = Instant::now() + std::time::Duration::from_secs(5);
        let base = gateway().map_err(error)?;
        let response=client().map_err(error)?.post(format!("{base}/api/auth/device/token"))
            .json(&json!({"client_id":"cryzo-desktop","device_code":attempt.code,"grant_type":"urn:ietf:params:oauth:grant-type:device_code"}))
            .send().await.map_err(|_|error("cannot reach Cryzo sign-in"))?;
        let data: Value = response
            .json()
            .await
            .map_err(|_| error("invalid sign-in response"))?;
        if let Some(token) = data["access_token"].as_str() {
            // Reconcile availability before publishing a connected provider.
            let catalog = client()
                .map_err(error)?
                .get(format!("{base}/v1/models"))
                .bearer_auth(token)
                .send()
                .await
                .map_err(|_| error("cannot load free models"))?;
            if !catalog.status().is_success() {
                return Err(error("cannot load free models"));
            }
            let catalog: Value = catalog
                .json()
                .await
                .map_err(|_| error("invalid model catalog"))?;
            let ids: Vec<_> = catalog["data"]
                .as_array()
                .context("invalid model catalog")
                .map_err(error)?
                .iter()
                .filter_map(|m| m["id"].as_str())
                .collect();
            if let Some(list) = ModelList::from_gateway_json(&catalog) {
                engine.apply_cryzo_models(&list);
            }
            let metadata = json!({"id":"available","models":ids});
            Credentials::set("cryzo", token).map_err(error)?;
            engine
                .store
                .desktop_put_meta("cryzo", "available", Some(&metadata))
                .map_err(error)?;
            let credential = json!({"id":"cred_cryzo","integrationID":"cryzo","label":"Google account","active":true,"value":{"type":"external","methodID":"google","metadata":{"gateway":base}}});
            engine
                .store
                .desktop_put_meta("credentials", "cred_cryzo", Some(&credential))
                .map_err(error)?;
            attempt.status = "complete".into();
            attempt.code.clear();
            crate::desktop_models::notify_credentials(
                &engine.desktop_events,
                "cryzo",
                Some("cred_cryzo"),
            );
            for kind in ["integration.updated", "provider.updated", "model.updated"] {
                let _ = engine
                    .desktop_events
                    .send(crate::desktop_api::event(kind, json!({})));
            }
        } else {
            match data["error"].as_str() {
                Some("authorization_pending") => {}
                Some("slow_down") => {
                    attempt.next_poll = Instant::now() + std::time::Duration::from_secs(10)
                }
                Some("expired_token") => {
                    attempt.status = "expired".into();
                    attempt.code.clear()
                }
                _ => {
                    attempt.status = "failed".into();
                    attempt.code.clear()
                }
            }
        }
    }
    let mut result = json!({"status":attempt.status,"time":{"created":attempt.created,"expires":attempt.expires}});
    if attempt.status == "failed" {
        result["message"] = json!("Sign-in was denied or could not be completed. Please reconnect.")
    }
    located(&query, result)
}
async fn cancel(State(engine): State<Arc<Engine>>, Path(id): Path<String>) -> StatusCode {
    engine.login_attempts.lock().await.remove(&id);
    StatusCode::NO_CONTENT
}

pub fn validate_variant(catalog: &Catalog, reference: &Value) -> Result<()> {
    let provider = reference["providerID"]
        .as_str()
        .context("provider missing")?;
    let id = reference["id"].as_str().context("model missing")?;
    let model = catalog
        .providers
        .iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.models.iter().find(|m| m.id == id))
        .context("unknown model")?;
    if let Some(variant) = reference["variant"].as_str()
        && !crate::desktop_models::variants(model)
            .iter()
            .any(|v| v["id"] == variant)
    {
        bail!("unsupported reasoning variant")
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{ModelList, configure_with, issued_by};
    use crate::catalog::Catalog;
    use serde_json::json;

    fn credential(gateway: &str) -> serde_json::Value {
        json!({"integrationID":"cryzo","active":true,"value":{"metadata":{"gateway":gateway}}})
    }

    #[test]
    fn a_sign_in_follows_the_gateway_when_it_moves() {
        let new = "https://api.cryzo.me";
        assert!(issued_by(&credential(new), new));
        assert!(issued_by(
            &credential("https://benevolent-rhinoceros-399.convex.site"),
            new
        ));
        assert!(!issued_by(
            &credential("https://moonlit-mosquito-262.convex.site"),
            new
        ));
        assert!(!issued_by(
            &credential(new),
            "https://benevolent-rhinoceros-399.convex.site"
        ));
        assert!(!issued_by(&json!({"value":{}}), new));
    }

    #[test]
    fn live_gateway_model_list_parses_persists_and_reconfigures_catalog() {
        let payload = json!({
            "object": "list",
            "data": [
                {"id": "deepseek/deepseek-v4.1-flash-1214", "object": "model", "owned_by": "cryzo", "tier": "free"},
                {"id": "openai/gpt-6.2-sol", "object": "model", "owned_by": "cryzo", "tier": "paid"}
            ]
        });
        let list = ModelList::from_gateway_json(&payload).expect("valid gateway list");
        assert_eq!(list.free, vec!["deepseek/deepseek-v4.1-flash-1214"]);
        assert_eq!(list.paid, vec!["openai/gpt-6.2-sol"]);

        let temp = tempfile::tempdir().unwrap();
        list.save(temp.path()).unwrap();
        assert_eq!(ModelList::load_saved(temp.path()), list);

        let mut catalog = Catalog::load().unwrap();
        configure_with(&mut catalog, &list);
        let cryzo = catalog.providers.iter().find(|p| p.id == "cryzo").unwrap();
        assert!(cryzo.models.iter().all(|m| m.id == "deepseek/deepseek-v4.1-flash-1214" || m.id == "openai/gpt-6.2-sol"));
        if let Some(free) = cryzo.models.iter().find(|m| m.id == "deepseek/deepseek-v4.1-flash-1214") {
            assert!(free.details["cost"].is_null());
        }
    }
}
