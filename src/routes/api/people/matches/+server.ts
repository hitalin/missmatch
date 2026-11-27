import { json } from "@sveltejs/kit";
import { matchesFor } from "$lib/server/deck";
import { viewerFrom } from "$lib/server/people-routes";
import type { RequestHandler } from "./$types";

// マッチ = （参加者 ∪ いいねした人）∩ 自分のフォロー ∩ 自分のフォロワー（Misskey の事実だけで決まる）。
// いいねした人はブラウザが持つので acct を送る（池の人はサーバーに記録が無い）
export const POST: RequestHandler = async ({ request, cookies, platform }) => {
	const v = await viewerFrom(cookies, platform);
	if (v instanceof Response) return v;
	const body = (await request.json().catch(() => ({}))) as { liked?: unknown };
	const liked = (Array.isArray(body.liked) ? body.liked : [])
		.filter((a): a is string => typeof a === "string")
		.map((a) => a.toLowerCase())
		.slice(0, 500);
	try {
		return json({ matches: await matchesFor(v.deps, v.viewer, liked) });
	} catch (e) {
		console.error("[people/matches]", e);
		return json({ error: "failed" }, { status: 502 });
	}
};
