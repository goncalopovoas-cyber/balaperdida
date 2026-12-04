# Contrato da API `/api/*`

Mapeamento do que o cliente (`index.html`) usa e do contrato implementado pelas
Pages Functions versionadas em `functions/api/`.

Método: leitura do código do cliente + sondagem do deployment em produção +
leitura do KV `DB` (`50cf4e4f0d9342e38263835336ce9c8a`) + uma conta de teste
descartável (`zz_teste_pass`), já apagada, para confirmar formatos e o hash.

## Convenções do cliente

- `var accApi = /\.pages\.dev$/.test(location.hostname) ? "" : "https://balaperdida.pages.dev"` (linha 1975) — tudo same-origin em produção.
- Autenticação: `Authorization: Bearer <token>`; token guardado em `localStorage["bpTok"]`.
- `accReq()` (linha 2029) lê sempre JSON: se não for JSON → `{}`, e `err = "Erro " + status`.
- Falha de rede → `{err:"Sem ligação", status:0}`.
- `401` no `PUT /api/me` → sessão local terminada (`accLogoutLocal`).
- Nomes de erro: o cliente mostra `j.err` tal e qual.

## Endpoints

| Método | Caminho | Pedido | Sucesso | Erros |
| --- | --- | --- | --- | --- |
| POST | `/api/register` | `{name, pass, profile}` | `200 {name, profile, token}` | `400` nome/pass inválidos · `409 {"err":"Esse nome já existe"}` · `429` mais de 5 tentativas/IP por hora |
| POST | `/api/login` | `{name, pass}` | `200 {name, profile, token}` | `401 {"err":"Nome ou palavra-passe errados"}` · `429` mais de 10 tentativas/IP+nome ou 30/IP em 10 min |

**O `login` não cria contas.** Nome inexistente → `401 {"err":"Nome ou palavra-passe errados"}`
(reproduzido com um nome que nunca existiu). Houve um `200` anómalo durante os
testes, explicado por dois factos: os `PUT /api/me` com corpo inválido tinham
acabado de repor aquele perfil a zeros, e o KV é **eventualmente consistente** —
as escritas/leituras feitas pela API da Cloudflare e as feitas pelas Functions no
edge não são instantâneas entre si (a mesma chave apareceu como apagada na API e
ainda presente no edge). Ter isto em conta ao testar a reescrita: nunca concluir
nada a partir de uma leitura imediatamente a seguir a uma escrita.
| GET | `/api/me` | — | `200 {name, profile}` | `401 {"err":"Sessão expirada"}` |
| PUT | `/api/me` | `{profile}` | `200 {name, profile}` (normalizado) | `401 {"err":"Sessão expirada"}` |
| POST | `/api/logout` | — (token opcional) | `200 {"ok":true}`, apaga o token | — (sem token também 200) |
| GET | `/api/top` | — | `200 {"top":[{name,lvl,kills,deaths,hs,wins,matches}]}` | — |
| GET | `/api/turn` | — | `200 {urls, username, credential}` (Turnix; se ele falhar ou esgotar a quota, credenciais fixas de reserva) | `503` sem configuração · `502` se o fornecedor falhar sem reserva — em ambos o cliente recua para STUN |

Qualquer outro caminho `/api/*`, ou método errado num caminho conhecido
(`GET /api/login`, `DELETE /api/me`), devolve `404 {"err":"not found"}` — há um
apanha-tudo, e `/api/*` nunca cai no fallback do SPA.

## CORS e desenvolvimento local

As respostas JSON de conta/ranking incluem `access-control-allow-origin: *` e
`OPTIONS` responde `204` com `content-type`/`authorization` permitidos. Isto
permite correr o cliente em `http://localhost:*` contra a API publicada.

`/api/turn` é a exceção porque devolve credenciais de relay: em produção é
usado em same-origin e, para desenvolvimento, só devolve CORS quando o `Origin`
é `http://localhost:*`, `http://127.0.0.1:*` ou `http://[::1]:*`, ecoando essa
origem com `vary: origin`. Sites arbitrários não conseguem ler as credenciais
no browser por causa deste endpoint.

