import { SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REALTIME_CHANNEL, SUBSCRIBE_EVENT, UNSUBSCRIBE_EVENT } from "../src/contracts/index.js";
import type { EventPublisher } from "../src/core/publisher.js";
import { computeSignature } from "../src/http/hmac.js";
import { createHttpServer } from "../src/http/server.js";
import type { Logger } from "../src/logger.js";
import { createGateway } from "../src/realtime/gateway.js";

/**
 * Sobe o pipeline real (HTTP de ingestão + gateway Socket.IO) numa porta
 * efêmera e conversa com ele através de um `socket.io-client` de verdade —
 * é a prova de que o adapter de entrada, o domínio e o adapter de saída
 * realmente se encaixam, não só cada peça isolada.
 */

const HMAC_SECRET = "integration-test-hmac-secret-value";
// Base64 (do jeito que o PHP compartilha o segredo em produção) — exercita o
// mesmo caminho de decodificação que `config.ts#decodeJwtSecret` usa, não
// só um texto puro tratado como bytes UTF-8.
const JWT_SECRET = Buffer.from("integration-test-jwt-secret-value").toString("base64url");
const jwtKey = Buffer.from(JWT_SECRET, "base64");

const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
const DOCS_DIR = fileURLToPath(new URL("../../../docs/api", import.meta.url));

async function signToken(claims: { sub: string; tenantId: string }): Promise<string> {
	return new SignJWT({ tenantId: claims.tenantId })
		.setProtectedHeader({ alg: "HS256" })
		.setSubject(claims.sub)
		.setIssuedAt()
		.setExpirationTime("10m")
		.sign(jwtKey);
}

interface TestServer {
	port: number;
	close: () => Promise<void>;
}

async function startTestServer(): Promise<TestServer> {
	const publisherBox: { current?: EventPublisher } = {};
	const publisherProxy: EventPublisher = {
		publish: (rooms, event) => publisherBox.current?.publish(rooms, event),
	};

	const httpServer = createHttpServer({
		publisher: publisherProxy,
		logger: silentLogger,
		hmacSecret: HMAC_SECRET,
		timestampToleranceSeconds: 300,
		maxBodyBytes: 1_048_576,
		docsDir: DOCS_DIR,
	});

	const gateway = await createGateway({
		httpServer,
		jwtKey,
		corsOrigins: ["http://localhost:5173"],
		logger: silentLogger,
	});
	publisherBox.current = gateway.publisher;

	await new Promise<void>(resolve => httpServer.listen(0, resolve));
	const address = httpServer.address() as AddressInfo;

	return {
		port: address.port,
		close: () =>
			new Promise<void>((resolve, reject) => {
				gateway.io.close();
				httpServer.close(err => (err ? reject(err) : resolve()));
			}),
	};
}

function connectClient(port: number, token: string): Promise<ClientSocket> {
	return new Promise((resolve, reject) => {
		const socket = ioClient(`http://localhost:${port}`, {
			auth: (cb: (data: { token: string }) => void) => cb({ token }),
			transports: ["websocket"],
			reconnection: false,
		});
		socket.once("connect", () => resolve(socket));
		socket.once("connect_error", reject);
	});
}

function waitForEvent(socket: ClientSocket, timeoutMs = 1500): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timeout waiting for realtime event")), timeoutMs);
		socket.once(REALTIME_CHANNEL, (event: Record<string, unknown>) => {
			clearTimeout(timer);
			resolve(event);
		});
	});
}

function expectNoEvent(socket: ClientSocket, timeoutMs = 400): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, timeoutMs);
		socket.once(REALTIME_CHANNEL, () => {
			clearTimeout(timer);
			reject(new Error("received an unexpected realtime event"));
		});
	});
}

function baseEnvelope(overrides: Record<string, unknown> = {}) {
	return {
		id: randomUUID(),
		type: "order.updated",
		v: 1,
		occurredAt: new Date().toISOString(),
		audience: { tenantId: "7" },
		payload: { orderId: 123 },
		...overrides,
	};
}

