import * as Cloudflare from "@alchemy.run/cloudflare";
import { platformOf } from "./manage-scripts-platform.ts";
import { OperatorToken, Template } from "./manage-scripts-shared.ts";

/**
 * A platform Worker whose `ManageScripts` calls the Cloudflare API with the
 * operator's token from the Secrets Store ({@link OperatorToken}), so the
 * deploy creates no token for it. See {@link platformOf}.
 */
export default class ManageScriptsTokenWorker extends Cloudflare.Worker<ManageScriptsTokenWorker>()(
  "ManageScriptsTokenWorker",
  { main: import.meta.filename, workersDev: true },
  platformOf(Template, OperatorToken),
) {}
