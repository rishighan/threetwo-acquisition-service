import path from "path";

/** qBittorrent states of a torrent that has all its data (seeding, queued or paused/stopped after completion). */
export const COMPLETED_STATES = new Set(["uploading", "stalledUP", "pausedUP", "stoppedUP", "queuedUP", "forcedUP"]);

/** Every completion signal qBittorrent gives for a torrent (torrents/info); a field it does not send is not a signal. */
export const torrentSignals = (t: any): Record<string, boolean> => ({
	progress: t?.progress === 1,
	state: COMPLETED_STATES.has(t?.state),
	...(typeof t?.amount_left === "number" ? { amount_left: t.amount_left === 0 } : {}),
	...(typeof t?.completion_on === "number" ? { completion_on: t.completion_on > 0 } : {}),
});

const allTrue = (signals: Record<string, boolean>) => Object.values(signals).every((s) => s === true);

/** The torrents whose every signal says complete. */
export const completedTorrents = (info: any[]) => (Array.isArray(info) ? info : []).filter((t) => allTrue(torrentSignals(t)));

/** Comic archive extensions a finished download is imported from. */
export const COMIC_EXTENSIONS = [".cbz", ".cbr", ".cb7"];

/** The comic archive to import from a torrent's files (torrents/files): the largest, or null when there is none. */
export const pickComicFile = <F extends { name: string; size: number }>(files: F[]): F | null =>
	(Array.isArray(files) ? files : [])
		.filter((f) => COMIC_EXTENSIONS.includes(path.extname(String(f?.name)).toLowerCase()))
		.sort((a, b) => b.size - a.size)[0] ?? null;

export type PathMap = { from: string; to: string } | null;

/** DOWNLOAD_PATH_MAP "qbittorrentPrefix=>coreDir" -> { from, to }; unset or malformed -> null (paths unchanged). */
export const parsePathMap = (raw: unknown): PathMap => {
	const [from, to, extra] = String(raw ?? "").split("=>").map((s) => s.trim());
	return from && to && extra === undefined ? { from, to } : null;
};

/** Rewrites a path qBittorrent reports into the same file as core sees it. */
export const mapDownloadPath = (p: string, map: PathMap): string => {
	if (!map) return p;
	const from = map.from.replace(/[\\/]+$/, "");
	if (p !== from && !p.startsWith(`${from}/`) && !p.startsWith(`${from}\\`)) return p;
	return path.posix.join(map.to, p.slice(from.length).replace(/\\/g, "/"));
};

/** A duration from env (milliseconds, a positive integer), else the default. */
export const envMs = (name: string, def: number, env: NodeJS.ProcessEnv = process.env) => {
	const n = Number(env[name]);
	return Number.isInteger(n) && n > 0 ? n : def;
};

/** Rejects with code ETIMEDOUT after `ms`; the timer is always cleared. */
export const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> => {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })), ms);
	});
	return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
};

const signalText = (s: Record<string, boolean>) => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(",");

export type PollDeps = {
	/** Core: wants waiting on a torrent, [{ id: infoHash }]. */
	listWants: () => Promise<{ id: string }[]>;
	/** qBittorrent torrents/info for these hashes (one request). */
	info: (hashes: string[]) => Promise<any[]>;
	/** qBittorrent torrents/files for one hash. */
	files: (hash: string) => Promise<any[]>;
	/** Core library.importDownloadedComic; core verifies the file landed before importing. */
	importFile: (p: { download: { kind: "torrent"; id: string }; file: string | null; size?: number; signals: Record<string, boolean> }) => Promise<any>;
	pathMap: PathMap;
	/** One short line per torrent: hash, signals, outcome. Never a URL, path or credential. */
	log: (line: string) => void;
};

/**
 * One completion poll: for each torrent want, ask qBittorrent once; for each torrent whose every
 * signal says complete, hand its comic file (mapped into core's paths) and the signals to core.
 * Core imports only when the file has landed; until then it answers "waiting" and the next poll retries.
 */
export const pollTorrents = async (d: PollDeps) => {
	const wants = await d.listWants();
	if (!wants.length) return;
	const info = await d.info(wants.map((w) => w.id));
	for (const t of Array.isArray(info) ? info : []) {
		const signals = torrentSignals(t);
		if (!allTrue(signals)) {
			d.log(`torrent ${t.hash}: ${signalText(signals)} -> not complete`);
			continue;
		}
		try {
			const f = pickComicFile(await d.files(t.hash));
			if (typeof f?.progress === "number") signals.file_progress = f.progress === 1;
			const file = f ? mapDownloadPath(path.posix.join(String(t.save_path), f.name), d.pathMap) : null;
			const res = await d.importFile({ download: { kind: "torrent", id: t.hash }, file, size: f?.size, signals });
			d.log(`torrent ${t.hash}: ${signalText(signals)} -> ${res?.state}${res?.reason ? ` (${res.reason})` : ""}`);
		} catch (err) {
			const e = err as { code?: unknown; name?: unknown };
			d.log(`torrent ${t.hash}: ${signalText(signals)} -> import failed (${String(e?.code ?? e?.name ?? "error")})`);
		}
	}
};
