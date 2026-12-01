import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { getSupabaseAdmin } from './supabase.js'
import { getSigningSecret, getPreviousSigningSecret } from './token.js'

export interface PlanLimits {
  dailySaves: number
  maxTeamMembers: number
  maxRooms: number
  maxMemories: number
}

/**
 * Stand-in for "no limit". The database counter is a 32-bit integer, so the limit has to be a real number;
 * one billion saves a day can't be reached. Anything at or above this is shown as "Unlimited".
 */
export const UNLIMITED = 1_000_000_000

export const PLAN_LIMITS: Record<string, PlanLimits> = {
  // Granted by the operator to specific accounts (profiles.plan_tier); never self-serve.
  unlimited: {
    dailySaves: UNLIMITED,
    maxTeamMembers: 1000,
    maxRooms: 1000,
    maxMemories: UNLIMITED,
  },
  free_personal: {
    dailySaves: 50,
    maxTeamMembers: 1,
    maxRooms: 1,
    maxMemories: 5000,
  },
  free_team: {
    dailySaves: 150,
    maxTeamMembers: 3,
    maxRooms: 3,
    maxMemories: 15000,
  },
  pro: {
    dailySaves: 5000,
    maxTeamMembers: 1000,
    maxRooms: 100,
    maxMemories: 100000,
  },
}

export function hashKey(secret: string): string {
  const salt = getSigningSecret()
  return createHmac('sha256', salt).update(secret).digest('hex')
}

export function generateApiKey(scope: string = 'personal') {
  const randomPart = randomBytes(24).toString('base64url')
  const rawKey = `eng_${scope === 'personal' ? 'usr' : 'team'}_${randomPart}`
  const keyPrefix = rawKey.slice(0, 14)
  const keyHash = hashKey(rawKey)
  return { rawKey, keyPrefix, keyHash }
}

export function getTodayStr(): string {
  return new Date().toISOString().slice(0, 10)
}

// In-memory fallback for serverless environments when Supabase is unavailable
const memProfiles = new Map<string, any>()
const memApiKeys = new Map<string, any>()
const memTeams = new Map<string, any>()
const memTeamMembers = new Map<string, any[]>()
const memUsage = new Map<string, any>()

export async function getProfile(userId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data } = await supabase.from('profiles').select('*').eq('id', userId).single()
    if (data) return data
  }
  return memProfiles.get(userId) || null
}

export async function createProfile(id: string, email: string, name?: string, planTier: string = 'free_personal') {
  const supabase = getSupabaseAdmin()
  const displayName = name || email.split('@')[0]
  if (supabase) {
    const { data } = await supabase.from('profiles').upsert({
      id,
      email,
      name: displayName,
      plan_tier: planTier,
    }).select().single()
    if (data) return data
  }
  const profile = { id, email, name: displayName, plan_tier: planTier }
  memProfiles.set(id, profile)
  return profile
}

export async function createApiKey(opts: {
  userId: string
  name: string
  scope: string
  teamId?: string
  room?: string
  permissions?: KeyPermissions
}) {
  if (opts.scope === 'team') {
    if (!opts.teamId) throw new Error('teamId is required for team scope keys.')
    const isMember = await isTeamMember(opts.userId, opts.teamId)
    if (!isMember) {
      throw new Error('Forbidden: you must be an active member of this team to generate a team key.')
    }
  }

  const { rawKey, keyPrefix, keyHash } = generateApiKey(opts.scope)
  const room = opts.room || 'my-space'
  const id = randomUUID()

  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data, error } = await supabase.from('api_keys').insert({
      id,
      user_id: opts.userId,
      team_id: opts.teamId || null,
      name: opts.name,
      key_prefix: keyPrefix,
      key_hash: keyHash,
      scope: opts.scope,
      room,
      is_active: true,
      // Only sent when narrowed, so this keeps working before the permissions column exists.
      ...(opts.permissions && opts.permissions !== 'read_write' ? { permissions: opts.permissions } : {}),
    }).select().single()
    if (!error && data) return { ...data, rawKey }
    // Never fall back to memory in production: a key that isn't stored would die on the next cold start.
    console.error('[db] createApiKey failed:', error?.message)
    throw new Error('Could not save the key. Try again in a moment.')
  }

  const record = {
    id,
    user_id: opts.userId,
    team_id: opts.teamId || null,
    name: opts.name,
    key_prefix: keyPrefix,
    key_hash: keyHash,
    scope: opts.scope,
    room,
    is_active: true,
    created_at: new Date().toISOString(),
  }
  memApiKeys.set(keyHash, record)
  return { ...record, rawKey }
}

