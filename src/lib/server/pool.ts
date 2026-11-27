import {
	acctOf,
	fofWeight,
	POOL_MAX_ENTRIES,
	POOL_MAX_FRIENDS,
	type Pool,
	type PoolUser,
	upsertEntry,
} from "$lib/people-pool";
import type { Viewer } from "./deck";
import type { PeopleDeps } from "./members";

// 候補の池を閲覧者本人のトークンで本人のサーバーから集める（docs/PEOPLE.md §4b）。
// 相手のサーバーへは行かない。本人のサーバーが知らない人は出ない（Misskey で本人が見える世界と同じ広さ）。
//   土台（その場で、13 往復以内）: Explore（users: +updatedAt 3 ページ、+follower 1 ページ、pinned-users）、
//     あなたをフォローしている人（users/followers）、自分のフォロー先（2 ホップの出発点）
//   歩み（応答の後ろで 1 回ずつ）: あなたのノートに反応した人（users/notes → 反応の多い 20 件の notes/reactions。
//     i/notifications は read:notifications が要るので使わない）→ 2 ホップ（友達ごとに users/following 1 ページ、FOF_STEP 人ずつ）
// 置くのは acct・id・数だけ。1 日で捨てる

export const POOL_TTL_SECONDS = 60 * 60 * 24;
export const FOF_STEP = 30; // 1 回のリクエストで歩く友達の数（Workers のサブリクエスト上限に収める）
export const REACTION_NOTES = 20; // 反応した人を数えるノートの数（反応の多い順）
const EXPLORE_ACTIVE_PAGES = 3;
const FOLLOWER_PAGES = 5;
const PARALLEL = 6;

const poolKey = (m: { host: string; userId: string }) =>
	`pool:v1:${m.host}:${m.userId}`;

export async function ensurePool(
	deps: PeopleDeps,
	viewer: Viewer,
): Promise<Pool> {
	const raw = await deps.kv.get(poolKey(viewer.member));
	const pool = raw ? (JSON.parse(raw) as Pool) : await buildBase(deps, viewer);
	if (!pool.reactionsDone || pool.cursor < pool.friends.length) {
		const step = walkOnce(deps, viewer, pool).catch((e) =>
			console.error("[people] pool step", (e as Error).message),
		);
		if (deps.defer) deps.defer(step);
		else await step;
	}
	return pool;
}

async function save(deps: PeopleDeps, viewer: Viewer, pool: Pool) {
	await deps.kv.put(poolKey(viewer.member), JSON.stringify(pool), {
		expirationTtl: POOL_TTL_SECONDS,
	});
}

// 失敗した経路は飛ばす（古い Misskey に無いエンドポイント、非公開のフォロー一覧など）
async function attempt<T>(
	label: string,
	work: () => Promise<T>,
): Promise<T | null> {
	try {
		return await work();
	} catch (e) {
		console.error(`[people] pool ${label}`, (e as Error).message);
		return null;
	}
}

async function buildBase(deps: PeopleDeps, viewer: Viewer): Promise<Pool> {
	const me = viewer.member;
	const call = (endpoint: string, body: Record<string, unknown>) =>
		deps.api(me.host, endpoint, body, viewer.token);
	const pool: Pool = {
		version: 1,
		builtAt: (deps.now ?? Date.now)(),
		friends: [],
		cursor: 0,
		reactionsDone: false,
		entries: {},
	};
	const add = (u: PoolUser, patch: Parameters<typeof upsertEntry>[3]) => {
		if (u.id === me.userId) return;
		upsertEntry(pool.entries, u, me.host, patch);
	};
	await Promise.all([
		attempt("explore", async () => {
			for (let page = 0; page < EXPLORE_ACTIVE_PAGES; page++) {
				const users = (await call("users", {
					limit: 100,
					offset: page * 100,
					sort: "+updatedAt",
					state: "alive",
					origin: "combined",
				})) as PoolUser[];
				for (const u of users) add(u, { explore: true });
				if (users.length < 100) break;
			}
			const popular = (await call("users", {
				limit: 100,
				sort: "+follower",
				state: "alive",
				origin: "combined",
			})) as PoolUser[];
			for (const u of popular) add(u, { explore: true });
		}),
		attempt("pinned", async () => {
			const users = (await call("pinned-users", {})) as PoolUser[];
			for (const u of users) add(u, { explore: true });
		}),
		attempt("followers", async () => {
			let untilId: string | undefined;
			for (let page = 0; page < FOLLOWER_PAGES; page++) {
				const rows = (await call("users/followers", {
					userId: me.userId,
					limit: 100,
					...(untilId ? { untilId } : {}),
				})) as { id: string; follower: PoolUser }[];
				for (const r of rows) add(r.follower, { followsYou: true });
				if (rows.length < 100) break;
				untilId = rows[rows.length - 1].id;
			}
		}),
		attempt("friends", async () => {
			let untilId: string | undefined;
			while (pool.friends.length < POOL_MAX_FRIENDS) {
				const rows = (await call("users/following", {
					userId: me.userId,
					limit: 100,
					...(untilId ? { untilId } : {}),
				})) as { id: string; followee: PoolUser }[];
				for (const r of rows)
					pool.friends.push({
						id: r.followee.id,
						followingCount: r.followee.followingCount,
					});
				if (rows.length < 100) break;
				untilId = rows[rows.length - 1].id;
			}
			pool.friends = pool.friends.slice(0, POOL_MAX_FRIENDS);
		}),
	]);
	await save(deps, viewer, pool);
	return pool;
}

