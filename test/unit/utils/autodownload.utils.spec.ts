import {
	nonOverlapping,
	pickAutoDownload,
	readIntervalMinutes,
	searchDue,
	readAutoSettings,
	findFresh,
	storableId,
	storableLink,
	toStoredCandidates,
	withProwlarrKey,
} from "../../../utils/autodownload.utils";
import type { Scored, WantRecord } from "../../../utils/wanted.search.utils";
import { scoreCandidate } from "../../../utils/wanted.search.utils";

const want: WantRecord = {
	_id: "c1",
	wanted: {
		source: "comicvine",
		volume: { id: 796, name: "Batman" },
		issue: { id: 1201, issueNumber: "12", coverDate: "2012-10-01" },
	},
};
const on = { enabled: true, minScore: 80 };
const dcpp = (title: string, id = title): Scored => {
	const c = { source: "dc++" as const, title, id, searchInstanceId: "101", size: 4e7 };
	return { ...c, score: scoreCandidate(want, c) };
};
describe("pickAutoDownload", () => {
	const best = dcpp("Batman 012 (2012) (Digital).cbz"); // 99
	const good = dcpp("Batman 012 (2013).cbz"); // 87

	it.each([
		["enabled, eligible", [best], on, best],
		["disabled", [best], { enabled: false, minScore: 80 }, null],
		["no candidates", [], on, null],
		["wrong number (score 0)", [dcpp("Batman 013 (2012).cbz")], on, null],
		["two eligible: the best only, whatever the order", [good, best], on, best],
	])("%s", (_, ranked, settings, expected) => {
		expect(pickAutoDownload(want, ranked as Scored[], settings)).toBe(expected);
	});

	it("never takes a title without a year, even a high score with minScore 50", () => {
		const noYear = dcpp("Batman 012 (Digital).cbz");
		expect(noYear.score).toBeGreaterThan(50);
		expect(pickAutoDownload(want, [noYear], { enabled: true, minScore: 50 })).toBeNull();
	});

	// With a year in the title no score lands on 79-81 (year close: 85-89, penalised: <= 70), so the
	// edge is tested by moving minScore around a real score: minScore - 1, minScore, minScore + 1.
	it.each([
		[-1, true],
		[0, true],
		[1, false],
	])("threshold edge: minScore = score + (%i) -> picked %s", (delta, picked) => {
		expect(good.score).toBe(87);
		expect(pickAutoDownload(want, [good], { enabled: true, minScore: good.score + delta })).toBe(picked ? good : null);
	});

	it("year-less titles top out at 79: below the default 80 and never eligible anyway", () => {
		const c = dcpp("Batman 012 (Digital) HQ.cbz");
		expect(c.score).toBe(79);
		expect(pickAutoDownload(want, [c], on)).toBeNull();
	});

	it("never when a download is already recorded on the want", () => {
		const recorded = { ...want, wanted: { ...want.wanted, download: { kind: "dc++", id: "77" } } };
		expect(pickAutoDownload(recorded, [best], on)).toBeNull();
	});

	it("skips a candidate it cannot start (no search id, no link)", () => {
		const { searchInstanceId, ...orphan } = best;
		const torrent = { ...best, source: "prowlarr" as const, id: "h" };
		expect(pickAutoDownload(want, [orphan as Scored, torrent], on)).toBeNull();
		expect(pickAutoDownload(want, [orphan as Scored, { ...torrent, link: "magnet:?xt=a" }, good], on)?.id).toBe("h");
	});

});

describe("readAutoSettings", () => {
	it.each([
		[{}, { enabled: false, minScore: 80 }],
		[{ "acquisition.autodownload.enabled": true, "acquisition.autodownload.minScore": 90 }, { enabled: true, minScore: 90 }],
		[{ "acquisition.autodownload.enabled": "true", "acquisition.autodownload.minScore": null }, { enabled: false, minScore: 80 }],
		[{ "acquisition.autodownload.minScore": "50" }, { enabled: false, minScore: 80 }],
		[undefined, { enabled: false, minScore: 80 }],
	])("%p -> %p", (s, expected) => expect(readAutoSettings(s as any)).toEqual(expected));
});

