#!/usr/bin/env tsx
/**
 * Gera a documentação da API (OpenAPI, AsyncAPI, JSON Schema e um `.d.ts`
 * sem dependências) diretamente do `registry` do contracts — o mesmo objeto
 * que valida cada envelope na ingestão. Não existe uma segunda fonte de
 * verdade: adicionar um evento em `src/contracts/events/` e rodar
 * `pnpm docs:generate` já regenera tudo.
 *
 * Uso:
 *   tsx scripts/generate-api-docs.mts            escreve em docs/api/
 *   tsx scripts/generate-api-docs.mts --check     não escreve nada; sai com
 *                                                  código != 0 se o que está
 *                                                  em disco divergir do que
 *                                                  seria gerado agora (usado
 *                                                  por `pnpm verify` e no CI)
 *
 * Também mantém `apps/playground/src/realtime/generated/realtime-events.ts`
 * em sincronia com `docs/api/realtime-events.ts` — é o mesmo arquivo, só
 * copiado para onde o playground o importa, exatamente como um front
 * externo faria ao baixá-lo de `/docs`.
 *
 * Além disso, vendoriza (copia de `node_modules`, sem bundler próprio) os
 * bundles já compilados do Scalar e do AsyncAPI para `docs/api/vendor/` —
 * a UI de `/docs` deixa de depender de CDN. `docs/api/vendor/` não é
 * commitado (`.gitignore`); ele é reconstruído a cada `docs:generate`.
 */
import { compile } from "json-schema-to-typescript";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as toYaml } from "yaml";
import { zodToJsonSchema } from "zod-to-json-schema";
import type { EventDefinition } from "../src/contracts/index.js";
import { registry } from "../src/contracts/index.js";

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
const ROOT = path.resolve(SCRIPT_DIR, "../../..");
const SERVER_NODE_MODULES = path.resolve(SCRIPT_DIR, "../node_modules");

const DOCS_DIR = path.join(ROOT, "docs/api");
const SCHEMAS_DIR = path.join(DOCS_DIR, "schemas");
const VENDOR_DIR = path.join(DOCS_DIR, "vendor");
const PLAYGROUND_GENERATED_FILE = path.join(
	ROOT,
	"apps/playground/src/realtime/generated/realtime-events.ts",
);

const SERVER_VERSION = "0.1.0";

// ---------------------------------------------------------------------------
// Nomenclatura derivada de `type` ("order.updated" -> "OrderUpdated") —
// mesma convenção usada por `.claude/skills/new-event/driver.mjs`, duplicada
// aqui de propósito: são ~10 linhas e os dois arquivos não têm por que
// importar um do outro.
// ---------------------------------------------------------------------------

function segments(type: string): string[] {
	const parts = type.split(".").filter(Boolean);
	if (parts.length < 1) throw new Error(`type inválido no registry: "${type}"`);

	return parts;
}

function toKebab(type: string): string {
	return segments(type).join("-");
}

function toPascal(type: string): string {
	const [first, ...rest] = segments(type);

	return (first ?? "").replace(/^\w/, c => c.toUpperCase())
		+ rest.map(s => s[0]?.toUpperCase() + s.slice(1)).join("");
}

// ---------------------------------------------------------------------------
// Uma entrada por evento registrado, ordenada por `type` — determinístico
// independentemente da ordem de `.register(...)` em events/index.ts.
// ---------------------------------------------------------------------------

interface EventDoc {
	definition: EventDefinition;
	kebab: string;
	pascal: string;
	// JSON Schema (draft 2019-09) do `payload`, gerado a partir do Zod schema.
	payloadSchema: Record<string, unknown>;
}

function buildEventDocs(): EventDoc[] {
	return registry
		.all()
		.slice()
		.sort((a, b) => a.type.localeCompare(b.type))
		.map(definition => ({
			definition,
			kebab: toKebab(definition.type),
			pascal: toPascal(definition.type),
			payloadSchema: zodToJsonSchema(definition.payload, {
				target: "jsonSchema2019-09",
				$refStrategy: "none",
			}) as Record<string, unknown>,
		}));
}

// ---------------------------------------------------------------------------
// docs/api/schemas/<kebab>.schema.json — um JSON Schema autônomo por evento,
// útil para quem só quer validar um payload sem instalar nada.
// ---------------------------------------------------------------------------

