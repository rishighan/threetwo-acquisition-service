import { fetchVolumeIssues, isSeriesWant, MAX_PAGES, toVolumeIssue } from "../../../utils/series.expand.utils";

describe("toVolumeIssue", () => {
	it.each([
		["ComicVine", { id: 101, issue_number: "1", cover_date: "2012-03-01", name: "x" }, { id: 101, issueNumber: "1", coverDate: "2012-03-01" }],
		["Metron (raw API)", { id: "7", number: "12", cover_date: "2099-01-01" }, { id: 7, issueNumber: "12", coverDate: "2099-01-01" }],
		["Metron (typed)", { id: 7, issueNumber: "12" }, { id: 7, issueNumber: "12" }],
		["GCD", { id: 9, issueNumber: "3", keyDate: "1990-05-00", variantOfId: null }, { id: 9, issueNumber: "3", coverDate: "1990-05-00" }],
		["GCD publication date only", { id: 9, issueNumber: "3", publicationDate: "May 1990" }, { id: 9, issueNumber: "3", coverDate: "May 1990" }],
		["no number", { id: 5 }, { id: 5, issueNumber: "" }],
	])("normalises %s", (_n, raw, out) => {
		expect(toVolumeIssue(raw)).toEqual(out);
	});

	it.each([
		["no id", { issue_number: "1" }],
		["empty id", { id: "" }],
		["non-numeric id", { id: "abc" }],
		["a GCD variant", { id: 9, issueNumber: "3", variantOfId: 8 }],
		["null", null],
	])("drops %s", (_n, raw) => {
		expect(toVolumeIssue(raw)).toBeNull();
	});
});

describe("fetchVolumeIssues", () => {
	const issue = (id: number) => ({ id, issue_number: String(id) });

	it("ComicVine: pages of 100 by offset until total is reached", async () => {
		const call = jest.fn(async (_a: string, p: any) => ({ total: 150, issues: p.offset === 0 ? new Array(100).fill(issue(1)) : [issue(2)] }));
		const out = await fetchVolumeIssues(call, "comicvine", 796);
		expect(out).toHaveLength(101);
		expect(out?.[100]).toEqual({ id: 2, issueNumber: "2" });
		expect(call.mock.calls).toEqual([
			["comicvine.getIssuesForVolume", { volumeId: 796, offset: 0 }],
			["comicvine.getIssuesForVolume", { volumeId: 796, offset: 100 }],
		]);
	});

	it("ComicVine: stops at MAX_PAGES for a very long volume", async () => {
		const call = jest.fn(async () => ({ total: 5000, issues: new Array(100).fill(issue(1)) }));
		expect(await fetchVolumeIssues(call, "comicvine", 1)).toHaveLength(MAX_PAGES * 100);
		expect(call).toHaveBeenCalledTimes(MAX_PAGES);
	});

	it("Metron: follows next until it is null", async () => {
		const pages = [{ results: [issue(1)], next: "p2" }, { results: [issue(2)], next: null }];
		const call = jest.fn(async (_a: string, p: any) => pages[p.page - 1]);
		expect((await fetchVolumeIssues(call, "metron", 5))?.map((i) => i.id)).toEqual([1, 2]);
		expect(call.mock.calls).toEqual([
			["v1.metron.searchIssues", { series_id: 5, page: 1 }],
			["v1.metron.searchIssues", { series_id: 5, page: 2 }],
		]);
	});

	it("GCD: pages of 100 until count is reached", async () => {
		const call = jest.fn(async (_a: string, p: any) => ({ count: 150, results: p.page === 1 ? new Array(100).fill(issue(1)) : [issue(2)] }));
		await fetchVolumeIssues(call, "gcd", 9);
		expect(call.mock.calls.map(([, p]) => p)).toEqual([
			{ series_id: 9, page: 1, limit: 100 },
			{ series_id: 9, page: 2, limit: 100 },
		]);
	});

	it("stops after MAX_PAGES even when the source always has more, and on an empty page", async () => {
		const endless = jest.fn(async () => ({ results: [issue(1)], next: "more" }));
		await fetchVolumeIssues(endless, "metron", 5);
		expect(endless).toHaveBeenCalledTimes(MAX_PAGES);
		const empty = jest.fn(async () => ({ results: [], next: "more" }));
		expect(await fetchVolumeIssues(empty, "metron", 5)).toEqual([]);
		expect(empty).toHaveBeenCalledTimes(1);
	});

	it("returns null for a source without an issue list, without calling", async () => {
		const call = jest.fn();
		expect(await fetchVolumeIssues(call, "locg", 1)).toBeNull();
		expect(call).not.toHaveBeenCalled();
	});

	it("tolerates a malformed response", async () => {
		expect(await fetchVolumeIssues(async () => ({ oops: 1 }), "comicvine", 1)).toEqual([]);
		expect(await fetchVolumeIssues(async () => null, "gcd", 1)).toEqual([]);
	});
});

describe("isSeriesWant", () => {
	it("is true only for canonical format series", () => {
		const w = (format?: string) => ({ wanted: { volume: { name: "x" }, issue: null as null }, canonicalMetadata: { format: { value: format } } });
		expect(isSeriesWant(w("series"))).toBe(true);
		expect(isSeriesWant(w("arc"))).toBe(false);
		expect(isSeriesWant(w())).toBe(false);
	});
});
