/**
 * Why a client's `templates` can't be bound, or `undefined` when they can. A
 * client binds at least one template, and each template under one key: a copy
 * carries its template's tag, never the key it was made under, so two keys
 * for one template would answer for the same copies, each as its own.
 *
 * @internal
 */
export const invalidTemplateKeys = (
  templates: Readonly<Record<string, { readonly FQN: string }>>,
): string | undefined => {
  const keys = Object.keys(templates);
  if (keys.length === 0) {
    return "ManageScripts binds no template: give `templates` at least one.";
  }
  const keysOf = new Map<string, string[]>();
  for (const [key, template] of Object.entries(templates)) {
    keysOf.set(template.FQN, [...(keysOf.get(template.FQN) ?? []), key]);
  }
  for (const [fqn, shared] of keysOf) {
    if (shared.length > 1) {
      return `ManageScripts binds template "${fqn}" under ${shared.map((key) => JSON.stringify(key)).join(" and ")}: a copy carries its template's tag, not a key, so the keys can't tell their copies apart. Bind each template under one key.`;
    }
  }
  return undefined;
};
