import type { LedgerEvent } from "./events.js";
import type { FactorySpec } from "./spec.js";

/**
 * The floor is what you see on your phone: factories, their production lines,
 * machines at work and the output they have accumulated. It is derived only
 * from the ledger, so replaying the ledger up to any moment reproduces the
 * floor exactly as it was then.
 */

export interface FloorJob {
  orderId: string;
  stationId: string;
  machineId: string;
  state: "queued" | "running";
  since: number;
  note?: string;
}

export interface FloorLine {
  id: string;
  name: string;
  stations: { id: string; type: string; label: string; machineId?: string }[];
  /** Work orders currently on this line. */
  active: number;
}

export interface FloorFactory {
  id: string;
  name: string;
  lines: FloorLine[];
  jobs: FloorJob[];
  waitingDecisions: number;
  /** Open decisions placed at the station that asked. */
  decisions: { orderId: string; stationId: string }[];
  shipped: number;
  accepted: number;
  /** Work order id → line and current station, for placing orders on lanes. */
  orders: Record<string, { lineId: string; station?: string; status: string; title: string }>;
}

export interface Floor {
  at: number;
  factories: FloorFactory[];
}

export function emptyFactory(spec: FactorySpec): FloorFactory {
  return {
    id: spec.id,
    name: spec.name,
    lines: spec.lines.map((l) => ({
      id: l.id,
      name: l.name,
      active: 0,
      stations: l.stations.map((s) => ({
        id: s.id,
        type: s.type,
        label: s.label ?? s.id,
        machineId: s.type === "machine" ? s.machine : s.type === "gate" ? s.evaluator : undefined,
      })),
    })),
    jobs: [],
    waitingDecisions: 0,
    decisions: [],
    shipped: 0,
    accepted: 0,
    orders: {},
  };
}

/** Apply a single event to a factory's floor. Mutates and returns it. */
export function applyToFloor(f: FloorFactory, e: LedgerEvent): FloorFactory {
  const orderId = e.orderId ?? "";
  switch (e.type) {
    case "order.created":
      f.orders[orderId] = {
        lineId: String(e.data.lineId ?? ""),
        status: "running",
        title: String(e.data.title ?? ""),
      };
      break;
    case "station.entered":
      if (f.orders[orderId]) f.orders[orderId].station = e.stationId ?? undefined;
      break;
    case "job.queued":
      f.jobs.push({
        orderId,
        stationId: e.stationId ?? "",
        machineId: e.machineId ?? "",
        state: "queued",
        since: e.at,
      });
      break;
    case "job.started": {
      const j = f.jobs.find((x) => x.orderId === orderId && x.stationId === e.stationId);
      if (j) {
        j.state = "running";
        j.since = e.at;
      }
      break;
    }
    case "job.progress": {
      const j = f.jobs.find((x) => x.orderId === orderId && x.stationId === e.stationId);
      if (j && typeof e.data.note === "string") j.note = e.data.note;
      break;
    }
    case "job.completed":
    case "job.failed":
      f.jobs = f.jobs.filter((x) => !(x.orderId === orderId && x.stationId === e.stationId));
      break;
    case "decision.requested":
      f.decisions.push({ orderId, stationId: e.stationId ?? "" });
      break;
    case "decision.resolved": {
      const i = f.decisions.findIndex((d) => d.orderId === orderId && d.stationId === e.stationId);
      if (i >= 0) f.decisions.splice(i, 1);
      break;
    }
    case "artifact.shipped":
      f.shipped += 1;
      break;
    case "artifact.accepted":
      f.accepted += 1;
      break;
    case "order.completed":
    case "order.failed":
    case "order.cancelled":
      if (f.orders[orderId]) f.orders[orderId].status = e.type.slice(6);
      f.jobs = f.jobs.filter((x) => x.orderId !== orderId);
      f.decisions = f.decisions.filter((d) => d.orderId !== orderId);
      break;
  }
  f.waitingDecisions = f.decisions.length;
  for (const line of f.lines) {
    line.active = Object.values(f.orders).filter(
      (o) => o.lineId === line.id && (o.status === "running" || o.status === "waiting"),
    ).length;
  }
  return f;
}

export function deriveFloor(specs: FactorySpec[], events: LedgerEvent[], upTo = Infinity): Floor {
  const byId = new Map(specs.map((s) => [s.id, emptyFactory(s)]));
  let at = 0;
  for (const e of events) {
    if (e.at > upTo) break;
    const f = byId.get(e.factoryId);
    if (!f) continue;
    applyToFloor(f, e);
    at = e.at;
  }
  return { at, factories: [...byId.values()] };
}

/** Shipped artifacts per day for the last `days` days, oldest first. */
export function shippedPerDay(events: LedgerEvent[], days: number, now = Date.now()): { day: number; count: number }[] {
  const DAY = 86_400_000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const first = start.getTime() - (days - 1) * DAY;
  const buckets = Array.from({ length: days }, (_, i) => ({ day: first + i * DAY, count: 0 }));
  for (const e of events) {
    if (e.type !== "artifact.shipped" || e.at < first) continue;
    const idx = Math.floor((e.at - first) / DAY);
    if (buckets[idx]) buckets[idx].count += 1;
  }
  return buckets;
}
