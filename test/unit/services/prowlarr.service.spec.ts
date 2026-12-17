import { ServiceBroker } from "moleculer";
import axios from "axios";
const realAxios = jest.requireActual("axios");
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
		expect(realAxios.getUri(arg)).toContain("indexerIds=1&indexerIds=2");
		expect(realAxios.getUri(arg)).not.toContain("indexer=");
	});

	it("empty indexerIds in settings omits the filter", async () => {
		settingsGet.mockImplementation(async () => ({
			...settings,
			"acquisition.prowlarr.indexerIds": [],
		}));
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } });
		expect(realAxios.getUri(mockedAxios.mock.calls[0][0])).not.toMatch(/indexer/);
	});

	it("query indexerIds [] omits the filter", async () => {
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery, indexerIds: [] } });
		expect(mockedAxios.mock.calls[0][0].params.indexer).toBeUndefined();
	});

	const uri = () => realAxios.getUri(mockedAxios.mock.calls[0][0]);
	const withIds = async (ids: any) => {
		settingsGet.mockImplementation(async () => ({ ...settings, "acquisition.prowlarr.indexerIds": ids }));
		await broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } });
		return uri();
	};

	it("serializes settings ids [2] and [3,4] as repeated indexerIds", async () => {
		expect(await withIds([2])).toBe(
			"https://prowl.local:9697/api/v1/search?query=x&type=search&indexerIds=2&category=true&limit=10&offset=0"
		);
		mockedAxios.mockClear();
		expect(await withIds([3, 4])).toContain("&indexerIds=3&indexerIds=4&");
	});

	it("normalizes a scalar settings id and drops invalid ones", async () => {
		expect(await withIds(5)).toContain("indexerIds=5");
		mockedAxios.mockClear();
		expect(await withIds("abc")).not.toMatch(/indexer/);
	});

	it("keeps the legacy `indexer` encoding for caller-supplied ids", async () => {
		await broker.call("prowlarr.search", {
			prowlarrQuery: { ...baseQuery, host: "h", port: "1", apiKey: "K", indexerIds: [3, 4] },
		});
		const arg = mockedAxios.mock.calls[0][0];
		expect(arg.params).toEqual(expect.objectContaining({ indexer: false }));
		expect(arg.paramsSerializer).toBeUndefined();
	});

	it("coerces a numeric port from settings", async () => {
		await broker.call("prowlarr.getIndexers", {});
		expect(mockedAxios.request.mock.calls[0][0].url).toContain(":9697/");
	});

	it("throws NOT_CONFIGURED naming only the key when hostname or apiKey is unset", async () => {
		settingsGet.mockImplementation(async () => ({ ...settings, "acquisition.prowlarr.hostname": undefined }));
		await expect(broker.call("prowlarr.getIndexers", {})).rejects.toMatchObject({
			type: "NOT_CONFIGURED",
			code: 422,
			message: "Prowlarr not configured (acquisition.prowlarr.hostname)",
		});
		settingsGet.mockImplementation(async () => ({ ...settings, "acquisition.prowlarr.apiKey": "" }));
		const e: any = await broker
			.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } })
			.catch((x) => x);
		expect(e.type).toBe("NOT_CONFIGURED");
		expect(e.message).toBe("Prowlarr not configured (acquisition.prowlarr.apiKey)");
	});

	it("sanitizes axios errors (no api key in message or JSON)", async () => {
		const SENTINEL = "SENTINEL_KEY_123";
		const axiosErr = Object.assign(new Error("Request failed with " + SENTINEL), {
			config: { headers: { "X-Api-Key": SENTINEL } },
			request: { _header: SENTINEL },
			response: { status: 401, data: SENTINEL },
		});
		mockedAxios.mockRejectedValue(axiosErr);
		mockedAxios.request.mockRejectedValue(axiosErr);
		for (const call of [
			() => broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery } }),
			() => broker.call("prowlarr.getIndexers", {}),
			() => broker.call("prowlarr.connect", { host: "h", port: "1", apiKey: SENTINEL }),
		]) {
			const e: any = await call().catch((x) => x);
			expect(e.message).toBe("Prowlarr request failed (HTTP 401)");
			expect(e.code).toBe(401);
			expect(JSON.stringify(e)).not.toContain(SENTINEL);
			expect(e.message).not.toContain(SENTINEL);
		}
	});
	it("rejects a caller-chosen host or port without a caller-supplied apiKey (never sends the stored key)", async () => {
		for (const call of [
			() => broker.call("prowlarr.getIndexers", { host: "evil", port: "80" }),
			() => broker.call("prowlarr.getIndexers", { host: "evil" }),
			() => broker.call("prowlarr.getIndexers", { port: "80" }),
			() => broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery, host: "evil", port: "80" } }),
			() => broker.call("prowlarr.search", { prowlarrQuery: { ...baseQuery, host: "evil" } }),
		]) {
			const e: any = await call().catch((x) => x);
			expect(e.code).toBe(422);
			expect(e.type).toBe("API_KEY_REQUIRED");
			expect(JSON.stringify({ m: e.message, d: e.data })).not.toContain("SETTINGS_KEY");
		}
		expect(mockedAxios).not.toHaveBeenCalled();
		expect(mockedAxios.request).not.toHaveBeenCalled();
	});

	it("a caller-chosen host with its own apiKey still works and takes the stored port", async () => {
		await broker.call("prowlarr.getIndexers", { host: "h", apiKey: "K" });
		expect(mockedAxios.request.mock.calls[0][0]).toMatchObject({
			url: "http://h:9697/api/v1/indexer",
			headers: { "X-Api-Key": "K" },
		});
	});

	it("connect ignores a caller-chosen host and uses the stored connection", async () => {
		const out = await broker.call("prowlarr.connect", { host: "evil", port: "80", apiKey: "K" });
		expect(mockedAxios.request.mock.calls[0][0]).toMatchObject({
			url: "https://prowl.local:9697/api",
			headers: { "X-Api-Key": "SETTINGS_KEY" },
		});
		expect(out).toEqual({ success: true });
	});

	it("a caller apiKey alone uses the stored host", async () => {
		await broker.call("prowlarr.getIndexers", { apiKey: "K" });
		expect(mockedAxios.request.mock.calls[0][0]).toMatchObject({
			url: "https://prowl.local:9697/api/v1/indexer",
			headers: { "X-Api-Key": "K" },
		});
	});
});
