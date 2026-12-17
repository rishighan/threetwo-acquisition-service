import { ServiceBroker } from "moleculer";
import ComicProcessorService from "../../../services/comicprocessor.service";

describe("comicProcessor processJob", () => {
	it("sends no AirDC++ host or credentials to socket.search", async () => {
		const broker = new ServiceBroker({ logger: false });
		const service: any = broker.createService(ComicProcessorService);
		const call = jest.spyOn(broker, "call").mockImplementation((async (name: string) =>
			name === "settings.getSettings" ? { client: { hubs: [{ value: "hub1" }] } } : undefined) as any);
		await service.processJob({ comic: { wanted: { volume: { id: "1", name: "Saga" }, issues: [{ issueNumber: "1" }] } } });
		const search = call.mock.calls.find(([name]) => name === "socket.search");
		expect(search?.[1]).toEqual({ query: expect.any(Object), namespace: "/automated" });
	});
});
