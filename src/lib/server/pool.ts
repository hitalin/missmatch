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
//   Explore（users: +updatedAt 3 ページ、+follower 1 ページ、pinned-users）
//   あなたをフォローしている人（users/followers）、あなたに反応した人（i/notifications）
//   あなたのフォロー先がフォローしている人（users/following を友達ごとに 1 ページ。FOF_STEP 人ずつ、応答の後ろで）
// 置くのは acct・id・数だけ。1 日で捨てる

export const POOL_TTL_SECONDS = 60 * 60 * 24;
export const FOF_STEP = 30; // 1 回のリクエストで歩く友達の数（Workers のサブリクエスト上限に収める）
const EXPLORE_ACTIVE_PAGES = 3;
const FOLLOWER_PAGES = 5;
const NOTIFICATION_PAGES = 3;
const NOTIFICATION_TYPES = ["reaction", "renote", "quote", "reply", "mention"];
const PARALLEL = 6;

const poolKey = (m: { host: string; userId: string }) =>
	`pool:v1:${m.host}:${m.userId}`;

export async function ensurePool(
	deps: PeopleDeps,
	viewer: Viewer,
): Promise<Pool> {
	const raw = await deps.kv.get(poolKey(viewer.member));
	const pool = raw ? (JSON.parse(raw) as Pool) : await buildBase(deps, viewer);
	if (pool.cursor < pool.friends.length) {
		const step = fofStep(deps, viewer, pool).catch((e) =>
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
		attempt("notifications", async () => {
			let untilId: string | undefined;
			for (let page = 0; page < NOTIFICATION_PAGES; page++) {
				const rows = (await call("i/notifications", {
					limit: 100,
					includeTypes: NOTIFICATION_TYPES,
					...(untilId ? { untilId } : {}),
				})) as { id: string; user?: PoolUser }[];
				for (const r of rows) if (r.user) add(r.user, { reacted: 1 });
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

// 2 ホップを FOF_STEP 人分歩く。友達 1 人の寄与はそのフォロー数で縮める（people-pool.ts の fofWeight）
async function fofStep(deps: PeopleDeps, viewer: Viewer, pool: Pool) {
	const me = viewer.member;
	const todo = pool.friends.slice(pool.cursor, pool.cursor + FOF_STEP);
	const walk = async (friend: Pool["friends"][number]) => {
		const rows = await attempt(
			`fof ${friend.id}`,
			async () =>
				(await deps.api(
					me.host,
					"users/following",
					{ userId: friend.id, limit: 100 },
					viewer.token,
				)) as { followee: PoolUser }[],
		);
		if (!rows) return;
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
	pool.cursor += todo.length;
	await save(deps, viewer, pool);
}
