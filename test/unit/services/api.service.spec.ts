import { ServiceBroker } from "moleculer";
import ApiService, { allowedOrigins } from "../../../services/api.service";

describe("allowedOrigins", () => {
	it("splits a list, drops blanks and *", () => {
		expect(allowedOrigins(" http://a:1, *,,http://b ")).toEqual(["http://a:1", "http://b"]);
	});
	it("defaults to the dev UI origin", () => {
		expect(allowedOrigins()).toEqual(["http://localhost:5173"]);
	});
});


describe("api gateway", () => {
	const broker = new ServiceBroker({ logger: false });
	const search = jest.fn().mockResolvedValue({ ok: 1 });
	let base: string;

	beforeAll(async () => {
		process.env.PORT = "0";
		broker.createService({ name: "prowlarr", actions: { search, connect: jest.fn() } });
		broker.createService({ name: "qbittorrent", actions: { connect: jest.fn(), addTorrent: jest.fn() } });
		const api: any = broker.createService(ApiService);
		await broker.start();
		base = `http://127.0.0.1:${api.server.address().port}`;
	});
	afterAll(() => broker.stop());

	it("publishes the UI's actions", async () => {
		const res = await fetch(`${base}/api/prowlarr/search`, { method: "POST" });
		expect(res.status).toBe(200);
		expect(search).toHaveBeenCalled();
	});

	it.each(["/api/prowlarr/connect", "/api/qbittorrent/connect", "/api/qbittorrent/fetchQbittorrentCredentials", "/logs/"])(
		"does not publish %s",
		async (path) => {
			expect((await fetch(`${base}${path}`, { method: "POST" })).status).toBe(404);
		},
	);

	it("never answers CORS with *", async () => {
		const res = await fetch(`${base}/api/prowlarr/search`, {
			method: "OPTIONS",
			headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" },
		});
		expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
		expect(res.headers.get("access-control-allow-origin")).not.toBe("http://evil.example");
	});
});
