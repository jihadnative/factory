import { FactorySpec, type ProductionLine, type Station } from "./spec.js";

export interface SpecIssue {
  path: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; spec: FactorySpec }
  | { ok: false; issues: SpecIssue[] };

/** Every station id a station can transfer control to. */
export function successors(station: Station): string[] {
  switch (station.type) {
    case "machine":
    case "tool":
    case "wait":
    case "ship":
      return [
        ...(station.next ? [station.next] : []),
        ...(station.type === "wait" && station.onTimeout ? [station.onTimeout] : []),
      ];
    case "human":
      return [...new Set([...(station.next ? [station.next] : []), ...Object.values(station.routes)])];
    case "parallel":
      return [...station.branches];
    case "gate":
      return [station.pass, station.fail];
    case "router":
      return [...station.routes.map((r) => r.next), station.default];
  }
}

/**
 * Parse and check a factory specification: schema first, then referential
 * integrity of the production graph. Agents (the architect) write specs, so
 * the errors are written to be actionable.
 */
export function validateFactory(input: unknown): ValidationResult {
  const parsed = FactorySpec.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    };
  }
  const spec = parsed.data;
  const issues: SpecIssue[] = [];
  const machineIds = new Set<string>();
  spec.machines.forEach((m, i) => {
    if (machineIds.has(m.id)) issues.push({ path: `machines.${i}.id`, message: `duplicate machine "${m.id}"` });
    machineIds.add(m.id);
  });
  const standardIds = new Set(spec.standards.map((s) => s.id));
  const lineIds = new Set<string>();

  spec.lines.forEach((line, li) => {
    const p = `lines.${li}`;
    if (lineIds.has(line.id)) issues.push({ path: `${p}.id`, message: `duplicate line "${line.id}"` });
    lineIds.add(line.id);
    issues.push(...validateLine(line, p, machineIds, standardIds));
  });

  for (const [ti, t] of spec.triggers.entries()) {
    if (t.kind !== "manual" && !lineIds.has(t.line)) {
      issues.push({ path: `triggers.${ti}.line`, message: `unknown line "${t.line}"` });
    }
  }

  return issues.length ? { ok: false, issues } : { ok: true, spec };
}

function validateLine(
  line: ProductionLine,
  p: string,
  machineIds: Set<string>,
  standardIds: Set<string>,
): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const byId = new Map<string, Station>();
  line.stations.forEach((s, si) => {
    if (byId.has(s.id)) issues.push({ path: `${p}.stations.${si}.id`, message: `duplicate station "${s.id}"` });
    byId.set(s.id, s);
  });
  if (!byId.has(line.entry)) issues.push({ path: `${p}.entry`, message: `entry "${line.entry}" is not a station` });

  const ref = (sp: string, target: string, what = "station") => {
    if (!byId.has(target)) issues.push({ path: sp, message: `unknown ${what} "${target}"` });
  };

  line.stations.forEach((s, si) => {
    const sp = `${p}.stations.${si}`;
    for (const next of successors(s)) ref(`${sp}`, next);
    switch (s.type) {
      case "machine":
        if (!machineIds.has(s.machine)) issues.push({ path: `${sp}.machine`, message: `unknown machine "${s.machine}"` });
        break;
      case "gate":
        if (!machineIds.has(s.evaluator)) issues.push({ path: `${sp}.evaluator`, message: `unknown machine "${s.evaluator}"` });
        if (!standardIds.has(s.standard)) issues.push({ path: `${sp}.standard`, message: `unknown standard "${s.standard}"` });
        ref(`${sp}.subject`, s.subject);
        break;
      case "ship":
        ref(`${sp}.from`, s.from);
        break;
      case "parallel":
        ref(`${sp}.join`, s.join);
        if (s.branches.includes(s.join)) issues.push({ path: `${sp}.join`, message: "join cannot also be a branch" });
        break;
      case "router":
        s.routes.forEach((r, ri) => r.when.station && ref(`${sp}.routes.${ri}.when.station`, r.when.station));
        break;
      case "human":
        for (const key of Object.keys(s.routes)) {
          if (!s.options.some((o) => o.id === key)) {
            issues.push({ path: `${sp}.routes.${key}`, message: `route for unknown option "${key}"` });
          }
        }
        break;
    }
  });

  // Reachability: every station should be reachable from the entry.
  if (byId.has(line.entry)) {
    const seen = new Set<string>();
    const stack = [line.entry];
    while (stack.length) {
      const sid = stack.pop()!;
      if (seen.has(sid)) continue;
      seen.add(sid);
      const st = byId.get(sid);
      if (!st) continue;
      stack.push(...successors(st));
      if (st.type === "parallel") stack.push(st.join);
    }
    for (const sid of byId.keys()) {
      if (!seen.has(sid)) issues.push({ path: `${p}.stations`, message: `station "${sid}" is unreachable from entry` });
    }
  }
  return issues;
}
