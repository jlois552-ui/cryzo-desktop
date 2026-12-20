use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::{OnceCell, mpsc};
use tokio_util::sync::CancellationToken;
use url::Url;

/// How long a streaming model may send nothing before the step is stopped as stalled. Reasoning
/// models stream their thinking as they go, so a healthy stream is never quiet this long.
const STALL: Duration = Duration::from_secs(150);

/// A model step that broke before its answer was complete, through no choice of the user's: the
/// connection dropped, the model went quiet, or the provider was down or busy. Nothing the model
/// asked for has run yet, so the step can be tried again.
#[derive(Debug)]
pub struct Broken(String);

impl std::fmt::Display for Broken {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for Broken {}

fn broken(message: impl Into<String>) -> anyhow::Error {
    Broken(message.into()).into()
}

// Pool connections across model steps. Credentials belong to individual requests.
static CLIENT: OnceCell<reqwest::Client> = OnceCell::const_new();

async fn send_request(
    client: &reqwest::Client,
    request: reqwest::Request,
    cancel: &CancellationToken,
) -> Result<reqwest::Response> {
    // Fast DNS/socket failures previously exhausted all attempts in 2.5 seconds. Allow a
    // short interruption to clear, without stacking six full connect timeouts on a slow link.
    let start = tokio::time::Instant::now();
    let mut delays = [500, 2_000, 5_000, 10_000, 15_000]
        .into_iter()
        .map(Duration::from_millis);
    let mut attempts = 0;
    loop {
        attempts += 1;
        let attempt = request
            .try_clone()
            .context("could not prepare provider request")?;
        let error = tokio::select! {
            biased;
            _ = cancel.cancelled() => bail!("generation interrupted"),
            result = client.execute(attempt) => match result {
                Ok(response) => return Ok(response),
                Err(error) => error,
            },
        };
        // Only retry connection setup. After sending a POST the provider may already
        // be generating a billable response, even if we never received its headers.
        if !error.is_connect() {
            if error.is_timeout() {
                bail!("Timed out waiting for the provider to respond. Try again.");
            }
            return Err(broken(
                "The provider connection ended before a response arrived. Try again.",
            ));
        }
        let (reason, retry) = connection_failure(&error);
        let elapsed = start.elapsed();
        let Some(delay) = delays
            .next()
            .filter(|delay| retry && elapsed + *delay <= Duration::from_secs(40))
        else {
            bail!(
                "{reason} (attempts: {attempts}, elapsed: {}s).",
                elapsed.as_secs()
            );
        };
        tokio::select! {
            _ = cancel.cancelled() => bail!("generation interrupted"),
            _ = tokio::time::sleep(delay) => {}
        }
    }
}

/// Do not echo the error chain: it can contain a private endpoint or proxy details.
/// Hyper labels DNS failures separately from socket errors, even on Windows where the
/// underlying resolver error is localized. Unknown connector errors remain retryable.
fn connection_failure(error: &reqwest::Error) -> (&'static str, bool) {
    use std::error::Error;
    use std::io::ErrorKind;
    if error.is_timeout() {
        return ("The provider connection timed out", true);
    }
    let mut source = error.source();
    while let Some(cause) = source {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            match io.kind() {
                ErrorKind::ConnectionRefused => {
                    return ("The provider connection was refused", true);
                }
                ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::UnexpectedEof => {
                    return ("The connection dropped during provider setup", true);
                }
                ErrorKind::NetworkUnreachable
                | ErrorKind::HostUnreachable
                | ErrorKind::NetworkDown => {
                    return ("The desktop cannot reach the provider network", true);
                }
                ErrorKind::PermissionDenied => {
                    return (
                        "The desktop denied the connection. Check firewall or proxy settings",
                        false,
                    );
                }
                ErrorKind::AddrNotAvailable => {
                    return (
                        "The desktop has no available network address for this connection",
                        true,
                    );
                }
                ErrorKind::OutOfMemory => {
                    return ("The desktop ran out of resources while connecting", true);
                }
                _ => {}
            }
        }
        let detail = cause.to_string();
        if detail == "dns error" {
            return (
                "DNS lookup failed on the desktop. Check its network or DNS settings",
                true,
            );
        }
        if detail.contains("invalid peer certificate") {
            return (
                "TLS certificate verification failed. Check the desktop clock and network settings",
                false,
            );
        }
        source = cause.source();
    }
    (
        "Could not establish a connection to the provider from the desktop",
        true,
    )
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Message {
    pub role: String,
    pub content: String,
}

/// API-key Chat Completions transport shared by compatible providers.
/// OAuth, Bedrock, Responses, Anthropic and Gemini need their own authenticated adapters.
pub async fn chat(
    endpoint: &str,
    secret: &str,
    model: &str,
    messages: &[Message],
    output: mpsc::Sender<String>,
    cancel: CancellationToken,
) -> Result<String> {
    let (send, mut receive) = mpsc::channel(64);
    let relay = tokio::spawn(async move {
        while let Some(text) = receive.recv().await {
            let _ = output.send(text).await;
        }
    });
    let result = completion(
        endpoint,
        secret,
        json!({"model":model,"messages":messages}),
        send,
        cancel,
    )
    .await;
    let _ = relay.await;
    result.map(|result| result.text)
}

#[derive(Default, Clone)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}
pub struct Completion {
    pub text: String,
    pub reasoning: String,
    pub native: Value,
    pub calls: Vec<ToolCall>,
    pub usage: Value,
    pub finish: String,
}
#[derive(Debug)]
pub enum Delta {
    Text(String),
    Reasoning(String),
}
pub async fn completion(
    endpoint: &str,
    secret: &str,
    request: Value,
    output: mpsc::Sender<String>,
    cancel: CancellationToken,
) -> Result<Completion> {
    let (send, mut receive) = mpsc::channel(64);
    let relay = tokio::spawn(async move {
        while let Some(delta) = receive.recv().await {
            if let Delta::Text(text) = delta {
                let _ = output.send(text).await;
            }
        }
    });
    let result = completion_events(endpoint, secret, request, send, cancel).await;
    let _ = relay.await;
    result
}

pub async fn completion_events(
    endpoint: &str,
    secret: &str,
    mut request: Value,
    output: mpsc::Sender<Delta>,
    cancel: CancellationToken,
) -> Result<Completion> {
    let mut url = Url::parse(endpoint)?;
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "::1"))),
        "provider URL must use HTTPS (except local inference)"
    );
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "credentials must not appear in provider URLs"
    );
    ensure!(
        url.query().is_none() && url.fragment().is_none(),
        "provider URL cannot contain query parameters or fragments"
    );
    let gateway = request
        .as_object_mut()
        .context("invalid request")?
        .remove("cryzo_gateway")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let protocol = request
        .as_object_mut()
        .context("invalid request")?
        .remove("cryzo_protocol")
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "chat-completions".into());
    let headers = request
        .as_object_mut()
        .context("invalid request")?
        .remove("cryzo_headers");
    let (path, mut request) = crate::wire::prepare(&protocol, request)?;
    if protocol == "chat-completions"
        && let Some(messages) = request["messages"].as_array_mut()
    {
        for message in messages {
            if let Some(details) = message
                .pointer("/cryzo_native/chat-completions")
                .and_then(Value::as_array)
                .filter(|v| !v.is_empty())
            {
                message["reasoning_details"] = json!(details);
            }
            message
                .as_object_mut()
                .context("invalid message")?
                .remove("cryzo_native");
        }
    }
    url.set_path(&format!("{}/{path}", url.path().trim_end_matches('/')));
    if protocol == "generate-content" {
        url.set_query(Some("alt=sse"));
    }
    let client = CLIENT
        .get_or_try_init(|| async {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(20))
                .timeout(Duration::from_secs(600))
                .build()
        })
        .await?;
    let mut builder = client.post(url);
    builder = match protocol.as_str() {
        "messages" => builder
            .header("x-api-key", secret)
            .header("anthropic-version", "2023-06-01"),
        "generate-content" => builder.header("x-goog-api-key", secret),
        _ => builder.bearer_auth(secret),
    };
    for (name, value) in headers
        .as_ref()
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if let Some(value) = value.as_str() {
            builder = builder.header(name, value);
        }
    }
    let request = builder
        .json(&request)
        .build()
        .map_err(|_| anyhow::anyhow!("Invalid provider request. Check your provider settings."))?;
    let response = send_request(client, request, &cancel).await?;
    // Do not include arbitrary provider bodies: some services echo credentials in diagnostics.
    if !response.status().is_success() {
        let status = response.status();
        let retry = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        if gateway {
            let data = response.json::<Value>().await.unwrap_or(Value::Null);
            if let Some(message) = data["error"].as_str().and_then(gateway_refusal) {
                // "One generation at a time" can be the gateway still letting go of the step that broke.
                if status.is_server_error()
                    || message == "one generation at a time"
                    || message == "free service busy; retry shortly"
                {
                    return Err(broken(message));
                }
                bail!("{message}")
            }
        }
        let message = format!(
            "provider returned HTTP {}{}",
            status,
            retry
                .map(|v| format!("; retry after {v} seconds"))
                .unwrap_or_default()
        );
        if status.is_server_error() {
            return Err(broken(message));
        }
        bail!("{message}");
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    // ChatGPT sign-in streams arrive without a content type; reject only a different declared format.
    if !content_type.is_empty() && !content_type.starts_with("text/event-stream") {
        let status = response.status();
        // Name only the provider's error code or the content type, never the body.
        let code = response.json::<Value>().await.ok().and_then(|data| {
            data.pointer("/error/code")
                .or(data.pointer("/error/type"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        bail!(
            "provider did not return an event stream (HTTP {}, {})",
            status.as_u16(),
            code.unwrap_or(content_type)
        );
    }
    let mut stream = response.bytes_stream();
    let mut decoder = Sse::default();
    let mut wire = crate::wire::Decoder::default();
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut finished = false;
    let mut calls = std::collections::BTreeMap::<u64, ToolCall>::new();
    let mut usage = json!({});
    let mut finish = "stop".to_owned();
    // A stream can stall mid-step with the connection still open, sometimes still sending keep-alive
    // comments, and the step then showed as working for minutes with nothing happening. Time since
    // the last event, not the last byte, decides that the model stopped responding.
    let mut last_event = tokio::time::Instant::now();
    loop {
        let next = tokio::select! {
            _ = cancel.cancelled() => bail!("generation interrupted"),
            next = tokio::time::timeout_at(last_event + STALL, stream.next()) => next.map_err(|_| {
                broken(format!(
                    "the model stopped responding for {} seconds, so this step was stopped; try again",
                    STALL.as_secs()
                ))
            })?,
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|_| {
            broken("The connection dropped while the model was answering. Try again.")
        })?;
        let events = decoder.push(&chunk)?;
        if !events.is_empty() {
            last_event = tokio::time::Instant::now();
        }
        for data in events {
            if data == "[DONE]" {
                finished = true;
                continue;
            }
            let value = wire.event(
                &protocol,
                serde_json::from_str(&data).context("invalid provider event")?,
            )?;
            if value["usage"].is_object() {
                usage = value["usage"].clone();
            }
            ensure!(
                value.get("error").is_none(),
                "{}",
                crate::wire::provider_error(&value)
            );
            if let Some(delta) = value
                .pointer("/choices/0/delta/reasoning_content")
                .or_else(|| value.pointer("/choices/0/delta/reasoning"))
                .and_then(Value::as_str)
            {
                reasoning.push_str(delta);
                ensure!(
                    reasoning.len() <= 4_000_000,
                    "provider reasoning is too large"
                );
                tokio::select! { _ = cancel.cancelled() => bail!("generation interrupted"), _ = output.send(Delta::Reasoning(delta.to_owned())) => {} }
            }
            if let Some(delta) = value
                .pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
            {
                text.push_str(delta);
                ensure!(text.len() <= 4_000_000, "provider text is too large");
                tokio::select! { _ = cancel.cancelled() => bail!("generation interrupted"), _ = output.send(Delta::Text(delta.to_owned())) => {} }
            }
            if let Some(deltas) = value
                .pointer("/choices/0/delta/tool_calls")
                .and_then(Value::as_array)
            {
                for delta in deltas {
                    let index = delta["index"].as_u64().context("tool call index missing")?;
                    ensure!(index < 64, "too many tool calls");
                    let call = calls.entry(index).or_default();
                    if let Some(id) = delta["id"].as_str() {
                        call.id.push_str(id);
                    }
                    if let Some(name) = delta.pointer("/function/name").and_then(Value::as_str) {
                        call.name.push_str(name);
                    }
                    if let Some(args) = delta.pointer("/function/arguments").and_then(Value::as_str)
                    {
                        call.arguments.push_str(args);
                    }
                    ensure!(
                        call.arguments.len() <= 4_000_000
                            && call.name.len() <= 256
                            && call.id.len() <= 256,
                        "tool call exceeds limits"
                    );
                }
            }
            if value
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
                .is_some()
            {
                finished = true;
                finish = value
                    .pointer("/choices/0/finish_reason")
                    .and_then(Value::as_str)
                    .unwrap()
                    .to_owned();
            }
        }
    }
    if !finished {
        return Err(broken(
            "The model's answer was cut off before it finished. Try again.",
        ));
    }
    let calls = calls.into_values().collect::<Vec<_>>();
    ensure!(
        calls
            .iter()
            .all(|call| !call.id.is_empty() && !call.name.is_empty()),
        "provider returned an incomplete tool call"
    );
    Ok(Completion {
        text: wire.final_text(text),
        reasoning,
        native: wire.native(&protocol),
        calls,
        usage,
        finish,
    })
}

/// Byte framing preserves Unicode when a codepoint is split between network chunks.
#[derive(Default)]
pub struct Sse {
    pending: Vec<u8>,
    data: Vec<String>,
}

impl Sse {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<String>> {
        self.pending.extend_from_slice(bytes);
        ensure!(
            self.pending.len() <= 8_000_000,
            "provider event exceeds size limit"
        );
        let mut result = Vec::new();
        while let Some(end) = self.pending.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.pending.drain(..=end).collect();
            let line = std::str::from_utf8(&line)?.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    result.push(self.data.join("\n"));
                    self.data.clear();
                }
                continue;
            }
            if let Some(data) = line.strip_prefix("data:") {
                self.data
                    .push(data.strip_prefix(' ').unwrap_or(data).to_owned());
            }
        }
        Ok(result)
    }
}

/// The Cryzo gateway's refusals that are safe to show, with the ones that need a next step
/// reworded. Anything else stays a bare HTTP status.
fn gateway_refusal(message: &str) -> Option<String> {
    // The gateway sends this as a 429 with a short Retry-After, but waiting won't help until the
    // month turns over, so say what will.
    const ELSEWHERE: &str = "To keep going now, pick another model, such as your ChatGPT or Claude plan or an API key, or get a Cryzo plan in Settings → Providers.";
    if message.starts_with("monthly free limit reached") {
        return Some(format!(
            "You've used this month's 25 Cryzo Free messages. They reset on the 1st (UTC). {ELSEWHERE}"
        ));
    }
    if message.starts_with("daily limit reached") {
        return Some(format!(
            "You've used today's 5 Cryzo Free messages. More arrive in {}. {ELSEWHERE}",
            until_midnight(
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs()
            )
        ));
    }
    if message.starts_with("You're out of Cryzo credits") {
        return Some("You're out of Cryzo credits. Add more or upgrade in Plan & billing, or pick a free model to keep going.".to_owned());
    }
    if message.starts_with("paid models need a Cryzo plan") {
        return Some("Claude, GPT, Gemini and Kimi come with any Cryzo plan, from $20 a month. Pick a free model to keep going, or choose a plan in Settings → Plan & billing.".to_owned());
    }
    // The engine trims each request to fit, so these mean a single message or tool result is too big.
    if message == "invalid messages" || message == "invalid body size" {
        return Some("This conversation is too long to send to this model in one request. Start a new conversation to keep going.".to_owned());
    }
    if message.starts_with("free message step limit reached") {
        return Some("This message has used Cryzo Free's 80 steps. Send a new message to keep going; it counts as one of your free messages.".to_owned());
    }
    [
        "one generation at a time",
        "free service busy; retry shortly",
        "duplicate step",
        "Sign in to Cryzo Free",
        "This free model is temporarily unavailable",
        "Free inference is not configured",
        "NVIDIA is busy; retry shortly",
        "Could not connect to NVIDIA",
        "NVIDIA inference failed",
        "Cryzo Free is temporarily unavailable",
        "This model is paused until next month. Pick another model to keep going.",
        "This model isn't available on Cryzo yet. Pick another model.",
        "Qwen is currently unavailable. Pick DeepSeek or another model to keep going.",
    ]
    .contains(&message)
    .then(|| message.to_owned())
}

/// The wait until the free messages reset, at 00:00 UTC, in words that need no time zone.
fn until_midnight(now: u64) -> String {
    match (86_400 - now % 86_400).div_ceil(3_600) {
        1 => "less than an hour".to_owned(),
        hours => format!("about {hours} hours"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    struct Resolver {
        attempts: AtomicUsize,
        failures: usize,
        address: std::net::SocketAddr,
    }

    impl reqwest::dns::Resolve for Resolver {
        fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let failed = self.attempts.fetch_add(1, Ordering::SeqCst) < self.failures;
            let address = self.address;
            Box::pin(async move {
                if failed {
                    return Err(std::io::Error::other("private resolver detail").into());
                }
                Ok(Box::new(std::iter::once(address)) as reqwest::dns::Addrs)
            })
        }
    }

    fn fixture(
        address: std::net::SocketAddr,
        failures: usize,
    ) -> (Arc<Resolver>, reqwest::Client, reqwest::Request) {
        let resolver = Arc::new(Resolver {
            address,
            failures,
            attempts: AtomicUsize::new(0),
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .dns_resolver(resolver.clone())
            .build()
            .unwrap();
        let request = client
            .post("http://fixture.invalid/responses")
            .bearer_auth("fixture-secret")
            .json(&json!({"model":"test"}))
            .build()
            .unwrap();
        (resolver, client, request)
    }

    #[tokio::test(start_paused = true)]
    async fn transient_connection_failure_recovers_with_the_original_post() {
        use axum::{Json, Router, http::HeaderMap, routing::post};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (resolver, client, request) = fixture(listener.local_addr().unwrap(), 4);
        let app = Router::new().route(
            "/responses",
            post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer fixture-secret");
                assert_eq!(body["model"], "test");
                "ok"
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let response = send_request(&client, request, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "ok");
        assert_eq!(resolver.attempts.load(Ordering::SeqCst), 5);
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn connection_failures_are_bounded_and_redacted() {
        let (resolver, client, request) = fixture("127.0.0.1:1".parse().unwrap(), usize::MAX);
        let error = send_request(&client, request, &CancellationToken::new())
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(resolver.attempts.load(Ordering::SeqCst), 6);
        assert!(error.contains("DNS lookup failed"), "{error}");
        assert!(error.contains("attempts: 6"));
        assert!(!error.contains("fixture") && !error.contains("private"));
    }

    #[tokio::test(start_paused = true)]
    async fn stop_interrupts_the_retry_delay() {
        let (resolver, client, request) = fixture("127.0.0.1:1".parse().unwrap(), usize::MAX);
        let cancel = CancellationToken::new();
        let (result, ()) = tokio::join!(send_request(&client, request, &cancel), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cancel.cancel();
        });
        assert_eq!(result.unwrap_err().to_string(), "generation interrupted");
        assert_eq!(resolver.attempts.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_post_received_before_disconnect_is_never_replayed() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (resolver, client, request) = fixture(listener.local_addr().unwrap(), 0);
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut start = [0; 4];
            socket.read_exact(&mut start).await.unwrap();
            assert_eq!(&start, b"POST");
        });
        let error = send_request(&client, request, &CancellationToken::new())
            .await
            .unwrap_err();
        server.await.unwrap();
        assert!(error.to_string().contains("before a response"));
        assert_eq!(resolver.attempts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn the_monthly_free_limit_says_what_to_do_instead_of_http_429() {
        let message =
            gateway_refusal("monthly free limit reached; resets on the 1st (UTC)").unwrap();
        assert!(message.contains("reset on the 1st") && message.contains("pick another model"));
        let daily = gateway_refusal("daily limit reached; resets at 00:00 UTC").unwrap();
        assert!(daily.contains("today's 5 Cryzo Free messages"));
        assert!(!daily.contains("UTC"), "{daily}");
        // 18:58 UTC, 23:30 UTC and midnight itself.
        assert_eq!(until_midnight(18 * 3_600 + 58 * 60), "about 6 hours");
        assert_eq!(until_midnight(23 * 3_600 + 1_800), "less than an hour");
        assert_eq!(until_midnight(0), "about 24 hours");
        let steps =
            gateway_refusal("free message step limit reached; send a new message to continue")
                .unwrap();
        assert!(steps.contains("Send a new message"));
        assert_eq!(
            gateway_refusal("one generation at a time").as_deref(),
            Some("one generation at a time")
        );
        assert_eq!(gateway_refusal("some provider body with a key"), None);
    }
}
