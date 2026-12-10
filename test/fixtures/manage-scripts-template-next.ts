/// <reference types="@cloudflare/workers-types" />

import template, { Counter } from "./manage-scripts-template.ts";

export { Counter };

/**
 * The template's next code: the same routes, except that `GET /code` answers
 * `next`. Deploying it changes the template's etag, and nothing else.
 */
export default {
  async fetch(request: Request, env: Parameters<typeof template.fetch>[1]): Promise<Response> {
    if (new URL(request.url).pathname === "/code") return Response.json({ code: "next" });
    return template.fetch(request, env);
  },
};
