import { COMPLETED_STATES } from "./torrent.import.utils";

export type DownloadState = "queued" | "downloading" | "paused" | "completed" | "failed" | "unknown";
export const DOWNLOAD_OPS = ["pause", "resume", "delete"] as const;
export type DownloadOp = (typeof DOWNLOAD_OPS)[number];

const DOWNLOADING = new Set(["downloading", "forcedDL", "metaDL", "forcedMetaDL"]);
const QUEUED = new Set(["queuedDL", "stalledDL", "checkingDL", "checkingResumeData", "allocating"]);
const PAUSED = new Set(["pausedDL", "stoppedDL"]);
const FAILED = new Set(["error", "missingFiles"]);
const NO_ETA = 8_640_000; // qBittorrent's "infinity"

/** qBittorrent state -> the Downloads state; a finished torrent that is still checked counts as completed. */
export const mapTorrentState = (state: unknown): DownloadState => {
	const s = String(state);
	if (COMPLETED_STATES.has(s) || s === "checkingUP") return "completed";
	if (DOWNLOADING.has(s)) return "downloading";
	if (QUEUED.has(s)) return "queued";
	if (PAUSED.has(s)) return "paused";
	if (FAILED.has(s)) return "failed";
	return "unknown";
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** One torrents/info row -> a Download row (no credentials or tracker data). */
export const toDownload = (t: any) => ({
	hash: String(t?.hash),
	name: String(t?.name ?? ""),
	state: mapTorrentState(t?.state),
	progress: num(t?.progress),
	size: num(t?.size),
	downloaded: num(t?.downloaded),
	speed: num(t?.dlspeed),
	eta: typeof t?.eta === "number" && t.eta >= 0 && t.eta < NO_ETA ? t.eta : null,
	savePath: String(t?.save_path ?? ""),
});

/** A torrent info hash: SHA-1 (40 hex) or SHA-256 (64 hex). */
export const isInfoHash = (h: unknown): h is string => typeof h === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(h);

export const isDownloadOp = (op: unknown): op is DownloadOp => DOWNLOAD_OPS.includes(op as DownloadOp);
