use anyhow::{Context, Result, ensure};

/// Secrets stay in Windows Credential Manager / macOS Keychain / Secret Service.
/// Windows Credential Manager caps a single UTF-16 credential blob at 2,560 bytes (1,280 chars),
/// which modern OAuth JWT grants routinely exceed. Longer values are transparently split across
/// numbered entries (`<provider>#0`, `<provider>#1`, ...) with a tiny manifest in `<provider>`.
pub struct Credentials;

const CHUNK_PREFIX: &str = "cryzo:chunks:";
const MAX_SINGLE_CHARS: usize = 900;
const MAX_CHUNKS: usize = 32;

fn split_chunks(secret: &str, max_chars: usize) -> Vec<&str> {
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut count = 0;
    for (idx, _) in secret.char_indices() {
        if count == max_chars {
            chunks.push(&secret[start..idx]);
            start = idx;
            count = 0;
        }
        count += 1;
    }
    if start < secret.len() {
        chunks.push(&secret[start..]);
    }
    chunks
}

fn chunk_count(manifest: &str) -> Option<usize> {
    manifest
        .strip_prefix(CHUNK_PREFIX)?
        .parse::<usize>()
        .ok()
        .filter(|&n| (1..=MAX_CHUNKS).contains(&n))
}

impl Credentials {
    fn entry(provider: &str) -> Result<keyring::Entry> {
        ensure!(
            !provider.is_empty() && provider.len() <= 200,
            "invalid provider ID"
        );
        keyring::Entry::new("me.cryzo.desktop", provider).context("open credential store")
    }

    fn delete_raw(provider: &str) -> Result<()> {
        match Self::entry(provider)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    fn cleanup_chunks(provider: &str, from: usize, previous: Option<usize>) {
        let end = previous.unwrap_or(0).max(from);
        for index in from..end {
            let _ = Self::delete_raw(&format!("{provider}#{index}"));
        }
    }

    pub fn set(provider: &str, secret: &str) -> Result<()> {
        ensure!(!secret.trim().is_empty(), "credential cannot be empty");
        ensure!(
            secret.len() <= 16_384 && !secret.contains(['\r', '\n']),
            "invalid credential format"
        );
        let previous = Self::entry(provider)
            .ok()
            .and_then(|entry| entry.get_password().ok())
            .and_then(|value| chunk_count(&value));
        if secret.chars().count() <= MAX_SINGLE_CHARS && !secret.starts_with(CHUNK_PREFIX) {
            Self::entry(provider)?
                .set_password(secret)
                .context("save credential")?;
            Self::cleanup_chunks(provider, 0, previous);
            return Ok(());
        }
        let chunks = split_chunks(secret, MAX_SINGLE_CHARS);
        ensure!(chunks.len() <= MAX_CHUNKS, "credential too large");
        for (index, chunk) in chunks.iter().enumerate() {
            Self::entry(&format!("{provider}#{index}"))?
                .set_password(chunk)
                .context("save credential")?;
        }
        Self::entry(provider)?
            .set_password(&format!("{CHUNK_PREFIX}{}", chunks.len()))
            .context("save credential")?;
        Self::cleanup_chunks(provider, chunks.len(), previous);
        Ok(())
    }

    pub fn get(provider: &str) -> Result<String> {
        let raw = Self::entry(provider)?
            .get_password()
            .context("read credential")?;
        let Some(count) = chunk_count(&raw) else {
            return Ok(raw);
        };
        let mut combined = String::new();
        for index in 0..count {
            let part = Self::entry(&format!("{provider}#{index}"))?
                .get_password()
                .context("read credential")?;
            combined.push_str(&part);
        }
        Ok(combined)
    }

    pub fn remove(provider: &str) -> Result<()> {
        let previous = Self::entry(provider)
            .ok()
            .and_then(|entry| entry.get_password().ok())
            .and_then(|value| chunk_count(&value));
        Self::delete_raw(provider)?;
        Self::cleanup_chunks(provider, 0, previous);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_long_unicode_and_ascii_secrets_within_windows_limit() {
        let long = "a".repeat(3_500);
        let parts = split_chunks(&long, MAX_SINGLE_CHARS);
        assert_eq!(parts.len(), 4);
        assert!(parts.iter().all(|p| p.chars().count() <= MAX_SINGLE_CHARS));
        assert_eq!(parts.concat(), long);

        let unicode = "🔑".repeat(1_000);
        let uparts = split_chunks(&unicode, MAX_SINGLE_CHARS);
        assert_eq!(uparts.len(), 2);
        assert_eq!(uparts.concat(), unicode);

        assert_eq!(chunk_count("cryzo:chunks:4"), Some(4));
        assert_eq!(chunk_count("cryzo:chunks:0"), None);
        assert_eq!(chunk_count("plain-token"), None);
    }

    #[test]
    fn round_trips_oversized_oauth_grant_in_os_credential_store() {
        let key = format!("cryzo-test-oauth-{}", uuid::Uuid::new_v4().simple());
        let big = format!(
            "{{\"access\":\"{}\",\"refresh\":\"{}\"}}",
            "x".repeat(1_800),
            "y".repeat(1_600)
        );
        Credentials::set(&key, &big).expect("save oversized grant");
        assert_eq!(Credentials::get(&key).expect("read oversized grant"), big);
        // Overwrite with a short value and confirm old chunks clean up cleanly.
        Credentials::set(&key, "short-secret").expect("overwrite with short secret");
        assert_eq!(
            Credentials::get(&key).expect("read short secret"),
            "short-secret"
        );
        assert!(Credentials::get(&format!("{key}#0")).is_err());
        Credentials::remove(&key).expect("remove test key");
        assert!(Credentials::get(&key).is_err());
    }
}
