# Sets the owner's DeepSeek API key on both Convex deployments from one hidden prompt, so Cryzo Free's
# default model (DeepSeek V4.1 Flash) is billed to that DeepSeek account directly. The key is never echoed,
# logged or written to disk.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$secure = Read-Host -Prompt 'DeepSeek API key (sk-..., hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$key = try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
if (-not $key) { throw 'No key entered.' }

# A one-token request checks the key and the account's balance before anything is saved.
$body = '{"model":"deepseek-flash","messages":[{"role":"user","content":"hi"}],"max_tokens":1}'
$status = try {
    (Invoke-WebRequest 'https://api.deepseek.com/chat/completions' -Method Post -UseBasicParsing `
        -Headers @{ Authorization = "Bearer $key" } -ContentType 'application/json' -Body $body).StatusCode
} catch { [int]$_.Exception.Response.StatusCode }
if ($status -eq 401) { throw 'DeepSeek rejected this key (HTTP 401). Copy it again from platform.deepseek.com/api_keys and run again.' }
if ($status -eq 402) { throw 'DeepSeek accepted the key, but the account has no balance (HTTP 402). Top up at platform.deepseek.com/top_up and run again.' }
if ($status -ne 200) { throw "DeepSeek answered HTTP $status. Try again in a minute." }
Write-Host 'DeepSeek accepted the key.'

bunx convex env set DEEPSEEK_API_KEY $key
bunx convex env set --prod DEEPSEEK_API_KEY $key
Write-Host 'Saved on the dev and prod gateways. Cryzo Free now bills DeepSeek V4.1 Flash to your DeepSeek account.'
