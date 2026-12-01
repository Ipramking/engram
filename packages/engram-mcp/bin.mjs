#!/usr/bin/env node
// Engram MCP — give any AI a portable memory on Walrus.
//   npx engram-walrus login              # sign in once in the browser; saves a key for this device
//   npx engram-walrus init               # add Engram to the AI apps on this computer
//   npx engram-walrus                    # run the MCP server (uses the saved key or ENGRAM_API_KEY)
//   npx engram-walrus doctor             # check the key, server and today's usage
//   npx engram-walrus logout             # forget the saved key
//   npx engram-walrus --mock             # in-memory store for offline testing
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createEngram, memwalCommand, loggedIn, hostedProxy, VERSION, MEMWAL_MCP } from './core.mjs'
import { readCredentials, clearCredentials, deviceLogin, doctor, CREDENTIALS } from './cli-auth.mjs'
import { init, brief } from './cli-init.mjs'

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

const rawArgs = process.argv.slice(2)
let apiKey = process.env.ENGRAM_API_KEY
let keySource = apiKey ? 'ENGRAM_API_KEY' : 'none'
let hostUrl = process.env.ENGRAM_HOST || 'https://engram-pearl.vercel.app'
let room = process.env.ENGRAM_ROOM || 'my-space'
let forceMock = false

for (const a of rawArgs) {
  if (a.startsWith('--key=')) {
    apiKey = a.slice(6)
    keySource = '--key flag'
    process.stderr.write('[engram-walrus] tip: set ENGRAM_API_KEY in the client config instead of --key so the key stays out of process lists and shell history\n')
  }
  else if (a.startsWith('--url=')) hostUrl = a.slice(6)
  else if (a.startsWith('--room=')) room = a.slice(7) // accepted for old configs; no longer used
  else if (a === '--mock') forceMock = true
  else if (a === '--help' || a === '-h') {
    process.stderr.write(`Engram Walrus MCP Server v${VERSION}
Usage:
  npx engram-walrus login              # Sign in in the browser; saves a key for this device
  npx engram-walrus init               # Add Engram to the AI apps on this computer (asks first)
  npx engram-walrus init --dry-run     # Show what init would change, without changing anything
  npx engram-walrus init --yes         # Add Engram to every app found without asking
  npx engram-walrus                    # Run the MCP server (saved key or ENGRAM_API_KEY)
  npx engram-walrus doctor             # Check key, server, scope and today's usage
  npx engram-walrus brief              # Print your latest memories (the Claude Code start hook uses this)
  npx engram-walrus logout             # Forget the saved key
  npx engram-walrus --mock             # In-memory store for offline testing

Advanced, direct Walrus mainnet (downloads the MemWal bridge the first time):
  npx engram-walrus login --walrus     # Sign in to Walrus Memory (MemWal)
  npx engram-walrus logout --walrus    # Sign out of Walrus Memory

Options:
  --key=<eng_...>   Engram cloud API key (better: set ENGRAM_API_KEY, which stays out of process lists)
  --url=<url>       Custom Engram server URL (default: https://engram-pearl.vercel.app)
  --no-browser      With login: print the sign-in link instead of opening a browser
  --mock            Run completely in-memory without network or Walrus credentials
`)
    process.exit(0)
  }
}

const firstArg = rawArgs[0]
const walrus = rawArgs.includes('--walrus')

// A key saved by `login` is used when no flag or env var is given.
if (!apiKey && !forceMock) {
  const saved = readCredentials()
  if (saved?.apiKey) {
    apiKey = saved.apiKey
    keySource = `saved login (${CREDENTIALS})`
    if (!process.env.ENGRAM_HOST && saved.host) hostUrl = saved.host
  }
}

/** Runs the MemWal CLI for direct Walrus mode; npx downloads it the first time. */
function runMemwal(args) {
  const { command, args: full, local } = memwalCommand(args)
  if (!local) process.stderr.write(`Starting ${MEMWAL_MCP} (downloaded the first time, which can take a minute)…\n`)
  const child = spawn(command, full, { stdio: 'inherit' })
  child.on('error', (e) => {
    process.stderr.write(`Could not start the Walrus Memory tool (${e.code || e.message}). Check that Node.js and npx are installed.\n`)
    process.exit(1)
  })
  child.on('exit', (c) => process.exit(c ?? 0))
}

