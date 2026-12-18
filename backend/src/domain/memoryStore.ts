import type { SessionPatch, SessionRow, SessionStatus } from './types.js';
import type { SessionStore } from './stateMachine.js';

/** In-memory SessionStore with the same compare-and-set semantics as the SQL UPDATE ... WHERE status. Used by tests. */
export class MemorySessionStore implements SessionStore {
  private rows = new Map<string, SessionRow>();

  seed(row: Partial<SessionRow> & { id: string }): SessionRow {
    const full: SessionRow = {
      status: 'CREATED', endReason: null, version: 0, createdAt: new Date(0),
      bothConnectedAt: null, startedAt: null, endsAt: null, endedAt: null, ...row,
    };
    this.rows.set(full.id, full);
    return full;
  }

  async get(id: string): Promise<SessionRow | null> {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  }

  async compareAndSetStatus(id: string, from: SessionStatus, to: SessionStatus, patch: SessionPatch) {
    // Single synchronous check+write == atomic, like one SQL statement.
    const r = this.rows.get(id);
    if (!r || r.status !== from) return null;
    const next: SessionRow = { ...r, ...patch, status: to, version: r.version + 1 };
    this.rows.set(id, next);
    return { ...next };
  }
}
