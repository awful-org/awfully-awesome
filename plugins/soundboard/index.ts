import { definePlugin } from "$lib/plugins/api";
import { manifest } from "./manifest";
import { parseSoundLink } from "./links";
import SoundboardCard from "./SoundboardCard.svelte";
import SoundboardWidget from "./SoundboardWidget.svelte";

export default definePlugin({
  manifest,
  localCard: SoundboardCard,
  // Pinnable without any card: the host mounts card-less widgets for
  // plugins that have no card surface.
  widget: SoundboardWidget,
  commands: {
    soundboard: (args, host) => {
      if (!args.trim()) {
        host.showLocalCard();
        return;
      }
      const link = parseSoundLink(args);
      if (!link) {
        throw new Error("Use a MyInstants or Voicemod Tuna link: /soundboard https://www.myinstants.com/en/instant/vine-boom-sound-70972/");
      }
      // The id tells one run of the command from the card being drawn again.
      host.showLocalCard({ link, id: crypto.randomUUID() });
    },
  },
});
