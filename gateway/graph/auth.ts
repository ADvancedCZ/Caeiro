import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, verify
} from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

type Env = Record<string, string | undefined>
type Config = {
  client: string, secret: string, tenant: string, owner: string, redirect: string,
  cache?: { file: string, key: Buffer }
}
type Challenge = { nonce: string, verifier: string, expiry: number, send: boolean }
type Tokens = { access: string, refresh: string, send: boolean, expires: number }
type Jwk = { kid: string, kty: string, use: string, n: string, e: string, issuer?: string }

export class GraphError extends Error {
  code: string
  status: number
  retryAfter: number
  constructor(code: string, status = 0, retryAfter = 0) {
    super(code)
    this.name = 'GraphError'
    this.code = code
    this.status = status
    this.retryAfter = retryAfter
  }
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const clients = new Set(['1fec8e78-bce4-4aaf-ab1b-5451cc387264', '5e3ce6c0-2b1f-4285-8d4b-75ee78787346'])
const randomToken = () => randomBytes(32).toString('base64url')
const authority = 'https://login.microsoftonline.com/'
const scopes = (send: boolean) => 'https://graph.microsoft.com/Chat.Read' +
  (send ? ' https://graph.microsoft.com/ChatMessage.Send' : '')

export function readConfig(env: Env): Config | null {
  const { CAEIRO_TENANT_ID: tenant, CAEIRO_OWNER_ID: owner, CAEIRO_CLIENT_ID: client,
    CAEIRO_CLIENT_SECRET: secret, CAEIRO_REDIRECT_URI: redirect,
    CAEIRO_TOKEN_FILE: file, CAEIRO_TOKEN_KEY: encoded } = env
  if (!tenant || !owner || !client || !secret || !redirect) return null
  if (![tenant, owner, client].every(id => idPattern.test(id))) throw new GraphError('invalid_entra_ids')
  let url: URL
  try { url = new URL(redirect) } catch { throw new GraphError('invalid_redirect') }
  const local = url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.hash || url.search)
    throw new GraphError('invalid_redirect')
  const key = encoded ? Buffer.from(encoded, 'base64') : null
  if ((file || encoded) && (!file || !key || key.length !== 32)) throw new GraphError('invalid_token_cache_config')
  return { tenant: tenant.toLowerCase(), owner: owner.toLowerCase(), client: client.toLowerCase(),
    secret, redirect, cache: file && key ? { file, key } : undefined }
}

// Network, OAuth and Graph failures never include response bodies, URLs, codes or tokens.
export async function request(fetcher: typeof fetch, url: string | URL, init: RequestInit) {
  try {
    return await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  } catch { throw new GraphError('transport_error') }
}

export async function parse(response: Response) {
  try { return await response.json() } catch { throw new GraphError('invalid_response', response.status) }
}

export function httpError(response: Response) {
  const raw = response.headers.get('retry-after') || ''
  const delay = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - Date.now()) / 1000)
  return new GraphError(response.status === 429 ? 'throttled' : 'graph_http_' + response.status,
    response.status, Number.isFinite(delay) && delay > 0 ? delay : 30)
}

function decode(part: string) {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* normalized below */ }
  throw new GraphError('invalid_token', 401)
}

