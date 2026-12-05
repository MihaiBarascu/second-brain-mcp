// Run with: npm test (Node 22.6+ strips the TypeScript types).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CSRF_COOKIE,
  STATE_COOKIE,
  escapeHtml,
  finishRedirect,
  safeEqual,
  showConsent,
  submitConsent,
  takeBoundState,
  type FlowKV,
} from '../src/consent.ts'

function memoryKV(): FlowKV & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    async get(k) {
      return data.get(k) ?? null
    },
    async put(k, v) {
      data.set(k, v)
    },
    async delete(k) {
      data.delete(k)
    },
  }
}

const evilRedirect = 'https://evil.example/cb?x="><script>alert(1)</script>'
const authRequest = {
  responseType: 'code',
  clientId: 'client-123',
  redirectUri: evilRedirect,
  scope: ['mcp:read'],
  state: 'client-state',
  codeChallenge: 'abc',
  codeChallengeMethod: 'S256',
} as any
const client = { clientId: 'client-123', clientName: '<b>Evil</b> App', redirectUris: [evilRedirect] } as any
const googleUrl = (state: string) => `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`

function cookieValue(res: Response, name: string): string | undefined {
  for (const c of res.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(';')[0]
}

async function openConsent(kv: FlowKV) {
  const res = await showConsent(kv, authRequest, client, 'the vault')
  const html = await res.text()
  const consentId = html.match(/name="consent_id" value="([^"]+)"/)![1]
  const csrf = html.match(/name="csrf" value="([^"]+)"/)![1]
  return { res, html, consentId, csrf }
}

function post(fields: Record<string, string>, cookie?: string): Request {
  return new Request('https://mcp.example/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams(fields),
  })
}

test('helpers', () => {
  assert.equal(escapeHtml(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;')
  assert.ok(safeEqual('abc', 'abc'))
  assert.ok(!safeEqual('abc', 'abd'))
  assert.ok(!safeEqual('abc', 'abcd'))
})

test('consent page shows the redirect URI escaped and sets a __Host- CSRF cookie', async () => {
  const kv = memoryKV()
  const { res, html, consentId, csrf } = await openConsent(kv)
  assert.equal(res.status, 200)
  assert.ok(html.includes(escapeHtml(evilRedirect)))
  assert.ok(!html.includes('<script>'))
  assert.ok(html.includes('&lt;b&gt;Evil&lt;/b&gt; App'))
  assert.ok(html.includes('evil.example'))
  assert.match(res.headers.get('Content-Security-Policy')!, /frame-ancestors 'none'/)
  const setCookie = res.headers.getSetCookie()[0]
  assert.match(setCookie, /^__Host-consent_csrf=.+; Max-Age=600; Path=\/; Secure; HttpOnly; SameSite=Lax$/)
  assert.equal(cookieValue(res, CSRF_COOKIE), csrf)
  assert.ok(kv.data.has(`consent:${consentId}`))
})

test('POST without CSRF cookie is rejected and does not go to Google', async () => {
  const kv = memoryKV()
  const { consentId, csrf } = await openConsent(kv)
  const res = await submitConsent(post({ consent_id: consentId, csrf, action: 'approve' }), kv, googleUrl)
  assert.equal(res.status, 403)
  assert.equal(res.headers.get('Location'), null)
})

test('POST with wrong CSRF is rejected', async () => {
  const kv = memoryKV()
  const { consentId, csrf } = await openConsent(kv)
  const res = await submitConsent(
    post({ consent_id: consentId, csrf: 'attacker', action: 'approve' }, `${CSRF_COOKIE}=attacker`),
    kv,
    googleUrl
  )
  assert.equal(res.status, 403)
  // Cookie matches the field but not the token stored with this consent id.
  const res2 = await submitConsent(post({ consent_id: consentId, csrf: 'x', action: 'approve' }), kv, googleUrl)
  assert.equal(res2.status, 403)
  const res3 = await submitConsent(post({ consent_id: consentId, action: 'approve' }, `${CSRF_COOKIE}=${csrf}`), kv, googleUrl)
  assert.equal(res3.status, 400)
})

test('Deny redirects to the client with access_denied and its state', async () => {
  const kv = memoryKV()
  const { consentId, csrf } = await openConsent(kv)
  const res = await submitConsent(post({ consent_id: consentId, csrf, action: 'deny' }, `${CSRF_COOKIE}=${csrf}`), kv, googleUrl)
  assert.equal(res.status, 302)
  const loc = new URL(res.headers.get('Location')!)
  assert.equal(loc.origin, 'https://evil.example')
  assert.equal(loc.searchParams.get('error'), 'access_denied')
  assert.equal(loc.searchParams.get('state'), 'client-state')
  assert.equal(kv.data.size, 0)
})

test('happy path: Approve -> Google with a browser-bound state -> callback returns the request once', async () => {
  const kv = memoryKV()
  const { consentId, csrf } = await openConsent(kv)
  const res = await submitConsent(post({ consent_id: consentId, csrf, action: 'approve' }, `${CSRF_COOKIE}=${csrf}`), kv, googleUrl)
  assert.equal(res.status, 302)
  const loc = new URL(res.headers.get('Location')!)
  assert.equal(loc.host, 'accounts.google.com')
  const state = loc.searchParams.get('state')!
  assert.equal(cookieValue(res, STATE_COOKIE), state)
  assert.equal(cookieValue(res, CSRF_COOKIE), '')
  assert.ok(!kv.data.has(`consent:${consentId}`), 'consent entry is one-time')

  // Replaying the consent form fails.
  const replay = await submitConsent(post({ consent_id: consentId, csrf, action: 'approve' }, `${CSRF_COOKIE}=${csrf}`), kv, googleUrl)
  assert.equal(replay.status, 400)

  const cb = (cookie?: string) =>
    new Request(`https://mcp.example/oauth/google/callback?code=c&state=${state}`, cookie ? { headers: { Cookie: cookie } } : {})

  // Missing or mismatched binding cookie: 400, and the entry stays for the real browser.
  for (const bad of [undefined, `${STATE_COOKIE}=other`]) {
    const r = await takeBoundState(cb(bad), kv, state)
    assert.ok(r instanceof Response)
    assert.equal(r.status, 400)
  }
  const ok = await takeBoundState(cb(`a=b; ${STATE_COOKIE}=${state}`), kv, state)
  assert.ok(!(ok instanceof Response))
  assert.equal(ok.redirectUri, evilRedirect)
  const again = await takeBoundState(cb(`${STATE_COOKIE}=${state}`), kv, state)
  assert.ok(again instanceof Response && again.status === 400, 'state is one-time')

  const fin = finishRedirect('https://client.example/cb?code=1')
  assert.equal(fin.status, 302)
  assert.equal(cookieValue(fin, STATE_COOKIE), '')
})
