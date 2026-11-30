import type { JobResult, JobTicket } from "@factory/kernel";
import type { Harness, HarnessContext } from "./types.js";

/**
 * A deterministic harness for tests and local development without model
 * access. It does no real work: every output it returns is labelled
 * "[scripted]" so it can never be mistaken for production output.
 */

type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; minItems?: number };

export function sample(schema: Schema | undefined, label: string): unknown {
  if (!schema) return `[scripted] ${label}`;
  switch (schema.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(schema.properties ?? {})) out[k] = sample(v, `${label}.${k}`);
      return out;
    }
    case "array":
      return Array.from({ length: Math.max(schema.minItems ?? 1, 1) }, (_, i) => sample(schema.items, `${label}[${i}]`));
    case "boolean":
      return true;
    case "number":
    case "integer":
      return 1;
    default:
      return `[scripted] ${label}`;
  }
}

export function scriptedHarness(delayMs = Number(process.env.SCRIPTED_DELAY_MS ?? 0)): Harness {
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => (clearTimeout(t), resolve()));
    });
  return {
    name: "scripted",
    async run(ticket: JobTicket, ctx: HarnessContext): Promise<JobResult> {
      ctx.progress(`[scripted] ${ticket.machine.name} working on ${ticket.stationId}`);
      if (delayMs) await wait(delayMs, ctx.signal);
      const output =
        ticket.purpose === "evaluate"
          ? { pass: true, notes: "[scripted] evaluation always passes" }
          : ticket.machine.outputSchema
            ? sample(ticket.machine.outputSchema as Schema, ticket.machine.id)
            : { text: `[scripted] ${ticket.machine.name} output for station ${ticket.stationId}.\n\n${ticket.brief.split("## Task")[1]?.trim().slice(0, 400) ?? ""}` };
      return { ok: true, output, usage: { usd: 0 }, transcript: "[scripted run]" };
    },
  };
}
