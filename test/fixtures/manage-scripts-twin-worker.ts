import * as Cloudflare from "@alchemy.run/cloudflare";
import { platformOf } from "./manage-scripts-platform.ts";
import { TwinTemplate } from "./manage-scripts-shared.ts";

/**
 * A platform Worker whose `ManageScripts` copies {@link TwinTemplate}, a
 * template of the same name as the main platform's, into the same namespace.
 * See {@link platformOf}.
 */
export default class ManageScriptsTwinWorker extends Cloudflare.Worker<ManageScriptsTwinWorker>()(
  "ManageScriptsTwinWorker",
  { main: import.meta.filename, workersDev: true },
  platformOf(TwinTemplate),
) {}
