import type { OutgoingHttpHeaders, ServerResponse } from "node:http";

export function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	headers: OutgoingHttpHeaders = {},
): void {
	const json = JSON.stringify(body);
	res.writeHead(status, { ...headers, "Content-Type": "application/json; charset=utf-8" });
	res.end(json);
}
