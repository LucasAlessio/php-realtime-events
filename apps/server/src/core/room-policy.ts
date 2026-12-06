import type { Audience } from "@realtime-events/contracts";

/** A entidade de negócio de uma sala: o mesmo formato de `Audience.entity`. */
type EntityRef = NonNullable<Audience["entity"]>;

/** A identidade autenticada de uma conexão: o tenant e o usuário, lidos
 * dos claims do token. */
export interface Identity {
	tenantId: string;
	userId: string;
}

function tenantRoom(tenantId: string | number): string {
	return `tenant:${tenantId}`;
}

function userRoom(tenantId: string | number, userId: string | number): string {
	return `tenant:${tenantId}:user:${userId}`;
}

function entityRoom(tenantId: string | number, entityType: string, entityId: string | number): string {
	return `tenant:${tenantId}:${entityType}:${entityId}`;
}

/**
 * Traduz a audiência semântica (o que o PHP sabe: tenant, usuários,
 * entidade de negócio) para o conjunto de salas do Socket.IO que devem
 * receber o evento. A nomenclatura de sala é um detalhe interno do servidor
 * e nunca cruza a fronteira com o PHP — só a `Audience` cruza.
 *
 * Regras (mutuamente combináveis, exceto a última):
 *  - `userIds` presente e não vazio → uma sala por usuário.
 *  - `entity` presente → soma a sala da entidade, para quem assinou aquele
 *    recurso especificamente (ex.: "estou vendo o pedido 123").
 *  - Se NENHUM dos dois foi informado → cai para a sala do tenant inteiro
 *    (broadcast). Ou seja, `entity` sozinho NARROWS a entrega para quem
 *    assinou aquela entidade — não soma o broadcast do tenant inteiro.
 */
export function roomsForAudience(audience: Audience): string[] {
	const rooms = new Set<string>();
	const hasUserIds = Boolean(audience.userIds && audience.userIds.length > 0);
	const hasEntity = Boolean(audience.entity);

	if (hasUserIds) {
		for (const userId of audience.userIds ?? []) {
			rooms.add(userRoom(audience.tenantId, userId));
		}
	}

	if (audience.entity) {
		rooms.add(entityRoom(audience.tenantId, audience.entity.type, audience.entity.id));
	}

	if (!hasUserIds && !hasEntity) {
		rooms.add(tenantRoom(audience.tenantId));
	}

	return [...rooms];
}

/** Salas em que uma conexão entra automaticamente: a do tenant e a do
 * próprio usuário. */
export function roomsOnConnect(identity: Identity): string[] {
	return [tenantRoom(identity.tenantId), userRoom(identity.tenantId, identity.userId)];
}

/**
 * Sala de entidade para um `realtime:subscribe` / `realtime:unsubscribe`.
 * O tenant vem SEMPRE da `identity` (o token) — o cliente escolhe a
 * entidade, nunca o tenant, então não existe caminho para assinar dados de
 * outro tenant.
 */
export function roomForSubscription(identity: Identity, entity: EntityRef): string {
	return entityRoom(identity.tenantId, entity.type, entity.id);
}
