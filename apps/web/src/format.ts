import type { LedgerEvent } from "@factory/kernel";

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d`;
}

export function when(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (ms >= today.getTime()) return `Today · ${time}`;
  if (ms >= today.getTime() - 86_400_000) return `Yesterday · ${time}`;
  return `${d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" })} · ${time}`;
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** One human sentence per ledger event, for playback and activity lists. */
export function describeEvent(e: LedgerEvent, machineName: (id: string) => string): { tag: string; text: string } {
  const m = e.machineId ? machineName(e.machineId) : "";
  switch (e.type) {
    case "order.created":
      return { tag: "Commissioned", text: String(e.data.title ?? "") };
    case "order.completed":
      return { tag: "Completed", text: `Work order finished with ${plural(Number(e.data.artifacts ?? 0), "artifact")}` };
    case "order.failed":
      return { tag: "Failed", text: String(e.data.reason ?? "") };
    case "order.cancelled":
      return { tag: "Cancelled", text: "Work order cancelled" };
    case "job.queued":
      return { tag: m, text: `queued at ${e.stationId}` };
    case "job.started":
      return { tag: m, text: `started ${e.stationId}` };
    case "job.progress":
      return { tag: m, text: String(e.data.note ?? "") };
    case "job.completed":
      return { tag: m, text: `finished ${e.stationId}` };
    case "job.failed":
      return { tag: m, text: `failed: ${String(e.data.error ?? "")}${e.data.retrying ? " (retrying)" : ""}` };
    case "decision.requested":
      return { tag: "Needs you", text: String(e.data.question ?? "") };
    case "decision.resolved":
      return { tag: "Decided", text: e.data.optionId ? `chose ${String(e.data.optionId)}` : "answered" };
    case "artifact.shipped":
      return { tag: "Shipped", text: String(e.data.title ?? "") };
    case "artifact.accepted":
      return { tag: "Accepted", text: "Artifact accepted" };
    case "artifact.rejected":
      return { tag: "Rejected", text: String(e.data.note ?? "Artifact rejected") };
    case "learning.recorded":
      return { tag: `Learned (${String(e.data.level)})`, text: String(e.data.statement ?? "") };
    case "budget.blocked":
      return { tag: "Budget", text: `Daily budget of $${String(e.data.dailyUsd)} reached` };
    case "factory.created":
      return { tag: "Built", text: `Factory created (v${String(e.data.version)})` };
    case "factory.revised":
      return { tag: "Revised", text: `Specification v${String(e.data.version)}: ${String(e.data.note ?? "")}` };
    default:
      return { tag: e.type, text: e.stationId ?? "" };
  }
}

/** Events worth showing in playback: changes a person would notice. */
export const MEANINGFUL = new Set<LedgerEvent["type"]>([
  "order.created",
  "order.completed",
  "order.failed",
  "job.started",
  "job.completed",
  "job.failed",
  "decision.requested",
  "decision.resolved",
  "artifact.shipped",
  "artifact.accepted",
  "learning.recorded",
]);
