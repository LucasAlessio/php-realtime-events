import { describe, expect, it, vi } from "vitest";
import type { EventPublisher } from "../core/publisher.js";
import type { Logger } from "../logger.js";
import { computeSignature } from "./hmac.js";
import { ingest, type IngestDeps, type IngestError, type IngestResult } from "./ingest.js";

const HMAC_SECRET = "ingest-test-hmac-secret-value";

function makeDeps(): IngestDeps & { publish: ReturnType<typeof vi.fn> } {
	const publish = vi.fn(() => Promise.resolve());
	const publisher: EventPublisher = { publish };
	const logger: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

	return { publisher, logger, hmacSecret: HMAC_SECRET, timestampToleranceSeconds: 300, publish };
}

function signed(body: unknown): { rawBody: string; timestamp: string; signature: string } {
	const rawBody = typeof body === "string" ? body : JSON.stringify(body);
	const timestamp = String(Math.floor(Date.now() / 1000));

	return { rawBody, timestamp, signature: computeSignature(HMAC_SECRET, timestamp, rawBody) };
}

function envelope(overrides: Record<string, unknown> = {}) {
	return {
		id: "550e8400-e29b-41d4-a716-446655440000",
		type: "order.updated",
		v: 1,
		occurredAt: "2026-08-12T21:49:00Z",
		audience: { tenantId: "7" },
		payload: { orderId: 123 },
		...overrides,
	};
}

function errorsOf(result: IngestResult): IngestError[] {
	return (result.body as { errors: IngestError[] }).errors;
}

describe("ingest", () => {
	it("rejects an invalid signature with 401 and publishes nothing", () => {
		const deps = makeDeps();
		const input = { ...signed(envelope()), signature: `sha256=${"0".repeat(64)}` };

		const result = ingest(input, deps);
		result.dispatch();

		expect(result.status).toBe(401);
		expect(result.body).toEqual({ error: "invalid_signature", reason: "invalid_signature" });
		expect(deps.publish).not.toHaveBeenCalled();
	});

	it("rejects a signed body that is not JSON with 400 invalid_json and logs it", () => {
		const warn = vi.fn();
		const deps = { ...makeDeps(), logger: { info: vi.fn(), warn, error: vi.fn() } };

		const result = ingest(signed("{not json"), deps);

		expect(result.status).toBe(400);
		expect(result.body).toEqual({ error: "invalid_json" });
		expect(warn).toHaveBeenCalledWith("ingest json rejected");
	});

	it("rejects an empty batch with 422 empty_batch and publishes nothing", () => {
		const deps = makeDeps();

		const result = ingest(signed({ events: [] }), deps);
		result.dispatch();

		expect(result.status).toBe(422);
		expect(result.body).toEqual({ error: "empty_batch" });
		expect(deps.publish).not.toHaveBeenCalled();
	});

	it("omits a non-string type from the per-index error", () => {
		const result = ingest(signed(envelope({ type: 42 })), makeDeps());

		expect(result.status).toBe(422);
		const [error] = errorsOf(result);
		expect(error).toBeDefined();
		expect(error).not.toHaveProperty("type");
	});

	it("rejects an unknown event type with 422 and a per-index error", () => {
		const deps = makeDeps();

		const result = ingest(signed(envelope({ type: "unknown.event" })), deps);
		result.dispatch();

		expect(result.status).toBe(422);
		const [error, ...rest] = errorsOf(result);
		expect(rest).toEqual([]);
		expect(error).toMatchObject({ index: 0, type: "unknown.event", kind: "unknown_type" });
		expect(error?.message).toMatch(/^Unknown event type "unknown\.event"\. Known types: .*order\.updated/);
		expect(deps.publish).not.toHaveBeenCalled();
	});

	it("rejects an invalid payload with 422 and a per-index error", () => {
		const result = ingest(signed(envelope({ payload: {} })), makeDeps());

		expect(result.status).toBe(422);
		const [error, ...rest] = errorsOf(result);
		expect(rest).toEqual([]);
		expect(error).toMatchObject({ index: 0, type: "order.updated", kind: "invalid_payload" });
		expect(error?.message).toMatch(/^Invalid payload for event type "order\.updated": /);
	});

	it("rejects the whole batch with 422 when one envelope is invalid, publishing none", () => {
		const deps = makeDeps();
		const batch = { events: [envelope(), envelope({ type: "unknown.event" }), envelope()] };

		const result = ingest(signed(batch), deps);
		result.dispatch();

		expect(result.status).toBe(422);
		expect(result.body).toEqual({
			errors: [expect.objectContaining({ index: 1, type: "unknown.event", kind: "unknown_type" })],
		});
		expect(deps.publish).not.toHaveBeenCalled();
	});

	it("accepts a single envelope with 202 and publishes it only when dispatch() runs", () => {
		const deps = makeDeps();

		const result = ingest(signed(envelope({ audience: { tenantId: "7", userIds: ["12"] } })), deps);

		expect(result.status).toBe(202);
		expect(result.body).toEqual({ accepted: 1 });
		expect(deps.publish).not.toHaveBeenCalled();

		result.dispatch();

		expect(deps.publish).toHaveBeenCalledTimes(1);
		expect(deps.publish).toHaveBeenCalledWith(
			["tenant:7:user:12"],
			expect.objectContaining({ type: "order.updated", payload: { orderId: 123 } }),
		);
	});

	it("accepts a batch with 202 and publishes every envelope on dispatch()", () => {
		const deps = makeDeps();
		const batch = { events: [envelope({ payload: { orderId: 1 } }), envelope({ payload: { orderId: 2 } })] };

		const result = ingest(signed(batch), deps);

		expect(result.status).toBe(202);
		expect(result.body).toEqual({ accepted: 2 });
		expect(deps.publish).not.toHaveBeenCalled();

		result.dispatch();

		expect(deps.publish).toHaveBeenCalledTimes(2);
		expect(deps.publish).toHaveBeenNthCalledWith(1, ["tenant:7"], expect.objectContaining({ payload: { orderId: 1 } }));
		expect(deps.publish).toHaveBeenNthCalledWith(2, ["tenant:7"], expect.objectContaining({ payload: { orderId: 2 } }));
	});

	it("publishes only once when dispatch() is called twice", () => {
		const deps = makeDeps();

		const result = ingest(signed(envelope()), deps);
		result.dispatch();
		result.dispatch();

		expect(deps.publish).toHaveBeenCalledTimes(1);
	});
});