// Only validate ID tokens and this API's access tokens. Graph tokens are opaque.
class Verifier {
  #config: Config
  #fetcher: typeof fetch
  #keys: Jwk[] = []
  #updated = 0
  #pending?: Promise<void>
  constructor(config: Config, fetcher: typeof fetch) {
    this.#config = config
    this.#fetcher = fetcher
  }
  async #refreshKeys() {
    const response = await request(this.#fetcher, authority + this.#config.tenant + '/discovery/v2.0/keys', {})
    if (!response.ok) throw httpError(response)
    const keys = (await parse(response))?.keys
    if (!Array.isArray(keys)) throw new GraphError('invalid_jwks')
    this.#keys = keys
    this.#updated = Date.now()
  }
  async validate(jwt: string, nonce?: string) {
    const reject = new GraphError('invalid_token', 401)
    if (!jwt || typeof jwt !== 'string' || jwt.length > 32_768 ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) throw reject
    const [h, p, s] = jwt.split('.')
    const header = decode(h)
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit) throw reject
    const { tenant, owner, client } = this.#config
    const issuer = authority + tenant + '/v2.0'
    const elapsed = Date.now() - this.#updated
    if (elapsed >= 3_600_000 || (elapsed > 60_000 && !this.#keys.some(k => k.kid === header.kid))) {
      this.#pending ??= this.#refreshKeys().finally(() => { this.#pending = undefined })
      await this.#pending
    }
    const key = this.#keys.find(k => k.kid === header.kid && k.kty === 'RSA' && k.use === 'sig' &&
      (!k.issuer || k.issuer.replace('{tenantid}', tenant) === issuer))
    if (!key) throw reject
    const rsa = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: key.n, e: key.e } })
    if (!verify('RSA-SHA256', Buffer.from(h + '.' + p), rsa, Buffer.from(s, 'base64url'))) throw reject
    const claims = decode(p)
    const now = Math.floor(Date.now() / 1000)
    if (claims.aud !== client || claims.iss !== issuer || claims.tid !== tenant || claims.oid !== owner ||
        claims.ver !== '2.0' || !Number.isSafeInteger(claims.exp) || claims.exp <= now ||
        !Number.isSafeInteger(claims.nbf) || claims.nbf > now + 30 ||
        !Number.isSafeInteger(claims.iat) || claims.iat > now + 30) throw reject
    if (nonce !== undefined) {
      if (claims.nonce !== nonce || claims.scp !== undefined) throw reject
    } else if (!clients.has(claims.azp) || typeof claims.scp !== 'string' ||
      !claims.scp.split(' ').includes('access_as_user')) throw reject
    return { tenant, owner }
  }
}

export class Entra {
  #config: Config
  #verify: Verifier
  #fetcher: typeof fetch
  #tokens?: Tokens
  #pending = new Map<string,Challenge>()
  #generation = 0
  #refreshing?: Promise<void>
  #aad: Buffer

