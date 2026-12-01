// Forgot password (ask for a link by email) and reset password (the page that link opens).
// The link arrives as /reset-password#access_token=…&type=recovery from Supabase; the token is read
// once, removed from the address bar, and only ever sent to /api/auth/reset-password.
import React, { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertCircle, ArrowRight, CircleCheck, Eye, EyeOff, KeyRound, Lock, Mail, MailCheck } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { Wordmark } from '../components/Chrome'

const inputClass =
  'w-full rounded-2xl border border-line bg-bg/70 pl-10 pr-4 py-3 text-sm text-txt placeholder:text-faint focus:border-rose/60 focus:outline-none focus:ring-1 focus:ring-rose/40 transition'
const buttonClass =
  'mt-6 flex w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-rose to-violet py-3.5 text-sm font-medium text-bg shadow-lg shadow-violet/20 transition hover:opacity-95 disabled:opacity-50'

function Shell({ icon, title, intro, children }: { icon: React.ReactNode; title: string; intro: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-screen flex-col justify-between bg-bg text-txt">
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute top-1/4 left-1/2 h-[450px] w-[550px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-gradient-to-tr from-rose/15 via-violet/15 to-transparent blur-3xl" />
      </div>
      <header className="relative z-10 mx-auto flex w-full max-w-6xl items-center justify-between px-5 py-6">
        <Wordmark />
        <Link to="/login" className="text-sm text-mut transition hover:text-txt">
          ← Back to sign in
        </Link>
      </header>
      <main className="relative z-10 mx-auto my-auto w-full max-w-md px-5 py-8">
        <div className="rounded-3xl border border-line glass p-7 sm:p-9 shadow-2xl shadow-black/60">
          <div className="mb-8 text-center">
            <div className="mx-auto mb-3.5 grid h-12 w-12 place-items-center rounded-2xl border border-line bg-surface/80 text-rose shadow-inner shadow-rose/10">
              {icon}
            </div>
            <h1 className="text-3xl font-display tracking-tight text-txt">{title}</h1>
            <p className="mt-2 text-sm text-mut">{intro}</p>
          </div>
          {children}
        </div>
      </main>
      <footer className="relative z-10 py-6 text-center text-xs text-faint font-mono">
        One memory for every AI you use · copies on Walrus
      </footer>
    </div>
  )
}

function ErrorNote({ text }: { text: string }) {
  return (
    <div role="alert" className="mb-6 flex items-start gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-xs text-rose-200">
      <AlertCircle size={16} className="mt-0.5 shrink-0 text-rose-400" />
      <span>{text}</span>
    </div>
  )
}

const Spinner = ({ label }: { label: string }) => (
  <span className="inline-flex items-center gap-2">
    <span className="h-4 w-4 animate-spin rounded-full border-2 border-bg border-t-transparent" />
    {label}
  </span>
)

async function post(path: string, body: unknown, token?: string) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
    const data = await res.json().catch(() => ({}))
    return { status: res.status, error: data?.error as string | undefined, code: data?.code as string | undefined }
  } catch {
    return { status: 0, error: 'Could not reach Engram. Check your connection and try again.', code: undefined }
  }
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)
    const r = await post('/api/auth/forgot-password', { email: email.trim() })
    setLoading(false)
    if (r.status === 200) setSentTo(email.trim())
    else setError(r.error || 'Could not send the link. Try again in a moment.')
  }

  if (sentTo) {
    return (
      <Shell icon={<MailCheck size={24} />} title="Check your email" intro={<>If an account uses <span className="text-txt">{sentTo}</span>, a reset link is on its way.</>}>
        <p className="text-sm leading-relaxed text-mut">
          The link works once, for one hour. Nothing after a few minutes? Check your spam folder, make sure you typed the
          address you signed up with, or ask again.
        </p>
        <button type="button" onClick={() => setSentTo(null)} className="mt-6 w-full rounded-full border border-line py-3 text-sm text-txt transition hover:border-rose/50">
          Use a different email
        </button>
        <div className="mt-6 text-center text-xs text-mut">
          Remembered it?{' '}
          <Link to="/login" className="text-rose font-medium hover:underline">
            Sign in
          </Link>
        </div>
      </Shell>
    )
  }

  return (
    <Shell icon={<KeyRound size={24} />} title="Reset your password" intro="Enter the email you signed up with and we'll send you a link to choose a new password.">
      {error && <ErrorNote text={error} />}
      <form onSubmit={submit}>
        <label htmlFor="forgot-email" className="block text-xs font-mono tracking-wider text-mut uppercase mb-1.5">
          Email address
        </label>
        <div className="relative">
          <Mail size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
          <input id="forgot-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="alex@team.xyz" required className={inputClass} />
        </div>
        <button type="submit" disabled={loading} className={buttonClass}>
          {loading ? <Spinner label="Sending…" /> : <>Email me a reset link <ArrowRight size={15} /></>}
        </button>
      </form>
    </Shell>
  )
}

