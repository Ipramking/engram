// Server-side security guardrails for Engram memories:
// 1. Secret scanner — blocks accidental storage of raw API keys, private keys, and tokens.
// 2. Prompt injection sanitizer — neutralizes control tags or instruction-override framing in recalled memories.

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'OpenAI / Anthropic / Groq API Key', regex: /\b(sk-[a-zA-Z0-9_-]{20,}|gsk_[a-zA-Z0-9_-]{20,})\b/ },
  { name: 'Stripe or Paystack Secret Key', regex: /\b(sk|rk)_(live|test)_[A-Za-z0-9]{20,}\b/ },
  { name: 'Flutterwave Secret Key', regex: /\bFLWSECK(_TEST)?-[A-Za-z0-9]{20,}/ },
  { name: 'GitHub Token', regex: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { name: 'npm Token', regex: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'Hugging Face Token', regex: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { name: 'Google Cloud / Firebase API Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Google OAuth Client Secret', regex: /\bGOCSPX-[A-Za-z0-9_-]{20,}/ },
  { name: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Neon API Key', regex: /\bnapi_[a-z0-9]{40,}\b/ },
  { name: 'SendGrid API Key', regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/ },
  { name: 'Telegram Bot Token', regex: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { name: 'Engram API Key', regex: /\beng_(usr|team|live)_[A-Za-z0-9_.-]{16,}/ },
  { name: 'Sui / Walrus Private Key', regex: /\bsuiprivkey1[a-z0-9]{45,}\b/ },
  { name: 'Private Key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/ },
  { name: 'Supabase Service Key / JWT', regex: /\b(sbp_[a-zA-Z0-9]{30,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/ },
  { name: 'Slack Token', regex: /\bxox[baprs]-[0-9a-zA-Z-]{15,}\b/ },
  { name: 'Database URL with a password', regex: /\b(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|redis|rediss|amqps?):\/\/[^\s:/@]+:[^\s@/]{3,}@/ },
]

export function scanForSecrets(text: string): { hasSecret: boolean; reason?: string } {
  if (!text || typeof text !== 'string') return { hasSecret: false }
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(text)) {
      return {
        hasSecret: true,
        reason: `Security policy violation: detected a raw ${rule.name}. Never store raw secrets or private keys in memory; store their config location instead (e.g. "API key is stored in Vercel Environment Variables").`,
      }
    }
  }
  return { hasSecret: false }
}

export function sanitizeMemoryText(text: string): string {
  if (!text || typeof text !== 'string') return ''
  return text
    .replace(/<\|im_start\|>|<\|im_end\|>|<\|endoftext\|>/gi, '')
    .replace(/<\/?(?:system|instruction|prompt|override)>/gi, '')
    .trim()
}

export function redactSensitiveUrl(url: string): string {
  if (!url || typeof url !== 'string') return ''
  return url
    .replace(/([?&]token=)[^&]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&]+/gi, '$1[REDACTED]')
    .replace(/([?&]secret=)[^&]+/gi, '$1[REDACTED]')
}

export function redactCredentials(input: string): string {
  if (!input || typeof input !== 'string') return ''
  let sanitized = redactSensitiveUrl(input)
  for (const rule of SECRET_PATTERNS) {
    sanitized = sanitized.replace(rule.regex, '[REDACTED_SECRET]')
  }
  return sanitized
}
