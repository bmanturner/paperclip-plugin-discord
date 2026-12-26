/**
 * Worker of the community install (see src/profile.ts and src/community-manifest.ts).
 *
 * The host starts `community/worker.js` from the community package root, which
 * imports this module and calls `runWorker`. `runWorker` in ./worker.js does not
 * start the RPC host here, because that file is not the process entrypoint.
 */
import plugin, { usePluginProfile } from "./worker.js";

usePluginProfile("community");

export default plugin;
