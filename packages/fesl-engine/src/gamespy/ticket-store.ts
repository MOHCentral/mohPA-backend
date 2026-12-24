export interface GsPreauthRecord {
  ticket: string;
  challenge: string;
  lkey: string;
  userId: string | number;
  username: string;
  createdAt: number;
}

const PREAUTH_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_PREAUTH_TICKETS = 10_000;
const tickets = new Map<string, GsPreauthRecord>();

function pruneExpiredTickets(now = Date.now()): void {
  for (const [key, rec] of tickets) {
    if (now - rec.createdAt > PREAUTH_TTL_MS) {
      tickets.delete(key);
    }
  }
}

export function saveGsPreauth(record: Omit<GsPreauthRecord, 'createdAt'>): GsPreauthRecord {
  const now = Date.now();
  if (tickets.size >= MAX_PREAUTH_TICKETS) {
    pruneExpiredTickets(now);
    if (tickets.size >= MAX_PREAUTH_TICKETS) {
      const oldestKey = tickets.keys().next().value;
      if (oldestKey !== undefined) tickets.delete(oldestKey);
    }
  }
  const stored: GsPreauthRecord = { ...record, createdAt: now };
  tickets.set(record.ticket, stored);
  return stored;
}

export function getGsPreauth(ticket: string): GsPreauthRecord | undefined {
  const rec = tickets.get(ticket);
  if (!rec) return undefined;
  if (Date.now() - rec.createdAt > PREAUTH_TTL_MS) {
    tickets.delete(ticket);
    return undefined;
  }
  return rec;
}

export function toGsNumericId(id: string | number): number {
  if (typeof id === 'number' && Number.isFinite(id) && id > 0) {
    return Math.floor(id);
  }
  const asString = String(id);
  if (/^\d+$/.test(asString)) {
    return parseInt(asString, 10) || 1;
  }
  let hash = 0;
  for (let i = 0; i < asString.length; i++) {
    hash = (Math.imul(31, hash) + asString.charCodeAt(i)) | 0;
  }
  return (hash >>> 0) % 2000000000 || 1;
}