function buildSchemaFiles(events: EventDoc[]): Map<string, string> {
	const files = new Map<string, string>();

	for (const event of events) {
		const schema = {
			$schema: "https://json-schema.org/draft/2019-09/schema#",
			title: `${event.pascal}Payload`,
			description: `Payload de "${event.definition.type}" (v${event.definition.v}).`,
			...event.payloadSchema,
		};

		files.set(`schemas/${event.kebab}.schema.json`, `${JSON.stringify(schema, null, 2)}\n`);
	}

	return files;
}

// ---------------------------------------------------------------------------
// docs/api/openapi.json — só a superfície HTTP (`/internal/emit`,
// `/healthz`, e o `/api/realtime/token` do PHP, documentado como externo).
// A superfície Socket.IO é entrega assíncrona, não request/response — fica
// em asyncapi.yaml, não aqui.
// ---------------------------------------------------------------------------

const HMAC_DESCRIPTION = `Assinatura HMAC-SHA256 sobre o corpo cru da requisição, no esquema usado
pelo webhook PHP -> este servidor:

1. Cabeçalho \`X-Timestamp\`: segundos desde epoch.
2. String canônica: \`\${timestamp}.\${rawBody}\` (o corpo *exato*, antes de
   qualquer reserialização — não gere a assinatura a partir do JSON
   reserializado, os bytes têm que ser os mesmos que trafegam).
3. Cabeçalho \`X-Signature\`: \`sha256=\` + hex(HMAC-SHA256(segredo, string canônica)).
4. O servidor rejeita com 401 se o timestamp estiver fora da janela de
   tolerância (\`INGEST_TIMESTAMP_TOLERANCE_SECONDS\`, default 300s) — a
   única defesa contra replay; não há nonce.`;

