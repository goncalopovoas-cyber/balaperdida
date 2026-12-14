import { DurableObject } from "cloudflare:workers";
import { RoomEngine } from "./engine";

type Attachment = {
  playerId?: string;
  accountKey?: string;
  accountName?: string;
};

type StoredTicket = {
  accountKey: string;
  accountName: string;
  expiresAt: number;
};

const TICKET_MS = 60_000;

function json(data: unknown) {
  return JSON.stringify(data);
}

function randomHex(bytes: number) {
  const out = new Uint8Array(bytes);
  crypto.getRandomValues(out);
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

function validAccountName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9À-ÖØ-öø-ÿ _-]{3,14}$/.test(name);
}

export class GameRoom extends DurableObject<Env> {
  private engine = new RoomEngine();
  private lastSnapshotAt = 0;
  private rates = new Map<WebSocket, { start: number; count: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      const saved = await this.ctx.storage.get("engine");
      this.engine = RoomEngine.restore(saved);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ticket") {
      if (request.method !== "POST") return Response.json({ err: "not found" }, { status: 404 });
      const accountKey = request.headers.get("x-account-key") || "";
      let accountName = "";
      try { accountName = decodeURIComponent(request.headers.get("x-player-name") || ""); } catch { accountName = ""; }
      if (!accountKey.startsWith("u:") || !validAccountName(accountName)) {
        return Response.json({ err: "Conta inválida" }, { status: 401 });
      }

      const now = Date.now();
      const ticket = randomHex(32);
      const issued = await this.ctx.storage.transaction(async (tx) => {
        const tickets = await tx.list<StoredTicket>({ prefix: "ticket:" });
        const expired = [...tickets.entries()].filter(([, value]) => !value || value.expiresAt < now).map(([key]) => key);
        if (expired.length) await tx.delete(expired);
        if ([...tickets.values()].some((value) => value?.accountKey === accountKey && value.expiresAt >= now)) {
          return { error: "Já tens um bilhete ativo nesta sala", status: 429 };
        }
        const log = ((await tx.get<number[]>("ticketLog")) || []).filter((t) => now - t < 60_000);
        if (log.length >= 30) return { error: "Demasiados bilhetes nesta sala", status: 429 };
        log.push(now);
        await tx.put("ticketLog", log);
        const stored: StoredTicket = { accountKey, accountName, expiresAt: now + TICKET_MS };
        await tx.put("ticket:" + ticket, stored);
        return { error: "", status: 200 };
      });
      if (issued.error) return Response.json({ err: issued.error }, { status: issued.status });
      return Response.json({ ticket, expiresIn: Math.floor(TICKET_MS / 1000) });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return Response.json({ err: "WebSocket obrigatório" }, { status: 426 });
    }

