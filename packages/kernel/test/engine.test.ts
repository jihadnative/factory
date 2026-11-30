import { describe, expect, it } from "vitest";
import research from "../../../templates/personal-research.json" with { type: "json" };
import editorial from "../../../templates/native-editorial.json" with { type: "json" };
import {
  advanceOrder,
  deriveFloor,
  startOrder,
  validateFactory,
  type EngineContext,
  type Effect,
  type FactorySpec,
  type LedgerEvent,
  type Step,
} from "../src/index.js";

function ctxFor(spec: FactorySpec): EngineContext {
  let n = 0;
  let t = 1_000;
  return { spec, newId: () => `id${++n}`, now: () => (t += 1000) };
}

function load(input: unknown): FactorySpec {
  const r = validateFactory(input);
  if (!r.ok) throw new Error(JSON.stringify(r.issues, null, 2));
  return r.spec;
}

const jobs = (s: Step) => s.effects.filter((e): e is Extract<Effect, { type: "dispatch_job" }> => e.type === "dispatch_job");

describe("validateFactory", () => {
  it("accepts the bundled templates", () => {
    expect(validateFactory(research).ok).toBe(true);
    expect(validateFactory(editorial)).toMatchObject({ ok: true });
  });

  it("reports broken references in the production graph", () => {
    const broken = structuredClone(research) as any;
    broken.lines[0].stations[0].next = "nowhere";
    broken.lines[0].stations[1].machine = "ghost";
    const r = validateFactory(broken);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const msgs = r.issues.map((i) => i.message);
      expect(msgs).toContain('unknown station "nowhere"');
      expect(msgs).toContain('unknown machine "ghost"');
    }
  });

  it("flags unreachable stations", () => {
    const s = structuredClone(research) as any;
    s.lines[0].stations.push({ id: "orphan", type: "tool", tool: "noop", next: null });
    const r = validateFactory(s);
    expect(r.ok).toBe(false);
  });
});