export async function listApiKeys(userId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data } = await supabase
      .from('api_keys')
      .select('id, name, key_prefix, scope, room, is_active, created_at, last_used_at, team_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
    if (data) return data
  }
  return Array.from(memApiKeys.values()).filter((k) => k.user_id === userId && k.is_active)
}

export async function validateApiKey(rawKey: string) {
  const currentHash = hashKey(rawKey)
  const hashes = [currentHash]

  const prevSecret = getPreviousSigningSecret()
  if (prevSecret) {
    hashes.push(createHmac('sha256', prevSecret).update(rawKey).digest('hex'))
  }

  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL)
  if (!isProd) {
    const devFallbackHash = createHmac('sha256', 'engram-key-salt-default').update(rawKey).digest('hex')
    if (!hashes.includes(devFallbackHash)) {
      hashes.push(devFallbackHash)
    }
  }

  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data: rows } = await supabase
      .from('api_keys')
      .select('*')
      .in('key_hash', hashes)
      .eq('is_active', true)
      .limit(1)
    const data = rows?.[0]
    if (data) {
      supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', data.id).then()
      return data
    }
  }

  for (const h of hashes) {
    const row = memApiKeys.get(h)
    if (row && row.is_active) {
      row.last_used_at = new Date().toISOString()
      return row
    }
  }
  return null
}

export type KeyPermissions = 'read_write' | 'read' | 'save'

/** The key row for a live key's id (or null), recording usage like isApiKeyActive. */
export async function getApiKeyRow(keyId: string): Promise<any | null> {
  if (!keyId) return null
  const supabase = getSupabaseAdmin()
  if (!supabase) {
    // Local development and tests run without a database: use the in-memory keys.
    for (const [, v] of memApiKeys) if (v.id === keyId) return v
    return null
  }
  const { data, error } = await supabase.from('api_keys').select('*').eq('id', keyId).maybeSingle()
  if (error || !data) return null
  if (data.is_active) {
    supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyId).then()
  }
  return data
}

export async function isApiKeyActive(keyId: string): Promise<boolean> {
  if (!keyId) return false
  if (keyId === 'live') {
    // Only permit synthetic 'live' kid in non-production environments
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL)
    return !isProd
  }

  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data, error } = await supabase
      .from('api_keys')
      .select('is_active')
      .eq('id', keyId)
      .maybeSingle()
    if (!error && data) {
      if (data.is_active) {
        // Live keys never pass through validateApiKey, so record usage here for the dashboard's "last used".
        supabase.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', keyId).then()
      }
      return Boolean(data.is_active)
    }
  }

  for (const [, v] of memApiKeys) {
    if (v.id === keyId) {
      return Boolean(v.is_active)
    }
  }

  return false
}

export async function revokeApiKey(keyId: string, userId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { error } = await supabase
      .from('api_keys')
      .update({ is_active: false })
      .eq('id', keyId)
      .eq('user_id', userId)
    if (!error) return true
  }
  for (const [, v] of memApiKeys) {
    if (v.id === keyId && v.user_id === userId) {
      v.is_active = false
      return true
    }
  }
  return false
}

export async function createTeam(name: string, ownerId: string, ownerEmail: string) {
  const teamId = randomUUID()
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data: team, error } = await supabase
      .from('teams')
      .insert({ id: teamId, name, owner_id: ownerId, plan_tier: 'free_team' })
      .select().single()
    if (!error && team) {
      await supabase.from('team_members').insert({
        id: randomUUID(),
        team_id: teamId,
        user_id: ownerId,
        email: ownerEmail,
        role: 'owner',
        status: 'active',
      })
      return team
    }
  }
  const team = { id: teamId, name, owner_id: ownerId, plan_tier: 'free_team', created_at: new Date().toISOString() }
  memTeams.set(teamId, team)
  memTeamMembers.set(teamId, [
    { id: randomUUID(), team_id: teamId, user_id: ownerId, email: ownerEmail, role: 'owner', status: 'active' },
  ])
  return team
}

