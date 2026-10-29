<script lang="ts">
	import Icon from '$lib/components/Icon.svelte';
	import {
		ESTIMATE_TTL_MS,
		MAX_CHIPS,
		type Member,
		TRAIT_LABELS,
		type Trait,
		traitsOf
	} from '$lib/people';
	import type { DeckFilters } from '$lib/people-deck';
	import { GENRE_LABELS, GENRES, type Genre } from '$lib/types';

	// 人モードの「あなた」タブ。サーバー探しの Settings と同じ骨組み（見出し行 + 3 列のパネル）で、
	// 参加の状態・話したいこと・投稿のしかたの帯・カードに出すもの・探す側の条件・権限を 1 画面に収める。選択は 1 タップで決まる
	let {
		me,
		count,
		canFollow,
		filters,
		onfilters,
		onpatch,
		onleave
	}: {
		me: Member;
		count: number; // いまカードに出ている参加者の数（自分を含む）
		canFollow: boolean;
		filters: DeckFilters; // 探す側の条件（この端末だけ）
		onfilters: (f: DeckFilters) => void;
		onpatch: (patch: { chips?: Genre[]; profileOnly?: boolean; hiddenTraits?: Trait[] }) => void;
		onleave: () => void;
	} = $props();

	const ESTIMATED_MIN = 0.5; // ノートからの推定で「よく話す」と見なす確率
	const date = (t: number) => new Date(t).toLocaleDateString('ja-JP');
	const full = $derived(me.chips.length >= MAX_CHIPS);
	// 本人が選ばなかったときに使う、ノートからの推定（確率の高い順に 3 つ）
	const estimated = $derived(
		me.estimate
			? GENRES.filter((g) => (me.estimate?.genre[g] ?? 0) >= ESTIMATED_MIN)
					.sort((a, b) => (me.estimate?.genre[b] ?? 0) - (me.estimate?.genre[a] ?? 0))
					.slice(0, MAX_CHIPS)
			: []
	);
	const nextRead = $derived(me.estimate ? me.estimate.at + ESTIMATE_TTL_MS : null);
	// 投稿のしかた・Misskey の帯: 推定と事実から出るものを並べ、本人は出す/出さないだけ選ぶ（偽れないので事実として信用できる）
	const traits = $derived(traitsOf(me, Date.now()));
	const hiddenTraits = $derived(new Set(me.hiddenTraits ?? []));
	function toggleTrait(t: Trait) {
		const next = hiddenTraits.has(t)
			? (me.hiddenTraits ?? []).filter((x) => x !== t)
			: [...(me.hiddenTraits ?? []), t];
		onpatch({ hiddenTraits: next });
	}
	const setFilter = <K extends keyof DeckFilters>(k: K, v: DeckFilters[K]) =>
		onfilters({ ...filters, [k]: v });

	function toggleChip(g: Genre) {
		const next = me.chips.includes(g) ? me.chips.filter((c) => c !== g) : full ? me.chips : [...me.chips, g];
		if (next !== me.chips) onpatch({ chips: next });
	}
	const noteUrl = (id: string) => `https://${me.host}/notes/${id}`;
</script>

