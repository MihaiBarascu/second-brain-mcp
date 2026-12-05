/**
 * Consent screen and browser binding for the OAuth /authorize flow.
 *
 * Dynamic client registration is open, so anyone can register a client with their own
 * redirect URI. Without this step a crafted /authorize link would send the owner straight
 * to Google and hand the resulting token to that redirect URI. Here the owner must:
 *   1. see who is asking and where the token goes, then press Approve (CSRF-protected form);
 *   2. come back from Google in the same browser that pressed Approve (state bound by cookie).
 *
 * Only type imports from the OAuth provider, so these helpers also run under plain Node tests.
 */
import type { AuthRequest, ClientInfo } from '@cloudflare/workers-oauth-provider'

/** The KV operations this module needs (a subset of KVNamespace). */
export type FlowKV = {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

export const FLOW_TTL_SECONDS = 600
export const CSRF_COOKIE = '__Host-consent_csrf'
export const STATE_COOKIE = '__Host-oauth_state'

type PendingConsent = { request: AuthRequest; csrf: string }

// ------------------------------------------------------------------ small helpers

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Compares two strings without returning early on the first differing character. */
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

export function getCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const i = part.indexOf('=')
    if (i !== -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return null
}

function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`
}

function clearCookie(name: string): string {
  return setCookie(name, '', 0)
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(null, { status: 302, headers })
}

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
}

// ------------------------------------------------------------------ consent page

export function renderConsentPage(opts: {
  client: ClientInfo
  request: AuthRequest
  consentId: string
  csrf: string
  serverName: string
}): string {
  const { client, request, consentId, csrf, serverName } = opts
  const name = escapeHtml(client.clientName || 'An unnamed application')
  let host = ''
  try {
    host = new URL(request.redirectUri).host
  } catch {
    host = request.redirectUri
  }
  const clientUri = client.clientUri
    ? `<div class="row"><span>Website</span><code>${escapeHtml(client.clientUri)}</code></div>`
    : ''
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Authorize ${name}</title>
<style>
  :root { color-scheme: light dark; --bg:#f4f5f7; --card:#fff; --fg:#16181d; --muted:#5d6472; --line:#e3e6eb;
    --accent:#2f5bea; --accent-fg:#fff; --warn-bg:#fff6e5; --warn-line:#f0c36d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1115; --card:#181b21; --fg:#eceef2; --muted:#9aa1ad;
    --line:#2a2f38; --accent:#5b7cff; --warn-bg:#2a2214; --warn-line:#8a6a2a; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px; background:var(--bg); color:var(--fg);
    font:15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width:100%; max-width:480px; background:var(--card); border:1px solid var(--line); border-radius:16px;
    padding:28px; box-shadow:0 8px 30px rgba(0,0,0,.08); }
  h1 { font-size:20px; line-height:1.3; margin:0 0 6px; }
  p { margin:0 0 16px; color:var(--muted); }
  .target { border:1px solid var(--warn-line); background:var(--warn-bg); border-radius:12px; padding:14px 16px; margin:0 0 18px; }
  .target strong { display:block; font-size:13px; margin-bottom:4px; }
  .target .host { font-size:18px; font-weight:650; word-break:break-all; }
  .target code { display:block; margin-top:4px; font-size:13px; word-break:break-all; color:var(--muted); }
  .row { display:flex; gap:12px; justify-content:space-between; padding:8px 0; border-top:1px solid var(--line); font-size:14px; }
  .row span { color:var(--muted); flex:none; }
  .row code { text-align:right; word-break:break-all; }
  ul { margin:6px 0 18px; padding-left:20px; }
  li { margin:2px 0; }
  .actions { display:flex; gap:10px; margin-top:22px; }
  button { flex:1; font:inherit; font-weight:600; padding:11px 16px; border-radius:10px; cursor:pointer; border:1px solid var(--line);
    background:transparent; color:var(--fg); }
  button.approve { background:var(--accent); border-color:var(--accent); color:var(--accent-fg); }
  button:focus-visible { outline:3px solid var(--accent); outline-offset:2px; }
  .note { font-size:13px; margin:16px 0 0; }
</style>
</head>
<body>
<main>
  <h1>${name} wants access to ${escapeHtml(serverName)}</h1>
  <p>If you approve, you will sign in with Google and this application will be able to:</p>
  <ul>
    <li>read every note in your vault (<code>mcp:read</code>)</li>
    <li>create and change notes in your vault (<code>mcp:write</code>)</li>
  </ul>
  <div class="target">
    <strong>The access token will be sent to</strong>
    <div class="host">${escapeHtml(host)}</div>
    <code>${escapeHtml(request.redirectUri)}</code>
  </div>
  <div class="row"><span>Client ID</span><code>${escapeHtml(client.clientId)}</code></div>
  ${clientUri}
  <form method="post" action="/authorize">
    <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
    <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
    <div class="actions">
      <button type="submit" name="action" value="deny">Deny</button>
      <button type="submit" name="action" value="approve" class="approve">Approve</button>
    </div>
  </form>
  <p class="note">Approve only if you started connecting this application yourself just now and you recognise the address above.</p>
</main>
</body>
</html>`
}

