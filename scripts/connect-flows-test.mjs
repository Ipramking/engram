// Contract tests for the ways apps connect to Engram: "Sign in with Engram" (OAuth 2.1 + PKCE),
// CLI device login, and the Telegram link. Runs the real handlers and supabase-js against an in-memory
// fake of Supabase (scripts/lib/fake-supabase.mjs): no network, no real database.
import assert from 'node:assert/strict'
import { constants, createHash, generateKeyPairSync, privateDecrypt, randomBytes } from 'node:crypto'
import { startFakeSupabase } from './lib/fake-supabase.mjs'

const fake = await startFakeSupabase()
process.env.SUPABASE_URL = fake.url
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test-key'
process.env.SUPABASE_ANON_KEY = 'anon-test-key'
process.env.TELEGRAM_WEBHOOK_SECRET = 'test-webhook-secret-123'
delete process.env.TELEGRAM_BOT_TOKEN // no messages are sent anywhere
const { default: connect } = await import('../api/connect.ts')
const { default: keys } = await import('../api/keys.ts')
const { signSession } = await import('../api/_lib/token.ts')
const { getUserFromRequest } = await import('../api/_lib/auth.ts')

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
fake.table('profiles').push({ id: ADA, email: 'ada@kora.example', name: 'Ada', plan_tier: 'free_personal' })
const session = signSession({ id: ADA, email: 'ada@kora.example', name: 'Ada', plan_tier: 'free_personal' })

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ PASS: ${name}`)
    passed++
  } catch (err) {
    console.log(`  ✗ FAIL: ${name}\n    ${String(err?.message || err).split('\n').join('\n    ')}`)
    failed++
  }
}
async function call(handler, { method = 'POST', url, body, token, headers = {} }) {
  const out = { status: 200, json: undefined, headers: {} }
  const res = {
    setHeader: (k, v) => ((out.headers[k.toLowerCase()] = v), res),
    status: (c) => ((out.status = c), res),
    json: (d) => ((out.json = d), res),
    end: () => res,
    send: (d) => ((out.json = d), res),
  }
  const query = Object.fromEntries(new URL(url, 'http://local').searchParams)
  const h = { 'x-forwarded-for': '203.0.113.7', ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) }
  await handler({ method, url, query, headers: h, body }, res)
  return out
}
const whoIs = async (token) => (await getUserFromRequest({ headers: { authorization: `Bearer ${token}` } }))?.id ?? null
const keyNamed = (name) => fake.table('api_keys').find((k) => k.name === name)

// ── Sign in with Engram ────────────────────────────────────────────────────
console.log('\n[1] Sign in with Engram: discovery and registration')
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const verifier = randomBytes(32).toString('base64url')
const challenge = createHash('sha256').update(verifier).digest('base64url')
let clientId

await test('publishes OAuth metadata that requires PKCE S256', async () => {
  const r = await call(connect, { method: 'GET', url: '/api/connect?subpath=asm' })
  assert.deepEqual(r.json.code_challenge_methods_supported, ['S256'])
  assert.match(r.json.token_endpoint, /\/oauth\/token$/)
  const prm = await call(connect, { method: 'GET', url: '/api/connect?subpath=prm' })
  assert.match(prm.json.resource, /\/mcp$/)
})
await test('refuses unsafe redirect addresses', async () => {
  for (const uris of [[], ['http://evil.example/cb'], ['https://app.example/cb#x'], ['javascript:alert(1)']]) {
    const r = await call(connect, { url: '/api/connect?subpath=register', body: { client_name: 'Bad', redirect_uris: uris } })
    assert.equal(r.status, 400, JSON.stringify(uris))
  }
})
await test('registers an app', async () => {
  const r = await call(connect, { url: '/api/connect?subpath=register', body: { client_name: 'Claude', redirect_uris: [REDIRECT] } })
  assert.equal(r.status, 201)
  assert.match(r.json.client_id, /^ec_/)
  clientId = r.json.client_id
})

console.log('\n[2] Sign in with Engram: approval')
const authorize = (body, token = session) => call(connect, { url: '/api/connect?subpath=authorize', token, body })
const base = () => ({ client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256' })
let code

await test('approval needs a signed-in person, never an API key', async () => {
  assert.equal((await authorize(base(), null)).status, 401)
  assert.equal((await authorize(base(), 'eng_usr_' + 'x'.repeat(24))).status, 403)
})
await test('rejects a redirect the app did not register, and requires PKCE S256', async () => {
  assert.equal((await authorize({ ...base(), redirect_uri: 'https://evil.example/cb' })).status, 400)
  assert.equal((await authorize({ ...base(), code_challenge: undefined })).status, 400)
  assert.equal((await authorize({ ...base(), code_challenge_method: 'plain' })).status, 400)
})
await test('denying sends the app back with access_denied', async () => {
  const r = await authorize({ ...base(), approve: false })
  const back = new URL(r.json.redirect)
  assert.equal(back.searchParams.get('error'), 'access_denied')
  assert.equal(back.searchParams.get('state'), 'xyz')
  assert.equal(back.searchParams.get('code'), null)
})
await test('approving sends the app back with a code and its state', async () => {
  const back = new URL((await authorize(base())).json.redirect)
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT)
  assert.equal(back.searchParams.get('state'), 'xyz')
  code = back.searchParams.get('code')
  assert.ok(code && code.length >= 40)
  assert.ok(!fake.table('oauth_codes').some((c) => c.code_hash === code), 'codes are stored hashed')
})

console.log('\n[3] Sign in with Engram: tokens')
const token = (body) => call(connect, { url: '/api/connect?subpath=token', body })
let tokens

await test('a wrong PKCE verifier or redirect gets nothing', async () => {
  const wrongVerifier = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: randomBytes(32).toString('base64url') })
  assert.equal(wrongVerifier.json.error, 'invalid_grant')
  const wrongRedirect = await token({ grant_type: 'authorization_code', code, redirect_uri: 'https://claude.ai/other', client_id: clientId, code_verifier: verifier })
  assert.equal(wrongRedirect.json.error, 'invalid_grant')
})
await test('the right verifier gets tokens and a revocable "(connector)" key', async () => {
  const r = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
  assert.equal(r.status, 200)
  assert.match(r.json.access_token, /^eng_live_/)
  assert.equal(r.json.expires_in, 7 * 86400)
  assert.ok(r.json.refresh_token)
  assert.equal(r.headers['cache-control'], 'no-store')
  assert.ok(keyNamed('Claude (connector)')?.is_active)
  tokens = r.json
})
await test('a code works only once', async () => {
  const again = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
  assert.equal(again.json.error, 'invalid_grant')
})
await test('the access token signs in as the person who approved', async () => {
  assert.equal(await whoIs(tokens.access_token), ADA)
})
await test('refresh tokens rotate: the new one works, the old one is dead', async () => {
  const r = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })
  assert.equal(r.status, 200)
  assert.notEqual(r.json.refresh_token, tokens.refresh_token)
  const reuse = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })
  assert.equal(reuse.json.error, 'invalid_grant')
  tokens = r.json
})
await test('revoking the connector key on the Keys page disconnects the app', async () => {
  const keyId = keyNamed('Claude (connector)').id
  const revoke = await call(keys, { url: '/api/keys?action=revoke', token: session, body: { action: 'revoke', keyId } })
  assert.equal(revoke.status, 200)
  assert.equal(await whoIs(tokens.access_token), null)
  const refresh = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId })
  assert.equal(refresh.json.error, 'invalid_grant')
  assert.match(refresh.json.error_description, /revoked/)
})
await test('an expired code is refused', async () => {
  const back = new URL((await authorize(base())).json.redirect)
  const fresh = back.searchParams.get('code')
  for (const c of fake.table('oauth_codes')) c.expires_at = new Date(Date.now() - 1000).toISOString()
  const r = await token({ grant_type: 'authorization_code', code: fresh, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier })
  assert.equal(r.json.error, 'invalid_grant')
})

// ── CLI device login ───────────────────────────────────────────────────────
console.log('\n[4] CLI device login')
const pair = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const start = (publicKey, deviceName = 'Ada laptop') => call(keys, { url: '/api/keys/device/start', body: { publicKey, deviceName } })
const poll = (pollId) => call(keys, { url: '/api/keys/device/poll', body: { pollId } })
const decide = (code, approve = true, token = session) => call(keys, { url: '/api/keys/device/approve', token, body: { code, approve } })
let login

await test('refuses weak or non-RSA keys', async () => {
  const weak = generateKeyPairSync('rsa', { modulusLength: 1024, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  for (const k of [weak.publicKey, ec.publicKey, 'not a key']) assert.equal((await start(k)).status, 400)
})
await test('starts with a short code and a link to approve it', async () => {
  const r = await start(pair.publicKey)
  assert.equal(r.status, 200)
  assert.match(r.json.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  assert.ok(r.json.verifyUrl.endsWith(`device=${r.json.code}`))
  login = r.json
  assert.equal((await poll(login.pollId)).json.status, 'pending')
})
await test('only a signed-in person can see or approve it, never an API key', async () => {
  const seen = await call(keys, { method: 'GET', url: `/api/keys/device?code=${login.code}`, token: session })
  assert.equal(seen.json.deviceName, 'Ada laptop')
  assert.equal((await call(keys, { method: 'GET', url: `/api/keys/device?code=${login.code}`, token: 'eng_usr_' + 'x'.repeat(24) })).status, 403)
  assert.equal((await decide(login.code, true, null)).status, 401)
})
await test('after approval the terminal gets a key only it can decrypt, and it works', async () => {
  assert.equal((await decide(login.code)).json.status, 'approved')
  const r = await poll(login.pollId)
  assert.equal(r.json.status, 'approved')
  const rawKey = privateDecrypt({ key: pair.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(r.json.encryptedKey, 'base64')).toString('utf8')
  assert.match(rawKey, /^eng_usr_/)
  assert.ok(keyNamed('Ada laptop · CLI')?.is_active)
  assert.equal(await whoIs(rawKey), ADA)
})
await test('the key is handed over once, then the ciphertext is gone', async () => {
  assert.equal((await poll(login.pollId)).status, 410)
  assert.equal(fake.table('device_logins').find((d) => d.code === login.code).encrypted_key, null)
  assert.equal((await decide(login.code)).status, 409)
})
await test('a denied request tells the terminal', async () => {
  const r = (await start(pair.publicKey, 'Unknown PC')).json
  assert.equal((await decide(r.code, false)).json.status, 'denied')
  assert.equal((await poll(r.pollId)).json.status, 'denied')
})
await test('an expired request can be neither collected nor approved', async () => {
  const r = (await start(pair.publicKey, 'Old PC')).json
  fake.table('device_logins').find((d) => d.code === r.code).expires_at = new Date(Date.now() - 1000).toISOString()
  assert.equal((await poll(r.pollId)).status, 410)
  assert.equal((await decide(r.code)).status, 410)
})

// ── Telegram link ──────────────────────────────────────────────────────────
console.log('\n[5] Telegram link')
const webhook = (body, secret) => call(connect, { url: '/api/connect?subpath=telegram', body, headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {} })
const linkFor = (chatId) => fake.table('telegram_links').find((l) => String(l.chat_id) === String(chatId))

await test('the webhook refuses calls without Telegram’s secret', async () => {
  assert.equal((await webhook({ message: { chat: { id: 555 }, text: 'hi' } })).status, 401)
  assert.equal((await webhook({ message: { chat: { id: 555 }, text: 'hi' } }, 'wrong')).status, 401)
  assert.equal(linkFor(555), undefined)
})
await test('a new chat gets a link code that a signed-in person approves', async () => {
  assert.equal((await webhook({ message: { chat: { id: 555 }, text: 'hi' } }, process.env.TELEGRAM_WEBHOOK_SECRET)).status, 200)
  const code = linkFor(555).link_code
  assert.match(code, /^[A-Z0-9]{8}$/)
  assert.equal((await call(connect, { url: '/api/connect?subpath=telegram-link', token: 'eng_usr_' + 'x'.repeat(24), body: { code } })).status, 403)
  assert.equal((await call(connect, { url: '/api/connect?subpath=telegram-link', token: session, body: { code } })).status, 200)
  assert.equal(linkFor(555).user_id, ADA)
  assert.equal(linkFor(555).link_code, null)
})
await test('an expired link code is refused', async () => {
  await webhook({ message: { chat: { id: 777 }, text: 'hi' } }, process.env.TELEGRAM_WEBHOOK_SECRET)
  const link = linkFor(777)
  link.link_expires_at = new Date(Date.now() - 1000).toISOString()
  const r = await call(connect, { url: '/api/connect?subpath=telegram-link', token: session, body: { code: link.link_code } })
  assert.equal(r.status, 410)
  assert.equal(linkFor(777).user_id, null)
})

console.log(`\nTotal tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`)
await fake.close()
process.exitCode = failed ? 1 : 0
