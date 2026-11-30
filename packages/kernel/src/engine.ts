import type { LedgerEventDraft } from "./events.js";
import type {
  Autonomy,
  FactorySpec,
  GateStation,
  HumanStation,
  MachineSpec,
  ProductionLine,
  ShipStation,
  Station,
} from "./spec.js";
import { getPath, render, stringify, type TemplateScope } from "./template.js";

/**
 * The production engine is a pure reducer. Given a work order and something
 * that happened (a machine finished, a human decided, an external event
 * arrived), it returns the next work order state, the ledger events that
 * describe the transition, and the effects the host must perform.
 *
 * Keeping it pure means the same code runs inside a Durable Object, in tests,
 * and in historical replay, and that a work order can always be reconstructed.
 */

export type OrderStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";

interface JoinFrame {
  parallel: string;
  join: string;
}

export interface Token {
  id: string;
  station: string;
  /** Station the token arrived from; routers test its output by default. */
  prev?: string;
  /** Open parallel blocks, innermost last. */
  joins: JoinFrame[];
  waitingOn: "job" | "decision" | "event";
}

export interface WorkOrder {
  id: string;
  factoryId: string;
  lineId: string;
  specVersion: number;
  title: string;
  input: Record<string, string>;
  status: OrderStatus;
  createdAt: number;
  updatedAt: number;
  tokens: Token[];
  outputs: Record<string, unknown>;
  attempts: Record<string, number>;
  joins: Record<string, { expected: number; arrived: number; frames: JoinFrame[] }>;
  artifacts: string[];
  failure?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  consequence?: string;
}

export type Effect =
  | {
      type: "dispatch_job";
      tokenId: string;
      stationId: string;
      purpose: "produce" | "evaluate";
      machine: MachineSpec;
      brief: string;
    }
  | {
      type: "request_decision";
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
    }
  | { type: "await_event"; tokenId: string; stationId: string; event: string; timeoutMinutes?: number }
  | {
      type: "ship";
      tokenId: string;
      stationId: string;
      artifactId: string;
      kind: ShipStation["artifact"]["kind"];
      title: string;
      content: string;
      action: string;
    };

export type OrderInput =
  | { kind: "job_completed"; tokenId: string; output: unknown }
  | { kind: "job_failed"; tokenId: string; error: string; retryable?: boolean }
  | { kind: "decision_resolved"; tokenId: string; optionId?: string; text?: string }
  | { kind: "event_received"; event: string; data?: unknown }
  | { kind: "cancel"; reason?: string };

export interface Step {
  order: WorkOrder;
  events: LedgerEventDraft[];
  effects: Effect[];
}

export interface EngineContext {
  spec: FactorySpec;
  newId: () => string;
  now: () => number;
}

const MAX_STEPS = 500;

export function findLine(spec: FactorySpec, lineId: string): ProductionLine {
  const line = spec.lines.find((l) => l.id === lineId);
  if (!line) throw new Error(`unknown production line "${lineId}"`);
  return line;
}

function station(line: ProductionLine, id: string): Station {
  const s = line.stations.find((st) => st.id === id);
  if (!s) throw new Error(`unknown station "${id}" on line "${line.id}"`);
  return s;
}

function machine(spec: FactorySpec, id: string): MachineSpec {
  const m = spec.machines.find((mm) => mm.id === id);
  if (!m) throw new Error(`unknown machine "${id}"`);
  return m;
}

export function autonomyFor(spec: FactorySpec, action: string): Autonomy {
  return spec.policies[action] ?? "approval_required";
}

/** Compose the full brief a machine receives for a run. */
export function composeBrief(spec: FactorySpec, m: MachineSpec, task: string): string {
  const parts = [
    `You are "${m.name}", a machine in the factory "${spec.name}".`,
    `Factory charter: ${spec.charter}`,
    `Your mandate: ${m.mandate}`,
    "",
    m.instructions.trim(),
  ];
  if (spec.principles.length) {
    parts.push("", "Inviolable principles:", ...spec.principles.map((p) => `- ${p}`));
  }
  parts.push("", "## Task", task.trim());
  if (m.outputSchema) {
    parts.push(
      "",
      "## Output",
      "Return only a single JSON object that satisfies this JSON Schema:",
      JSON.stringify(m.outputSchema, null, 2),
    );
  }
  return parts.join("\n");
}

class Run {
  events: LedgerEventDraft[] = [];
  effects: Effect[] = [];
  order: WorkOrder;
  line: ProductionLine;
  steps = 0;

