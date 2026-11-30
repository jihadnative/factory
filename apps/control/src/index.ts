import { Hono, type Context, type Next } from "hono";
import { validateFactory, type JobResult, type MachineSpec } from "@factory/kernel";
import nativeEditorial from "../../../templates/native-editorial.json";
import personalResearch from "../../../templates/personal-research.json";
import { factory, world, type Env } from "./env.js";

export { FactoryObject } from "./factory-object.js";
export { WorldObject } from "./world-object.js";

const TEMPLATES: Record<string, unknown> = {
  "personal-research": personalResearch,
  "native-editorial": nativeEditorial,
};

type App = { Bindings: Env };
const app = new Hono<App>();

function bearer(c: Context<App>): string | undefined {
  const h = c.req.header("Authorization");
  if (h?.startsWith("Bearer ")) return h.slice(7);
  return c.req.query("token") ?? undefined;
}

/** Owner auth. Behind Cloudflare Access in production; token as a second lock. */
async function owner(c: Context<App>, next: Next) {
  const expected = c.env.OWNER_TOKEN;
  if (expected && bearer(c) !== expected) return c.json({ error: "unauthorized" }, 401);
  await next();
}

async function runner(c: Context<App>, next: Next) {
  const expected = c.env.RUNNER_TOKEN;
  if (!expected || bearer(c) !== expected) return c.json({ error: "unauthorized" }, 401);
  await next();
}

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err.message }, 400);
});

// ------------------------------------------------------------------ owner API

const api = new Hono<App>();
api.use("*", owner);

api.get("/world", async (c) => {
  const days = Math.min(Number(c.req.query("days") ?? 7), 31);
  const listings = await world(c.env).list();
  const snapshots = await Promise.all(listings.map((l) => factory(c.env, l.id).snapshot(days * 86_400_000)));
  return c.json({ now: Date.now(), factories: snapshots });
});

api.get("/live", async (c) => {
  return world(c.env).fetch(c.req.raw);
});

api.get("/templates", (c) => c.json({ templates: Object.keys(TEMPLATES) }));

api.post("/templates/:name/install", async (c) => {
  const tpl = TEMPLATES[c.req.param("name")];
  if (!tpl) return c.json({ error: "unknown template" }, 404);
  return c.json(await createFactory(c.env, tpl, `installed from template ${c.req.param("name")}`));
});

api.post("/factories", async (c) => {
  const { spec } = await c.req.json<{ spec: unknown }>();
  return c.json(await createFactory(c.env, spec, "created"));
});

api.post("/factories/validate", async (c) => {
  const { spec } = await c.req.json<{ spec: unknown }>();
  return c.json(validateFactory(spec));
});

api.get("/factories/:id", async (c) => {
  await assertFactory(c.env, c.req.param("id"));
  return c.json(await factory(c.env, c.req.param("id")).snapshot());
});

api.put("/factories/:id/spec", async (c) => {
  const id = c.req.param("id");
  await assertFactory(c.env, id);
  const { spec, note } = await c.req.json<{ spec: unknown; note?: string }>();
  const r = await factory(c.env, id).init(spec, note ?? "revised");
  await world(c.env).register({ id, name: r.name, charter: r.charter, version: r.version, createdAt: Date.now() });
  return c.json({ version: r.version });
});

api.post("/factories/:id/orders", async (c) => {
  const id = c.req.param("id");
  await assertFactory(c.env, id);
  const body = await c.req.json<{ lineId: string; input: Record<string, string>; title?: string }>();
  return c.json(await factory(c.env, id).commission(body));
});

api.post("/factories/:id/orders/:oid/cancel", async (c) => {
  await factory(c.env, c.req.param("id")).cancel(c.req.param("oid"), "cancelled by owner");
  return c.json({ ok: true });
});

api.post("/factories/:id/decisions/:did/resolve", async (c) => {
  const body = await c.req.json<{ optionId?: string; text?: string; remember?: "once" | "preference" | "policy" | "principle" }>();
  return c.json(await factory(c.env, c.req.param("id")).resolveDecision(c.req.param("did"), body));
});

api.post("/factories/:id/decisions/:did/defer", async (c) => {
  await factory(c.env, c.req.param("id")).deferDecision(c.req.param("did"));
  return c.json({ ok: true });
});

api.get("/factories/:id/artifacts/:aid", async (c) => {
  const a = await factory(c.env, c.req.param("id")).artifact(c.req.param("aid"));
  return a ? c.json(a) : c.json({ error: "not found" }, 404);
});

api.post("/factories/:id/artifacts/:aid/review", async (c) => {
  const { verdict, note } = await c.req.json<{ verdict: "accepted" | "rejected"; note?: string }>();
  await factory(c.env, c.req.param("id")).reviewArtifact(c.req.param("aid"), verdict, note);
  return c.json({ ok: true });
});

api.post("/factories/:id/events", async (c) => {
  const { event, data } = await c.req.json<{ event: string; data?: unknown }>();
  return c.json(await factory(c.env, c.req.param("id")).externalEvent(event, data));
});

// ----------------------------------------------------------------- runner API

const run = new Hono<App>();
run.use("*", runner);

run.post("/claim", async (c) => {
  const { runner: name, harnesses } = await c.req.json<{ runner: string; harnesses: MachineSpec["harness"][] }>();
  const listings = await world(c.env).list();
  // Shuffle so one busy factory cannot starve the others.
  for (let i = listings.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [listings[i], listings[j]] = [listings[j]!, listings[i]!];
  }
  for (const l of listings) {
    const ticket = await factory(c.env, l.id).claim(name, harnesses);
    if (ticket) return c.json(ticket);
  }
  return c.body(null, 204);
});

run.post("/jobs/:factoryId/:jobId/heartbeat", async (c) => {
  const { note } = await c.req.json<{ note?: string }>().catch(() => ({ note: undefined }));
  return c.json(await factory(c.env, c.req.param("factoryId")).heartbeat(c.req.param("jobId"), note));
});

run.post("/jobs/:factoryId/:jobId/complete", async (c) => {
  const result = await c.req.json<JobResult>();
  return c.json(await factory(c.env, c.req.param("factoryId")).complete(c.req.param("jobId"), result));
});

app.route("/api/runner", run);
app.route("/api", api);

async function assertFactory(env: Env, id: string) {
  if (!(await world(env).has(id))) throw new Error(`unknown factory "${id}"`);
}

async function createFactory(env: Env, spec: unknown, note: string) {
  const r = validateFactory(spec);
  if (!r.ok) return { ok: false as const, issues: r.issues };
  if (await world(env).has(r.spec.id)) return { ok: false as const, issues: [{ path: "id", message: `factory "${r.spec.id}" already exists` }] };
  const created = await factory(env, r.spec.id).init(r.spec, note);
  await world(env).register({
    id: r.spec.id,
    name: r.spec.name,
    charter: r.spec.charter,
    version: created.version,
    createdAt: Date.now(),
  });
  return { ok: true as const, id: r.spec.id, version: created.version };
}

export default {
  fetch: app.fetch,
  /** Every five minutes: bring deferred decisions back each morning. */
  async scheduled(event: ScheduledController, env: Env) {
    const hour = new Date(event.scheduledTime).getUTCHours();
    const minute = new Date(event.scheduledTime).getUTCMinutes();
    if (hour === 12 && minute < 5) {
      for (const l of await world(env).list()) await factory(env, l.id).reopenDeferred();
    }
  },
} satisfies ExportedHandler<Env>;
