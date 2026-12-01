# Sets the gateway's provider secrets on the Convex deployment from hidden prompts.
# Values are never echoed, logged or written to disk. Leave a prompt empty to skip that value.
param([switch]$Prod)
$ErrorActionPreference = 'Stop'
# -Prod writes to the Convex production deployment.
$target = @(if ($Prod) { '--prod' })
Set-Location $PSScriptRoot

function Read-Secret([string]$Prompt) {
    $secure = Read-Host -Prompt $Prompt -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

$openrouter = Read-Secret 'OpenRouter API key (sk-or-..., hidden)'
if ($openrouter) {
    # A one-token request with Cryzo Free's default model checks the key and the account's credit.
    $body = '{"model":"deepseek/deepseek-v4.1-flash-1017","messages":[{"role":"user","content":"hi"}],"max_tokens":1}'
    $status = try {
        (Invoke-WebRequest 'https://openrouter.ai/api/v1/chat/completions' -Method Post -UseBasicParsing `
            -Headers @{ Authorization = "Bearer $openrouter" } -ContentType 'application/json' -Body $body).StatusCode
    } catch { [int]$_.Exception.Response.StatusCode }
    if ($status -in 401, 403) { throw "OpenRouter rejected this key (HTTP $status). Create a new key at openrouter.ai/settings/keys and run again." }
    if ($status -eq 402) { throw "OpenRouter accepted the key, but the account has no credit (HTTP 402). Add credit at openrouter.ai/settings/credits and run again." }
    Write-Host "OpenRouter accepted the key (HTTP $status)."
    bunx convex env set @target OPENROUTER_API_KEY $openrouter
}

$clientId = (Read-Host 'Google OAuth client ID (ends in .apps.googleusercontent.com)').Trim()
if ($clientId) { bunx convex env set @target GOOGLE_CLIENT_ID $clientId }
$clientSecret = Read-Secret 'Google OAuth client secret (GOCSPX-..., hidden)'
if ($clientSecret) { bunx convex env set @target GOOGLE_CLIENT_SECRET $clientSecret }

$site = (bunx convex env get @target SITE_URL).Trim()
Write-Host "Gateway health: $((Invoke-RestMethod "$site/health") | ConvertTo-Json -Compress)"