<section class="settings">
	<header class="head">
		<h1>あなた</h1>
		<p class="muted">
			{#if me.hidden}いまはカードに<b>出ていません</b>{:else if count <= 1}参加しているのは<b>まだあなただけ</b>です{:else}参加 <b>{count} 人</b>の 1 人としてカードに出ています{/if}
		</p>
		<button class="btn secondary leave" onclick={onleave}>やめる（記録を消す）</button>
	</header>

	<div class="col">
		<div class="panel block">
			<h2>参加しています</h2>
			<div class="who">
				<img class="avatar" src="https://{me.host}/avatar/@{encodeURIComponent(me.username)}" alt="" width="48" height="48" referrerpolicy="no-referrer" />
				<div class="names">
					<b>{me.name}</b>
					<small>@{me.username}<span class="host">@{me.host}</span></small>
				</div>
				<a class="chip ghost" href="https://{me.host}/@{me.username}" target="_blank" rel="noopener"><Icon name="external" size={13} /> Misskey で開く</a>
			</div>
			{#if me.hidden}
				<p class="warn">
					{me.hidden.kind === 'report' ? '通報を確認しているあいだ、カードに出していません。' : '内容の確認が必要なため、カードに出していません。'}
					{#each me.hidden.noteIds as id (id)}<a href={noteUrl(id)} target="_blank" rel="noopener">該当ノート</a> {/each}
				</p>
			{/if}
			{#if me.warning}
				<p class="warn">
					恋人・出会いを求めているように読めるノートが 1 件あります。消すと次の読み直しで警告が消えます。
					{#each me.warning.noteIds as id (id)}<a href={noteUrl(id)} target="_blank" rel="noopener">該当ノート</a> {/each}
				</p>
			{/if}
			<dl class="facts">
				<dt>参加した日</dt><dd>{date(me.joinedAt)}</dd>
				<dt>いまの参加者</dt><dd>{count} 人</dd>
			</dl>
		</div>
		<div class="panel block">
			<h2>読み取り <span class="muted small">7 日おきに読み直します</span></h2>
			<dl class="facts">
				<dt>読んだノート</dt>
				<dd>{#if me.estimate}{me.estimate.sampleCount} 件（{date(me.estimate.at)}）{:else}まだ読めていません{/if}</dd>
				<dt>次の読み直し</dt>
				<dd>{#if nextRead}{date(nextRead)} ごろ{:else}ノートが増えてから{/if}</dd>
				<dt>共通のフォロー先</dt>
				<dd>{#if me.followingPublic}計算します{:else}フォロー一覧が公開でないため計算しません{/if}</dd>
			</dl>
		</div>
	</div>

	<div class="col">
		<div class="panel block">
			<h2>話したいこと <span class="muted small">{me.chips.length} / {MAX_CHIPS} · カードに出ます</span></h2>
			<ul class="chips">
				{#each GENRES as g (g)}
					{@const on = me.chips.includes(g)}
					<li>
						<button class="chip" class:on aria-pressed={on} disabled={!on && full} title={!on && full ? `${MAX_CHIPS} つまでです` : undefined} onclick={() => toggleChip(g)}>
							{#if on}<Icon name="check" size={13} />{/if}{GENRE_LABELS[g]}
						</button>
					</li>
				{/each}
			</ul>
			{#if me.chips.length === 0}
				{#if estimated.length > 0}
					<p class="help">選ばないあいだは、ノートからの推定（{estimated.map((g) => GENRE_LABELS[g]).join('・')}）を使います。</p>
				{:else}
					<p class="help">選ばなければノートから推定します。</p>
				{/if}
			{:else if estimated.length > 0}
				<p class="help">ノートからの推定: {estimated.map((g) => GENRE_LABELS[g]).join('・')}</p>
			{/if}
		</div>
		<div class="panel block">
			<h2>投稿のしかた・Misskey の帯 <span class="muted small">ノートと Misskey の事実から。出すものだけ選ぶ</span></h2>
			{#if traits.length === 0}
				<p class="help">まだ帯はありません。ノートを 10 件以上読めると、返信の多さ・夜型・投稿量・画像・リノートの傾向が出ます。</p>
			{:else}
				<ul class="chips">
					{#each traits as t (t)}
						{@const on = !hiddenTraits.has(t)}
						<li>
							<button class="chip" class:on aria-pressed={on} title={on ? 'カードに出しています' : 'カードに出していません'} onclick={() => toggleTrait(t)}>
								{#if on}<Icon name="check" size={13} />{/if}{TRAIT_LABELS[t]}
							</button>
						</li>
					{/each}
				</ul>
				<p class="help">自己申告ではなく、読んだノートと Misskey の設定から決まります。外しても並びは変わりません。</p>
			{/if}
		</div>
	</div>

	<div class="col">
		<div class="panel block">
			<h2>カードに出すもの</h2>
			<div class="seg seg2" role="radiogroup" aria-label="カードに出すもの">
				<button role="radio" aria-checked={!me.profileOnly} class:on={!me.profileOnly} onclick={() => me.profileOnly && onpatch({ profileOnly: false })}>プロフィールとノート</button>
				<button role="radio" aria-checked={me.profileOnly} class:on={me.profileOnly} onclick={() => !me.profileOnly && onpatch({ profileOnly: true })}>プロフィールだけ</button>
			</div>
			{#if me.profileOnly}
				<p class="help">アバター・名前・bio・プロフィール欄・固定ノートだけを出します。</p>
			{:else if me.noteIds.length > 0}
				<p class="help">
					反応の多い {me.noteIds.length} 件を出します:
					{#each me.noteIds as id, i (id)}<a href={noteUrl(id)} target="_blank" rel="noopener">ノート {i + 1}</a>{i < me.noteIds.length - 1 ? ' · ' : ''}{/each}
				</p>
			{:else}
				<p class="help">出せる公開ノートがまだありません。増えると反応の多い 3 件を出します。</p>
			{/if}
		</div>
		<div class="panel block">
			<h2>出す人 <span class="muted small">この端末だけ。カードを集め直します</span></h2>
			<div class="field">
				<span class="label">サーバー</span>
				<div class="seg seg3" role="radiogroup" aria-label="サーバー">
					{#each [['any', 'すべて'], ['same', '同じサーバー'], ['other', '他のサーバー']] as [v, label] (v)}
						<button role="radio" aria-checked={filters.hosts === v} class:on={filters.hosts === v} onclick={() => setFilter('hosts', v as DeckFilters['hosts'])}>{label}</button>
					{/each}
				</div>
			</div>
			<div class="field">
				<span class="label">最近投稿した人</span>
				<div class="seg seg3" role="radiogroup" aria-label="最近投稿した人">
					{#each [[null, '問わない'], [30, '30 日以内'], [7, '7 日以内']] as [v, label] (label)}
						<button role="radio" aria-checked={filters.activeDays === v} class:on={filters.activeDays === v} onclick={() => setFilter('activeDays', v as DeckFilters['activeDays'])}>{label}</button>
					{/each}
				</div>
			</div>
			<div class="field">
				<span class="label">並びの優先</span>
				<div class="seg seg3" role="radiogroup" aria-label="並びの優先">
					{#each [['recommended', 'おすすめ'], ['fresh', '新しく参加'], ['active', '最近投稿']] as [v, label] (v)}
						<button role="radio" aria-checked={filters.priority === v} class:on={filters.priority === v} onclick={() => setFilter('priority', v as DeckFilters['priority'])}>{label}</button>
					{/each}
				</div>
			</div>
			<ul class="chips">
				<li><button class="chip" class:on={filters.locked} aria-pressed={filters.locked} onclick={() => setFilter('locked', !filters.locked)}>{#if filters.locked}<Icon name="check" size={13} />{/if}承認制のアカウントも出す</button></li>
				<li><button class="chip" class:on={filters.bots} aria-pressed={filters.bots} onclick={() => setFilter('bots', !filters.bots)}>{#if filters.bots}<Icon name="check" size={13} />{/if}bot も出す</button></li>
			</ul>
		</div>
		<div class="panel block">
			<h2>フォローの権限 <span class="muted small">{canFollow ? 'あり' : '無し'}</span></h2>
			{#if canFollow}
				<p class="help">「フォローする」で Misskey のフォローができます。<a href="https://{me.host}/settings/api" target="_blank" rel="noopener">Misskey の設定 &gt; API</a> からいつでも失効できます。</p>
			{:else}
				<p class="help">いいねだけならこのままで使えます。最初の「フォローする」のときに Misskey で確認します。</p>
			{/if}
		</div>
	</div>
</section>

<style>
	.settings {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.head {
		display: flex;
		align-items: baseline;
		gap: 12px;
		flex-wrap: wrap;
	}
	.head h1 {
		margin: 4px 0;
		font-size: 1.5rem;
		font-weight: 700;
	}
	.head p {
		margin: 0;
		font-size: 0.86rem;
	}
	.leave {
		margin-left: auto;
		padding: 6px 14px;
		font-size: 0.8rem;
	}
	.block {
		padding: 18px 20px;
		display: flex;
		flex-direction: column;
		gap: 12px;
		break-inside: avoid;
	}
	h2 {
		margin: 0;
		font-size: 1rem;
		display: flex;
		align-items: baseline;
		gap: 4px 8px;
		flex-wrap: wrap;
	}
	.small {
		font-size: 0.74rem;
		font-weight: 400;
	}
	.help {
		margin: -4px 0 0;
		font-size: 0.85rem;
		color: var(--fg-muted);
		line-height: 1.55;
	}
	.help a,
	.warn a {
		color: var(--accent-fg);
		font-weight: 700;
	}
	.warn {
		margin: 0;
		padding: 10px 14px;
		border-radius: var(--radius);
		background: var(--nope-soft);
		font-size: 0.85rem;
		line-height: 1.55;
		color: var(--nope);
		font-weight: 700;
	}
	/* 本人の行（サイドバーのアカウント行と同じ形。host を省略しない） */
	.who {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.avatar {
		width: 48px;
		height: 48px;
		border-radius: 50%;
		object-fit: cover;
		flex-shrink: 0;
	}
	.names {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		line-height: 1.25;
	}
	.names b {
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.names small {
		color: var(--fg-muted);
		font-size: 0.78rem;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.host {
		opacity: 0.6;
	}
	.who .chip {
		text-decoration: none;
		white-space: nowrap;
	}
	.facts {
		margin: 0;
		display: grid;
		grid-template-columns: auto 1fr;
		gap: 6px 14px;
		font-size: 0.86rem;
		line-height: 1.45;
	}
	.facts dt {
		color: var(--fg-muted);
		font-weight: 700;
		font-size: 0.78rem;
		white-space: nowrap;
	}
	.facts dd {
		margin: 0;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.label {
		font-size: 0.74rem;
		font-weight: 700;
		color: var(--fg-muted);
	}
	/* 単一選択: Settings と同じピル型のトラック */
	.seg {
		display: grid;
		gap: 4px;
		padding: 4px;
		border-radius: 999px;
		background: var(--panel-2);
		box-shadow: inset 0 0 0 1px var(--border);
	}
	.seg2 {
		grid-template-columns: 1fr 1fr;
	}
	.seg3 {
		grid-template-columns: 1fr 1fr 1fr;
	}
	.seg button {
		white-space: nowrap;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		border: none;
		background: none;
		border-radius: 999px;
		padding: 8px 8px;
		font-size: 0.84rem;
		font-weight: 700;
		color: var(--fg-muted);
		cursor: pointer;
		transition: color 0.15s;
	}
	.seg button:hover:not(.on) {
		color: var(--fg);
	}
	.seg button.on {
		background: var(--accent-grad);
		color: #fff;
		box-shadow: var(--shadow-accent);
	}
	.chips {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.chips .chip {
		padding: 6px 13px;
		font-size: 0.8rem;
	}
	.chips .chip:disabled {
		opacity: 0.45;
		cursor: not-allowed;
		transform: none;
		border-color: var(--border);
	}
	/* モバイルは 1 列。デスクトップは Settings と同じ 3 列で 1 画面に収める */
	.col {
		display: contents;
	}
	@media (min-width: 900px) {
		.settings {
			display: grid;
			grid-template-columns: repeat(3, minmax(0, 1fr));
			align-items: start;
			gap: 14px 18px;
		}
		.head {
			grid-column: 1 / -1;
		}
		.col {
			display: flex;
			flex-direction: column;
			gap: 16px;
		}
	}
</style>
