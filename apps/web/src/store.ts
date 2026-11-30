import { useSyncExternalStore } from "react";
import type { FactorySnapshot, LedgerEvent, LiveMessage } from "@factory/kernel";
import { api, liveUrl, Unauthorized } from "./api";
import { sound } from "./sound";

export type Range = 1 | 3 | 7 | 30;

export interface State {
  status: "loading" | "ready" | "unauthorized" | "error";
  error?: string;
  range: Range;
  live: boolean;
  now: number;
  factories: FactorySnapshot[];
  /** All ledger events across factories in the range, ordered by time. */
  events: LedgerEvent[];
}

/**
 * The client store. The ledger stream is applied immediately so the floor
 * reacts within a frame; lists (decisions, orders, artifacts) are refreshed
 * from snapshots shortly after, so they always reflect the server.
 */
class Store {
  state: State = { status: "loading", range: 7, live: false, now: Date.now(), factories: [], events: [] };
  private listeners = new Set<() => void>();
  private ws?: WebSocket;
  private refreshTimer?: number;
  private retry = 0;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get = () => this.state;

  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  async load() {
    try {
      const { now, factories } = await api.world(this.state.range);
      const events = factories.flatMap((f) => f.events).sort((a, b) => a.at - b.at || a.seq - b.seq);
      this.set({ status: "ready", now, factories, events, error: undefined });
      this.connect();
    } catch (err) {
      if (err instanceof Unauthorized) this.set({ status: "unauthorized" });
      else this.set({ status: "error", error: (err as Error).message });
    }
  }

  setRange(range: Range) {
    this.set({ range });
    void this.load();
  }

  refreshSoon() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => void this.load(), 400);
  }

  private connect() {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    const ws = new WebSocket(liveUrl());
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.set({ live: true });
    };
    ws.onmessage = (m) => {
      if (m.data === "pong") return;
      const msg = JSON.parse(m.data as string) as LiveMessage;
      if (msg.type !== "event") return;
      const e = msg.event;
      if (this.state.events.some((x) => x.factoryId === e.factoryId && x.seq === e.seq)) return;
      this.set({ events: [...this.state.events, e], now: Date.now() });
      sound.forEvent(e);
      this.refreshSoon();
    };
    ws.onclose = () => {
      this.set({ live: false });
      const delay = Math.min(30_000, 1000 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
    const ping = window.setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("ping");
      else clearInterval(ping);
    }, 25_000);
  }
}

export const store = new Store();

export function useStore(): State {
  return useSyncExternalStore(store.subscribe, store.get);
}

/** Re-render every `ms` so relative times ("Running 2m") stay current. */
export function useClock(ms = 15_000): number {
  return useSyncExternalStore(
    (fn) => {
      const t = setInterval(fn, ms);
      return () => clearInterval(t);
    },
    () => Math.floor(Date.now() / ms) * ms,
  );
}
