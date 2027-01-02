import { createRegistry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { pi } from "@rivet-dev/pi";
import { tangleProvider } from "@rivet-dev/sandbox-adapter/tangle";
import { setup } from "rivetkit";

// read, write, edit, and bash, running in the sandbox
const extensions = createRegistry();
extensions.install(CodingTools);

const agent = pi({
	model: "anthropic/claude-opus-5-5",
	registry: extensions,
	// Tangle: `npm add @tangle-network/sandbox` and set TANGLE_API_KEY.
	sandbox: tangleProvider(),
});

export const registry = setup({ use: { agent } });

registry.start();