function buildOpenApiDocument(events: EventDoc[]): Record<string, unknown> {
	const payloadSchemas = Object.fromEntries(
		events.map(event => [`${event.pascal}Payload`, event.payloadSchema]),
	);

	const envelopeSchemas = Object.fromEntries(
		events.map(event => [
			`${event.pascal}Envelope`,
			{
				type: "object",
				required: ["id", "type", "v", "occurredAt", "audience", "payload"],
				properties: {
					id: { type: "string", format: "uuid" },
					type: { const: event.definition.type },
					v: { type: "integer", const: event.definition.v },
					occurredAt: { type: "string", format: "date-time" },
					audience: { $ref: "#/components/schemas/Audience" },
					payload: { $ref: `#/components/schemas/${event.pascal}Payload` },
				},
			},
		]),
	);

	const envelopeDiscriminatorMapping = Object.fromEntries(
		events.map(event => [event.definition.type, `#/components/schemas/${event.pascal}Envelope`]),
	);

	return {
		openapi: "3.1.0",
		info: {
			title: "Realtime Events — HTTP API",
			version: SERVER_VERSION,
			description: [
				"Rotas HTTP deste servidor. A entrega de notificações em si acontece",
				"por Socket.IO, não por HTTP — veja `asyncapi.yaml` para aquela",
				"superfície. Gerado a partir do registry de eventos por",
				"`apps/server/scripts/generate-api-docs.mts`; não editar à mão.",
			].join(" "),
		},
		servers: [{ url: "http://localhost:4000", description: "Desenvolvimento local" }],
		security: [{ ingestHmac: [] }],
		paths: {
			"/healthz": {
				get: {
					operationId: "getHealthz",
					summary: "Liveness check",
					security: [],
					responses: {
						200: {
							description: "Servidor no ar.",
							content: { "application/json": { schema: { $ref: "#/components/schemas/HealthOk" } } },
						},
					},
				},
			},
			"/internal/emit": {
				post: {
					operationId: "postInternalEmit",
					summary: "Ingestão de notificações do webhook PHP",
					description: [
						"Aceita um envelope único ou um lote `{ events: [...] }`.",
						"Validação é tudo-ou-nada: se qualquer evento do lote falhar,",
						"o lote inteiro é rejeitado com 422 e a lista de erros por índice",
						"— nada é publicado.",
					].join(" "),
					requestBody: {
						required: true,
						content: {
							"application/json": { schema: { $ref: "#/components/schemas/IngestRequestBody" } },
						},
					},
					responses: {
						202: {
							description: "Todos os envelopes do lote foram aceitos e enfileirados para publicação.",
							content: { "application/json": { schema: { $ref: "#/components/schemas/IngestAccepted" } } },
						},
						400: {
							description: "Corpo malformado (JSON inválido ou erro ao ler o corpo da requisição).",
							content: { "application/json": { schema: { $ref: "#/components/schemas/IngestBadRequest" } } },
						},
						401: {
							description: "Assinatura HMAC ausente, malformada, expirada (fora da janela de tolerância) ou incorreta.",
							content: { "application/json": { schema: { $ref: "#/components/schemas/IngestSignatureRejected" } } },
						},
						413: {
							description: "Corpo maior que `MAX_BODY_BYTES`.",
							content: { "application/json": { schema: { $ref: "#/components/schemas/IngestPayloadTooLarge" } } },
						},
						422: {
							description: "Um ou mais envelopes do lote falharam a validação do envelope base ou do payload.",
							content: { "application/json": { schema: { $ref: "#/components/schemas/IngestValidationErrors" } } },
						},
					},
				},
			},
			"/api/realtime/token": {
				get: {
					operationId: "getApiRealtimeToken",
					summary: "Emissão de token — implementado pelo PHP, não por este servidor",
					description: [
						"Este endpoint NÃO existe neste repositório — é a responsabilidade",
						"do backend PHP em produção (aqui, `apps/playground/vite.config.ts`",
						"tem um stand-in só para desenvolvimento). Documentado aqui porque",
						"é o token que o front usa para o handshake do Socket.IO descrito",
						"em `asyncapi.yaml`. Claims obrigatórias: `sub` (userId) e",
						"`tenantId`; algoritmo HS256; `JWT_SECRET` compartilhado com este",
						"servidor em base64, assinado com os bytes decodificados.",
					].join(" "),
					security: [],
					responses: {
						200: {
							description: "Token emitido.",
							content: {
								"application/json": {
									schema: {
										type: "object",
										required: ["token"],
										properties: { token: { type: "string" } },
									},
								},
							},
						},
					},
				},
			},
		},
		components: {
			securitySchemes: {
				ingestHmac: {
					type: "apiKey",
					in: "header",
					name: "X-Signature",
					description: HMAC_DESCRIPTION,
					"x-hmac": {
						algorithm: "sha256",
						signaturePrefix: "sha256=",
						signedString: "${timestamp}.${rawBody}",
						timestampHeader: "X-Timestamp",
						signatureHeader: "X-Signature",
						toleranceSecondsEnvVar: "INGEST_TIMESTAMP_TOLERANCE_SECONDS",
						toleranceSecondsDefault: 300,
					},
				},
			},
			schemas: {
				Audience: {
					type: "object",
					description: [
						"`userIds` e `entity` são aditivos e RESTRINGEM a entrega.",
						"A sala do tenant inteiro só é usada como fallback quando NENHUM",
						"dos dois está presente — `entity` sozinho não soma o broadcast",
						"do tenant (ver apps/server/src/core/resolve-rooms.ts).",
					].join(" "),
					required: ["tenantId"],
					properties: {
						tenantId: { oneOf: [{ type: "string" }, { type: "number" }] },
						userIds: {
							type: "array",
							items: { oneOf: [{ type: "string" }, { type: "number" }] },
						},
						entity: {
							type: "object",
							required: ["type", "id"],
							properties: {
								type: { type: "string", minLength: 1 },
								id: { oneOf: [{ type: "string" }, { type: "number" }] },
							},
						},
					},
				},
				...payloadSchemas,
				...envelopeSchemas,
				Envelope: {
					oneOf: events.map(event => ({ $ref: `#/components/schemas/${event.pascal}Envelope` })),
					discriminator: { propertyName: "type", mapping: envelopeDiscriminatorMapping },
				},
				IngestRequestBody: {
					oneOf: [
						{ $ref: "#/components/schemas/Envelope" },
						{
							type: "object",
							required: ["events"],
							properties: {
								events: { type: "array", items: { $ref: "#/components/schemas/Envelope" } },
							},
						},
					],
				},
				IngestAccepted: {
					type: "object",
					required: ["accepted"],
					properties: { accepted: { type: "integer", minimum: 0 } },
				},
				IngestBadRequest: {
					type: "object",
					required: ["error"],
					properties: { error: { enum: ["invalid_json", "malformed_request"] } },
				},
				IngestSignatureRejected: {
					type: "object",
					required: ["error", "reason"],
					properties: {
						error: { const: "invalid_signature" },
						reason: {
							enum: ["missing_headers", "malformed_timestamp", "timestamp_out_of_range", "invalid_signature"],
						},
					},
				},
				IngestPayloadTooLarge: {
					type: "object",
					required: ["error"],
					properties: { error: { const: "payload_too_large" } },
				},
				IngestValidationErrors: {
					type: "object",
					required: ["errors"],
					properties: {
						errors: {
							type: "array",
							items: {
								type: "object",
								required: ["index", "kind", "message"],
								properties: {
									index: { type: "integer", minimum: 0 },
									type: { type: "string" },
									kind: { enum: ["invalid_envelope", "unknown_type", "invalid_payload"] },
									message: { type: "string" },
								},
							},
						},
					},
				},
				HealthOk: {
					type: "object",
					required: ["status"],
					properties: { status: { const: "ok" } },
				},
			},
		},
	};
}

