import { ServiceBroker } from "moleculer";
import ComicProcessorService from "../../../services/comicprocessor.service";
import { fromDcpp } from "../../../utils/wanted.search.utils";

const want = {
	_id: "c1",
	wanted: {
		source: "comicvine",
		volume: { id: 796, name: "Batman" },
		issue: { id: 1201, issueNumber: "12", coverDate: "2012-10-01" },
	},
};

/** What core and settings answer, overridable per test. */
const SETTINGS = {
	"acquisition.autodownload.enabled": false,
	"acquisition.autodownload.minScore": 80,
	"acquisition.prowlarr.protocol": "http",
	"acquisition.prowlarr.hostname": "prowlarr",
	"acquisition.prowlarr.port": 9696,
	"acquisition.prowlarr.apiKey": "SECRET",
};

/** Broker mock: each socket.search gets the next instance id; prowlarr returns `prowlarr` (or throws it). */
const setup = (prowlarr: unknown = [], o: { settings?: object; download?: object | null } = {}) => {
	const broker = new ServiceBroker({ logger: false });
	const service: any = broker.createService(ComicProcessorService);
	let nextId = 100;
	const call = jest.spyOn(broker, "call").mockImplementation((async (name: string) => {
		if (name === "settings.getSettings") return { client: { hubs: [{ value: "hub1" }] } };
		if (name === "settings.get") return { ...SETTINGS, ...o.settings };
		if (name === "socket.search") return { searchInstanceId: (nextId += 1) };
		if (name === "socket.download") return { bundleId: 777, comic: {} };
		if (name === "qbittorrent.addTorrent") return { result: "Ok.", infoHash: "c0ffee" };
		if (name === "library.setWantedSearch") return { ok: true, matched: 1, download: o.download ?? null };
		if (name === "prowlarr.search") {
			if (prowlarr instanceof Error) throw prowlarr;
			return prowlarr;
		}
		return { ok: true };
	}) as any);
	const calls = (n: string) =>
		call.mock.calls.filter(([name]) => name === n).map(([, p]) => p as any);
	// What the socket handlers do with core's searchResultAdded events.
	const result = (searchInstanceId: number, name: string, id: string) =>
		service.searches.add(searchInstanceId, fromDcpp({ id, name, size: 4e7 }));
	return { service, call, calls, result };
};