describe("production engine", () => {
  const spec = load(research);

  function start() {
    const ctx = ctxFor(spec);
    const step = startOrder(ctx, {
      id: "wo1",
      factoryId: spec.id,
      specVersion: 1,
      lineId: "overnight-dossier",
      title: "Islamic contract law",
      input: { subject: "Islamic contract law and modern startups", angle: "obligations" },
    });
    return { ctx, step };
  }

  it("runs the overnight dossier line end to end", () => {
    const { ctx } = start();
    let step = start().step;
    expect(step.order.status).toBe("running");
    let [job] = jobs(step);
    expect(job?.stationId).toBe("plan");
    expect(job?.brief).toContain("Islamic contract law and modern startups");
    expect(job?.brief).toContain("Inviolable principles");

    step = advanceOrder(ctx, step.order, {
      kind: "job_completed",
      tokenId: job!.tokenId,
      output: JSON.stringify({ angles: ["gharar"], sources: [] }),
    });
    [job] = jobs(step);
    expect(job?.stationId).toBe("dossier");
    expect(job?.brief).toContain("gharar");

    step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: job!.tokenId, output: "# Dossier" });
    [job] = jobs(step);
    expect(job?.stationId).toBe("review");
    expect(job?.purpose).toBe("evaluate");

    // Gate fails once: back to the researcher with notes.
    step = advanceOrder(ctx, step.order, {
      kind: "job_completed",
      tokenId: job!.tokenId,
      output: { pass: false, notes: "cite the AAOIFI standard" },
    });
    [job] = jobs(step);
    expect(job?.stationId).toBe("dossier");
    expect(job?.brief).toContain("cite the AAOIFI standard");

    step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: job!.tokenId, output: "# Dossier v2" });
    [job] = jobs(step);
    step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: job!.tokenId, output: { pass: true, notes: "" } });

    // Parallel: dossier ships immediately, questions machine dispatched.
    const ships = step.effects.filter((e) => e.type === "ship");
    expect(ships).toHaveLength(1);
    expect(ships[0]).toMatchObject({ kind: "dossier", content: "# Dossier v2" });
    [job] = jobs(step);
    expect(job?.stationId).toBe("questions");
    expect(step.order.status).toBe("running");

    step = advanceOrder(ctx, step.order, {
      kind: "job_completed",
      tokenId: job!.tokenId,
      output: { questions: [{ question: "a", why: "b" }, { question: "c", why: "d" }, { question: "e", why: "f" }] },
    });
    expect(step.effects.filter((e) => e.type === "ship")).toHaveLength(1);
    expect(step.order.status).toBe("completed");
    expect(step.order.artifacts).toHaveLength(2);
    expect(step.events.at(-1)?.type).toBe("order.completed");
  });

  it("escalates to a human after repeated gate failures", () => {
    const { ctx } = start();
    let step = start().step;
    const fail = { pass: false, notes: "no citations" };
    const tick = (output: unknown) => {
      const [j] = jobs(step);
      step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: j!.tokenId, output });
    };
    tick({ angles: [], sources: [] }); // plan
    tick("draft"); // dossier
    tick(fail); // review 1
    tick("draft 2"); // dossier
    tick(fail); // review 2 → escalate
    const decision = step.effects.find((e) => e.type === "request_decision");
    expect(decision).toMatchObject({ kind: "gate_escalation" });
    expect(step.order.status).toBe("waiting");

    step = advanceOrder(ctx, step.order, {
      kind: "decision_resolved",
      tokenId: (decision as any).tokenId,
      optionId: "override",
    });
    expect(jobs(step)[0]?.stationId).toBe("questions");
  });

  it("asks before shipping when policy requires approval", () => {
    const s = structuredClone(research) as any;
    s.lines[0].stations.find((x: any) => x.id === "ship-dossier").action = "publish";
    const strict = load(s);
    const ctx = ctxFor(strict);
    let step = startOrder(ctx, {
      id: "wo",
      factoryId: strict.id,
      specVersion: 1,
      lineId: "overnight-dossier",
      title: "t",
      input: { subject: "x" },
    });
    for (const out of [{ angles: [] }, "doc", { pass: true, notes: "" }]) {
      const [j] = jobs(step);
      step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: j!.tokenId, output: out });
    }
    const approval = step.effects.find((e) => e.type === "request_decision");
    expect(approval).toMatchObject({ kind: "ship_approval" });
    expect(step.effects.some((e) => e.type === "ship")).toBe(false);
    step = advanceOrder(ctx, step.order, { kind: "decision_resolved", tokenId: (approval as any).tokenId, optionId: "approve" });
    expect(step.effects.some((e) => e.type === "ship")).toBe(true);
  });

  it("rejects missing required input", () => {
    expect(() =>
      startOrder(ctxFor(spec), { id: "x", factoryId: spec.id, specVersion: 1, lineId: "overnight-dossier", title: "", input: {} }),
    ).toThrow(/missing required input/);
  });

  it("routes on station output and waits for external events", () => {
    const s = load({
      id: "t",
      name: "T",
      charter: "test",
      machines: [{ id: "m", name: "M", mandate: "x", instructions: "x", harness: "scripted" }],
      lines: [
        {
          id: "l",
          name: "L",
          entry: "a",
          stations: [
            { id: "a", type: "machine", machine: "m", input: "go", next: "r" },
            { id: "r", type: "router", routes: [{ when: { path: "kind", equals: "urgent" }, next: "w" }], default: "end" },
            { id: "w", type: "wait", event: "client_ok", next: "end" },
            { id: "end", type: "tool", tool: "noop", next: null },
          ],
        },
      ],
    });
    const ctx = ctxFor(s);
    let step = startOrder(ctx, { id: "o", factoryId: "t", specVersion: 1, lineId: "l", title: "", input: {} });
    step = advanceOrder(ctx, step.order, { kind: "job_completed", tokenId: jobs(step)[0]!.tokenId, output: { kind: "urgent" } });
    expect(step.effects[0]).toMatchObject({ type: "await_event", event: "client_ok" });
    expect(step.order.status).toBe("waiting");
    step = advanceOrder(ctx, step.order, { kind: "event_received", event: "client_ok" });
    expect(step.order.status).toBe("completed");
  });
});

describe("floor", () => {
  it("is a pure function of the ledger and supports playback", () => {
    const spec = load(research);
    const ev = (seq: number, type: LedgerEvent["type"], extra: Partial<LedgerEvent> = {}): LedgerEvent => ({
      seq,
      at: seq * 1000,
      factoryId: spec.id,
      type,
      orderId: "o1",
      data: {},
      ...extra,
    });
    const events = [
      ev(1, "order.created", { data: { lineId: "overnight-dossier", title: "x" } }),
      ev(2, "job.queued", { stationId: "plan", machineId: "scout" }),
      ev(3, "job.started", { stationId: "plan", machineId: "scout" }),
      ev(4, "job.completed", { stationId: "plan", machineId: "scout" }),
      ev(5, "artifact.shipped", { data: { kind: "dossier" } }),
    ];
    const mid = deriveFloor([spec], events, 3000).factories[0]!;
    expect(mid.jobs).toEqual([expect.objectContaining({ machineId: "scout", state: "running" })]);
    expect(mid.lines[0]!.active).toBe(1);
    const end = deriveFloor([spec], events).factories[0]!;
    expect(end.jobs).toHaveLength(0);
    expect(end.shipped).toBe(1);
  });
});
