import { useEffect, useRef } from "react";
import type { ClientEvent } from "./generated/realtime-events.js";
import { useRealtimeContext } from "./RealtimeProvider.js";

/**
 * Assina notificações de um `type` específico do catálogo. Para tipagem
 * forte do payload, informe o parâmetro de tipo com o schema inferido de
 * `./generated/realtime-events.js` (gerado a partir do registry — veja
 * `apps/server/scripts/generate-api-docs.mts` e `/docs`):
 *
 *   useRealtimeEvent<OrderUpdatedPayload>("order.updated", (event) => { ... });
 *
 * O handler não precisa ser memoizado pelo chamador — internamente sempre
 * chamamos a versão mais recente, então só re-assina quando `type` muda.
 */
export function useRealtimeEvent<Payload = unknown>(
	type: string,
	handler: (event: ClientEvent<string, Payload>) => void,
): void {
	const { dispatcher } = useRealtimeContext();
	const handlerRef = useRef(handler);
	handlerRef.current = handler;

	useEffect(() => {
		return dispatcher.on(type, event => {
			handlerRef.current(event as ClientEvent<string, Payload>);
		});
	}, [dispatcher, type]);
}