/** Invites are stored by email; attach them to the account the first time that person shows up. */
export async function linkInvites(userId: string) {
  const supabase = getSupabaseAdmin()
  if (!supabase || !userId) return
  const profile = await getProfile(userId)
  const email = profile?.email?.toLowerCase()
  if (!email) return
  await supabase.from('team_members').update({ user_id: userId, status: 'active' }).eq('email', email).is('user_id', null)
}

export async function listTeams(userId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    await linkInvites(userId).catch(() => {})
    const { data } = await supabase
      .from('team_members')
      .select('team_id, role, teams(id, name, owner_id, plan_tier, created_at)')
      .eq('user_id', userId)
    // A membership whose team row is gone would otherwise reach the dashboard as an object with no id or name.
    if (data) return data.filter((d: any) => d.teams).map((d: any) => ({ ...d.teams, role: d.role }))
  }
  const out: any[] = []
  for (const [tid, members] of memTeamMembers) {
    const m = members.find((x) => x.user_id === userId)
    if (m && memTeams.has(tid)) {
      out.push({ ...memTeams.get(tid), role: m.role })
    }
  }
  return out
}

/** A team's plan (free_team unless the team row says otherwise). */
export async function getTeamPlanTier(teamId: string): Promise<string> {
  const supabase = getSupabaseAdmin()
  if (supabase && teamId) {
    const { data } = await supabase.from('teams').select('plan_tier').eq('id', teamId).maybeSingle()
    if (data?.plan_tier && PLAN_LIMITS[data.plan_tier]) return data.plan_tier
  }
  const local = memTeams.get(teamId)?.plan_tier
  return local && PLAN_LIMITS[local] ? local : 'free_team'
}

export async function listTeamMembers(teamId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data } = await supabase.from('team_members').select('*').eq('team_id', teamId)
    if (data) return data
  }
  return memTeamMembers.get(teamId) || []
}

export async function isTeamMember(userId: string, teamId: string): Promise<boolean> {
  if (!userId || !teamId) return false
  const isActive = (ms: any[]) => ms.some((m: any) => m.user_id === userId && m.status === 'active')
  if (isActive(await listTeamMembers(teamId))) return true
  await linkInvites(userId).catch(() => {})
  return isActive(await listTeamMembers(teamId))
}

export async function addTeamMember(opts: {
  teamId: string
  requesterId: string
  email: string
  role?: string
}) {
  const members = await listTeamMembers(opts.teamId)
  const requester = members.find((m: any) => m.user_id === opts.requesterId)
  if (!requester || (requester.role !== 'owner' && requester.role !== 'admin')) {
    throw new Error('Only team owners or admins can invite new members.')
  }
  if (members.some((m: any) => m.email.toLowerCase() === opts.email.toLowerCase())) {
    throw new Error('This user is already a member of this team.')
  }
  const seats = (PLAN_LIMITS[await getTeamPlanTier(opts.teamId)] || PLAN_LIMITS.free_team).maxTeamMembers
  if (members.length >= seats) {
    throw new Error(`This team has used all ${seats} of its seats. Remove someone before inviting another person.`)
  }

  // Invites can never create owners, and only an owner can appoint an admin.
  const role = opts.role === 'admin' && requester.role === 'owner' ? 'admin' : 'member'
  const memberId = randomUUID()
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data: invitee } = await supabase.from('profiles').select('id').eq('email', opts.email.toLowerCase()).maybeSingle()
    const { data, error } = await supabase.from('team_members').insert({
      id: memberId,
      team_id: opts.teamId,
      user_id: invitee?.id || null,
      email: opts.email.toLowerCase(),
      role,
      status: 'active',
    }).select().single()
    if (!error && data) return data
  }
  const invitee = [...memProfiles.values()].find((p) => p.email?.toLowerCase() === opts.email.toLowerCase())
  const newMember = {
    id: memberId,
    team_id: opts.teamId,
    user_id: invitee?.id || null,
    email: opts.email.toLowerCase(),
    role,
    status: 'active',
    joined_at: new Date().toISOString(),
  }
  const list = memTeamMembers.get(opts.teamId) || []
  list.push(newMember)
  memTeamMembers.set(opts.teamId, list)
  return newMember
}

