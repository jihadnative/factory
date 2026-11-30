import type { DecisionOption } from "./engine.js";

/**
 * The shared protocol every factory uses to ask for human judgment.
 * The chief of staff decides when and how each request reaches you.
 */
export interface DecisionRequest {
  id: string;
  factoryId: string;
  factoryName?: string;
  orderId: string;
  orderTitle?: string;
  tokenId: string;
  stationId: string;
  kind: "judgment" | "ship_approval" | "gate_escalation";
  question: string;
  why?: string;
  context?: string;
  options: DecisionOption[];
  allowFreeText: boolean;
  method: "tap" | "conversation" | "review";
  estimatedMinutes: number;
  status: "open" | "resolved" | "deferred";
  createdAt: number;
  resolvedAt?: number;
  resolution?: { optionId?: string; text?: string; remember?: LearningLevel | "once" };
}

/**
 * How a resolved decision should inform future behaviour. These are kept
 * distinct on purpose: a one-off answer never silently becomes policy.
 *
 * - preference: a taste signal machines should take into account
 * - policy: a standing rule that lets the factory act without asking
 * - principle: an inviolable constraint
 */
export type LearningLevel = "preference" | "policy" | "principle";

export interface Learning {
  id: string;
  factoryId: string;
  level: LearningLevel;
  statement: string;
  sourceDecisionId?: string;
  createdAt: number;
  /** Policies and principles take effect only once confirmed. */
  confirmed: boolean;
}

const KIND_WEIGHT: Record<DecisionRequest["kind"], number> = {
  gate_escalation: 3,
  ship_approval: 2,
  judgment: 1,
};

/**
 * Order the queue so that the decisions which unblock the most production
 * for the least of your time come first. Ties go to the oldest request.
 */
export function rankDecisions(queue: DecisionRequest[], now = Date.now()): DecisionRequest[] {
  const score = (d: DecisionRequest) => {
    const ageHours = (now - d.createdAt) / 3_600_000;
    return (KIND_WEIGHT[d.kind] * 10 + Math.min(ageHours, 48)) / Math.max(d.estimatedMinutes, 1);
  };
  return [...queue]
    .filter((d) => d.status === "open")
    .sort((a, b) => score(b) - score(a) || a.createdAt - b.createdAt);
}

export function attentionMinutes(queue: DecisionRequest[]): number {
  return queue.filter((d) => d.status === "open").reduce((n, d) => n + d.estimatedMinutes, 0);
}
