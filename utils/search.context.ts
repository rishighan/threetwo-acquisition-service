import type { Candidate, WantRecord } from "./wanted.search.utils";

/** One open DC++ search: the want it was sent for and the results that came back for it. */
export interface SearchContext {
	wantKey: string;
	want: WantRecord;
	results: Candidate[];
	startedAt: number;
	/** The search settles at this time unless another result arrives first. */
	settleAt: number;
}

/** A search settles when no result has arrived for this long (env SEARCH_SETTLE_MS). */
export const SETTLE_MS = 10_000;
/** A search never stays open longer than this, however many results arrive (env SEARCH_MAX_WAIT_MS). */
export const MAX_WAIT_MS = 60_000;
/** Results can arrive before `open` (core forwards them before it replies with the id): kept this long. */
export const EARLY_MS = 5_000;
/** Bounds on what is kept for not-yet-open ids: other clients' searches also arrive here. */
export const EARLY_MAX_IDS = 50;
export const EARLY_MAX_RESULTS = 500;

/**
 * Open searches keyed by AirDC++ search instance id. `open` resolves with the context once the
 * search settles; the context is deleted then, so no state is shared between searches or kept.
 * Results for an unknown instance id are kept for EARLY_MS (bounded) and handed to `open` if it comes;
 * otherwise (a finished search, or another client's) they are dropped.
 */
export const createSearchStore = (settleMs = SETTLE_MS, maxMs = MAX_WAIT_MS) => {
	const open = new Map<
		string,
		{
			ctx: SearchContext;
			timer?: ReturnType<typeof setTimeout>;
			done: (c: SearchContext) => void;
		}
	>();
	const early = new Map<string, { results: Candidate[]; timer: ReturnType<typeof setTimeout> }>();

	const dropEarly = (id: string) => {
		clearTimeout(early.get(id)?.timer);
		early.delete(id);
	};

	/** Add a result, or replace the one with the same id (an update). */
	const put = (results: Candidate[], c: Candidate) => {
		const i = c.id === undefined ? -1 : results.findIndex((r) => r.id === c.id);
		if (i === -1) results.push(c);
		else results[i] = c;
	};

	const keepEarly = (id: string, c: Candidate) => {
		let entry = early.get(id);
		if (!entry && early.size < EARLY_MAX_IDS) {
			entry = { results: [], timer: setTimeout(() => early.delete(id), EARLY_MS) };
			early.set(id, entry);
		}
		if (entry && entry.results.length < EARLY_MAX_RESULTS) put(entry.results, c);
	};

	const finish = (id: string) => {
		const entry = open.get(id);
		if (!entry) return;
		clearTimeout(entry.timer);
		open.delete(id);
		entry.done(entry.ctx);
	};

	/** Push settleAt out and re-arm the timer, never past startedAt + maxMs. */
	const touch = (instanceId: unknown) => {
		const id = String(instanceId);
		const entry = open.get(id);
		if (!entry) return;
		const now = Date.now();
		entry.ctx.settleAt = Math.min(now + settleMs, entry.ctx.startedAt + maxMs);
		clearTimeout(entry.timer);
		entry.timer = setTimeout(() => finish(id), entry.ctx.settleAt - now);
	};

	return {
		open(instanceId: unknown, wantKey: string, want: WantRecord): Promise<SearchContext> {
			const id = String(instanceId);
			finish(id); // an id is never reused while open; if it were, the old search ends here
			const results = early.get(id)?.results ?? [];
			dropEarly(id);
			const now = Date.now();
			return new Promise((done) => {
				open.set(id, {
					ctx: { wantKey, want, results, startedAt: now, settleAt: now },
					done,
				});
				touch(id);
			});
		},
		/** Add a result (an update replaces the same id) and push the settle time out; an unknown id's is kept early. */
		add(instanceId: unknown, c: Candidate | null) {
			const id = String(instanceId);
			const entry = open.get(id);
			if (!c || instanceId == null) return;
			if (entry) {
				put(entry.ctx.results, c);
				touch(id);
			} else keepEarly(id, c);
		},
		touch,
		size: () => open.size,
		/** Settle every open search now and drop early results (service stop): clears all timers. */
		closeAll: () => {
			Array.from(open.keys()).forEach(finish);
			Array.from(early.keys()).forEach(dropEarly);
		},
	};
};

export type SearchStore = ReturnType<typeof createSearchStore>;
