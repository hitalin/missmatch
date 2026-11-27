<script lang="ts">
	import { untrack } from 'svelte';
	import type { AuthUser } from '$lib/auth';
	import { MAX_INTENT_LENGTH } from '$lib/intent';
	import type { Member, Trait } from '$lib/people';
	import type { DeckFilters, Relation } from '$lib/people-deck';
	import { peopleStore } from '$lib/people-store.svelte';
	import type { Card } from '$lib/server/deck';
	import type { Genre } from '$lib/types';
	import Discover from './Discover.svelte';
	import Spinner from './Spinner.svelte';
	import Icon from './Icon.svelte';
	import PeopleLanding from './PeopleLanding.svelte';
import PeopleSettings from './PeopleSettings.svelte';
	import PersonCard from './PersonCard.svelte';
	import PeopleGrid from './PeopleGrid.svelte';
	import PersonDetails from './PersonDetails.svelte';
	import SearchBar from './SearchBar.svelte';
	import PromptBox from './PromptBox.svelte';
	import type { Tab } from './Shell.svelte';

	// 人モード（docs/PEOPLE.md v6.7）。サーバー探しと同じデッキ UI で、参加者と「本人のサーバーが知る人」のカードをスワイプする。
	// ログイン = 参加。言葉で絞れる（参加者はノートの推定、池の人は bio と固定ノート）。右 = いいね（ブラウザだけ）、「フォローする」が Misskey でのフォロー、相互フォローでマッチ
	let {
		tab,
		user,
		onlogin,
		mode,
		onmode,
		query = '',
		turns = [],
		onsearch,
		onrefine,
		ondrop,
		onclear
	}: {
		tab: Tab;
		user: AuthUser | null;
		onlogin: () => void;
		mode: 'server' | 'people';
		onmode: (m: 'server' | 'people') => void;
		// 言葉はサーバー探しと同じ検索セッション（+page.svelte）が持つ。query が最初の言葉、turns が絞り込み
		query?: string;
		turns?: string[];
		onsearch: (text: string) => void;
		onrefine: (text: string) => void;
		ondrop: (index: number) => void;
		onclear: () => void; // 言葉を消してランディングへ
	} = $props();

	type Status = {
		count: number;
		cap: number;
		avatars: { host: string; username: string }[];
		me: Member | null;
		self: { preventAiLearning: boolean } | null;
		canFollow: boolean;
	};
	const PENDING_KEY = 'missmatch:people:pending'; // ログインをまたいで持ち越す言葉
	let status = $state<Status | null>(null);
	let joinError = $state('');
	let joining = false;
	const allTurns = $derived([query, ...turns].filter((t) => t.length > 0));
	let browseAll = $state(false); // 言葉なしで見る（参加者 + 本人のサーバーが知る人）
	const browsing = $derived(query.length > 0 || browseAll); // 言葉があるか「言葉なしで見る」ならデッキ、無ければランディング
	let cards = $state.raw<Card[]>([]);
	let refused = $state(false);
	let deckGen = $state(0);
	let deckLoading = $state(false);
	let deckError = $state('');
	let draft = $state('');
	let matches = $state<{ acct: string; host: string; username: string; name: string }[]>([]);
	let newMatches = $state<typeof matches>([]);
	let relations = $state<Record<string, Relation>>({});

	const REASONS: Record<string, string> = {
		seeking: '恋人・出会いを求める内容が自己紹介やノートにあるため参加できません。',
		ads: '宣伝が中心のアカウントは参加できません。',
		banned: '参加できません。',
		cap: 'いまは参加の上限に達しています。',
		'server-cap': 'あなたのサーバーからの参加がいまは上限です。'
	};
	const avatar = (host: string, username: string) => `https://${host}/avatar/@${encodeURIComponent(username)}`;

	async function loadStatus() {
		try {
			const res = await fetch('/api/people/status');
			if (res.ok) status = (await res.json()) as Status;
		} catch {
			// 人数などが取れなくてもランディングは出す
		}
	}
	// ログイン = 参加。条件を満たさないときだけ理由を出す
	async function autoJoin(): Promise<boolean> {
		if (joining) return false;
		joining = true;
		joinError = '';
		try {
			const res = await fetch('/api/people/join', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ chips: [], profileOnly: false })
			});
			const r = (await res.json()) as { ok?: boolean; reason?: string; noteIds?: string[] };
			if (!res.ok || !r.ok) {
				joinError = REASONS[r.reason ?? ''] ?? '参加できませんでした。時間をおいて試してください。';
				if (r.noteIds?.length) joinError += ` 該当ノート: ${r.noteIds.map((id) => `https://${user?.host}/notes/${id}`).join(' ')}`;
				return false;
			}
			await loadStatus();
			return true;
		} catch {
			joinError = '通信に失敗しました';
			return false;
		} finally {
			joining = false;
		}
	}
	async function loadDeck() {
		deckLoading = true;
		deckError = '';
		try {
			const res = await fetch('/api/people/deck', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					exclude: peopleStore.excluded,
					turns: allTurns,
					liked: peopleStore.liked.slice(0, 50).map((p) => p.acct),
					passed: peopleStore.passed.slice(0, 50).map((p) => p.acct),
					filters: peopleStore.filters
				})
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const d = (await res.json()) as { cards: Card[]; count: number; refused: boolean };
			cards = d.cards;
			refused = d.refused;
			deckGen += 1;
		} catch (e) {
			deckError = e instanceof Error ? e.message : String(e);
		} finally {
			deckLoading = false;
		}
	}
	async function loadMatches() {
		try {
			const res = await fetch('/api/people/matches', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ liked: peopleStore.liked.map((p) => p.acct) })
			});
			if (!res.ok) return;
			matches = ((await res.json()) as { matches: typeof matches }).matches;
			const seen = new Set(peopleStore.seenMatches);
			newMatches = matches.filter((m) => !seen.has(m.acct));
		} catch {
			// マッチの確認は失敗しても画面を壊さない
		}
	}
	async function loadRelations() {
		const accts = peopleStore.liked.map((p) => p.acct).slice(0, 100);
		if (accts.length === 0) return;
		try {
			const res = await fetch('/api/people/relations', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ accts })
			});
			if (res.ok) relations = (await res.json()) as Record<string, Relation>;
		} catch {
			// 状態が取れなくても一覧は出す
		}
	}

	// 言葉を送る: 未ログインなら言葉を持ち越してログインへ。参加していなければ参加してから探す
	async function search(text: string) {
		if (!user) {
			sessionStorage.setItem(PENDING_KEY, text);
			onlogin();
			return;
		}
		if (!status?.me && !(await autoJoin())) return;
		browseAll = false;
		onsearch(text);
	}
	// 言葉なしで見る: 参加者と、本人のサーバーが知る人（池）を並び順だけで（言葉があれば両方を言葉で絞る）
	const BROWSE_KEY = 'missmatch:people:browse';
	async function browse() {
		if (!user) {
			sessionStorage.setItem(BROWSE_KEY, '1');
			onlogin();
			return;
		}
		if (!status?.me && !(await autoJoin())) return;
		browseAll = true;
	}
	function clear() {
		browseAll = false;
		onclear();
	}
	// 打つ手が止まったら希望の読み取りを先に始める（結果は言葉ごとに 7 日キャッシュされ、送ったときに効く）
	const prefetched = new Set<string>();
	function prefetchIntent(turns: string[]) {
		const key = turns.join('\n');
		if (!status?.me || key.length < 2 || prefetched.has(key)) return;
		prefetched.add(key);
		fetch('/api/people/intent', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ turns })
		}).catch(() => prefetched.delete(key));
	}
	function refine(text: string) {
		const t = text.trim().slice(0, MAX_INTENT_LENGTH);
		if (!t) return;
		draft = '';
		onrefine(t);
	}
	// 言葉の並び（送る・足す・外す・過去の検索を開く）か探す側の条件が変わったら、参加済みならデッキを集め直す。
	// peopleStore はいいね・よくないねのたびに状態を差し替えるので、鍵が本当に変わったときだけ（スワイプで集め直さない）
	let deckKey = '';
	$effect(() => {
		const key = allTurns.join('\n') + JSON.stringify(peopleStore.filters) + String(browseAll);
		if (!browsing || !status?.me) return;
		untrack(() => {
			if (key === deckKey) return;
			deckKey = key;
			cards = [];
			refused = false;
			loadDeck();
		});
	});

	$effect(() => {
		void user;
		loadStatus();
	});
	// ログイン直後: 持ち越した言葉があれば参加して探す。無くても参加だけはしておく（ログイン = 参加）
	$effect(() => {
		if (!user || !status || status.me) return;
		const pending = sessionStorage.getItem(PENDING_KEY);
		sessionStorage.removeItem(PENDING_KEY);
		const wantBrowse = sessionStorage.getItem(BROWSE_KEY) === '1';
		sessionStorage.removeItem(BROWSE_KEY);
		if (pending) search(pending);
		else if (wantBrowse) browse();
		else autoJoin();
	});
	// 参加が確認できたら・タブを変えたらマッチを確認する。デッキは言葉を送ったときなど明示の操作でだけ集める
	// （cards や deckLoading をここで読むと、カードが 0 枚のとき集め直しが止まらない）
	$effect(() => {
		if (!status?.me) return;
		const t = tab;
		untrack(() => {
			if (t === 'likes') loadRelations();
			loadMatches();
		});
	});

	async function leave() {
		if (!confirm('参加をやめて、記録を消します。フォロー関係は Misskey にそのまま残ります。')) return;
		await fetch('/api/people/leave', { method: 'POST' });
		cards = [];
		await loadStatus();
	}
	// 「あなた」の変更は先に画面へ反映し、保存に失敗したら戻す
	async function patchMe(patch: { chips?: Genre[]; profileOnly?: boolean; hiddenTraits?: Trait[] }) {
		if (!status?.me) return;
		const before = status.me;
		status = { ...status, me: { ...before, ...patch } };
		try {
			const res = await fetch('/api/people/me', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(patch)
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const { member } = (await res.json()) as { member: Member };
			if (status) status = { ...status, me: member };
		} catch {
			if (status) status = { ...status, me: before };
		}
	}

	// 「フォローする」。権限が無ければ MiAuth で write:following を足して取り直す（step-up）
	async function follow(card: { acct: string; isLocked?: boolean }): Promise<{ ok: boolean; message: string }> {
		if (!status?.canFollow) {
			const res = await fetch('/api/auth/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ host: user?.host, scope: 'follow', next: '/?mode=people' })
			});
			const d = (await res.json()) as { url?: string; error?: string };
			if (d.url) {
				window.location.href = d.url;
				return { ok: true, message: 'Misskey でフォローの権限を許可してください' };
			}
			return { ok: false, message: d.error ?? '権限を取得できませんでした' };
		}
		const res = await fetch('/api/people/follow', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ acct: card.acct })
		});
		const r = (await res.json()) as { ok: boolean; pending?: boolean; reason?: string };
		if (r.ok) {
			loadRelations();
			return { ok: true, message: r.pending ? 'フォローをリクエストしました' : 'フォローしました（1 分以内なら いいね一覧から取り消せます）' };
		}
		const msg: Record<string, string> = {
			cooldown: '同じ人へのフォローは 1 日 1 回までです',
			rate: '1 時間にフォローできる数を超えました',
			blocked: 'この人にはフォローできません',
			failed: 'フォローできませんでした'
		};
		return { ok: false, message: msg[r.reason ?? ''] ?? 'フォローできませんでした' };
	}
	async function unfollow(acct: string) {
		const res = await fetch('/api/people/unfollow', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ acct })
		});
		const r = (await res.json()) as { ok: boolean; reason?: string };
		if (r.ok) loadRelations();
		else alert(r.reason === 'too-late' ? '1 分を過ぎたので、Misskey 側で解除してください' : '取り消せませんでした');
	}
	async function reportCard(card: Card, kind: string): Promise<string> {
		const res = await fetch('/api/people/report', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ acct: card.acct, kind })
		});
		const r = (await res.json()) as { ok: boolean; hidden?: boolean; reason?: string };
		if (r.ok) return r.hidden ? '通報を受け付け、カードから外しました' : '通報を受け付けました';
		return r.reason === 'duplicate' ? 'この人はすでに通報しています' : r.reason === 'rate' ? '今日の通報の上限です' : '通報できませんでした';
	}
	const who = (c: Card) => ({ name: c.name, username: c.username, host: c.host });
	function relationLabel(r: Relation | undefined, locked: boolean): string {
		if (!r) return '';
		if (r.isFollowing && r.isFollowed) return '相互フォロー';
		if (r.isFollowing) return 'フォロー中';
		if (r.hasPendingFollowRequestFromYou) return 'リクエスト送信済み';
		if (r.isFollowed) return 'あなたをフォローしています';
		return locked ? '未フォロー（承認制）' : '未フォロー';
	}
