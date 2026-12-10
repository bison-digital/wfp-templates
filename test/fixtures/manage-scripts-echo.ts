/// <reference types="@cloudflare/workers-types" />

import { WorkerEntrypoint } from "cloudflare:workers";

/** Returns the props of the service binding that called it. */
export class PropsEcho extends WorkerEntrypoint {
  props(): unknown {
    return this.ctx.props;
  }
}

export default {
  fetch: () => new Response("props-echo"),
};
