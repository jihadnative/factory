import { z } from "zod";

/**
 * The factory specification.
 *
 * A factory is a portable, versioned object. Creating a new factory means
 * producing a document that validates against this schema, not deploying
 * new code. Running work orders pin the version they started with.
 */

const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "lowercase letters, digits, - and _ only");

/** What the factory is allowed to do without asking. */
export const Autonomy = z.enum(["autonomous", "approval_required", "forbidden"]);
export type Autonomy = z.infer<typeof Autonomy>;

export const MachineSpec = z.object({
  id,
  name: z.string(),
  /** One line describing the machine's mandate. Shown on the floor. */
  mandate: z.string(),
  /** Which harness executes this machine. */
  harness: z.enum(["codex", "claude", "scripted"]).default("codex"),
  model: z.string().optional(),
  /** Standing instructions. Station input is appended per run. */
  instructions: z.string(),
  /**
   * JSON Schema the machine's final output must satisfy. Optional: without it
   * the output is free text under `{ text }`.
   */
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  /** Capabilities granted to the harness for this machine. */
  capabilities: z
    .object({
      web: z.boolean().default(false),
      shell: z.boolean().default(false),
      writeFiles: z.boolean().default(false),
    })
    .default({ web: false, shell: false, writeFiles: false }),
  /** Visual identity on the floor. */
  form: z.enum(["scout", "press", "loom", "crane", "lens", "kiln"]).default("press"),
  color: z.string().default("#7fbf9a"),
  timeoutMinutes: z.number().int().positive().max(240).default(30),
});
export type MachineSpec = z.infer<typeof MachineSpec>;

/** Condition evaluated against a station's output. */
export const Condition = z.object({
  /** Dot path into the referenced output, e.g. `verdict` or `scores.clarity`. */
  path: z.string(),
  equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
  exists: z.boolean().optional(),
  /** Station whose output is tested. Defaults to the previous station. */
  station: id.optional(),
});
export type Condition = z.infer<typeof Condition>;

const base = {
  id,
  label: z.string().optional(),
};

/**
 * The eight station types of the production language.
 * `next` of null/undefined ends the line (only valid after a ship station or
 * when the line produces no artifact).
 */
export const MachineStation = z.object({
  ...base,
  type: z.literal("machine"),
  machine: id,
  /** Template rendered into the machine's run prompt. */
  input: z.string(),
  next: id.nullable().optional(),
});

export const ToolStation = z.object({
  ...base,
  type: z.literal("tool"),
  tool: z.enum(["template", "collect", "noop"]),
  /** For `template`: a template string. For `collect`: station ids. */
  args: z.record(z.string(), z.unknown()).default({}),
  next: id.nullable().optional(),
});

export const HumanStation = z.object({
  ...base,
  type: z.literal("human"),
  question: z.string(),
  why: z.string().optional(),
  /** Template for the context block shown with the question. */
  context: z.string().optional(),
  options: z
    .array(z.object({ id, label: z.string(), consequence: z.string().optional() }))
    .default([]),
  allowFreeText: z.boolean().default(true),
  method: z.enum(["tap", "conversation", "review"]).default("tap"),
  estimatedMinutes: z.number().positive().default(2),
  /** Where to go per option id. Falls back to `next`. */
  routes: z.record(z.string(), id).default({}),
  next: id.nullable().optional(),
});

export const ParallelStation = z.object({
  ...base,
  type: z.literal("parallel"),
  /** Entry station of each branch. Each branch runs until it reaches `join`. */
  branches: z.array(id).min(2),
  join: id,
});

export const GateStation = z.object({
  ...base,
  type: z.literal("gate"),
  /** Name of the standard (must exist in factory.standards). */
  standard: id,
  /** Machine that evaluates. It must return `{ pass: boolean, notes: string }`. */
  evaluator: id,
  /** Station whose output is evaluated. */
  subject: id,
  pass: id,
  fail: id,
  /** After this many failures, escalate to a human decision. */
  maxAttempts: z.number().int().positive().default(2),
});

export const RouterStation = z.object({
  ...base,
  type: z.literal("router"),
  routes: z.array(z.object({ when: Condition, next: id })).min(1),
  default: id,
});

export const WaitStation = z.object({
  ...base,
  type: z.literal("wait"),
  /** External event name, e.g. `voice_note` or `client_approval`. */
  event: z.string(),
  timeoutMinutes: z.number().positive().optional(),
  next: id.nullable().optional(),
  onTimeout: id.optional(),
});

export const ShipStation = z.object({
  ...base,
  type: z.literal("ship"),
  /** Station whose output becomes the artifact. */
  from: id,
  artifact: z.object({
    kind: z.enum(["dossier", "draft", "questions", "report", "asset", "change"]),
    /** Template for the artifact title. */
    title: z.string(),
  }),
  /** External action class this ship performs, checked against policies. */
  action: z.string().default("store_artifact"),
  next: id.nullable().optional(),
});

export const Station = z.discriminatedUnion("type", [
  MachineStation,
  ToolStation,
  HumanStation,
  ParallelStation,
  GateStation,
  RouterStation,
  WaitStation,
  ShipStation,
]);
export type Station = z.infer<typeof Station>;
export type StationType = Station["type"];
export type MachineStation = z.infer<typeof MachineStation>;
export type HumanStation = z.infer<typeof HumanStation>;
export type GateStation = z.infer<typeof GateStation>;
export type ShipStation = z.infer<typeof ShipStation>;

export const ProductionLine = z.object({
  id,
  name: z.string(),
  description: z.string().default(""),
  /** Fields the commissioner provides when starting a work order. */
  inputs: z
    .array(
      z.object({
        id,
        label: z.string(),
        kind: z.enum(["text", "longtext"]).default("text"),
        required: z.boolean().default(true),
      }),
    )
    .default([]),
  entry: id,
  stations: z.array(Station).min(1),
});
export type ProductionLine = z.infer<typeof ProductionLine>;

export const Trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({
    kind: z.literal("schedule"),
    /** Standard 5-field cron, UTC. */
    cron: z.string(),
    line: id,
    input: z.record(z.string(), z.string()).default({}),
  }),
  z.object({ kind: z.literal("event"), event: z.string(), line: id }),
]);

export const FactorySpec = z.object({
  id,
  name: z.string(),
  charter: z.string(),
  objectives: z.array(z.string()).default([]),
  /** Named context sources. Managed by the librarian. */
  context: z
    .array(z.object({ id, description: z.string() }))
    .default([]),
  machines: z.array(MachineSpec).min(1),
  lines: z.array(ProductionLine).min(1),
  /** Action class → autonomy. Unlisted actions require approval. */
  policies: z.record(z.string(), Autonomy).default({ store_artifact: "autonomous" }),
  standards: z
    .array(z.object({ id, description: z.string() }))
    .default([]),
  /** Principles are inviolable constraints passed to every machine. */
  principles: z.array(z.string()).default([]),
  budget: z
    .object({
      dailyUsd: z.number().nonnegative().default(10),
      concurrentRuns: z.number().int().positive().default(2),
    })
    .default({ dailyUsd: 10, concurrentRuns: 2 }),
  triggers: z.array(Trigger).default([{ kind: "manual" }]),
});
export type FactorySpec = z.infer<typeof FactorySpec>;
export type FactorySpecInput = z.input<typeof FactorySpec>;
