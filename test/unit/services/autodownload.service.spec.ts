import { ServiceBroker } from "moleculer";
import AutoDownloadService from "../../../services/autodownload.service";

describe("autodownload.searchWantedComics", () => {
	it("pages through the wanted records once and stops at the first short page", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(AutoDownloadService);
		const total = 237;
		const call = jest.spyOn(broker, "call").mockImplementation((async (_n: string, p: any) => {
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
});
