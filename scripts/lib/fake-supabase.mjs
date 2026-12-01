// A small in-memory stand-in for Supabase's REST API (PostgREST), enough for hermetic tests of code that
// uses supabase-js: select / insert / upsert / update / delete with eq, neq, lt, lte, gt, gte, is and in
// filters, order, limit, single and maybeSingle, return=representation and exact counts.
// Database functions (RPC) answer "not found", so code takes its non-RPC fallback paths.
import http from 'node:http'

const now = () => new Date().toISOString()
const inMinutes = (m) => new Date(Date.now() + m * 60_000).toISOString()

/** Column defaults the real tables have. */
const DEFAULTS = {
  api_keys: () => ({ is_active: true, created_at: now(), last_used_at: null, permissions: 'read_write' }),
  oauth_codes: () => ({ used: false, expires_at: inMinutes(10), created_at: now() }),
  oauth_refresh_tokens: () => ({ revoked: false, created_at: now() }),
  device_logins: () => ({ status: 'pending', expires_at: inMinutes(10), created_at: now(), encrypted_key: null, user_id: null, api_key_id: null }),
  telegram_links: () => ({ user_id: null, default_type: null, linked_at: null, created_at: now() }),
}

function parseFilter(raw) {
  const dot = raw.indexOf('.')
  let op = raw.slice(0, dot)
  let value = raw.slice(dot + 1)
  let negate = false
  if (op === 'not') {
    negate = true
    const d2 = value.indexOf('.')
    op = value.slice(0, d2)
    value = value.slice(d2 + 1)
  }
  return { op, value, negate }
}

function matches(row, col, { op, value, negate }) {
  const v = row[col]
  const cmp = (a, b) => (typeof a === 'number' ? a - Number(b) : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)
  let ok
  switch (op) {
    case 'eq': ok = v !== null && v !== undefined && String(v) === value; break
    case 'neq': ok = String(v) !== value; break
    case 'lt': ok = v != null && cmp(v, value) < 0; break
    case 'lte': ok = v != null && cmp(v, value) <= 0; break
    case 'gt': ok = v != null && cmp(v, value) > 0; break
    case 'gte': ok = v != null && cmp(v, value) >= 0; break
    case 'is': ok = value === 'null' ? v == null : String(v) === value; break
    case 'in': {
      const list = value.replace(/^\(|\)$/g, '').split(',').map((s) => s.replace(/^"|"$/g, ''))
      ok = v != null && list.includes(String(v))
      break
    }
    default: throw new Error(`fake-supabase: unsupported filter ${op}`)
  }
  return negate ? !ok : ok
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'])

export async function startFakeSupabase() {
  const tables = new Map()
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, [])
    return tables.get(name)
  }
  const requests = []

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://fake')
      requests.push(`${req.method} ${url.pathname}`)
      const send = (status, body, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
        res.end(body === undefined ? '' : JSON.stringify(body))
      }
      if (url.pathname.startsWith('/rest/v1/rpc/')) {
        return send(404, { code: 'PGRST202', message: 'function not found (fake)', details: null, hint: null })
      }
      const m = url.pathname.match(/^\/rest\/v1\/([a-z_]+)$/)
      if (!m) return send(404, { message: `fake-supabase: unhandled ${req.method} ${url.pathname}` })
      const name = m[1]
      const rows = table(name)
      const prefer = String(req.headers.prefer || '')
      const wantsObject = String(req.headers.accept || '').includes('vnd.pgrst.object')
      const filters = [...url.searchParams].filter(([k]) => !RESERVED.has(k)).map(([col, v]) => [col, parseFilter(v)])
      const hit = (r) => filters.every(([col, f]) => matches(r, col, f))
      const columns = (url.searchParams.get('select') || '*').split(',').map((c) => c.trim())
      const project = (r) => (columns.includes('*') ? { ...r } : Object.fromEntries(columns.filter((c) => !c.includes('(')).map((c) => [c, r[c] ?? null])))

      let result
      let status = 200
      if (req.method === 'GET' || req.method === 'HEAD') {
        result = rows.filter(hit)
        const order = url.searchParams.get('order')
        if (order) {
          const [col, dir] = order.split('.')
          result.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (dir === 'desc' ? -1 : 1))
        }
        const limit = Number(url.searchParams.get('limit'))
        if (limit) result = result.slice(0, limit)
      } else if (req.method === 'POST') {
        const body = raw ? JSON.parse(raw) : []
        const conflictCols = (url.searchParams.get('on_conflict') || 'id').split(',')
        result = []
        for (const given of Array.isArray(body) ? body : [body]) {
          // Upsert: update the matching row with only the fields sent; otherwise insert with defaults.
          const existing = prefer.includes('merge-duplicates')
            ? rows.find((x) => conflictCols.every((c) => x[c] !== undefined && x[c] === given[c]))
            : null
          if (existing) {
            Object.assign(existing, given)
            result.push(existing)
          } else {
            const r = { ...(DEFAULTS[name]?.() || { created_at: now() }), ...given }
            rows.push(r)
            result.push(r)
          }
        }
        status = 201
      } else if (req.method === 'PATCH') {
        const patch = raw ? JSON.parse(raw) : {}
        result = rows.filter(hit)
        for (const r of result) Object.assign(r, patch)
      } else if (req.method === 'DELETE') {
        result = rows.filter(hit)
        tables.set(name, rows.filter((r) => !hit(r)))
      } else {
        return send(405, { message: 'method not allowed' })
      }

      const headers = {}
      if (prefer.includes('count=exact')) headers['Content-Range'] = result.length ? `0-${result.length - 1}/${result.length}` : '*/0'
      const representation = req.method === 'GET' || req.method === 'HEAD' || prefer.includes('return=representation')
      if (!representation) return send(req.method === 'POST' ? 201 : 204, undefined, headers)
      const out = result.map(project)
      if (wantsObject) {
        if (out.length !== 1) return send(406, { code: 'PGRST116', details: `The result contains ${out.length} rows`, hint: null, message: 'JSON object requested, multiple (or no) rows returned' })
        return send(status, out[0], headers)
      }
      return send(status, req.method === 'HEAD' ? undefined : out, headers)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    table,
    requests,
    close: () => new Promise((r) => (server.closeAllConnections?.(), server.close(r))),
  }
}