  constructor(
    private ctx: EngineContext,
    order: WorkOrder,
  ) {
    this.order = structuredClone(order);
    this.line = findLine(ctx.spec, order.lineId);
  }

  scope(): TemplateScope {
    const stations: TemplateScope["stations"] = {};
    for (const [k, v] of Object.entries(this.order.outputs)) stations[k] = { output: v };
    return { input: this.order.input, order: { id: this.order.id, title: this.order.title }, stations };
  }

  emit(e: Omit<LedgerEventDraft, "orderId">) {
    this.events.push({ orderId: this.order.id, ...e });
  }

  fail(reason: string) {
    if (this.order.status === "failed") return;
    this.order.status = "failed";
    this.order.failure = reason;
    this.order.tokens = [];
    this.emit({ type: "order.failed", data: { reason } });
  }

  /** Move a token to `target` (or end it) and keep advancing until it blocks. */
  moveTo(token: Token, target: string | null | undefined) {
    const from = token.station;
    this.emit({ type: "station.completed", stationId: from, data: {} });
    const frame = token.joins[token.joins.length - 1];
    if (frame && (target === frame.join || target == null)) {
      this.arrive(token, frame);
      return;
    }
    if (target == null) {
      this.removeToken(token);
      return;
    }
    token.prev = from;
    token.station = target;
    this.enter(token);
  }

  arrive(token: Token, frame: JoinFrame) {
    this.removeToken(token);
    const j = this.order.joins[frame.parallel];
    if (!j) return this.fail(`join state missing for "${frame.parallel}"`);
    j.arrived += 1;
    if (j.arrived >= j.expected) {
      delete this.order.joins[frame.parallel];
      const t: Token = {
        id: this.ctx.newId(),
        station: frame.join,
        prev: frame.parallel,
        joins: token.joins.slice(0, -1),
        waitingOn: "job",
      };
      this.order.tokens.push(t);
      this.enter(t);
    }
  }

  removeToken(token: Token) {
    this.order.tokens = this.order.tokens.filter((t) => t.id !== token.id);
  }

  enter(token: Token) {
    if (this.order.status === "failed" || this.order.status === "cancelled") return;
    if (++this.steps > MAX_STEPS) return this.fail("production line exceeded step limit (loop?)");
    const st = station(this.line, token.station);
    this.emit({ type: "station.entered", stationId: st.id, data: { stationType: st.type } });

    switch (st.type) {
      case "machine": {
        const m = machine(this.ctx.spec, st.machine);
        token.waitingOn = "job";
        this.effects.push({
          type: "dispatch_job",
          tokenId: token.id,
          stationId: st.id,
          purpose: "produce",
          machine: m,
          brief: composeBrief(this.ctx.spec, m, render(st.input, this.scope())),
        });
        return;
      }
      case "gate":
        return this.dispatchGate(token, st);
      case "tool": {
        let output: unknown;
        if (st.tool === "template") output = { text: render(String(st.args.template ?? ""), this.scope()) };
        else if (st.tool === "collect") {
          const ids = Array.isArray(st.args.stations) ? (st.args.stations as string[]) : [];
          output = Object.fromEntries(ids.map((i) => [i, this.order.outputs[i]]));
        } else output = token.prev ? this.order.outputs[token.prev] : undefined;
        this.order.outputs[st.id] = output;
        return this.moveTo(token, st.next);
      }
      case "human":
        return this.requestJudgment(token, st);
      case "parallel": {
        this.removeToken(token);
        const frame = { parallel: st.id, join: st.join };
        this.order.joins[st.id] = { expected: st.branches.length, arrived: 0, frames: [frame] };
        this.emit({ type: "station.completed", stationId: st.id, data: { branches: st.branches.length } });
        for (const b of st.branches) {
          const t: Token = {
            id: this.ctx.newId(),
            station: b,
            prev: st.id,
            joins: [...token.joins, frame],
            waitingOn: "job",
          };
          this.order.tokens.push(t);
          this.enter(t);
        }
        return;
      }
      case "router": {
        for (const r of st.routes) {
          const subject = this.order.outputs[r.when.station ?? token.prev ?? ""];
          const v = getPath(subject, r.when.path);
          const hit =
            r.when.equals !== undefined
              ? v === r.when.equals
              : r.when.exists !== undefined
                ? (v !== undefined && v !== null) === r.when.exists
                : Boolean(v);
          if (hit) {
            this.order.outputs[st.id] = { routed: r.next };
            return this.moveTo(token, r.next);
          }
        }
        this.order.outputs[st.id] = { routed: st.default };
        return this.moveTo(token, st.default);
      }
      case "wait":
        token.waitingOn = "event";
        this.emit({ type: "event.awaited", stationId: st.id, data: { event: st.event } });
        this.effects.push({
          type: "await_event",
          tokenId: token.id,
          stationId: st.id,
          event: st.event,
          timeoutMinutes: st.timeoutMinutes,
        });
        return;
      case "ship":
        return this.ship(token, st, false);
    }
  }