describe("storableLink and toStoredCandidates", () => {
	const hash = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
	// The same cases as core's safeLink spec: both sides follow one allowlist.
	it.each([
		// magnets keep only xt and dn: trackers, even with an encoded passkey, are dropped
		[
			`magnet:?xt=urn:btih:${hash}&dn=Saga%20007&tr=https%3A%2F%2Ftracker%2Fannounce%3Fpasskey%3DXYZ&xs=http%3A%2F%2Fx%2Fk%3DXYZ`,
			`magnet:?xt=urn%3Abtih%3A${hash}&dn=Saga+007`,
		],
		["magnet:?dn=Saga&tr=http%3A%2F%2Ft%2Fa", undefined],
		// http(s) links keep no query and no login
		["http://prowlarr:9696/1/download?apikey=SECRET&link=abc&file=x", "http://prowlarr:9696/1/download"],
		["https://idx.example/download.php?id=12&torrent_pass=XYZ", "https://idx.example/download.php"],
		["https://idx.example/torrents.php?action=download&id=1&authkey=A&torrent_pass=B", "https://idx.example/torrents.php"],
		["https://user:secret@idx.example/dl/12", "https://idx.example/dl/12"],
		// a path segment that carries a key drops the link
		["https://idx.example/download/123/0123456789abcdef0123456789abcdef.torrent", undefined],
		["https://idx.example/rss/passkey/abc/123.torrent", undefined],
		["https://idx.example/dl/123/key/abc", undefined],
		["https://idx.example/dl/aGVsbG8td29ybGQtc2VjcmV0LWtleQ==", undefined],
		[`https://idx.example/torrent/${hash}`, undefined],
		// other schemes and unparseable links
		["ftp://idx.example/a.torrent", undefined],
		["javascript:alert(1)", undefined],
		["not a url", undefined],
		["https://idx.example/a/%E0%A4%A", undefined],
		[undefined, undefined],
	])("%s -> %s", (link, expected) => expect(storableLink(link)).toBe(expected));

	it("drops a malformed-encoding link but still stores the want's other candidates", () => {
		const ranked = [
			{ source: "prowlarr" as const, title: "Bad", id: "https://idx.example/a/%E0%A4%A", link: "https://idx.example/a/%E0%A4%A", score: 2 },
			{ source: "prowlarr" as const, title: "Good", id: "g", link: "https://idx.example/dl/12", score: 1 },
		];
		const stored = toStoredCandidates(ranked as any);
		expect(stored.map((c) => [c.title, c.id, c.link])).toEqual([
			["Bad", undefined, undefined],
			["Good", "g", "https://idx.example/dl/12"],
		]);
	});

	it("keeps the best 10 and only the fields needed to show and start them, never a key", () => {
		const ranked = Array.from({ length: 12 }, (_, i) => ({
			source: "prowlarr" as const,
			title: `Batman 012 (2012) ${i}.cbz`,
			id: `h${i}`,
			seeders: 3,
			size: 4e7,
			score: 99 - i,
			link: "http://prowlarr:9696/1/download?apikey=SECRET&link=abc",
			extra: "dropped",
		}));
		const stored = toStoredCandidates(ranked);
		expect(stored).toHaveLength(10);
		expect(stored[0]).toEqual({
			source: "prowlarr",
			title: "Batman 012 (2012) 0.cbz",
			id: "h0",
			seeders: 3,
			size: 4e7,
			score: 99,
			link: "http://prowlarr:9696/1/download",
		});
		expect(JSON.stringify(stored)).not.toMatch(/SECRET|apikey|dropped/);
	});
});

