# realtime-events

Servidor de notificações em tempo real (Socket.IO) que liga um webhook PHP
aos fronts dos parceiros: o PHP recebe uma notificação do parceiro,
repassa para este servidor, e o servidor entrega para as sessões de
navegador certas — sem que o usuário precise dar reload na página.

Projetado para crescer: adicionar um novo tipo de notificação é criar um
arquivo de schema e registrá-lo (ver [Adicionando um novo tipo de
notificação](#adicionando-um-novo-tipo-de-notificação)), sem tocar em
servidor, autenticação ou roteamento.

## Arquitetura

```
[PHP webhook] --HTTP+HMAC--> POST /internal/emit ┐
                                                  ├─> dispatchEvent (domínio)
                                                  │     resolve audiência → salas
                                                  ▼
                                           EventPublisher (porta)
                                                  │
                                     SocketIoPublisher (adapter)
                                                  │
                                          [navegadores]
```

- **`packages/contracts`** — catálogo de tipos de notificação (Zod), o
  envelope compartilhado, e o único ponto de extensão do sistema.
- **`apps/server`** — servidor Socket.IO. Domínio (`core/`) não sabe que
  existe HTTP nem WebSocket; adapters (`http/`, `realtime/`, `adapters/`)
  plugam nas portas do domínio.
- **`apps/playground`** — app React mínimo (implementação de referência
  de um consumidor, com `socket.io-client` puro) + script `pnpm emit` que simula
  o webhook PHP, para testar o pipeline inteiro sem depender do PHP.

Decisões de design (autenticação por JWT curto, salas hierárquicas por
tenant, entrega best-effort com refetch no reconnect, etc.) estão
documentadas nos comentários dos módulos correspondentes, começando por
`packages/contracts/src/registry.ts` e `apps/server/src/core/room-policy.ts`.

## Como rodar localmente

Requer Node ≥ 22 e pnpm.

```bash
pnpm install
cp .env.example .env   # já existe um .env de desenvolvimento no repo; ajuste se precisar
pnpm dev                # servidor em http://localhost:4000
pnpm dev:playground      # em outro terminal — front de demonstração em http://localhost:5173
pnpm emit --type order.updated --orderId 123   # em outro terminal — simula o webhook PHP
```

Com os três rodando, disparar `pnpm emit` faz a seção "Notificações
recebidas" do playground atualizar sem reload.

Outros comandos úteis:

```bash
pnpm test        # unitários + integração (sobe o servidor real numa porta efêmera)
pnpm typecheck
pnpm lint
pnpm build        # compila contracts e server
```

## Contrato de ingestão (`POST /internal/emit`)

O PHP assina o corpo cru com HMAC-SHA256 usando o segredo compartilhado
(`INGEST_HMAC_SECRET`):

```
POST /internal/emit
Content-Type: application/json
X-Timestamp: <unix seconds>
X-Signature: sha256=<hex de HMAC(secret, "${timestamp}.${rawBody}")>

{
  "id": "uuid-v4",
  "type": "order.updated",
  "v": 1,
  "occurredAt": "2026-08-12T21:49:00Z",
  "audience": { "tenantId": 7, "userIds": [12] },
  "payload": { "orderId": 123, "status": "updated" }
}
```

- `audience` descreve **quem** recebe (em termos que o PHP já conhece:
  tenant, usuários, entidade). O servidor traduz isso para salas do
  Socket.IO — o PHP nunca decide nomes de sala. Regras de roteamento em
  `apps/server/src/core/room-policy.ts`.
- Aceita lote: `{ "events": [ envelope, envelope, ... ] }`.
- Resposta `202 { "accepted": n }`. Validação é tudo-ou-nada: se qualquer
  evento do lote falhar, o lote inteiro volta `422` com a lista de erros.
  Um lote vazio (`{ "events": [] }`) volta `422 { "error": "empty_batch" }`.
- `401` para assinatura inválida ou timestamp fora da janela de tolerância
  (`INGEST_TIMESTAMP_TOLERANCE_SECONDS`, anti-replay).
- `413` se o corpo passar de `MAX_BODY_BYTES`.

Exemplo com `curl` (secret de desenvolvimento do `.env` do repo):

```bash
BODY='{"id":"550e8400-e29b-41d4-a716-446655440000","type":"order.updated","v":1,"occurredAt":"2026-08-12T21:49:00Z","audience":{"tenantId":"7"},"payload":{"orderId":123}}'
TS=$(date +%s)
SIG="sha256=$(printf '%s' "${TS}.${BODY}" | openssl dgst -sha256 -hmac "$INGEST_HMAC_SECRET" | sed 's/^.* //')"
curl -X POST http://localhost:4000/internal/emit \
  -H "Content-Type: application/json" \
  -H "X-Timestamp: $TS" \
  -H "X-Signature: $SIG" \
  -d "$BODY"
```

### Exemplo em PHP

```php
<?php

function signRealtimeEnvelope(array $envelope, string $secret): array
{
    $rawBody = json_encode($envelope, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    $timestamp = (string) time();
    $signature = 'sha256=' . hash_hmac('sha256', "{$timestamp}.{$rawBody}", $secret);

    return [
        'body' => $rawBody,
        'headers' => [
            'Content-Type: application/json',
            "X-Timestamp: {$timestamp}",
            "X-Signature: {$signature}",
        ],
    ];
}

$envelope = [
    'id' => Str::uuid()->toString(), // troque pelo gerador de UUID do seu framework
    'type' => 'order.updated',
    'v' => 1,
    'occurredAt' => gmdate('Y-m-d\TH:i:s\Z'),
    'audience' => ['tenantId' => $tenantId, 'userIds' => [$userId]],
    'payload' => ['orderId' => $order->id, 'status' => $order->status],
];

['body' => $body, 'headers' => $headers] = signRealtimeEnvelope(
    $envelope,
    getenv('REALTIME_INGEST_HMAC_SECRET'),
);

$ch = curl_init('http://realtime-server:4000/internal/emit');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_POSTFIELDS => $body,
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_RETURNTRANSFER => true,
]);
curl_exec($ch);
```

## Autenticação do front

O front se conecta usando um JWT curto (HS256, TTL de 10 min) que **o PHP
emite** — este servidor só valida. Implemente um endpoint no PHP:

```
GET /api/realtime/token  (autenticado pela sessão normal da aplicação)
→ { "token": "<jwt>" }
```

Claims esperadas no JWT (assinado com o mesmo `JWT_SECRET`):

```json
{ "sub": "<userId>", "tenantId": "<tenantId>", "exp": ... }
```

`JWT_SECRET` é compartilhado em base64, e o PHP deve assinar com os **bytes
decodificados** desse valor — não com a string base64 em si
(`base64_decode($secret)` antes de passar para a lib de JWT do PHP). Este
servidor decodifica da mesma forma por padrão; veja `JWT_SECRET_ENCODING` em
`.env.example` para desativar isso caso o segredo seja texto puro.

No front, cada parceiro implementa o consumidor com a lib que preferir
(não há SDK de cliente neste repositório). O protocolo é:

- Conecte com `socket.io-client` passando o JWT em `auth.token`. Use
  `auth` como função, para buscar um token novo a cada (re)conexão — nunca
  guarde um token fixo, ele expira em minutos.
- Escute o evento `realtime:event`. Todos os tipos de notificação chegam
  nele; filtre por `event.type`.
- Para receber eventos de uma entidade, emita
  `realtime:subscribe` com `{ entityType, entityId }` (e
  `realtime:unsubscribe` para sair). Salas não sobrevivem à reconexão:
  reassine a cada `connect`.
- Um socket entra em uma sala uma vez só, sem contagem. Um único
  `realtime:unsubscribe` tira o socket da sala, mesmo que outra parte da
  tela ainda precise dela. Veja [Salas compartilhadas](#salas-compartilhadas).

```ts
import { io } from "socket.io-client";

const socket = io("https://realtime.example.com", {
	auth: async callback => {
		const res = await fetch("/api/realtime/token");
		const { token } = await res.json();
		callback({ token });
	},
});

socket.on("connect", () => {
	socket.emit("realtime:subscribe", { entityType: "order", entityId: 123 });
});

socket.on("realtime:event", event => {
	if (event.type === "order.updated") refetchOrder(event.payload.orderId);
});
```

Sem bundler (JS vanilla), carregue o cliente pela tag `<script>`. O próprio
servidor entrega o arquivo em `/socket.io/socket.io.js`, com a versão
compatível com o servidor:

```html
<span id="realtime-status">connecting</span>

<script src="https://realtime.example.com/socket.io/socket.io.js"></script>
<script>
	const statusEl = document.getElementById("realtime-status");

	const socket = io("https://realtime.example.com", {
		auth: async callback => {
			try {
				const res = await fetch("/api/realtime/token");
				const { token } = await res.json();
				callback({ token });
			} catch {
				// Token vazio: o servidor rejeita e dispara `connect_error`.
				callback({ token: "" });
			}
		},
	});

	socket.on("connect", () => {
		statusEl.textContent = "connected";
		// Salas não sobrevivem à reconexão: reassine a cada `connect`.
		socket.emit("realtime:subscribe", { entityType: "order", entityId: 123 });
	});

	socket.on("disconnect", () => {
		statusEl.textContent = "disconnected";
	});

	socket.on("connect_error", err => {
		// err.data.code é TOKEN_EXPIRED ou TOKEN_INVALID.
		statusEl.textContent = `error: ${err.data?.code ?? err.message}`;
	});

	socket.on("realtime:event", event => {
		if (event.type !== "order.updated") return;
		console.log("pedido atualizado", event.payload.orderId, event);
	});
</script>
```

Os tipos TypeScript do envelope (`ClientEvent`) e as constantes dos nomes
de evento estão em `@realtime-events/contracts`. `apps/playground/src/App.tsx`
tem uma implementação de referência completa.

### Salas compartilhadas

Se duas partes da tela assinam a mesma entidade no mesmo socket, conte as
assinaturas no front. Emita `realtime:subscribe` só na primeira assinatura
e `realtime:unsubscribe` só quando a última sair:

```js
const subscriptions = new Map(); // "order:123" → { payload, count }

function subscribe(entityType, entityId) {
	const key = `${entityType}:${entityId}`;
	const payload = { entityType, entityId };
	const entry = subscriptions.get(key) ?? { payload, count: 0 };
	entry.count += 1;
	subscriptions.set(key, entry);
	if (entry.count === 1 && socket.connected) {
		socket.emit("realtime:subscribe", payload);
	}

	return () => {
		entry.count -= 1;
		if (entry.count === 0) {
			subscriptions.delete(key);
			socket.emit("realtime:unsubscribe", payload);
		}
	};
}

// Salas não sobrevivem à reconexão: reassine todas as salas ativas.
socket.on("connect", () => {
	for (const { payload } of subscriptions.values()) {
		socket.emit("realtime:subscribe", payload);
	}
});
```

Sem esta contagem, o primeiro componente que sai da tela tira o socket da
sala, e os outros componentes param de receber os eventos.

## Adicionando um novo tipo de notificação

Caminho preferido: a skill `/new-event`
(`.claude/skills/new-event/SKILL.md`) entrevista você sobre os campos do
payload e as regras de audiência, e gera o arquivo do evento, o registro, um
teste, um envelope de exemplo, docs com snippet PHP + front, e prova a
entrega ponta a ponta contra o servidor real.

Passo a passo manual, caso não esteja usando a skill:

1. Crie `packages/contracts/src/events/<nome>.ts`:

    ```ts
    import { z } from "zod";
    import { defineEvent } from "../registry.js";

    export const invoicePaidPayloadSchema = z.object({
    	invoiceId: z.union([z.string(), z.number()]),
    });

    export const invoicePaidEvent = defineEvent({
    	type: "invoice.paid",
    	v: 1,
    	payload: invoicePaidPayloadSchema,
    });
    ```

2. Registre em `packages/contracts/src/events/index.ts`:

    ```ts
    export const registry = createRegistry().register(orderUpdatedEvent).register(invoicePaidEvent);
    ```

3. Rode `pnpm build` (ou `pnpm --filter @realtime-events/contracts dev` em watch).

Nada mais muda: o servidor valida automaticamente contra o schema
registrado (tipo desconhecido = `422`), e o front recebe o evento em
`realtime:event` com `type === "invoice.paid"`.

## Escalando para múltiplos nós

Por padrão o servidor roda em 1 nó com o adapter em memória do Socket.IO.
Para rodar mais de um nó atrás de um load balancer, defina `REDIS_URL` — o
`@socket.io/redis-adapter` liga automaticamente (`apps/server/src/adapters/redis.ts`).
No `docker-compose.yml`, descomente o serviço `redis` e a variável
`REDIS_URL` do serviço `realtime-server`.

## Docker

```bash
docker compose up --build
```

O `Dockerfile` é multi-stage: instala e builda com devDependencies num
stage, depois reinstala só as dependências de produção preservando a
estrutura do workspace (os symlinks internos do pnpm são relativos, então
sobrevivem ao `COPY` entre stages), e a imagem final não carrega toolchain
de build. Variáveis obrigatórias: `INGEST_HMAC_SECRET`, `JWT_SECRET` (ver
`.env.example`).

## Variáveis de ambiente

Ver `.env.example` para a lista comentada. As obrigatórias são
`INGEST_HMAC_SECRET` (mínimo 16 caracteres) e `JWT_SECRET` (mínimo 16 bytes
depois de decodificado — ver `JWT_SECRET_ENCODING`); o resto tem default
sensato para desenvolvimento.

## Testes

```bash
pnpm test
```

Cobre unitários (HMAC, registry, resolução de salas, middleware JWT) e um
teste de integração que sobe o servidor real numa porta efêmera e conversa
com ele via `socket.io-client`, validando: entrega para a audiência certa,
isolamento entre tenants, rejeição de assinatura inválida, rejeição de tipo
desconhecido, e subscribe/unsubscribe de sala de entidade.