/** An error the API can turn into an HTTP status. */
export class TeamError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}

/** Revokes a person's keys for one team, so a removed member's apps lose access with them. */
async function revokeTeamKeys(teamId: string, userId: string | null | undefined) {
  if (!userId) return
  const supabase = getSupabaseAdmin()
  if (supabase) {
    await supabase.from('api_keys').update({ is_active: false }).eq('team_id', teamId).eq('user_id', userId)
    return
  }
  for (const k of memApiKeys.values()) if (k.team_id === teamId && k.user_id === userId) k.is_active = false
}

async function deleteMemberRow(teamId: string, memberId: string) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { error } = await supabase.from('team_members').delete().eq('id', memberId).eq('team_id', teamId)
    if (error) throw new TeamError('Could not update the team. Try again.', 500)
    return
  }
  memTeamMembers.set(teamId, (memTeamMembers.get(teamId) || []).filter((m) => m.id !== memberId))
}

/**
 * Removes someone from a team. Owners can remove anyone but themselves, admins can remove members,
 * and anyone but the owner can remove themselves (leaving). Their keys for the team are revoked.
 */
export async function removeTeamMember(opts: { teamId: string; requesterId: string; memberId: string }) {
  const members = await listTeamMembers(opts.teamId)
  const requester = members.find((m: any) => m.user_id === opts.requesterId && m.status === 'active')
  if (!requester) throw new TeamError('You are not a member of this team.', 403)
  const target = members.find((m: any) => m.id === opts.memberId)
  if (!target) throw new TeamError('That person is not in this team.', 404)
  if (target.role === 'owner') throw new TeamError("The team owner can't be removed. Delete the team instead.", 403)
  const self = target.id === requester.id
  const allowed = self || requester.role === 'owner' || (requester.role === 'admin' && target.role === 'member')
  if (!allowed) throw new TeamError('Only the team owner, or an admin removing a member, can do that.', 403)
  await deleteMemberRow(opts.teamId, target.id)
  await revokeTeamKeys(opts.teamId, target.user_id)
  return { removed: target.email as string, self }
}

/** Leaves a team (anyone but the owner). */
export async function leaveTeam(teamId: string, userId: string) {
  const members = await listTeamMembers(teamId)
  const me = members.find((m: any) => m.user_id === userId)
  if (!me) throw new TeamError('You are not a member of this team.', 403)
  if (me.role === 'owner') throw new TeamError("Owners can't leave their own team. Delete the team instead.", 403)
  return removeTeamMember({ teamId, requesterId: userId, memberId: me.id })
}

/**
 * Deletes a team and everything in it: members, team keys and team memories (database cascades).
 * Owner only, and the team's name must be typed to confirm.
 */
export async function deleteTeam(opts: { teamId: string; requesterId: string; confirmName: string }) {
  const supabase = getSupabaseAdmin()
  const team = supabase
    ? (await supabase.from('teams').select('id, name, owner_id').eq('id', opts.teamId).maybeSingle()).data
    : memTeams.get(opts.teamId)
  if (!team) throw new TeamError('Team not found.', 404)
  if (team.owner_id !== opts.requesterId) throw new TeamError('Only the team owner can delete the team.', 403)
  if (String(opts.confirmName || '').trim() !== team.name) throw new TeamError('Type the team name exactly to confirm.', 400)
  if (supabase) {
    // Usage counters aren't linked by foreign key; everything else cascades from the team row.
    await supabase.from('usage_daily').delete().eq('entity_type', 'team').eq('entity_id', opts.teamId)
    const { error } = await supabase.from('teams').delete().eq('id', opts.teamId)
    if (error) throw new TeamError('Could not delete the team. Try again.', 500)
  } else {
    memTeams.delete(opts.teamId)
    memTeamMembers.delete(opts.teamId)
    for (const k of memApiKeys.values()) if (k.team_id === opts.teamId) k.is_active = false
  }
  return { deleted: team.name as string }
}

