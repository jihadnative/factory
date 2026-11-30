import { mkdir, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { JobResult, JobTicket } from "@factory/kernel";
import { codexHarness } from "./harness/codex.js";
import { scriptedHarness } from "./harness/scripted.js";
import type { Harness } from "./harness/types.js";

/**
 * The runner is a long-lived Linux process that claims machine jobs from the
 * control plane and executes them through an agent harness. Run as many as
 * you like; the control plane leases each job to exactly one runner and
 * re-queues it if the runner stops heartbeating.
 *
 *   CONTROL_URL            control plane origin, e.g. https://factory.example.com
 *   RUNNER_TOKEN           shared secret matching the control plane
 *   RUNNER_NAME            label shown in the ledger (default: hostname)
 *   RUNNER_CONCURRENCY     parallel jobs (default 2)
 *   RUNNER_HARNESSES       comma list of harnesses to accept (default: codex)
 *   RUNNER_OVERRIDE        "scripted" runs every job through the scripted
 *                          harness (development only; outputs are labelled)
 *   RUNNER_WORKDIR         scratch directory for job workspaces
 *   OPENAI_API_KEY         used by the Codex harness
 */

const CONTROL_URL = (process.env.CONTROL_URL ?? "http://localhost:8787").replace(/\/$/, "");
const TOKEN = process.env.RUNNER_TOKEN ?? "";
const NAME = process.env.RUNNER_NAME ?? hostname();
const CONCURRENCY = Number(process.env.RUNNER_CONCURRENCY ?? 2);
const OVERRIDE = process.env.RUNNER_OVERRIDE;
const WORKDIR = resolve(process.env.RUNNER_WORKDIR ?? "runner-workdir");
const HEARTBEAT_MS = 30_000;
const IDLE_MS = Number(process.env.RUNNER_POLL_MS ?? 5_000);
const ONCE = process.argv.includes("--until-idle");

const harnesses = new Map<string, Harness>();
const scripted = scriptedHarness();
harnesses.set("scripted", scripted);
const accepted = (process.env.RUNNER_HARNESSES ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
if (accepted.includes("codex") && OVERRIDE !== "scripted") {
  harnesses.set("codex", codexHarness({ apiKey: process.env.OPENAI_API_KEY }));
}

async function call<T>(path: string, body: unknown): Promise<{ status: number; data: T | null }> {
  const res = await fetch(`${CONTROL_URL}/api/runner${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  if (res.status === 204) return { status: 204, data: null };
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return { status: res.status, data: (await res.json()) as T };
}

async function execute(ticket: JobTicket): Promise<void> {
  const base = `/jobs/${ticket.factoryId}/${ticket.id}`;
  const harness = OVERRIDE === "scripted" ? scripted : harnesses.get(ticket.machine.harness);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ticket.machine.timeoutMinutes * 60_000);
  let pendingNote: string | undefined;
  let lastSent = 0;

  const beat = async (note?: string) => {
    try {
      const { data } = await call<{ ok: boolean }>(`${base}/heartbeat`, { note });
      if (data && !data.ok) controller.abort(); // job was cancelled or reassigned
    } catch (err) {
      console.warn(`[runner] heartbeat failed: ${(err as Error).message}`);
    }
  };
  // Progress notes are throttled so a chatty harness cannot flood the ledger.
  const progress = (note: string) => {
    pendingNote = note;
    if (Date.now() - lastSent > 4_000) {
      lastSent = Date.now();
      const n = pendingNote;
      pendingNote = undefined;
      void beat(n);
    }
  };
  const timer = setInterval(() => {
    const n = pendingNote;
    pendingNote = undefined;
    void beat(n);
  }, HEARTBEAT_MS);

  const workdir = join(WORKDIR, ticket.id);
  await mkdir(workdir, { recursive: true });
  let result: JobResult;
  try {
    if (!harness) throw new Error(`runner has no "${ticket.machine.harness}" harness`);
    console.log(`[runner] ${ticket.machine.name} → ${ticket.stationId} (${harness.name}, attempt ${ticket.attempt})`);
    result = await harness.run(ticket, { progress, signal: controller.signal, workdir });
    if (controller.signal.aborted && result.ok) result = { ok: false, error: "aborted" };
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearInterval(timer);
    clearTimeout(timeout);
  }
  await call(`${base}/complete`, result);
  console.log(`[runner] ${ticket.machine.name} ${result.ok ? "done" : `failed: ${result.error}`}`);
  await rm(workdir, { recursive: true, force: true });
}

async function worker(slot: number): Promise<void> {
  for (;;) {
    let ticket: JobTicket | null = null;
    try {
      const claimAs = OVERRIDE === "scripted" ? ["codex", "claude", "scripted"] : [...harnesses.keys()];
      ticket = (await call<JobTicket>("/claim", { runner: `${NAME}#${slot}`, harnesses: claimAs })).data;
    } catch (err) {
      console.warn(`[runner] claim failed: ${(err as Error).message}`);
    }
    if (ticket) {
      await execute(ticket);
      continue;
    }
    if (ONCE) return;
    await new Promise((r) => setTimeout(r, IDLE_MS));
  }
}

console.log(`[runner] ${NAME} → ${CONTROL_URL} · harnesses: ${OVERRIDE === "scripted" ? "scripted (override)" : [...harnesses.keys()].join(", ")}`);
await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => worker(i)));
