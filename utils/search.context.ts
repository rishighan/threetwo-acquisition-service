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

/**
 * Open searches keyed by AirDC++ search instance id. `open` resolves with the context once the
 * search settles; the context is deleted then, so no state is shared between searches or kept.
 * Events for an unknown (finished, or another client's) instance id are ignored.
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
			const now = Date.now();
			return new Promise((done) => {
				open.set(id, {
					ctx: { wantKey, want, results: [], startedAt: now, settleAt: now },
					done,
				});
				touch(id);
			});
		},
		/** Add a result, or replace the one with the same id (an update), and push the settle time out. */
		add(instanceId: unknown, c: Candidate | null) {
			const entry = open.get(String(instanceId));
			if (!entry || !c) return;
			const { results } = entry.ctx;
			const i = c.id === undefined ? -1 : results.findIndex((r) => r.id === c.id);
			if (i === -1) results.push(c);
			else results[i] = c;
			touch(instanceId);
		},
		touch,
		size: () => open.size,
		/** Settle every open search now (service stop): clears all timers. */
		closeAll: () => Array.from(open.keys()).forEach(finish),
	};
};

export type SearchStore = ReturnType<typeof createSearchStore>;
