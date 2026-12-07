import type { IncomingMessage, ServerResponse } from "node:http";
import { ingest, type IngestDeps } from "./ingest.js";
import { sendJson } from "./send-json.js";

export interface IngestRouteDeps extends IngestDeps {
	maxBodyBytes: number;
}

export class BodyTooLargeError extends Error {}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];

		req.on("data", (chunk: Buffer) => {
			size += chunk.length;

			if (size > maxBytes) {
				reject(new BodyTooLargeError());
				req.destroy();

				return;
			}

			chunks.push(chunk);
		});

		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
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
			sendJson(res, 413, { error: "payload_too_large" });

			return;
		}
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
