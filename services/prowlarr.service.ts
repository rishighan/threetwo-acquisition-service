import axios from "axios";
import type { Context, ServiceBroker } from "moleculer";
import { Errors, Service } from "moleculer";

interface ConnectParams {
	host?: string;
	port?: string;
	apiKey?: string;
}

interface ProwlarrQuery {
	host?: string;
	port?: string;
	apiKey?: string;
	query: string;
	type: string;
	indexerIds?: number[];
	categories: number[];
	limit: number;
	offset: number;
}

interface SearchParams {
	prowlarrQuery: ProwlarrQuery;
}

const SETTING_KEYS = [
	"acquisition.prowlarr.protocol",
	"acquisition.prowlarr.hostname",
	"acquisition.prowlarr.port",
	"acquisition.prowlarr.apiKey",
	"acquisition.prowlarr.indexerIds",
];

interface Resolved {
	baseUrl: string;
	apiKey: string;
	indexerIds?: number[];
	fromQuery: boolean;
}

/**
 * Supplied host/port/apiKey win; any that are omitted are read from the
 * settings registry. A caller-chosen host or port must come with the caller's
 * own apiKey: the stored key is only ever sent to the stored host and port.
 * Credentials are never logged.
 */
async function resolveConnection(
	broker: ServiceBroker,
	p: { host?: string; port?: string; apiKey?: string; indexerIds?: number[] },
	wantIndexerIds = false
): Promise<Resolved> {
	if ((p.host || p.port) && !p.apiKey) {
		throw new Errors.MoleculerClientError(
			"An apiKey is required when host or port is supplied",
			422,
			"API_KEY_REQUIRED"
		);
	}
	let s: Record<string, any> = {};
	if (!p.host || !p.port || !p.apiKey || (wantIndexerIds && p.indexerIds === undefined)) {
		s = (await broker.call("settings.get", { keys: SETTING_KEYS })) as Record<string, any>;
	}
	const hostSupplied = !!p.host;
	const protocol = hostSupplied ? "http" : s["acquisition.prowlarr.protocol"] || "http";
	const host = p.host || s["acquisition.prowlarr.hostname"];
	const port = p.port || s["acquisition.prowlarr.port"];
	const apiKey = p.apiKey || s["acquisition.prowlarr.apiKey"];
	// Name only the setting key in errors; never include values.
	if (typeof host !== "string" || host.trim() === "") {
		throw new Errors.MoleculerClientError(
			"Prowlarr not configured (acquisition.prowlarr.hostname)",
			422,
			"NOT_CONFIGURED"
		);
	}
	if (typeof apiKey !== "string" || apiKey === "") {
		throw new Errors.MoleculerClientError(
			"Prowlarr not configured (acquisition.prowlarr.apiKey)",
			422,
			"NOT_CONFIGURED"
		);
	}
	const fromQuery = p.indexerIds !== undefined;
	const indexerIds = fromQuery
		? p.indexerIds
		: normalizeIds(s["acquisition.prowlarr.indexerIds"]);
	return { baseUrl: `${protocol}://${host}:${String(port)}`, apiKey, indexerIds, fromQuery };
}

/** Normalise a settings-sourced indexer list: scalar -> [n], invalid -> undefined. */
function normalizeIds(v: unknown): number[] | undefined {
	if (v === undefined || v === null) return undefined;
	const arr = Array.isArray(v) ? v : [v];
	const nums = arr.map((x) => (typeof x === "string" && x.trim() === "" ? NaN : Number(x)));
	if (nums.some((n) => !Number.isFinite(n))) return undefined;
	return nums;
}

/**
 * Run an axios call and rethrow a sanitized error: axios errors carry
 * config.headers (X-Api-Key), so never forward the original error.
 */
async function safeRequest<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err: any) {
		const status = err?.response?.status;
		throw new Errors.MoleculerError(
			status ? `Prowlarr request failed (HTTP ${status})` : "Prowlarr request failed",
			status && status >= 400 && status < 600 ? status : 502,
			"PROWLARR_REQUEST_FAILED"
		);
	}
}

export default class ProwlarrService extends Service {
	// @ts-ignore -- Moleculer requires this constructor signature for service instantiation
	constructor(broker: ServiceBroker) {
		super(broker);
		this.parseServiceSchema({
			name: "prowlarr",
			mixins: [],
			hooks: {},
			actions: {
				connect: {
					rest: "POST /connect",
					handler: async (ctx: Context<ConnectParams>) => {
						const { host, port, apiKey } = ctx.params;
						const result = await safeRequest(() =>
							axios.request({
								url: `http://${host}:${port}/api`,
								method: "GET",
								headers: {
									"X-Api-Key": apiKey,
								},
							})
						);
						this.logger.info(result.data);
					},
				},
				getIndexers: {
					rest: "GET /indexers",
					handler: async (ctx: Context<ConnectParams>) => {
						const { baseUrl, apiKey } = await resolveConnection(this.broker, ctx.params);
						const result = await safeRequest(() =>
							axios.request({
								url: `${baseUrl}/api/v1/indexer`,
								method: "GET",
								headers: {
									"X-Api-Key": apiKey,
								},
							})
						);
						return result.data;
					},
				},
				search: {
					rest: "GET /search",
					handler: async (ctx: Context<SearchParams>) => {
						const {
							prowlarrQuery: {
								indexerIds,
								categories,
								query,
								type,
								limit,
								offset,
							},
						} = ctx.params;
						const conn = await resolveConnection(this.broker, ctx.params.prowlarrQuery, true);
						const { baseUrl, apiKey } = conn;
						const ids = conn.indexerIds;
						const category = categories[0] ? categories.length === 1 : categories;
						const hasIds = !!ids && ids.length > 0;
						// Caller-supplied ids keep the legacy `indexer` encoding byte-identical.
						// Settings ids use Prowlarr's `indexerIds`, sent as repeated keys.
						// An empty list means "no filter": omit the param entirely.
						const legacyIndexer =
							hasIds && conn.fromQuery ? (ids![0] ? ids!.length === 1 : ids) : undefined;
						const fromSettings = hasIds && !conn.fromQuery;
						const result = await safeRequest(() =>
							axios({
								url: `${baseUrl}/api/v1/search`,
								method: "GET",
								params: {
									query,
									type,
									indexer: legacyIndexer,
									indexerIds: fromSettings ? ids : undefined,
									category,
									limit,
									offset,
								},
								...(fromSettings ? { paramsSerializer: { indexes: null } } : {}),
								headers: {
									Accept: "application/json",
									"X-Api-Key": `${apiKey}`,
								},
							})
						);
						return result.data;
					},
				},
				ping: {
					rest: "GET /ping",
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					handler: async (ctx: Context<Record<string, never>>) => {
						const foo = await axios.request({
							url: "http://192.168.1.183:9696/ping",
							method: "GET",
							headers: {
								Accept: "application/json",
								"X-Api-Key": "163ef9a683874f65b53c7be87354b38b",
							},
						});
						this.logger.info(foo.data);
						return true;
					},
				},
			},
			methods: {},
		});
	}
}
