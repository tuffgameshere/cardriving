// Costa Libre room server (Cloudflare Worker + Durable Object).
// It does one thing: whatever a player sends is passed to everyone else in the same room.
// Nothing is stored.
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 16;
const MAX_BYTES = 4096;      // one update from the game is about 1 KB
const MAX_PER_SECOND = 30;   // the game sends about 15

export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(/^\/room\/([a-z0-9-]{1,24})$/);
    if (!match) return new Response("Costa Libre room server is running.");
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    // Optional: set ALLOWED_ORIGIN (for example https://yourname.github.io) so other websites cannot use your server.
    if (env.ALLOWED_ORIGIN && request.headers.get("Origin") !== env.ALLOWED_ORIGIN)
      return new Response("This website may not use this room server", { status: 403 });
    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rates = new Map();
  }

  others(me) {
    return this.ctx.getWebSockets().filter((ws) => ws !== me && ws.readyState === 1);
  }

  send(ws, text) {
    try { ws.send(text); } catch (e) { /* that player is on the way out */ }
  }

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    const full = this.others(null).filter((ws) => ws.deserializeAttachment()).length >= MAX_PLAYERS;
    this.ctx.acceptWebSocket(server);
    if (full) server.close(4001, "Room full");
    else server.serializeAttachment({ id: crypto.randomUUID().slice(0, 13) });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const me = ws.deserializeAttachment();
    if (!me || typeof message !== "string" || message.length > MAX_BYTES) return;

    const now = Date.now();
    let rate = this.rates.get(me.id);
    if (!rate || now - rate.since >= 1000) this.rates.set(me.id, (rate = { since: now, count: 0 }));
    if (++rate.count > MAX_PER_SECOND) {
      if (rate.count > MAX_PER_SECOND * 3) ws.close(4002, "Sending too fast");
      return;
    }

    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    if (!data || typeof data.s !== "object" || data.s === null) return;

    // The server picks each player's id, so nobody can pose as someone else.
    const out = JSON.stringify({ id: me.id, s: data.s });
    for (const other of this.others(ws)) if (other.deserializeAttachment()) this.send(other, out);
  }

  gone(ws) {
    const me = ws.deserializeAttachment();
    if (!me) return;
    this.rates.delete(me.id);
    const out = JSON.stringify({ id: me.id, bye: 1 });
    for (const other of this.others(ws)) this.send(other, out);
  }

  webSocketClose(ws) {
    this.gone(ws);
    try { ws.close(1000, "Goodbye"); } catch (e) { /* already closed */ }
  }

  webSocketError(ws) {
    this.gone(ws);
  }
}
