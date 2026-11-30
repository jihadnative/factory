import type { Artifact, DecisionRequest, FactorySnapshot, LearningLevel, OrderSummary } from "@factory/kernel";

const TOKEN_KEY = "factory.token";

export const token = {
  get: () => localStorage.getItem(TOKEN_KEY) ?? "",
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
};

export class Unauthorized extends Error {}

async function request<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token.get()}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) throw new Unauthorized("unauthorized");
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `request failed (${res.status})`);
  return data;
}

export const api = {
  world: (days: number) => request<{ now: number; factories: FactorySnapshot[] }>(`/world?days=${days}`),
  templates: () => request<{ templates: string[] }>("/templates"),
  installTemplate: (name: string) =>
    request<{ ok: boolean; issues?: { message: string }[] }>(`/templates/${name}/install`, {}),
  commission: (factoryId: string, lineId: string, input: Record<string, string>) =>
    request<OrderSummary>(`/factories/${factoryId}/orders`, { lineId, input }),
  cancel: (factoryId: string, orderId: string) => request(`/factories/${factoryId}/orders/${orderId}/cancel`, {}),
  resolve: (d: DecisionRequest, r: { optionId?: string; text?: string; remember?: LearningLevel | "once" }) =>
    request<DecisionRequest>(`/factories/${d.factoryId}/decisions/${d.id}/resolve`, r),
  defer: (d: DecisionRequest) => request(`/factories/${d.factoryId}/decisions/${d.id}/defer`, {}),
  artifact: (factoryId: string, id: string) => request<Artifact>(`/factories/${factoryId}/artifacts/${id}`),
  review: (a: Artifact, verdict: "accepted" | "rejected", note?: string) =>
    request(`/factories/${a.factoryId}/artifacts/${a.id}/review`, { verdict, note }),
};

export function liveUrl(): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/live?token=${encodeURIComponent(token.get())}`;
}