/** Reads the link Supabase sent once; an error in it (expired, used) or no token means the link can't be used. */
function readResetLink(): { token: string | null } {
  if (typeof window === 'undefined') return { token: null }
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''))
  if (params.get('error') || params.get('error_code')) return { token: null }
  return { token: params.get('access_token') }
}

export function ResetPasswordPage() {
  const { user, logout } = useAuth()
  const [link, setLink] = useState(readResetLink)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [show, setShow] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [state, setState] = useState<'form' | 'invalid' | 'done'>(link.token ? 'form' : 'invalid')

  // The token must not stay in the address bar or the browser history. A newer link opened in this
  // same tab only changes the #part, which doesn't reload the page, so read it again then.
  useEffect(() => {
    const clear = () => {
      if (window.location.hash) window.history.replaceState(null, '', window.location.pathname)
    }
    const onNewLink = () => {
      const next = readResetLink()
      setLink(next)
      setError(null)
      setState(next.token ? 'form' : 'invalid')
      clear()
    }
    clear()
    window.addEventListener('hashchange', onNewLink)
    return () => window.removeEventListener('hashchange', onNewLink)
  }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (password.length < 8 || password.length > 128) return setError('Use a new password of 8 to 128 characters.')
    if (password !== confirm) return setError('The two passwords are different.')
    setLoading(true)
    setError(null)
    const r = await post('/api/auth/reset-password', { password }, link.token || undefined)
    setLoading(false)
    if (r.status === 200) {
      setState('done')
      if (user) await logout() // this browser's old sign-in ended with the reset too
    } else if (r.code === 'RESET_LINK_INVALID') setState('invalid')
    else setError(r.error || 'Could not set the new password. Try again.')
  }

  if (state === 'invalid') {
    return (
      <Shell icon={<AlertCircle size={24} />} title="This link can't be used" intro="Reset links work once, for one hour, and only the newest one works.">
        <Link to="/forgot-password" className={buttonClass}>
          Send me a new link <ArrowRight size={15} />
        </Link>
      </Shell>
    )
  }

  if (state === 'done') {
    return (
      <Shell icon={<CircleCheck size={24} />} title="Password changed" intro="You're signed out everywhere. Sign in with your new password.">
        <p className="text-sm leading-relaxed text-mut">
          Apps you connected with keys keep working. If you think someone else had your password, disconnect them all in
          Settings after you sign in.
        </p>
        <Link to="/login" className={buttonClass}>
          Sign in <ArrowRight size={15} />
        </Link>
      </Shell>
    )
  }

  return (
    <Shell icon={<KeyRound size={24} />} title="Choose a new password" intro="Use 8 or more characters. You'll sign in with it next.">
      {error && <ErrorNote text={error} />}
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label htmlFor="reset-password" className="block text-xs font-mono tracking-wider text-mut uppercase mb-1.5">
            New password
          </label>
          <div className="relative">
            <Lock size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
            <input
              id="reset-password"
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={8}
              maxLength={128}
              required
              className={`${inputClass} pr-10`}
            />
            <button
              type="button"
              onClick={() => setShow(!show)}
              aria-label={show ? 'Hide password' : 'Show password'}
              className="absolute right-3.5 top-1/2 -translate-y-1/2 text-faint hover:text-txt transition"
            >
              {show ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
        </div>
        <div>
          <label htmlFor="reset-confirm" className="block text-xs font-mono tracking-wider text-mut uppercase mb-1.5">
            New password again
          </label>
          <div className="relative">
            <Lock size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
            <input
              id="reset-confirm"
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              required
              className={inputClass}
            />
          </div>
        </div>
        <button type="submit" disabled={loading} className={buttonClass}>
          {loading ? <Spinner label="Saving…" /> : <>Set new password <ArrowRight size={15} /></>}
        </button>
      </form>
    </Shell>
  )
}
