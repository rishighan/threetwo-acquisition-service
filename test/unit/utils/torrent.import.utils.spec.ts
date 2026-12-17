import {
	completedTorrents,
	envMs,
	mapDownloadPath,
	parsePathMap,
	pickComicFile,
	pollTorrents,
	torrentSignals,
	withTimeout,
} from "../../../utils/torrent.import.utils";

/** A torrents/info entry with the fields qBittorrent's Web API documents. */
const torrent = (over: any = {}) => ({
	hash: "c12f",
	name: "Saga 012 (2013)",
	progress: 1,
	state: "stalledUP",
	amount_left: 0,
	completion_on: 1765900300,
	save_path: "/downloads/",
	content_path: "/downloads/Saga 012 (2013).cbz",
	...over,
});

describe("torrentSignals / completedTorrents", () => {
	it("gives every signal qBittorrent sends", () => {
		expect(torrentSignals(torrent())).toEqual({ progress: true, state: true, amount_left: true, completion_on: true });
		expect(torrentSignals({ progress: 1, state: "uploading" })).toEqual({ progress: true, state: true });
	});

	it.each([
		["seeding", {}, true],
		["paused after completion (v4)", { state: "pausedUP" }, true],
		["stopped after completion (v5)", { state: "stoppedUP" }, true],
		["downloading", { progress: 0.5, state: "downloading", amount_left: 10, completion_on: -1 }, false],
		["rechecking", { state: "checkingUP" }, false],
		["progress 1 but bytes left", { amount_left: 5 }, false],
		["no completion time", { completion_on: -1 }, false],
		["error state", { state: "error" }, false],
	])("%s -> %s", (_n, over, done) => {
		expect(completedTorrents([torrent(over)]).length === 1).toBe(done);
	});

	it("tolerates a non-array", () => {
		expect(completedTorrents(undefined as any)).toEqual([]);
	});
});

describe("pickComicFile", () => {
	it("picks the largest comic archive", () => {
		expect(
			pickComicFile([
				{ name: "Saga/cover.jpg", size: 900 },
				{ name: "Saga/Saga 012.cbr", size: 100 },
				{ name: "Saga/Saga 012 (HD).CB7", size: 300 },
			])
		).toEqual({ name: "Saga/Saga 012 (HD).CB7", size: 300 });
		expect(pickComicFile([{ name: "Saga.pdf", size: 1 }])).toBeNull();
	});
});

describe("parsePathMap / mapDownloadPath", () => {
	it("maps the client prefix on a path boundary; no map -> unchanged", () => {
		const map = parsePathMap("/downloads/ => /comics/incoming");
		expect(map).toEqual({ from: "/downloads/", to: "/comics/incoming" });
		expect(mapDownloadPath("/downloads/Saga/x.cbz", map)).toBe("/comics/incoming/Saga/x.cbz");
		expect(mapDownloadPath("/downloads2/x.cbz", map)).toBe("/downloads2/x.cbz");
		expect(mapDownloadPath("/downloads/x.cbz", parsePathMap(undefined))).toBe("/downloads/x.cbz");
		expect(parsePathMap("/a=>/b=>/c")).toBeNull();
	});
});

describe("envMs / withTimeout", () => {
	it("envMs reads a positive integer, else the default", () => {
		expect(envMs("X", 60_000, { X: "5000" })).toBe(5000);
		expect(envMs("X", 60_000, { X: "0" })).toBe(60_000);
		expect(envMs("X", 60_000, {})).toBe(60_000);
	});

	it("withTimeout rejects a hung call and passes a quick one", async () => {
		await expect(withTimeout(new Promise(() => undefined), 5)).rejects.toMatchObject({ code: "ETIMEDOUT" });
		await expect(withTimeout(Promise.resolve(1), 1000)).resolves.toBe(1);
	});
});

describe("pollTorrents", () => {
	const deps = (over: any = {}) => {
		const lines: string[] = [];
		const d = {
			listWants: jest.fn(async () => [{ id: "c12f" }, { id: "d34e" }]),
			info: jest.fn(async () => [torrent(), torrent({ hash: "d34e", progress: 0.4, state: "downloading", amount_left: 9 })]),
			files: jest.fn(async () => [
				{ name: "Saga 012 (2013).cbz", size: 52428800, progress: 1 },
				{ name: "info.nfo", size: 10, progress: 1 },
			]),
			importFile: jest.fn(async () => ({ ok: true, state: "imported" })),
			pathMap: parsePathMap("/downloads=>/comics/incoming"),
			log: (l: string) => lines.push(l),
			...over,
		};
		return { d, lines };
	};

	it("asks qBittorrent once for all hashes and hands only complete torrents to core, mapped, with signals and size", async () => {
		const { d, lines } = deps();
		await pollTorrents(d);
		expect(d.info).toHaveBeenCalledTimes(1);
		expect(d.info).toHaveBeenCalledWith(["c12f", "d34e"]);
		expect(d.files).toHaveBeenCalledWith("c12f");
		expect(d.importFile).toHaveBeenCalledTimes(1);
		expect(d.importFile).toHaveBeenCalledWith({
			download: { kind: "torrent", id: "c12f" },
			file: "/comics/incoming/Saga 012 (2013).cbz",
			size: 52428800,
			signals: { progress: true, state: true, amount_left: true, completion_on: true, file_progress: true },
		});
		expect(lines).toEqual([
			"torrent c12f: progress=true,state=true,amount_left=true,completion_on=true,file_progress=true -> imported",
			"torrent d34e: progress=false,state=false,amount_left=false,completion_on=true -> not complete",
		]);
	});

	it("a torrent without a comic archive goes to core with file null (core records the error)", async () => {
		const { d } = deps({ files: jest.fn(async () => [{ name: "Saga.pdf", size: 5 }]) });
		await pollTorrents(d);
		expect(d.importFile).toHaveBeenCalledWith(expect.objectContaining({ file: null, size: undefined }));
	});

	it("does not call qBittorrent without wants; a failure is logged by code only and the rest go on", async () => {
		const none = deps({ listWants: jest.fn(async () => []) });
		await pollTorrents(none.d);
		expect(none.d.info).not.toHaveBeenCalled();

		const { d, lines } = deps({
			info: jest.fn(async () => [torrent(), torrent({ hash: "e56f" })]),
			importFile: jest
				.fn()
				.mockRejectedValueOnce(Object.assign(new Error("http://user:pw@qb/ failed"), { code: "ECONNRESET" }))
				.mockResolvedValueOnce({ ok: true, state: "waiting", reason: "unstable" }),
		});
		await pollTorrents(d);
		expect(lines[0]).toMatch(/c12f: .* -> import failed \(ECONNRESET\)$/);
		expect(lines[1]).toMatch(/e56f: .* -> waiting \(unstable\)$/);
		expect(lines.join("\n")).not.toMatch(/pw|http/);
	});
});
