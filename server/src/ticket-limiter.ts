import { DurableObject } from "cloudflare:workers";

const WINDOW_MS = 60_000;
const MAX_TICKETS = 10;

// Limitador global por conta. Cada conta é uma instância pequena, para impedir
// que um utilizador crie salas/tickets ilimitados distribuídos por muitos DOs.
export class TicketLimiter extends DurableObject<Env> {
  async fetch(_request: Request): Promise<Response> {
    const now = Date.now();
    const ok = await this.ctx.storage.transaction(async (tx) => {
      const recent = ((await tx.get<number[]>("log")) || []).filter((t) => now - t < WINDOW_MS);
      if (recent.length >= MAX_TICKETS) return false;
      recent.push(now);
      await tx.put("log", recent);
      return true;
    });
    return Response.json({ ok }, { status: ok ? 200 : 429 });
  }
}
