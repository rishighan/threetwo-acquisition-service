import axios from "axios";
import type { Context, ServiceBroker } from "moleculer";
import { Service } from "moleculer";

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
 * settings registry. Credentials are never logged.
 */
async function resolveConnection(
	broker: ServiceBroker,
	p: { host?: string; port?: string; apiKey?: string; indexerIds?: number[] },
	wantIndexerIds = false
): Promise<Resolved> {
	let s: Record<string, any> = {};
	if (!p.host || !p.port || !p.apiKey || (wantIndexerIds && p.indexerIds === undefined)) {
		s = (await broker.call("settings.get", { keys: SETTING_KEYS })) as Record<string, any>;
	}
	const hostSupplied = !!p.host;
	const protocol = hostSupplied ? "http" : s["acquisition.prowlarr.protocol"] || "http";
	const host = p.host || s["acquisition.prowlarr.hostname"];
	const port = p.port || s["acquisition.prowlarr.port"];
	const apiKey = p.apiKey || s["acquisition.prowlarr.apiKey"];
	const fromQuery = p.indexerIds !== undefined;
	const indexerIds = fromQuery ? p.indexerIds : s["acquisition.prowlarr.indexerIds"];
	return { baseUrl: `${protocol}://${host}:${port}`, apiKey, indexerIds, fromQuery };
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
						const result = await axios.request({
							url: `http://${host}:${port}/api`,
							method: "GET",
							headers: {
								"X-Api-Key": apiKey,
							},
						});
						this.logger.info(result.data);
					},
				},
				getIndexers: {
					rest: "GET /indexers",
					handler: async (ctx: Context<ConnectParams>) => {
						const { baseUrl, apiKey } = await resolveConnection(this.broker, ctx.params);
						const result = await axios.request({
							url: `${baseUrl}/api/v1/indexer`,
							method: "GET",
							headers: {
								"X-Api-Key": apiKey,
							},
						});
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
						// An empty list means "no filter": omit the indexer param.
						// Supplied ids keep their existing encoding; settings ids pass through as a list.
						const indexer =
							!ids || ids.length === 0
								? undefined
								: conn.fromQuery
								? ids[0]
									? ids.length === 1
									: ids
								: ids;
						const category = categories[0] ? categories.length === 1 : categories;
						const result = await axios({
							url: `${baseUrl}/api/v1/search`,
							method: "GET",
							params: {
								query,
								type,
								indexer,
								category,
								limit,
								offset,
							},
							headers: {
								Accept: "application/json",
								"X-Api-Key": `${apiKey}`,
							},
						});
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
