# balaperdida

FPS 3D tático para browser: 5 rondas, CT vs TR, modo bomba, bots, skins, loja, desafios diários e multijogador P2P por código de sala.

## Origem deste repositório

O código foi extraído do site publicado em <https://balaperdida.pages.dev> em 2026-12-01, porque não existia repositório nem cópia local. É a versão **que está no ar**, sem build: o ficheiro é o mesmo que o browser recebe.

> **Backend incluído.** O projeto é Cloudflare Pages com Functions versionadas em `functions/api/` (`/api/login`, `/api/me`, `/api/register`, `/api/top`, `/api/turn`). Ver `API.md` para o contrato e limites conhecidos.

## Estrutura

O jogo vive num único `index.html` (agora >6 000 linhas, ~400 KB); o backend vive em `functions/api/`:

| Zona | Conteúdo |
| --- | --- |
| início do `index.html` | HTML, CSS, HUD, painéis (cacifo, loja, desafios, novidades) |
| script principal | Motor do jogo: mapas, unidades, bots, armas, bomba, 3D, rede, sincronização |
| scripts finais | PWA (manifesto, ícone, registo do service worker) |
| `server/` | Worker + Durable Object da futura arquitetura autoritativa (Fase 1, ainda não ligado ao cliente) |

As dependências runtime críticas ficam vendored em `vendor/`: `three@0.147.0` e `peerjs@1.5.4`. Assim o jogo não depende do CDN em runtime e o service worker consegue deixar a shell principal disponível offline depois da primeira visita. As fontes Google continuam externas e têm fallback do sistema.

## Correr localmente

```bash
python3 -m http.server 8080   # ou: npx serve .
```

Abre <http://localhost:8080>. Fora de `*.pages.dev`, o cliente aponta a API para `https://balaperdida.pages.dev`. As Functions respondem a `OPTIONS`/CORS para permitir desenvolvimento local em `localhost`; para testar o backend sem depender da produção, usa antes `npx wrangler pages dev .`. O jogo em si corre no browser.

## Publicar

Duas vias, ambas no mesmo projeto Pages (as Functions `/api/*` ficam onde estão):

**Automático, a partir do GitHub.** Cada push para `main` corre `.github/workflows/deploy.yml` e publica. Para isso, o repositório precisa de dois secrets (Settings → Secrets and variables → Actions):

| Secret | Valor |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | token com `Account · Cloudflare Pages · Edit` |
| `CLOUDFLARE_ACCOUNT_ID` | `e65be73ad7e96b3bc122f4632d0aabd9` |

**Manual**, do computador:

```bash
npx wrangler pages deploy . --project-name balaperdida
```

Isto publica o conteúdo estático e as Pages Functions versionadas em `functions/api/`. Não apagues o projeto Pages `balaperdida` para “começar de novo”: o namespace KV `DB` com contas/ranking continua associado ao projeto.


## Servidor autoritativo (Fases 1–2)

`server/` contém a primeira infraestrutura da migração para servidor autoritativo:

- Cloudflare Worker em TypeScript (`server/src/index.ts`);
- um Durable Object `GameRoom` por código de sala e um `TicketLimiter` por conta;
- bilhetes curtos e descartáveis em `POST /room/ABCD/ticket`, autenticados pelo token de conta existente;
- WebSocket em `/room/ABCD/websocket?ticket=…`, sem expor o token de sessão no URL;
- lobby básico com dono da sala, início explícito e equipas mínimas;
- movimento validado contra o mapa e velocidade máxima;
- tiros validados no servidor com cooldown, munição, recarga, linha de vista e alcance;
- mortes, eliminação de equipa, relógio de ronda, bomba, plantar/desarmar, explosão e reinício autoritativo;
- estado crítico da sala persistido no armazenamento SQLite do Durable Object.

Isto **ainda não é o jogo online completo**. A autenticação já usa as contas existentes no KV `DB` e impede nomes forjados. A bomba, o relógio base e um lobby mínimo já são autoritativos, mas ficam de fora economia/ranking, bots, matchmaking real, espectadores, sincronização completa de movimento e integração do cliente. Por isso o P2P atual continua intocado e o deploy Pages atual não muda.

Comandos locais:

```bash
cd server
npm ci
npm run check   # TypeScript
npm test        # motor autoritativo
npm run dev     # Worker local em http://127.0.0.1:8787
```

Com o Worker local a correr, prepara uma sessão de teste no KV **local** e corre a integração:

```bash
TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
npx wrangler kv key put "t:$TOKEN" "u:testeci" --binding DB --local
npx wrangler kv key put "u:testeci" '{"name":"TesteCI","profile":{"lvl":1}}' --binding DB --local
TOKEN2=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
npx wrangler kv key put "t:$TOKEN2" "u:testeci2" --binding DB --local
npx wrangler kv key put "u:testeci2" '{"name":"TesteCI2","profile":{"lvl":1}}' --binding DB --local
node test/ws-integration.mjs
```

Isto valida rejeição sem sessão, bilhete ativo único por conta/sala, uso único do bilhete, join duplicado, lobby/start com dois jogadores, input/shoot num WebSocket real e nomes vindos das contas autenticadas.

### Deploy futuro

O Worker ainda **não está ligado ao projeto Pages nem é publicado automaticamente**. Quando esta fase for revista, a produção precisa de:

