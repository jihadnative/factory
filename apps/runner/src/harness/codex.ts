import { Codex, type ThreadItem, type Usage } from "@openai/codex-sdk";
import { normalizeOutput, type JobResult, type JobTicket } from "@factory/kernel";
import type { Harness, HarnessContext } from "./types.js";

/**
 * Runs a machine through the Codex harness. We do not build an agent loop:
 * Codex owns tools, sandboxing and reasoning; we translate its event stream
 * into floor progress and its final message into station output.
 */

/** USD per million tokens, for cost accounting. Override per deployment. */
const PRICE_IN = Number(process.env.CODEX_PRICE_INPUT_PER_M ?? 1.25);
const PRICE_CACHED = Number(process.env.CODEX_PRICE_CACHED_PER_M ?? 0.125);
const PRICE_OUT = Number(process.env.CODEX_PRICE_OUTPUT_PER_M ?? 10);

export function estimateUsd(u: Usage | null): number {
  if (!u) return 0;
  const fresh = Math.max(0, u.input_tokens - u.cached_input_tokens);
  return (fresh * PRICE_IN + u.cached_input_tokens * PRICE_CACHED + (u.output_tokens + u.reasoning_output_tokens) * PRICE_OUT) / 1_000_000;
}

export function isTransient(message: string): boolean {
  return /^Reconnecting\b/i.test(message) || /stream disconnected/i.test(message);
}

export function describe(item: ThreadItem): string | null {
  switch (item.type) {
    case "web_search":
      return `Searching: ${item.query}`;
    case "command_execution":
      return `Running: ${item.command.slice(0, 120)}`;
    case "file_change":
      return `Editing ${item.changes.map((c) => c.path).join(", ").slice(0, 120)}`;
    case "mcp_tool_call":
      return `Using ${item.server}.${item.tool}`;
    case "todo_list": {
      const next = item.items.find((i) => !i.completed);
      return next ? `Next: ${next.text}` : null;
    }
    case "reasoning":
      return item.text ? item.text.split("\n")[0]!.replace(/\*\*/g, "").slice(0, 120) : null;
    default:
      return null;
  }
}

export function codexHarness(options: { apiKey?: string; codexPath?: string } = {}): Harness {
  const codex = new Codex({ apiKey: options.apiKey, codexPathOverride: options.codexPath });
  return {
    name: "codex",
    async run(ticket: JobTicket, ctx: HarnessContext): Promise<JobResult> {
      const m = ticket.machine;
      const thread = codex.startThread({
        model: m.model,
        workingDirectory: ctx.workdir,
        skipGitRepoCheck: true,
        sandboxMode: m.capabilities.writeFiles || m.capabilities.shell ? "workspace-write" : "read-only",
        approvalPolicy: "never",
        networkAccessEnabled: m.capabilities.web,
        webSearchMode: m.capabilities.web ? "live" : "disabled",
      });
      const transcript: string[] = [];
      let final = "";
      let usage: Usage | null = null;
      try {
        const { events } = await thread.runStreamed(ticket.brief, { signal: ctx.signal });
        for await (const ev of events) {
          if (ev.type === "item.started" || ev.type === "item.completed") {
            const note = describe(ev.item);
            if (note && ev.type === "item.started") ctx.progress(note);
            if (ev.type === "item.completed") {
              transcript.push(`[${ev.item.type}] ${JSON.stringify(ev.item).slice(0, 2000)}`);
              if (ev.item.type === "agent_message") final = ev.item.text;
            }
          } else if (ev.type === "turn.completed") {
            usage = ev.usage;
          } else if (ev.type === "turn.failed") {
            return { ok: false, error: ev.error.message, usage: { usd: estimateUsd(usage) }, transcript: transcript.join("\n") };
          } else if (ev.type === "error") {
            // Codex reports transient stream drops as errors while it retries on its own.
            // Only `turn.failed` (or the stream ending without an answer) is fatal.
            transcript.push(`[error] ${ev.message}`);
            if (isTransient(ev.message)) ctx.progress(`Connection dropped, Codex is retrying`);
            else return { ok: false, error: ev.message, transcript: transcript.join("\n") };
          }
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), transcript: transcript.join("\n") };
      }

      if (!final.trim()) {
        return { ok: false, error: "machine finished without an answer", usage: { usd: estimateUsd(usage) }, transcript: transcript.join("\n") };
      }
      const output = normalizeOutput(final);
      const u = usage as Usage | null;
      const result: JobResult = {
        ok: true,
        output,
        usage: { inputTokens: u?.input_tokens, outputTokens: u?.output_tokens, usd: estimateUsd(u) },
        transcript: transcript.join("\n"),
      };
      if (m.outputSchema && (typeof output !== "object" || output === null || "text" in (output as object))) {
        return { ...result, ok: false, error: "machine did not return the JSON its output schema requires" };
      }
      return result;
    },
  };
}
