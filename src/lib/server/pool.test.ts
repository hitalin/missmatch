import { describe, expect, it, vi } from "vitest";
import type { Member } from "$lib/people";
import { fofWeight } from "$lib/people-pool";
import { keyFromSecret } from "./crypto";
import type { PeopleDeps } from "./members";
import { ensurePool, FOF_STEP, POOL_TTL_SECONDS } from "./pool";

const now = Date.UTC(2026, 10, 27, 12);
function memKv() {
	const store = new Map<string, string>();
	const ttl = new Map<string, number | undefined>();
	return {
		store,
		ttl,
		get: async (k: string) => store.get(k) ?? null,
		put: async (k: string, v: string, o?: { expirationTtl?: number }) => {
			store.set(k, v);
			ttl.set(k, o?.expirationTtl);
		},
		delete: async (k: string) => {
			store.delete(k);
		},
		list: async ({ prefix }: { prefix: string }) => ({
			keys: [...store.keys()]
				.filter((k) => k.startsWith(prefix))
				.map((name) => ({ name })),
			list_complete: true,
		}),
	};
}
const me: Member = {
	version: 1,
	host: "x",
	userId: "me",
	username: "me",
	name: "me",
	acct: "me@x",
	joinedAt: now,
	chips: [],
	profileOnly: false,
	followingPublic: true,
	noteIds: [],
	estimate: null,
	warning: null,
	hidden: null,
};
const viewer = { member: me, token: "tok" };
const user = (
	id: string,
	username: string,
	host: string | null,
	over: Record<string, unknown> = {},
) => ({
	id,
	username,
	host,
	followersCount: 10,
	followingCount: 20,
	updatedAt: new Date(now).toISOString(),
	isBot: false,
	isLocked: false,
	...over,
});

// 閲覧者 me@x のサーバー x。Explore に 2 人、フォロワー 1 人、反応 1 人、フォロー先 3 人（1 人は非公開）
function api() {
	return vi.fn(
		async (
			host: string,
			endpoint: string,
			body: Record<string, unknown>,
			token?: string,
		) => {
			if (host !== "x" || token !== "tok")
				throw new Error(`unexpected ${host} ${token}`);
			if (endpoint === "users") {
				if (body.offset) return [];
				return body.sort === "+follower"
					? [user("pop", "pop", null, { followersCount: 5000 })]
					: [user("act", "act", "y"), user("me", "me", null)];
			}
			if (endpoint === "pinned-users") return [user("pin", "pin", null)];
			if (endpoint === "users/followers")
				return body.untilId
					? []
					: [{ id: "f1", follower: user("fan", "fan", "y") }];
			if (endpoint === "i/notifications")
				return body.untilId
					? []
					: [
							{
								id: "n1",
								type: "reaction",
								user: { id: "re", username: "Re", host: "z" },
							},
							{
								id: "n2",
								type: "renote",
								user: { id: "re", username: "Re", host: "z" },
							},
							{
								id: "n3",
								type: "reaction",
								user: {
									id: "shy",
									username: "shy",
									host: "z",
									isExplorable: false,
								},
							},
						];
			if (endpoint === "users/following") {
				if (body.untilId) return [];
				if (body.userId === "me")
					return [
						{
							id: "g1",
							followee: user("fr1", "fr1", null, { followingCount: 2 }),
						},
						{
							id: "g2",
							followee: user("fr2", "fr2", "y", { followingCount: 2000 }),
						},
						{ id: "g3", followee: user("hid", "hid", "y") },
					];
				if (body.userId === "fr1")
					return [
						{ id: "h1", followee: user("act", "act", "y") },
						{ id: "h2", followee: user("deep", "deep", "w") },
					];
				if (body.userId === "fr2")
					return [{ id: "h3", followee: user("deep", "deep", "w") }];
				throw Object.assign(new Error("forbidden"), { status: 403 });
			}
			throw new Error(`unexpected ${endpoint}`);
		},
	);
}
async function deps(over: Partial<PeopleDeps> = {}): Promise<PeopleDeps> {
	return {
		kv: memKv(),
		api: api(),
		runner: vi.fn(),
		servers: [],
		tokenKey: await keyFromSecret("k"),
		now: () => now,
		...over,
	};
}