    const ticket = url.searchParams.get("ticket") || "";
    if (!/^[0-9a-f]{64}$/i.test(ticket)) return Response.json({ err: "Bilhete inválido" }, { status: 401 });
    const key = "ticket:" + ticket.toLowerCase();
    const stored = await this.ctx.storage.transaction(async (tx) => {
      const value = await tx.get<StoredTicket>(key);
      if (value) await tx.delete(key);
      return value;
    });
    if (!stored || typeof stored !== "object" || stored.expiresAt < Date.now() || !validAccountName(stored.accountName)) {
      return Response.json({ err: "Bilhete expirado" }, { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({ accountKey: stored.accountKey, accountName: stored.accountName } satisfies Attachment);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    if (message.length > 4096) {
      ws.send(json({ type: "error", error: "Mensagem demasiado grande" }));
      return;
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message) as Record<string, unknown>;
    } catch {
      ws.send(json({ type: "error", error: "JSON inválido" }));
      return;
    }
    const now = Date.now();
    const attachment = (ws.deserializeAttachment() || {}) as Attachment;

    // Proteção básica de custos/abuso: inputs legítimos ficam muito abaixo de 40 msg/s.
    const rate = this.rates.get(ws) || { start: now, count: 0 };
    if (now - rate.start >= 1000) { rate.start = now; rate.count = 0; }
    rate.count++;
    this.rates.set(ws, rate);
    if (rate.count > 40) {
      if (rate.count > 80) ws.close(1008, "Demasiadas mensagens");
      else ws.send(json({ type: "error", error: "Demasiadas mensagens" }));
      return;
    }

    const preTickEvents = this.engine.tick(now);
    await this.publishEvents(preTickEvents, now);

    if (data.type === "join") {
      if (!attachment.accountKey || !attachment.accountName) {
        ws.send(json({ type: "error", error: "Ligação não autenticada" }));
        return;
      }
      if (attachment.playerId) {
        ws.send(json({ type: "error", error: "Já estás na sala" }));
        return;
      }
      if (this.engine.phase === "play" || this.engine.phase === "end") {
        ws.send(json({ type: "error", error: "A partida já começou" }));
        return;
      }
      this.replaceExistingAccountConnection(ws, attachment.accountKey, now);
      const playerId = crypto.randomUUID();
      const player = this.engine.addPlayer(playerId, attachment.accountName, now);
      if ("error" in player) {
        ws.send(json({ type: "error", error: player.error }));
        return;
      }
      ws.serializeAttachment({ ...attachment, playerId } satisfies Attachment);
      ws.send(json({ type: "welcome", player, snapshot: this.engine.snapshot(now) }));
      this.broadcast({ type: "join", player });
      await this.scheduleAlarm(now);
      await this.persist();
      return;
    }

    if (!attachment.playerId) {
      ws.send(json({ type: "error", error: "Entra primeiro na sala" }));
      return;
    }

    let changed = false;
    if (data.type === "start") {
      const events = this.engine.start(attachment.playerId, now);
      changed = events.length > 0;
      await this.publishEvents(events, now);
    } else if (data.type === "input") {
      changed = this.engine.input(attachment.playerId, data.mx, data.my, data.a, now);
    } else if (data.type === "reload") {
      changed = this.engine.reload(attachment.playerId, now);
    } else if (data.type === "shoot") {
      const events = this.engine.shoot(attachment.playerId, data.a, now);
      changed = events.length > 0;
      await this.publishEvents(events, now);
    } else if (data.type === "use") {
      if (data.phase === "start") changed = this.engine.useStart(attachment.playerId, data.action, now);
      else if (data.phase === "cancel") changed = this.engine.useCancel(attachment.playerId, data.action);
      else if (data.phase === "end") {
        const events = this.engine.useEnd(attachment.playerId, data.action, now);
        changed = events.length > 0;
        await this.publishEvents(events, now);
      }
    } else if (data.type === "ping") {
      ws.send(json({ type: "pong", t: now }));
    }

    const tickEvents = this.engine.tick(now);
    await this.publishEvents(tickEvents, now);
    if (changed && now - this.lastSnapshotAt >= 100) {
      this.lastSnapshotAt = now;
      this.broadcast({ type: "snapshot", snapshot: this.engine.snapshot(now) });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    await this.removeAttachedPlayer(ws, Date.now());
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
    else ws.close();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const events = this.engine.tick(now);
    await this.publishEvents(events, now);
    if (events.some((event) => event.type === "roundStart")) {
      this.broadcast({ type: "snapshot", snapshot: this.engine.snapshot(now) });
    }
    await this.scheduleAlarm(now);
  }

  private async scheduleAlarm(now: number) {
    if (!this.ctx.getWebSockets().length) return;
    const deadline = this.nextDeadline();
    if (deadline) await this.ctx.storage.setAlarm(Math.max(now + 10, deadline));
  }

  private nextDeadline(): number | null {
    if (this.engine.phase === "end") return this.engine.roundEndsAt || null;
    if (this.engine.phase !== "play") return null;
    if (this.engine.bomb.state === "planted") return this.engine.bomb.fuseEndsAt;
    return this.engine.roundDeadlineAt || null;
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.removeAttachedPlayer(ws, Date.now());
  }

  private async removeAttachedPlayer(ws: WebSocket, now: number) {
    this.rates.delete(ws);
    const attachment = (ws.deserializeAttachment() || {}) as Attachment;
    if (!attachment.playerId) return;
    const playerId = attachment.playerId;
    const clean: Attachment = { ...attachment };
    delete clean.playerId;
    ws.serializeAttachment(clean);
    const events = this.engine.removePlayer(playerId, now);
    this.broadcast({ type: "leave", id: playerId });
    await this.publishEvents(events, now);
    if (!events.length) await this.persist();
  }

  private async publishEvents(events: ReturnType<RoomEngine["tick"]>, now: number) {
    if (!events.length) return;
    this.broadcast({ type: "events", events });
    await this.scheduleAlarm(now);
    await this.persist();
  }

  private replaceExistingAccountConnection(current: WebSocket, accountKey: string, now: number) {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === current) continue;
      const other = (socket.deserializeAttachment() || {}) as Attachment;
      if (other.accountKey === accountKey) {
        if (other.playerId) {
          const events = this.engine.removePlayer(other.playerId, now);
          this.broadcast({ type: "leave", id: other.playerId });
          if (events.length) this.broadcast({ type: "events", events });
        }
        socket.close(4000, "Sessão substituída");
      }
    }
  }

  private broadcast(data: unknown) {
    const msg = json(data);
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(msg); } catch { /* ligação já morta */ }
    }
  }

  private async persist() {
    await this.ctx.storage.put("engine", this.engine.serialize());
  }
}