// ---------------------------------------------------------------------------
// docs/api/asyncapi.yaml — a superfície Socket.IO. Um canal para
// `realtime:event` (server -> client) com uma mensagem por tipo registrado,
// e um canal cada para `realtime:subscribe`/`realtime:unsubscribe`
// (client -> server).
// ---------------------------------------------------------------------------

const LIFECYCLE_NOTE = `Três detalhes do ciclo de vida da conexão que não aparecem no payload de
nenhuma mensagem, mas quebram em produção se reimplementados no olho:

1. O token deve ser buscado de novo a cada (re)conexão — nunca cacheie um
   token fixo. Ele expira (10 min é o TTL emitido pelo PHP hoje) e uma
   reconexão com token vencido cai em TOKEN_EXPIRED.
2. Salas do Socket.IO não sobrevivem a uma reconexão: reenvie
   \`realtime:subscribe\` para cada entidade de interesse sempre que a conexão
   voltar a ficar pronta, não só na primeira vez.
3. Use UM listener em \`realtime:event\` e distribua por \`type\` no seu lado —
   não crie um listener por tipo de notificação; o servidor só emite neste
   único canal.

A implementação de referência (\`apps/playground/src/realtime/\` neste
repositório) faz as três coisas; vale copiar o padrão em vez de reescrevê-lo.`;

const AUDIENCE_NOTE = `\`userIds\` e \`entity\` na audiência do envelope de ingestão são aditivos e
RESTRINGEM a entrega: a sala do tenant inteiro só é usada como fallback
quando NENHUM dos dois está presente. Ao entrar, todo socket autenticado já
entra automaticamente em \`tenant:<tenantId>\` e \`tenant:<tenantId>:user:<userId>\`
— sem ação do cliente. Salas de entidade (\`tenant:<tenantId>:<entityType>:<entityId>\`)
exigem \`realtime:subscribe\`.`;

