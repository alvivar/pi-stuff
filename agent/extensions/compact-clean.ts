import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CLEAN_INSTRUCTIONS =
	"Replace anything you can re-read with exact pointers to where it lives. Keep only what cannot be reconstructed.";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("compact-clean", {
		description: "Compact cleanly using pointers instead of re-readable content",
		handler: async (args, ctx) => {
			const extra = args.trim();
			const customInstructions = extra
				? `${CLEAN_INSTRUCTIONS}\n\n${extra}`
				: CLEAN_INSTRUCTIONS;

			ctx.compact({ customInstructions });
		},
	});
}
