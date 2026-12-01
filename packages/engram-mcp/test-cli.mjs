// CLI tests that need a clean machine: the package copied somewhere with nothing installed, a
// stand-in Engram server, and `init` run against a throwaway home folder with a fake `claude`
// command. Nothing on the real computer is read or changed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
const isWin = process.platform === 'win32'
const root = mkdtempSync(join(tmpdir(), 'engram-cli-'))

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ✓ ${name}`)
    passed++
  } catch (err) {
    console.log(`  ✗ ${name}\n    ${String(err?.stack || err).split('\n').slice(0, 4).join('\n    ')}`)
    failed++
  }
}

/** Runs the CLI, feeding `lines` to stdin, and returns its exit code, stdout and stderr. */
function run(bin, args, { env = {}, cwd = root, lines = [] } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
    for (const l of lines) child.stdin.write(JSON.stringify(l) + '\n')
    child.stdin.end()
  })
}

/** A minimal environment pointing home, AppData and PATH at the throwaway folders. */
function cleanEnv(home, pathDirs, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path|home|userprofile|appdata|engram_.*|claude_config_dir)$/i.test(k)))
  const sys = isWin ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin']
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), PATH: [...pathDirs, ...sys].join(isWin ? ';' : ':'), ...extra }
}

// The package as npm would install it: only the published files, no node_modules anywhere above.
const installed = join(root, 'pkg')
mkdirSync(installed)
for (const f of [...pkg.files, 'package.json']) copyFileSync(join(here, f), join(installed, f))
const bin = join(installed, 'bin.mjs')

console.log(`\n🧪 engram-walrus ${pkg.version} CLI tests (temp folder ${root})`)

console.log('\n[1] Runs with nothing installed')
await test('the package declares no dependencies', () => {
  assert.equal(pkg.dependencies, undefined)
})
await test('core loads without MemWal and points direct Walrus mode at npx', async () => {
  const core = await import(pathToFileURL(join(installed, 'core.mjs')).href)
  assert.equal(core.VERSION, pkg.version)
  const cmd = core.memwalCommand(['login', '--prod'])
  assert.equal(cmd.local, false)
  assert.deepEqual(cmd.args.slice(-4), ['-y', core.MEMWAL_MCP, 'login', '--prod'])
  assert.equal(cmd.command, isWin ? 'cmd' : 'npx')
})
await test('--mock server saves and recalls over stdio', async () => {
  const home = join(root, 'home-mock')
  const r = await run(bin, ['--mock'], {
    env: cleanEnv(home, [dirname(process.execPath)]),
    lines: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'engram_remember', arguments: { text: 'Payments go through Paystack', type: 'decision' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'engram_recall', arguments: { query: 'which payments provider?' } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'engram_recall', arguments: { query: 'holiday calendar' } } },
    ],
  })
  const out = Object.fromEntries(r.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]))
  assert.equal(out[1].result.protocolVersion, '2025-03-26')
  assert.match(out[2].result.content[0].text, /Remembered \(decision.*LOCAL MOCK/)
  assert.match(out[3].result.content[0].text, /\(decision\) Payments go through Paystack/)
  assert.equal(out[4].result.content[0].text, 'No relevant memories in this scope.')
})
await test('the local check refuses a key before anything is sent', async () => {
  const core = await import(pathToFileURL(join(installed, 'core.mjs')).href)
  const engram = core.createEngram({ forceMock: true })
  const fake = ['npm', '_', 'A'.repeat(36)].join('')
  await assert.rejects(engram.handleTool('engram_remember', { text: `CI token is ${fake}`, type: 'config' }), /Security rejection/)
})

console.log('\n[2] Tool list on a slow or broken connection')
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    if (server.mode === 'down') return res.writeHead(503).end('{}')
    const { id, method } = JSON.parse(body)
    const result = method === 'tools/call' ? { content: [{ type: 'text', text: 'ok' }] } : { tools: [{ name: 'engram_recall' }, { name: 'engram_recent' }, { name: 'engram_whoami' }] }
    const send = () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (server.mode === 'slow' && method === 'tools/list') setTimeout(send, 1500)
    else send()
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const host = `http://127.0.0.1:${server.address().port}`
const cloudHome = join(root, 'home-cloud')
const cloudEnv = cleanEnv(cloudHome, [dirname(process.execPath)], { ENGRAM_API_KEY: `eng_usr_${'t'.repeat(20)}`, ENGRAM_HOST: host })
const listTools = async () => {
  const r = await run(bin, [], { env: cloudEnv, lines: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] })
  return JSON.parse(r.stdout.trim().split('\n').pop()).result.tools.map((t) => t.name)
}
const cacheFile = join(cloudHome, '.engram', 'tools-cache.json')
await test('with no saved list, a failed tool list falls back to the built-in tools', async () => {
  server.mode = 'down'
  assert.deepEqual(await listTools(), ['engram_remember', 'engram_recall', 'engram_tidy'])
})
await test("the server's list is used and saved, without any key in the file", async () => {
  server.mode = 'up'
  assert.deepEqual(await listTools(), ['engram_recall', 'engram_recent', 'engram_whoami'])
  const saved = readFileSync(cacheFile, 'utf8')
  assert.ok(!saved.includes('eng_usr_'), 'the cache must not contain the key')
})
await test('when the server fails later, the saved list stands in', async () => {
  server.mode = 'down'
  assert.deepEqual(await listTools(), ['engram_recall', 'engram_recent', 'engram_whoami'])
})
await test('requests sent together are all answered, even behind a slow one and with input closed', async () => {
  server.mode = 'slow'
  const r = await run(bin, [], {
    env: cloudEnv,
    lines: [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'engram_whoami', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'ping' },
      { jsonrpc: '2.0', id: 4, method: 'no/such/method' },
    ],
  })
  const ids = r.stdout.trim().split('\n').map((l) => JSON.parse(l).id)
  assert.deepEqual([...ids].sort(), [1, 2, 3, 4], r.stdout)
  assert.equal(ids[ids.length - 1], 1, 'the slow tool list should not hold up the others')
})
await test('a list saved for another key or server is ignored', async () => {
  server.mode = 'down'
  const c = JSON.parse(readFileSync(cacheFile, 'utf8'))
  writeFileSync(cacheFile, JSON.stringify({ ...c, id: createHash('sha256').update('other').digest('hex').slice(0, 16) }))
  assert.deepEqual(await listTools(), ['engram_remember', 'engram_recall', 'engram_tidy'])
})
server.closeAllConnections?.()
server.close()