async function postEmit(port: number, body: unknown, options: { validSignature?: boolean } = {}): Promise<Response> {
	const rawBody = JSON.stringify(body);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const signature = options.validSignature === false
		? `sha256=${"0".repeat(64)}`
		: computeSignature(HMAC_SECRET, timestamp, rawBody);

	return fetch(`http://localhost:${port}/internal/emit`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Timestamp": timestamp,
			"X-Signature": signature,
		},
		body: rawBody,
	});
}

describe("realtime pipeline (integration)", () => {
	let server: TestServer;
	const clients: ClientSocket[] = [];

	beforeEach(async () => {
		server = await startTestServer();
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) {
			client.close();
		}
		await server.close();
	});

	it("delivers a signed event to an authenticated client of the target audience", async () => {
		const token = await signToken({ sub: "12", tenantId: "7" });
		const client = await connectClient(server.port, token);
		clients.push(client);

		const eventPromise = waitForEvent(client);
		const response = await postEmit(server.port, baseEnvelope({ audience: { tenantId: "7", userIds: ["12"] } }));

		expect(response.status).toBe(202);
		const received = await eventPromise;
		expect(received).toMatchObject({ type: "order.updated", payload: { orderId: 123 } });
		expect(received).not.toHaveProperty("audience");
	});

	it("does not deliver the event to a client from a different tenant", async () => {
		const tokenTenant7 = await signToken({ sub: "12", tenantId: "7" });
		const tokenTenant9 = await signToken({ sub: "99", tenantId: "9" });
		const clientA = await connectClient(server.port, tokenTenant7);
		const clientB = await connectClient(server.port, tokenTenant9);
		clients.push(clientA, clientB);

		const eventPromise = waitForEvent(clientA);
		const noEventPromise = expectNoEvent(clientB);

		await postEmit(server.port, baseEnvelope({ audience: { tenantId: "7", userIds: ["12"] } }));

		await expect(eventPromise).resolves.toBeDefined();
		await expect(noEventPromise).resolves.toBeUndefined();
	});

	it("rejects an incorrectly signed request with 401 and delivers nothing", async () => {
		const token = await signToken({ sub: "12", tenantId: "7" });
		const client = await connectClient(server.port, token);
		clients.push(client);

		const noEventPromise = expectNoEvent(client);
		const response = await postEmit(server.port, baseEnvelope(), { validSignature: false });

		expect(response.status).toBe(401);
		await expect(noEventPromise).resolves.toBeUndefined();
	});

	it("rejects an unknown event type with 422", async () => {
		const response = await postEmit(server.port, baseEnvelope({ type: "unknown.event" }));
		expect(response.status).toBe(422);
		const body = (await response.json()) as { errors: Array<{ kind: string }> };
		expect(body.errors[0]?.kind).toBe("unknown_type");
	});

	it("delivers entity-room events only while subscribed", async () => {
		const token = await signToken({ sub: "12", tenantId: "7" });
		const client = await connectClient(server.port, token);
		clients.push(client);

		await new Promise<void>((resolve, reject) => {
			client.emit(SUBSCRIBE_EVENT, { entityType: "order", entityId: 123 }, (ack: { ok: boolean }) =>
				ack.ok ? resolve() : reject(new Error("subscribe ack failed")),
			);
		});

		const firstEventPromise = waitForEvent(client);
		await postEmit(server.port, baseEnvelope({ audience: { tenantId: "7", entity: { type: "order", id: 123 } } }));
		await expect(firstEventPromise).resolves.toMatchObject({ type: "order.updated" });

		await new Promise<void>((resolve, reject) => {
			client.emit(UNSUBSCRIBE_EVENT, { entityType: "order", entityId: 123 }, (ack: { ok: boolean }) =>
				ack.ok ? resolve() : reject(new Error("unsubscribe ack failed")),
			);
		});

		const noEventPromise = expectNoEvent(client);
		await postEmit(
			server.port,
			baseEnvelope({
				id: randomUUID(),
				audience: { tenantId: "7", entity: { type: "order", id: 123 } },
			}),
		);
		await expect(noEventPromise).resolves.toBeUndefined();
	});
});

