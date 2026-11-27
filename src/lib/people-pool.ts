import { type Member, normalizeAcct, PEOPLE_VERSION } from "./people";
import {
	activityOf,
	reciprocityOf,
	type Signals,
	scoreOf,
} from "./people-deck";

// 候補の池（docs/PEOPLE.md §4b）: 参加者の外側の母集団。閲覧者本人のトークンで本人のサーバーが知る人だけを集める。
//   Explore に載っている人（isExplorable）、あなたをフォローしている人、あなたのノートに反応した人、
//   あなたのフォロー先がフォローしている人（2 ホップ）。ノートは読まず、Clef に入れず、置くのは acct・id・数だけ。
// ここはサーバーもブラウザも使える副作用のない部分

export interface PoolEntry {
	id: string; // 閲覧者のサーバーでの userId（解決済み）
	username: string;
	host: string;
	explore?: true; // サーバーの Explore（isExplorable）に載っている
	followsYou?: true;
	reacted?: number; // あなたのノートへの反応・リノート・返信の回数（30 日）
	fof: number; // あなたのフォロー先のうちこの人をフォローしている人の、重み付きの和
	fofCount: number;
	followersCount?: number;
	followingCount?: number;
	updatedAt?: number | null;
	isBot?: boolean;
	isLocked?: boolean;
}

export interface Pool {
	version: 1;
	builtAt: number;
	friends: { id: string; followingCount: number | undefined }[]; // 自分のフォロー先（2 ホップの出発点）
	cursor: number; // friends のうち読み終えた数
	reactionsDone: boolean; // 反応した人を数え終えた
	entries: Record<string, PoolEntry>; // acct →
}

export const POOL_MAX_ENTRIES = 3000;
export const acctOf = (e: Pick<PoolEntry, "username" | "host">) =>
	normalizeAcct(e.username, e.host);
export const POOL_MAX_FRIENDS = 300; // 2 ホップの出発点に使うフォロー先（新しい順）
const FOF_UNKNOWN_FOLLOWING = 100;
const FOF_SATURATION = 3 * (1 / Math.log2(2 + FOF_UNKNOWN_FOLLOWING)); // 普通の友達 3 人で頭打ち

// 友達 1 人の寄与。フォロー先が多い友達（2,000 人をフォローするアカウント）ほど「その人がフォローしている」の意味が薄い
export function fofWeight(followingCount: number | undefined): number {
	const n = followingCount ?? FOF_UNKNOWN_FOLLOWING;
	return 1 / Math.log2(2 + Math.max(0, n));
}
export function fofSignal(weighted: number): number {
	return Math.min(1, weighted / FOF_SATURATION);
}

// Misskey の UserDetailed のうち使う部分（host が null なら閲覧者のサーバーの人）
export interface PoolUser {
	id: string;
	username: string;
	host: string | null;
	isExplorable?: boolean;
	followersCount?: number;
	followingCount?: number;
	updatedAt?: string | null;
	isBot?: boolean;
	isLocked?: boolean;
}

// 同じ人が複数の経路で見つかったら 1 件にまとめる。ユーザーの発見に載せない人（分かる場合）は入れない
export function upsertEntry(
	entries: Record<string, PoolEntry>,
	u: PoolUser,
	myHost: string,
	patch: {
		explore?: boolean;
		followsYou?: boolean;
		fof?: number;
		reacted?: number;
	},
): void {
	if (u.isExplorable === false) return;
	const host = (u.host ?? myHost).toLowerCase();
	const acct = normalizeAcct(u.username, host);
	const prev = entries[acct];
	const next: PoolEntry = prev ?? {
		id: u.id,
		username: u.username,
		host,
		fof: 0,
		fofCount: 0,
	};
	if (patch.explore) next.explore = true;
	if (patch.followsYou) next.followsYou = true;
	if (patch.fof) {
		next.fof += patch.fof;
		next.fofCount += 1;
	}
	if (patch.reacted) next.reacted = (next.reacted ?? 0) + patch.reacted;
	if (u.followersCount !== undefined) next.followersCount = u.followersCount;
	if (u.followingCount !== undefined) next.followingCount = u.followingCount;
	if (u.updatedAt !== undefined)
		next.updatedAt = u.updatedAt ? Date.parse(u.updatedAt) : null;
	if (u.isBot !== undefined) next.isBot = u.isBot;
	if (u.isLocked !== undefined) next.isLocked = u.isLocked;
	entries[acct] = next;
}

export function poolSignals(
	e: PoolEntry,
	myHost: string,
	now: number,
): Signals {
	return {
		fit: null,
		intent: null,
		topic: 0,
		taste: 0,
		followsYou: e.followsYou ? 1 : 0,
		common: 0,
		fof: fofSignal(e.fof),
		reacted: e.reacted ? 1 : 0,
		activity: activityOf(e.updatedAt, now),
		reciprocity: reciprocityOf(e.followersCount, e.followingCount),
		fresh: 0,
		sameHost: e.host === myHost ? 1 : 0,
		participant: 0,
	};
}

// 池は数千人になるので、関係を取りに行く前に保存した信号で上位 n 人に絞る。残りから m 人を無作為に足して露出を回す
export function preRankPool(
	entries: PoolEntry[],
	myHost: string,
	now: number,
	n: number,
	m: number,
	rand: () => number = Math.random,
): PoolEntry[] {
	const sorted = [...entries].sort(
		(a, b) =>
			scoreOf(poolSignals(b, myHost, now), false) -
			scoreOf(poolSignals(a, myHost, now), false),
	);
	const top = sorted.slice(0, n);
	const rest = sorted.slice(n);
	for (let i = 0; i < m && rest.length > 0; i++) {
		const k = Math.min(rest.length - 1, Math.floor(rand() * rest.length));
		top.push(rest.splice(k, 1)[0]);
	}
	return top;
}

// 非参加者を Member の形に。推定・代表ノート・話題チップは無く、新着でもない。名前はカードを組むときに本人のサーバーから
export function guestMember(e: PoolEntry): Member {
	return {
		version: PEOPLE_VERSION,
		host: e.host,
		userId: e.id,
		username: e.username,
		name: "",
		acct: normalizeAcct(e.username, e.host),
		joinedAt: 0,
		chips: [],
		profileOnly: true,
		followingPublic: false,
		noteIds: [],
		isBot: e.isBot,
		estimate: null,
		warning: null,
		hidden: null,
	};
}