// 1 回ぶん歩く。同じ池に 2 つのリクエストが同時に来たときは、KV の進み具合が手元と違えば譲る
async function walkOnce(deps: PeopleDeps, viewer: Viewer, pool: Pool) {
	const raw = await deps.kv.get(poolKey(viewer.member));
	const latest = raw ? (JSON.parse(raw) as Pool) : pool;
	if (
		latest.cursor !== pool.cursor ||
		latest.reactionsDone !== pool.reactionsDone
	)
		return;
	if (!latest.reactionsDone) await reactionsStep(deps, viewer, latest);
	else await fofStep(deps, viewer, latest);
	Object.assign(pool, latest); // その場で歩いたとき（defer 無し）は返す池にも反映する
}

// あなたのノートに反応した人: 自分の公開ノート 100 件のうち反応の多い 20 件の notes/reactions
async function reactionsStep(deps: PeopleDeps, viewer: Viewer, pool: Pool) {
	const me = viewer.member;
	const notes = await attempt(
		"reactions notes",
		async () =>
			(await deps.api(
				me.host,
				"users/notes",
				{ userId: me.userId, limit: 100 },
				viewer.token,
			)) as {
				id: string;
				visibility: string;
				reactions: Record<string, number>;
			}[],
	);
	const top = (notes ?? [])
		.filter((n) => n.visibility === "public")
		.map((n) => ({
			id: n.id,
			count: Object.values(n.reactions ?? {}).reduce((s, v) => s + v, 0),
		}))
		.filter((n) => n.count > 0)
		.sort((a, b) => b.count - a.count)
		.slice(0, REACTION_NOTES);
	const read = async (noteId: string) => {
		const rows = await attempt(
			`reactions ${noteId}`,
			async () =>
				(await deps.api(
					me.host,
					"notes/reactions",
					{ noteId, limit: 100 },
					viewer.token,
				)) as { user: PoolUser }[],
		);
		for (const r of rows ?? []) {
			if (r.user.id === me.userId) continue;
			upsertEntry(pool.entries, r.user, me.host, { reacted: 1 });
		}
	};
	for (let i = 0; i < top.length; i += PARALLEL)
		await Promise.all(top.slice(i, i + PARALLEL).map((n) => read(n.id)));
	pool.reactionsDone = true;
	await save(deps, viewer, pool);
}

// 2 ホップを FOF_STEP 人分歩く。友達 1 人の寄与はそのフォロー数で縮める（people-pool.ts の fofWeight）。
// 全員が拒まれたら（yamisskey のようにフォロー一覧の既定が非公開のサーバー）、残りは歩かない
async function fofStep(deps: PeopleDeps, viewer: Viewer, pool: Pool) {
	const me = viewer.member;
	const todo = pool.friends.slice(pool.cursor, pool.cursor + FOF_STEP);
	let forbidden = 0;
	const walk = async (friend: Pool["friends"][number]) => {
		let rows: { followee: PoolUser }[];
		try {
			rows = (await deps.api(
				me.host,
				"users/following",
				{ userId: friend.id, limit: 100 },
				viewer.token,
			)) as { followee: PoolUser }[];
		} catch (e) {
			const code = (e as { code?: string }).code;
			if (code === "FORBIDDEN") forbidden++;
			else
				console.error(`[people] pool fof ${friend.id}`, (e as Error).message);
			return;
		}
		const w = fofWeight(friend.followingCount);
		for (const r of rows) {
			const u = r.followee;
			if (u.id === me.userId) continue;
			const known = acctOf({ username: u.username, host: u.host ?? me.host });
			if (
				!pool.entries[known] &&
				Object.keys(pool.entries).length >= POOL_MAX_ENTRIES
			)
				continue;
			upsertEntry(pool.entries, u, me.host, { fof: w });
		}
	};
	for (let i = 0; i < todo.length; i += PARALLEL)
		await Promise.all(todo.slice(i, i + PARALLEL).map(walk));
	const allForbidden = todo.length >= 10 && forbidden === todo.length;
	if (allForbidden)
		console.error(
			`[people] pool fof: ${me.host} はフォロー一覧を見せないので 2 ホップをやめる`,
		);
	pool.cursor = allForbidden ? pool.friends.length : pool.cursor + todo.length;
	await save(deps, viewer, pool);
}
