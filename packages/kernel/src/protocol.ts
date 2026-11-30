import type { DecisionRequest, Learning } from "./attention.js";
import type { OrderStatus, WorkOrder } from "./engine.js";
import type { LedgerEvent } from "./events.js";
import type { FactorySpec, MachineSpec } from "./spec.js";

/** Wire types shared by the control plane, the web client and runners. */

export interface JobTicket {
  id: string;
  factoryId: string;
  orderId: string;
  stationId: string;
  tokenId: string;
  purpose: "produce" | "evaluate";
  machine: MachineSpec;
  brief: string;
  attempt: number;
  /** Runner must heartbeat before this or the job is re-queued. */
  leaseUntil: number;
}

export interface JobProgress {
  note: string;
}

export interface JobResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  usage?: { inputTokens?: number; outputTokens?: number; usd?: number };
  /** Harness transcript/log, stored as a run record. */
  transcript?: string;
}

export interface Artifact {
  id: string;
  factoryId: string;
  orderId: string;
  stationId: string;
  kind: string;
  title: string;
  status: "shipped" | "accepted" | "rejected";
  createdAt: number;
  /** Present when fetched individually. */
  content?: string;
}

export interface OrderSummary {
  id: string;
  factoryId: string;
  lineId: string;
  title: string;
  status: OrderStatus;
  createdAt: number;
  updatedAt: number;
  artifacts: string[];
  failure?: string;
}

export interface MachineStatus {
  id: string;
  name: string;
  form: MachineSpec["form"];
  color: string;
  mandate: string;
  state: "idle" | "queued" | "running";
  since?: number;
  note?: string;
  orderTitle?: string;
}

export interface FactorySnapshot {
  spec: FactorySpec;
  version: number;
  orders: OrderSummary[];
  decisions: DecisionRequest[];
  artifacts: Artifact[];
  machines: MachineStatus[];
  learnings: Learning[];
  spentTodayUsd: number;
  events: LedgerEvent[];
}

export interface FactoryListing {
  id: string;
  name: string;
  charter: string;
  version: number;
  createdAt: number;
}

export function summarizeOrder(o: WorkOrder): OrderSummary {
  return {
    id: o.id,
    factoryId: o.factoryId,
    lineId: o.lineId,
    title: o.title,
    status: o.status,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    artifacts: o.artifacts,
    failure: o.failure,
  };
}

/** Messages pushed over the world WebSocket. */
export type LiveMessage =
  | { type: "event"; event: LedgerEvent }
  | { type: "hello"; at: number };
