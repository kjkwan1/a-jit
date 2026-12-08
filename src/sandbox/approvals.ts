import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { z } from "zod";
import type { Approve } from "../capabilities/dispatch.js";
import type { ApprovalAnswer, ApprovalRequest } from "../protocol.js";

/** After this many refusals in a row, stop asking until the page is reloaded. */
const MAX_DENIALS = 3;

const ApprovalAnswer = z.object({ id: z.string(), approved: z.boolean() }) satisfies z.ZodType<ApprovalAnswer>;

/**
 * Writes out all of `input` for the user. Invisible characters are escaped:
 * some of them reorder text, which could make an input look like another.
 */
export const describeInput = (input: unknown): string =>
  inspect(input, { depth: null, maxArrayLength: null, maxStringLength: null, breakLength: 60 }).replace(
    /\p{Cf}/gu,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );

export type Approvals = ReturnType<typeof createApprovals>;

/**
 * Asks one page's user to approve calls, one at a time. `show` displays a
 * request, or with null takes down the current one.
 */
export const createApprovals = (show: (request: ApprovalRequest | null) => void) => {
  let pending: { id: string; settle: (approved: boolean) => void } | undefined;
  let denials = 0;

  const ask: Approve = async ({ name, capability, input, reasons }, signal) => {
    if (signal.aborted) return false;
    if (pending) throw new Error("Another action is waiting for the user's approval.");
    if (denials >= MAX_DENIALS) throw new Error("The user declined several actions. Reload the page to be asked again.");

    const id = randomUUID();
    const approved = new Promise<boolean>((resolve) => (pending = { id, settle: resolve }));
    const onAbort = () => {
      pending?.settle(false);
      show(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    show({
      id,
      name,
      description: capability.description,
      effect: capability.effect,
      reasons,
      ...(capability.input ? { input: describeInput(input) } : {}),
    });

    try {
      return await approved;
    } finally {
      pending = undefined;
      signal.removeEventListener("abort", onAbort);
    }
  };

  return {
    ask,

    /** Takes the page's answer. Ignores one for a request that is no longer pending. */
    answer(raw: unknown) {
      const parsed = ApprovalAnswer.safeParse(raw);
      if (!parsed.success || parsed.data.id !== pending?.id) return;
      denials = parsed.data.approved ? 0 : denials + 1;
      pending.settle(parsed.data.approved);
    },
  };
};