O modelo de autenticação usa bearer tokens enviados explicitamente em
`Authorization`; não há cookies nem credenciais de browser anexadas
automaticamente. Por isso `*` não entrega dados autenticados a outros sites por
si só: `GET/PUT /api/me` continuam a exigir um token válido. Os endpoints
públicos (`/api/top`, `/api/turn`, login/register) já eram alcançáveis por
qualquer cliente não-browser. Ainda assim, convém vigiar abuso/quota do TURN e
adicionar rate limiting/Turnstile numa fase seguinte.

## Validação do nome

Mensagem única: `Nome com 3 a 14 letras ou números`.

- Comprimento: 3 a 14 caracteres.
- Aceites na sondagem: letras latinas com acento (`ñ`, `ß`, `Ç`), dígitos, `-`, `_`, **espaço**.
- Recusados: `.` `@` `!` `+` `*` `/` `'` `,` `;` `:` `~` `^` `=` `&` `%` `$` `#` `(` `)` `[` `]` `{` `}` `|` `\` `"` `` ` `` `€` `ª`, CJK e emoji.
- Chave no KV: `u:` + nome em minúsculas (`Gonçalo57` → `u:gonçalo57`), logo a unicidade é insensível a maiúsculas.

## Validação da palavra-passe

Mensagem: `Palavra-passe com pelo menos 4 caracteres` (a mesma para curta e longa).

- Comprimento: 4 a 64 caracteres. Confirmado: 64 passa, 65 e 100 dão 400.

## Hash (crítico para não perder contas)

**PBKDF2-SHA256, 100 000 iterações, 32 bytes de saída, em hexadecimal.**
Salt aleatório de 16 bytes (32 caracteres hex), guardado no registo.

Confirmado experimentalmente: conta criada com a palavra-passe `probe1234` produziu
um `hash` igual a `pbkdf2(pass, salt, 100000, 32, "sha256")` e diferente de
`sha256(salt+pass)`, `sha256(pass+salt)`, `pbkdf2(…, 1000)`.

## Normalização do perfil no servidor (`PUT /api/me`)

Testado com valores abusivos; o servidor não confia no cliente, mas é permissivo:

| Campo | Regra observada |
| --- | --- |
| `lvl` | inteiro ≥ 1, **teto 999** (era sem teto; passou a ser limitado em `functions/api/_lib.js`, `MAX_LVL`) |
| `xp` | inteiro ≥ 0 (`-1` → `0`) |
| `coins` | inteiro ≥ 0, **teto de 100 000 000** (`1e12` → `100000000`) |
| `stats.kills/deaths/hs/wins/matches` | inteiro ≥ 0 (`-5` → `0`, `"abc"` → `0`) |
| `stats.*` desconhecidos | descartados |
| `own`, `bown`, `eq`, `banner` | passados como vêm, sem validar se existem no jogo |

Corpo sem `profile` válido (`{}` ou `{"profile":"x"}`) → **200 com perfil vazio por
omissão** (`lvl:1, xp:0, coins:0, own:[], eq:"", banner:"", bown:[], stats:0`).
Isto **apagava o progresso** (observado a acontecer). Na reconstrução em
`functions/api/` este caso passou a responder `400 {"err":"Perfil inválido"}` e a
não tocar no perfil guardado.

O `PUT` também reescreve a entrada do jogador no ranking.

## Dados no KV `DB`

| Chave | Valor |
| --- | --- |
| `u:<nome minúsculo>` | `{name, salt, hash, created, updated, profile}` (`created`/`updated` em ms) |
| `t:<64 hex>` | string `u:<nome minúsculo>`; **expira em 365 dias** (TTL no KV) |
| `top` | array achatado `[{name, lvl, kills, deaths, hs, wins, matches}]`, ordenado por `lvl` desc |

Exemplo real (`u:gonçalo57`): `{name:"Gonçalo57", salt, hash, created, updated,
profile:{lvl:30, xp:0, coins:800, own:[8 skins], eq:"noite", banner:"leao",
bown:["caveira","leao"], stats:{kills:74, deaths:21, hs:49, wins:8, matches:8}}}`.

## O que o cliente lê em cada resposta

