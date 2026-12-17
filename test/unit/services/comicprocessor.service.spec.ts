import { ServiceBroker } from "moleculer";
import ComicProcessorService from "../../../services/comicprocessor.service";
import { fromDcpp } from "../../../utils/wanted.search.utils";

const want = {
	wanted: {
		source: "comicvine",
		volume: { id: 796, name: "Batman" },
		issue: { id: 1201, issueNumber: "12", coverDate: "2012-10-01" },
	},
};

/** Broker mock: each socket.search gets the next instance id; prowlarr returns `prowlarr` (or throws it). */
const setup = (prowlarr: unknown = []) => {
	const broker = new ServiceBroker({ logger: false });
	const service: any = broker.createService(ComicProcessorService);
	let nextId = 100;
	const call = jest.spyOn(broker, "call").mockImplementation((async (name: string) => {
		if (name === "settings.getSettings") return { client: { hubs: [{ value: "hub1" }] } };
		if (name === "socket.search") return { searchInstanceId: (nextId += 1) };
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
			},
		]);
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

	it("sends no AirDC++ host or credentials to socket.search", async () => {
		const { service, calls } = setup();
		const done = service.searchWant(want);
		await jest.advanceTimersByTimeAsync(10_000);
		await done;
		for (const p of calls("socket.search"))
			expect(Object.keys(p).sort()).toEqual(["namespace", "query"]);
	});
});
