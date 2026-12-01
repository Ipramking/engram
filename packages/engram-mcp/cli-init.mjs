// `engram-walrus init`: find the AI apps on this computer and add Engram to each one.
// Every change is confirmed, every touched file is backed up first, and a file that can't be
// parsed is left alone. Configs contain no secret: the server reads the key saved by `login`.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, execSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { hostedProxy } from './core.mjs'

const home = homedir()
const isWin = platform() === 'win32'
const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
const macSupport = join(home, 'Library', 'Application Support')
const userConfigDir = isWin ? appData : platform() === 'darwin' ? macSupport : join(home, '.config')

// Windows GUI apps often can't resolve `npx` directly; `cmd /c` is the reliable form.
const server = isWin ? { command: 'cmd', args: ['/c', 'npx', '-y', 'engram-walrus'] } : { command: 'npx', args: ['-y', 'engram-walrus'] }
const say = (s = '') => process.stderr.write(s + '\n')

function readJson(path) {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw) // throws on invalid JSON: caller skips the file
}

function backupAndWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path)) copyFileSync(path, `${path}.engram-backup`)
  writeFileSync(path, text)
}

// Why an existing Engram entry needs replacing (shown to the user), or true when it's fine.
const KEY_INSIDE = 'it has a key inside'
const WIN_NPX = "Windows apps can't start npx directly"
function entryState(text) {
  if (/--key=|token=|mcp-remote|engram-walrus@0\.1/.test(text)) return KEY_INSIDE
  if (isWin && /"command":\s*"npx"/.test(text)) return WIN_NPX
  return true
}

function jsonClient(name, path, key = 'mcpServers', entry = server, present = () => existsSync(dirname(path))) {
  return {
    name,
    path,
    present,
    configured() {
      try {
        const e = readJson(path)?.[key]?.engram
        return e ? entryState(JSON.stringify(e)) : false
      } catch {
        return false
      }
    },
    apply() {
      const cfg = readJson(path)
      cfg[key] = { ...(cfg[key] || {}), engram: entry }
      backupAndWrite(path, JSON.stringify(cfg, null, 2) + '\n')
    },
  }
}

