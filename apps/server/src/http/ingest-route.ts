import type { IncomingMessage, ServerResponse } from "node:http";
import { ingest, type IngestDeps } from "./ingest.js";
import { sendJson } from "./send-json.js";

export interface IngestRouteDeps extends IngestDeps {
	maxBodyBytes: number;
}

export class BodyTooLargeError extends Error {}

/**
 * Teto do descarte depois do overflow. O servidor não guarda nenhum byte
 * acima de `maxBodyBytes`, mas continua a ler (e descartar) o resto do
 * corpo antes de responder o 413: se o socket fecha com bytes não lidos, o
 * kernel envia um RST e o cliente perde a resposta. O descarte para no
 * primeiro teto atingido (bytes ou tempo); depois dele, o 413 sai mesmo
 * assim e a conexão é encerrada (`Connection: close`). Acima do teto, o
 * cliente pode receber um RST em vez da resposta: o teto troca essa
 * garantia por um custo limitado de leitura.
 */
const DISCARD_MAX_BYTES = 16 * 1024 * 1024;
const DISCARD_MAX_MS = 5_000;

function declaredLength(req: IncomingMessage): number | undefined {
	const value = Number(req.headers["content-length"]);

	return Number.isFinite(value) ? value : undefined;
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0;
		let discarded = 0;
		let overflowed = false;
		let discardTimer: NodeJS.Timeout | undefined;
		const chunks: Buffer[] = [];

		const rejectTooLarge = () => {
			clearTimeout(discardTimer);
			req.pause();
			reject(new BodyTooLargeError());
		};

		const startDiscard = () => {
			overflowed = true;
			chunks.length = 0;
			discardTimer = setTimeout(rejectTooLarge, DISCARD_MAX_MS).unref();
		};

		const declared = declaredLength(req);

		if (declared !== undefined && declared > maxBytes) {
			startDiscard();
		}

		req.on("data", (chunk: Buffer) => {
			if (overflowed) {
				discarded += chunk.length;

				if (discarded > DISCARD_MAX_BYTES) {
					rejectTooLarge();
				}

				return;
			}

			size += chunk.length;

			if (size > maxBytes) {
				startDiscard();

				return;
			}

			chunks.push(chunk);
		});

		req.on("end", () => {
			if (overflowed) {
				rejectTooLarge();

				return;
			}
			resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", error => {
			clearTimeout(discardTimer);
			reject(error);
		});
	});
}

function header(req: IncomingMessage, name: string): string | undefined {
	const value = req.headers[name];

	return Array.isArray(value) ? value[0] : value;
}

/**
 * Adapter HTTP fino para `POST /internal/emit`. Lê o corpo cru (o HMAC
 * assina os bytes crus, não o objeto reserializado), entrega o corpo e os
 * headers de assinatura a `ingest` e escreve a resposta. Só chama
 * `dispatch()` depois de responder: o PHP não espera o fan-out do Socket.IO.
 */
export async function handleIngestRequest(
	req: IncomingMessage,
	res: ServerResponse,
	deps: IngestRouteDeps,
): Promise<void> {
	let rawBody: string;

	try {
		rawBody = await readRawBody(req, deps.maxBodyBytes);
	} catch (error) {
		if (error instanceof BodyTooLargeError) {
			deps.logger.warn("ingest body too large", { maxBodyBytes: deps.maxBodyBytes });
			sendJson(res, 413, { error: "payload_too_large" }, { Connection: "close" });

			return;
		}
		deps.logger.warn("ingest request malformed", {
			error: error instanceof Error ? error.message : String(error),
		});
		sendJson(res, 400, { error: "malformed_request" });

		return;
	}

	const timestamp = header(req, "x-timestamp");
	const signature = header(req, "x-signature");

	const result = ingest(
		{
			rawBody,
			...(timestamp !== undefined ? { timestamp } : {}),
			...(signature !== undefined ? { signature } : {}),
		},
		deps,
	);

	sendJson(res, result.status, result.body);
	result.dispatch();
}