  constructor(config: Config, fetcher: typeof fetch) {
    this.#config = config
    this.#fetcher = fetcher
    this.#verify = new Verifier(config, fetcher)
    this.#aad = Buffer.from(['caeiro-v1',config.tenant,config.client,config.owner].join('/'))
    const cache = config.cache
    if (cache && existsSync(cache.file)) {
      try {
        const data = readFileSync(cache.file)
        const decipher = createDecipheriv('aes-256-gcm', cache.key, data.subarray(0,12))
        decipher.setAAD(this.#aad)
        decipher.setAuthTag(data.subarray(12,28))
        const raw = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()])
        const { refresh, send } = JSON.parse(raw.toString('utf8'))
        if (typeof refresh !== 'string' || !refresh || typeof send !== 'boolean') throw new Error()
        this.#tokens = { access: '', refresh, send, expires: 0 }
      } catch { throw new GraphError('token_cache_invalid') }
    }
  }

  #save(tokens: Tokens) {
    const cache = this.#config.cache
    if (cache) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', cache.key, iv)
      cipher.setAAD(this.#aad)
      const plain = JSON.stringify({ refresh: tokens.refresh, send: tokens.send })
      const body = Buffer.concat([cipher.update(plain), cipher.final()])
      const tmp = cache.file + '.' + randomToken()
      try {
        mkdirSync(dirname(cache.file), { recursive: true, mode: 0o700 })
        writeFileSync(tmp, Buffer.concat([iv,cipher.getAuthTag(),body]), { flag:'wx', mode:0o600 })
        renameSync(tmp, cache.file)
      } catch {
        rmSync(tmp, { force: true })
        throw new GraphError('token_cache_write_failed')
      }
    }
    this.#tokens = tokens
  }

  status() {
    const { tenant, owner } = this.#config
    return { tenant, owner, connected: !!this.#tokens, canSend: !!this.#tokens?.send,
      expiresAt: this.#tokens?.expires ?? 0 }
  }
  verifySso(jwt: string) { return this.#verify.validate(jwt) }

  login(send = false) {
    const { tenant, client, redirect } = this.#config
    const state = randomToken(), nonce = randomToken(), verifier = randomToken()
    this.#pending.clear()
    this.#pending.set(state, { nonce, verifier, expiry: Date.now() + 600_000, send: send === true })
    const params = new URLSearchParams({
      client_id: client, redirect_uri: redirect, response_mode: 'query', response_type: 'code',
      scope: 'openid profile offline_access ' + scopes(send === true), state, nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      prompt:'select_account'
    })
    return authority + tenant + '/oauth2/v2.0/authorize?' + params
  }

  async #exchange(values: Record<string,string>, send: boolean, generation: number, nonce?: string) {
    const { tenant, client, secret } = this.#config
    const response = await request(this.#fetcher, authority + tenant + '/oauth2/v2.0/token', {
      method:'POST', body: new URLSearchParams({client_id:client, client_secret:secret, ...values})
    })
    const data = await parse(response)
    if (generation !== this.#generation) throw new GraphError('session_changed', 401)
    if (!response.ok) {
      if (!nonce && ['invalid_grant','interaction_required','consent_required'].includes(data?.error)) this.clear()
      throw new GraphError('oauth_failed', response.status)
    }
    const granted = new Set(String(data?.scope || '').split(' ').map(s => s.split('/').pop()?.toLowerCase()))
    const refresh = data?.refresh_token || (!nonce && this.#tokens?.refresh)
    if (data?.token_type !== 'Bearer' || !granted.has('chat.read') ||
        (send && !granted.has('chatmessage.send')) || !Number.isFinite(data?.expires_in) || data.expires_in < 60 ||
        typeof data?.access_token !== 'string' || !data.access_token || typeof refresh !== 'string' || !refresh)
      throw new GraphError('invalid_oauth_response', 401)
    if (nonce) await this.#verify.validate(data.id_token, nonce)
    if (generation !== this.#generation) throw new GraphError('session_changed', 401)
    this.#save({ access: data.access_token, refresh, expires: Date.now()+data.expires_in*1000, send })
    if (nonce) this.#generation++
  }

  async callback(code: string, state: string) {
    const pending = this.#pending.get(state)
    this.#pending.delete(state)
    if (!code || !pending || Date.now() >= pending.expiry) throw new GraphError('invalid_oauth_state', 400)
    await this.#exchange({ grant_type:'authorization_code', code, code_verifier: pending.verifier,
      redirect_uri:this.#config.redirect }, pending.send, this.#generation, pending.nonce)
  }

  async access(send = false) {
    const current = this.#tokens
    if (!current || (send && !current.send)) throw new GraphError('authorization_required', 401)
    if (current.expires <= Date.now()+60_000) {
      this.#refreshing ??= this.#exchange({ grant_type:'refresh_token', refresh_token:current.refresh,
        scope: scopes(current.send) }, current.send, this.#generation).finally(() => { this.#refreshing = undefined })
      await this.#refreshing
    }
    if (!this.#tokens?.access || (send && !this.#tokens.send)) throw new GraphError('authorization_required',401)
    return this.#tokens.access
  }

  // On a Graph 401 refresh for a later request, never automatically replay a POST.
  expire(token: string) {
    if (this.#tokens?.access === token) this.#tokens.expires = 0
  }
  clear() {
    this.#generation++
    this.#tokens = undefined
    this.#pending.clear()
    if (this.#config.cache) rmSync(this.#config.cache.file, { force:true })
  }
}
