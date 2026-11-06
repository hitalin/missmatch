import { describe, expect, it } from "vitest";
import {
	eligibleNotes,
	joinEligibility,
	type MisskeyNote,
	nightRatio,
	normalizeAcct,
	notesPerDay,
	postingStyle,
	replyRatio,
	representativeNoteIds,
	serverCap,
	traitsOf,
} from "./people";

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 9, 28);
const note = (over: Partial<MisskeyNote> = {}): MisskeyNote => ({
	id: "n1",
	createdAt: new Date(now - day).toISOString(),
	text: "きょうはジャズを聴きながらカレーを煮込んでいる。スパイスの配合をまた変えた",
	cw: null,
	visibility: "public",
	localOnly: false,
	renoteId: null,
	renote: null,
	replyId: null,
	fileIds: [],
	reactions: {},
	...over,
});

describe("eligibleNotes", () => {
	it("公開・CW なし・連合あり・8 字以上の本文だけを残し、本文は整形する", () => {
		const out = eligibleNotes([
			note({
				id: "ok",
				text: "https://example.com/x きょうはジャズを聴きながらカレーを煮込んでいる @someone",
			}),
			note({ id: "home", visibility: "home" }),
			note({ id: "cw", cw: "体調" }),
			note({ id: "local", localOnly: true }),
			note({ id: "short", text: "ねむい" }),
			note({ id: "files", text: null, fileIds: ["f1"] }),
		]);
		expect(out.map((n) => n.id)).toEqual(["ok"]);
		expect(out[0].text).toBe("きょうはジャズを聴きながらカレーを煮込んでいる");
	});
	it("純リノートは外し、引用リノートは本人の本文だけ使う", () => {
		const out = eligibleNotes([
			note({
				id: "pure",
				text: null,
				renoteId: "r1",
				renote: { text: "他人の本文がここにある長い文章です" },
			}),
			note({
				id: "quote",
				text: "この話、自分も先週まったく同じことを考えていた",
				renoteId: "r2",
				renote: { text: "他人の本文" },
			}),
		]);
		expect(out.map((n) => n.id)).toEqual(["quote"]);
		expect(out[0].text).not.toContain("他人の本文");
	});
});

describe("nightRatio", () => {
	it("日本時間 0〜5 時台に投稿した割合", () => {
		const at = (iso: string) => ({
			id: iso,
			text: "x",
			createdAt: Date.parse(iso),
			isReply: false,
			reactions: 0,
		});
		expect(nightRatio([])).toBe(0);
		expect(
			nightRatio([
				at("2026-10-28T16:30:00Z"), // 01:30 JST
				at("2026-10-28T20:00:00Z"), // 05:00 JST
				at("2026-10-28T21:00:00Z"), // 06:00 JST
				at("2026-10-28T03:00:00Z"), // 12:00 JST
			]),
		).toBe(0.5);
	});
});

describe("representativeNoteIds / replyRatio / notesPerDay", () => {
	const notes = eligibleNotes([
		note({
			id: "a",
			reactions: { "👍": 3 },
			createdAt: new Date(now - 10 * day).toISOString(),
		}),
		note({ id: "b", reactions: { "👍": 1, "❤": 1 }, replyId: "x" }),
		note({
			id: "c",
			reactions: {},
			createdAt: new Date(now - 5 * day).toISOString(),
		}),
		note({
			id: "d",
			reactions: { "🎉": 5 },
			replyId: "y",
			createdAt: new Date(now - 2 * day).toISOString(),
		}),
	]);
	it("反応の多い順に 3 件。同数なら新しい順", () => {
		expect(representativeNoteIds(notes, 3)).toEqual(["d", "a", "b"]);
	});
	it("返信の割合と 1 日あたりの投稿数", () => {
		expect(replyRatio(notes)).toBe(0.5);
		expect(notesPerDay(notes)).toBeCloseTo(4 / 9, 2); // 最古から最新まで 9 日に 4 件
	});
	it("1 件しか無ければ 1 日 1 件と数える", () => {
		expect(notesPerDay(notes.slice(0, 1))).toBe(1);
	});
});

describe("joinEligibility", () => {
	it("ノートが無くても参加できる（年齢やアカウントの古さも見ない）", () => {
		expect(joinEligibility({ eligibleCount: 3 })).toEqual({ ok: true });
		expect(joinEligibility({ eligibleCount: 0 })).toEqual({ ok: true });
	});
});

describe("normalizeAcct / serverCap", () => {
	it("acct は小文字で @ を外す", () => {
		expect(normalizeAcct("@Taka@Misskey.IO")).toBe("taka@misskey.io");
		expect(normalizeAcct("taka", "misskey.io")).toBe("taka@misskey.io");
	});
	it("サーバーごとの上限は毎日読む人の 10% か 5 人の大きい方", () => {
		expect(serverCap(1000)).toBe(100);
		expect(serverCap(20)).toBe(5);
		expect(serverCap(null)).toBe(5);
	});
});

describe("postingStyle", () => {
	it("公開ノートのうち画像付きと純リノートの割合（引用は本人の投稿に数える）", () => {
		const notes = [
			note({ id: "a", fileIds: ["f1"] }),
			note({ id: "b", fileIds: ["f1", "f2"], text: null }),
			note({ id: "c", renoteId: "r", text: null }),
			note({ id: "d", renoteId: "r", text: "これは引用" }),
			note({ id: "e", visibility: "home" }), // 公開でないノートは数えない
		];
		expect(postingStyle(notes)).toEqual({ imageRatio: 0.5, renoteRatio: 0.25 });
		expect(postingStyle([])).toEqual({ imageRatio: 0, renoteRatio: 0 });
	});
});

describe("traitsOf", () => {
	const year = 365 * day;
	const est = (
		over: Partial<NonNullable<Parameters<typeof traitsOf>[0]["estimate"]>> = {},
	) => ({
		genre: {} as never,
		replyRatio: 0.2,
		notesPerDay: 2,
		nightRatio: 0.1,
		imageRatio: 0,
		renoteRatio: 0,
		sampleCount: 30,
		hash: "h",
		at: now,
		...over,
	});
	it("返信が多ければ会話型、少なければ独り言型。夜・投稿量・画像・リノートも同じしきい値で帯にする", () => {
		expect(traitsOf({ estimate: est({ replyRatio: 0.4 }) }, now)).toEqual([
			"conversational",
		]);
		expect(traitsOf({ estimate: est({ replyRatio: 0.1 }) }, now)).toEqual([
			"monologue",
		]);
		expect(
			traitsOf(
				{
					estimate: est({
						nightRatio: 0.3,
						notesPerDay: 5,
						imageRatio: 0.3,
						renoteRatio: 0.5,
					}),
				},
				now,
			),
		).toEqual(["night", "prolific", "visual", "renoter"]);
		expect(traitsOf({ estimate: est({ notesPerDay: 0.5 }) }, now)).toEqual([
			"quiet",
		]);
	});
	it("読んだノートが 10 件未満なら投稿のしかたは出さない。推定が無くても Misskey の事実は出す", () => {
		expect(
			traitsOf({ estimate: est({ replyRatio: 0.9, sampleCount: 9 }) }, now),
		).toEqual([]);
		expect(
			traitsOf(
				{ estimate: null, isCat: true, accountCreatedAt: now - 4 * year },
				now,
			),
		).toEqual(["cat", "veteran"]);
		expect(
			traitsOf({ estimate: null, accountCreatedAt: now - 30 * day }, now),
		).toEqual(["newcomer"]);
		expect(
			traitsOf({ estimate: null, accountCreatedAt: now - year }, now),
		).toEqual([]);
	});
});
