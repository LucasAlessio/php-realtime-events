import { describe, expect, it } from "vitest";
import { roomForSubscription, roomsForAudience, roomsOnConnect } from "./room-policy.js";

describe("roomsForAudience", () => {
	it("resolves to the tenant room when no userIds are given", () => {
		expect(roomsForAudience({ tenantId: 7 })).toEqual(["tenant:7"]);
	});

	it("resolves to one room per userId when userIds are given", () => {
		expect(roomsForAudience({ tenantId: 7, userIds: [12, 13] })).toEqual(["tenant:7:user:12", "tenant:7:user:13"]);
	});

	it("ignores an empty userIds array and falls back to the tenant room", () => {
		expect(roomsForAudience({ tenantId: 7, userIds: [] })).toEqual(["tenant:7"]);
	});

	it("narrows to only the entity room when entity is given without userIds", () => {
		expect(roomsForAudience({ tenantId: 7, entity: { type: "order", id: 123 } })).toEqual(["tenant:7:order:123"]);
	});

	it("adds the entity room alongside per-user rooms", () => {
		expect(roomsForAudience({ tenantId: 7, userIds: [12], entity: { type: "order", id: 123 } })).toEqual([
			"tenant:7:user:12",
			"tenant:7:order:123",
		]);
	});

	it("always scopes rooms by tenant, never producing a global room", () => {
		const rooms = roomsForAudience({
			tenantId: "acme",
			userIds: [1],
			entity: { type: "x", id: 1 },
		});
		for (const room of rooms) {
			expect(room.startsWith("tenant:acme")).toBe(true);
		}
	});
});

describe("roomsOnConnect", () => {
	it("joins the tenant room and the user's own room", () => {
		expect(roomsOnConnect({ tenantId: "acme", userId: "42" })).toEqual(["tenant:acme", "tenant:acme:user:42"]);
	});
});

describe("roomForSubscription", () => {
	it("builds the entity room scoped to the identity's tenant", () => {
		expect(roomForSubscription({ tenantId: "acme", userId: "42" }, { type: "order", id: 123 })).toBe(
			"tenant:acme:order:123",
		);
	});

	it("produces the same room roomsForAudience targets for that entity", () => {
		const room = roomForSubscription({ tenantId: "7", userId: "42" }, { type: "order", id: 123 });
		expect(roomsForAudience({ tenantId: 7, entity: { type: "order", id: 123 } })).toEqual([room]);
	});

	it("never lets the entity pick another tenant", () => {
		const room = roomForSubscription({ tenantId: "acme", userId: "42" }, { type: "tenant:evil:order", id: 1 });
		expect(room).toBe("tenant:acme:tenant:evil:order:1");
	});
});
