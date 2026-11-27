import { runAffinity } from "$lib/intent";
import {
	type HiddenKind,
	type Member,
	PEOPLE_EXAMPLES,
	type Trait,
	visibleTraits,
} from "$lib/people";
import {
	type Badges,
	type DeckFilters,
	type Detail,
	matchesOf,
	type Network,
	pickDeck,
	type Relation,
	rankCandidates,
	rationSize,
} from "$lib/people-deck";
import {
	buildPeopleAffinityRequests,
	buildPeopleIntentRequest,
	type PeopleIntent,
	type PersonState,
	parsePeopleAffinity,
	parsePeopleIntent,
} from "$lib/people-intent";
import { topicHints } from "$lib/people-lexicon";
import {
	acctOf,
	guestMember,
	type PoolEntry,
	preRankPool,
} from "$lib/people-pool";
import { cleanNoteText } from "$lib/sample";
import type { Genre } from "$lib/types";
import type { ClefInput } from "$lib/vibe";
import {
	listMembers,
	type MemberKv,
	type PeopleDeps,
	readMemberToken,
	updateMember,
} from "./members";
import type { MisskeyApiError } from "./misskey";
import { ensurePool } from "./pool";

// デッキ・フォロー・マッチ・通報（docs/PEOPLE.md v6.4 §4・§4a・§5）。
// 相手のサーバーへ未認証で行かない。関係と bio は閲覧者本人のサーバーの users/show（userIds バッチ）で読み、
// いいね一覧の詳細: 1 人分のカードと関係を、閲覧者のサーバーから表示のたびに取る（保存しない）
export async function cardFor(
	deps: PeopleDeps,
	viewer: Viewer,
	acct: string,
): Promise<{ card: Card; relation: Relation } | null> {
	const found = await findMember(deps.kv, acct);
	if (found?.hidden) return null;
	const id = (await resolveIds(deps, viewer, [acct])).get(acct);
	if (!id) return null;
	const d = (await fetchDetailed(deps, viewer, [id])).get(id);
	if (!d) return null;
	// 参加者でなければ閲覧者のサーバーが知るプロフィールだけのカード（いいねした池の人）
	const m = found ?? guestMember(entryOf(acct, id));
	const badges: Badges = {
		...NO_BADGES,
		followsYou: d.isFollowed,
		sameHost: m.host === viewer.member.host,
	};
	return {
		card: toCard(m, d, badges, (deps.now ?? Date.now)(), !!found),
		relation: relationOf(d),
	};
}
const NO_BADGES: Badges = {
	followsYou: false,
	common: 0,
	sameHost: false,
	fof: 0,
	reacted: false,
	recommended: false,
};
const entryOf = (acct: string, id: string): PoolEntry => {
	const [username, host] = acct.split("@");
	return { id, username, host, fof: 0, fofCount: 0 };
};

// 代表ノートは相手本人のトークンで相手のサーバーから読む

export interface Viewer {
	member: Member;
	token: string; // 閲覧者のトークン（read:account。フォローには write:following 付きが要る）
}

export interface Card {
	acct: string;
	host: string;
	username: string;
	name: string;
	avatarUrl: string;
	bannerUrl: string | null; // 本人のサーバーが持つプロフィールのバナー（カードの全面写真）
	chips: Genre[];
	badges: Badges;
	description: string;
	fields: { name: string; value: string }[];
	pinned: string[];
	noteIds: string[];
	profileOnly: boolean;
	isLocked: boolean;
	traits: Trait[]; // 投稿のしかた・Misskey の事実の帯（本人が隠したものを除く）
	participant: boolean; // 参加者か（false なら本人のサーバーが知る人。代表ノート・話題・通報は無い）
}

const RESOLVE_TTL_SECONDS = 60 * 60 * 24 * 30;
const RESOLVE_PER_REQUEST = 10; // 同期で解決する上限（残りは次回）
const FOLLOW_COOLDOWN_SECONDS = 60 * 60 * 24;
const FOLLOWS_PER_HOUR = 30;
const UNDO_WINDOW_MS = 60 * 1000;
const REPORTS_PER_DAY = 10;
const REPORTER_SENIORITY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FOLLOWERS = 2000;

