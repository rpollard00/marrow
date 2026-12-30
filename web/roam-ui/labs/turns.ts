import { arr, int, method, obj, plugin, Server, str, WorkspaceId } from "@earendil-works/pi-roam/v1";

export const turns = plugin("marrow.labs").remote("turns", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { prompts: arr(obj({ session: WorkspaceId, name: str(), entry: int(), text: str() })) },
  methods: {
    fork: method(obj({ session: WorkspaceId, entry: int(), text: str() }), WorkspaceId),
  },
});