1. criar/deploy do Worker `balaperdida-server` com Wrangler;
2. manter os Durable Objects `GameRoom`/`TicketLimiter` com SQLite e o binding KV `DB` para leitura de sessões/contas;
3. ligar o Pages/ou o cliente ao Worker por um hostname configurado;
4. só depois migrar o cliente de PeerJS para WebSocket, por trás de uma flag.

Não mexer no namespace KV `DB`, secrets nem deploy de produção sem validação prévia em preview.

## Multijogador (TURN)

Em 4G/5G a ligação directa entre telemóveis falha com NAT simétrico ou CGNAT. O cliente procura credenciais TURN por esta ordem:

1. `<meta name="bp-turn" content='{"urls":"turn:…","username":"…","credential":"…"}'>` no `<head>` — a linha está lá, comentada, pronta a preencher;
2. `GET /api/turn` → `{"urls":"…","username":"…","credential":"…"}` — a via correcta, com credenciais curtas geradas no servidor;
3. nenhuma — fica só STUN (`stun.cloudflare.com` e `stun.l.google.com`) e o online pode não ligar fora de Wi-Fi.

Sem credenciais próprias não há TURN: o serviço usado aqui é o Turnix (plano gratuito) e liga-o a segunda via; para outro fornecedor com credenciais fixas, ver a secção seguinte.

## Progresso do jogador

O perfil (nível, XP, moedas, skins, estatísticas) é escrito em `localStorage` (`bpProf`) a cada alteração e enviado ao servidor quando há sessão. Se o `PUT /api/me` falhar, fica a marca `bpPend`, aparece um aviso e o envio é repetido com backoff — 2 s, 4 s, 8 s… até 60 s — mais uma tentativa no arranque seguinte. Fechar o separador já não perde a partida.

## Avisos

- Sem build, sem testes, sem linter: as alterações fazem-se à mão neste ficheiro.
- O progresso é guardado no dispositivo e sincronizado; sem ligação, fica em fila e chega quando a rede voltar.
- `three` 0.147 é de dezembro de 2022.

## Pages Functions e KV

O `/api/*` (login, perfil, ranking, TURN) é servido por Pages Functions dentro do
projeto `balaperdida`, ligadas ao namespace KV `DB`
(`50cf4e4f0d9342e38263835336ce9c8a`). O código está em `functions/api/`, por isso
um deploy normal do repositório já não apaga o backend.

O workflow inclui um passo de guarda que aborta o deploy quando não existe
`functions/` nem `_worker.js` no repositório.

## TURN (credenciais reais)

`GET /api/turn` devolve credenciais TURN prontas para o `RTCPeerConnection`:
`{urls, username, credential}`, com todas as URLs TURN das mesmas credenciais —
UDP e TCP na 3478 e TLS na 443, que é o que atravessa redes restritivas.

A região é escolhida pelo IP do jogador (`cf-connecting-ip`), por isso a cache é
**por zona desse IP** — `turn:cred:v4:188.250` (/16 em IPv4), `turn:cred:v6:…`
(/48 em IPv6) ou `turn:cred:sem-ip`. Uma chave única servia a região de quem
chegasse primeiro a todos os jogadores; assim cada zona guarda a região que o
fornecedor escolheu para ela, e a região já conhecida volta a ser pedida como
preferida quando a credencial expira. Cada entrada dura até 5 minutos antes de
expirar.

Fornecedor: **Turnix** — plano gratuito, sem cartão. Variáveis de ambiente do
projeto Pages (produção e preview):

| Variável | Onde se obtém |
| --- | --- |
| `TURNIX_API_TOKEN` | turnix.io → projeto → **API Tokens** → Create new API Token |
| `TURN_TTL` *(opcional)* | segundos de validade da credencial (por omissão 3600) |
| `TURN_REGION` *(opcional)* | região preferida; o plano free só serve regiões *trial* |

### Reserva com credenciais fixas

`TURN_URLS`, `TURN_USERNAME` e `TURN_CREDENTIAL` são a rede de segurança: entram
sempre que `TURNIX_API_TOKEN` não esteja definido, o fornecedor devolva erro, ou a
quota do plano grátis rebente (`429`). Nesses casos `/api/turn` responde na mesma
`200` com as credenciais fixas, e o cliente não nota diferença.

| Variável | Exemplo |
| --- | --- |
| `TURN_URLS` | `turn:host:3478?transport=udp,turns:host:5349` |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | do fornecedor |

Estão preenchidas com uma credencial de longa duração do próprio Turnix (região
`eu-central`, TTL de 1 ano, expira em 2027-12-02), criada assim:

```bash
curl -X POST https://turnix.io/api/v1/credentials/ice \
  -H "Authorization: Bearer $TURNIX_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"ttl":31536000,"fixed_region":"eu-central"}'
```

Para renovar antes de expirar, ou para trocar por outro fornecedor na reserva,
repetir o pedido e gravar as três variáveis com `wrangler pages secret put NOME
--project-name balaperdida` (e `--env preview` para o preview); é preciso um novo
deploy para valer.

Só sem nenhuma das duas configurações é que `/api/turn` responde `503 {"err":"turn
não configurado"}`. Se o fornecedor falhar e não houver reserva, `502`; se a quota
acabar sem reserva, `503 {"err":"turn limite de tráfego atingido"}`. Em todos os
casos o cliente segue com STUN apenas (o jogo funciona, só não atravessa NAT
simétrico nem CGNAT). `TURN_API_URL` existe só para testes locais.

Descartados por exigirem cartão: Cloudflare Realtime TURN e o plano gratuito do
Metered. O código já não os lê.
