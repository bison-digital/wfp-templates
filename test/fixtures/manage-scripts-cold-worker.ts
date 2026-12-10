import * as Cloudflare from "@alchemy.run/cloudflare";
import { platform } from "./manage-scripts-platform.ts";

/**
 * A second platform Worker with the same `ManageScripts` binding. No test calls
 * it until the template's code has changed, so its first `create` runs in an
 * isolate that never downloaded the template.
 */
export default class ManageScriptsColdWorker extends Cloudflare.Worker<ManageScriptsColdWorker>()(
  "ManageScriptsColdWorker",
  { main: import.meta.filename, workersDev: true },
  platform,
) {}
