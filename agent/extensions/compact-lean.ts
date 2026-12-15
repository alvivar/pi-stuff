import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LEAN_INSTRUCTIONS =
  "Replace anything that can be re-read with exact pointers to where it lives. Drop closed or superseded history that is no longer needed. Keep only what cannot be reconstructed from files or tools.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("compact-lean", {
    description:
      "Compact session context using pointers and non-reconstructible details",
    handler: async (args, ctx) => {
      const extra = args.trim();
      const customInstructions = extra
        ? `${extra}\n\n${LEAN_INSTRUCTIONS}`
        : LEAN_INSTRUCTIONS;

      ctx.compact({ customInstructions });
    },
  });
}
