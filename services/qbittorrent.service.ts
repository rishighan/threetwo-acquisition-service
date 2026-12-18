import { qBittorrentClient } from "@robertklep/qbittorrent";
import type { Context, ServiceBroker } from "moleculer";
import { Errors, Service } from "moleculer";
import parseTorrent from "parse-torrent";
import { DownloadOp, isDownloadOp, isInfoHash, toDownload } from "../utils/qbittorrent.downloads.utils";
import { envMs, parsePathMap, pollTorrents, withTimeout } from "../utils/torrent.import.utils";

/**
 * Accept a magnet link, or an http(s) URL whose host is allowed. Returns true for a magnet.
 * The server fetches http(s) URLs, so anything else would be a request forgery.
 */
export function assertAllowedUrl(raw: string, allowedHosts: string[]): boolean {
	if (typeof raw === "string" && raw.startsWith("magnet:?")) return true;
	let url: URL | undefined;
	try {
		url = new URL(raw);
	} catch {
		url = undefined;
	}
	const hosts = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
	if (!url || !["http:", "https:"].includes(url.protocol) || !hosts.includes(url.hostname.toLowerCase())) {
		throw new Errors.MoleculerClientError("Torrent URL is not allowed", 422, "URL_NOT_ALLOWED");
	}
	return false;
}

/** Logs the error code only (qBittorrent errors carry host and credentials) and returns a safe error. */
function sanitized(logger: { error: (m: string) => void }, action: string, err: unknown, message: string, type: string) {
	const e = err as { code?: unknown; name?: unknown };
	logger.error(`${action} failed: ${String(e?.code ?? e?.name ?? "error")}`);
	return new Errors.MoleculerError(message, 502, type);
}

interface QBittorrentCredentials {
	client: {
		host: {
			username: string;
			password: string;
			hostname: string;
			port: string;
			protocol: string;
		};
	};
}

interface ConnectParams {
	username: string;
	password: string;
	hostname: string;
	port: string;
	protocol: string;
	name?: string;
}

interface AddTorrentParams {
	torrentToDownload: string;
	comicObjectId: string;
	paused?: boolean;
}

interface ControlParams {
	hash: string;
	op: DownloadOp;
	deleteFiles?: boolean;
}

interface InfoHashesParams {
	infoHashes: string[];
}

interface TorrentRealTimeStatsParams {
	infoHashes: { _id: string; infoHashes: string[] }[];
}

interface TorrentDetail {
	torrent: Record<string, unknown>;
}

interface TorrentDetailsGroup {
	_id: string;
	details: TorrentDetail[];
}

interface SyncMaindata {
	torrents: Record<string, Record<string, unknown>>;
	rid?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type QBittorrentMeta = any;

export default class QBittorrentService extends Service {
	private meta!: QBittorrentMeta;

	private rid = 0;

	private polling = false;

	private completionPoll?: NodeJS.Timeout;

