import { COLS, GRID, PROPS, ROWS, SPAWN, TILE, ZONES } from "./map-deserto";

export type Team = "ct" | "tr";
export type PlayerPublic = {
  id: string;
  name: string;
  team: Team;
  x: number;
  y: number;
  a: number;
  hp: number;
  ammo: number;
  reload: boolean;
  alive: boolean;
  kills: number;
  deaths: number;
  bombCarrier: boolean;
};

type BombActionKind = "plant" | "defuse";
type BombAction = {
  kind: BombActionKind;
  startedAt: number;
  x: number;
  y: number;
  hp: number;
};

type Player = PlayerPublic & {
  inputX: number;
  inputY: number;
  lastInputAt: number;
  nextShotAt: number;
  reloadUntil: number;
  action: BombAction | null;
};

export type BombState = "carried" | "dropped" | "planted" | "defused" | "exploded";
export type BombPublic = {
  state: BombState;
  site: "A" | "B";
  x: number;
  y: number;
  carrierId: string | null;
  fuseEndsAt: number | null;
};

export type EngineEvent =
  | { type: "shot"; id: string; x: number; y: number; a: number }
  | { type: "hit"; id: string; target: string; hp: number }
  | { type: "kill"; id: string; target: string }
  | { type: "plant"; id: string; x: number; y: number; site: "A" | "B" }
  | { type: "defuse"; id: string }
  | { type: "drop"; id: string; x: number; y: number }
  | { type: "pickup"; id: string }
  | { type: "explode"; x: number; y: number }
  | { type: "start"; round: number }
  | { type: "roundStart"; round: number }
  | { type: "round"; winner: Team; round: number; score: Record<Team, number>; reason: "elimination" | "timeout" | "bomb" | "defuse" }
  | { type: "match"; winner: Team; score: Record<Team, number> };

const SPEED = 200;
const PLAYER_R = 14;
const MAX_DT = 0.1;
const SHOT_MS = 100;
const SHOT_RANGE = 750;
const DAMAGE = 30;
const RELOAD_MS = 2000;
const MAX_ROUND_WINS = 5;
const ROUND_MS = 115_000;
const END_MS = 3_000;
const FUSE_MS = 40_000;
const PLANT_MS = 3_000;
const DEFUSE_MS = 5_000;
const BLAST_R = 250;
const PICKUP_R = 30;
const DEFUSE_R = 60;
const ACTION_MOVE_R = 10;

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function normAngle(a: number) {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function randomIndex(length: number) {
  if (length <= 1) return 0;
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return bytes[0] % length;
}

function cellBlockedGrid() {
  const grid: number[][] = Array.from({ length: ROWS }, (_, r) =>
    Array.from({ length: COLS }, (_, c) => (r === 0 || c === 0 || r === ROWS - 1 || c === COLS - 1 || GRID[r][c] === "#" ? 1 : 0)),
  );
  for (const p of PROPS) {
    const mirror = COLS - 1 - p.c - (p.w - 1);
    for (const c0 of [p.c, mirror]) {
      for (let i = 0; i < p.w; i++) {
        if (grid[p.r] && c0 + i >= 0 && c0 + i < COLS) grid[p.r][c0 + i] = 3;
      }
    }
  }
  return grid;
}

const BLOCKED_GRID = cellBlockedGrid();
const ZONE_RECTS = ZONES.map((z) => ({
  n: z.n as "A" | "B",
  x: z.c * TILE,
  y: z.r * TILE,
  w: z.w * TILE,
  h: z.h * TILE,
}));

export function blocked(x: number, y: number, rad = PLAYER_R) {
  const c0 = Math.floor((x - rad) / TILE), c1 = Math.floor((x + rad) / TILE);
  const r0 = Math.floor((y - rad) / TILE), r1 = Math.floor((y + rad) / TILE);
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return true;
    if (BLOCKED_GRID[r][c] && x + rad > c * TILE && x - rad < (c + 1) * TILE && y + rad > r * TILE && y - rad < (r + 1) * TILE) return true;
  }
  return false;
}

