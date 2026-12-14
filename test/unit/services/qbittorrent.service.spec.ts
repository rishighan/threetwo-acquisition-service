import { ServiceBroker } from "moleculer";

const clientCtor = jest.fn();
jest.mock("@robertklep/qbittorrent", () => ({
	qBittorrentClient: function QB(this: any, url: string, user: string, pass: string) {
		clientCtor(url, user, pass);
		this.password = pass;
	},
}));

// eslint-disable-next-line import/first
import QBittorrentService from "../../../services/qbittorrent.service";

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
});
