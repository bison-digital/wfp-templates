import * as Cloudflare from "@alchemy.run/cloudflare";
import { testName } from "../names.ts";
import { channelsPlatform } from "./manage-scripts-channels.ts";

/**
 * A second platform Worker with the same client. No case calls it until a
 * template's code has changed, so its first calls run in an isolate that
 * never downloaded either template. See {@link channelsPlatform}.
 */
export default class ChannelsColdPlatform extends Cloudflare.Worker<ChannelsColdPlatform>()(
  "ManageScriptsChannelsColdPlatform",
  { main: import.meta.filename, name: testName("channels-cold"), workersDev: true },
  channelsPlatform,
) {}
