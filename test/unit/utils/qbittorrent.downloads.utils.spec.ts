import { isDownloadOp, isInfoHash, mapTorrentState, toDownload } from "../../../utils/qbittorrent.downloads.utils";

describe("mapTorrentState", () => {
	it.each([
		["downloading", "downloading"], ["forcedDL", "downloading"], ["metaDL", "downloading"],
		["stalledDL", "queued"], ["queuedDL", "queued"],
		["pausedDL", "paused"], ["stoppedDL", "paused"],
		["uploading", "completed"], ["stalledUP", "completed"], ["pausedUP", "completed"], ["checkingUP", "completed"],
		["error", "failed"], ["missingFiles", "failed"],
		["moving", "unknown"], [undefined, "unknown"],
	])("%s -> %s", (s, want) => expect(mapTorrentState(s)).toBe(want));
});

describe("toDownload", () => {
	it("maps eta infinity and negatives to null and tolerates missing fields", () => {
		expect(toDownload({ hash: "h", eta: 8640000 }).eta).toBeNull();
		expect(toDownload({ hash: "h", eta: -1 }).eta).toBeNull();
		expect(toDownload({ hash: "h" })).toMatchObject({ name: "", state: "unknown", progress: 0, speed: 0, savePath: "" });
	});
});

describe("validation", () => {
	it("accepts 40 and 64 hex hashes only", () => {
		expect(isInfoHash("A".repeat(40))).toBe(true);
		expect(isInfoHash("a".repeat(64))).toBe(true);
		expect([ "a".repeat(41), "g".repeat(40), "", 1, undefined ].some(isInfoHash)).toBe(false);
	});
	it("accepts the three ops only", () => {
		expect(["pause", "resume", "delete"].every(isDownloadOp)).toBe(true);
		expect(isDownloadOp("stop")).toBe(false);
	});
});
