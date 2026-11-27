import { describe, expect, it } from "vitest";
import type { PeopleIntent } from "./people-intent";
import { hintMatch, topicHints } from "./people-lexicon";

const intent = (want: PeopleIntent["want"]): PeopleIntent => ({
	want,
	style: "any",
	night: 0,
	pace: "any",
	refused: false,
});

describe("topicHints", () => {
	it("bio・固定ノート・ロール名の語から、話題の手がかり（0/1）を拾う", () => {
		const h = topicHints("小説を書いています。猫と暮らす Rust エンジニア");
		expect(h.writing).toBe(1);
		expect(h.animal).toBe(1);
		expect(h.tech).toBe(1);
		expect(h.game).toBeUndefined();
	});
	it("大文字小文字を区別しない。空なら何も無い", () => {
		expect(topicHints("vrchat で遊んでます").vr).toBe(1);
		expect(topicHints("")).toEqual({});
	});
});

describe("hintMatch", () => {
	it("望む話題の手がかりが無ければ 0.4（中立より少し下）、全部あれば 1.0", () => {
		const i = intent({ writing: 0.9, music: 0.7 });
		expect(hintMatch(i, {})).toBeCloseTo(0.4);
		expect(hintMatch(i, { writing: 1, music: 1 })).toBeCloseTo(1);
		const half = hintMatch(i, { writing: 1 });
		expect(half).toBeGreaterThan(0.4);
		expect(half).toBeLessThan(1);
		expect(half).toBeGreaterThan(hintMatch(i, { music: 1 })); // はっきり望んだ話題ほど効く
	});
	it("言葉に望む話題が無ければ 0.5", () => {
		expect(hintMatch(intent({}), { game: 1 })).toBe(0.5);
	});
});
