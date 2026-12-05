/**
 * second-brain-mcp: an MCP server for an Obsidian vault stored in a GitHub repository.
 *
 * Cloudflare Worker + Hono + @hono/mcp (Streamable HTTP transport), protected by
 * OAuth 2.1 (@cloudflare/workers-oauth-provider) with Google sign-in.
 * The GitHub repository stays the source of truth: the Worker is a stateless gateway
 * that reads and writes notes through the GitHub REST API.
 */
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPTransport } from '@hono/mcp'
import { z } from 'zod'
import {
  AuthorizationError,
  OAuthProvider,
  type AuthRequest,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider'
import { finishRedirect, showConsent, submitConsent, takeBoundState } from './consent'

export type Env = {
  /** Fine-grained GitHub token with Contents: Read and write on the vault repository. */
  GITHUB_TOKEN: string
  /** Owner (user or organization) of the vault repository. */
  OWNER: string
  /** Name of the vault repository. */
  REPO: string
  /** Branch to read from and commit to. Defaults to "main". */
  BRANCH?: string
  /** Markdown file that add_to_inbox appends to. Its folder is the only one write_note may use by default. */
  INBOX_PATH?: string
  /** Comma-separated list of Google accounts allowed to sign in. */
  GOOGLE_ALLOWED_EMAILS: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  OAUTH_KV: KVNamespace
  OAUTH_PROVIDER: OAuthHelpers
}

const GH_API = 'https://api.github.com'
const MAX_SEARCH_LINES = 3
const DEFAULT_INBOX_PATH = '00-INBOX/Inbox.md'

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_CALLBACK_PATH = '/oauth/google/callback'

// Bindings are the same for every request served by this Worker; the MCP tool
// handlers read them from here.
let env: Env

function branch(): string {
  return env.BRANCH || 'main'
}

function inboxPath(): string {
  return env.INBOX_PATH || DEFAULT_INBOX_PATH
}

function inboxDir(): string {
  const path = inboxPath()
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : ''
}

// ---------------------------------------------------------------- GitHub helpers

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

function b64encode(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function b64decode(b64: string): string {
  const bin = atob(b64.replace(/\n/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

class GitHubError extends Error {
  constructor(
    public status: number,
    body: string
  ) {
    super(`GitHub API ${status}: ${body.slice(0, 300)}`)
  }
}

async function gh(url: string, init: RequestInit = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'second-brain-mcp',
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  if (!res.ok) throw new GitHubError(res.status, await res.text())
  return res
}

function contentsUrl(path: string): string {
  return `${GH_API}/repos/${env.OWNER}/${env.REPO}/contents/${encodePath(path)}`
}

async function listMarkdownPaths(): Promise<string[]> {
  const res = await gh(`${GH_API}/repos/${env.OWNER}/${env.REPO}/git/trees/${branch()}?recursive=1`)
  const data = (await res.json()) as { tree: { path: string; type: string }[] }
  return data.tree
    .filter((t) => t.type === 'blob' && t.path.endsWith('.md'))
    .map((t) => t.path)
    .sort()
}

async function getFile(path: string): Promise<{ text: string; sha: string } | null> {
  try {
    const res = await gh(`${contentsUrl(path)}?ref=${encodeURIComponent(branch())}`)
    const data = (await res.json()) as { content?: string; sha: string }
    if (data.content === undefined) throw new Error(`Not a file: ${path}`)
    return { text: b64decode(data.content), sha: data.sha }
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return null
    throw error
  }
}

async function readNote(path: string): Promise<string> {
  const file = await getFile(path)
  if (!file) throw new Error(`Note not found: ${path}`)
  return file.text
}

async function writeNote(path: string, content: string, message?: string, sha?: string): Promise<string> {
  if (sha === undefined) sha = (await getFile(path))?.sha
  const body: Record<string, unknown> = {
    message: message || `Update ${path} via MCP`,
    content: b64encode(content),
    branch: branch(),
  }
  if (sha) body.sha = sha
  const res = await gh(contentsUrl(path), { method: 'PUT', body: JSON.stringify(body) })
  const data = (await res.json()) as { commit?: { sha: string } }
  return `Wrote ${path} (commit ${data.commit?.sha ?? 'unknown'})`
}

async function addToInbox(text: string): Promise<string> {
  const path = inboxPath()
  const file = await getFile(path)
  const current = file?.text ?? '# Inbox\n'
  const bullet = `- [ ] ${new Date().toISOString().slice(0, 10)} ${text}`
  const next = `${current.replace(/\n*$/, '\n')}${bullet}\n`
  // Passing the sha makes GitHub reject the commit if the file changed meanwhile.
  return writeNote(path, next, `Inbox: ${text.slice(0, 60)}`, file?.sha ?? '')
}

// ------------------------------------------------------------------- MCP tools

const mcpServer = new McpServer({ name: 'second-brain-mcp', version: '0.1.0' })

mcpServer.registerTool(
  'list_notes',
  {
    description: 'List every Markdown (.md) note in the vault.',
    inputSchema: {},
  },
  async () => {
    const files = await listMarkdownPaths()
    return { content: [{ type: 'text', text: files.length ? files.join('\n') : '(no .md files)' }] }
  }
)

mcpServer.registerTool(
  'read_note',
  {
    description: 'Read the full content of a note. path is the path inside the repository, e.g. "Projects/Plan.md".',
    inputSchema: { path: z.string().describe('Path of the .md file in the repository') },
  },
  async ({ path }) => ({ content: [{ type: 'text', text: await readNote(path) }] })
)

mcpServer.registerTool(
  'search_notes',
  {
    description:
      'Case-insensitive text search across all notes. Returns matching files with the first matching lines.',
    inputSchema: { query: z.string().describe('Text to search for') },
  },
  async ({ query }) => {
    const q = query.toLowerCase()
    const results: string[] = []
    for (const path of await listMarkdownPaths()) {
      const text = await readNote(path).catch(() => '')
      const hits = text
        .split('\n')
        .map((line, i) => ({ line, i }))
        .filter((h) => h.line.toLowerCase().includes(q))
        .slice(0, MAX_SEARCH_LINES)
      if (hits.length) {
        results.push(
          `## ${path}` + hits.map((h) => `\n  L${h.i + 1}: ${h.line.trim().slice(0, 200)}`).join('')
        )
      }
    }
    return {
      content: [{ type: 'text', text: results.length ? results.join('\n') : `No note contains "${query}".` }],
    }
  }
)

mcpServer.registerTool(
  'add_to_inbox',
  {
    description: 'Append a line of text to the inbox note. Use this to capture new ideas.',
    inputSchema: { text: z.string().describe('Text to append to the inbox') },
  },
  async ({ text }) => {
    if (!text?.trim()) throw new Error('text is empty')
    return { content: [{ type: 'text', text: await addToInbox(text.trim()) }] }
  }
)

mcpServer.registerTool(
  'write_note',
  {
    description:
      'Create or replace a note in the vault (one commit on the configured branch). ' +
      'By default only paths inside the inbox folder are accepted.',
    inputSchema: {
      path: z.string().describe('Path of the note, e.g. "00-INBOX/New-idea.md"'),
      content: z.string().describe('Full Markdown content of the note'),
      message: z.string().optional().describe('Commit message (optional)'),
      allow_anywhere: z
        .boolean()
        .optional()
        .describe('false (default): inbox folder only. true: any path; use only when the user explicitly asked for it.'),
    },
  },
  async ({ path, content, message, allow_anywhere }) => {
    if (!path.endsWith('.md')) throw new Error('path must end in .md')
    if (path.split('/').some((part) => part === '..' || part === '')) throw new Error('invalid path')
    if (!allow_anywhere && !path.startsWith(inboxDir())) {
      return {
        content: [
          {
            type: 'text',
            text: `Refused: writing outside the inbox folder (${path}) needs allow_anywhere: true, which requires the user's explicit approval. Use add_to_inbox to capture an idea.`,
          },
        ],
        isError: true,
      }
    }
    return { content: [{ type: 'text', text: await writeNote(path, content, message) }] }
  }
)

// -------------------------------------------------------------------- MCP route

const app = new Hono<{ Bindings: Env }>()
const transport = new StreamableHTTPTransport()

app.use('/mcp', cors())
app.all('/mcp', async (c) => {
  // The OAuth provider in front of this route has already validated the access token.
  env = c.env
  if (!mcpServer.isConnected()) await mcpServer.connect(transport)
  return transport.handleRequest(c)
})

// ------------------------------------------------------------ OAuth with Google

function decodeJwtPayload(jwt: string): { email?: string; email_verified?: boolean; name?: string } | null {
  try {
    const payload = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(payload))
  } catch {
    return null
  }
}

function allowedEmails(e: Env): string[] {
  return (e.GOOGLE_ALLOWED_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

/** GET /authorize: validate the MCP client's request, then show the consent page. */
async function handleAuthorize(request: Request, e: Env): Promise<Response> {
  let oauthRequest: AuthRequest
  try {
    oauthRequest = await e.OAUTH_PROVIDER.parseAuthRequest(request)
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error
    if (!error.redirectUri) return new Response(error.description, { status: 400 })
    const redirect = new URL(error.redirectUri)
    redirect.searchParams.set('error', error.code)
    redirect.searchParams.set('error_description', error.description)
    if (error.state) redirect.searchParams.set('state', error.state)
    if (error.issuer) redirect.searchParams.set('iss', error.issuer)
    return Response.redirect(redirect.toString(), 302)
  }

  const client = await e.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId)
  if (!client) return new Response('Unknown OAuth client', { status: 400 })

  // Never go straight to Google: the owner first sees who is asking and where the token goes.
  return showConsent(e.OAUTH_KV, oauthRequest, client, 'your Second Brain vault')
}

/** POST /authorize: the consent form. Approve binds a Google `state` to this browser and redirects to Google. */
async function handleConsentSubmit(request: Request, e: Env): Promise<Response> {
  return submitConsent(request, e.OAUTH_KV, (state) => {
    const authUrl = new URL(GOOGLE_AUTH_URL)
    authUrl.searchParams.set('client_id', e.GOOGLE_CLIENT_ID)
    authUrl.searchParams.set('redirect_uri', new URL(GOOGLE_CALLBACK_PATH, request.url).toString())
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('scope', 'openid email')
    authUrl.searchParams.set('state', state)
    return authUrl.toString()
  })
}

/** Google callback: exchange the code, check the allowlist, finish the MCP client's authorization. */
async function handleGoogleCallback(request: Request, e: Env): Promise<Response> {
  const url = new URL(request.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  if (!code || !state) return new Response('Missing code or state', { status: 400 })

  // The state must belong to this browser (cookie set on Approve); the KV entry is one-time.
  const oauthRequest = await takeBoundState(request, e.OAUTH_KV, state)
  if (oauthRequest instanceof Response) return oauthRequest

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: e.GOOGLE_CLIENT_ID,
      client_secret: e.GOOGLE_CLIENT_SECRET,
      redirect_uri: new URL(GOOGLE_CALLBACK_PATH, request.url).toString(),
      grant_type: 'authorization_code',
    }),
  })
  const tokenData = (await tokenRes.json()) as { id_token?: string; error?: string }
  if (!tokenData.id_token) return new Response(`Google sign-in failed: ${tokenData.error ?? 'no id_token'}`, { status: 401 })

  // The ID token comes straight from Google's token endpoint over TLS, so its claims
  // can be read without verifying the signature (OpenID Connect Core, 3.1.3.7).
  const user = decodeJwtPayload(tokenData.id_token)
  const email = user?.email?.toLowerCase()
  if (!email || user?.email_verified === false) return new Response('Google account has no verified email', { status: 403 })
  if (!allowedEmails(e).includes(email)) {
    return new Response(`Access denied: ${email} is not allowed to use this server.`, { status: 403 })
  }

  // The allowlist is the access control, so every allowed user gets read and write scopes.
  const { redirectTo } = await e.OAUTH_PROVIDER.completeAuthorization({
    request: oauthRequest,
    userId: email,
    metadata: { email },
    scope: ['mcp:read', 'mcp:write'],
    props: { email, name: user?.name ?? '' },
  })
  return finishRedirect(redirectTo)
}

const defaultHandler = {
  async fetch(request: Request, e: Env): Promise<Response> {
    const url = new URL(request.url)
    try {
      if (url.pathname === '/') {
        return Response.json({ name: 'second-brain-mcp', mcp: '/mcp', auth: 'OAuth 2.1 (Google sign-in)' })
      }
      if (url.pathname === '/authorize') {
        if (request.method === 'POST') return await handleConsentSubmit(request, e)
        return await handleAuthorize(request, e)
      }
      if (url.pathname === GOOGLE_CALLBACK_PATH) return await handleGoogleCallback(request, e)
      return new Response('Not found', { status: 404 })
    } catch (error) {
      console.error(`${url.pathname} failed:`, error)
      return new Response('Internal error', { status: 500 })
    }
  },
}

export default new OAuthProvider<Env>({
  apiRoute: '/mcp',
  apiHandler: {
    fetch(request, e, ctx) {
      return app.fetch(request, e, ctx)
    },
  },
  defaultHandler,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/oauth/token',
  clientRegistrationEndpoint: '/oauth/register',
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ['mcp:read', 'mcp:write'],
  resourceMetadata: {
    scopes_supported: ['mcp:read', 'mcp:write'],
    resource_name: 'Second Brain MCP server',
  },
})
