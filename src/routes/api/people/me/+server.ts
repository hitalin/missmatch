import { json } from "@sveltejs/kit";
import { MAX_CHIPS, TRAITS, type Trait } from "$lib/people";
import { updateMember } from "$lib/server/members";
import { viewerFrom } from "$lib/server/people-routes";
import { GENRES, type Genre } from "$lib/types";
import type { RequestHandler } from "./$types";

// 「あなた」で、話したいこと（話題チップ）、カードにノートを出すか、カードに出さない帯を変える
export const PATCH: RequestHandler = async ({ request, cookies, platform }) => {
	const v = await viewerFrom(cookies, platform);
	if (v instanceof Response) return v;
	const body = (await request.json().catch(() => ({}))) as {
		chips?: unknown;
		profileOnly?: unknown;
		hiddenTraits?: unknown;
	};
	const member = { ...v.viewer.member };
	if (Array.isArray(body.chips)) {
		member.chips = body.chips
			.filter(
				(c): c is Genre =>
					typeof c === "string" && (GENRES as readonly string[]).includes(c),
			)
			.slice(0, MAX_CHIPS);
	}
	if (typeof body.profileOnly === "boolean")
		member.profileOnly = body.profileOnly;
	if (Array.isArray(body.hiddenTraits)) {
		member.hiddenTraits = body.hiddenTraits.filter(
			(t): t is Trait =>
				typeof t === "string" && (TRAITS as readonly string[]).includes(t),
		);
	}
	await updateMember(v.deps.kv, member);
	return json({ ok: true, member });
};
