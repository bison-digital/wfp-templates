import * as Cloudflare from "@alchemy.run/cloudflare";
import { testName } from "../names.ts";
import { channelsPlatform } from "./manage-scripts-channels.ts";

/** The platform Worker the channels cases drive. See {@link channelsPlatform}. */
export default class ChannelsPlatform extends Cloudflare.Worker<ChannelsPlatform>()(
  "ManageScriptsChannelsPlatform",
  { main: import.meta.filename, name: testName("channels-platform"), workersDev: true },
  channelsPlatform,
) {}
