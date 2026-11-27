import { type PeopleIntent, WANT_MIN } from "./people-intent";
import type { Genre } from "./types";

// 推定の無い人（池の人）のための、話題の手がかり。bio・固定ノート・ロール名に含まれる語から 15 軸の有無（0/1）を拾う。
// Clef を使わず、どの人を Clef に読ませるかの事前の並びにだけ使う（最終判断は Clef の噛み合い）。
// 語は雑でよい: 取りこぼしは Clef が拾い、誤検出は Clef が落とす

const LEXICON: Partial<Record<Genre, string[]>> = {
	general: ["雑談", "おしゃべり", "お喋り"],
	diary: ["日記", "日常", "ひとりごと", "独り言", "つぶやき"],
	illust: [
		"イラスト",
		"絵描き",
		"お絵描き",
		"お絵かき",
		"絵を描",
		"漫画を描",
		"描いて",
		"skeb",
		"pixiv",
		"らくがき",
		"落書き",
	],
	writing: [
		"小説",
		"文章",
		"執筆",
		"書いて",
		"短歌",
		"俳句",
		"詩を",
		"物語",
		"創作",
		"pixiv小説",
		"なろう",
		"カクヨム",
	],
	music: [
		"音楽",
		"作曲",
		"dtm",
		"歌って",
		"歌い手",
		"バンド",
		"ギター",
		"ピアノ",
		"ベース",
		"ドラム",
		"ボカロ",
		"vocaloid",
		"作詞",
		"ライブ",
		"音ゲー",
	],
	making: [
		"ものづくり",
		"制作",
		"工作",
		"diy",
		"自作",
		"3d",
		"電子工作",
		"ハンドメイド",
		"モデリング",
		"blender",
		"手芸",
		"編み物",
		"キーボード",
		"レザー",
	],
	tech: [
		"技術",
		"プログラ",
		"エンジニア",
		"開発",
		"linux",
		"rust",
		"typescript",
		"javascript",
		"python",
		"golang",
		"サーバー",
		"鯖缶",
		"インフラ",
		"github",
		"コード",
		"自宅サーバ",
		"misskey開発",
		"cloudflare",
		"docker",
		"kubernetes",
	],
	game: [
		"ゲーム",
		"ゲーマー",
		"steam",
		"switch",
		"fps",
		"rpg",
		"原神",
		"スプラ",
		"ポケモン",
		"モンハン",
		"apex",
		"valorant",
		"マイクラ",
		"minecraft",
		"ff14",
		"格ゲー",
		"音ゲー",
		"tcg",
		"ボドゲ",
		"trpg",
	],
	anime: [
		"アニメ",
		"漫画",
		"マンガ",
		"声優",
		"ラノベ",
		"特撮",
		"プリキュア",
		"ガンダム",
		"ジャンプ",
	],
	fandom: [
		"推し",
		"オタク",
		"ファン",
		"vtuber",
		"ホロライブ",
		"にじさんじ",
		"アイドル",
		"ジャニ",
		"舞台",
		"二次元",
		"二次創作",
		"同人",
	],
	vr: ["vrchat", "vrc", "vr", "メタバース", "cluster", "quest", "アバター"],
	food: [
		"料理",
		"食べ",
		"グルメ",
		"お酒",
		"飲み",
		"ビール",
		"日本酒",
		"ウイスキー",
		"ワイン",
		"ラーメン",
		"カフェ",
		"コーヒー",
		"珈琲",
		"紅茶",
		"スイーツ",
		"自炊",
		"おいしい",
		"美味しい",
	],
	animal: [
		"猫",
		"ねこ",
		"ネコ",
		"犬",
		"いぬ",
		"動物",
		"ペット",
		"にゃ",
		"鳥",
		"インコ",
		"うさぎ",
		"ハムスター",
		"水槽",
		"熱帯魚",
	],
	vent: [
		"愚痴",
		"弱音",
		"病み",
		"メンタル",
		"しんどい",
		"鬱",
		"うつ",
		"ADHD",
		"ASD",
		"発達",
		"療養",
		"休職",
	],
};

export function topicHints(text: string): Partial<Record<Genre, number>> {
	const t = text.toLowerCase();
	if (t.length === 0) return {};
	const out: Partial<Record<Genre, number>> = {};
	for (const [g, words] of Object.entries(LEXICON) as [Genre, string[]][]) {
		if (words.some((w) => t.includes(w.toLowerCase()))) out[g] = 1;
	}
	return out;
}

// 希望と手がかりの一致 0..1。言葉に望む話題が無ければ 0.5（中立）。手がかりが 1 つも無い人は 0.4（推定のある参加者の中立 0.5 より少し下）、
// 望んだ話題を全部持っていれば 1.0。はっきり望んだ話題ほど効く（intentMatch と同じ重み）
const HINT_FLOOR = 0.4;
export function hintMatch(
	intent: PeopleIntent,
	hints: Partial<Record<Genre, number>>,
): number {
	const wanted = (Object.keys(intent.want) as Genre[]).filter(
		(g) => (intent.want[g] ?? 0) >= WANT_MIN,
	);
	if (wanted.length === 0) return 0.5;
	let num = 0;
	let den = 0;
	for (const g of wanted) {
		const w = ((intent.want[g] ?? 0) - WANT_MIN) * 2;
		num += w * (hints[g] ?? 0);
		den += w;
	}
	const coverage = den > 0 ? num / den : 0;
	return HINT_FLOOR + (1 - HINT_FLOOR) * coverage;
}
