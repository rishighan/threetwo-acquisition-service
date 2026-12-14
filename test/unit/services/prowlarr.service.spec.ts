import { ServiceBroker } from "moleculer";
import axios from "axios";
import ProwlarrService from "../../../services/prowlarr.service";

jest.mock("axios");
const mockedAxios = axios as unknown as jest.Mock & { request: jest.Mock };

const settings: Record<string, any> = {
	"acquisition.prowlarr.protocol": "https",
	"acquisition.prowlarr.hostname": "prowl.local",
	"acquisition.prowlarr.port": 9697,
	"acquisition.prowlarr.apiKey": "SETTINGS_KEY",
	"acquisition.prowlarr.indexerIds": [1, 2],
};

describe("prowlarr service", () => {
	let broker: ServiceBroker;
	let settingsGet: jest.Mock;

	beforeEach(async () => {
		jest.clearAllMocks();
		mockedAxios.mockResolvedValue({ data: ["r"] });
		mockedAxios.request = jest.fn().mockResolvedValue({ data: ["idx"] });
		broker = new ServiceBroker({ logger: false });
		settingsGet = jest.fn().mockImplementation(async () => ({ ...settings }));
		broker.createService({ name: "settings", actions: { get: settingsGet } });
		broker.createService(ProwlarrService);
		await broker.start();
	});
	afterEach(() => broker.stop());

	const baseQuery = { query: "x", type: "search", categories: [7000], limit: 10, offset: 0 };

	it("getIndexers with supplied params is unchanged and skips settings", async () => {
		await broker.call("prowlarr.getIndexers", { host: "h", port: "1", apiKey: "K" });
		expect(settingsGet).not.toHaveBeenCalled();
		expect(mockedAxios.request).toHaveBeenCalledWith({
			url: "http://h:1/api/v1/indexer",
			method: "GET",
			headers: { "X-Api-Key": "K" },
		});
	});

	it("getIndexers with none reads settings", async () => {
		await broker.call("prowlarr.getIndexers", {});
		expect(mockedAxios.request).toHaveBeenCalledWith({
			url: "https://prowl.local:9697/api/v1/indexer",
			method: "GET",
			headers: { "X-Api-Key": "SETTINGS_KEY" },
		});
	});

	it("search with full params is unchanged", async () => {
		await broker.call("prowlarr.search", {
			prowlarrQuery: { ...baseQuery, host: "h", port: "1", apiKey: "K", indexerIds: [5] },
		});
		expect(settingsGet).not.toHaveBeenCalled();
		const arg = mockedAxios.mock.calls[0][0];
		expect(arg.url).toBe("http://h:1/api/v1/search");
		expect(arg.headers["X-Api-Key"]).toBe("K");
		expect(arg.params.indexer).toBe(true);
	});

	it("search with none uses settings for url, key and indexerIds", async () => {
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } });
		const arg = mockedAxios.mock.calls[0][0];
		expect(arg.url).toBe("https://prowl.local:9697/api/v1/search");
		expect(arg.headers["X-Api-Key"]).toBe("SETTINGS_KEY");
		expect(arg.params.indexer).toEqual([1, 2]);
	});

	it("empty indexerIds in settings omits the filter", async () => {
		settingsGet.mockImplementation(async () => ({
			...settings,
			"acquisition.prowlarr.indexerIds": [],
		}));
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } });
		expect(mockedAxios.mock.calls[0][0].params.indexer).toBeUndefined();
	});

	it("query indexerIds [] omits the filter", async () => {
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery, indexerIds: [] } });
		expect(mockedAxios.mock.calls[0][0].params.indexer).toBeUndefined();
	});
});