describe("comicProcessor searchWant", () => {
	beforeEach(() => jest.useFakeTimers({ now: 0 }));
	afterEach(() => jest.useRealTimers());

	it("sends buildQuery's strings, ties results to their own search, writes lastSearch once", async () => {
		const { service, calls, result } = setup([
			{ title: "Batman 012 (2012) (Digital).cbz", size: 4e7, seeders: 3, guid: "g" },
		]);
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(0);
		expect(calls("socket.search").map((p) => p.query.query.pattern)).toEqual([
			"batman 012",
			"batman 12",
		]);
		expect(calls("socket.search")[0]).toEqual({
			query: {
				query: { pattern: "batman 012", extensions: ["cbz", "cbr", "cb7"] },
				hub_urls: ["hub1"],
				priority: 5,
			},
			namespace: "/automated",
		});
		expect(calls("prowlarr.search").map((p) => p.prowlarrQuery.query)).toEqual([
			"batman 012 2012",
			"batman 12 2012",
		]);
		expect(service.searches.size()).toBe(2);

		result(101, "Batman 012 (2012).cbz", "t1");
		result(102, "Batman 012 (2012).cbz", "t1"); // same file found by the second query
		result(102, "Batman 013 (2012).cbz", "t2");
		result(999, "Batman 012 (2012) other client.cbz", "t3"); // not ours
		await jest.advanceTimersByTimeAsync(10_000);
		const ranked = await done;

		expect(ranked.map((c: any) => [c.source, c.title, c.score > 0])).toEqual([
			["prowlarr", "Batman 012 (2012) (Digital).cbz", true], // "Digital" scores a format point
			["dc++", "Batman 012 (2012).cbz", true],
			["dc++", "Batman 013 (2012).cbz", false],
		]);
		expect(calls("library.setWantedSearch")).toEqual([
			{
				source: "comicvine",
				kind: "issue",
				volume: { id: 796 },
				issue: { id: 1201 },
				locgId: undefined,
				outcome: "found",
				candidates: [
					expect.objectContaining({ source: "prowlarr", id: "g" }),
					expect.objectContaining({ source: "dc++", id: "t1", searchInstanceId: "101" }),
					expect.objectContaining({ source: "dc++", id: "t2", searchInstanceId: "102" }),
				],
			},
		]);
		// Auto-download is off by default: nothing downloads.
		expect(calls("socket.download")).toEqual([]);
		expect(calls("qbittorrent.addTorrent")).toEqual([]);
		expect(service.searches.size()).toBe(0);
	});

	it("none when nothing matches; an unconfigured Prowlarr does not make it an error", async () => {
		const { service, calls } = setup(new Error("Prowlarr not configured"));
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(10_000);
		expect(await done).toEqual([]);
		expect(calls("library.setWantedSearch")[0].outcome).toBe("none");
	});

	it("error when every source fails; processJob never throws", async () => {
		const { service, call, calls } = setup();
		call.mockImplementation((async (name: string) => {
			if (name === "library.setWantedSearch") return { ok: true };
			throw new Error(`${name} failed`);
		}) as any);
		expect(await service.processJob({ comic: want })).toEqual([]);
		expect(calls("library.setWantedSearch")[0].outcome).toBe("error");
	});

	it("keeps a DC++ result that arrives before socket.search replies with its id", async () => {
		const { service, call, calls } = setup();
		const answer = call.getMockImplementation()!;
		call.mockImplementation((async (name: string, p: any) => {
			const r: any = await answer(name, p);
			if (name === "socket.search") {
				service.searches.add(r.searchInstanceId, fromDcpp({ id: `t${r.searchInstanceId}`, name: "Batman 012 (2012).cbz", size: 4e7 }));
			}
			return r;
		}) as any);
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(10_000);
		expect((await done).map((c: any) => c.searchInstanceId)).toEqual(["101", "102"]);
		expect(calls("library.setWantedSearch")[0].outcome).toBe("found");
	});

	// A converted pull-list row, as core's convertLocgPullListRow writes it: no wanted.volume.
	const locgWant = (name?: string) => ({
		_id: "p1",
		wanted: { source: "locg", issue: { id: 9912345, issueNumber: "61" } },
		sourcedMetadata: { locg: { id: "9912345", name, url: "https://leagueofcomicgeeks.com/comic/9912345/saga-61" } },
		canonicalMetadata: { format: { value: "issue" } },
	});
	const LOCG_IDENTITY = { source: "locg", kind: "issue", volume: undefined as undefined, issue: { id: 9912345 }, locgId: "9912345" };

	it("a LoCG pull-list want (no volume) is searched by its own name and recorded by its LoCG id", async () => {
		const { service, calls } = setup();
		const done = service.processJob({ comic: locgWant("Saga #61") });
		await jest.advanceTimersByTimeAsync(10_000);
		await done;
		expect(calls("socket.search").map((p) => p.query.query.pattern)).toEqual(["saga 061", "saga 61"]);
		expect(calls("library.setWantedSearch")).toEqual([{ ...LOCG_IDENTITY, outcome: "none", candidates: [] }]);
	});

	it("a want with no name at all is not searched: lastSearch error", async () => {
		const { service, calls } = setup();
		expect(await service.processJob({ comic: locgWant() })).toEqual([]);
		expect(calls("socket.search")).toEqual([]);
		expect(calls("library.setWantedSearch")).toEqual([{ ...LOCG_IDENTITY, outcome: "error", candidates: [] }]);
	});

	it("a search cut short by the service stop records nothing and downloads nothing", async () => {
		const { service, calls, result } = setup([], { settings: { "acquisition.autodownload.enabled": true } });
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(0);
		result(101, "Batman 012 (2012).cbz", "t1");
		service.kafkaConsumer = { disconnect: jest.fn() };
		await service.schema.stopped.call(service);
		expect(await done).toEqual([]);
		expect(calls("library.setWantedSearch")).toEqual([]);
		expect(calls("socket.download")).toEqual([]);
	});

	it("sends no AirDC++ host or credentials to socket.search", async () => {
		const { service, calls } = setup();
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(10_000);
		await done;
		for (const p of calls("socket.search"))
			expect(Object.keys(p).sort()).toEqual(["namespace", "query"]);
	});
});

