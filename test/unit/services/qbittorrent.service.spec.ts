import { ServiceBroker } from "moleculer";

const clientCtor = jest.fn();
const torrentsAdd = jest.fn();
const torrentsInfo = jest.fn();
const torrentsFiles = jest.fn();
jest.mock("@robertklep/qbittorrent", () => ({
	qBittorrentClient: function QB(this: any, url: string, user: string, pass: string) {
		clientCtor(url, user, pass);
		this.password = pass;
		this.torrents = { add: torrentsAdd, info: torrentsInfo, files: torrentsFiles };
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

	it("fetchQbittorrentCredentials is internal: visibility protected, no rest route", () => {
		const a = service.schema.actions.fetchQbittorrentCredentials;
		expect(a.visibility).toBe("protected");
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

describe("qbittorrent.addTorrent", () => {
	const URL_WITH_KEY = "http://prowl.local:9696/1/download?apikey=SECRET_KEY";
	const torrentFile = require("bencode").encode({
		announce: "http://t/a",
		info: { name: "a.cbz", "piece length": 16384, pieces: Buffer.alloc(20), length: 1 },
	});
	let broker: ServiceBroker;
	let applyMeta: jest.Mock;
	let fetchSpy: jest.SpyInstance;

	beforeEach(async () => {
		torrentsAdd.mockReset().mockResolvedValue("Ok.");
		applyMeta = jest.fn();
		broker = new ServiceBroker({ logger: false });
		broker.createService({
			name: "settings",
			actions: { get: async () => ({ "acquisition.prowlarr.hostname": "prowl.local" }), getSettings: async () => legacy },
		});
		broker.createService({ name: "library", actions: { applyTorrentDownloadMetadata: applyMeta } });
		broker.createService(QBittorrentService);
		await broker.start();
		fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(new Response(torrentFile));
	});
	afterEach(async () => {
		fetchSpy.mockRestore();
		await broker.stop();
	});

	it("does not fetch a URL outside the allow-list", async () => {
		const e: any = await broker
			.call("qbittorrent.addTorrent", { torrentToDownload: "http://10.0.0.1/x", comicObjectId: "c" })
			.catch((x) => x);
		expect(e.type).toBe("URL_NOT_ALLOWED");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("adds the fetched torrent started, with a timeout and no redirects, and records its info hash", async () => {
		await broker.call("qbittorrent.addTorrent", { torrentToDownload: URL_WITH_KEY, comicObjectId: "c" });
		expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal) });
		expect(torrentsAdd).toHaveBeenCalledWith({ torrents: { buffer: Buffer.from(torrentFile) }, paused: false });
		expect(applyMeta.mock.calls[0][0].params).toMatchObject({ name: "a.cbz", comicObjectId: "c" });
	});

	it("adds a magnet without fetching, paused when asked", async () => {
		const magnet = `magnet:?xt=urn:btih:${"a".repeat(40)}&dn=x`;
		const res: any = await broker.call("qbittorrent.addTorrent", { torrentToDownload: magnet, comicObjectId: "c", paused: true });
		expect(res.infoHash).toBe("a".repeat(40)); // returned so the caller can link it to the want
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(torrentsAdd).toHaveBeenCalledWith({ urls: magnet, paused: true });
		expect(applyMeta.mock.calls[0][0].params.infoHash).toBe("a".repeat(40));
	});

	it.each([
		["an HTTP error", () => fetchSpy.mockResolvedValue(new Response("nope", { status: 500 }))],
		["a non-torrent body", () => fetchSpy.mockResolvedValue(new Response("<html>"))],
		["a network error", () => fetchSpy.mockRejectedValue(new Error(`failed ${URL_WITH_KEY}`))],
	])("fails with a sanitized error on %s and adds nothing", async (_, arrange) => {
		arrange();
		const e: any = await broker
			.call("qbittorrent.addTorrent", { torrentToDownload: URL_WITH_KEY, comicObjectId: "c" })
			.catch((x) => x);
		expect(e).toMatchObject({ type: "ADD_TORRENT_FAILED", message: "Failed to add torrent" });
		expect(JSON.stringify(e)).not.toContain("SECRET_KEY");
		expect(torrentsAdd).not.toHaveBeenCalled();
	});
});

describe("qbittorrent completion poll", () => {
	let broker: ServiceBroker;
	let service: any;
	const importDownloadedComic = jest.fn(async () => ({ ok: true, state: "imported" }));
	const listDownloadWants = jest.fn(async () => [{ id: "c12f" }]);

	beforeEach(async () => {
		torrentsInfo.mockReset().mockResolvedValue([
			{ hash: "c12f", progress: 1, state: "stalledUP", amount_left: 0, completion_on: 1, save_path: "/downloads" },
		]);
		torrentsFiles.mockReset().mockResolvedValue([{ name: "Saga 012.cbz", size: 10, progress: 1 }]);
		importDownloadedComic.mockClear();
		broker = new ServiceBroker({ logger: false });
		broker.createService({ name: "settings", actions: { getSettings: async () => legacy } });
		broker.createService({ name: "library", actions: { importDownloadedComic, listDownloadWants } });
		service = broker.createService(QBittorrentService);
		await broker.start();
	});
	afterEach(() => broker.stop());

	it("one torrents.info per run, hands the finished file to core; an overlapping run is skipped", async () => {
		await Promise.all([service.pollCompleted(), service.pollCompleted()]);
		expect(listDownloadWants).toHaveBeenCalledTimes(1);
		expect(torrentsInfo).toHaveBeenCalledTimes(1);
		expect(torrentsInfo).toHaveBeenCalledWith({ hashes: ["c12f"] });
		expect(importDownloadedComic).toHaveBeenCalledTimes(1);
		expect((importDownloadedComic.mock.calls[0] as any)[0].params).toMatchObject({
			download: { kind: "torrent", id: "c12f" },
			file: "/downloads/Saga 012.cbz",
			size: 10,
		});
	});

	it("polls on an interval after start and never after stop", async () => {
		await broker.stop();
		process.env.TORRENT_POLL_MS = "10";
		broker = new ServiceBroker({ logger: false });
		broker.createService({ name: "settings", actions: { getSettings: async () => legacy } });
		broker.createService({ name: "library", actions: { importDownloadedComic, listDownloadWants } });
		broker.createService(QBittorrentService);
		listDownloadWants.mockClear();
		try {
			await broker.start();
			await new Promise((r) => setTimeout(r, 50));
			expect(listDownloadWants).toHaveBeenCalled();
			await broker.stop();
			listDownloadWants.mockClear();
			await new Promise((r) => setTimeout(r, 50));
			expect(listDownloadWants).not.toHaveBeenCalled();
		} finally {
			delete process.env.TORRENT_POLL_MS;
		}
	});
});
