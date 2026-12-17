import {
	pickAutoDownload,
	readAutoSettings,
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
	it.each([
		["http://prowlarr:9696/1/download?apikey=SECRET&link=abc&file=x", "http://prowlarr:9696/1/download?link=abc&file=x"],
		["https://idx.example/dl?PassKey=SECRET&id=1", "https://idx.example/dl?id=1"],
		["https://idx.example/dl?id=1&authkey=S&torrent_pass=S&rsskey=S&key=S", "https://idx.example/dl?id=1"],
		["https://user:pw@idx.example/t.torrent?token=SECRET", "https://idx.example/t.torrent"],
		["magnet:?xt=urn:btih:abc&dn=Batman&tr=http://tracker/announce/SECRET", "magnet:?xt=urn:btih:abc&dn=Batman"],
		["ftp://idx/x", undefined],
		["not a url", undefined],
		[undefined, undefined],
	])("%s -> %s", (link, expected) => expect(storableLink(link)).toBe(expected));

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
			link: "http://prowlarr:9696/1/download?link=abc",
		});
		expect(JSON.stringify(stored)).not.toMatch(/SECRET|apikey|dropped/);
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
