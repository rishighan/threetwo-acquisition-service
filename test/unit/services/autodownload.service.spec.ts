import { ServiceBroker } from "moleculer";
import AutoDownloadService from "../../../services/autodownload.service";

const ON = { "acquisition.autodownload.enabled": true };

describe("autodownload.searchWantedComics", () => {
	it("pages through the wanted records once and stops at the first short page", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		const total = 237;
		const call = jest.spyOn(broker, "call").mockImplementation((async (n: string, p: any) => {
			if (n === "settings.get") return ON;
			const from = (p.page - 1) * p.limit;
			return Array.from({ length: Math.max(0, Math.min(p.limit, total - from)) }, (_, i) => ({
				_id: from + i,
			}));
		}) as any);
		const produce = jest.spyOn(service, "produceJobToKafka").mockResolvedValue(undefined);
		await service.actions.searchWantedComics({});
		expect(call.mock.calls.map(([n, p]) => [n, p])).toEqual([
			["library.getComicsMarkedAsWanted", { page: 1, limit: 100 }],
			["library.getComicsMarkedAsWanted", { page: 2, limit: 100 }],
			["library.getComicsMarkedAsWanted", { page: 3, limit: 100 }],
		]);
		const ids = produce.mock.calls.map(([c]: any) => c._id);
		expect(ids).toHaveLength(total);
		expect(new Set(ids).size).toBe(total); // each wanted record once
	});

	it("searches every want even when auto-download is off: the setting is not read here", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		const call = jest.spyOn(broker, "call").mockImplementation((async (n: string) =>
			n === "settings.get" ? { "acquisition.autodownload.enabled": false } : [{ _id: "x" }]) as any);
		const produce = jest.spyOn(service, "produceJobToKafka").mockResolvedValue(undefined);
		expect(await service.actions.searchWantedComics({})).toMatchObject({ success: true, queued: 1 });
		expect(call.mock.calls.map(([n]) => n)).toEqual(["library.getComicsMarkedAsWanted"]);
		expect(produce).toHaveBeenCalledTimes(1);
	});

	it("with ids, searches only those wants", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		jest.spyOn(broker, "call").mockImplementation((async () => [{ _id: "a" }, { _id: "b" }, { _id: "c" }]) as any);
		const produce = jest.spyOn(service, "produceJobToKafka").mockResolvedValue(undefined);
		await service.actions.searchWantedComics({ ids: ["b"] });
		expect(produce.mock.calls.map(([c]: any) => c._id)).toEqual(["b"]);
	});
});

describe("autodownload: series wants", () => {
	const series = (source: string, id: number) => ({
		_id: `s${id}`,
		wanted: { source, volume: { id, name: "Saga" }, issue: null as null },
		canonicalMetadata: { format: { value: "series" } },
	});
	const issueWant = { _id: "i1", wanted: { source: "comicvine", volume: { id: 1, name: "Saga" }, issue: { id: 101 } } };

	const run = async (wants: object[], answers: Record<string, unknown> = {}) => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		const call = jest.spyOn(broker, "call").mockImplementation((async (name: string) => {
			if (name === "settings.get") return ON;
			if (name === "library.getComicsMarkedAsWanted") return wants;
			if (name in answers) {
				if (answers[name] instanceof Error) throw answers[name];
				return answers[name];
			}
			return { state: "expanded", created: 1, skipped: 0, owned: 0, deferred: 0 };
		}) as any);
		const produce = jest.spyOn(service, "produceJobToKafka").mockResolvedValue(undefined);
		await service.actions.searchWantedComics({});
		const calls = (n: string) => call.mock.calls.filter(([c]) => c === n).map(([, p]) => p);
		return { calls, produced: produce.mock.calls.map(([c]: any) => c._id) };
	};

	it("expands a series through its source's issue list and never queues it for a search", async () => {
		const r = await run([series("comicvine", 1), issueWant], {
			"comicvine.getIssuesForVolume": { total: 2, issues: [{ id: 101, issue_number: "1", cover_date: "2012-03-01" }, { id: 102, issue_number: "2" }] },
		});
		expect(r.calls("comicvine.getIssuesForVolume")).toEqual([{ volumeId: 1, offset: 0 }]);
		expect(r.calls("library.expandSeriesWant")).toEqual([
			{
				source: "comicvine",
				volume: { id: 1 },
				issues: [{ id: 101, issueNumber: "1", coverDate: "2012-03-01" }, { id: 102, issueNumber: "2" }],
			},
		]);
		expect(r.produced).toEqual(["i1"]);
	});

	it("expands only after every page is read, so new wants cannot shift the pages", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		const page1 = [series("comicvine", 1), ...Array.from({ length: 99 }, (_, i) => ({ ...issueWant, _id: `i${i}` }))];
		const call = jest.spyOn(broker, "call").mockImplementation((async (name: string, p: any) => {
			if (name === "settings.get") return ON;
			if (name === "library.getComicsMarkedAsWanted") return p.page === 1 ? page1 : [];
			if (name === "comicvine.getIssuesForVolume") return { total: 1, issues: [{ id: 101, issue_number: "1" }] };
			return { state: "expanded", created: 1, skipped: 0, owned: 0, deferred: 0 };
		}) as any);
		jest.spyOn(service, "produceJobToKafka").mockResolvedValue(undefined);
		await service.actions.searchWantedComics({});
		expect(call.mock.calls.map(([n]) => n)).toEqual([
			"library.getComicsMarkedAsWanted",
			"library.getComicsMarkedAsWanted",
			"comicvine.getIssuesForVolume",
			"library.expandSeriesWant",
		]);
	});

	it("skips a source without an issue list, and keeps going when one series fails", async () => {
		const r = await run([series("locg", 2), series("metron", 3), issueWant], {
			"v1.metron.searchIssues": new Error("down"),
		});
		expect(r.calls("library.expandSeriesWant")).toEqual([]);
		expect(r.produced).toEqual(["i1"]);
	});
});
