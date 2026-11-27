import { describe, expect, it, vi } from "vitest";
import type { Member } from "$lib/people";
import { fofWeight } from "$lib/people-pool";
import { keyFromSecret } from "./crypto";
import type { PeopleDeps } from "./members";
import { ensurePool, FOF_STEP, POOL_TTL_SECONDS, REACTION_NOTES } from "./pool";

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

// 閲覧者 me@x のサーバー x。Explore に 2 人、フォロワー 1 人、反応 1 人（2 ノートに）、フォロー先 3 人（1 人は非公開）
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
			if (endpoint === "users/notes")
				return [
					{ id: "n1", visibility: "public", reactions: { "👍": 2 } },
					{ id: "n2", visibility: "public", reactions: { "👍": 1 } },
					{ id: "n3", visibility: "home", reactions: { "👍": 9 } }, // 公開でないノートは読まない
					{ id: "n4", visibility: "public", reactions: {} },
				];
			if (endpoint === "notes/reactions") {
				if (body.noteId === "n1")
					return [
						{ user: { id: "re", username: "Re", host: "z" } },
						{ user: { id: "me", username: "me", host: null } },
					];
				if (body.noteId === "n2")
					return [
						{ user: { id: "re", username: "Re", host: "z" } },
						{
							user: {
								id: "shy",
								username: "shy",
								host: "z",
								isExplorable: false,
							},
						},
					];
				throw new Error(`unexpected note ${body.noteId}`);
			}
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
	it("本人のサーバーから Explore・フォロワー・フォロー先を集め、反応した人を数え、2 ホップを歩き、1 日置く", async () => {
		const d = await deps();
		await ensurePool(d, viewer); // 土台 + 反応
		const pool = await ensurePool(d, viewer); // 2 ホップ
		expect(pool.reactionsDone).toBe(true);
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
		expect(pool.entries["shy@z"]).toBeUndefined();
		expect(pool.entries["pop@x"]).toMatchObject({
			explore: true,
			followersCount: 5000,
		});
		expect(pool.entries["me@x"]).toBeUndefined(); // 自分は入れない
		expect(pool.friends.map((f) => f.id)).toEqual(["fr1", "fr2", "hid"]);
		expect(pool.cursor).toBe(3); // 非公開の友達は飛ばして進む（全員でなければ）
		const kv = d.kv as ReturnType<typeof memKv>;
		expect(kv.ttl.get("pool:v1:x:me")).toBe(POOL_TTL_SECONDS);
		// 2 回目は池を読むだけで、Misskey へは行かない
		const calls = (d.api as ReturnType<typeof api>).mock.calls.length;
		await ensurePool(d, viewer);
		expect((d.api as ReturnType<typeof api>).mock.calls.length).toBe(calls);
	});
	it("歩みは 1 回に 1 歩（反応 → 2 ホップ FOF_STEP 人ずつ）。defer があれば応答の後に歩く", async () => {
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
				if (endpoint === "users/notes")
					return Array.from({ length: REACTION_NOTES + 5 }, (_, i) => ({
						id: `n${i}`,
						visibility: "public",
						reactions: { "👍": i + 1 },
					}));
				if (endpoint === "notes/reactions")
					return [{ user: user("re", "re", "z") }];
				return [];
			},
		);
		const d = await deps({ api: a, defer: (p) => deferred.push(p) });
		const first = await ensurePool(d, viewer);
		expect(first.cursor).toBe(0); // 池はまず土台だけで返し、歩みは後ろで
		expect(first.reactionsDone).toBe(false);
		expect(deferred).toHaveLength(1);
		await Promise.all(deferred);
		const second = await ensurePool(d, viewer);
		expect(second.reactionsDone).toBe(true);
		expect(second.entries["re@z"].reacted).toBe(REACTION_NOTES); // 反応の多い 20 件だけ読む
		expect(second.cursor).toBe(0);
		await Promise.all(deferred);
		const third = await ensurePool(d, viewer);
		expect(third.cursor).toBe(FOF_STEP);
		expect(third.entries["deep@w"].fofCount).toBe(FOF_STEP);
		await Promise.all(deferred);
		const fourth = await ensurePool(d, viewer);
		expect(fourth.cursor).toBe(FOF_STEP + 5);
		expect(deferred).toHaveLength(3); // 歩き終えたら何もしない
	});
	it("友達全員の users/following が FORBIDDEN なら（フォロー一覧の既定が非公開のサーバー）、残りの 2 ホップは歩かない", async () => {
		const friends = Array.from({ length: 50 }, (_, i) => ({
			id: `g${i}`,
			followee: user(`fr${i}`, `fr${i}`, null),
		}));
		const a = vi.fn(
			async (_h: string, endpoint: string, body: Record<string, unknown>) => {
				if (endpoint === "users/following") {
					if (body.untilId) return [];
					if (body.userId === "me") return friends;
					throw Object.assign(new Error("forbidden"), {
						status: 400,
						code: "FORBIDDEN",
					});
				}
				return [];
			},
		);
		const d = await deps({ api: a });
		await ensurePool(d, viewer); // 土台 + 反応
		const pool = await ensurePool(d, viewer); // 2 ホップ 1 歩目で全員拒まれる
		expect(pool.cursor).toBe(50);
		const walked = a.mock.calls.filter(
			([, ep, b]) => ep === "users/following" && b.userId !== "me",
		).length;
		expect(walked).toBe(FOF_STEP);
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
