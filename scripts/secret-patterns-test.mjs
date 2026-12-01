// The secret detector refuses memories that contain keys, and leaves ordinary notes about keys alone.
// Every fake secret is assembled at run time, so no realistic-looking key is stored in the repo.
import assert from 'node:assert/strict'

delete process.env.SUPABASE_SERVICE_ROLE_KEY
const { scanForSecrets, redactCredentials } = await import('../api/_lib/security.ts')
const { executeMemoryCreationLifecycle } = await import('../api/_lib/lifecycle.ts')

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
const r = (c, n) => c.repeat(n)

const SECRETS = {
  'OpenAI key': 'sk-' + 'proj' + r('A1b2', 8),
  'Stripe live key': 'sk' + '_live_' + r('a1B2', 6),
  'Paystack test key': 'sk' + '_test_' + r('f0', 20),
  'Flutterwave key': 'FLWSECK' + '_TEST-' + r('a9', 16) + '-X',
  'GitHub OAuth token': 'gh' + 'o_' + r('Ab1', 12),
  'npm token': 'np' + 'm_' + r('Bc2', 12),
  'Hugging Face token': 'h' + 'f_' + r('Cd3', 12),
  'Google OAuth secret': 'GOC' + 'SPX-' + r('De4', 10),
  'Neon API key': 'na' + 'pi_' + r('e5', 30),
  'SendGrid key': 'S' + 'G.' + r('Ff6', 8) + '.' + r('Gg7', 14),
  'Telegram bot token': '1234567890' + ':' + r('Hh8', 11) + 'xy',
  'Engram key': 'eng' + '_usr_' + r('Ii9', 11),
  'encrypted private key': '-----BEGIN ' + 'ENCRYPTED PRIVATE KEY-----',
  'JWT': 'ey' + 'J' + r('h', 20) + '.ey' + 'J' + r('p', 20) + '.' + r('s', 24),
  'database URL with password': 'postgres' + 'ql://app:' + 'Sup3r' + 'Secret' + '@db.example.com:5432/kora',
}
const HARMLESS = [
  'The Paystack secret key lives in Vercel env as PAYSTACK_SECRET.',
  'Production database: postgres://db.example.com:5432/kora (password in Vercel env).',
  'Use sk_live keys only in production; test with sk_test.',
  'Stand-up is at 10:30; ticket 1234567890 is still open.',
  'Our npm package is engram-walrus and the Hugging Face model is kora/ner-small.',
  'eng_usr_ keys never expire; revoke them on the Keys page.',
  'Run `ssh-keygen` to create a new key pair.',
]

console.log('\n[1] Real-looking secrets are refused')
for (const [kind, secret] of Object.entries(SECRETS)) {
  await test(kind, () => {
    const hit = scanForSecrets(`Remember this: ${secret} for the checkout service.`)
    assert.equal(hit.hasSecret, true, `${kind} was not detected`)
  })
}

console.log('\n[2] Notes about secrets are allowed')
for (const note of HARMLESS) {
  await test(note.slice(0, 60), () => {
    const hit = scanForSecrets(note)
    assert.equal(hit.hasSecret, false, `false alarm: ${hit.reason}`)
  })
}

console.log('\n[3] Wiring')
await test('saving a memory with a key is refused before anything is stored', async () => {
  const res = await executeMemoryCreationLifecycle({ user: { id: 'usr_test' }, text: `Paystack key is ${SECRETS['Paystack test key']}`, type: 'config' })
  assert.equal(res.ok, false)
  assert.equal(res.statusCode, 400)
  assert.equal(res.code, 'SECRET_DETECTED')
})
await test('log redaction hides every detected kind', () => {
  for (const [kind, secret] of Object.entries(SECRETS)) {
    const out = redactCredentials(`value=${secret}`)
    assert.ok(!out.includes(secret), `${kind} survived redaction`)
  }
})

// The npm package checks on the device first, so a key never leaves it; its list must match.
console.log('\n[4] The npm package refuses the same secrets on the device')
const { findSecret } = await import('../packages/engram-mcp/core.mjs')
await test('every kind the server refuses is refused by the package too', () => {
  for (const [kind, secret] of Object.entries(SECRETS)) assert.equal(findSecret(`Remember this: ${secret} for checkout.`), true, `${kind} missed by the package`)
})
await test('notes about secrets are allowed by the package too', () => {
  for (const note of HARMLESS) assert.equal(findSecret(note), false, `package false alarm: ${note}`)
})

console.log(`\nTotal tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`)
process.exitCode = failed ? 1 : 0