  dispatchGate(token: Token, st: GateStation) {
    const evaluator = machine(this.ctx.spec, st.evaluator);
    const standard = this.ctx.spec.standards.find((s) => s.id === st.standard);
    const task = [
      `Evaluate the work below against this standard: "${standard?.description ?? st.standard}".`,
      `Return JSON {"pass": boolean, "notes": string}. Notes must say precisely what to change if it fails.`,
      "",
      "## Work under review",
      stringify(this.order.outputs[st.subject]),
    ].join("\n");
    token.waitingOn = "job";
    this.effects.push({
      type: "dispatch_job",
      tokenId: token.id,
      stationId: st.id,
      purpose: "evaluate",
      machine: {
        ...evaluator,
        outputSchema: evaluator.outputSchema ?? {
          type: "object",
          required: ["pass", "notes"],
          properties: { pass: { type: "boolean" }, notes: { type: "string" } },
        },
      },
      brief: composeBrief(this.ctx.spec, evaluator, task),
    });
  }

  requestJudgment(token: Token, st: HumanStation) {
    token.waitingOn = "decision";
    this.effects.push({
      type: "request_decision",
      tokenId: token.id,
      stationId: st.id,
      kind: "judgment",
      question: render(st.question, this.scope()),
      why: st.why ? render(st.why, this.scope()) : undefined,
      context: st.context ? render(st.context, this.scope()) : undefined,
      options: st.options,
      allowFreeText: st.allowFreeText,
      method: st.method,
      estimatedMinutes: st.estimatedMinutes,
    });
  }

  ship(token: Token, st: ShipStation, approved: boolean) {
    const autonomy = autonomyFor(this.ctx.spec, st.action);
    if (autonomy === "forbidden") return this.fail(`policy forbids action "${st.action}"`);
    const content = stringify(this.order.outputs[st.from]);
    const title = render(st.artifact.title, this.scope());
    if (autonomy === "approval_required" && !approved) {
      token.waitingOn = "decision";
      this.effects.push({
        type: "request_decision",
        tokenId: token.id,
        stationId: st.id,
        kind: "ship_approval",
        question: `Ship "${title}"?`,
        why: `Action "${st.action}" requires your approval under this factory's policies.`,
        context: content.slice(0, 4000),
        options: [
          { id: "approve", label: "Ship it" },
          { id: "reject", label: "Don't ship", consequence: "The work order ends without shipping." },
        ],
        allowFreeText: true,
        method: "review",
        estimatedMinutes: 3,
      });
      return;
    }
    const artifactId = this.ctx.newId();
    this.order.artifacts.push(artifactId);
    this.order.outputs[st.id] = { artifactId };
    this.effects.push({
      type: "ship",
      tokenId: token.id,
      stationId: st.id,
      artifactId,
      kind: st.artifact.kind,
      title,
      content,
      action: st.action,
    });
    this.emit({ type: "artifact.shipped", stationId: st.id, data: { artifactId, kind: st.artifact.kind, title } });
    this.moveTo(token, st.next);
  }

  /** Recompute order status after a transition. */
  settle() {
    const o = this.order;
    if (o.status === "failed" || o.status === "cancelled") return;
    if (o.tokens.length === 0) {
      o.status = "completed";
      this.emit({ type: "order.completed", data: { artifacts: o.artifacts.length } });
      return;
    }
    o.status = o.tokens.every((t) => t.waitingOn !== "job") ? "waiting" : "running";
  }

  finish(): Step {
    this.settle();
    this.order.updatedAt = this.ctx.now();
    return { order: this.order, events: this.events, effects: this.effects };
  }
}