const resolveKey = (myHost: string, acct: string) =>
	`resolve:v1:${myHost}:${acct}`;
const followingKey = (m: Member) => `following:v1:${m.host}:${m.userId}`;
const dateOf = (now: number) => new Date(now).toISOString().slice(0, 10);
const hourOf = (now: number) => new Date(now).toISOString().slice(0, 13);
const avatarUrlOf = (host: string, username: string) =>
	`https://${host}/avatar/@${encodeURIComponent(username)}`;

// 相手の acct → 閲覧者のサーバーでの userId。無ければ同期で解決（上限あり、並列 6）し 30 日置く
async function resolveIds(
	deps: PeopleDeps,
	viewer: Viewer,
	accts: string[],
): Promise<Map<string, string>> {
	const myHost = viewer.member.host;
	const ids = new Map<string, string>();
	const missing: string[] = [];
	for (const acct of accts) {
		const cached = await deps.kv.get(resolveKey(myHost, acct));
		if (cached) ids.set(acct, cached);
		else missing.push(acct);
	}
	const todo = missing.slice(0, RESOLVE_PER_REQUEST);
	const resolveOne = async (acct: string) => {
		const [username, host] = acct.split("@");
		try {
			const u = (await deps.api(
				myHost,
				"users/show",
				{ username, host: host === myHost ? null : host },
				viewer.token,
			)) as { id: string };
			ids.set(acct, u.id);
			await deps.kv.put(resolveKey(myHost, acct), u.id, {
				expirationTtl: RESOLVE_TTL_SECONDS,
			});
		} catch (e) {
			console.error("[people] resolve", acct, (e as Error).message);
		}
	};
	for (let i = 0; i < todo.length; i += 6)
		await Promise.all(todo.slice(i, i + 6).map(resolveOne));
	return ids;
}

interface Detailed {
	id: string;
	username: string;
	host: string | null;
	name: string | null;
	bannerUrl?: string | null;
	description: string | null;
	fields: { name: string; value: string }[];
	pinnedNotes: { text?: string | null }[];
	roles?: { name: string }[]; // 公開ロール
	isLocked: boolean;
	followersCount?: number;
	followingCount?: number;
	updatedAt?: string | null; // 最後の投稿
	isFollowing: boolean;
	isFollowed: boolean;
	hasPendingFollowRequestFromYou: boolean;
	isBlocking: boolean;
	isBlocked: boolean;
	isMuted: boolean;
}

// 閲覧者のサーバーに userIds バッチで 1 往復（DB 直読みで再同期しない）
async function fetchDetailed(
	deps: PeopleDeps,
	viewer: Viewer,
	ids: string[],
): Promise<Map<string, Detailed>> {
	const out = new Map<string, Detailed>();
	for (let i = 0; i < ids.length; i += 100) {
		const chunk = ids.slice(i, i + 100);
		const users = (await deps.api(
			viewer.member.host,
			"users/show",
			{ userIds: chunk },
			viewer.token,
		)) as Detailed[];
		for (const u of users) out.set(u.id, u);
	}
	return out;
}
const toCard = (
	m: Member,
	d: Detailed,
	badges: Badges,
	now: number,
	participant = true,
): Card => ({
	acct: m.acct,
	host: m.host,
	username: m.username,
	name: m.name || d.name || m.username, // 非参加者の名前は置いていないので閲覧者のサーバーから
	avatarUrl: avatarUrlOf(m.host, m.username),
	bannerUrl: d.bannerUrl ?? null,
	chips: m.chips,
	badges,
	description: cleanNoteText(d.description ?? ""),
	fields: (d.fields ?? []).slice(0, 4),
	pinned: (d.pinnedNotes ?? [])
		.map((n) => cleanNoteText(n.text ?? ""))
		.filter((t) => t.length > 0)
		.slice(0, 2),
	noteIds: m.profileOnly ? [] : m.noteIds,
	profileOnly: m.profileOnly,
	isLocked: d.isLocked,
	traits: visibleTraits(m, now),
	participant,
});
const relationOf = (d: Detailed): Relation => ({
	isFollowing: d.isFollowing,
	isFollowed: d.isFollowed,
	hasPendingFollowRequestFromYou: d.hasPendingFollowRequestFromYou,
	isBlocking: d.isBlocking,
	isBlocked: d.isBlocked,
	isMuted: d.isMuted,
});

