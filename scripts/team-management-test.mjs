// Team management rules: removing members, leaving, deleting a team, and what happens to team keys.
// Runs the real /api/teams handler on the in-memory store: no network or database.
import assert from 'node:assert/strict'

delete process.env.SUPABASE_SERVICE_ROLE_KEY // force the in-memory store
const { default: teams } = await import('../api/teams.ts')
const { createProfile, createApiKey } = await import('../api/_lib/db.ts')
const { signSession } = await import('../api/_lib/token.ts')
const { authorizeMemoryAccess, getUserFromRequest } = await import('../api/_lib/auth.ts')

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

const people = {}
for (const [handle, name] of [['ada', 'Ada'], ['bola', 'Bola'], ['dayo', 'Dayo'], ['eve', 'Eve']]) {
  const p = await createProfile(`usr_${handle}`, `${handle}@kora.example`, name)
  people[handle] = { ...p, token: signSession({ id: p.id, email: p.email, name, plan_tier: 'free_personal' }) }
}
async function call(who, body, method = 'POST', url = '/api/teams') {
  const out = { status: 200, json: null }
  const res = {
    setHeader: () => res,
    status: (c) => ((out.status = c), res),
    json: (d) => ((out.json = d), res),
    end: () => res,
  }
  const token = typeof who === 'string' ? who : who.token
  // Vercel fills req.query from the URL; do the same.
  const query = Object.fromEntries(new URL(url, 'http://local').searchParams)
  await teams({ method, url, query, headers: { authorization: `Bearer ${token}` }, body }, res)
  return out
}
const members = async (teamId) => (await call(people.ada, undefined, 'GET', `/api/teams?action=members&teamId=${teamId}`)).json?.members || []
const memberId = async (teamId, handle) => (await members(teamId)).find((m) => m.email === `${handle}@kora.example`)?.id
const canUseTeam = async (handle, teamId) =>
  (await authorizeMemoryAccess({ user: await getUserFromRequest({ headers: { authorization: `Bearer ${people[handle].token}` } }), requestedScope: 'team', requestedTeamCode: teamId })).authorized

const team = (await call(people.ada, { action: 'create', name: 'Kora Studio' })).json.team
await call(people.ada, { action: 'invite', teamId: team.id, email: 'bola@kora.example' })
await call(people.ada, { action: 'invite', teamId: team.id, email: 'dayo@kora.example', role: 'admin' })
const bolaKey = await createApiKey({ userId: 'usr_bola', name: 'Bola laptop', scope: 'team', teamId: team.id })

console.log('\n[1] Who can remove whom')
await test('a member cannot remove someone else', async () => {
  const r = await call(people.bola, { action: 'remove', teamId: team.id, memberId: await memberId(team.id, 'dayo') })
  assert.equal(r.status, 403)
})
await test('nobody can remove the owner', async () => {
  const r = await call(people.dayo, { action: 'remove', teamId: team.id, memberId: await memberId(team.id, 'ada') })
  assert.equal(r.status, 403)
  assert.match(r.json.error, /owner can't be removed/)
})
await test('an outsider cannot remove anyone', async () => {
  const r = await call(people.eve, { action: 'remove', teamId: team.id, memberId: await memberId(team.id, 'bola') })
  assert.equal(r.status, 403)
})
await test('API keys cannot manage teams', async () => {
  const r = await call(bolaKey.rawKey, { action: 'remove', teamId: team.id, memberId: await memberId(team.id, 'dayo') })
  assert.equal(r.status, 403)
})
await test('an admin can remove a member, which revokes their team key and their access', async () => {
  assert.equal(await canUseTeam('bola', team.id), true)
  const r = await call(people.dayo, { action: 'remove', teamId: team.id, memberId: await memberId(team.id, 'bola') })
  assert.equal(r.status, 200)
  assert.equal(r.json.removed, 'bola@kora.example')
  assert.equal(await memberId(team.id, 'bola'), undefined)
  assert.equal(await canUseTeam('bola', team.id), false)
  const viaKey = await getUserFromRequest({ headers: { authorization: `Bearer ${bolaKey.rawKey}` } })
  assert.equal(viaKey, null, 'the removed member’s team key no longer signs in')
})

console.log('\n[2] Leaving')
await test('a member can leave, freeing the seat', async () => {
  assert.equal((await call(people.ada, { action: 'invite', teamId: team.id, email: 'bola@kora.example' })).status, 200)
  const r = await call(people.bola, { action: 'leave', teamId: team.id })
  assert.equal(r.status, 200)
  assert.equal(await canUseTeam('bola', team.id), false)
})
await test('the owner cannot leave their own team', async () => {
  const r = await call(people.ada, { action: 'leave', teamId: team.id })
  assert.equal(r.status, 403)
})

console.log('\n[3] Deleting a team')
const dayoKey = await createApiKey({ userId: 'usr_dayo', name: 'Dayo laptop', scope: 'team', teamId: team.id })
await test('only the owner can delete it', async () => {
  const r = await call(people.dayo, { action: 'delete', teamId: team.id, confirm: 'Kora Studio' })
  assert.equal(r.status, 403)
})
await test('the team name must be typed exactly', async () => {
  const r = await call(people.ada, { action: 'delete', teamId: team.id, confirm: 'kora studio' })
  assert.equal(r.status, 400)
})
await test('deleting removes the team for everyone and stops its keys', async () => {
  const r = await call(people.ada, { action: 'delete', teamId: team.id, confirm: 'Kora Studio' })
  assert.equal(r.status, 200)
  assert.equal(r.json.deleted, 'Kora Studio')
  const dayoTeams = (await call(people.dayo, undefined, 'GET')).json.teams
  assert.equal(dayoTeams.some((t) => t.id === team.id), false)
  assert.equal(await getUserFromRequest({ headers: { authorization: `Bearer ${dayoKey.rawKey}` } }), null)
})
await test('a deleted or unknown team answers 404', async () => {
  const r = await call(people.ada, { action: 'delete', teamId: team.id, confirm: 'Kora Studio' })
  assert.equal(r.status, 404)
})

console.log(`\nTotal tests: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`)
process.exitCode = failed ? 1 : 0
