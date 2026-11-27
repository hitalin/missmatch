import { describe, expect, it, vi } from "vitest";
import type { Member } from "$lib/people";
import { keyFromSecret } from "./crypto";
import {
	buildDeck,
	type Card,
	cardFor,
	followAcct,
	matchesFor,
	relationsFor,
	report,
	unfollowAcct,
	warmPeopleIntents,
} from "./deck";
import type { PeopleDeps } from "./members";

const now = Date.UTC(2026, 9, 28, 12);
const day = 24 * 60 * 60 * 1000;
function memKv() {
	const store = new Map<string, string>();
	return {
		store,
		get: async (k: string) => store.get(k) ?? null,
		put: async (k: string, v: string) => {
			store.set(k, v);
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
const genre = Object.fromEntries(
	[
		"general",
		"diary",
		"illust",
		"writing",
		"music",
		"making",
		"tech",
		"game",
		"anime",
		"fandom",
		"vr",
		"food",
		"animal",
		"vent",
		"niche",
	].map((g) => [g, 0]),
) as Member["estimate"] extends infer E
	? E extends { genre: infer G }
		? G
		: never
	: never;
const member = (
	username: string,
	host: string,
	over: Partial<Member> = {},
): Member => ({
	version: 1,
	host,
	userId: `id-${username}`,
	username,
	name: username,
	acct: `${username}@${host}`,
	joinedAt: now - 10 * day,
	chips: [],
	profileOnly: false,
	followingPublic: true,
	noteIds: ["n1", "n2"],
	estimate: {
		genre,
		replyRatio: 0,
		notesPerDay: 1,
		sampleCount: 10,
		hash: "h",
		at: now,
	},
	warning: null,
	hidden: null,
	...over,
});
// 閲覧者 me@x のサーバー x に、相手を username+host で解決すると id が `x:<acct>` になる世界
function api(
	opts: { followed?: string[]; followers?: string[]; blocked?: string[] } = {},
) {
	return vi.fn(
		async (host: string, endpoint: string, body: Record<string, unknown>) => {
			if (endpoint === "users/show" && body.username)
				return { id: `x:${body.username}@${body.host ?? host}` };
			if (endpoint === "users/show" && Array.isArray(body.userIds)) {
				return (body.userIds as string[]).map((id) => {
					const acct = id.slice(2);
					return {
						id,
						username: acct.split("@")[0],
						host: acct.split("@")[1],
						name: `Name of ${acct.split("@")[0]}`,
						// silent* は bio も固定ノートも無い人（Clef に読ませる材料が無い）。novel* は bio に小説の語
						description: acct.startsWith("silent")
							? ""
							: acct.startsWith("novel")
								? "小説を書いて暮らしています"
								: `bio of ${acct.split("@")[0]}`,
						fields: [],
						roles: acct.startsWith("novel") ? [{ name: "文芸部" }] : [],
						pinnedNotes: acct.startsWith("silent") ? [] : [{ text: "pinned" }],
						isLocked: acct.startsWith("locked"),
						isFollowing: false,
						isFollowed: (opts.followed ?? []).includes(acct),
						hasPendingFollowRequestFromYou: false,
						isBlocking: false,
						isBlocked: (opts.blocked ?? []).includes(acct),
						isMuted: false,
					};
				});
			}
			if (endpoint === "users/followers") {
				if (body.untilId) return [];
				return (opts.followers ?? []).map((acct, i) => ({
					id: `f${i}`,
					follower: { username: acct.split("@")[0], host: acct.split("@")[1] },
				}));
			}
			if (endpoint === "following/create") {
				if ((opts.blocked ?? []).some((a) => `x:${a}` === body.userId))
					throw Object.assign(new Error("BLOCKED"), {
						status: 400,
						code: "BLOCKED",
					});
				return {};
			}
			if (
				endpoint === "following/delete" ||
				endpoint === "following/requests/cancel"
			)
				return {};
			if (
				endpoint === "users" ||
				endpoint === "pinned-users" ||
				endpoint === "users/notes" ||
				endpoint === "users/following"
			)
				return [];
			if (endpoint === "notes/show")
				return {
					id: body.noteId,
					text: `本文 ${body.noteId}`,
					createdAt: new Date(now).toISOString(),
					reactions: { "👍": 2 },
				};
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
async function seed(d: PeopleDeps, members: Member[]) {
	for (const m of members) {
		await d.kv.put(`member:v1:${m.host}:${m.userId}`, JSON.stringify(m));
		if (m.followingPublic)
			await d.kv.put(
				`following:v1:${m.host}:${m.userId}`,
				JSON.stringify([`p@q`, `${m.username}only@q`]),
			);
	}
}
const me = member("me", "x");
const viewer = { member: me, token: "tok" };

describe("buildDeck", () => {
	it("相手を本人のサーバーで解決し、関係と bio を 1 往復で取り、並べて配給分だけ返す", async () => {
		const d = await deps({ api: api({ followed: ["fan@y"] }) });
		await seed(d, [
			me,
			member("fan", "y"),
			member("a", "y"),
			member("b", "z"),
			member("hid", "z", { hidden: { kind: "report", noteIds: [], at: now } }),
		]);
		const deck = await buildDeck(d, viewer, new Set());
		expect(deck.cards.map((c) => c.acct)).toEqual(["fan@y", "a@y", "b@z"]); // フォローしてくれている人が先頭
		expect(deck.cards[0].badges).toEqual({
			followsYou: true,
			common: 1,
			sameHost: false,
			fof: 0,
			reacted: false,
			recommended: false,
		});
		expect(deck.cards[0].description).toBe("bio of fan");
		expect(deck.count).toBe(4);
		// 解決した id はキャッシュされ、2 回目は username+host の往復が無い
		const calls = (d.api as ReturnType<typeof api>).mock.calls.filter(
			([, ep, b]) => ep === "users/show" && b.username,
		).length;
		await buildDeck(d, viewer, new Set());
		expect(
			(d.api as ReturnType<typeof api>).mock.calls.filter(
				([, ep, b]) => ep === "users/show" && b.username,
			).length,
		).toBe(calls);
	});
	it("言葉があれば、まず言葉を希望に読み（1 回・キャッシュ）、全員を希望で採点してから上位だけ噛み合いを聞く", async () => {
		const runner = vi.fn(
			async (input: { questions: Record<string, unknown> }) => {
				const keys = Object.keys(input.questions);
				if (keys.includes("want.writing"))
					return {
						answers: {
							"want.writing": { type: "noul", noul: 0.9 },
							style: {
								type: "choice",
								choice: "talk",
								probabilities: {},
								confidence: 1,
							},
							refuse: { type: "noul", noul: 0.05 },
						},
					};
				return {
					answers: Object.fromEntries(
						keys
							.filter((k) => k.startsWith("fit."))
							.map((k) => [
								k,
								{
									type: "noul",
									noul:
										k === "fit.nov@y" ? 0.9 : k === "fit.novel@z" ? 0.8 : 0.2,
								},
							]),
					),
				};
			},
		);
		const d = await deps({ runner: runner as never });
		const est = (g: Partial<Record<string, number>>) => ({
			genre: { ...genre, ...g } as typeof genre,
			replyRatio: 0.5,
			notesPerDay: 2,
			sampleCount: 10,
			hash: "h",
			at: now,
		});
		await seed(d, [
			me,
			member("cook", "y", { estimate: est({ food: 0.9 }) }),
			member("nov", "y", { estimate: est({ writing: 0.9 }) }),
		]);
		// 池の人も母集団。bio と固定ノートを Clef に読ませ、噛み合う人だけ出す（材料の無い silent は読ませず、噛み合わない g は出さない）。
		// 言葉の手がかり（小説）が bio にある novel は、Clef に読ませる候補の中で手がかりの無い g より前
		await d.kv.put(
			"pool:v1:x:id-me",
			JSON.stringify({
				version: 1,
				builtAt: now,
				friends: [],
				cursor: 0,
				reactionsDone: true,
				entries: {
					"g@z": { id: "x:g@z", username: "g", host: "z", fof: 0, fofCount: 0 },
					"novel@z": {
						id: "x:novel@z",
						username: "novel",
						host: "z",
						fof: 0,
						fofCount: 0,
					},
					"silent@z": {
						id: "x:silent@z",
						username: "silent",
						host: "z",
						fof: 0,
						fofCount: 0,
					},
				},
			}),
		);
		const deck = await buildDeck(d, viewer, new Set(), [
			"深夜に小説の話をしたい",
		]);
		expect(deck.refused).toBe(false);
		expect(deck.cards.map((c) => c.acct)).toEqual([
			"nov@y",
			"novel@z",
			"cook@y",
		]);
		const read = (
			runner.mock.calls[1][0] as unknown as {
				state: { people: { acct: string; roles?: string[] }[] };
			}
		).state.people;
		expect(read.map((p) => p.acct).sort()).toEqual([
			"cook@y",
			"g@z",
			"nov@y",
			"novel@z",
		]);
		expect(read.findIndex((p) => p.acct === "novel@z")).toBeLessThan(
			read.findIndex((p) => p.acct === "g@z"),
		);
		expect(read.find((p) => p.acct === "novel@z")?.roles).toEqual(["文芸部"]);
		expect(runner).toHaveBeenCalledTimes(2); // 希望 1 回 + 噛み合い 1 バッチ
		// 同じ言葉なら希望の読み取りは使い回す
		await buildDeck(d, viewer, new Set(), ["深夜に小説の話をしたい"]);
		expect(runner).toHaveBeenCalledTimes(2);
		// スワイプで候補が入れ替わっても、読んだ人の噛み合いは 1 人ずつ使い回す（Clef を呼ばない）
		const after = await buildDeck(d, viewer, new Set(["nov@y"]), [
			"深夜に小説の話をしたい",
		]);
		expect(after.cards.map((c) => c.acct)).toEqual(["novel@z", "cook@y"]);
		expect(runner).toHaveBeenCalledTimes(2);
		// 新しい候補が入ったときは、その人だけ読む
		await seed(d, [member("fresh", "y", { estimate: est({ writing: 0.5 }) })]);
		await buildDeck(d, viewer, new Set(["nov@y"]), ["深夜に小説の話をしたい"]);
		expect(runner).toHaveBeenCalledTimes(3);
		const lastPeople = (
			runner.mock.calls[2][0] as unknown as {
				state: { people: { acct: string }[] };
			}
		).state.people.map((p) => p.acct);
		expect(lastPeople).toEqual(["fresh@y"]);
	});
	it("例文の希望の読み取りを温める。読んであるものは飛ばす", async () => {
		const runner = vi.fn(async () => ({
			answers: { refuse: { type: "noul", noul: 0.1 } },
		}));
		const d = await deps({ runner: runner as never });
		const first = await warmPeopleIntents(d);
		expect(first.warmed).toBeGreaterThan(0);
		expect(first.skipped).toBe(0);
		const second = await warmPeopleIntents(d);
		expect(second).toEqual({ warmed: 0, skipped: first.warmed });
		expect(runner).toHaveBeenCalledTimes(first.warmed);
	});
	it("言葉が恋愛・容姿などを軸にしていれば、噛み合いを聞かずに断る", async () => {
		const runner = vi.fn(async () => ({
			answers: { refuse: { type: "noul", noul: 0.9 } },
		}));
		const d = await deps({ runner: runner as never });
		await seed(d, [me, member("a", "y")]);
		const deck = await buildDeck(d, viewer, new Set(), ["年下の彼女がほしい"]);
		expect(deck).toEqual({ cards: [], count: 2, refused: true });
		expect(runner).toHaveBeenCalledTimes(1);
	});
	it("いいねした人たち（3 人以上）に話題が近い人を先に出す（スワイプ学習）", async () => {
		const d = await deps();
		const est = (g: Partial<Record<string, number>>) => ({
			genre: { ...genre, ...g } as typeof genre,
			replyRatio: 0,
			notesPerDay: 1,
			sampleCount: 10,
			hash: "h",
			at: now,
		});
		await seed(d, [
			me,
			member("code", "y", { estimate: est({ tech: 0.9 }) }),
			member("cook", "y", { estimate: est({ food: 0.9 }) }),
			member("l1", "z", { estimate: est({ food: 0.8 }) }),
			member("l2", "z", { estimate: est({ food: 0.8 }) }),
			member("l3", "z", { estimate: est({ food: 0.8 }) }),
		]);
		const liked = ["l1@z", "l2@z", "l3@z"];
		const deck = await buildDeck(d, viewer, new Set(liked), [], { liked });
		expect(deck.cards.map((c) => c.acct)).toEqual(["cook@y", "code@y"]);
	});
	it("探す側の条件をデッキに効かせ、カードには本人が隠していない帯だけ付ける", async () => {
		const d = await deps();
		const year = 365 * day;
		await seed(d, [
			me,
			member("locked1", "y", { isCat: true, accountCreatedAt: now - 5 * year }),
			member("a", "y", {
				accountCreatedAt: now - 5 * year,
				hiddenTraits: ["monologue", "veteran"],
			}),
			member("b", "x"),
		]);
		const all = await buildDeck(d, viewer, new Set());
		expect(all.cards.map((c) => c.acct).sort()).toEqual([
			"a@y",
			"b@x",
			"locked1@y",
		]);
		expect(all.cards.find((c) => c.acct === "locked1@y")?.traits).toEqual([
			"monologue",
			"cat",
			"veteran",
		]);
		expect(all.cards.find((c) => c.acct === "a@y")?.traits).toEqual([]);
		const filtered = await buildDeck(d, viewer, new Set(), [], {
			filters: {
				hosts: "other",
				activeDays: null,
				locked: false,
				bots: true,
				priority: "recommended",
			},
		});
		expect(filtered.cards.map((c) => c.acct)).toEqual(["a@y"]);
	});
	it("本人のサーバーが知る人（池）が参加者に混ざる。参加者は少し前に、周りの信号はそれより強く効く", async () => {
		const d = await deps({ api: api({ followed: ["fan@y"] }) });
		await seed(d, [me, member("a", "y")]);
		const entry = (acct: string, over: Record<string, unknown> = {}) => {
			const [username, host] = acct.split("@");
			return { id: `x:${acct}`, username, host, fof: 0, fofCount: 0, ...over };
		};
		await d.kv.put(
			"pool:v1:x:id-me",
			JSON.stringify({
				version: 1,
				builtAt: now,
				friends: [],
				cursor: 0,
				reactionsDone: true,
				entries: {
					"fan@y": entry("fan@y", { followsYou: true }),
					"fof@z": entry("fof@z", { fof: 1, fofCount: 3 }),
					"rec@z": entry("rec@z", { explore: true }),
					"a@y": entry("a@y", { explore: true }), // 参加者と重なる人は参加者として出す
					"me@x": entry("me@x"),
					"bot@z": entry("bot@z", { isBot: true, explore: true }),
				},
			}),
		);
		const deck = await buildDeck(d, viewer, new Set(["rec@z"]));
		// あなたをフォロー（1.5）と友達 3 人がフォロー（1.5）は同じ重さで先頭、参加者（0.6）、bot
		expect(
			deck.cards
				.slice(0, 2)
				.map((c) => c.acct)
				.sort(),
		).toEqual(["fan@y", "fof@z"]);
		expect(deck.cards.slice(2).map((c) => c.acct)).toEqual(["a@y", "bot@z"]);
		const fof = deck.cards.find((c) => c.acct === "fof@z") as Card;
		expect(fof.participant).toBe(false);
		expect(fof.name).toBe("Name of fof");
		expect(fof.badges).toMatchObject({ fof: 3, recommended: false });
		expect(fof.profileOnly).toBe(true);
		expect(fof.noteIds).toEqual([]);
		expect(deck.cards.find((c) => c.acct === "fan@y")?.badges.followsYou).toBe(
			true,
		);
		expect(deck.cards[2]).toMatchObject({
			participant: true,
			badges: { recommended: true },
		});
		expect(deck.count).toBe(2);
		const noBots = await buildDeck(d, viewer, new Set(["rec@z"]), [], {
			filters: {
				hosts: "any",
				activeDays: null,
				locked: true,
				bots: false,
				priority: "recommended",
			},
		});
		expect(noBots.cards.map((c) => c.acct).sort()).toEqual([
			"a@y",
			"fan@y",
			"fof@z",
		]);
	});
	it("いいね・よくないね済みと、ブロック関係は出さない", async () => {
		const d = await deps({ api: api({ blocked: ["b@z"] }) });
		await seed(d, [me, member("a", "y"), member("b", "z"), member("c", "z")]);
		const deck = await buildDeck(d, viewer, new Set(["a@y"]));
		expect(deck.cards.map((c) => c.acct)).toEqual(["c@z"]);
	});
});

describe("followAcct / unfollowAcct", () => {
	it("フォローし、同じ相手は 24 時間に 1 回。1 分以内なら取り消せる", async () => {
		const d = await deps();
		await seed(d, [me, member("a", "y")]);
		expect(await followAcct(d, viewer, "a@y")).toEqual({
			ok: true,
			pending: false,
		});
		expect(await followAcct(d, viewer, "a@y")).toEqual({
			ok: false,
			reason: "cooldown",
		});
		expect(await unfollowAcct(d, viewer, "a@y")).toEqual({ ok: true });
		expect(
			await unfollowAcct(
				{ ...d, now: () => now + 2 * 60 * 1000 },
				viewer,
				"a@y",
			),
		).toEqual({
			ok: false,
			reason: "too-late",
		});
	});
	it("鍵アカはリクエストになり、取り消しは requests/cancel", async () => {
		const d = await deps();
		await seed(d, [me, member("locked", "y")]);
		expect(await followAcct(d, viewer, "locked@y")).toEqual({
			ok: true,
			pending: true,
		});
		await unfollowAcct(d, viewer, "locked@y");
		expect(
			(d.api as ReturnType<typeof api>).mock.calls.some(
				([, ep]) => ep === "following/requests/cancel",
			),
		).toBe(true);
	});
	it("非参加者（池から来た人）もフォローできる", async () => {
		const d = await deps();
		await seed(d, [me]);
		expect(await followAcct(d, viewer, "guest@y")).toEqual({
			ok: true,
			pending: false,
		});
	});
	it("相手にブロックされていれば blocked", async () => {
		const d = await deps({ api: api({ blocked: ["b@z"] }) });
		await seed(d, [me, member("b", "z")]);
		expect(await followAcct(d, viewer, "b@z")).toEqual({
			ok: false,
			reason: "blocked",
		});
	});
	it("1 時間に 30 回まで", async () => {
		const d = await deps();
		const others = Array.from({ length: 31 }, (_, i) => member(`u${i}`, "y"));
		await seed(d, [me, ...others]);
		for (let i = 0; i < 30; i++)
			expect((await followAcct(d, viewer, `u${i}@y`)).ok).toBe(true);
		expect(await followAcct(d, viewer, "u30@y")).toEqual({
			ok: false,
			reason: "rate",
		});
	});
});

describe("matchesFor / relationsFor", () => {
	it("マッチ = 参加者 ∩ 自分のフォロー ∩ 自分のフォロワー", async () => {
		const d = await deps({ api: api({ followers: ["a@y", "c@z"] }) });
		await seed(d, [
			member("me", "x"),
			member("a", "y"),
			member("b", "z"),
			member("c", "z"),
		]);
		await d.kv.put("following:v1:x:id-me", JSON.stringify(["a@y", "b@z"]));
		const m = await matchesFor(d, viewer, []);
		expect(m.map((x) => x.acct)).toEqual(["a@y"]);
	});
	it("マッチには、いいねした非参加者（ブラウザから送る acct）も入る。名前は閲覧者のサーバーから", async () => {
		const d = await deps({ api: api({ followers: ["a@y", "g@z"] }) });
		await seed(d, [member("me", "x"), member("a", "y")]);
		await d.kv.put(
			"following:v1:x:id-me",
			JSON.stringify(["a@y", "g@z", "h@z"]),
		);
		const m = await matchesFor(d, viewer, ["g@z", "h@z", "a@y"]);
		expect(m.map((x) => x.acct)).toEqual(["a@y", "g@z"]);
		expect(m[1]).toMatchObject({
			host: "z",
			username: "g",
			name: "Name of g",
			chips: [],
		});
	});
	it("いいね一覧の詳細: 1 人分のカードと関係を閲覧者のサーバーから取る。非参加者と非表示は null", async () => {
		const d = await deps({ api: api({ followed: ["a@y"] }) });
		await seed(d, [
			me,
			member("a", "y"),
			member("h", "z", { hidden: { kind: "report", noteIds: [], at: now } }),
		]);
		const r = await cardFor(d, viewer, "a@y");
		expect(r?.card.description).toBe("bio of a");
		expect(r?.card.badges.followsYou).toBe(true);
		expect(r?.relation.isFollowed).toBe(true);
		expect(r?.card.participant).toBe(true);
		// 非参加者でも閲覧者のサーバーで解決できればカードになる（プロフィールだけ）。非表示の参加者は出さない
		const g = await cardFor(d, viewer, "nobody@y");
		expect(g?.card).toMatchObject({
			participant: false,
			name: "Name of nobody",
			profileOnly: true,
			noteIds: [],
		});
		expect(await cardFor(d, viewer, "h@z")).toBeNull();
	});
	it("いいね一覧の状態", async () => {
		const d = await deps({ api: api({ followed: ["a@y"] }) });
		await seed(d, [me, member("a", "y"), member("b", "z")]);
		const r = await relationsFor(d, viewer, ["a@y", "b@z"]);
		expect(r["a@y"].isFollowed).toBe(true);
		expect(r["b@z"].isFollowed).toBe(false);
	});
});

describe("report", () => {
	it("別ホストの 2 人の通報で非表示、1 人なら保留。1 人 1 日 10 件まで", async () => {
		const d = await deps();
		const r1 = member("r1", "x", { joinedAt: now - 1 * day });
		const r2 = member("r2", "y", { joinedAt: now - 1 * day });
		const target = member("t", "z");
		await seed(d, [r1, r2, target]);
		expect(await report(d, r1, "t@z", "ads")).toEqual({
			ok: true,
			hidden: false,
		});
		expect(await report(d, r1, "t@z", "ads")).toEqual({
			ok: false,
			reason: "duplicate",
		});
		expect(await report(d, r2, "t@z", "ads")).toEqual({
			ok: true,
			hidden: true,
		});
		const t = JSON.parse(
			(d.kv as ReturnType<typeof memKv>).store.get("member:v1:z:id-t") ?? "{}",
		) as Member;
		expect(t.hidden?.kind).toBe("report");
	});
	it("参加 7 日以上の通報者なら 1 人で非表示", async () => {
		const d = await deps();
		const old = member("old", "x", { joinedAt: now - 8 * day });
		const target = member("t", "z");
		await seed(d, [old, target]);
		expect(await report(d, old, "t@z", "seeking")).toEqual({
			ok: true,
			hidden: true,
		});
	});
});
