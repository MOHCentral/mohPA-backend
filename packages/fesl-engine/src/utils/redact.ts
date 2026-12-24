const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'pass',
  'currentpassword',
  'newpassword',
  'passwordhash',
  'secret',
  'secretkey',
  'token',
  'authtoken',
  'telemetrytoken',
  'authorization',
  'turnstiletoken',
  'encryptedinfo',
  'lkey',
  'lt',
  'proof',
  'response',
  'sesskey',
  'ticket',
  'partnerchallenge',
  'sig',
  'jwt',
  'jwttoken',
  'internalapikey',
  'masterkey',
  'writekey',
  'readkey',
]);

function normalizeKey(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(normalizeKey(key));
}

function redactValue(value: unknown): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const isPreAuth = record.TXN === 'GameSpyPreAuth' || record.txn === 'GameSpyPreAuth';
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const norm = normalizeKey(k);
      if (isSensitiveKey(k) || (isPreAuth && norm === 'challenge')) {
        out[k] = REDACTED;
      } else {
        out[k] = redactValue(v);
      }
    }
    return out;
  }
  return value;
}

/**
 * Returns a deep clone with credentials and session secrets replaced.
 * Does not mutate the input.
 */
export function redactSensitive<T>(value: T): T {
  return redactValue(value) as T;
}

const FESL_SENSITIVE_KV =
  /(^|[;\n\r&])((?:password|passwd|pass|currentPassword|newPassword|passwordHash|secretKey|secret|token|authtoken|telemetryToken|authorization|turnstileToken|encryptedInfo|lkey|lt|proof|response|sesskey|ticket|partnerChallenge|sig|jwt)[^=\n\r;]*?)=([^\n\r;&]*)/gi;

const GAMESPY_SENSITIVE_KV =
  /\\(password|passwd|pass|secretKey|secret|token|authtoken|telemetryToken|authorization|lkey|lt|proof|response|sesskey|ticket|sig|encryptedInfo)\\[^\\]*/gi;

/**
 * Redacts credential fields in FESL key=value and GameSpy \\key\\value dumps.
 */
export function redactSensitiveString(text: string): string {
  if (!text) return text;
  return text
    .replace(FESL_SENSITIVE_KV, '$1$2=[REDACTED]')
    .replace(GAMESPY_SENSITIVE_KV, '\\$1\\[REDACTED]');
}
