import * as Data from "effect/Data";

/**
 * A template's deployed code isn't the code its record says, by its `etag`:
 * the code the Worker holding `ManageScripts` was deployed with, or, for a
 * `PromotedScript`, the code its deploy recorded for its source.
 * `templateName` is that template's script name. Copies of a client's other
 * templates go on. Either a deploy is in progress, the template's code was
 * changed outside Alchemy (`alchemy drift --repair` uploads the template's
 * code from the checkout again; if that isn't the code the Worker was
 * deployed with, deploy the stack), or its `Template` refused the deploy that
 * uploaded it (`DurableObjectClassReused`). During a deploy the template is
 * uploaded before the Worker that copies it, and for a few seconds a request
 * can still reach that Worker's previous version, which stays its version to
 * the end of the request: retry in a new request, not inside this one.
 */
export class TemplateChanged extends Data.TaggedError("TemplateChanged")<{
  templateName: string;
  message: string;
}> {}