export function startOrder(
  ctx: EngineContext,
  args: { id: string; factoryId: string; specVersion: number; lineId: string; title: string; input: Record<string, string> },
): Step {
  const line = findLine(ctx.spec, args.lineId);
  for (const field of line.inputs) {
    if (field.required && !args.input[field.id]?.trim()) {
      throw new Error(`missing required input "${field.label}"`);
    }
  }
  const now = ctx.now();
  const order: WorkOrder = {
    id: args.id,
    factoryId: args.factoryId,
    lineId: args.lineId,
    specVersion: args.specVersion,
    title: args.title,
    input: args.input,
    status: "running",
    createdAt: now,
    updatedAt: now,
    tokens: [],
    outputs: {},
    attempts: {},
    joins: {},
    artifacts: [],
  };
  const run = new Run(ctx, order);
  run.emit({ type: "order.created", data: { lineId: args.lineId, title: args.title, specVersion: args.specVersion } });
  const token: Token = { id: ctx.newId(), station: line.entry, joins: [], waitingOn: "job" };
  run.order.tokens.push(token);
  run.enter(token);
  return run.finish();
}

export function advanceOrder(ctx: EngineContext, order: WorkOrder, input: OrderInput): Step {
  const run = new Run(ctx, order);
  const o = run.order;
  if (o.status === "completed" || o.status === "failed" || o.status === "cancelled") {
    return { order: o, events: [], effects: [] };
  }

  if (input.kind === "cancel") {
    o.status = "cancelled";
    o.tokens = [];
    run.emit({ type: "order.cancelled", data: { reason: input.reason ?? null } });
    return run.finish();
  }

  if (input.kind === "event_received") {
    const waiting = o.tokens.filter((t) => {
      const st = station(run.line, t.station);
      return t.waitingOn === "event" && st.type === "wait" && st.event === input.event;
    });
    for (const t of waiting) {
      const st = station(run.line, t.station);
      if (st.type !== "wait") continue;
      o.outputs[st.id] = input.data ?? {};
      t.waitingOn = "job";
      run.moveTo(t, st.next);
    }
    return run.finish();
  }

  const token = o.tokens.find((t) => t.id === input.tokenId);
  if (!token) return run.finish(); // stale result for a token that already moved on
  const st = station(run.line, token.station);

  if (input.kind === "job_failed") {
    run.fail(`${st.id}: ${input.error}`);
    return run.finish();
  }

  if (input.kind === "job_completed") {
    if (st.type === "machine") {
      o.outputs[st.id] = normalizeOutput(input.output);
      token.waitingOn = "job";
      run.moveTo(token, st.next);
    } else if (st.type === "gate") {
      const verdict = normalizeOutput(input.output) as { pass?: unknown; notes?: unknown };
      o.outputs[st.id] = verdict;
      if (verdict.pass === true) {
        run.moveTo(token, st.pass);
      } else {
        const n = (o.attempts[st.id] ?? 0) + 1;
        o.attempts[st.id] = n;
        if (n >= st.maxAttempts) {
          token.waitingOn = "decision";
          run.effects.push({
            type: "request_decision",
            tokenId: token.id,
            stationId: st.id,
            kind: "gate_escalation",
            question: `"${st.label ?? st.id}" failed ${n} times. Ship anyway?`,
            why: `The work did not meet the standard "${st.standard}" after ${n} attempts.`,
            context: stringify(verdict.notes),
            options: [
              { id: "override", label: "Accept as is" },
              { id: "stop", label: "Stop this work order" },
            ],
            allowFreeText: true,
            method: "review",
            estimatedMinutes: 4,
          });
        } else {
          run.moveTo(token, st.fail);
        }
      }
    }
    return run.finish();
  }

  // decision_resolved
  token.waitingOn = "job";
  if (st.type === "human") {
    o.outputs[st.id] = { optionId: input.optionId ?? null, text: input.text ?? "" };
    const target = (input.optionId && st.routes[input.optionId]) || st.next;
    run.moveTo(token, target);
  } else if (st.type === "ship") {
    if (input.optionId === "approve") run.ship(token, st, true);
    else {
      o.outputs[st.id] = { rejected: true, text: input.text ?? "" };
      run.removeToken(token);
      run.emit({ type: "station.completed", stationId: st.id, data: { rejected: true } });
    }
  } else if (st.type === "gate") {
    if (input.optionId === "override") run.moveTo(token, st.pass);
    else run.fail(`stopped at gate "${st.id}"${input.text ? `: ${input.text}` : ""}`);
  }
  return run.finish();
}

/** Machines may return a JSON string or object; text becomes `{ text }`. */
export function normalizeOutput(output: unknown): unknown {
  if (typeof output === "string") {
    const trimmed = output.trim();
    const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
    const candidate = fenced ? fenced[1]! : trimmed;
    if (candidate.startsWith("{") || candidate.startsWith("[")) {
      try {
        return JSON.parse(candidate);
      } catch {
        /* fall through */
      }
    }
    return { text: output };
  }
  return output ?? {};
}
