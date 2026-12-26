// Community install entrypoint: the host forks this file, so it starts the worker.
import { runWorker } from "@paperclipai/plugin-sdk";
import plugin from "../dist/community-worker.js";

runWorker(plugin, import.meta.url);