console.log('\n[3] init against a throwaway home folder')
const home = join(root, 'home-init')
const appData = join(home, 'AppData', 'Roaming')
const fakeBin = join(root, 'fake-bin')
const callLog = join(fakeBin, 'calls.log')
mkdirSync(fakeBin, { recursive: true })
if (isWin) {
  writeFileSync(join(fakeBin, 'claude.cmd'), '@echo off\r\n>> "%~dp0calls.log" echo %CD%^|%*\r\nexit /b 0\r\n')
} else {
  writeFileSync(join(fakeBin, 'claude'), '#!/bin/sh\necho "$PWD|$*" >> "$(dirname "$0")/calls.log"\n')
  chmodSync(join(fakeBin, 'claude'), 0o755)
}
const oldKey = `--key=eng_usr_${'x'.repeat(20)}`
const writeJson = (p, v) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, JSON.stringify(v, null, 2)))
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const project = join(root, 'project-a')
mkdirSync(project)
const missing = join(root, 'deleted-folder')
writeJson(join(home, '.claude.json'), {
  mcpServers: {},
  projects: {
    [project]: { mcpServers: { engram: { type: 'http', url: `https://engram.example/mcp?token=eng_live_${'y'.repeat(20)}` } } },
    [missing]: { mcpServers: { engram: { command: 'npx', args: ['-y', 'engram-walrus', oldKey] } } },
    [join(root, 'other')]: { mcpServers: { other: { command: 'x' } } },
  },
})
const desktop = isWin ? join(appData, 'Claude', 'claude_desktop_config.json') : join(home, process.platform === 'darwin' ? 'Library/Application Support' : '.config', 'Claude', 'claude_desktop_config.json')
writeJson(desktop, { mcpServers: { other: { command: 'x' }, engram: { command: 'npx', args: ['-y', 'engram-walrus', oldKey] } } })
const cursor = join(home, '.cursor', 'mcp.json')
mkdirSync(dirname(cursor), { recursive: true })
writeFileSync(cursor, '{ not json')
const antigravity = join(home, '.gemini', 'config', 'mcp_config.json')
writeJson(antigravity, { mcpServers: { GitKraken: { command: 'gk' } } })
mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true })
const codex = join(home, '.codex', 'config.toml')
mkdirSync(dirname(codex), { recursive: true })
writeFileSync(codex, `model = "o4"\n\n[mcp_servers.engram]\ncommand = "npx"\nargs = ["-y", "engram-walrus", "${oldKey}"]\n\n[mcp_servers.engram.env]\nFOO = "1"\n\n[mcp_servers.other]\ncommand = "other"\n`)

