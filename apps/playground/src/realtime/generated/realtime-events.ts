// AUTO-GERADO por apps/server/scripts/generate-api-docs.mts — não editar
// à mão. Regenere com `pnpm docs:generate`; `pnpm docs:check` falha se este
// arquivo (ou a cópia em apps/playground/src/realtime/generated/) divergir
// do registry. Sem dependências: nenhum import, nada para instalar — copie
// para o seu projeto. Veja /docs para a documentação completa (OpenAPI para
// `POST /internal/emit`, AsyncAPI para a superfície Socket.IO).

/** Único canal Socket.IO usado para toda notificação; o `type` no envelope
 * discrimina o evento. */
export const REALTIME_CHANNEL = "realtime:event";

/** Cliente -> servidor: pede para entrar na sala de uma entidade específica. */
export const SUBSCRIBE_EVENT = "realtime:subscribe";

/** Cliente -> servidor: sai da sala de uma entidade específica. */
export const UNSUBSCRIBE_EVENT = "realtime:unsubscribe";

export interface SubscribePayload {
	entityType: string;
	entityId: string | number;
}

/** O que trafega em `realtime:event`. `audience` nunca chega aqui — o
 * servidor remove antes de publicar. */
export interface ClientEvent<Type extends string = string, Payload = unknown> {
	id: string;
	type: Type;
	v: number;
	occurredAt: string;
	payload: Payload;
}

// --- Payloads, um por tipo de evento registrado --------------------------

export interface OrderUpdatedPayload {
	orderId: string | number;
	status?: string;
}

// --- União discriminada de todos os eventos conhecidos ---------------------

export type RealtimeEvent =
	| ClientEvent<"order.updated", OrderUpdatedPayload>;
