import { bool, method, nul, obj, plugin, Session, SessionId } from "@earendil-works/pi-roam/v1";
export const fixture = plugin("fixture.model-selection");
export const Gate = fixture.remote("gate", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: { waiting: method(obj({}), bool()), unblock: method(obj({}), nul()) },
});