function buildAsyncApiDocument(events: EventDoc[]): Record<string, unknown> {
	const clientEventMessages = Object.fromEntries(
		events.map(event => [
			`${event.pascal}ClientEvent`,
			{
				name: event.definition.type,
				title: `${event.definition.type} (v${event.definition.v})`,
				payload: { $ref: `#/components/schemas/${event.pascal}ClientEvent` },
			},
		]),
	);

	const clientEventSchemas = Object.fromEntries(
		events.map(event => [
			`${event.pascal}ClientEvent`,
			{
				type: "object",
				description: "`audience` NUNCA trafega para o cliente — removido pelo servidor antes de publicar.",
				required: ["id", "type", "v", "occurredAt", "payload"],
				properties: {
					id: { type: "string", format: "uuid" },
					type: { const: event.definition.type },
					v: { type: "integer", const: event.definition.v },
					occurredAt: { type: "string", format: "date-time" },
					payload: { $ref: `#/components/schemas/${event.pascal}Payload` },
				},
			},
		]),
	);

	const payloadSchemas = Object.fromEntries(
		events.map(event => [`${event.pascal}Payload`, event.payloadSchema]),
	);

	return {
		asyncapi: "3.1.0",
		info: {
			title: "Realtime Events — Socket.IO API",
			version: SERVER_VERSION,
			description: `${[
				"Entrega de notificações do backend PHP para o front, via Socket.IO.",
				"Gerado a partir do registry de eventos por",
				"apps/server/scripts/generate-api-docs.mts; não editar à mão.",
			].join(" ")}\n\n${LIFECYCLE_NOTE}\n\n${AUDIENCE_NOTE}`,
		},
		servers: {
			development: {
				host: "localhost:4000",
				protocol: "socket.io",
				description: [
					"HTTP e Socket.IO compartilham a mesma porta. O token JWT vai em",
					"`socket.handshake.auth.token` — no payload de auth do handshake do",
					"Socket.IO, NÃO em um header HTTP nem em query string.",
				].join(" "),
				security: [{ $ref: "#/components/securitySchemes/jwtHandshake" }],
			},
		},
		channels: {
			realtimeEvent: {
				address: "realtime:event",
				description: "Server -> client. Canal único para toda notificação; `type` no payload discrimina o evento.",
				messages: Object.fromEntries(
					events.map(event => [`${event.pascal}ClientEvent`, { $ref: `#/components/messages/${event.pascal}ClientEvent` }]),
				),
			},
			realtimeSubscribe: {
				address: "realtime:subscribe",
				description: "Client -> server. Assina a sala de uma entidade específica dentro do tenant do token.",
				messages: { subscribePayload: { $ref: "#/components/messages/subscribePayload" } },
			},
			realtimeUnsubscribe: {
				address: "realtime:unsubscribe",
				description: "Client -> server. Sai da sala de uma entidade específica.",
				messages: { subscribePayload: { $ref: "#/components/messages/subscribePayload" } },
			},
		},
		operations: {
			receiveRealtimeEvent: {
				action: "receive",
				channel: { $ref: "#/channels/realtimeEvent" },
				summary: "Recebe uma notificação de um dos tipos registrados.",
			},
			sendRealtimeSubscribe: {
				action: "send",
				channel: { $ref: "#/channels/realtimeSubscribe" },
				summary: "Pede para entrar na sala de uma entidade.",
			},
			sendRealtimeUnsubscribe: {
				action: "send",
				channel: { $ref: "#/channels/realtimeUnsubscribe" },
				summary: "Sai da sala de uma entidade.",
			},
		},
		components: {
			securitySchemes: {
				jwtHandshake: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "JWT",
					description: [
						"Mapeado ao vocabulário padrão (bearer JWT) pela falta de um tipo",
						"formal para \"token no payload de auth do handshake\" — na prática",
						"o token vai em `socket.handshake.auth.token`, não em um header",
						"`Authorization`. Claims obrigatórias: `sub` (userId) e `tenantId`,",
						"HS256. Erros de handshake chegam ao cliente em `connect_error`",
						"com `err.data.code` igual a `TOKEN_EXPIRED` ou `TOKEN_INVALID`.",
					].join(" "),
				},
			},
			messages: {
				...clientEventMessages,
				subscribePayload: {
					name: "SubscribePayload",
					title: "Payload de subscribe/unsubscribe",
					payload: { $ref: "#/components/schemas/SubscribePayload" },
					"x-ack": {
						description: [
							"Ack opcional (`socket.emit(event, payload, ack)`); o cliente de",
							"referência não passa um.",
						].join(" "),
						schema: { $ref: "#/components/schemas/SubscribeAck" },
					},
				},
			},
			schemas: {
				...payloadSchemas,
				...clientEventSchemas,
				SubscribePayload: {
					type: "object",
					required: ["entityType", "entityId"],
					properties: {
						entityType: { type: "string", minLength: 1 },
						entityId: { oneOf: [{ type: "string" }, { type: "number" }] },
					},
				},
				SubscribeAck: {
					type: "object",
					required: ["ok"],
					properties: {
						ok: { type: "boolean" },
						error: { enum: ["invalid_payload"] },
					},
				},
			},
		},
	};
}

// ---------------------------------------------------------------------------
// docs/api/realtime-events.ts — módulo TypeScript SEM dependências (nenhum
// import, nenhum pacote a instalar) que um front cola no próprio projeto.
// Não é um pacote publicado; é um artefato de documentação.
// ---------------------------------------------------------------------------

