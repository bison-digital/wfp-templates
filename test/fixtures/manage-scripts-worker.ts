import * as Cloudflare from "@alchemy.run/cloudflare";
import { platform } from "./manage-scripts-platform.ts";

/** The platform Worker every test drives. See {@link platform}. */
export default class ManageScriptsWorker extends Cloudflare.Worker<ManageScriptsWorker>()(
  "ManageScriptsWorker",
  { main: import.meta.filename, workersDev: true },
  platform,
) {}
