import type { EnvelopeBase, ParseEnvelopeError } from "@realtime-events/contracts";
import { registry } from "@realtime-events/contracts";
import { dispatchEvent, type DispatchEventDeps } from "../core/dispatch-event.js";
import type { EventPublisher } from "../core/publisher.js";
import type { Logger } from "../logger.js";
import { verifySignature } from "./hmac.js";

export interface IngestInput {
	rawBody: string;
	timestamp?: string;
	signature?: string;
}

export interface IngestDeps {
	publisher: EventPublisher;
	logger: Logger;
	hmacSecret: string;
	timestampToleranceSeconds: number;
}

export interface IngestError {
	index: number;
	type?: string;
	kind: ParseEnvelopeError["kind"];
	message: string;
}

export interface IngestResult {
	status: number;
	body: unknown;
	dispatch: () => void;
}

const noop = (): void => {};

function describeError(error: ParseEnvelopeError): string {
	switch (error.kind) {
		case "unknown_type":
			return `Unknown event type "${error.type}". Known types: ${error.knownTypes.join(", ") || "(none registered)"}`;
		case "invalid_payload":
			return `Invalid payload for event type "${error.type}": ${error.issues.map(i => i.message).join("; ")}`;
		case "invalid_envelope":
			return `Malformed envelope: ${error.issues.map(i => i.message).join("; ")}`;
	}
}

/**
 * Publica um envelope aceito. Best-effort: uma falha é logada, não
 * propagada. A publicação começa de forma síncrona, antes do primeiro `await`.
 */
async function dispatchOne(envelope: EnvelopeBase, dispatchDeps: DispatchEventDeps, logger: Logger): Promise<void> {
	try {
		await dispatchEvent(envelope, dispatchDeps);
	} catch (error) {
		logger.error("failed to dispatch event", {
			id: envelope.id,
			type: envelope.type,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Regras do webhook de ingestão, sem `node:http`: verifica o HMAC sobre o
 * corpo cru, faz o parse do JSON, aceita um envelope único ou um batch
 * (`{ events: [] }`) e valida cada envelope no registry. Um batch vazio é
 * rejeitado com 422 `empty_batch`. A validação é tudo-ou-nada: um envelope
 * inválido rejeita o batch inteiro com 422 e a lista de erros por índice.
 *
 * Nunca publica sozinho. Num 202, `dispatch()` publica os envelopes aceitos
 * (best-effort: uma falha é logada, não propagada); numa rejeição, não faz
 * nada. O adapter chama `dispatch()` depois de responder. `dispatch()` é
 * idempotente: só a primeira chamada publica.
 */
export function ingest(input: IngestInput, deps: IngestDeps): IngestResult {
	const signatureResult = verifySignature({
		secret: deps.hmacSecret,
		rawBody: input.rawBody,
		timestampHeader: input.timestamp,
		signatureHeader: input.signature,
		toleranceSeconds: deps.timestampToleranceSeconds,
	});

	if (!signatureResult.ok) {
		deps.logger.warn("ingest signature rejected", { reason: signatureResult.reason });

		return { status: 401, body: { error: "invalid_signature", reason: signatureResult.reason }, dispatch: noop };
	}

	let parsedBody: unknown;

	try {
		parsedBody = JSON.parse(input.rawBody);
	} catch {
		deps.logger.warn("ingest json rejected");

		return { status: 400, body: { error: "invalid_json" }, dispatch: noop };
	}

	const isBatch = typeof parsedBody === "object"
		&& parsedBody !== null
		&& Array.isArray((parsedBody as Record<string, unknown>).events);

	const candidates: unknown[] = isBatch
		? ((parsedBody as Record<string, unknown>).events as unknown[])
		: [parsedBody];

	if (candidates.length === 0) {
		deps.logger.warn("ingest empty batch rejected");

		return { status: 422, body: { error: "empty_batch" }, dispatch: noop };
	}

	const errors: IngestError[] = [];
	const accepted: EnvelopeBase[] = [];

	candidates.forEach((candidate, index) => {
		const result = registry.parseEnvelope(candidate);

		if (!result.ok) {
			const type = typeof candidate === "object" && candidate !== null
				? (candidate as Record<string, unknown>).type
				: undefined;

			errors.push({
				index,
				...(typeof type === "string" ? { type } : {}),
				kind: result.error.kind,
				message: describeError(result.error),
			});

			return;
		}
		accepted.push(result.envelope);
	});

	if (errors.length > 0) {
		deps.logger.warn("ingest validation rejected", { errors });

		return { status: 422, body: { errors }, dispatch: noop };
	}

	let dispatched = false;

	return {
		status: 202,
		body: { accepted: accepted.length },
		dispatch: () => {
			if (dispatched) {
				return;
			}
			dispatched = true;

			const dispatchDeps = { publisher: deps.publisher, logger: deps.logger };

			for (const envelope of accepted) {
				void dispatchOne(envelope, dispatchDeps, deps.logger);
			}
		},
	};
}
