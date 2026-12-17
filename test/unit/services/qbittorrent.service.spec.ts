import { ServiceBroker } from "moleculer";

const clientCtor = jest.fn();
jest.mock("@robertklep/qbittorrent", () => ({
	qBittorrentClient: function QB(this: any, url: string, user: string, pass: string) {
		clientCtor(url, user, pass);
		this.password = pass;
	},
}));

// eslint-disable-next-line import/first
import QBittorrentService, { assertAllowedUrl } from "../../../services/qbittorrent.service";

const PW = "qb-SECRET-pw";
const legacy = {
	client: { host: { protocol: "http", hostname: "qb.local", port: "8080", username: "u", password: PW } },
};

describe("qbittorrent service credentials", () => {
	let broker: ServiceBroker;
	let service: any;
	let getSettings: jest.Mock;
	let logged: string[];

	beforeEach(async () => {
		clientCtor.mockReset();
		logged = [];
		broker = new ServiceBroker({
			logger: {
				type: "Console",
				options: { level: "info" },
			},
		});
		getSettings = jest.fn().mockResolvedValue(legacy);
		broker.createService({ name: "settings", actions: { getSettings } });
		service = broker.createService(QBittorrentService);
		await broker.start();
		for (const m of ["info", "warn", "error", "debug"] as const) {
			jest.spyOn(service.logger, m).mockImplementation((...a: any[]) => {
				logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
			});
		}
	});
	afterEach(async () => {
		jest.restoreAllMocks();
		await broker.stop();
	});

	it("fetchQbittorrentCredentials is internal: visibility public, no rest route", () => {
		const a = service.schema.actions.fetchQbittorrentCredentials;
		expect(a.visibility).toBe("public");
		expect(a.rest).toBeUndefined();
	});

	it("loginWithStoredCredentials still reads the stored credentials and connects", async () => {
		const out: any = await broker.call("qbittorrent.loginWithStoredCredentials", {});
		expect(getSettings).toHaveBeenCalledWith(
			expect.objectContaining({ params: { settingsKey: "bittorrent" } })
		);
		expect(clientCtor).toHaveBeenCalledWith("http://qb.local:8080", "u", PW);
		expect(out).toEqual({ success: true, message: "Logged in successfully" });
	});

	it("connect never logs the client (it holds the password)", async () => {
		await broker.call("qbittorrent.loginWithStoredCredentials", {});
		expect(logged.join("\n")).not.toContain(PW);
	});

	it("loginWithStoredCredentials returns a sanitized error, never the raw error object", async () => {
		const raw: any = Object.assign(new Error(`connect failed for password=${PW}`), {
			code: "ECONNREFUSED",
			config: { headers: { Authorization: "Bearer TOKEN" }, data: `username=u&password=${PW}` },
			request: { path: "/login" },
			response: { status: 403, headers: { "set-cookie": "SID=abc" } },
		});
		service.connect = undefined;
		const spy = jest.spyOn(broker, "call").mockImplementation((async (name: string) => {
			if (name === "qbittorrent.fetchQbittorrentCredentials") return legacy;
			if (name === "qbittorrent.connect") throw raw;
			return undefined;
		}) as any);
		const out: any = await service.schema.actions.loginWithStoredCredentials.handler.call(service, {});
		spy.mockRestore();
		const dump = JSON.stringify(out);
		expect(dump).not.toContain(PW);
		expect(dump).not.toContain("TOKEN");
		expect(dump).not.toContain("SID=abc");
		expect(out.error).toEqual({ message: expect.any(String), code: "ECONNREFUSED" });
		expect(out.message).toBe("Qbittorrent credentials not found, please configure them in Settings.");
	});
});

describe("assertAllowedUrl", () => {
	const hosts = ["prowl.local", " Indexer.Example "];
	it.each(["magnet:?xt=urn:btih:abc", "http://prowl.local:9696/1/download?x=1", "https://indexer.example/t.torrent"])(
		"allows %s",
		(u) => expect(() => assertAllowedUrl(u, hosts)).not.toThrow(),
	);
	it.each([
		"http://169.254.169.254/latest",
		"http://prowl.local.evil.com/x",
		"http://evil@127.0.0.1/x",
		"file:///etc/passwd",
		"ftp://prowl.local/x",
		"not a url",
	])("rejects %s", (u) => expect(() => assertAllowedUrl(u, hosts)).toThrow("Torrent URL is not allowed"));
	it("rejects everything when no host is configured", () => {
		expect(() => assertAllowedUrl("http://prowl.local/x", ["", " "])).toThrow();
	});
});

describe("qbittorrent.addTorrent url allow-list", () => {
	it("does not fetch a URL outside the allow-list", async () => {
		const broker = new ServiceBroker({ logger: false });
		broker.createService({
			name: "settings",
			actions: { get: async () => ({ "acquisition.prowlarr.hostname": "prowl.local" }), getSettings: async () => legacy },
		});
		broker.createService(QBittorrentService);
		await broker.start();
		const fetchSpy = jest.spyOn(global, "fetch");
		const e: any = await broker
			.call("qbittorrent.addTorrent", { torrentToDownload: "http://10.0.0.1/x", comicObjectId: "c" })
			.catch((x) => x);
		expect(e.type).toBe("URL_NOT_ALLOWED");
		expect(fetchSpy).not.toHaveBeenCalled();
		await broker.stop();
	});
});
