// MCP / JSON-RPC protocol behaviour of the hosted /mcp endpoint: version negotiation, notifications,
// invalid messages and batches. Runs the real handler on the in-memory store: no network or database.
import assert from 'node:assert/strict'

delete process.env.SUPABASE_SERVICE_ROLE_KEY
const { default: mcp } = await import('../api/mcp.ts')
const { createProfile, createApiKey } = await import('../api/_lib/db.ts')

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

await createProfile('usr_mcp', 'mcp@kora.example', 'MCP Tester')
const key = (await createApiKey({ userId: 'usr_mcp', name: 'protocol test', scope: 'personal' })).rawKey

async function post(body, headers = {}) {
  const out = { status: 200, json: undefined, ended: false }
  const res = {
    setHeader: () => res,
    status: (c) => ((out.status = c), res),
    json: (d) => ((out.json = d), (out.ended = true), res),
    end: () => ((out.ended = true), res),
    send: (d) => ((out.json = d), res),
  }
  await mcp({ method: 'POST', url: '/api/mcp', query: {}, headers: { authorization: `Bearer ${key}`, ...headers }, body }, res)
  return out
}
const init = async (protocolVersion) =>
  (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } } })).json

console.log('\n[1] Version negotiation')
await test('answers with the client version when supported', async () => {
  for (const v of ['2025-06-18', '2025-03-26', '2024-11-05']) assert.equal((await init(v)).result.protocolVersion, v)
})
await test('answers with its newest version when the client asks for one it does not know', async () => {
  assert.equal((await init('2099-01-01')).result.protocolVersion, '2025-06-18')
  assert.equal((await init(undefined)).result.protocolVersion, '2025-06-18')
})
await test('refuses an unsupported MCP-Protocol-Version header with 400', async () => {
  const r = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'mcp-protocol-version': '2099-01-01' })
  assert.equal(r.status, 400)
  const ok = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-protocol-version': '2025-06-18' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.result.tools.length, 8)
})
await test('initialize is answered even when its header names a version we do not speak', async () => {
  const body = { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
  const r = await post(body, { 'mcp-protocol-version': '2099-01-01' })
  assert.equal(r.status, 200)
  assert.equal(r.json.result.protocolVersion, '2025-06-18')
})

console.log('\n[2] Notifications and invalid messages')
await test('notifications get 202 and no body, whatever the method', async () => {
  for (const method of ['notifications/initialized', 'notifications/progress', 'notifications/roots/list_changed', 'made/up']) {
    const r = await post({ jsonrpc: '2.0', method })
    assert.equal(r.status, 202, method)
    assert.equal(r.json, undefined, method)
  }
})
await test('a message with no method is an Invalid Request (-32600)', async () => {
  const r = await post({ jsonrpc: '2.0', id: 9 })
  assert.equal(r.json.error.code, -32600)
  assert.equal(r.json.id, 9)
  const noVersion = await post({ id: 10, method: 'tools/list' })
  assert.equal(noVersion.json.error.code, -32600)
})
await test('a response sent by the client is accepted silently', async () => {
  const r = await post({ jsonrpc: '2.0', id: 11, result: {} })
  assert.equal(r.status, 202)
})
await test('unknown methods with an id get Method not found (-32601)', async () => {
  const r = await post({ jsonrpc: '2.0', id: 12, method: 'resources/list' })
  assert.equal(r.json.error.code, -32601)
})

console.log('\n[3] Batches')
await test('a small batch gets one response per request, none for notifications', async () => {
  const r = await post([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.map((m) => m.id), [1, 2])
})
await test('empty and oversized batches are refused', async () => {
  assert.equal((await post([])).status, 400)
  const big = Array.from({ length: 11 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))
  const r = await post(big)
  assert.equal(r.status, 400)
  assert.match(r.json.error.message, /limited to 10/)
})

console.log(`\nTotal tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`)
process.exitCode = failed ? 1 : 0
