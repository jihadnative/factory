import { DurableObject } from "cloudflare:workers";
import type { FactoryListing, LedgerEvent, LiveMessage } from "@factory/kernel";
import type { Env } from "./env.js";

/**
 * The world: a registry of factories and the live feed that every connected
 * client listens to. Factories push their ledger events here; this object
 * fans them out over hibernating WebSockets.
 */
export class WorldObject extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS factories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, charter TEXT NOT NULL,
      version INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  }

  register(listing: FactoryListing): void {
    this.sql.exec(
      `INSERT INTO factories (id, name, charter, version, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, charter = excluded.charter, version = excluded.version`,
      listing.id,
      listing.name,
      listing.charter,
      listing.version,
      listing.createdAt,
    );
  }

  list(): FactoryListing[] {
    return this.sql
      .exec<{ id: string; name: string; charter: string; version: number; created_at: number }>(
        `SELECT * FROM factories ORDER BY created_at`,
      )
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, charter: r.charter, version: r.version, createdAt: r.created_at }));
  }

  has(id: string): boolean {
    return this.sql.exec(`SELECT 1 FROM factories WHERE id = ?`, id).toArray().length > 0;
  }

  broadcast(events: LedgerEvent[]): void {
    const sockets = this.ctx.getWebSockets();
    if (!sockets.length) return;
    for (const event of events) {
      const msg = JSON.stringify({ type: "event", event } satisfies LiveMessage);
      for (const ws of sockets) {
        try {
          ws.send(msg);
        } catch {
          /* socket closing */
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "hello", at: Date.now() } satisfies LiveMessage));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") ws.send("pong");
  }

  webSocketClose(ws: WebSocket, code: number): void {
    try {
      ws.close(code, "closing");
    } catch {
      /* already closed */
    }
  }
}
