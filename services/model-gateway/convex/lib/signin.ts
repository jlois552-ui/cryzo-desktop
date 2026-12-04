// Sign in with Cryzo: a small OAuth 2.0 authorization-code provider for published apps, like Sign
// in with ChatGPT for ChatGPT Sites. Each app is a client (its address is the client ID) whose
// secret Cryzo sets on publish. Apps only learn a visitor's name and email, under an ID that is
// different on every app, so two apps can't match up their users.

export const CODE_SECONDS = 300
export const TOKEN_SECONDS = 600

const encoder = new TextEncoder()

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")

export async function sha256(text: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

/** The visitor's ID on one app: stable there, unrelated to their ID on any other app. */
export async function subject(secret: string, slug: string, user: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`sub.${slug}.${user}`))))
}

/** Whether a PKCE verifier matches the S256 challenge from the authorization request. */
export async function pkceMatches(verifier: string, challenge: string) {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)))) === challenge
}

export type AuthorizeRequest = { slug: string; redirect: string; state: string; challenge?: string }

/** Reads an authorization request, or says what is wrong with it. The redirect is checked against the app's addresses separately. */
export function readAuthorize(params: URLSearchParams): AuthorizeRequest | string {
  const slug = params.get("client_id") ?? ""
  const redirect = params.get("redirect_uri") ?? ""
  if (!/^[a-z0-9-]{1,63}$/.test(slug)) return "This sign-in link is missing its app."
  if (params.get("response_type") !== "code") return "This app asked for a kind of sign-in Cryzo doesn't support."
  const url = URL.canParse(redirect) ? new URL(redirect) : undefined
  if (url?.protocol !== "https:") return "This app's sign-in link is broken."
  const challenge = params.get("code_challenge") ?? undefined
  if (challenge && (params.get("code_challenge_method") ?? "plain") !== "S256") return "This app asked for an unsafe kind of sign-in."
  if (challenge && !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return "This app's sign-in link is broken."
  return { slug, redirect, state: (params.get("state") ?? "").slice(0, 512), ...(challenge && { challenge }) }
}

/** Whether a redirect goes back to one of the app's own addresses. */
export function redirectAllowed(redirect: string, origins: string[]) {
  return URL.canParse(redirect) && origins.includes(new URL(redirect).origin)
}

/** The app's redirect with the code (or an error) and the state it sent. */
export function back(redirect: string, state: string, fields: Record<string, string>) {
  const url = new URL(redirect)
  for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, value)
  if (state) url.searchParams.set("state", state)
  return url.toString()
}

/** The page a visitor sees on Cryzo when an app asks them to sign in. */
export function authorizePage(host: string) {
  const app = JSON.stringify(host).replaceAll("<", "\\u003c")
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in with Cryzo</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:400px;margin:14vh auto;padding:0 24px;color:CanvasText;background:Canvas}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0 0 16px;color:color-mix(in srgb,CanvasText 70%,Canvas)}b{color:CanvasText;font-weight:600}button{display:block;width:100%;font:inherit;padding:11px 14px;border-radius:10px;margin:0 0 10px;cursor:pointer;border:1px solid color-mix(in srgb,CanvasText 20%,Canvas);background:Canvas;color:CanvasText}button.main{background:CanvasText;color:Canvas;border-color:CanvasText}button:disabled{opacity:.5;cursor:default}[hidden]{display:none!important}#status{min-height:24px}</style>
<h1>Sign in with Cryzo</h1><p><b id="app"></b> will get your name and email address.</p>
<p id="status" role="status">Checking sign-in…</p>
<button id="continue" class="main" hidden></button><button id="google" class="main" hidden>Continue with Google</button><button id="switch" hidden>Use another account</button><button id="cancel">Cancel</button>
<script>
const APP=${app};document.getElementById('app').textContent=APP;
const status=document.getElementById('status');
const params=new URLSearchParams(location.search);
const show=(id,on)=>document.getElementById(id).hidden=!on;
async function auth(path,body){const response=await fetch('/api/auth/'+path,{method:body?'POST':'GET',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});const data=await response.json().catch(()=>null);if(!response.ok)throw new Error(data?.message||'Sign-in failed. Try again.');return data}
async function finish(decision){for(const id of ['continue','google','switch','cancel'])document.getElementById(id).disabled=true;const response=await fetch('/apps/authorize'+location.search,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({decision})});const data=await response.json().catch(()=>({error:'Sign-in failed. Try again.'}));if(data.redirect)return location.assign(data.redirect);status.textContent=data.error;for(const id of ['continue','google','switch','cancel'])document.getElementById(id).disabled=false}
async function google(){const back=new URL(location.href);back.searchParams.set('go','1');const data=await auth('sign-in/social',{provider:'google',callbackURL:back.toString()});if(data.url)location.assign(data.url)}
document.getElementById('google').onclick=()=>google().catch(error=>status.textContent=error.message);
document.getElementById('continue').onclick=()=>finish('allow');
document.getElementById('cancel').onclick=()=>finish('deny');
document.getElementById('switch').onclick=()=>auth('sign-out',{}).then(google).catch(error=>status.textContent=error.message);
auth('get-session').then(session=>{
  // An app's "Continue with Google" button sends via=google: go straight to Google.
  if(!session?.user){if(params.get('via')==='google'){status.textContent='Opening Google…';return google().catch(error=>{status.textContent=error.message;show('google',true)})}status.textContent='Sign in to continue.';show('google',true);return}
  // Choosing Google on this page already said yes to this app, so coming back from Google finishes at once.
  if(params.get('go')==='1')return finish('allow');
  status.textContent='Signed in as '+session.user.email+'.';
  document.getElementById('continue').textContent='Continue as '+(session.user.name||session.user.email);
  show('continue',true);show('switch',true);
}).catch(error=>status.textContent=error.message);
</script></html>`
}