async function followingOf(
	kv: MemberKv,
	members: Member[],
): Promise<Record<string, string[]>> {
	const out: Record<string, string[]> = {};
	for (const m of members) {
		if (!m.followingPublic) continue;
		const raw = await kv.get(followingKey(m));
		if (raw) out[m.acct] = JSON.parse(raw) as string[];
	}
	return out;
}

const AFFINITY_CANDIDATES = 64; // 言葉で絞るとき Clef に渡す上限（4 バッチ。参加者数に依存しない。1 人ずつ 7 日使い回すので初回だけの費用）
const GUEST_FIT_MIN = 0.4; // 池の人は噛み合いがこれ未満なら出さない（参加者は推定で採点済みなので並びで下がるだけ）
const GUEST_TOP = 150; // 池から関係を取りに行く人数（保存した信号の上位。users/show 2 往復）
const GUEST_EXPLORE = 30; // 加えて無作為に（露出を回す）
const FIT_TABLE_MAX = 500; // 言葉ごとに覚えておく噛み合いの人数
const PEOPLE_INTENT_TTL_SECONDS = 60 * 60 * 24 * 7;

// 言葉 → 希望（話題 15 軸・会話の型・夜型・投稿量・拒否）。言葉ごとに 1 回で、7 日使い回す
export const INTENT_MODEL: ClefInput["model"] = "clef";
export async function readPeopleIntent(
	deps: PeopleDeps,
	turns: string[],
	options: { fresh?: boolean; model?: ClefInput["model"] } = {}, // 評価用: キャッシュを読まず判定し直す / モデルを替える
): Promise<PeopleIntent> {
	const key = `pintent:v1:${await sha(turns.join("\n"))}`;
	const cached = options.fresh ? null : await deps.kv.get(key);
	if (cached) return JSON.parse(cached) as PeopleIntent;
	const out = await deps.runner(
		buildPeopleIntentRequest(turns, options.model ?? INTENT_MODEL),
	);
	const intent = parsePeopleIntent(out.answers);
	await deps.kv.put(key, JSON.stringify(intent), {
		expirationTtl: PEOPLE_INTENT_TTL_SECONDS,
	});
	return intent;
}

// 例文の希望の読み取りを 1 日 1 回温める（切れた分だけ。例文クリックを待たせない）
export async function warmPeopleIntents(
	deps: PeopleDeps,
): Promise<{ warmed: number; skipped: number }> {
	let warmed = 0;
	let skipped = 0;
	for (const text of PEOPLE_EXAMPLES) {
		if (await deps.kv.get(`pintent:v1:${await sha(text)}`)) {
			skipped++;
			continue;
		}
		await readPeopleIntent(deps, [text]);
		warmed++;
	}
	return { warmed, skipped };
}

