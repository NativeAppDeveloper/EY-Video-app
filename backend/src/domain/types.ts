export const SESSION_STATUSES = [
  'CREATED', 'WAITING', 'ACTIVE', 'ENDING', 'ENDED', 'NO_SHOW', 'FAILED', 'CANCELLED',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const END_REASONS = [
  'COMPLETED', 'NO_SHOW', 'USER_LEFT', 'DISCONNECT_TIMEOUT', 'RECORDING_FAILED', 'SERVER_ERROR', 'ADMIN',
] as const;
export type EndReason = (typeof END_REASONS)[number];

/** Minimal session shape the state machine needs. Phase 2 maps the Prisma row onto this. */
export interface SessionRow {
  id: string;
  status: SessionStatus;
  endReason: EndReason | null;
  version: number;
  createdAt: Date;
  bothConnectedAt: Date | null;
  startedAt: Date | null;
  endsAt: Date | null;
  endedAt: Date | null;
}

export type SessionPatch = Partial<
  Pick<SessionRow, 'endReason' | 'bothConnectedAt' | 'startedAt' | 'endsAt' | 'endedAt'>
>;