export async function getUsage(entityType: string, entityId: string, dateStr: string = getTodayStr()) {
  const supabase = getSupabaseAdmin()
  if (supabase) {
    const { data } = await supabase
      .from('usage_daily')
      .select('*')
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .eq('date', dateStr)
      .single()
    if (data) return data
  }
  const k = `${entityType}:${entityId}:${dateStr}`
  return memUsage.get(k) || { entity_type: entityType, entity_id: entityId, date: dateStr, saves_count: 0, recalls_count: 0 }
}

export function getQuotaResetMetadata() {
  const now = new Date()
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0))
  const resetAt = Math.floor(midnight.getTime() / 1000)
  const secondsUntilReset = Math.max(0, Math.floor((midnight.getTime() - now.getTime()) / 1000))
  return { resetAt, secondsUntilReset }
}

export async function checkAndIncrementUsage(opts: {
  entityType: string
  entityId: string
  operation: 'save' | 'recall'
  planTier?: string
}) {
  const tier = opts.planTier || (opts.entityType === 'user' ? 'free_personal' : 'free_team')
  const limits = PLAN_LIMITS[tier] || PLAN_LIMITS.free_personal
  const dateStr = getTodayStr()
  const { resetAt, secondsUntilReset } = getQuotaResetMetadata()
  const quotaError = (current: number) => {
    const err: any = new Error(
      `Daily memory save limit (${limits.dailySaves} saves/day) reached for this ${opts.entityType}. Quota resets at midnight UTC.`
    )
    err.code = 'DAILY_QUOTA_EXCEEDED'
    err.limit = limits.dailySaves
    err.current = current
    err.resetAt = resetAt
    err.secondsUntilReset = secondsUntilReset
    return err
  }

  // Atomic path (migration 20261104): one locked UPDATE, so concurrent saves can't overshoot.
  const admin = getSupabaseAdmin()
  if (admin) {
    const { data, error } = await admin.rpc('increment_usage', {
      p_entity_type: opts.entityType,
      p_entity_id: opts.entityId,
      p_date: dateStr,
      p_saves: opts.operation === 'save' ? 1 : 0,
      p_recalls: opts.operation === 'recall' ? 1 : 0,
      p_save_limit: limits.dailySaves,
    })
    const row = Array.isArray(data) ? data[0] : data
    if (!error && row) {
      if (!row.allowed) throw quotaError(row.saves_count)
      return
    }
    // Function not installed yet: fall through to the read-then-write path below.
  }

  const current = await getUsage(opts.entityType, opts.entityId, dateStr)

  if (opts.operation === 'save' && current.saves_count >= limits.dailySaves) {
    throw quotaError(current.saves_count)
  }

  const newSaves = current.saves_count + (opts.operation === 'save' ? 1 : 0)
  const newRecalls = current.recalls_count + (opts.operation === 'recall' ? 1 : 0)

  const supabase = getSupabaseAdmin()
  if (supabase) {
    await supabase.from('usage_daily').upsert({
      entity_type: opts.entityType,
      entity_id: opts.entityId,
      date: dateStr,
      saves_count: newSaves,
      recalls_count: newRecalls,
    }, { onConflict: 'entity_type,entity_id,date' })
  } else {
    const k = `${opts.entityType}:${opts.entityId}:${dateStr}`
    memUsage.set(k, {
      entity_type: opts.entityType,
      entity_id: opts.entityId,
      date: dateStr,
      saves_count: newSaves,
      recalls_count: newRecalls,
    })
  }

  return {
    saves: newSaves,
    recalls: newRecalls,
    limit: limits.dailySaves,
    remaining: Math.max(0, limits.dailySaves - newSaves),
    resetAt,
    secondsUntilReset,
  }
}