describe("comicProcessor auto-download", () => {
	beforeEach(() => jest.useFakeTimers({ now: 0 }));
	afterEach(() => jest.useRealTimers());

	const KEYED = "http://prowlarr:9696/1/download?apikey=SECRET&link=abc";
	const torrent = (title: string, infoHash = "h1") => ({ title, size: 4e7, seeders: 3, infoHash, downloadUrl: KEYED });
	const run = async (s: ReturnType<typeof setup>) => {
		const done = s.service.searchWant(want);
		await jest.advanceTimersByTimeAsync(10_000);
		return done;
	};
	const ON = { settings: { "acquisition.autodownload.enabled": true } };

	it("above minScore and enabled: adds the best torrent once, with the full link, and links it to the want", async () => {
		const s = setup([torrent("Batman 012 (2013).cbz", "h2"), torrent("Batman 012 (2012) (Digital).cbz")], ON);
		await run(s);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([{ torrentToDownload: KEYED, comicObjectId: "c1" }]);
		expect(s.calls("library.setWantedDownload")).toEqual([
			expect.objectContaining({ source: "comicvine", issue: { id: 1201 }, download: { kind: "torrent", id: "c0ffee" } }),
		]);
		// The stored manual-pick list never carries the key.
		expect(JSON.stringify(s.calls("library.setWantedSearch"))).not.toMatch(/SECRET|apikey/);
	});

	it("a DC++ winner goes through socket.download with its own search id; the bundle id is recorded", async () => {
		const s = setup([], ON);
		const done = s.service.searchWant(want);
		await jest.advanceTimersByTimeAsync(0);
		s.result(102, "Batman 012 (2012) (Digital).cbz", "r9");
		await jest.advanceTimersByTimeAsync(10_000);
		await done;
		expect(s.calls("socket.download")).toEqual([
			{ searchInstanceId: "102", resultId: "r9", comicObjectId: "c1", name: "Batman 012 (2012) (Digital).cbz", size: 4e7 },
		]);
		expect(s.calls("library.setWantedDownload")[0].download).toEqual({ kind: "dc++", id: "777" });
	});

	it.each([
		["below minScore", [torrent("Batman 012 (2016).cbz")], ON.settings],
		["no year in the title, even with minScore 50", [torrent("Batman 012 (Digital).cbz")], { ...ON.settings, "acquisition.autodownload.minScore": 50 }],
		["disabled", [torrent("Batman 012 (2012) (Digital).cbz")], {}],
	])("%s: downloads nothing, the candidates stay for a manual pick", async (_, results, settings) => {
		const s = setup(results, { settings });
		await run(s);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([]);
		expect(s.calls("library.setWantedDownload")).toEqual([]);
		expect(s.calls("library.setWantedSearch")[0].candidates).toHaveLength(1);
	});

	it("is idempotent: a download already recorded in core is not started again (a replayed job is stale)", async () => {
		const s = setup([torrent("Batman 012 (2012) (Digital).cbz")], { ...ON, download: { kind: "torrent", id: "c0ffee" } });
		await run(s);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([]);
	});

	it("does nothing more when the want is gone from core", async () => {
		const s = setup([torrent("Batman 012 (2012) (Digital).cbz")], ON);
		const base = s.call.getMockImplementation() as any;
		s.call.mockImplementation((async (name: string, p: any) =>
			name === "library.setWantedSearch" ? { ok: true, matched: 0, download: null } : base(name, p)) as any);
		await run(s);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([]);
	});
});