export function rayHit(x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1, d = Math.hypot(dx, dy), steps = Math.max(1, Math.ceil(d / 12));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (blocked(x1 + dx * t, y1 + dy * t, 2)) return true;
  }
  return false;
}

function slide(p: Player, dx: number, dy: number) {
  if (!blocked(p.x + dx, p.y, PLAYER_R)) p.x += dx;
  if (!blocked(p.x, p.y + dy, PLAYER_R)) p.y += dy;
}

function spawnFor(team: Team, slot: number) {
  const sp = SPAWN[team];
  return {
    x: (sp.c + sp.w / 2) * TILE,
    y: (sp.r + 1 + slot * 2) * TILE,
    a: team === "ct" ? 0 : Math.PI,
  };
}

function inZone(x: number, y: number, site: "A" | "B") {
  const z = ZONE_RECTS.find((zone) => zone.n === site);
  return !!z && x > z.x && x < z.x + z.w && y > z.y && y < z.y + z.h;
}

export class RoomEngine {
  players = new Map<string, Player>();
  round = 1;
  score: Record<Team, number> = { ct: 0, tr: 0 };
  phase: "lobby" | "play" | "end" | "over" = "lobby";
  ownerId: string | null = null;
  roundEndsAt = 0;
  roundDeadlineAt = 0;
  bomb: BombPublic = {
    state: "carried",
    site: "A",
    x: 0,
    y: 0,
    carrierId: null,
    fuseEndsAt: null,
  };

  static restore(raw: unknown): RoomEngine {
    const engine = new RoomEngine();
    if (!raw || typeof raw !== "object") return engine;
    const data = raw as {
      round?: number;
      score?: Partial<Record<Team, number>>;
      phase?: "lobby" | "play" | "end" | "over";
      ownerId?: string | null;
      roundEndsAt?: number;
      roundDeadlineAt?: number;
      bomb?: BombPublic;
      players?: Player[];
    };
    engine.round = Math.max(1, data.round || 1);
    engine.score.ct = Math.max(0, data.score?.ct || 0);
    engine.score.tr = Math.max(0, data.score?.tr || 0);
    engine.phase = data.phase === "play" || data.phase === "end" || data.phase === "over" ? data.phase : "lobby";
    engine.ownerId = typeof data.ownerId === "string" ? data.ownerId : null;
    engine.roundEndsAt = finite(data.roundEndsAt) ? data.roundEndsAt : 0;
    engine.roundDeadlineAt = finite(data.roundDeadlineAt) ? data.roundDeadlineAt : 0;
    if (data.bomb && typeof data.bomb === "object") engine.bomb = { ...engine.bomb, ...data.bomb };
    for (const p of data.players || []) {
      if (p && typeof p.id === "string") engine.players.set(p.id, { ...p, action: p.action || null, inputX: p.inputX || 0, inputY: p.inputY || 0 });
    }
    return engine;
  }

  serialize() {
    return {
      round: this.round,
      score: this.score,
      phase: this.phase,
      ownerId: this.ownerId,
      roundEndsAt: this.roundEndsAt,
      roundDeadlineAt: this.roundDeadlineAt,
      bomb: this.bomb,
      players: [...this.players.values()],
    };
  }

