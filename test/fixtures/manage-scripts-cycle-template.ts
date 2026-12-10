/// <reference types="@cloudflare/workers-types" />

interface CycleTemplateEnv {
  PLATFORM: Fetcher;
}

/**
 * The cycle template's code: `GET /whoami` asks the platform Worker, through
 * the template's `PLATFORM` binding, which props that binding carries.
 */
export default {
  async fetch(request: Request, env: CycleTemplateEnv): Promise<Response> {
    if (new URL(request.url).pathname === "/whoami") {
      return env.PLATFORM.fetch("https://platform/whoami");
    }
    return new Response("cycle-template", { status: 404 });
  },
};