describe("comicProcessor.downloadCandidate (manual pick)", () => {
	const hash = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
	// What Prowlarr answers at pick time: two results whose URL guids reduce to the same stored id.
	const fresh = [
		{ title: "Batman 012 (2012) other.cbz", guid: "https://idx.example/details.php?id=2", downloadUrl: "http://prowlarr:9696/1/download?apikey=SECRET&link=other" },
		{ title: "Batman 012 (2012).cbz", guid: "https://idx.example/details.php?id=1", downloadUrl: "http://prowlarr:9696/1/download?apikey=SECRET&link=fresh" },
		{ title: "Batman 012 (2012) magnet.cbz", infoHash: hash, magnetUrl: `magnet:?xt=urn:btih:${hash}&tr=https%3A%2F%2Ft%2Fa%3Fpasskey%3DP` },
	];
	// As core stores them: links stripped or dropped, a URL id reduced.
	const stored = { source: "prowlarr", title: "Batman 012 (2012).cbz", id: "https://idx.example/details.php", link: null as null };
	const logged = (service: any) =>
		["info", "warn", "error", "debug"].map((level) => jest.spyOn(service.logger, level));

	it("re-resolves a stored Prowlarr candidate by id and title and starts the fresh link", async () => {
		const s = setup(fresh);
		const logs = logged(s.service);
		const result = await s.service.actions.downloadCandidate({ want, candidate: stored });
		expect(result).toEqual({ kind: "torrent", id: "c0ffee" });
		expect(s.calls("prowlarr.search").map((p) => p.prowlarrQuery.query)).toEqual(["batman 012 2012", "batman 12 2012"]);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([
			{ torrentToDownload: "http://prowlarr:9696/1/download?apikey=SECRET&link=fresh", comicObjectId: "c1" },
		]);
		expect(s.calls("library.setWantedDownload")[0].download).toEqual({ kind: "torrent", id: "c0ffee" });
		expect(JSON.stringify([result, logs.map((l) => l.mock.calls)])).not.toMatch(/SECRET|link=/);
	});

	it("re-resolves a trackerless magnet by its infoHash and starts the fresh magnet", async () => {
		const s = setup(fresh);
		const candidate = { source: "prowlarr", title: "Batman 012 (2012) magnet.cbz", id: hash, link: `magnet:?xt=urn%3Abtih%3A${hash}` };
		await s.service.actions.downloadCandidate({ want, candidate });
		expect(s.calls("qbittorrent.addTorrent")[0].torrentToDownload).toBe(fresh[2].magnetUrl);
	});

	it("answers 'Candidate no longer available' when the search no longer finds it, and starts nothing", async () => {
		const s = setup(fresh.slice(0, 1));
		const logs = logged(s.service);
		const err = await s.service.actions.downloadCandidate({ want, candidate: stored }).catch((e: any) => e);
		expect(err).toMatchObject({ message: "Candidate no longer available", code: 404, type: "CANDIDATE_GONE" });
		await expect(s.service.actions.downloadCandidate({ want, candidate: { ...stored, id: undefined } })).rejects.toThrow(/no longer available/);
		expect(s.calls("qbittorrent.addTorrent")).toEqual([]);
		expect(s.calls("library.setWantedDownload")).toEqual([]);
		expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toMatch(/SECRET/);
	});

	it("starts a stored DC++ candidate by its search and result id, without a search", async () => {
		const s = setup(fresh);
		const candidate = { source: "dc++", title: "Batman 012.cbz", id: "r1", searchInstanceId: "55", size: 9 };
		expect(await s.service.actions.downloadCandidate({ want, candidate })).toEqual({ kind: "dc++", id: "777" });
		expect(s.calls("socket.download")[0]).toEqual(expect.objectContaining({ searchInstanceId: "55", resultId: "r1" }));
		expect(s.calls("prowlarr.search")).toEqual([]);
	});

	it("rejects a want without an id", async () => {
		const s = setup(fresh);
		const { _id, ...noId } = want;
		await expect(s.service.actions.downloadCandidate({ want: noId, candidate: stored })).rejects.toThrow(/cannot be downloaded/);
		const c = { source: "dc++", title: "x", id: "r", searchInstanceId: "1" };
		await expect(s.service.actions.downloadCandidate({ want: noId, candidate: c })).rejects.toThrow(/cannot be downloaded/);
		expect(s.calls("prowlarr.search")).toEqual([]);
		expect(s.calls("library.setWantedDownload")).toEqual([]);
	});
});

describe("comicProcessor.processJob for a series want", () => {
	it("never searches a series (its issue wants are searched instead)", async () => {
		const { service, call } = setup([{ title: "Batman (2011).cbz" }]);
		const series = {
			_id: "s1",
			wanted: { source: "comicvine", volume: { id: 796, name: "Batman" }, issue: null as null },
			canonicalMetadata: { format: { value: "series" } },
		};
		expect(await service.processJob({ comic: series })).toEqual([]);
		expect(call).not.toHaveBeenCalled();
	});
});