</script>

{#if tab === 'discover' && !browsing}
	<PeopleLanding {mode} {onmode} loggedIn={!!user} count={status?.count ?? null} error={joinError} aiNote={status?.self?.preventAiLearning ?? false} onsubmit={search} onbrowse={browse} onsettle={(t) => prefetchIntent([t])} />
{:else if !status?.me}
	<section class="panel block"><p class="muted">{joinError || '参加すると、ここに' + (tab === 'likes' ? 'いいねした人' : tab === 'passed' ? 'よくないねした人' : 'あなたの参加状態') + 'が出ます。'}</p></section>
{:else if tab === 'discover'}
	{#if allTurns.length > 0}
		<SearchBar {turns} reading={deckLoading} {ondrop} />
	{:else}
		<p class="browse-note">言葉なしで見ています: 参加者と、あなたのサーバーが知っている人（フォロワー・反応した人・友達のフォロー先・サーバーのおすすめ）。<button class="link" onclick={clear}>言葉で探す</button></p>
	{/if}
	{#if deckLoading && cards.length === 0}
		<div class="loading"><Spinner label="カードを集めています" /><p class="muted">Clef で読み取り中</p></div>
	{:else if deckError}
		<p class="banner">カードを取得できません（{deckError}）。<button class="link" onclick={loadDeck}>再試行</button></p>
	{:else if refused}
		<div class="panel block"><p>この言葉では探せません。話題や趣味、話し方を手がかりにしてください。</p><button class="btn secondary" onclick={clear}>言葉を消す</button></div>
	{:else}
		{#key deckGen}
			<Discover
				items={cards}
				keyOf={(c) => c.acct}
				labelOf={(c) => c.name}
				total={cards.length}
				onlike={(c) => peopleStore.like(c.acct, who(c))}
				onpass={(c) => peopleStore.pass(c.acct, who(c))}
				onundo={(c, action) => (action === 'like' ? peopleStore.unlike(c.acct) : peopleStore.restore(c.acct))}
				onexhausted={loadDeck}
				onsettings={loadDeck}
				emptyTitle={allTurns.length > 0 ? 'この言葉に合う人はいまはいません' : 'いまは出せる人がいません'}
				emptyHint={allTurns.length > 0 ? '言葉を変えるか消すと出ます。あなたのサーバーが知っている人は bio と固定ノートで、参加者はノートから推定した話題で絞っています。' : 'Misskey でフォローや反応が増えると、その周りの人が出ます。'}
				doneTitle="今日のカードは見終わりました"
				doneHint="いいねした人は いいね タブから Misskey でフォローできます。"
				settingsLabel="もう一度集める"
				busy={deckLoading ? (allTurns.at(-1) ?? '') : ''}
			>
				{#snippet card(c, eager)}<PersonCard card={c} {eager} />{/snippet}
				{#snippet details(c, full, like)}
					<PersonDetails card={c} {full} canFollow={status?.canFollow ?? false} onfollow={follow} onreport={reportCard} onlike={full ? like : undefined} />
				{/snippet}
				{#snippet composer()}
					<PromptBox bind:value={draft} label={allTurns.length > 0 ? '言葉を足して絞る' : '言葉で探す'} placeholder={allTurns.length > 0 ? '言葉を足して絞る（例: 深夜によく起きている人）' : '言葉で探す（例: 深夜に小説の話をしたい）'} onsubmit={allTurns.length > 0 ? refine : search} onsettle={(t) => prefetchIntent([...allTurns, t])}>
						{#snippet left()}<span>参加 {status?.count ?? 0} 人 · いいね {peopleStore.liked.length}</span>{/snippet}
					</PromptBox>
				{/snippet}
			</Discover>
		{/key}
	{/if}
{:else if tab === 'likes'}
	<PeopleGrid people={peopleStore.liked} {relations} canFollow={status.canFollow} onremove={(a) => peopleStore.unlike(a)} onfollow={follow} onunfollow={unfollow} onreport={reportCard} />
	{#if matches.length > 0}
		<section class="list">
			<h2>マッチ <span class="muted small">{matches.length} 人</span></h2>
			<ul class="people">
				{#each matches as m (m.acct)}
					<li class="person">
						<img src={avatar(m.host, m.username)} alt="" width="44" height="44" referrerpolicy="no-referrer" loading="lazy" />
						<div class="names"><b>{m.name}</b><small>@{m.username}@{m.host}</small><small class="state">相互フォロー</small></div>
						<div class="ops">
							<a class="chip on" href="https://{m.host}/@{m.username}" target="_blank" rel="noopener">プロフィールを見る</a>
							{#if user}<a class="chip ghost" href="https://{user.host}/@{m.username}@{m.host}" target="_blank" rel="noopener">自分のサーバーで開く</a>{/if}
						</div>
					</li>
				{/each}
			</ul>
		</section>
	{/if}
{:else if tab === 'passed'}
	<PeopleGrid people={peopleStore.passed} mode="passed" onremove={(a) => peopleStore.restore(a)} onfollow={follow} onunfollow={unfollow} onreport={reportCard} />
{:else}
	<PeopleSettings
		me={status.me}
		count={status.count}
		filters={peopleStore.filters}
		onfilters={(f: DeckFilters) => peopleStore.setFilters(f)}
		onpatch={patchMe}
		onleave={leave}
	/>
{/if}

{#if newMatches.length > 0}
	<div class="overlay" role="dialog" aria-modal="true" aria-label="マッチしました">
		<div class="box">
			<p class="big"><Icon name="heart" size={44} filled /></p>
			<h2>マッチしました</h2>
			<ul class="people">
				{#each newMatches as m (m.acct)}
					<li class="person">
						<img src={avatar(m.host, m.username)} alt="" width="44" height="44" referrerpolicy="no-referrer" />
						<div class="names"><b>{m.name}</b><small>@{m.username}@{m.host}</small></div>
						<div class="ops"><a class="chip on" href="https://{m.host}/@{m.username}" target="_blank" rel="noopener">プロフィールを見る</a></div>
					</li>
				{/each}
			</ul>
			<button class="btn primary" onclick={() => { peopleStore.markMatchesSeen(newMatches.map((m) => m.acct)); newMatches = []; }}>閉じる</button>
		</div>
	</div>
{/if}

<style>
	.loading {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 10px;
	}
	.browse-note {
		margin: 0 0 10px;
		padding: 8px 12px;
		border-radius: var(--radius);
		background: var(--panel-2);
		font-size: 0.8rem;
		color: var(--fg-muted);
	}
	.banner {
		margin: 0 0 10px;
		padding: 10px 14px;
		border-radius: var(--radius);
		background: var(--nope-soft);
		font-size: 0.86rem;
	}
	.link {
		border: none;
		background: none;
		padding: 0;
		color: var(--accent-fg);
		font-weight: 700;
		cursor: pointer;
		text-decoration: underline;
	}
	.block {
		padding: 18px 20px;
		display: flex;
		flex-direction: column;
		gap: 12px;
		max-width: 560px;
		margin: 0 auto;
		width: 100%;
	}
	h2 {
		margin: 0;
		font-size: 1.05rem;
	}
	p {
		margin: 0;
		font-size: 0.9rem;
		line-height: 1.6;
	}
	.small {
		font-size: 0.78rem;
		font-weight: 400;
	}
	.list {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.people {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.person {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 10px 12px;
		border-radius: var(--radius);
		background: var(--panel);
		border: 1px solid var(--border);
	}
	.person img {
		border-radius: 50%;
		object-fit: cover;
	}
	.names {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		line-height: 1.25;
	}
	.names small {
		color: var(--fg-muted);
		font-size: 0.74rem;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.names .state {
		color: var(--accent-fg);
		font-weight: 700;
	}
	.ops {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		justify-content: flex-end;
	}
	.ops .chip {
		text-decoration: none;
	}
	.overlay {
		position: fixed;
		inset: 0;
		z-index: 80;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 16px;
		background: var(--love-grad);
	}
	.box {
		width: min(100%, 420px);
		padding: 24px;
		border-radius: var(--radius-lg);
		background: var(--panel);
		display: flex;
		flex-direction: column;
		gap: 14px;
		text-align: center;
		box-shadow: var(--shadow-lg);
	}
	.box .big {
		color: var(--love);
	}
	.box .people {
		text-align: left;
	}
</style>