- `register`/`login`: `j.token`, `j.name`, `j.err`. O `profile` do `register` é ignorado (`accDone(j,false)`); o do `login` é aplicado (`accDone(j,true)`).
- `GET /api/me`: `j.profile`, `j.name`, `j.status`.
- `PUT /api/me`: só o `status` (200/401/outro) e `j.err`.
- `GET /api/top`: `j` como array **ou** `j.top`/`j.rows`/`j.players`/`j.list`; de cada linha lê `name`, `lvl` (ou `level`) e `kills/deaths/wins` (de `r.stats` ou da própria linha). Corta às 20 primeiras. Marca a linha cujo `name === accName`.
- `GET /api/turn`: só se `content-type` contiver `json`; de resto ignora. Aceita `{urls, username, credential}` ou `{turn:{…}}`.


## Servidor autoritativo experimental (`server/`)

As Fases 1–2 introduzem um WebSocket autoritativo separado das Pages Functions. Ainda não é usado pelo cliente em produção.

| Ligação | Significado |
| --- | --- |
| `GET /health` | `200 {"ok":true}` |
| `POST /room/ABCD/ticket` | com `Authorization: Bearer <token>`; devolve `{ticket,expiresIn}` de uso único, válido por 60 s |
| `GET /room/ABCD/websocket?ticket=…` | upgrade WebSocket para a sala `ABCD`; o bilhete é consumido na ligação |

Mensagens JSON do cliente:

| Tipo | Campos | Efeito |
| --- | --- | --- |
| `join` | `{type:"join"}` | entra no lobby; uma ligação só pode entrar uma vez; o servidor usa sempre o nome da conta autenticada |
| `start` | `{type:"start"}` | o primeiro jogador/dono da sala inicia a partida quando há pelo menos um CT e um TR |
| `input` | `{type:"input",mx,my,a}` | input de movimento e ângulo; o servidor integra posição com velocidade máxima e colisão |
| `shoot` | `{type:"shoot",a}` | tenta disparar na direção `a`; servidor valida cooldown, munição, alcance e linha de vista |
| `reload` | `{type:"reload"}` | inicia recarga de 2 s se fizer sentido |
| `use` | `{type:"use",action:"plant"|"defuse",phase:"start"|"end"|"cancel"}` | inicia/cancela/conclui plantar (3 s) ou desarmar (5 s); servidor valida zona, distância, imobilidade, dano e tempo |
| `ping` | `{type:"ping"}` | resposta `pong` |

Mensagens do servidor: `welcome`, `join`, `leave`, `snapshot`, `events`, `pong` e `error`. `events` pode conter `start`, `roundStart`, `shot`, `hit`, `kill`, `plant`, `defuse`, `drop`, `pickup`, `explode`, `round` e `match`. Jogadores não entram depois da partida começar; se uma equipa inteira sair, a partida termina por desistência. O snapshot inclui `roundDeadlineAt`, `roundEndsAt` e o estado público da bomba. Os alarmes do Durable Object são agendados apenas para o próximo deadline real — fim da ronda, fim do fuzível ou fim do período entre rondas — em vez de escreverem estado uma vez por segundo.

A autenticação lê `t:<token>` e `u:<nome>` no mesmo KV `DB` das contas. O Worker não escreve nesse KV nesta fase. O bilhete curto evita colocar o token de sessão no URL do WebSocket e impede que o cliente forje o nome. Cada conta só pode ter um bilhete ativo por sala, cada sala aceita no máximo 30 bilhetes/minuto e um Durable Object global por conta limita emissões a 10 bilhetes/minuto mesmo distribuídas por várias salas. Limites deliberados desta fase: sem economia/ranking, sem bots, sem matchmaking real, sem espectadores e sem cliente integrado. Ainda falta uma sincronização de movimento/estado mais rigorosa antes de qualquer migração real.

## Pontos ainda por confirmar antes de publicar

1. Teto de `xp` (o cliente usa `XPL - 1`); o servidor aceita 0..? — testar com um valor alto.
   Nota: o `PUT` aceitou `lvl: 9999` e moedas até 1e8, portanto a economia não é
   validada de forma séria — qualquer cliente pode forjar nível e ranking.
2. Se `own`/`eq`/`banner` inválidos quebram a interface (armazenam-se como vêm).
3. Login/register já têm rate limiting simples por IP em KV, mas não é transacional e o KV é eventualmente consistente; Turnstile e limitação mais rigorosa do TURN continuam recomendados.
4. Limite do ranking: o servidor devolve todos; o cliente mostra 20.