const initEnv = cleanEnv(home, [fakeBin, dirname(process.execPath)], { ENGRAM_API_KEY: `eng_usr_${'z'.repeat(20)}` })
const expected = isWin ? { command: 'cmd', args: ['/c', 'npx', '-y', 'engram-walrus'] } : { command: 'npx', args: ['-y', 'engram-walrus'] }
const snapshot = () => [desktop, cursor, antigravity, codex, join(home, '.claude.json')].map((p) => readFileSync(p, 'utf8')).join('\n---\n')

await test('--dry-run reports what it would do and changes nothing', async () => {
  const before = snapshot()
  const r = await run(bin, ['init', '--dry-run'], { env: initEnv })
  assert.equal(r.code, 0)
  assert.equal(snapshot(), before)
  assert.ok(!existsSync(callLog), 'no claude command should run in a dry run')
  assert.match(r.stderr, /Claude Desktop: would replace the old Engram entry \(it has a key inside\)/)
  assert.match(r.stderr, /Antigravity: would add Engram/)
  assert.match(r.stderr, /project-a \(it has a key inside\)/)
})

let first
await test('init --yes updates every app found and keeps their other entries', async () => {
  first = await run(bin, ['init', '--yes'], { env: initEnv })
  assert.equal(first.code, 0, first.stderr)
  const d = readJson(desktop)
  assert.deepEqual(d.mcpServers.engram, expected)
  assert.deepEqual(d.mcpServers.other, { command: 'x' })
  assert.match(readFileSync(`${desktop}.engram-backup`, 'utf8'), /--key=/)
  const a = readJson(antigravity)
  assert.deepEqual(a.mcpServers.engram, expected)
  assert.deepEqual(a.mcpServers.GitKraken, { command: 'gk' })
})
await test('a config it cannot read is left exactly as it was', () => {
  assert.equal(readFileSync(cursor, 'utf8'), '{ not json')
  assert.match(first.stderr, /Cursor: skipped/)
})
await test('Gemini CLI is not set up when only Antigravity uses ~/.gemini', () => {
  assert.ok(!existsSync(join(home, '.gemini', 'settings.json')))
})
await test('Codex: the old engram tables are replaced once, other settings kept', () => {
  const toml = readFileSync(codex, 'utf8')
  assert.equal(toml.match(/^\[mcp_servers\.engram\]/gm)?.length, 1)
  assert.ok(!toml.includes('--key=') && !toml.includes('[mcp_servers.engram.env]'), toml)
  assert.ok(toml.startsWith('model = "o4"') && toml.includes('[mcp_servers.other]\ncommand = "other"'), toml)
  assert.ok(toml.includes(`command = "${expected.command}"`) && toml.includes(`args = [${expected.args.map((a) => `"${a}"`).join(', ')}]`), toml)
})
await test('Claude Code: this folder and user entries cleared, user-wide entry added, old folder entry removed', () => {
  const calls = readFileSync(callLog, 'utf8').trim().split(/\r?\n/).map((l) => l.trim())
  const norm = (p) => p.replace(/\\/g, '/').toLowerCase()
  const has = (cwd, cmd) => calls.some((c) => { const [d, a] = c.split('|'); return norm(d) === norm(cwd) && a.trim() === cmd })
  assert.ok(has(root, 'mcp remove engram -s local'), calls.join('\n'))
  assert.ok(has(root, 'mcp remove engram -s user'), calls.join('\n'))
  assert.ok(has(root, `mcp add engram -s user -- ${[expected.command, ...expected.args].join(' ')}`), calls.join('\n'))
  assert.ok(has(project, 'mcp remove engram -s local'), calls.join('\n'))
  assert.match(first.stderr, /1 deleted folder still lists an old Engram entry/)
})
await test('Claude Code extras are added once, even when init runs again', async () => {
  const again = await run(bin, ['init', '--yes'], { env: initEnv })
  assert.equal(again.code, 0)
  assert.match(again.stderr, /Claude Desktop: already set up/)
  assert.match(again.stderr, /Codex CLI: already set up/)
  const md = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8')
  assert.equal(md.match(/<!-- engram:start -->/g)?.length, 1)
  const hooks = JSON.stringify(readJson(join(home, '.claude', 'settings.json')).hooks)
  assert.equal(hooks.match(/engram-walrus brief/g)?.length, 1)
})
await test('without a login, init stops before touching anything', async () => {
  const fresh = join(root, 'home-signed-out')
  const r = await run(bin, ['init', '--yes'], { env: cleanEnv(fresh, [fakeBin, dirname(process.execPath)]) })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Not signed in yet/)
  assert.ok(!existsSync(join(fresh, '.claude')))
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${failed ? '❌' : '✅'} CLI tests: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
