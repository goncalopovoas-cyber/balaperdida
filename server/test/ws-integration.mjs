// Integração contra `wrangler dev`: autenticação, lobby, start, join único, input e tiro.
const room = Array.from({ length: 4 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 26)]).join("");
const base = process.env.BP_SERVER || "http://127.0.0.1:8787";
const wsBase = base.replace(/^http/, "ws");
const tokenA = process.env.BP_TEST_TOKEN || "a".repeat(64);
const tokenB = process.env.BP_TEST_TOKEN2 || "b".repeat(64);
const seen = [];
let wsA, wsB, started = false, inputSent = false, shotSent = false, duplicateJoinError = false;
const timeout = setTimeout(() => fail("timeout à espera de eventos WebSocket"), 9000);

function finish(code, msg) {
  clearTimeout(timeout);
  if (msg) console.error(msg);
  for (const ws of [wsA, wsB]) { try { ws?.close(); } catch {} }
  process.exit(code);
}
function fail(msg) { finish(1, `${msg}: ${JSON.stringify(seen)}`); }

async function ticketResponse(token) {
  return fetch(`${base}/room/${room}/ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}
async function issueTicket(token) {
  const response = await ticketResponse(token);
  if (!response.ok) fail(`ticket autenticado falhou: ${response.status}`);
  const { ticket } = await response.json();
  if (!/^[0-9a-f]{64}$/i.test(ticket || "")) fail("ticket com formato inválido");
  return ticket;
}
function connect(ticket) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${wsBase}/room/${room}/websocket?ticket=${encodeURIComponent(ticket)}`);
    const timer = setTimeout(() => resolve(null), 2500);
    ws.onopen = () => { clearTimeout(timer); resolve(ws); };
    ws.onerror = () => { clearTimeout(timer); resolve(null); };
  });
}
function probeTicket(ticket) {
  return connect(ticket).then((ws) => { if (ws) ws.close(); return !!ws; });
}
function waitMessage(ws, pred, ms = 4000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    const old = ws.onmessage;
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (old) old(event);
      if (pred(msg)) { clearTimeout(timer); resolve(msg); }
    };
  });
}

async function start() {
  const unauth = await fetch(`${base}/room/${room}/ticket`, { method: "POST" });
  if (unauth.status !== 401) fail(`ticket sem sessão devolveu ${unauth.status}`);

  // Uma conta não pode acumular bilhetes ativos na mesma sala.
  const ticketA = await issueTicket(tokenA);
  const duplicateTicket = await ticketResponse(tokenA);
  if (duplicateTicket.status !== 429) fail(`segundo bilhete ativo devolveu ${duplicateTicket.status}, esperado 429`);

  // Para testar uso único sem bloquear a conta principal, usa a segunda conta.
  const onceB = await issueTicket(tokenB);
  if (!(await probeTicket(onceB))) fail("bilhete válido não abriu WebSocket");
  if (await probeTicket(onceB)) fail("bilhete descartável foi reutilizado");

  const ticketB = await issueTicket(tokenB);
  wsA = await connect(ticketA);
  if (!wsA) fail("WebSocket A não ligou");
  const welcomeA = waitMessage(wsA, (m) => m.type === "welcome");
  wsA.send(JSON.stringify({ type: "join" }));
  const wa = await welcomeA;
  if (!wa?.player?.id) fail("welcome A inválido");
  if (wa.player.name !== "TesteCI") fail(`nome A não veio da conta: ${wa.player.name}`);

  // Join repetido na mesma ligação tem de ser rejeitado.
  const dupErr = waitMessage(wsA, (m) => m.type === "error" && /Já estás/.test(m.error || ""), 1500);
  wsA.send(JSON.stringify({ type: "join" }));
  duplicateJoinError = !!(await dupErr);

  wsB = await connect(ticketB);
  if (!wsB) fail("WebSocket B não ligou");
  const welcomeB = waitMessage(wsB, (m) => m.type === "welcome");
  wsB.send(JSON.stringify({ type: "join" }));
  const wb = await welcomeB;
  if (!wb?.player?.id) fail("welcome B inválido");
  if (wb.player.name !== "TesteCI2") fail(`nome B não veio da conta: ${wb.player.name}`);

  wsA.onmessage = (event) => handle(JSON.parse(event.data));
  wsB.onmessage = (event) => handle(JSON.parse(event.data));
  wsA.send(JSON.stringify({ type: "start" }));
}

function handle(msg) {
  seen.push(msg.type);
  if (msg.type === "events" && msg.events?.some((e) => e.type === "start")) {
    started = true;
    if (!inputSent) {
      inputSent = true;
      wsA.send(JSON.stringify({ type: "input", mx: 0, my: -1, a: 0 }));
    }
    return;
  }
  if (started && msg.type === "snapshot" && !shotSent) {
    shotSent = true;
    wsA.send(JSON.stringify({ type: "shoot", a: 0 }));
    return;
  }
  if (msg.type === "events" && msg.events?.some((e) => e.type === "shot")) {
    if (!duplicateJoinError) fail("join duplicado não foi rejeitado");
    console.log(JSON.stringify({ ok: true, room, seen }));
    finish(0);
  }
}

start().catch((err) => fail(err?.message || String(err)));