	// @ts-ignore -- Moleculer requires this constructor signature for service instantiation
	constructor(broker: ServiceBroker) {
		super(broker);
		this.parseServiceSchema({
			name: "qbittorrent",
			mixins: [],
			hooks: {},
			settings: {},
			actions: {
				// Returns the plaintext password: protected, so only services on this node can call it.
				fetchQbittorrentCredentials: {
					visibility: "protected",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => this.broker.call("settings.getSettings", {
							settingsKey: "bittorrent",
						}),
				},
				connect: {
					rest: "POST /connect",
					handler: (ctx: Context<ConnectParams>) => {
						const { username, password, hostname, port, protocol } = ctx.params;

						// eslint-disable-next-line new-cap
						this.meta = new qBittorrentClient(
							`${protocol}://${hostname}:${port}`,
							`${username}`,
							`${password}`,
						);
						// Never log the client: it holds the password.
						this.logger.info(`qBittorrent client created for ${protocol}://${hostname}:${port}`);
						if (this.meta) {
							return { success: true, message: "Logged in successfully" };
						}
						return { success: false, message: "Failed to connect" };
					},
				},
				loginWithStoredCredentials: {
					rest: "POST /loginWithStoredCredentials",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => {
						try {
							const result: QBittorrentCredentials | undefined = await this.broker.call(
								"qbittorrent.fetchQbittorrentCredentials",
								{},
							);
							if (result !== undefined) {
								const {
									client: {
										host: { username, password, hostname, port, protocol },
									},
								} = result;

								const connection = await this.broker.call("qbittorrent.connect", {
									username,
									password,
									hostname,
									port,
									protocol,
								});
								this.logger.info("qbittorrent connection details:");
								this.logger.info(JSON.stringify(connection, null, 4));
								return connection;
							}
							return {
								error: null,
								message: "Qbittorrent credentials not found.",
							};
						} catch (err) {
							// Never return the raw error: axios/qbittorrent errors carry config, headers and credentials.
							const e = err as { message?: unknown; code?: unknown };
							return {
								error: {
									message: String(e?.message ?? "unknown error").replace(
										/(password|pass|pwd|api_?key|token)=[^&\s]*/gi,
										"$1=***",
									),
									...(e?.code !== undefined ? { code: e.code } : {}),
								},
								message:
									"Qbittorrent credentials not found, please configure them in Settings.",
							};
						}
					},
				},

				getClientInfo: {
					rest: "GET /getClientInfo",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => {
						await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
						return {
							buildInfo: await this.meta.app.buildInfo(),
							version: await this.meta.app.version(),
							webAPIVersion: await this.meta.app.webapiVersion(),
						};
					},
				},
				addTorrent: {
					rest: "POST /addTorrent",
					handler: async (ctx: Context<AddTorrentParams>) => {
						// Allowed: the stored Prowlarr host plus TORRENT_URL_HOSTS (comma-separated indexer hosts).
						const s: Record<string, unknown> = await this.broker.call("settings.get", {
							keys: ["acquisition.prowlarr.hostname"],
						});
						const { torrentToDownload, comicObjectId, paused = false } = ctx.params;
						const isMagnet = assertAllowedUrl(torrentToDownload, [
							String(s["acquisition.prowlarr.hostname"] ?? ""),
							...(process.env.TORRENT_URL_HOSTS ?? "").split(","),
						]);
						try {
							await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
							// Never log the URL: indexer download links carry an API key.
							let torrent: string | Buffer = torrentToDownload;
							if (!isMagnet) {
								// No redirects: they could lead off the allow-list.
								const response = await fetch(torrentToDownload, {
									redirect: "error",
									signal: AbortSignal.timeout(30_000),
								});
								if (!response.ok) throw new Error(`HTTP ${response.status}`);
								torrent = Buffer.from(await response.arrayBuffer());
							}
							// Throws when the body is not a torrent (e.g. an HTML error page).
							const { name, infoHash, announce } = parseTorrent(torrent);
							const result = await this.meta.torrents.add(
								isMagnet ? { urls: torrent, paused } : { torrents: { buffer: torrent }, paused },
							);
							await this.broker.call("library.applyTorrentDownloadMetadata", {
								name,
								torrentToDownload,
								comicObjectId,
								announce,
								infoHash,
							});
							// infoHash links the torrent to its want (library.setWantedDownload).
							return { result, infoHash };
						} catch (err) {
							// Never return or log the raw error: it can carry the URL and its API key.
							const e = err as { code?: unknown; name?: unknown };
							this.logger.error(`addTorrent failed: ${String(e?.code ?? e?.name ?? "error")}`);
							throw new Errors.MoleculerError("Failed to add torrent", 502, "ADD_TORRENT_FAILED");
						}
					},
				},
				getTorrents: {
					rest: "POST /getTorrents",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => {
						await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
						return this.meta.torrents.info();
					},
				},
				getTorrentProperties: {
					rest: "POST /getTorrentProperties",
					handler: async (ctx: Context<InfoHashesParams>) => {
						try {
							const { infoHashes } = ctx.params;
							await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
							return this.meta.torrents.info({
								hashes: infoHashes,
							});
						} catch (err) {
							this.logger.error("An error occurred:", err);
							// Consider handling the error more gracefully here, possibly returning an error response
							throw err; // or return a specific error object/message
						}
					},
				},
				getTorrentRealTimeStats: {
					rest: "POST /getTorrentRealTimeStats",
					handler: async (ctx: Context<TorrentRealTimeStatsParams>) => {
						const { infoHashes } = ctx.params;
						await this.broker.call("qbittorrent.loginWithStoredCredentials", {});

						try {
							// Increment rid for each call
							this.rid = typeof this.rid === "number" ? this.rid + 1 : 0;
							const data: SyncMaindata = await this.meta.sync.maindata(this.rid);
							const torrentDetails: TorrentDetailsGroup[] = [];

							infoHashes.forEach(({ _id, infoHashes: hashes }) => {
								// Initialize an object to hold details for this _id
								const details: TorrentDetail[] = [];

								hashes.forEach((hash) => {
									// Assuming 'data.torrents[hash]' retrieves the details for the hash
									const torrent = data.torrents[hash];
									if (torrent) {
										details.push({
											torrent,
										});
									}
								});

								// If you have details for this _id, add them to the main array
								if (details.length > 0) {
									torrentDetails.push({
										_id,
										details,
									});
								}
							});
							// Update rid with the latest value if needed based on the response
							// Assuming `data.rid` contains the latest rid from the server
							if (data.rid !== undefined) {
								this.rid = data.rid;
								this.logger.info(`rid is ${this.rid}`);
							}
							this.logger.info(JSON.stringify(torrentDetails, null, 4));
							return torrentDetails;
						} catch (err) {
							this.logger.error(err);
							throw err;
						}
					},
				},
				// Broker-only (no rest): the Downloads page reads these through core.
				listDownloads: {
					handler: async () => {
						try {
							await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
							if (!this.meta) throw Object.assign(new Error("not configured"), { code: "NOT_CONFIGURED" });
							const rows = await withTimeout(this.meta.torrents.info(), 30_000);
							return (Array.isArray(rows) ? rows : []).map(toDownload);
						} catch (err) {
							throw sanitized(this.logger, "listDownloads", err, "Failed to list downloads", "LIST_DOWNLOADS_FAILED");
						}
					},
				},
				control: {
					handler: async (ctx: Context<ControlParams>) => {
						const { hash, op, deleteFiles = false } = ctx.params;
						if (!isInfoHash(hash)) throw new Errors.MoleculerClientError("Invalid torrent hash", 422, "INVALID_HASH");
						if (!isDownloadOp(op)) throw new Errors.MoleculerClientError("Invalid operation", 422, "INVALID_OP");
						try {
							await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
							if (!this.meta) throw Object.assign(new Error("not configured"), { code: "NOT_CONFIGURED" });
							const t = this.meta.torrents;
							await withTimeout(op === "delete" ? t.delete(hash, deleteFiles === true) : t[op](hash), 30_000);
							return { ok: true };
						} catch (err) {
							throw sanitized(this.logger, "control", err, "Failed to control download", "CONTROL_DOWNLOAD_FAILED");
						}
					},
				},
				determineDownloadApps: {
					rest: "",
					// 1. Parse the incoming search query
					// to make sure that it is well-formed
					// At the very least, it should have name, year, number
					// 2. Choose between download mediums based on user-preference?
					// possible choices are: DC++, Torrent
					// 3. Perform the search on those media with the aforementioned search query
					// 4. Choose a subset of relevant search results,
					// and score them
					// 5. Download the highest-scoring, relevant result
					handler: () => undefined,
				},
			},
			methods: {
				/**
				 * Completion poll (every TORRENT_POLL_MS): finished torrents of wants are handed to
				 * core's import, which checks the file landed. One run at a time.
				 */
				async pollCompleted() {
					if (this.polling) return;
					this.polling = true;
					const T = 30_000; // The qBittorrent client has no timeout of its own.
					try {
						await pollTorrents({
							listWants: () => this.broker.call("library.listDownloadWants", { kind: "torrent" }),
							info: async (hashes) => {
								await this.broker.call("qbittorrent.loginWithStoredCredentials", {});
								if (!this.meta) throw Object.assign(new Error("not configured"), { code: "NOT_CONFIGURED" });
								return withTimeout(this.meta.torrents.info({ hashes }), T);
							},
							files: (hash) => withTimeout(this.meta.torrents.files(hash), T),
							importFile: (p) => this.broker.call("library.importDownloadedComic", p, { timeout: 120_000 }),
							pathMap: parsePathMap(process.env.DOWNLOAD_PATH_MAP),
							log: (line) => this.logger.info(line),
						});
					} catch (err) {
						// Code only: qBittorrent errors can carry the host and credentials.
						const e = err as { code?: unknown; name?: unknown };
						this.logger.warn(`torrent completion poll failed (${String(e?.code ?? e?.name ?? "error")})`);
					} finally {
						this.polling = false;
					}
				},
			},
			started() {
				this.logger.info(`Initializing rid...`);
				this.rid = 0;
				this.logger.info(`rid is ${this.rid}`);
				this.completionPoll = setInterval(() => this.pollCompleted(), envMs("TORRENT_POLL_MS", 60_000));
			},
			stopped() {
				clearInterval(this.completionPoll);
			},
		});
	}
}
