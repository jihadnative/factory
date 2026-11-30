import { DurableObject } from "cloudflare:workers";
import {
  advanceOrder,
  startOrder,
  summarizeOrder,
  validateFactory,
  type Artifact,
  type DecisionRequest,
  type EngineContext,
  type FactorySnapshot,
  type FactorySpec,
  type JobResult,
  type JobTicket,
  type LearningLevel,
  type Learning,
  type LedgerEvent,
  type LedgerEventDraft,
  type MachineSpec,
  type MachineStatus,
  type OrderInput,
  type OrderSummary,
  type Step,
  type WorkOrder,
} from "@factory/kernel";
import { world, type Env } from "./env.js";

const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const DAY_MS = 86_400_000;

const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

type Row = Record<string, SqlStorageValue>;

/**
 * One Durable Object per factory. It owns the factory's specification
 * versions, work orders, job queue, decisions, artifacts and event ledger,
 * and is the only writer of that state. Production logic lives in the pure
 * kernel engine; this object persists its steps and performs its effects.
 */
export class FactoryObject extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.migrate();
  }

  private migrate() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS specs (version INTEGER PRIMARY KEY, spec TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL, token_id TEXT NOT NULL, station_id TEXT NOT NULL,
        machine_id TEXT NOT NULL, machine TEXT NOT NULL, purpose TEXT NOT NULL, brief TEXT NOT NULL,
        status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, lease_until INTEGER, runner TEXT, note TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, usd REAL NOT NULL DEFAULT 0, error TEXT);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, created_at);
      CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, order_id TEXT NOT NULL, station_id TEXT NOT NULL, kind TEXT NOT NULL,
        title TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS waits (token_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, event TEXT NOT NULL, deadline INTEGER);
      CREATE TABLE IF NOT EXISTS learnings (
        id TEXT PRIMARY KEY, level TEXT NOT NULL, statement TEXT NOT NULL, source_decision_id TEXT,
        confirmed INTEGER NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL,
        order_id TEXT, station_id TEXT, machine_id TEXT, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_at ON events(at);
    `);
  }

  // ---------------------------------------------------------------- helpers

  private get factoryId(): string {
    const row = this.sql.exec<{ value: string }>(`SELECT value FROM meta WHERE key = 'id'`).toArray()[0];
    if (!row) throw new Error("factory not initialised");
    return row.value;
  }

  private spec(version?: number): { spec: FactorySpec; version: number } {
    const row = (
      version
        ? this.sql.exec<{ spec: string; version: number }>(`SELECT spec, version FROM specs WHERE version = ?`, version)
        : this.sql.exec<{ spec: string; version: number }>(`SELECT spec, version FROM specs ORDER BY version DESC LIMIT 1`)
    ).toArray()[0];
    if (!row) throw new Error("factory has no specification");
    return { spec: JSON.parse(row.spec) as FactorySpec, version: row.version };
  }

  private engine(spec: FactorySpec): EngineContext {
    return { spec, newId, now: () => Date.now() };
  }

  private loadOrder(id: string): WorkOrder {
    const row = this.sql.exec<{ data: string }>(`SELECT data FROM orders WHERE id = ?`, id).toArray()[0];
    if (!row) throw new Error(`unknown work order ${id}`);
    return JSON.parse(row.data) as WorkOrder;
  }

  private saveOrder(o: WorkOrder) {
    this.sql.exec(
      `INSERT INTO orders (id, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data, updated_at = excluded.updated_at`,
      o.id,
      o.status,
      JSON.stringify(o),
      o.createdAt,
      o.updatedAt,
    );
  }

  private record(drafts: LedgerEventDraft[]): LedgerEvent[] {
    const factoryId = this.factoryId;
    const out: LedgerEvent[] = [];
    for (const d of drafts) {
      const at = Date.now();
      const row = this.sql
        .exec<{ seq: number }>(
          `INSERT INTO events (at, type, order_id, station_id, machine_id, data) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq`,
          at,
          d.type,
          d.orderId ?? null,
          d.stationId ?? null,
          d.machineId ?? null,
          JSON.stringify(d.data ?? {}),
        )
        .one();
      out.push({ ...d, seq: row.seq, at, factoryId });
    }
    return out;
  }

  /** Record events and push them to every connected client. */
  private async publish(drafts: LedgerEventDraft[]) {
    if (!drafts.length) return;
    const events = this.record(drafts);
    try {
      await world(this.env).broadcast(events);
    } catch (err) {
      console.error("broadcast failed", err);
    }
  }

  /** Persist an engine step and carry out its effects. */
  private async apply(step: Step) {
    const o = step.order;
    const drafts: LedgerEventDraft[] = [...step.events];
    const now = Date.now();
    const { spec } = this.spec(o.specVersion);

    for (const fx of step.effects) {
      switch (fx.type) {
        case "dispatch_job": {
          const id = newId();
          this.sql.exec(
            `INSERT INTO jobs (id, order_id, token_id, station_id, machine_id, machine, purpose, brief, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
            id,
            o.id,
            fx.tokenId,
            fx.stationId,
            fx.machine.id,
            JSON.stringify(fx.machine),
            fx.purpose,
            fx.brief,
            now,
          );
          drafts.push({
            type: "job.queued",
            orderId: o.id,
            stationId: fx.stationId,
            machineId: fx.machine.id,
            data: { jobId: id, purpose: fx.purpose },
          });
          break;
        }
        case "request_decision": {
          const d: DecisionRequest = {
            id: newId(),
            factoryId: o.factoryId,
            factoryName: spec.name,
            orderId: o.id,
            orderTitle: o.title,
            tokenId: fx.tokenId,
            stationId: fx.stationId,
            kind: fx.kind,
            question: fx.question,
            why: fx.why,
            context: fx.context,
            options: fx.options,
            allowFreeText: fx.allowFreeText,
            method: fx.method,
            estimatedMinutes: fx.estimatedMinutes,
            status: "open",
            createdAt: now,
          };
          this.sql.exec(
            `INSERT INTO decisions (id, order_id, status, data, created_at) VALUES (?, ?, 'open', ?, ?)`,
            d.id,
            o.id,
            JSON.stringify(d),
            now,
          );
          drafts.push({
            type: "decision.requested",
            orderId: o.id,
            stationId: fx.stationId,
            data: { decisionId: d.id, question: d.question, kind: d.kind },
          });
          break;
        }
        case "await_event":
          this.sql.exec(
            `INSERT OR REPLACE INTO waits (token_id, order_id, event, deadline) VALUES (?, ?, ?, ?)`,
            fx.tokenId,
            o.id,
            fx.event,
            fx.timeoutMinutes ? now + fx.timeoutMinutes * 60_000 : null,
          );
          break;
        case "ship":
          await this.env.ARTIFACTS.put(`${o.factoryId}/${fx.artifactId}`, fx.content, {
            httpMetadata: { contentType: "text/markdown; charset=utf-8" },
          });
          this.sql.exec(
            `INSERT INTO artifacts (id, order_id, station_id, kind, title, status, created_at) VALUES (?, ?, ?, ?, ?, 'shipped', ?)`,
            fx.artifactId,
            o.id,
            fx.stationId,
            fx.kind,
            fx.title,
            now,
          );
          break;
      }
    }

    if (o.status === "completed" || o.status === "failed" || o.status === "cancelled") {
      this.sql.exec(`UPDATE jobs SET status = 'cancelled' WHERE order_id = ? AND status IN ('queued','running')`, o.id);
      this.sql.exec(`DELETE FROM waits WHERE order_id = ?`, o.id);
    }
    this.saveOrder(o);
    await this.publish(drafts);
    await this.scheduleAlarm();
  }

  private async scheduleAlarm() {
    const next = this.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(t) AS t FROM (
           SELECT lease_until AS t FROM jobs WHERE status = 'running'
           UNION ALL SELECT deadline AS t FROM waits WHERE deadline IS NOT NULL)`,
      )
      .one().t;
    if (next) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  private spentToday(): number {
    const since = Date.now() - DAY_MS;
    return this.sql.exec<{ usd: number | null }>(`SELECT SUM(usd) AS usd FROM jobs WHERE finished_at > ?`, since).one().usd ?? 0;
  }

  // -------------------------------------------------------------- lifecycle

  async init(input: unknown, note = "created"): Promise<{ version: number; name: string; charter: string }> {
    const r = validateFactory(input);
    if (!r.ok) throw new Error(`invalid factory spec: ${r.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
    const existing = this.sql.exec(`SELECT 1 FROM meta WHERE key = 'id'`).toArray().length > 0;
    if (existing && this.factoryId !== r.spec.id) throw new Error("factory id mismatch");
    if (!existing) this.sql.exec(`INSERT INTO meta (key, value) VALUES ('id', ?)`, r.spec.id);
    const version =
      (this.sql.exec<{ v: number | null }>(`SELECT MAX(version) AS v FROM specs`).one().v ?? 0) + 1;
    this.sql.exec(
      `INSERT INTO specs (version, spec, note, created_at) VALUES (?, ?, ?, ?)`,
      version,
      JSON.stringify(r.spec),
      note,
      Date.now(),
    );
    await this.publish([
      { type: existing ? "factory.revised" : "factory.created", data: { version, note, name: r.spec.name } },
    ]);
    return { version, name: r.spec.name, charter: r.spec.charter };
  }

  async commission(args: { lineId: string; input: Record<string, string>; title?: string }): Promise<OrderSummary> {
    const { spec, version } = this.spec();
    const line = spec.lines.find((l) => l.id === args.lineId);
    if (!line) throw new Error(`unknown production line "${args.lineId}"`);
    const firstText =
      [args.input.subject, args.input.title, args.input.topic, ...Object.values(args.input)].find((v) => v?.trim()) ?? line.name;
    const title = (args.title?.trim() || firstText).slice(0, 120);
    const step = startOrder(this.engine(spec), {
      id: newId(),
      factoryId: this.factoryId,
      specVersion: version,
      lineId: line.id,
      title,
      input: args.input,
    });
    await this.apply(step);
    return summarizeOrder(step.order);
  }

  private async advance(orderId: string, input: OrderInput) {
    const order = this.loadOrder(orderId);
    const { spec } = this.spec(order.specVersion);
    await this.apply(advanceOrder(this.engine(spec), order, input));
  }

  async cancel(orderId: string, reason?: string) {
    await this.advance(orderId, { kind: "cancel", reason });
  }

  async externalEvent(event: string, data?: unknown) {
    const rows = this.sql
      .exec<{ order_id: string }>(`SELECT DISTINCT order_id FROM waits WHERE event = ?`, event)
      .toArray();
    this.sql.exec(`DELETE FROM waits WHERE event = ?`, event);
    await this.publish([{ type: "event.received", data: { event } }]);
    for (const r of rows) await this.advance(r.order_id, { kind: "event_received", event, data });
    return { delivered: rows.length };
  }

  // ------------------------------------------------------------------- jobs

  /**
   * Hand the oldest queued job to a runner, if the factory's concurrency and
   * daily budget allow it. Learnings are appended to the brief at claim time
   * so machines always see the latest preferences.
   */
  async claim(runner: string, harnesses: MachineSpec["harness"][]): Promise<JobTicket | null> {
    if (!this.sql.exec(`SELECT 1 FROM meta WHERE key = 'id'`).toArray().length) return null;
    const { spec } = this.spec();
    const running = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'`).one().n;
    if (running >= spec.budget.concurrentRuns) return null;

    const queued = this.sql
      .exec<Row>(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 20`)
      .toArray()
      .find((j) => harnesses.includes((JSON.parse(String(j.machine)) as MachineSpec).harness));
    if (!queued) return null;

    if (this.spentToday() >= spec.budget.dailyUsd) {
      const recent = this.sql
        .exec(`SELECT 1 FROM events WHERE type = 'budget.blocked' AND at > ?`, Date.now() - 3_600_000)
        .toArray().length;
      if (!recent) await this.publish([{ type: "budget.blocked", data: { dailyUsd: spec.budget.dailyUsd } }]);
      return null;
    }

    const now = Date.now();
    const leaseUntil = now + LEASE_MS;
    this.sql.exec(
      `UPDATE jobs SET status = 'running', runner = ?, started_at = ?, lease_until = ? WHERE id = ?`,
      runner,
      now,
      leaseUntil,
      queued.id,
    );
    const machine = JSON.parse(String(queued.machine)) as MachineSpec;
    await this.publish([
      {
        type: "job.started",
        orderId: String(queued.order_id),
        stationId: String(queued.station_id),
        machineId: machine.id,
        data: { jobId: queued.id, runner, attempt: queued.attempt },
      },
    ]);
    await this.scheduleAlarm();
    return {
      id: String(queued.id),
      factoryId: this.factoryId,
      orderId: String(queued.order_id),
      stationId: String(queued.station_id),
      tokenId: String(queued.token_id),
      purpose: queued.purpose as JobTicket["purpose"],
      machine,
      brief: this.withLearnings(String(queued.brief)),
      attempt: Number(queued.attempt),
      leaseUntil,
    };
  }

  private withLearnings(brief: string): string {
    const rows = this.sql
      .exec<{ level: string; statement: string }>(
        `SELECT level, statement FROM learnings WHERE confirmed = 1 AND level IN ('preference','principle') ORDER BY created_at`,
      )
      .toArray();
    if (!rows.length) return brief;
    const lines = rows.map((r) => `- (${r.level}) ${r.statement}`);
    return `${brief}\n\n## What the commissioner has told this factory before\n${lines.join("\n")}`;
  }

  async heartbeat(jobId: string, note?: string): Promise<{ ok: boolean }> {
    const job = this.sql.exec<Row>(`SELECT * FROM jobs WHERE id = ?`, jobId).toArray()[0];
    if (!job || job.status !== "running") return { ok: false };
    this.sql.exec(`UPDATE jobs SET lease_until = ?, note = COALESCE(?, note) WHERE id = ?`, Date.now() + LEASE_MS, note ?? null, jobId);
    if (note) {
      await this.publish([
        {
          type: "job.progress",
          orderId: String(job.order_id),
          stationId: String(job.station_id),
          machineId: String(job.machine_id),
          data: { jobId, note: note.slice(0, 240) },
        },
      ]);
    }
    await this.scheduleAlarm();
    return { ok: true };
  }

  async complete(jobId: string, result: JobResult): Promise<{ ok: boolean }> {
    const job = this.sql.exec<Row>(`SELECT * FROM jobs WHERE id = ?`, jobId).toArray()[0];
    if (!job || job.status !== "running") return { ok: false };
    const now = Date.now();
    const usd = result.usage?.usd ?? 0;
    const base = {
      orderId: String(job.order_id),
      stationId: String(job.station_id),
      machineId: String(job.machine_id),
    };
    if (result.transcript) {
      await this.env.ARTIFACTS.put(`${this.factoryId}/runs/${jobId}.log`, result.transcript);
    }

    if (result.ok) {
      this.sql.exec(`UPDATE jobs SET status = 'done', finished_at = ?, usd = ? WHERE id = ?`, now, usd, jobId);
      await this.publish([
        { type: "job.completed", ...base, data: { jobId, usd, durationMs: now - Number(job.started_at) } },
        ...(usd ? [{ type: "budget.charged" as const, ...base, data: { usd } }] : []),
      ]);
      await this.advance(base.orderId, { kind: "job_completed", tokenId: String(job.token_id), output: result.output });
      return { ok: true };
    }

    const attempt = Number(job.attempt);
    if (attempt < MAX_ATTEMPTS) {
      this.sql.exec(
        `UPDATE jobs SET status = 'queued', attempt = ?, runner = NULL, lease_until = NULL, error = ?, usd = usd + ?, finished_at = ? WHERE id = ?`,
        attempt + 1,
        result.error ?? "failed",
        usd,
        now,
        jobId,
      );
      await this.publish([
        { type: "job.failed", ...base, data: { jobId, error: result.error, retrying: true, attempt } },
        { type: "job.queued", ...base, data: { jobId, attempt: attempt + 1 } },
      ]);
      return { ok: true };
    }
    this.sql.exec(`UPDATE jobs SET status = 'failed', finished_at = ?, usd = ?, error = ? WHERE id = ?`, now, usd, result.error ?? "failed", jobId);
    await this.publish([{ type: "job.failed", ...base, data: { jobId, error: result.error, retrying: false, attempt } }]);
    await this.advance(base.orderId, {
      kind: "job_failed",
      tokenId: String(job.token_id),
      error: result.error ?? "machine failed",
    });
    return { ok: true };
  }

  /** Re-queue jobs whose runner disappeared; time out waits. */
  async alarm() {
    const now = Date.now();
    const expired = this.sql
      .exec<Row>(`SELECT * FROM jobs WHERE status = 'running' AND lease_until < ?`, now)
      .toArray();
    for (const job of expired) {
      await this.complete(String(job.id), { ok: false, error: "runner lease expired" });
    }
    const timedOut = this.sql
      .exec<{ token_id: string; order_id: string; event: string }>(
        `SELECT * FROM waits WHERE deadline IS NOT NULL AND deadline < ?`,
        now,
      )
      .toArray();
    for (const w of timedOut) {
      this.sql.exec(`DELETE FROM waits WHERE token_id = ?`, w.token_id);
      await this.advance(w.order_id, { kind: "event_received", event: w.event, data: { timedOut: true } });
    }
    await this.scheduleAlarm();
  }

  // -------------------------------------------------------------- decisions

  async resolveDecision(
    decisionId: string,
    resolution: { optionId?: string; text?: string; remember?: LearningLevel | "once" },
  ): Promise<DecisionRequest> {
    const row = this.sql.exec<{ data: string; status: string }>(`SELECT data, status FROM decisions WHERE id = ?`, decisionId).toArray()[0];
    if (!row) throw new Error("unknown decision");
    const d = JSON.parse(row.data) as DecisionRequest;
    if (d.status === "resolved") return d;
    if (resolution.optionId && d.options.length && !d.options.some((o) => o.id === resolution.optionId)) {
      throw new Error(`unknown option "${resolution.optionId}"`);
    }
    d.status = "resolved";
    d.resolvedAt = Date.now();
    d.resolution = resolution;
    this.sql.exec(`UPDATE decisions SET status = 'resolved', data = ? WHERE id = ?`, JSON.stringify(d), decisionId);

    const drafts: LedgerEventDraft[] = [
      {
        type: "decision.resolved",
        orderId: d.orderId,
        stationId: d.stationId,
        data: { decisionId, optionId: resolution.optionId ?? null, remember: resolution.remember ?? "once" },
      },
    ];
    if (resolution.remember && resolution.remember !== "once" && resolution.text?.trim()) {
      const learning: Learning = {
        id: newId(),
        factoryId: d.factoryId,
        level: resolution.remember,
        statement: resolution.text.trim(),
        sourceDecisionId: d.id,
        createdAt: Date.now(),
        // The commissioner chose the level explicitly, so it takes effect now.
        confirmed: true,
      };
      this.sql.exec(
        `INSERT INTO learnings (id, level, statement, source_decision_id, confirmed, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
        learning.id,
        learning.level,
        learning.statement,
        learning.sourceDecisionId ?? null,
        learning.createdAt,
      );
      drafts.push({ type: "learning.recorded", orderId: d.orderId, data: { level: learning.level, statement: learning.statement } });
    }
    await this.publish(drafts);
    await this.advance(d.orderId, {
      kind: "decision_resolved",
      tokenId: d.tokenId,
      optionId: resolution.optionId,
      text: resolution.text,
    });
    return d;
  }

  async deferDecision(decisionId: string): Promise<void> {
    const row = this.sql.exec<{ data: string }>(`SELECT data FROM decisions WHERE id = ?`, decisionId).toArray()[0];
    if (!row) throw new Error("unknown decision");
    const d = JSON.parse(row.data) as DecisionRequest;
    if (d.status !== "open") return;
    d.status = "deferred";
    this.sql.exec(`UPDATE decisions SET status = 'deferred', data = ? WHERE id = ?`, JSON.stringify(d), decisionId);
  }

  async reopenDeferred(): Promise<number> {
    const rows = this.sql.exec<{ id: string; data: string }>(`SELECT id, data FROM decisions WHERE status = 'deferred'`).toArray();
    for (const r of rows) {
      const d = JSON.parse(r.data) as DecisionRequest;
      d.status = "open";
      this.sql.exec(`UPDATE decisions SET status = 'open', data = ? WHERE id = ?`, JSON.stringify(d), r.id);
    }
    return rows.length;
  }

  // -------------------------------------------------------------- artifacts

  async artifact(id: string): Promise<Artifact | null> {
    const row = this.sql.exec<Row>(`SELECT * FROM artifacts WHERE id = ?`, id).toArray()[0];
    if (!row) return null;
    const obj = await this.env.ARTIFACTS.get(`${this.factoryId}/${id}`);
    return { ...this.toArtifact(row), content: obj ? await obj.text() : "" };
  }

  async reviewArtifact(id: string, verdict: "accepted" | "rejected", note?: string): Promise<void> {
    const row = this.sql.exec<Row>(`SELECT * FROM artifacts WHERE id = ?`, id).toArray()[0];
    if (!row) throw new Error("unknown artifact");
    this.sql.exec(`UPDATE artifacts SET status = ? WHERE id = ?`, verdict, id);
    await this.publish([
      {
        type: verdict === "accepted" ? "artifact.accepted" : "artifact.rejected",
        orderId: String(row.order_id),
        stationId: String(row.station_id),
        data: { artifactId: id, note: note ?? null },
      },
    ]);
  }

  private toArtifact(r: Row): Artifact {
    return {
      id: String(r.id),
      factoryId: this.factoryId,
      orderId: String(r.order_id),
      stationId: String(r.station_id),
      kind: String(r.kind),
      title: String(r.title),
      status: r.status as Artifact["status"],
      createdAt: Number(r.created_at),
    };
  }

  // --------------------------------------------------------------- snapshot

  async snapshot(sinceMs = 7 * DAY_MS): Promise<FactorySnapshot> {
    const { spec, version } = this.spec();
    const since = Date.now() - sinceMs;
    const orders = this.sql
      .exec<{ data: string }>(`SELECT data FROM orders WHERE updated_at > ? OR status IN ('running','waiting') ORDER BY created_at DESC LIMIT 200`, since)
      .toArray()
      .map((r) => summarizeOrder(JSON.parse(r.data) as WorkOrder));
    const decisions = this.sql
      .exec<{ data: string }>(`SELECT data FROM decisions WHERE status != 'resolved' OR created_at > ? ORDER BY created_at DESC LIMIT 200`, since)
      .toArray()
      .map((r) => JSON.parse(r.data) as DecisionRequest);
    const artifacts = this.sql
      .exec<Row>(`SELECT * FROM artifacts WHERE created_at > ? ORDER BY created_at DESC LIMIT 500`, since)
      .toArray()
      .map((r) => this.toArtifact(r));
    const learnings = this.sql
      .exec<Row>(`SELECT * FROM learnings ORDER BY created_at DESC`)
      .toArray()
      .map(
        (r): Learning => ({
          id: String(r.id),
          factoryId: this.factoryId,
          level: r.level as LearningLevel,
          statement: String(r.statement),
          sourceDecisionId: r.source_decision_id ? String(r.source_decision_id) : undefined,
          confirmed: Boolean(r.confirmed),
          createdAt: Number(r.created_at),
        }),
      );
    const events = this.sql
      .exec<Row>(`SELECT * FROM (SELECT * FROM events WHERE at > ? ORDER BY seq DESC LIMIT 5000) ORDER BY seq`, since)
      .toArray()
      .map(
        (r): LedgerEvent => ({
          seq: Number(r.seq),
          at: Number(r.at),
          factoryId: this.factoryId,
          type: r.type as LedgerEvent["type"],
          orderId: (r.order_id as string | null) ?? null,
          stationId: (r.station_id as string | null) ?? null,
          machineId: (r.machine_id as string | null) ?? null,
          data: JSON.parse(String(r.data)),
        }),
      );

    const active = this.sql
      .exec<Row>(`SELECT * FROM jobs WHERE status IN ('queued','running') ORDER BY created_at`)
      .toArray();
    const titles = new Map(orders.map((o) => [o.id, o.title]));
    const machines: MachineStatus[] = spec.machines.map((m) => {
      const job = active.find((j) => j.machine_id === m.id && j.status === "running") ?? active.find((j) => j.machine_id === m.id);
      return {
        id: m.id,
        name: m.name,
        form: m.form,
        color: m.color,
        mandate: m.mandate,
        state: job ? (job.status as "queued" | "running") : "idle",
        since: job ? Number(job.started_at ?? job.created_at) : undefined,
        note: job?.note ? String(job.note) : undefined,
        orderTitle: job ? titles.get(String(job.order_id)) : undefined,
      };
    });

    return { spec, version, orders, decisions, artifacts, machines, learnings, spentTodayUsd: this.spentToday(), events };
  }
}