async function buildRealtimeEventsTs(events: EventDoc[]): Promise<string> {
	const payloadInterfaces = await Promise.all(
		events.map(event =>
			compile(event.payloadSchema, `${event.pascal}Payload`, {
				bannerComment: "",
				additionalProperties: false,
				style: { useTabs: true, semi: true, printWidth: 120 },
			}),
		),
	);

	const unionMembers = events
		.map(event => `\t| ClientEvent<"${event.definition.type}", ${event.pascal}Payload>`)
		.join("\n");

	return `// AUTO-GERADO por apps/server/scripts/generate-api-docs.mts — não editar
// à mão. Regenere com \`pnpm docs:generate\`; \`pnpm docs:check\` falha se este
// arquivo (ou a cópia em apps/playground/src/realtime/generated/) divergir
// do registry. Sem dependências: nenhum import, nada para instalar — copie
// para o seu projeto. Veja /docs para a documentação completa (OpenAPI para
// \`POST /internal/emit\`, AsyncAPI para a superfície Socket.IO).

/** Único canal Socket.IO usado para toda notificação; o \`type\` no envelope
 * discrimina o evento. */
export const REALTIME_CHANNEL = "realtime:event";

/** Cliente -> servidor: pede para entrar na sala de uma entidade específica. */
export const SUBSCRIBE_EVENT = "realtime:subscribe";

/** Cliente -> servidor: sai da sala de uma entidade específica. */
export const UNSUBSCRIBE_EVENT = "realtime:unsubscribe";

export interface SubscribePayload {
\tentityType: string;
\tentityId: string | number;
}

/** O que trafega em \`realtime:event\`. \`audience\` nunca chega aqui — o
 * servidor remove antes de publicar. */
export interface ClientEvent<Type extends string = string, Payload = unknown> {
\tid: string;
\ttype: Type;
\tv: number;
\toccurredAt: string;
\tpayload: Payload;
}

// --- Payloads, um por tipo de evento registrado --------------------------

${payloadInterfaces.map(iface => iface.trim()).join("\n\n")}

// --- União discriminada de todos os eventos conhecidos ---------------------

export type RealtimeEvent =
${unionMembers};
`;
}

// ---------------------------------------------------------------------------
// docs/api/{index,http,events}.html — três páginas servidas sob GET /docs,
// /docs/http e /docs/events (docs-route.ts resolve caminho sem extensão para
// o .html correspondente). Antes disto era uma página só com duas <section>
// por âncora; virou três páginas com o MESMO conteúdo, só redistribuído, para
// que quem integra o PHP (HTTP/OpenAPI) e quem consome eventos no front
// (Socket.IO/AsyncAPI) não dividam a mesma rolagem. Scalar e o viewer do
// AsyncAPI são vendorizados de node_modules (vendorAssets(), abaixo) — não
// dependem de CDN nem de internet; só os specs crus é que já funcionavam
// offline antes disso.
// ---------------------------------------------------------------------------

type PageId = "index" | "http" | "events";

const PAGES: ReadonlyArray<{ id: PageId; href: string; label: string }> = [
	{ id: "index", href: "/docs", label: "Visão geral" },
	{ id: "http", href: "/docs/http", label: "HTTP (OpenAPI)" },
	{ id: "events", href: "/docs/events", label: "Socket.IO (AsyncAPI)" },
];

// Indentação e auto-fechamento de tags aqui batem exatamente com o que
// `@html-eslint` (eslint.config.js) exigiria de qualquer `.html` do repo —
// ao contrário de openapi.json/asyncapi.yaml/realtime-events.ts, estes
// arquivos NÃO estão na lista de exceções do lint (são um template escrito à
// mão, não dados serializados), então precisam nascer já conformes.
function renderPage(active: PageId, title: string, body: string): string {
	const navLinks = PAGES
		.map(page => `\t\t\t<a href="${page.href}"${page.id === active ? " aria-current=\"page\"" : ""}>${page.label}</a>`)
		.join("\n");

	// Caminhos ABSOLUTOS (`/docs/...`), de propósito — as três páginas vivem
	// em profundidades diferentes sob `/docs` (`/docs`, `/docs/http`,
	// `/docs/events`), e um link/fetch relativo (`./asyncapi.yaml`)
	// resolveria de forma diferente em cada uma. Isso já causou um bug real:
	// o 404 JSON (`{"error":"not_found"}`) também é YAML válido (um
	// mapping), então o viewer de AsyncAPI o aceitava como documento e
	// falhava com "the 'asyncapi' field as string is missing" em vez de um
	// 404 óbvio.
	return `<!doctype html>
<html lang="pt-BR">
	<head>
		<meta charset="utf-8" />
		<title>${title}</title>
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<style>
			* { box-sizing: border-box; }
			body { font-family: system-ui, sans-serif; margin: 0; }
			header { padding: 1rem 1rem; border-bottom: 1px solid #ddd; }
			nav { padding: 1rem 1rem; }
			nav a { margin-right: 1rem; }
			section { padding: 0 1rem 1rem; }
			#scalar-container, asyncapi-component { display: block; width: 100%; min-height: 80vh; }
		</style>
	</head>
	<body>
		<header>
			<h1>Realtime Events — API Docs</h1>
			<p>Gerado a partir do registry de eventos. Fonte: <code>apps/server/scripts/generate-api-docs.mts</code>.</p>
		</header>
		<nav>
${navLinks}
			<a href="/docs/realtime-events.ts" target="_blank">realtime-events.ts</a>
			<a href="/docs/openapi.json" target="_blank">openapi.json</a>
			<a href="/docs/asyncapi.yaml" target="_blank">asyncapi.yaml</a>
		</nav>
${body}
	</body>
</html>
`;
}

