import { GameRoom } from "./game-room";
import { TicketLimiter } from "./ticket-limiter";

export { GameRoom, TicketLimiter };

type SessionAccount = {
  key: string;
  name: string;
};

function cors(headers: Record<string, string> = {}): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    ...headers,
  };
}

function jsonError(err: string, status: number) {
  return Response.json({ err }, { status, headers: cors() });
}

async function session(request: Request, env: Env): Promise<SessionAccount | null> {
  const match = (request.headers.get("authorization") || "").match(/^Bearer\s+([0-9a-f]{64})$/i);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const key = await env.DB.get("t:" + token);
  if (!key || typeof key !== "string" || !key.startsWith("u:")) return null;
  const rec = await env.DB.get(key, "json") as { name?: unknown } | null;
  if (!rec || typeof rec !== "object" || typeof rec.name !== "string" || !rec.name) return null;
  return { key, name: rec.name };
}

function roomCode(pathname: string, suffix: string) {
  return pathname.match(new RegExp(`^\\/room\\/([A-Z0-9]{4})\\/${suffix}$`, "i"))?.[1]?.toUpperCase() || "";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
    if (url.pathname === "/health") return Response.json({ ok: true }, { headers: cors() });

    const ticketRoom = roomCode(url.pathname, "ticket");
    if (ticketRoom) {
      if (request.method !== "POST") return jsonError("not found", 404);
      const account = await session(request, env);
      if (!account) return jsonError("Sessão expirada", 401);
      const internalUrl = new URL(request.url);
      internalUrl.pathname = "/ticket";
      internalUrl.search = "";
      const internal = new Request(internalUrl, {
        method: "POST",
        headers: {
          "x-account-key": account.key,
          "x-player-name": encodeURIComponent(account.name),
        },
      });
      const limiter = env.TICKET_LIMITER.getByName(account.key);
      const allowed = await limiter.fetch(new Request(new URL("/consume", request.url), { method: "POST" }));
      if (!allowed.ok) return jsonError("Demasiados bilhetes. Tenta novamente dentro de um minuto.", 429);
      const room = env.GAME_ROOM.getByName(ticketRoom);
      const response = await room.fetch(internal);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors())) headers.set(key, value);
      return new Response(response.body, { status: response.status, headers });
    }

    const wsRoom = roomCode(url.pathname, "websocket");
    if (!wsRoom) return jsonError("not found", 404);
    if (request.headers.get("Upgrade") !== "websocket") {
      return jsonError("WebSocket obrigatório", 426);
    }
    const room = env.GAME_ROOM.getByName(wsRoom);
    return room.fetch(request);
  },
} satisfies ExportedHandler<Env>;
