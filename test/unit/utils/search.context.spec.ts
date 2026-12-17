import { createSearchStore } from "../../../utils/search.context";
import type { Candidate, WantRecord } from "../../../utils/wanted.search.utils";

const want: WantRecord = { wanted: { volume: { name: "Batman" }, issue: { issueNumber: "12" } } };
const dc = (title: string, id?: string): Candidate => ({ source: "dc++", title, id });

describe("createSearchStore", () => {
	beforeEach(() => jest.useFakeTimers({ now: 0 }));
	afterEach(() => jest.useRealTimers());

	it("settles after settleMs without results, then forgets the context", async () => {
		const store = createSearchStore(10_000, 60_000);
		const settled = jest.fn();
		store.open(1, "comicvine:1:12", want).then(settled);
		expect(store.size()).toBe(1);
		await jest.advanceTimersByTimeAsync(9_999);
		expect(settled).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		expect(settled).toHaveBeenCalledWith({
			wantKey: "comicvine:1:12",
			want,
			results: [],
			startedAt: 0,
			settleAt: 10_000,
		});
		expect(store.size()).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});

	it("each result pushes the settle time out", async () => {
		const store = createSearchStore(10_000, 60_000);
		const p = store.open("a", "k", want);
		await jest.advanceTimersByTimeAsync(8_000);
		store.add("a", dc("Batman 012 (2012).cbz", "t1"));
		await jest.advanceTimersByTimeAsync(8_000);
		store.touch("a"); // searchesSent
		await jest.advanceTimersByTimeAsync(9_999);
		expect(store.size()).toBe(1);
		await jest.advanceTimersByTimeAsync(1);
		const ctx = await p;
		expect(ctx.results).toEqual([dc("Batman 012 (2012).cbz", "t1")]);
		expect(ctx.settleAt).toBe(26_000);
	});

	it("never stays open past maxMs, however many results arrive", async () => {
		const store = createSearchStore(10_000, 60_000);
		const settled = jest.fn();
		store.open(1, "k", want).then(settled);
		for (let t = 0; t < 59; t += 1) {
			store.add(1, dc(`Batman 012 v${t}.cbz`, `t${t}`));
			// eslint-disable-next-line no-await-in-loop
			await jest.advanceTimersByTimeAsync(1_000);
		}
		expect(settled).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1_000);
		expect(settled).toHaveBeenCalledTimes(1);
		expect(settled.mock.calls[0][0].results).toHaveLength(59);
		expect(store.size()).toBe(0);
	});

	it("keeps results per search: another instance's or an unknown id's results never mix in", async () => {
		const store = createSearchStore(10_000, 60_000);
		const a = store.open(1, "want-a", want);
		const b = store.open("2", "want-b", want);
		store.add("1", dc("A.cbz", "x")); // ids compare as strings: 1 and "1" are the same search
		store.add(2, dc("B.cbz", "y"));
		store.add(3, dc("stray.cbz", "z"));
		store.add(undefined, dc("untagged.cbz"));
		await jest.advanceTimersByTimeAsync(10_000);
		expect((await a).results.map((r) => r.title)).toEqual(["A.cbz"]);
		expect((await b).results.map((r) => r.title)).toEqual(["B.cbz"]);
		store.add(1, dc("late.cbz")); // after settle: ignored, nothing re-created
		expect(store.size()).toBe(0);
	});

	it("an update replaces the result with the same id; a null result is ignored", async () => {
		const store = createSearchStore(10_000, 60_000);
		const p = store.open(1, "k", want);
		store.add(1, { ...dc("Batman 012.cbz", "t1"), size: 1 });
		store.add(1, { ...dc("Batman 012.cbz", "t1"), size: 2 });
		store.add(1, null);
		await jest.advanceTimersByTimeAsync(10_000);
		expect((await p).results).toEqual([{ ...dc("Batman 012.cbz", "t1"), size: 2 }]);
	});

	it("closeAll settles every open search now and clears its timers", async () => {
		const store = createSearchStore(10_000, 60_000);
		const a = store.open(1, "a", want);
		const b = store.open(2, "b", want);
		store.closeAll();
		await expect(Promise.all([a, b])).resolves.toHaveLength(2);
		expect(store.size()).toBe(0);
		expect(jest.getTimerCount()).toBe(0);
	});
});
