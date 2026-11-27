import { describe, expect, it } from "vitest";
import {
	fofSignal,
	fofWeight,
	guestMember,
	type PoolEntry,
	preRankPool,
	upsertEntry,
} from "./people-pool";

const now = Date.UTC(2026, 10, 27);
const day = 24 * 60 * 60 * 1000;
const entry = (acct: string, over: Partial<PoolEntry> = {}): PoolEntry => {
	const [username, host] = acct.split("@");
	return { id: `x:${acct}`, username, host, fof: 0, fofCount: 0, ...over };
};

describe("fofWeight / fofSignal", () => {
	it("フォロー先が多い友達ほど 1 人分の寄与が小さい（1 / log2(2 + n)）。不明は 100 人相当", () => {
		expect(fofWeight(2)).toBeCloseTo(0.5);
		expect(fofWeight(2000)).toBeLessThan(fofWeight(100));
		expect(fofWeight(undefined)).toBeCloseTo(fofWeight(100));
	});
	it("普通の友達 3 人で頭打ち", () => {
		expect(fofSignal(0)).toBe(0);
		expect(fofSignal(3 * fofWeight(100))).toBe(1);
		expect(fofSignal(fofWeight(100))).toBeGreaterThan(0.3);
	});
});

describe("upsertEntry", () => {
	it("同じ人が複数の経路で見つかったら 1 件にまとめ、出典と数を足し合わせる", () => {
		const entries: Record<string, PoolEntry> = {};
		const u = {
			id: "7",
			username: "Ann",
			host: null,
			followersCount: 10,
			followingCount: 20,
			updatedAt: new Date(now).toISOString(),
			isBot: false,
			isLocked: true,
		};
		upsertEntry(entries, u, "x", { explore: true });
		upsertEntry(entries, u, "x", { fof: fofWeight(50) });
		upsertEntry(entries, u, "x", { fof: fofWeight(10), reacted: 2 });
		expect(Object.keys(entries)).toEqual(["ann@x"]);
		const e = entries["ann@x"];
		expect(e.id).toBe("7");
		expect(e.host).toBe("x"); // host null = 閲覧者のサーバー
		expect(e.explore).toBe(true);
		expect(e.fofCount).toBe(2);
		expect(e.fof).toBeCloseTo(fofWeight(50) + fofWeight(10));
		expect(e.reacted).toBe(2);
		expect(e.updatedAt).toBe(now);
		expect(e.isLocked).toBe(true);
	});
	it("ユーザーの発見に載せない人（isExplorable が偽と分かる場合）は入れない", () => {
		const entries: Record<string, PoolEntry> = {};
		upsertEntry(
			entries,
			{ id: "1", username: "shy", host: "y", isExplorable: false },
			"x",
			{ fof: 1 },
		);
		expect(entries).toEqual({});
	});
});

describe("preRankPool", () => {
	it("保存した信号（あなたをフォロー・反応・友達のフォロー先・活動）で上位 n 人を選び、残りから無作為に m 人足す", () => {
		const entries = [
			entry("plain@y", { updatedAt: now - 60 * day }),
			entry("fan@y", { followsYou: true, updatedAt: now }),
			entry("fof@y", { fof: 3 * fofWeight(100), fofCount: 3, updatedAt: now }),
			entry("react@y", { reacted: 1, updatedAt: now }),
			entry("active@y", { updatedAt: now }),
			entry("old@y", { updatedAt: now - 40 * day }),
		];
		const picked = preRankPool(entries, "x", now, 3, 1, () => 0);
		expect(picked.slice(0, 3).map((e) => e.username)).toEqual([
			"fan",
			"fof",
			"react",
		]);
		expect(picked).toHaveLength(4);
		expect(["active", "plain", "old"]).toContain(picked[3].username);
	});
});

describe("guestMember", () => {
	it("非参加者を、並び順とカードがそのまま扱える Member の形にする（推定なし・代表ノートなし・新着でない）", () => {
		const m = guestMember(entry("ann@y", { isBot: true }));
		expect(m.acct).toBe("ann@y");
		expect(m.userId).toBe("x:ann@y");
		expect(m.estimate).toBeNull();
		expect(m.noteIds).toEqual([]);
		expect(m.profileOnly).toBe(true);
		expect(m.chips).toEqual([]);
		expect(m.joinedAt).toBe(0);
		expect(m.isBot).toBe(true);
		expect(m.followingPublic).toBe(false);
	});
});
