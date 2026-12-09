import { z } from "zod";
import type { Bindings } from "./bindings";
import { FIRST_PEPPER_ID, type CodePeppers } from "./utils";

const PepperId = z.string().regex(/^[a-z0-9]+$/i, "letters and digits only");

const Secret = z.string().trim().min(1);

const PepperEnv = z.object({
  CODE_PEPPER: Secret,
  CODE_PEPPER_ID: PepperId.default(FIRST_PEPPER_ID),
  CODE_PEPPERS_OLD: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (!value) return {};

      try {
        return JSON.parse(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "not JSON" });

        return z.NEVER;
      }
    })
    .pipe(z.record(PepperId, Secret)),
});

/**
 * The code peppers from the Worker's secrets. `CODE_PEPPER` is the current
 * one and `CODE_PEPPER_ID` its id (default "1"). `CODE_PEPPERS_OLD`, a JSON
 * object of id to pepper, keeps earlier peppers so hashes made with them
 * still match. Throws on a bad setting; the error names the setting, never a
 * value. Rotation steps: docs/deploy.md.
 */
export function codePeppersFor(env: Bindings): CodePeppers {
  const parsed = PepperEnv.safeParse(env);

  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(", ");
    throw new Error(`Code pepper settings are invalid: ${names}`);
  }

  const { CODE_PEPPER, CODE_PEPPER_ID, CODE_PEPPERS_OLD } = parsed.data;

  if (CODE_PEPPER_ID in CODE_PEPPERS_OLD) throw new Error("CODE_PEPPERS_OLD must not hold the CODE_PEPPER_ID");

  return {
    current: { id: CODE_PEPPER_ID, secret: CODE_PEPPER },
    byId: new Map([...Object.entries(CODE_PEPPERS_OLD), [CODE_PEPPER_ID, CODE_PEPPER]]),
  };
}