describe("/docs (API docs gerados por pnpm docs:generate)", () => {
	let server: TestServer;

	beforeEach(async () => {
		server = await startTestServer();
	});

	afterEach(async () => {
		await server.close();
	});

	it("serves index.html at /docs and /docs/", async () => {
		const bare = await fetch(`http://localhost:${server.port}/docs`);
		expect(bare.status).toBe(200);
		expect(bare.headers.get("content-type")).toMatch(/text\/html/);

		const slash = await fetch(`http://localhost:${server.port}/docs/`);
		expect(slash.status).toBe(200);
	});

	it("splits OpenAPI and AsyncAPI into their own pages, index.html linking to both", async () => {
		const index = await fetch(`http://localhost:${server.port}/docs`);
		const indexBody = await index.text();
		expect(indexBody).toContain("/docs/http");
		expect(indexBody).toContain("/docs/events");
		// The shared shell's <style> block mentions `#scalar-container` in a
		// CSS selector on every page (harmless), so assert on the actual
		// elements instead of the bare string.
		expect(indexBody).not.toContain("id=\"scalar-container\"");
		expect(indexBody).not.toContain("<asyncapi-component");

		for (const path of ["/docs/http", "/docs/http.html"]) {
			const response = await fetch(`http://localhost:${server.port}${path}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toMatch(/text\/html/);
			expect(await response.text()).toContain("id=\"scalar-container\"");
		}

		const events = await fetch(`http://localhost:${server.port}/docs/events`);
		expect(events.status).toBe(200);
		expect(events.headers.get("content-type")).toMatch(/text\/html/);
		const eventsBody = await events.text();
		expect(eventsBody).toContain("schemaUrl=\"/docs/asyncapi.yaml\"");
		expect(eventsBody).toContain("order.updated");
	});

	it("404s on an unknown extensionless path under /docs", async () => {
		const response = await fetch(`http://localhost:${server.port}/docs/does-not-exist`);
		expect(response.status).toBe(404);
	});

	it("serves the generated openapi.json, describing /internal/emit", async () => {
		const response = await fetch(`http://localhost:${server.port}/docs/openapi.json`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toMatch(/application\/json/);
		const body = (await response.json()) as { paths: Record<string, unknown> };
		expect(body.paths).toHaveProperty("/internal/emit");
	});

	it("serves the generated asyncapi.yaml and realtime-events.ts", async () => {
		const asyncapi = await fetch(`http://localhost:${server.port}/docs/asyncapi.yaml`);
		expect(asyncapi.status).toBe(200);
		expect(await asyncapi.text()).toContain("asyncapi:");

		const types = await fetch(`http://localhost:${server.port}/docs/realtime-events.ts`);
		expect(types.status).toBe(200);
		expect(await types.text()).toContain("export const REALTIME_CHANNEL");
	});

	it("404s on a path escaping docsDir", async () => {
		const response = await fetch(`http://localhost:${server.port}/docs/../../.env`);
		expect(response.status).toBe(404);
	});

	it("404s on an unknown file under /docs", async () => {
		const response = await fetch(`http://localhost:${server.port}/docs/does-not-exist.json`);
		expect(response.status).toBe(404);
	});

	it("serves the vendorized Scalar and AsyncAPI bundles (no CDN)", async () => {
		// docs/api/vendor/ é gitignored e reconstruído por
		// generate-api-docs.mts#vendorAssets a cada `docs:check`/`docs:generate`
		// — por isso `pnpm verify` roda `docs:check` antes de `pnpm test`.
		const scalar = await fetch(`http://localhost:${server.port}/docs/vendor/scalar/browser/standalone.esm.js`);
		expect(scalar.status).toBe(200);
		expect(scalar.headers.get("content-type")).toMatch(/javascript/);
		expect(await scalar.text()).toContain("createApiReference");

		const asyncapi = await fetch(`http://localhost:${server.port}/docs/vendor/asyncapi/lib/asyncapi-web-component.js`);
		expect(asyncapi.status).toBe(200);
		expect(asyncapi.headers.get("content-type")).toMatch(/javascript/);

		const css = await fetch(`http://localhost:${server.port}/docs/vendor/asyncapi/default.min.css`);
		expect(css.status).toBe(200);
		expect(css.headers.get("content-type")).toMatch(/text\/css/);
	});
});
