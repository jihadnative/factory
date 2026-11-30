import { describe, expect, it } from "vitest";
import { describe as describeItem, estimateUsd, isTransient } from "../src/harness/codex.js";
import { sample } from "../src/harness/scripted.js";

describe("codex harness translation", () => {
  it("turns harness items into floor notes", () => {
    expect(describeItem({ id: "1", type: "web_search", query: "gharar" })).toBe("Searching: gharar");
    expect(
      describeItem({ id: "2", type: "todo_list", items: [{ text: "a", completed: true }, { text: "b", completed: false }] }),
    ).toBe("Next: b");
    expect(describeItem({ id: "3", type: "agent_message", text: "hi" })).toBeNull();
  });

  it("treats Codex reconnect notices as transient", () => {
    expect(isTransient("Reconnecting... 2/5 (stream disconnected before completion: Attack attempt detected)")).toBe(true);
    expect(isTransient("Quota exceeded. Check your plan and billing details.")).toBe(false);
  });

  it("estimates cost from usage", () => {
    const usd = estimateUsd({
      input_tokens: 1_000_000,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 100_000,
      reasoning_output_tokens: 0,
    });
    expect(usd).toBeCloseTo(2.25);
  });
});

describe("scripted harness", () => {
  it("produces schema-shaped, clearly labelled output", () => {
    const out = sample(
      {
        type: "object",
        properties: { questions: { type: "array", minItems: 3, items: { type: "object", properties: { q: { type: "string" } } } } },
      },
      "x",
    ) as { questions: { q: string }[] };
    expect(out.questions).toHaveLength(3);
    expect(out.questions[0]!.q).toMatch(/^\[scripted\]/);
  });
});
