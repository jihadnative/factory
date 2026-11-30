/**
 * The event ledger is the single source of truth for what happened. The floor,
 * the histogram, playback and sound are all pure functions of this stream, so
 * nothing on screen moves unless something in the system moved.
 */

export type LedgerEventType =
  | "factory.created"
  | "factory.revised"
  | "order.created"
  | "order.completed"
  | "order.failed"
  | "order.cancelled"
  | "station.entered"
  | "station.completed"
  | "job.queued"
  | "job.started"
  | "job.progress"
  | "job.completed"
  | "job.failed"
  | "decision.requested"
  | "decision.resolved"
  | "event.awaited"
  | "event.received"
  | "artifact.shipped"
  | "artifact.accepted"
  | "artifact.rejected"
  | "budget.charged"
  | "budget.blocked"
  | "learning.recorded";

export interface LedgerEvent {
  seq: number;
  at: number;
  factoryId: string;
  type: LedgerEventType;
  orderId?: string | null;
  stationId?: string | null;
  machineId?: string | null;
  /** Small JSON payload. Large bodies live in artifacts. */
  data: Record<string, unknown>;
}

export type LedgerEventDraft = Omit<LedgerEvent, "seq" | "at" | "factoryId">;