function hasCommand(cmd) {
  try {
    execFileSync(isWin ? 'where' : 'which', [cmd], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Claude Code keeps user-wide servers at the top of ~/.claude.json and folder-only ("local") ones
// under projects[folder]; a folder entry wins over the user-wide one. Read here, changed only
// through `claude mcp` commands. Older dashboard instructions created folder entries with a key.
function claudeConfig() {
  try {
    const cfg = readJson(join(home, '.claude.json'))
    const folders = Object.entries(cfg.projects || {})
      .filter(([, p]) => p?.mcpServers?.engram)
      .map(([dir, p]) => ({ dir, state: entryState(JSON.stringify(p.mcpServers.engram)) }))
    return { user: cfg.mcpServers?.engram, folders }
  } catch {
    return null
  }
}

// Codex keeps TOML: the [mcp_servers.engram] table plus any [mcp_servers.engram.*] sub-tables.
const CODEX_BLOCK = /^\[mcp_servers\.engram(?:\.[^\]\r\n]+)?\][^\n]*\n?(?:(?!\[)[^\n]*\n?)*/gm

function clients() {
  return [
    {
      name: 'Claude Code',
      path: 'claude mcp (user scope)',
      present: () => hasCommand('claude'),
      configured() {
        const cfg = claudeConfig()
        if (cfg) return cfg.user ? entryState(JSON.stringify(cfg.user)) : false
        try {
          const out = execSync('claude mcp get engram', { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
          return entryState(out.replace(/^\s*Command:\s*(\S+)\s*$/m, '"command": "$1"'))
        } catch {
          return false
        }
      },
      apply() {
        // Clear this folder's entry too, or it would keep winning over the new user-wide one.
        for (const scope of ['local', 'user']) {
          try {
            execSync(`claude mcp remove engram -s ${scope}`, { stdio: 'ignore' })
          } catch {
            /* nothing there */
          }
        }
        execSync(`claude mcp add engram -s user -- ${[server.command, ...server.args].join(' ')}`, { stdio: 'inherit' })
      },
    },
    jsonClient('Claude Desktop', join(userConfigDir, 'Claude', 'claude_desktop_config.json')),
    jsonClient('Cursor', join(home, '.cursor', 'mcp.json')),
    jsonClient('VS Code', join(userConfigDir, 'Code', 'User', 'mcp.json'), 'servers', { type: 'stdio', ...server }),
    jsonClient('Windsurf', join(home, '.codeium', 'windsurf', 'mcp_config.json')),
    jsonClient('Antigravity', join(home, '.gemini', 'config', 'mcp_config.json'), 'mcpServers', server, () =>
      existsSync(join(userConfigDir, 'Antigravity')) || existsSync(join(home, '.gemini', 'antigravity')),
    ),
    // ~/.gemini also exists for Antigravity users, so look for Gemini CLI itself.
    jsonClient('Gemini CLI', join(home, '.gemini', 'settings.json'), 'mcpServers', server, () =>
      existsSync(join(home, '.gemini', 'settings.json')) || hasCommand('gemini'),
    ),
    {
      name: 'Codex CLI',
      path: join(home, '.codex', 'config.toml'),
      present() {
        return existsSync(dirname(this.path))
      },
      configured() {
        const blocks = existsSync(this.path) ? readFileSync(this.path, 'utf8').match(CODEX_BLOCK) : null
        if (!blocks) return false
        const text = blocks.join('')
        if (/--key=|token=|engram-walrus@0\.1/.test(text)) return KEY_INSIDE
        return isWin && /^\s*command\s*=\s*"npx"/m.test(text) ? WIN_NPX : true
      },
      apply() {
        const rest = (existsSync(this.path) ? readFileSync(this.path, 'utf8') : '').replace(CODEX_BLOCK, '').trimEnd()
        const block = `[mcp_servers.engram]\ncommand = ${JSON.stringify(server.command)}\nargs = [${server.args.map((a) => JSON.stringify(a)).join(', ')}]\n`
        backupAndWrite(this.path, `${rest ? `${rest}\n\n` : ''}${block}`)
      },
    },
  ]
}

/** Offers to remove old folder-only Claude Code entries, which would otherwise win in those folders. */
async function fixClaudeFolders({ ask, dryRun }) {
  const stale = (claudeConfig()?.folders || []).filter((f) => f.state !== true)
  const here = stale.filter((f) => existsSync(f.dir))
  const gone = stale.filter((f) => !existsSync(f.dir) && f.state === KEY_INSIDE)
  if (here.length) {
    say(`Claude Code: ${here.length === 1 ? 'a folder has its' : `${here.length} folders have their`} own old Engram entry, used there instead of the new one:`)
    for (const f of here) say(`  ${f.dir} (${f.state})`)
    if (dryRun) say('• Claude Code: would remove those folder entries')
    else if (await ask(`Remove ${here.length === 1 ? 'that folder entry' : 'those folder entries'}?`)) {
      for (const f of here) {
        try {
          execSync('claude mcp remove engram -s local', { cwd: f.dir, stdio: 'ignore' })
          say(`✓ Claude Code: removed the old entry from ${f.dir}`)
        } catch (e) {
          say(`✗ ${f.dir}: ${e.message.split('\n')[0]}`)
        }
      }
    }
  }
  if (gone.length) {
    say(`Claude Code: ${gone.length} deleted folder${gone.length === 1 ? ' still lists' : 's still list'} an old Engram entry with a key inside (in ~/.claude.json). If that key may still work, revoke it on the dashboard Keys page.`)
  }
}

const RULES_START = '<!-- engram:start -->'
const RULES = `${RULES_START}
## Engram memory
- Before answering questions about my projects, setup, people or preferences, call engram_recall.
- When I make a decision, set a config value, hit a gotcha, mention a person, state a preference or agree a plan, save one self-contained sentence with engram_remember (include the reason and the date).
- Never save secrets, keys or passwords; save where they live instead.
<!-- engram:end -->
`

const HOOK_COMMAND = 'npx -y engram-walrus brief'

function installClaudeExtras({ rules, hooks }) {
  const dir = join(home, '.claude')
  if (rules) {
    const md = join(dir, 'CLAUDE.md')
    const prev = existsSync(md) ? readFileSync(md, 'utf8') : ''
    if (!prev.includes(RULES_START)) backupAndWrite(md, `${prev.replace(/\s*$/, prev ? '\n\n' : '')}${RULES}`)
  }
  if (hooks) {
    const settingsPath = join(dir, 'settings.json')
    const settings = readJson(settingsPath)
    settings.hooks = settings.hooks || {}
    const list = settings.hooks.SessionStart || []
    const already = JSON.stringify(list).includes(HOOK_COMMAND)
    if (!already) {
      list.push({ hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 20 }] })
      settings.hooks.SessionStart = list
      backupAndWrite(settingsPath, JSON.stringify(settings, null, 2) + '\n')
    }
  }
}

export async function init({ yes = false, dryRun = false, signedIn = false }) {
  say(signedIn ? 'Signed in. Looking for AI apps on this computer…' : 'Not signed in yet: run `npx engram-walrus login` first, then init again.')
  if (!signedIn && !dryRun) return 1
  const found = clients().filter((c) => c.present())
  if (!found.length) {
    say('No supported apps found. See the Connect page on the dashboard for manual steps.')
    return 0
  }
  const rl = yes || dryRun ? null : createInterface({ input: process.stdin, output: process.stderr })
  const ask = async (q) => (yes ? true : dryRun ? false : /^y(es)?$/i.test((await rl.question(`${q} [y/N] `)).trim()))
  let changed = 0
  for (const c of found) {
    const state = c.configured()
    if (state === true) {
      say(`✓ ${c.name}: already set up`)
      continue
    }
    const verb = state ? `Replace the old Engram entry (${state}) in` : 'Add Engram to'
    if (dryRun) {
      say(`• ${c.name}: would ${verb[0].toLowerCase() + verb.slice(1)} ${c.path}`)
      continue
    }
    if (!(await ask(`${verb} ${c.name} (${c.path})?`))) continue
    try {
      c.apply()
      changed++
      say(`✓ ${c.name}: added`)
    } catch (e) {
      say(`✗ ${c.name}: skipped (${e.message.split('\n')[0]}). Nothing was changed.`)
    }
  }
  if (found.some((c) => c.name === 'Claude Code')) {
    await fixClaudeFolders({ ask, dryRun })
    if (dryRun) say('• Claude Code: would offer memory rules in ~/.claude/CLAUDE.md and a session-start recall hook')
    else {
      const rules = await ask('Add the Engram memory rules to ~/.claude/CLAUDE.md so Claude saves decisions on its own?')
      const hooks = await ask('Load your recent memories at the start of every Claude Code session (hook)?')
      if (rules || hooks) {
        try {
          installClaudeExtras({ rules, hooks })
          say('✓ Claude Code: ' + [rules && 'memory rules', hooks && 'session hook'].filter(Boolean).join(' and ') + ' added')
        } catch (e) {
          say(`✗ Claude Code extras skipped (${e.message}).`)
        }
      }
    }
  }
  rl?.close()
  say(changed ? '\nDone. Restart those apps so they pick up Engram. Backups end in .engram-backup.' : '\nNothing changed.')
  return 0
}

/** Printed by the Claude Code SessionStart hook; becomes context for the session. Never fails loudly. */
export async function brief({ apiKey, hostUrl }) {
  if (!apiKey) return 0
  try {
    const r = await hostedProxy({ apiKey, hostUrl, timeoutMs: 8000, retries: 0 }).rpc('tools/call', { name: 'engram_recent', arguments: { limit: 8 } })
    const text = r?.content?.map((c) => c.text).join('\n')
    if (text && !r?.isError && !/^No memories/.test(text)) {
      process.stdout.write(`Engram memory: the user's most recent saved facts (use engram_recall for more):\n${text}\n`)
    }
  } catch {
    /* offline or signed out: start the session without memory rather than blocking it */
  }
  return 0
}
