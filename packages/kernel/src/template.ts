/**
 * Minimal template language for station inputs:
 *   {{input.topic}}                  commissioner input
 *   {{order.title}}                  work order fields
 *   {{stations.research.output}}     a station's whole output
 *   {{stations.gate.output.notes}}   a field inside a station's output
 *
 * Objects render as indented JSON, except `{ text }` outputs which render as
 * their text. Missing values render as an empty string.
 */

export interface TemplateScope {
  input: Record<string, string>;
  order: { id: string; title: string };
  stations: Record<string, { output: unknown }>;
}

export function getPath(value: unknown, path: string): unknown {
  if (!path) return value;
  let cur: unknown = value;
  for (const key of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

export function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object" && value && Object.keys(value).length === 1 && "text" in value) {
    return stringify((value as { text: unknown }).text);
  }
  return JSON.stringify(value, null, 2);
}

export function render(template: string, scope: TemplateScope): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, path: string) =>
    stringify(getPath(scope, path)),
  );
}