async function sha(text: string): Promise<string> {
	const d = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return [...new Uint8Array(d).slice(0, 12)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export async function buildDeck(
	deps: PeopleDeps,
	viewer: Viewer,
	exclude: Set<string>, // いいね・よくないね済み（ブラウザから）
	turns: string[] = [], // 言葉で絞る（空なら並び順だけ）
	options: {
		liked?: string[]; // スワイプ学習の元（acct）
		passed?: string[];
		filters?: DeckFilters; // 探す側の条件
		rand?: () => number;
	} = {},
): Promise<{ cards: Card[]; count: number; refused: boolean }> {
	const me = viewer.member;
	const everyone = await listMembers(deps.kv);
	const all = everyone.filter((m) => !m.hidden);
	// 言葉があれば希望に読む。Misskey への往復（解決・関係）と独立なので並べて走らせ、断る言葉なら結果を捨てる
	const intentPromise =
		turns.length > 0 ? readPeopleIntent(deps, turns) : Promise.resolve(null);
	intentPromise.catch(() => {}); // 先に Misskey 側が落ちても未処理の reject にしない
	const byAcct = new Map(all.map((m) => [m.acct, m]));
	const pick = (accts: string[] | undefined) =>
		(accts ?? []).map((a) => byAcct.get(a)).filter((m): m is Member => !!m);
	const liked = pick(options.liked);
	const passed = pick(options.passed);
	const candidates = all.filter(
		(m) => m.acct !== me.acct && !exclude.has(m.acct),
	);
	// 参加者の外側: 本人のサーバーが知る人の池（§4b）。参加者（非表示も）と重なる人は池からは出さない。
	// 言葉があるときも母集団に入れ、bio と固定ノートを Clef に読ませて噛み合いで絞る（読めなかった人は出さない）。
	// 信号（友達がフォロー・反応）は参加者にも使う
	const pool = await ensurePool(deps, viewer).catch((e) => {
		console.error("[people] pool", (e as Error).message);
		return null;
	});
	const memberAccts = new Set(everyone.map((m) => m.acct));
	const guestEntries = preRankPool(
		Object.values(pool?.entries ?? {}).filter((e) => {
			const acct = acctOf(e);
			return acct !== me.acct && !memberAccts.has(acct) && !exclude.has(acct);
		}),
		me.host,
		(deps.now ?? Date.now)(),
		GUEST_TOP,
		GUEST_EXPLORE,
		options.rand,
	);
	const guests = guestEntries.map(guestMember);
	const guestAccts = new Set(guests.map((g) => g.acct));
	const ids = await resolveIds(
		deps,
		viewer,
		candidates.map((m) => m.acct),
	);
	for (const e of guestEntries) ids.set(acctOf(e), e.id);
	const detailed = await fetchDetailed(deps, viewer, [...ids.values()]);
	const intent = await intentPromise;
	if (intent?.refused) return { cards: [], count: all.length, refused: true };
	const relations: Record<string, Relation> = {};
	for (const m of [...candidates, ...guests]) {
		const id = ids.get(m.acct);
		const d = id ? detailed.get(id) : undefined;
		if (d) relations[m.acct] = relationOf(d);
	}
	const resolved = [...candidates, ...guests].filter((m) => relations[m.acct]);
	const following = await followingOf(deps.kv, [me, ...resolved]);
	const network: Record<string, Network> = {};
	for (const e of Object.values(pool?.entries ?? {})) {
		network[acctOf(e)] = {
			fof: e.fof,
			fofCount: e.fofCount,
			reacted: e.reacted ?? 0,
			explore: e.explore === true,
		};
	}
	const details: Record<string, Detail> = {};
	for (const m of resolved) {
		const d = detailed.get(ids.get(m.acct) as string) as Detailed;
		details[m.acct] = {
			followersCount: d.followersCount,
			followingCount: d.followingCount,
			updatedAt: d.updatedAt ? Date.parse(d.updatedAt) : null,
			isLocked: d.isLocked,
		};
	}
	const now = (deps.now ?? Date.now)();
	const rankOptions = {
		intent,
		liked,
		passed,
		details,
		now,
		filters: options.filters,
		network,
		guests: guestAccts,
		hints: {} as Record<string, Partial<Record<Genre, number>>>,
	};
	const textOf = (acct: string) => {
		const d = detailed.get(ids.get(acct) as string) as Detailed;
		return {
			description: cleanNoteText(d.description ?? ""),
			pinned: (d.pinnedNotes ?? [])
				.map((n) => cleanNoteText(n.text ?? ""))
				.filter((t) => t.length > 0),
			roles: (d.roles ?? []).map((r) => r.name).filter((n) => n.length > 0),
		};
	};
	if (intent) {
		// 池の人には推定が無いので、bio・固定ノート・ロール名の語から話題の手がかりを拾い、希望との一致（どの人を Clef に読ませるか）に使う
		for (const g of guests) {
			const t = textOf(g.acct);
			rankOptions.hints[g.acct] = topicHints(
				[t.description, ...t.pinned, ...t.roles].join("\n"),
			);
		}
	}
	let ranked = rankCandidates(me, resolved, relations, following, rankOptions);
	let refused = false;
	if (intent && ranked.length > 0) {
		// 希望で採点した上位 48 人だけ Clef に渡し、噛み合いを信号に足して並べ直す。同じ言葉と候補なら 7 日は使い回す。
		// 池の人は推定が無いので bio か固定ノートが無ければ読ませる材料が無く、候補から外す（参加者は推定で採点済み）
		const readable = (acct: string) => {
			if (!guestAccts.has(acct)) return true;
			const t = textOf(acct);
			return t.description.length > 0 || t.pinned.length > 0;
		};
		ranked = ranked.filter((r) => readable(r.member.acct));
		const top = ranked.slice(0, AFFINITY_CANDIDATES);
		const people: PersonState[] = top.map(({ member: m }) => {
			const d = detailed.get(ids.get(m.acct) as string) as Detailed;
			const t = textOf(m.acct);
			return {
				acct: m.acct,
				name: m.name || d.name || m.username,
				description: t.description,
				pinned: t.pinned,
				roles: t.roles,
				chips: m.chips,
				topics: m.estimate?.genre ?? {},
				replyRatio: m.estimate?.replyRatio,
				notesPerDay: m.estimate?.notesPerDay,
				nightRatio: m.estimate?.nightRatio,
			};
		});
		// 噛み合いは言葉ごとに 1 人ずつ 7 日使い回す（`fit:v1:{言葉}` に acct → 値の表。参加者は推定の時刻、池の人は bio と固定ノートの
		// ハッシュが版）。スワイプで候補が入れ替わっても、新しく入った人だけ Clef に読ませる
		const fitKey = `fit:v1:${await sha(turns.join("\n"))}`;
		const stored = JSON.parse((await deps.kv.get(fitKey)) ?? "{}") as Record<
			string,
			{ v: number; ver: string; at: number }
		>;
		const versions = new Map<string, string>();
		for (const p of people) {
			const m = top.find((r) => r.member.acct === p.acct)?.member as Member;
			versions.set(
				p.acct,
				guestAccts.has(p.acct)
					? await sha(`${p.description}\n${p.pinned.join("\n")}`)
					: String(m.estimate?.at ?? 0),
			);
		}
		const affinity: Record<string, number> = {};
		const unread = people.filter((p) => {
			const hit = stored[p.acct];
			if (hit && hit.ver === versions.get(p.acct)) {
				affinity[p.acct] = hit.v;
				return false;
			}
			return true;
		});
		let result = { refused: false, affinity };
		if (unread.length > 0) {
			const { outputs, failed } = await runAffinity(
				deps.runner,
				buildPeopleAffinityRequests(turns, unread),
			);
			const fresh = parsePeopleAffinity(
				outputs,
				unread.map((p) => p.acct),
			);
			result = {
				refused: fresh.refused,
				affinity: { ...affinity, ...fresh.affinity },
			};
			if (!fresh.refused && Object.keys(fresh.affinity).length > 0) {
				for (const [acct, v] of Object.entries(fresh.affinity))
					stored[acct] = { v, ver: versions.get(acct) as string, at: now };
				// 表が膨らみ続けないよう古い順に落とす
				const keep = Object.entries(stored)
					.sort((x, y) => y[1].at - x[1].at)
					.slice(0, FIT_TABLE_MAX);
				if (failed === 0 || keep.length > 0)
					await deps.kv.put(fitKey, JSON.stringify(Object.fromEntries(keep)), {
						expirationTtl: PEOPLE_INTENT_TTL_SECONDS,
					});
			}
		}
		refused = result.refused;
		if (!refused) {
			// 池の人は Clef が読んで噛み合うと言った分だけ出す（読んでいない人・噛み合わない人を「絞った結果」に混ぜない）
			const fit = result.affinity;
			ranked = rankCandidates(me, resolved, relations, following, {
				...rankOptions,
				fit,
			}).filter(
				(r) =>
					!guestAccts.has(r.member.acct) ||
					(fit[r.member.acct] ?? 0) >= GUEST_FIT_MIN,
			);
		}
	}
	const picked = refused
		? []
		: pickDeck(
				ranked,
				(r) => r.member.host,
				rationSize(all.length),
				4,
				options.rand,
				!intent, // 言葉で絞っているときは探索枚を出さない
			);
	const cards: Card[] = picked.map(({ member: m, badges }) =>
		toCard(
			m,
			detailed.get(ids.get(m.acct) as string) as Detailed,
			badges,
			now,
			!guestAccts.has(m.acct),
		),
	);
	return { cards, count: all.length, refused };
}

// 代表ノートは相手本人のトークンで相手のサーバーから（未認証で見せないサーバーでも取れる）
export async function representativeNotes(
	deps: PeopleDeps,
	member: Member,
): Promise<
	{
		id: string;
		text: string;
		createdAt: string;
		reactions: number;
		url: string;
	}[]
> {
	if (member.profileOnly || member.noteIds.length === 0) return [];
	const token = await readMemberToken(deps, member.host, member.userId);
	if (!token) return [];
	const out = [];
	for (const id of member.noteIds) {
		try {
			const n = (await deps.api(
				member.host,
				"notes/show",
				{ noteId: id },
				token,
			)) as {
				id: string;
				text: string | null;
				createdAt: string;
				reactions: Record<string, number>;
			};
			out.push({
				id: n.id,
				text: cleanNoteText(n.text ?? ""),
				createdAt: n.createdAt,
				reactions: Object.values(n.reactions ?? {}).reduce((s, v) => s + v, 0),
				url: `https://${member.host}/notes/${n.id}`,
			});
		} catch (e) {
			console.error("[people] note", member.acct, id, (e as Error).message); // 消えたノートは飛ばす
		}
	}
	return out;
}

async function findMember(kv: MemberKv, acct: string): Promise<Member | null> {
	const [username, host] = acct.split("@");
	const members = await listMembers(kv, `member:v1:${host}:`);
	return members.find((m) => m.username.toLowerCase() === username) ?? null;
}

export type FollowResult =
	| { ok: true; pending: boolean }
	| {
			ok: false;
			reason: "cooldown" | "rate" | "blocked" | "failed";
	  };

export async function followAcct(
	deps: PeopleDeps,
	viewer: Viewer,
	acct: string,
): Promise<FollowResult> {
	const now = (deps.now ?? Date.now)();
	const me = viewer.member;
	const cooldown = `follow:v1:${me.acct}:${acct}`;
	if (await deps.kv.get(cooldown)) return { ok: false, reason: "cooldown" };
	const rateKey = `followrate:v1:${me.acct}:${hourOf(now)}`;
	const used = Number(await deps.kv.get(rateKey)) || 0;
	if (used >= FOLLOWS_PER_HOUR) return { ok: false, reason: "rate" };
	// 相手は参加者でなくてもよい（池の人）。閲覧者のサーバーで解決できる人なら誰でも
	const ids = await resolveIds(deps, viewer, [acct]);
	const id = ids.get(acct);
	if (!id) return { ok: false, reason: "failed" };
	const [d] = [...(await fetchDetailed(deps, viewer, [id])).values()];
	try {
		await deps.api(me.host, "following/create", { userId: id }, viewer.token);
	} catch (e) {
		const code = (e as { code?: string }).code ?? (e as Error).message;
		if (code === "BLOCKED" || (e as MisskeyApiError).code === "BLOCKED")
			return { ok: false, reason: "blocked" };
		return { ok: false, reason: "failed" };
	}
	await Promise.all([
		deps.kv.put(cooldown, String(now), {
			expirationTtl: FOLLOW_COOLDOWN_SECONDS,
		}),
		deps.kv.put(rateKey, String(used + 1), { expirationTtl: 60 * 60 * 2 }),
	]);
	return { ok: true, pending: d?.isLocked === true };
}

// 取り消しは 1 分以内だけ。鍵アカ（リクエスト中）は requests/cancel、成立済みは following/delete
export async function unfollowAcct(
	deps: PeopleDeps,
	viewer: Viewer,
	acct: string,
): Promise<{ ok: true } | { ok: false; reason: "too-late" | "failed" }> {
	const now = (deps.now ?? Date.now)();
	const me = viewer.member;
	const at = Number(await deps.kv.get(`follow:v1:${me.acct}:${acct}`));
	if (!at || now - at > UNDO_WINDOW_MS)
		return { ok: false, reason: "too-late" };
	const id = (await resolveIds(deps, viewer, [acct])).get(acct);
	if (!id) return { ok: false, reason: "failed" };
	const [d] = [...(await fetchDetailed(deps, viewer, [id])).values()];
	try {
		const endpoint =
			d?.hasPendingFollowRequestFromYou || d?.isLocked
				? "following/requests/cancel"
				: "following/delete";
		await deps.api(me.host, endpoint, { userId: id }, viewer.token);
	} catch {
		return { ok: false, reason: "failed" };
	}
	await deps.kv.delete(`follow:v1:${me.acct}:${acct}`);
	return { ok: true };
}

// いいね一覧に出す関係（未フォロー / リクエスト送信済み / フォロー中 / 相互）
export async function relationsFor(
	deps: PeopleDeps,
	viewer: Viewer,
	accts: string[],
): Promise<Record<string, Relation>> {
	const ids = await resolveIds(deps, viewer, accts);
	const detailed = await fetchDetailed(deps, viewer, [...ids.values()]);
	const out: Record<string, Relation> = {};
	for (const acct of accts) {
		const d = ids.get(acct) ? detailed.get(ids.get(acct) as string) : undefined;
		if (d) out[acct] = relationOf(d);
	}
	return out;
}

export interface MatchEntry {
	acct: string;
	host: string;
	username: string;
	name: string;
	chips: Genre[];
}

// マッチ = （参加者 ∪ いいねした人）∩ 自分のフォロー一覧（1 日キャッシュ）∩ 自分のフォロワー一覧（本人のトークンで常に見える）。
// いいねした人はブラウザが持つ acct を送る（池の人はサーバーに記録が無い）
export async function matchesFor(
	deps: PeopleDeps,
	viewer: Viewer,
	liked: string[],
): Promise<MatchEntry[]> {
	const me = viewer.member;
	const following = JSON.parse(
		(await deps.kv.get(followingKey(me))) ?? "[]",
	) as string[];
	const followers: string[] = [];
	let untilId: string | undefined;
	while (followers.length < MAX_FOLLOWERS) {
		const page = (await deps.api(
			me.host,
			"users/followers",
			{ userId: me.userId, limit: 100, ...(untilId ? { untilId } : {}) },
			viewer.token,
		)) as { id: string; follower: { username: string; host: string | null } }[];
		if (page.length === 0) break;
		for (const f of page)
			followers.push(
				`${f.follower.username.toLowerCase()}@${(f.follower.host ?? me.host).toLowerCase()}`,
			);
		untilId = page[page.length - 1].id;
		if (page.length < 100) break;
	}
	const members = (await listMembers(deps.kv)).filter(
		(m) => m.acct !== me.acct,
	);
	const matched = matchesOf(members, following, followers);
	const memberAccts = new Set(members.map((m) => m.acct));
	const guestAccts = [...new Set(liked)].filter(
		(a) => !memberAccts.has(a) && a !== me.acct,
	);
	const guests = matchesOf(
		guestAccts.map((acct) => guestMember(entryOf(acct, ""))),
		following,
		followers,
	);
	const ids = await resolveIds(
		deps,
		viewer,
		guests.map((g) => g.acct),
	);
	const detailed = await fetchDetailed(deps, viewer, [...ids.values()]);
	const entryFor = (m: Member, name: string): MatchEntry => ({
		acct: m.acct,
		host: m.host,
		username: m.username,
		name,
		chips: m.chips,
	});
	return [
		...matched.map((m) => entryFor(m, m.name)),
		...guests.map((g) => {
			const id = ids.get(g.acct);
			const d = id ? detailed.get(id) : undefined;
			return entryFor(g, d?.name || g.username);
		}),
	];
}

export type ReportKind = "seeking" | "ads" | "impersonation" | "others-info";

// 通報。非表示の発動は「別ホストの通報者 2 人以上」か「参加 7 日以上の通報者 1 人」
export async function report(
	deps: PeopleDeps,
	reporter: Member,
	acct: string,
	kind: ReportKind,
): Promise<
	| { ok: true; hidden: boolean }
	| { ok: false; reason: "rate" | "duplicate" | "unknown" }
> {
	const now = (deps.now ?? Date.now)();
	const rateKey = `reportrate:v1:${reporter.acct}:${dateOf(now)}`;
	const hostRateKey = `reportrate:v1:host:${reporter.host}:${dateOf(now)}`;
	if ((Number(await deps.kv.get(rateKey)) || 0) >= REPORTS_PER_DAY)
		return { ok: false, reason: "rate" };
	if ((Number(await deps.kv.get(hostRateKey)) || 0) >= REPORTS_PER_DAY)
		return { ok: false, reason: "rate" };
	const target = await findMember(deps.kv, acct);
	if (!target) return { ok: false, reason: "unknown" };
	const prefix = `report:v1:${target.host}:${target.userId}:`;
	const existing = await listMembers(deps.kv, prefix).catch(() => []);
	const reports = (
		await Promise.all(
			(await deps.kv.list({ prefix })).keys.map((k) => deps.kv.get(k.name)),
		)
	)
		.filter((r): r is string => !!r)
		.map(
			(r) =>
				JSON.parse(r) as {
					reporter: string;
					reporterHost: string;
					reporterJoinedAt: number;
					kind: string;
					at: number;
				},
		);
	void existing;
	if (reports.some((r) => r.reporter === reporter.acct))
		return { ok: false, reason: "duplicate" };
	const entry = {
		reporter: reporter.acct,
		reporterHost: reporter.host,
		reporterJoinedAt: reporter.joinedAt,
		kind,
		at: now,
	};
	await Promise.all([
		deps.kv.put(`${prefix}${now}:${reporter.acct}`, JSON.stringify(entry)),
		deps.kv.put(
			rateKey,
			String((Number(await deps.kv.get(rateKey)) || 0) + 1),
			{
				expirationTtl: 60 * 60 * 48,
			},
		),
		deps.kv.put(
			hostRateKey,
			String((Number(await deps.kv.get(hostRateKey)) || 0) + 1),
			{
				expirationTtl: 60 * 60 * 48,
			},
		),
	]);
	const all = [...reports, entry];
	const hosts = new Set(all.map((r) => r.reporterHost));
	const senior = all.some(
		(r) => now - r.reporterJoinedAt >= REPORTER_SENIORITY_MS,
	);
	const hide = hosts.size >= 2 || senior;
	if (hide && !target.hidden) {
		await updateMember(deps.kv, {
			...target,
			hidden: { kind: "report" as HiddenKind, noteIds: [], at: now },
		});
	}
	return { ok: true, hidden: hide };
}