function buildIndexHtml(): string {
	const body = `\t\t<section>
			<h2>Documentação</h2>
			<ul>
				<li><a href="/docs/http">HTTP (OpenAPI)</a> — o que o PHP envia para este servidor (<code>POST /internal/emit</code>, <code>GET /healthz</code>).</li>
				<li><a href="/docs/events">Socket.IO (AsyncAPI)</a> — os eventos entregues ao browser, e os tipos de evento registrados.</li>
			</ul>
		</section>`;

	return renderPage("index", "Realtime Events — API Docs", body);
}

function buildHttpHtml(): string {
	const body = `\t\t<section id="openapi">
			<h2>HTTP — <code>/internal/emit</code>, <code>/healthz</code></h2>
			<div id="scalar-container"></div>
			<script type="module">
			import { createApiReference } from "/docs/vendor/scalar/browser/standalone.esm.js";
			createApiReference("#scalar-container", { url: "/docs/openapi.json" });
			</script>
		</section>`;

	return renderPage("http", "Realtime Events — HTTP (OpenAPI)", body);
}

function buildEventsHtml(events: EventDoc[]): string {
	const eventLinks = events
		.map(event => `\t\t\t\t<li><a href="/docs/schemas/${event.kebab}.schema.json"><code>${event.definition.type}</code></a> (v${event.definition.v})</li>`)
		.join("\n");

	const body = `\t\t<section>
			<h2>Tipos de evento registrados</h2>
			<ul>
${eventLinks}
			</ul>
		</section>
		<section id="asyncapi">
			<h2>Socket.IO — <code>realtime:event</code>, <code>realtime:subscribe</code>, <code>realtime:unsubscribe</code></h2>
			<asyncapi-component schemaUrl="/docs/asyncapi.yaml" cssImportPath="/docs/vendor/asyncapi/default.min.css"></asyncapi-component>
			<script src="/docs/vendor/asyncapi/lib/asyncapi-web-component.js"></script>
		</section>`;

	return renderPage("events", "Realtime Events — Socket.IO (AsyncAPI)", body);
}

// ---------------------------------------------------------------------------
// Orquestração: monta todos os arquivos gerados em memória (determinístico —
// sem timestamps, sem aleatoriedade), depois escreve ou só compara,
// dependendo de `--check`.
// ---------------------------------------------------------------------------

async function buildGeneratedFiles(): Promise<Map<string, string>> {
	const events = buildEventDocs();
	const files = new Map<string, string>();

	for (const [relPath, content] of buildSchemaFiles(events)) {
		files.set(relPath, content);
	}

	files.set("openapi.json", `${JSON.stringify(buildOpenApiDocument(events), null, 2)}\n`);
	files.set("asyncapi.yaml", toYaml(buildAsyncApiDocument(events), { lineWidth: 0 }));

	const realtimeEventsTs = await buildRealtimeEventsTs(events);
	files.set("realtime-events.ts", realtimeEventsTs);

	files.set("index.html", buildIndexHtml());
	files.set("http.html", buildHttpHtml());
	files.set("events.html", buildEventsHtml(events));

	return files;
}