if ((firstArg === 'login' || firstArg === '--login') && walrus) {
  runMemwal(['login', '--prod'])
} else if (firstArg === 'logout' && walrus) {
  runMemwal(['--logout'])
} else if (firstArg === 'login' || firstArg === '--login') {
  deviceLogin({ hostUrl, noBrowser: rawArgs.includes('--no-browser') })
    .then(({ deviceName, path }) => {
      process.stderr.write(`
  Signed in as "${deviceName}". Key saved to ${path}
  Next: run \`npx engram-walrus init\` to add Engram to the AI apps on this computer.
`)
      process.exitCode = 0
    })
    .catch((e) => {
      process.stderr.write(`
  Sign-in failed: ${e.message}
`)
      process.exitCode = 1
    })
} else if (firstArg === 'logout') {
  clearCredentials()
  process.stderr.write('Removed the saved key from this device. Revoke it on the dashboard Keys page if it may have leaked.\n')
  process.exit(0)
} else if (firstArg === 'init') {
  init({ yes: rawArgs.includes('--yes'), dryRun: rawArgs.includes('--dry-run'), signedIn: Boolean(apiKey) }).then((code) => { process.exitCode = code })
} else if (firstArg === 'brief') {
  brief({ apiKey, hostUrl }).then((code) => { process.exitCode = code })
} else if (firstArg === 'doctor') {
  doctor({ apiKey, hostUrl, keySource, version: VERSION }).then((code) => { process.exitCode = code })
} else {
  const { TOOLS, handleTool, backend } = createEngram({ apiKey, hostUrl, room, forceMock })
  // Cloud mode forwards to the hosted endpoint so tools never drift from the server.
  const proxy = backend.kind === 'cloud' ? hostedProxy({ apiKey, hostUrl }) : null
  // Apps give up on a server whose tool list is slow, so that one call gets a short wait. On a bad
  // connection the list saved last time stands in (it's only tool names and descriptions, no key).
  const listProxy = proxy && hostedProxy({ apiKey, hostUrl, timeoutMs: 8000, retries: 0 })
  const toolsCache = join(dirname(CREDENTIALS), 'tools-cache.json')
  const cacheId = proxy && createHash('sha256').update(`${hostUrl}\n${apiKey}`).digest('hex').slice(0, 16)
  const readToolsCache = () => {
    try {
      const c = JSON.parse(readFileSync(toolsCache, 'utf8'))
      return c.id === cacheId && Array.isArray(c.tools) && c.tools.length ? c.tools : null
    } catch {
      return null
    }
  }
  const saveToolsCache = (tools) => {
    try {
      mkdirSync(dirname(toolsCache), { recursive: true })
      writeFileSync(toolsCache, JSON.stringify({ id: cacheId, savedAt: new Date().toISOString(), tools }))
    } catch {
      /* best effort */
    }
  }
  let pending = 0
  let ended = false
  // Exit once stdin is closed and every answer is written out (the write callback means flushed).
  const maybeExit = () => { if (ended && pending === 0) process.stdout.write('', () => process.exit(0)) }
  const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  const replyErr = (id, code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')

  const handle = async ({ id, method, params }) => {
    if (method === 'initialize') {
      return reply(id, {
        protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'engram-walrus', version: VERSION },
      })
    }
    if (method === 'notifications/initialized') return
    if (method === 'ping') return reply(id, {})
    if (method === 'tools/list') {
      if (!proxy) return reply(id, { tools: TOOLS })
      try {
        const result = await listProxy.rpc('tools/list')
        if (Array.isArray(result?.tools) && result.tools.length) saveToolsCache(result.tools)
        return reply(id, result)
      } catch (e) {
        const cached = readToolsCache()
        process.stderr.write(`[engram-walrus] ${e.message}; offering ${cached ? 'the tools saved last time' : 'local tools'}\n`)
        return reply(id, { tools: cached || TOOLS })
      }
    }
    if (method === 'tools/call') {
      try {
        if (proxy) return reply(id, await proxy.rpc('tools/call', params))
        return reply(id, { content: [{ type: 'text', text: await handleTool(params?.name, params?.arguments || {}) }] })
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: `Engram error: ${e.message}` }], isError: true })
      }
    }
    if (id !== undefined) replyErr(id, -32601, `method not found: ${method}`)
  }

  let inbuf = ''
  process.stdin.setEncoding('utf8') // keeps a character split across two chunks intact
  process.stdin.on('data', (d) => {
    inbuf += d
    let i
    while ((i = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, i).trim()
      inbuf = inbuf.slice(i + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue
      // Each request runs on its own, so a slow call never holds up (or drops) the ones behind it.
      pending++
      handle(msg)
        .catch((e) => process.stderr.write(`[engram-walrus] ${e?.message || e}\n`))
        .finally(() => { pending--; maybeExit() })
    }
  })

  // Let in-flight calls answer before exiting when the client closes stdin.
  process.stdin.on('end', () => {
    ended = true
    maybeExit()
  })

  if (backend.kind === 'cloud') {
    const keyPreview = apiKey ? `…${apiKey.slice(-4)}` : 'configured'
    process.stderr.write(`[engram-walrus v${VERSION}] ready (backend=cloud, key=${keyPreview}, host=${hostUrl})\n`)
  } else if (backend.kind === 'mock') {
    const hint = !loggedIn() ? ' — run `npx engram-walrus login` to connect your Engram memory' : ''
    process.stderr.write(`[engram-walrus v${VERSION}] ready (backend=mock${hint})\n`)
  } else {
    process.stderr.write(`[engram-walrus v${VERSION}] ready (backend=${backend.kind})\n`)
  }
}