describe("storableId and findFresh", () => {
	it("reduces an id that is a URL by storableLink and keeps any other id", () => {
		expect(storableId("https://idx.example/details.php?id=1&torrent_pass=X")).toBe("https://idx.example/details.php");
		expect(storableId("https://idx.example/dl/123/key/abc")).toBeUndefined();
		expect(storableId("c12fe1c06bba254a9dc9f519b335aa7c1367a88a")).toBe("c12fe1c06bba254a9dc9f519b335aa7c1367a88a");
		expect(storableId("42")).toBe("42");
		expect(storableId(undefined)).toBeUndefined();
		const guid = "https://idx.example/details.php?id=1&passkey=X";
		expect(toStoredCandidates([{ source: "prowlarr", title: "t", id: guid, score: 1 }])[0].id).toBe("https://idx.example/details.php");
	});

	it("finds the fresh result with the same stored id and title; none without a stored id", () => {
		const r = (title: string, id?: string) => ({ source: "prowlarr" as const, title, id, link: "l" });
		const results = [r("A", "https://idx/d.php?id=1"), r("B", "https://idx/d.php?id=2"), r("C")];
		expect(findFresh(r("B", "https://idx/d.php"), results)).toBe(results[1]);
		expect(findFresh(r("D", "https://idx/d.php"), results)).toBeUndefined();
		expect(findFresh(r("C"), results)).toBeUndefined();
	});
});

describe("withProwlarrKey", () => {
	const p = { protocol: "http", hostname: "Prowlarr", port: 9696, apiKey: "K" };
	it("adds the stored key on a link to the stored protocol, host and port only", () => {
		const other = "http://prowlarr:8080/1/download?link=abc";
		expect(withProwlarrKey(other, p)).toBe(other); // another service on the same host
		expect(withProwlarrKey("http://prowlarr:9696/x", { ...p, protocol: "https" })).toBe("http://prowlarr:9696/x"); // never over plain http
		expect(withProwlarrKey("https://prowlarr/x", { ...p, protocol: "https", port: "443" })).toBe("https://prowlarr/x?apikey=K");
		expect(withProwlarrKey("http://prowlarr:9696/1/download?link=abc", p)).toBe(
			"http://prowlarr:9696/1/download?link=abc&apikey=K",
		);
		expect(withProwlarrKey("http://evil:9696/1/download?link=abc", p)).toBe("http://evil:9696/1/download?link=abc");
		expect(withProwlarrKey("magnet:?xt=urn:btih:abc", p)).toBe("magnet:?xt=urn:btih:abc");
		expect(withProwlarrKey("http://prowlarr:9696/x", { ...p, hostname: "" })).toBe("http://prowlarr:9696/x");
		expect(withProwlarrKey("http://prowlarr:9696/x", { ...p, apiKey: undefined })).toBe("http://prowlarr:9696/x");
	});
});

describe("scheduled search", () => {
	it.each([
		[undefined, 60],
		[null, 60],
		["", 60],
		["abc", 60],
		[-5, 60],
		[NaN, 60],
		[0, 0],
		[15, 15],
		["30", 30],
	])("interval setting %p -> %p minutes", (v, expected) => {
		expect(readIntervalMinutes(v)).toBe(expected);
	});

	it("is due on the first check, then once the interval has passed; never when 0 (off)", () => {
		expect(searchDue(60, undefined, 1000)).toBe(true);
		expect(searchDue(60, 0, 60 * 60_000 - 1)).toBe(false);
		expect(searchDue(60, 0, 60 * 60_000)).toBe(true);
		expect(searchDue(0, undefined, 1000)).toBe(false);
	});

	it("skips a run while the previous one is still running, and runs again once it is done", async () => {
		let release!: () => void;
		const run = jest.fn(() => new Promise<string>((r) => (release = () => r("done"))));
		const guarded = nonOverlapping(run);
		const first = guarded();
		expect(await guarded()).toBeUndefined(); // overlapping: skipped
		release();
		expect(await first).toBe("done");
		const third = guarded();
		release();
		expect(await third).toBe("done");
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("frees the guard when a run throws", async () => {
		const guarded = nonOverlapping(jest.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue(1));
		await expect(guarded()).rejects.toThrow("x");
		expect(await guarded()).toBe(1);
	});
});

describe("pickAutoDownload when auto-download is off", () => {
	it("never picks, even the best eligible candidate (the search itself still runs)", () => {
		const c = { source: "dc++" as const, title: "Batman 012 (2012) (Digital).cbz", id: "1", searchInstanceId: "101", size: 4e7 };
		const best = { ...c, score: scoreCandidate(want, c) };
		expect(pickAutoDownload(want, [best], { enabled: true, minScore: 0 })).toBe(best);
		expect(pickAutoDownload(want, [best], { enabled: false, minScore: 0 })).toBeNull();
	});
});
