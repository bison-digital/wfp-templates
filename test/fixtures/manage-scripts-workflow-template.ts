/// <reference types="@cloudflare/workers-types" />

/** The template a Workflow step copies: it only says what it is. */
export default {
  fetch: (): Response => new Response("workflow-template"),
};