describe("ensurePool", () => {
	it("本人のサーバーから Explore・フォロワー・反応・フォロー先を集め、2 ホップを歩き、1 日置く", async () => {
		const d = await deps();
		const pool = await ensurePool(d, viewer);
		const accts = Object.keys(pool.entries).sort();
		expect(accts).toEqual([
			"act@y",
			"deep@w",
			"fan@y",
			"pin@x",
			"pop@x",
			"re@z",
		]);
		expect(pool.entries["act@y"]).toMatchObject({ explore: true, fofCount: 1 });
		expect(pool.entries["act@y"].fof).toBeCloseTo(fofWeight(2));
		expect(pool.entries["deep@w"].fofCount).toBe(2);
		expect(pool.entries["deep@w"].fof).toBeCloseTo(
			fofWeight(2) + fofWeight(2000),
		);
		expect(pool.entries["fan@y"].followsYou).toBe(true);
		expect(pool.entries["re@z"].reacted).toBe(2);
		expect(pool.entries["pop@x"]).toMatchObject({
			explore: true,
			followersCount: 5000,
		});
		expect(pool.entries["me@x"]).toBeUndefined(); // 自分は入れない
		expect(pool.friends.map((f) => f.id)).toEqual(["fr1", "fr2", "hid"]);
		expect(pool.cursor).toBe(3); // 非公開の友達は飛ばして進む
		const kv = d.kv as ReturnType<typeof memKv>;
		expect(kv.ttl.get("pool:v1:x:me")).toBe(POOL_TTL_SECONDS);
		// 2 回目は池を読むだけで、Misskey へは行かない
		const calls = (d.api as ReturnType<typeof api>).mock.calls.length;
		await ensurePool(d, viewer);
		expect((d.api as ReturnType<typeof api>).mock.calls.length).toBe(calls);
	});
	it("2 ホップは 1 回に FOF_STEP 人ずつ。defer があれば応答の後に歩く", async () => {
		const deferred: Promise<unknown>[] = [];
		const friends = Array.from({ length: FOF_STEP + 5 }, (_, i) => ({
			id: `g${i}`,
			followee: user(`fr${i}`, `fr${i}`, null, { followingCount: 10 }),
		}));
		const a = vi.fn(
			async (_h: string, endpoint: string, body: Record<string, unknown>) => {
				if (endpoint === "users/following") {
					if (body.untilId) return [];
					if (body.userId === "me") return friends;
					return [{ id: "h", followee: user("deep", "deep", "w") }];
				}
				return [];
			},
		);
		const d = await deps({ api: a, defer: (p) => deferred.push(p) });
		const first = await ensurePool(d, viewer);
		expect(first.cursor).toBe(0); // 池はまず Explore などだけで返し、2 ホップは後ろで
		expect(deferred).toHaveLength(1);
		await Promise.all(deferred);
		const second = await ensurePool(d, viewer);
		expect(second.cursor).toBe(FOF_STEP);
		expect(second.entries["deep@w"].fofCount).toBe(FOF_STEP);
		expect(deferred).toHaveLength(2);
		await Promise.all(deferred);
		const third = await ensurePool(d, viewer);
		expect(third.cursor).toBe(FOF_STEP + 5);
		expect(deferred).toHaveLength(2); // 歩き終えたら何もしない
	});
	it("どの経路が落ちても他の経路の分は返す", async () => {
		const a = vi.fn(async (_h: string, endpoint: string) => {
			if (endpoint === "users") throw new Error("no users endpoint");
			if (endpoint === "pinned-users") return [user("pin", "pin", null)];
			return [];
		});
		const d = await deps({ api: a });
		const pool = await ensurePool(d, viewer);
		expect(Object.keys(pool.entries)).toEqual(["pin@x"]);
	});
});