  addPlayer(id: string, name: string, now: number): PlayerPublic | { error: string } {
    if (this.players.has(id)) return this.publicPlayer(this.players.get(id)!);
    if (this.players.size >= 10) return { error: "Sala cheia" };
    if (this.phase === "play" || this.phase === "end") return { error: "A partida já começou" };
    const ct = [...this.players.values()].filter((p) => p.team === "ct").length;
    const tr = this.players.size - ct;
    const team: Team = ct <= tr ? "ct" : "tr";
    const slot = (team === "ct" ? ct : tr) % 5;
    const sp = spawnFor(team, slot);
    const cleanName = String(name || "Jogador").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 14) || "Jogador";
    const p: Player = {
      id, name: cleanName, team, x: sp.x, y: sp.y, a: sp.a,
      hp: 100, ammo: 30, reload: false, alive: true, kills: 0, deaths: 0, bombCarrier: false,
      inputX: 0, inputY: 0, lastInputAt: now, nextShotAt: 0, reloadUntil: 0, action: null,
    };
    if (blocked(p.x, p.y)) return { error: "Spawn inválido" };
    this.players.set(id, p);
    if (!this.ownerId) this.ownerId = id;
    return this.publicPlayer(p);
  }

  removePlayer(id: string, now: number): EngineEvent[] {
    const events: EngineEvent[] = [];
    const p = this.players.get(id);
    if (!p) return events;
    if (this.bomb.carrierId === id && this.bomb.state === "carried") {
      this.dropBomb(p, events);
    }
    this.players.delete(id);
    if (!this.players.size) {
      this.ownerId = null;
      this.phase = "lobby";
      this.round = 1;
      this.score = { ct: 0, tr: 0 };
      this.roundEndsAt = 0;
      this.roundDeadlineAt = 0;
      this.bomb = { state: "carried", site: "A", x: 0, y: 0, carrierId: null, fuseEndsAt: null };
      return events;
    }
    if (this.ownerId === id) this.ownerId = this.players.keys().next().value || null;
    if (this.phase === "play") {
      const counts = this.teamCounts();
      const winner: Team | null = counts.ctPlayers === 0 && counts.trPlayers > 0 ? "tr"
        : counts.trPlayers === 0 && counts.ctPlayers > 0 ? "ct"
        : null;
      if (winner) {
        this.score[winner] = MAX_ROUND_WINS;
        this.phase = "over";
        this.roundEndsAt = 0;
        events.push({ type: "round", winner, round: this.round, score: { ...this.score }, reason: "elimination" });
        events.push({ type: "match", winner, score: { ...this.score } });
        return events;
      }
      const end = this.checkRoundEnd(now);
      if (end) events.push(end);
    }
    return events;
  }

  start(id: string, now: number): EngineEvent[] {
    if (this.ownerId !== id || (this.phase !== "lobby" && this.phase !== "over")) return [];
    const counts = this.teamCounts();
    if (!counts.ctPlayers || !counts.trPlayers) return [];
    this.round = 1;
    this.score = { ct: 0, tr: 0 };
    for (const p of this.players.values()) { p.kills = 0; p.deaths = 0; }
    this.resetRound(now);
    return [{ type: "start", round: 1 }];
  }

  input(id: string, mx: unknown, my: unknown, angle: unknown, now: number): boolean {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase !== "play") return false;
    if (!finite(mx) || !finite(my) || !finite(angle)) return false;
    if (Math.abs(mx) > 1 || Math.abs(my) > 1) return false;
    const oldX = p.x, oldY = p.y;
    const dt = clamp((now - p.lastInputAt) / 1000, 0, MAX_DT);
    p.lastInputAt = now;
    p.a = normAngle(angle);
    let x = clamp(mx, -1, 1), y = clamp(my, -1, 1);
    const mag = Math.hypot(x, y);
    if (mag > 1) { x /= mag; y /= mag; }
    const ca = Math.cos(p.a), sa = Math.sin(p.a), f = -y;
    slide(p, (ca * f - sa * x) * SPEED * dt, (sa * f + ca * x) * SPEED * dt);
    if (p.action && Math.hypot(p.x - p.action.x, p.y - p.action.y) > ACTION_MOVE_R) p.action = null;
    if (Math.hypot(p.x - oldX, p.y - oldY) > 0 && this.bomb.carrierId === id && this.bomb.state === "carried") {
      this.bomb.x = p.x;
      this.bomb.y = p.y;
    }
    return true;
  }

  reload(id: string, now: number): boolean {
    const p = this.players.get(id);
    if (!p || !p.alive || p.ammo === 30 || p.reloadUntil > now) return false;
    p.reloadUntil = now + RELOAD_MS;
    p.reload = true;
    return true;
  }

  useStart(id: string, kind: unknown, now: number): boolean {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase !== "play" || (kind !== "plant" && kind !== "defuse")) return false;
    if (!this.canUse(p, kind)) return false;
    p.action = { kind, startedAt: now, x: p.x, y: p.y, hp: p.hp };
    return true;
  }

  useCancel(id: string, kind: unknown): boolean {
    const p = this.players.get(id);
    if (!p?.action || (kind !== "plant" && kind !== "defuse") || p.action.kind !== kind) return false;
    p.action = null;
    return true;
  }

  useEnd(id: string, kind: unknown, now: number): EngineEvent[] {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase !== "play" || (kind !== "plant" && kind !== "defuse")) return [];
    const action = p.action;
    if (!action || action.kind !== kind) return [];
    const needed = kind === "plant" ? PLANT_MS : DEFUSE_MS;
    const valid = now - action.startedAt >= needed
      && Math.hypot(p.x - action.x, p.y - action.y) <= ACTION_MOVE_R
      && p.hp >= action.hp
      && this.canUse(p, kind);
    p.action = null;
    if (!valid) return [];
    if (kind === "plant") return this.plantBomb(p, now);
    return this.defuseBomb(p, now);
  }

  shoot(id: string, angle: unknown, now: number): EngineEvent[] {
    const p = this.players.get(id);
    if (!p || !p.alive || this.phase !== "play" || !finite(angle)) return [];
    this.advancePlayer(p, now);
    if (p.reload || now < p.nextShotAt) return [];
    if (p.ammo <= 0) {
      this.reload(id, now);
      return [];
    }
    p.ammo--;
    p.nextShotAt = now + SHOT_MS;
    const a = normAngle(angle);
    const events: EngineEvent[] = [{ type: "shot", id, x: p.x, y: p.y, a }];
    if (p.ammo === 0) this.reload(id, now);

    let best: Player | null = null;
    let bestDist = Infinity;
    for (const target of this.players.values()) {
      if (!target.alive || target.team === p.team) continue;
      const dx = target.x - p.x, dy = target.y - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist > SHOT_RANGE || dist < 1) continue;
      const diff = normAngle(Math.atan2(dy, dx) - a);
      if (Math.abs(diff) > Math.atan(PLAYER_R / dist) + 0.02) continue;
      if (rayHit(p.x, p.y, target.x, target.y)) continue;
      if (dist < bestDist) { best = target; bestDist = dist; }
    }
    if (best) {
      best.hp = Math.max(0, best.hp - DAMAGE);
      best.action = null;
      events.push({ type: "hit", id, target: best.id, hp: best.hp });
      if (best.hp === 0 && best.alive) {
        this.killPlayer(best, id, events, now);
      }
    }
    return events;
  }

  tick(now: number): EngineEvent[] {
    const events: EngineEvent[] = [];
    for (const p of this.players.values()) {
      this.advancePlayer(p, now);
      if (p.action && !this.canUse(p, p.action.kind)) p.action = null;
    }

    if (this.phase === "play") {
      events.push(...this.updateBomb(now));
      if (this.phase === "play" && this.bomb.state !== "planted" && this.roundDeadlineAt && now >= this.roundDeadlineAt) {
        const end = this.endRound("ct", now, "timeout");
        if (end) events.push(end);
      }
      if (this.phase === "play") {
        const end = this.checkRoundEnd(now);
        if (end) events.push(end);
      }
    } else if (this.phase === "end" && now >= this.roundEndsAt) {
      if (this.score.ct >= MAX_ROUND_WINS || this.score.tr >= MAX_ROUND_WINS) {
        this.phase = "over";
        events.push({ type: "match", winner: this.score.ct > this.score.tr ? "ct" : "tr", score: { ...this.score } });
      } else {
        this.round++;
        this.resetRound(now);
        events.push({ type: "roundStart", round: this.round });
      }
    }
    return events;
  }

  snapshot(now: number) {
    return {
      round: this.round,
      phase: this.phase,
      ownerId: this.ownerId,
      score: { ...this.score },
      roundDeadlineAt: this.roundDeadlineAt,
      roundEndsAt: this.roundEndsAt,
      bomb: { ...this.bomb },
      players: [...this.players.values()].map((p) => this.publicPlayer(p)),
    };
  }

  private canUse(p: Player, kind: BombActionKind) {
    if (kind === "plant") {
      return p.team === "tr"
        && this.bomb.state === "carried"
        && this.bomb.carrierId === p.id
        && inZone(p.x, p.y, this.bomb.site);
    }
    return p.team === "ct"
      && this.bomb.state === "planted"
      && Math.hypot(p.x - this.bomb.x, p.y - this.bomb.y) < DEFUSE_R;
  }

  private plantBomb(p: Player, now: number): EngineEvent[] {
    this.bomb.state = "planted";
    this.bomb.x = p.x;
    this.bomb.y = p.y;
    this.bomb.carrierId = null;
    this.bomb.fuseEndsAt = now + FUSE_MS;
    p.bombCarrier = false;
    return [{ type: "plant", id: p.id, x: p.x, y: p.y, site: this.bomb.site }];
  }

  private defuseBomb(p: Player, now: number): EngineEvent[] {
    this.bomb.state = "defused";
    this.bomb.fuseEndsAt = null;
    const end = this.endRound("ct", now, "defuse");
    return [
      { type: "defuse", id: p.id },
      ...(end ? [end] : []),
    ];
  }

  private updateBomb(now: number): EngineEvent[] {
    const events: EngineEvent[] = [];
    if (this.bomb.state === "carried") {
      const carrier = this.bomb.carrierId ? this.players.get(this.bomb.carrierId) : null;
      if (carrier?.alive) {
        this.bomb.x = carrier.x;
        this.bomb.y = carrier.y;
      } else if (carrier && !carrier.alive) {
        this.dropBomb(carrier, events);
      }
    }

    if (this.bomb.state === "dropped") {
      for (const p of this.players.values()) {
        if (!p.alive || p.team !== "tr") continue;
        if (Math.hypot(p.x - this.bomb.x, p.y - this.bomb.y) < PICKUP_R) {
          this.bomb.state = "carried";
          this.bomb.carrierId = p.id;
          p.bombCarrier = true;
          events.push({ type: "pickup", id: p.id });
          break;
        }
      }
    }

    if (this.bomb.state === "planted" && this.bomb.fuseEndsAt && now >= this.bomb.fuseEndsAt) {
      this.bomb.state = "exploded";
      events.push({ type: "explode", x: this.bomb.x, y: this.bomb.y });
      for (const p of this.players.values()) {
        if (p.alive && Math.hypot(p.x - this.bomb.x, p.y - this.bomb.y) < BLAST_R) {
          this.killPlayer(p, "bomb", events, now, false);
        }
      }
      const end = this.endRound("tr", now, "bomb");
      if (end) events.push(end);
    }
    return events;
  }

  private dropBomb(p: Player, events: EngineEvent[]) {
    p.bombCarrier = false;
    this.bomb.state = "dropped";
    this.bomb.carrierId = null;
    this.bomb.x = p.x;
    this.bomb.y = p.y;
    events.push({ type: "drop", id: p.id, x: p.x, y: p.y });
  }

  private killPlayer(target: Player, killerId: string, events: EngineEvent[], now: number, checkEnd = true) {
    target.alive = false;
    target.deaths++;
    target.action = null;
    const killer = this.players.get(killerId);
    if (killer) killer.kills++;
    events.push({ type: "kill", id: killerId, target: target.id });
    if (this.bomb.carrierId === target.id && this.bomb.state === "carried") this.dropBomb(target, events);
    if (checkEnd) {
      const end = this.checkRoundEnd(now);
      if (end) events.push(end);
    }
  }

  private advancePlayer(p: Player, now: number) {
    if (p.reload && p.reloadUntil <= now) {
      p.reload = false;
      p.reloadUntil = 0;
      p.ammo = 30;
    }
  }

  private teamCounts() {
    let ctPlayers = 0, trPlayers = 0, ctAlive = 0, trAlive = 0;
    for (const p of this.players.values()) {
      if (p.team === "ct") { ctPlayers++; if (p.alive) ctAlive++; }
      else { trPlayers++; if (p.alive) trAlive++; }
    }
    return { ctPlayers, trPlayers, ctAlive, trAlive };
  }

  private checkRoundEnd(now: number): EngineEvent | null {
    const counts = this.teamCounts();
    if (!counts.ctPlayers && !counts.trPlayers) return null;
    if (this.bomb.state === "planted") {
      if (counts.ctPlayers > 0 && counts.ctAlive === 0) return this.endRound("tr", now, "elimination");
      if (counts.ctPlayers === 0 && counts.trPlayers > 0) return this.endRound("tr", now, "elimination");
      return null;
    }
    if (counts.ctPlayers === 0 && counts.trPlayers > 0) return this.endRound("tr", now, "elimination");
    if (counts.trPlayers === 0 && counts.ctPlayers > 0) return this.endRound("ct", now, "elimination");
    if (!counts.ctPlayers || !counts.trPlayers) return null;
    if (counts.trAlive === 0) return this.endRound("ct", now, "elimination");
    if (counts.ctAlive === 0) return this.endRound("tr", now, "elimination");
    return null;
  }

  private endRound(winner: Team, now: number, reason: "elimination" | "timeout" | "bomb" | "defuse"): EngineEvent | null {
    if (this.phase !== "play") return null;
    this.score[winner]++;
    this.phase = "end";
    this.roundEndsAt = now + END_MS;
    for (const p of this.players.values()) p.action = null;
    return { type: "round", winner, round: this.round, score: { ...this.score }, reason };
  }

  private resetRound(now: number) {
    const counts: Record<Team, number> = { ct: 0, tr: 0 };
    for (const p of this.players.values()) {
      const sp = spawnFor(p.team, counts[p.team]++ % 5);
      p.x = sp.x; p.y = sp.y; p.a = sp.a;
      p.hp = 100; p.ammo = 30; p.alive = true; p.reload = false; p.reloadUntil = 0;
      p.nextShotAt = now; p.lastInputAt = now; p.action = null; p.bombCarrier = false;
    }
    const site = ZONE_RECTS[randomIndex(ZONE_RECTS.length)].n;
    this.bomb = { state: "carried", site, x: 0, y: 0, carrierId: null, fuseEndsAt: null };
    const carriers = [...this.players.values()].filter((p) => p.team === "tr");
    const carrier = carriers.length ? carriers[randomIndex(carriers.length)] : null;
    if (carrier) {
      carrier.bombCarrier = true;
      this.bomb.carrierId = carrier.id;
      this.bomb.x = carrier.x;
      this.bomb.y = carrier.y;
    }
    this.phase = "play";
    this.roundEndsAt = 0;
    this.roundDeadlineAt = now + ROUND_MS;
  }

  private publicPlayer(p: Player): PlayerPublic {
    return {
      id: p.id, name: p.name, team: p.team, x: p.x, y: p.y, a: p.a,
      hp: p.hp, ammo: p.ammo, reload: p.reload, alive: p.alive, kills: p.kills, deaths: p.deaths,
      bombCarrier: p.bombCarrier,
    };
  }
}