/** GET /authorize, after the request was parsed and the client looked up. */
export async function showConsent(
  kv: FlowKV,
  request: AuthRequest,
  client: ClientInfo,
  serverName: string
): Promise<Response> {
  const consentId = randomToken()
  const csrf = randomToken()
  const pending: PendingConsent = { request, csrf }
  await kv.put(`consent:${consentId}`, JSON.stringify(pending), { expirationTtl: FLOW_TTL_SECONDS })
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  })
  headers.append('Set-Cookie', setCookie(CSRF_COOKIE, csrf, FLOW_TTL_SECONDS))
  return new Response(renderConsentPage({ client, request, consentId, csrf, serverName }), { status: 200, headers })
}

/**
 * POST /authorize (the consent form). On Approve, stores the request under a fresh Google
 * `state`, binds that state to this browser with a cookie and redirects to `googleUrl(state)`.
 */
export async function submitConsent(
  httpRequest: Request,
  kv: FlowKV,
  googleUrl: (state: string) => string
): Promise<Response> {
  let form: FormData
  try {
    form = await httpRequest.formData()
  } catch {
    return text('Invalid form', 400)
  }
  const consentId = form.get('consent_id')
  const csrf = form.get('csrf')
  const action = form.get('action')
  if (typeof consentId !== 'string' || typeof csrf !== 'string' || !consentId || !csrf) {
    return text('Missing consent fields', 400)
  }
  const cookie = getCookie(httpRequest, CSRF_COOKIE)
  if (!cookie || !safeEqual(cookie, csrf)) return text('Invalid CSRF token', 403)

  const stored = await kv.get(`consent:${consentId}`)
  if (!stored) return text('Consent request expired, start the connection again', 400)
  const pending = JSON.parse(stored) as PendingConsent
  if (!safeEqual(pending.csrf, csrf)) return text('Invalid CSRF token', 403)
  await kv.delete(`consent:${consentId}`)

  const clearCsrf = clearCookie(CSRF_COOKIE)
  if (action === 'deny') {
    const target = new URL(pending.request.redirectUri)
    target.searchParams.set('error', 'access_denied')
    if (pending.request.state) target.searchParams.set('state', pending.request.state)
    return redirect(target.toString(), [clearCsrf])
  }
  if (action !== 'approve') return text('Unknown action', 400)

  const state = randomToken()
  await kv.put(`state:${state}`, JSON.stringify(pending.request), { expirationTtl: FLOW_TTL_SECONDS })
  return redirect(googleUrl(state), [clearCsrf, setCookie(STATE_COOKIE, state, FLOW_TTL_SECONDS)])
}

/**
 * Google callback: the `state` must match the cookie set by this browser on Approve.
 * Returns the stored authorization request (deleted from KV, so it is one-time) or an error response.
 */
export async function takeBoundState(httpRequest: Request, kv: FlowKV, state: string): Promise<AuthRequest | Response> {
  const cookie = getCookie(httpRequest, STATE_COOKIE)
  if (!cookie || !safeEqual(cookie, state)) {
    return text('This sign-in was not started in this browser. Start the connection again.', 400)
  }
  const stored = await kv.get(`state:${state}`)
  if (!stored) return text('Invalid or expired OAuth state', 400)
  await kv.delete(`state:${state}`)
  return JSON.parse(stored) as AuthRequest
}

/** Final redirect back to the MCP client; clears the flow cookies. */
export function finishRedirect(location: string): Response {
  return redirect(location, [clearCookie(STATE_COOKIE), clearCookie(CSRF_COOKIE)])
}
