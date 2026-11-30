#!/usr/bin/env node
/**
 * End-to-end check of the first milestone against a running control plane:
 * install the research factory, commission a dossier, let a runner work it,
 * and confirm that artifacts shipped and the ledger recorded every step.
 *
 *   pnpm --filter @factory/control dev     # in one terminal
 *   pnpm smoke                             # in another
 */
import { spawn } from "node:child_process";

const URL_ = process.env.CONTROL_URL ?? "http://localhost:8787";
const OWNER = process.env.OWNER_TOKEN ?? "dev-owner";
const RUNNER = process.env.RUNNER_TOKEN ?? "dev-runner";

async function api(path, body, method = body ? "POST" : "GET") {
  const res = await fetch(`${URL_}/api${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${OWNER}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

function assert(cond, msg) {
  if (!cond) {
    console.error(`✗ ${msg}`);
    process.exit(1);
  }
  console.log(`✓ ${msg}`);
}

const install = await api("/templates/personal-research/install", {});
assert(install.ok || install.issues?.[0]?.message?.includes("already exists"), "research factory installed");

const order = await api("/factories/personal-research/orders", {
  lineId: "overnight-dossier",
  input: { subject: "How medieval guilds governed quality", angle: "what this means for AI-made work" },
});
assert(order.status === "running", `work order ${order.id} commissioned`);

await new Promise((resolve, reject) => {
  const child = spawn("pnpm", ["--filter", "@factory/runner", "start", "--until-idle"], {
    stdio: "inherit",
    env: { ...process.env, CONTROL_URL: URL_, RUNNER_TOKEN: RUNNER, RUNNER_OVERRIDE: "scripted", RUNNER_CONCURRENCY: "1" },
  });
  child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`runner exited ${code}`))));
});

const snap = await api("/factories/personal-research");
const finished = snap.orders.find((o) => o.id === order.id);
assert(finished?.status === "completed", "work order completed");
const shipped = snap.artifacts.filter((a) => a.orderId === order.id);
assert(shipped.length === 2, "dossier and questions shipped");
const types = new Set(snap.events.filter((e) => e.orderId === order.id).map((e) => e.type));
for (const t of ["order.created", "job.queued", "job.started", "job.completed", "artifact.shipped", "order.completed"]) {
  assert(types.has(t), `ledger recorded ${t}`);
}
const dossier = await api(`/factories/personal-research/artifacts/${shipped.find((a) => a.kind === "dossier").id}`);
assert(dossier.content.includes("[scripted]"), "artifact content stored and labelled as scripted");
console.log("\nsmoke test passed");
