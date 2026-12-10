import { describe, expect, test } from "@alchemy.run/test";
import { invalidTemplateKeys } from "../src/internal/templateKeys.ts";

/**
 * A client's `templates`, checked when the platform Worker binds them. A copy
 * carries its template's tag, never the key it was made under, so a key is
 * only a name for one template.
 */
const template = (FQN: string) => ({ FQN });

describe(
  "a client's templates",
  { tags: ["unit", "provider:cloudflare", "provider:cloudflare:workersforplatforms"] },
  () => {
    test("one template per key binds", () => {
      expect(invalidTemplateKeys({ main: template("Canary") })).toBeUndefined();
      expect(
        invalidTemplateKeys({ stable: template("Stable"), canary: template("Canary") }),
      ).toBeUndefined();
    });

    test("no template is refused", () => {
      expect(invalidTemplateKeys({})).toContain("binds no template");
    });

    test("one template under two keys is refused, naming both", () => {
      const refused = invalidTemplateKeys({
        main: template("Canary"),
        canary: template("Canary"),
        stable: template("Stable"),
      });
      expect(refused).toContain('"Canary"');
      expect(refused).toContain('"main" and "canary"');
    });
  },
);
