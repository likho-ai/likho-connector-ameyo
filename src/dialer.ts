/**
 * The dialer's reporting database (PostgreSQL), read only: which calls there are and what is
 * known about each. The SQL is a file of the installation (queries/calls.local.sql, …), because
 * the tables and the campaigns are the company's; this module only fixes the columns a query
 * must return:
 *
 *   crt_object_id   the interaction's id (one recording per interaction)      required
 *   call_id         the leg's id                                               optional
 *   call_time       when the call happened, as the dialer writes it (text)     optional
 *   campaign, agent, disposition, talk_seconds, phone                          optional
 *   any other column                                                           kept as an attribute
 *
 * calls.sql takes $1 = the cursor's call_time (the last call taken, at full precision), $2 = the
 * batch size and $3 = the cursor's call_id ('' when not known), and returns the calls after
 * (call_time, call_id), ordered by both: calls in the same second are not lost when a batch ends
 * among them. A query without $3 is still run, with $1 and $2 only, as before.
 * call.sql takes $1 = a crt_object_id.
 * crt.sql takes $1 = one leg's call_id and returns its interaction's crt_object_id (one column, one
 * row): reports show call ids, and the recording is filed under the interaction.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

export interface CallRecord {
  crtObjectId: string;
  callId: string;
  callTime: string;
  campaign: string;
  agent: string;
  disposition: string;
  talkSeconds: number;
  phone: string;
  /** Every other column of the row, as text. */
  extra: Record<string, string>;
}

const KNOWN = new Set([
  'crt_object_id',
  'call_id',
  'call_time',
  'campaign',
  'agent',
  'disposition',
  'talk_seconds',
  'phone',
]);

/** Turns a row of the contract above into a CallRecord. */
export function toCall(row: Record<string, unknown>): CallRecord | null {
  const id = text(row.crt_object_id);
  if (!id) return null;
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(row)) {
    if (KNOWN.has(key) || value == null) continue;
    const t = text(value);
    if (t) extra[key] = t;
  }
  return {
    crtObjectId: id,
    callId: text(row.call_id),
    callTime: text(row.call_time),
    campaign: text(row.campaign),
    agent: text(row.agent),
    disposition: text(row.disposition),
    talkSeconds: Number(row.talk_seconds ?? 0) || 0,
    phone: text(row.phone),
    extra,
  };
}

function text(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

/** Keeps only the last `digits` of a phone number; 0 = nothing at all. */
export function maskPhone(phone: string, digits: number): string {
  const only = phone.replace(/\D/g, '');
  if (!only || digits <= 0) return '';
  return '…' + only.slice(-digits);
}

/** Where the schedule (or a backfill) is: after this call. */
export interface Cursor {
  /** The call_time text of the last call taken ('' = from the beginning). */
  time: string;
  /** Its call_id ('' = every call at `time` was taken: a cursor stored before ids were kept). */
  id: string;
}

/** Reads a stored cursor: JSON {time, id}, or the bare call_time text of earlier versions. */
export function parseCursor(value: string): Cursor {
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value) as Partial<Cursor>;
      return { time: String(parsed.time ?? ''), id: String(parsed.id ?? '') };
    } catch {
      // not JSON after all: a call_time
    }
  }
  return { time: value, id: '' };
}

/** The text a cursor is stored as (a bare call_time when there is no id, as before). */
export function formatCursor(cursor: Cursor): string {
  return cursor.id ? JSON.stringify({ time: cursor.time, id: cursor.id }) : cursor.time;
}

export interface DialerDb {
  callsSince(cursor: Cursor, limit: number): Promise<CallRecord[]>;
  call(crtObjectId: string): Promise<CallRecord | null>;
  /** The interaction (crt_object_id) a leg's call_id belongs to, or null. */
  crtOfCall(callId: string): Promise<string | null>;
  close(): Promise<void>;
}

/** Opens the dialer's database with the queries read from their files. */
export function openDialerDb(
  url: string,
  callsQueryFile: string,
  callQueryFile: string,
  crtQueryFile: string,
): DialerDb {
  const pool = new pg.Pool({ connectionString: url, max: 2, statement_timeout: 60_000 });
  const callsQuery = readFileSync(callsQueryFile, 'utf8');
  const callQuery = readFileSync(callQueryFile, 'utf8');
  const crtQuery = readFileSync(crtQueryFile, 'utf8');
  const callsTakesId = /\$3(?!\d)/.test(callsQuery);
  return {
    async callsSince(cursor, limit) {
      const params = callsTakesId ? [cursor.time, limit, cursor.id] : [cursor.time, limit];
      const result = await pool.query(callsQuery, params);
      return result.rows
        .map((row) => toCall(row as Record<string, unknown>))
        .filter((c): c is CallRecord => c !== null);
    },
    async call(crtObjectId) {
      const result = await pool.query(callQuery, [crtObjectId]);
      const row = result.rows[0];
      return row ? toCall(row as Record<string, unknown>) : null;
    },
    async crtOfCall(callId) {
      const result = await pool.query(crtQuery, [callId]);
      const value = result.rows[0] ? Object.values(result.rows[0])[0] : null;
      return value ? String(value).trim() || null : null;
    },
    close: () => pool.end(),
  };
}