function listExistingSchemaFiles(): string[] {
	try {
		return readdirSync(SCHEMAS_DIR).filter(name => name.endsWith(".schema.json"));
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------------------
// docs/api/vendor/ — os bundles JÁ COMPILADOS que @scalar/api-reference e
// @asyncapi/web-component publicam no próprio pacote npm (o mesmo artefato
// que uma CDN serviria), copiados de `node_modules` em vez de buscados por
// URL. Fica de fora do `files: Map` acima de propósito: não é derivado do
// registry, então não faz sentido comparar byte a byte no `--check` — só
// precisa existir e estar atualizado com a versão instalada. Não é
// commitado (`.gitignore`); reconstruído a cada `docs:generate`.
// ---------------------------------------------------------------------------

function vendorAssets(): void {
	try {
		cpSync(
			path.join(SERVER_NODE_MODULES, "@scalar/api-reference/dist/browser"),
			path.join(VENDOR_DIR, "scalar/browser"),
			{ recursive: true, force: true },
		);
		cpSync(
			path.join(SERVER_NODE_MODULES, "@asyncapi/web-component/lib"),
			path.join(VENDOR_DIR, "asyncapi/lib"),
			{ recursive: true, force: true },
		);
		mkdirSync(path.join(VENDOR_DIR, "asyncapi"), { recursive: true });
		cpSync(
			path.join(SERVER_NODE_MODULES, "@asyncapi/react-component/styles/default.min.css"),
			path.join(VENDOR_DIR, "asyncapi/default.min.css"),
			{ force: true },
		);
	} catch (error) {
		throw new Error(
			"falha ao vendorizar docs/api/vendor/ a partir de node_modules — rode \"pnpm install\" "
				+ `na raiz do repo primeiro (causa original: ${error instanceof Error ? error.message : String(error)})`,
			{ cause: error },
		);
	}
}

async function main(): Promise<void> {
	vendorAssets();

	const check = process.argv.includes("--check");
	const files = await buildGeneratedFiles();
	const realtimeEventsTs = files.get("realtime-events.ts");
	if (realtimeEventsTs === undefined) throw new Error("invariant: realtime-events.ts not generated");

	if (check) {
		const problems: string[] = [];

		for (const [relPath, content] of files) {
			const diskPath = path.join(DOCS_DIR, relPath);
			let existing: string;

			try {
				existing = readFileSync(diskPath, "utf8");
			} catch {
				problems.push(`faltando: docs/api/${relPath}`);

				continue;
			}

			if (existing !== content) {
				problems.push(`desatualizado: docs/api/${relPath}`);
			}
		}

		const expectedSchemaFiles = new Set(
			[...files.keys()].filter(p => p.startsWith("schemas/")).map(p => p.slice("schemas/".length)),
		);
		for (const existingSchema of listExistingSchemaFiles()) {
			if (!expectedSchemaFiles.has(existingSchema)) {
				problems.push(`sobrando (evento removido?): docs/api/schemas/${existingSchema}`);
			}
		}

		let playgroundCopy: string;

		try {
			playgroundCopy = readFileSync(PLAYGROUND_GENERATED_FILE, "utf8");
		} catch {
			problems.push("faltando: apps/playground/src/realtime/generated/realtime-events.ts");
			playgroundCopy = "";
		}

		if (playgroundCopy !== realtimeEventsTs && playgroundCopy !== "") {
			problems.push("desatualizado: apps/playground/src/realtime/generated/realtime-events.ts (diverge de docs/api/realtime-events.ts)");
		}

		if (problems.length > 0) {
			process.stderr.write("docs:check falhou — rode `pnpm docs:generate` e commite o resultado:\n");
			for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
			process.exit(1);
		}

		process.stdout.write("docs:check ok — docs/api está em sincronia com o registry (vendor/ também atualizado).\n");

		return;
	}

	mkdirSync(SCHEMAS_DIR, { recursive: true });

	for (const existingSchema of listExistingSchemaFiles()) {
		const relPath = `schemas/${existingSchema}`;
		if (!files.has(relPath)) rmSync(path.join(DOCS_DIR, relPath));
	}

	for (const [relPath, content] of files) {
		const diskPath = path.join(DOCS_DIR, relPath);
		mkdirSync(path.dirname(diskPath), { recursive: true });
		writeFileSync(diskPath, content);
	}

	mkdirSync(path.dirname(PLAYGROUND_GENERATED_FILE), { recursive: true });
	writeFileSync(PLAYGROUND_GENERATED_FILE, realtimeEventsTs);

	process.stdout.write(
		`docs/api gerado (${files.size} arquivos + vendor/) a partir de ${buildEventDocs().length} evento(s) registrado(s).\n`,
	);
}

await main();
