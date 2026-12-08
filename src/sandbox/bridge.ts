import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Catalog } from "../capabilities/catalog.js";
import type { Label } from "../capabilities/define.js";
import { dispatch, type Approve } from "../capabilities/dispatch.js";
import type { BridgeRequest, BridgeResponse, ContractEntry } from "../protocol.js";

/**
 * Node-side end of the frame channel: runs contract entries against the
 * capabilities and streams back the results. See `BridgeRequest` and
 * `BridgeResponse` in protocol.ts for the messages.
 *
 * Components address data by contract key, never by capability name, so the
 * page can only reach what its components' contracts declare. Components share
 * one frame, though, so nothing here can tell them apart: any of them can use
 * another's contract and read its data. That is why `labels` covers them all.
 */

/** Validates untrusted messages from the page. */
const BridgeRequest = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("call"),
    id: z.int(),
    component: z.string(),
    key: z.string(),
    input: z.unknown().optional(),
  }),
  z.object({ type: z.literal("cancel"), id: z.int() }),
  z.object({ type: z.literal("reset") }),
]) satisfies z.ZodType<BridgeRequest>;

/** Finds the `key` entry of `component`'s contract. */
export type ContractLookup = (component: string, key: string) => ContractEntry | undefined;

export type Bridge = ReturnType<typeof createBridge>;

const NO_LABELS: ReadonlySet<Label> = new Set();

/** Far more than a page needs, but enough to stop a runaway component. */
const MAX_CALLS = 200;

export function createBridge(
  capabilities: Catalog,
  lookup: ContractLookup,
  send: (message: BridgeResponse) => void,
  approve: Approve,
  /** Labels of all the data components have received. Only ever grows. */
  labels: Set<Label>,
) {
  /** Calls in flight, with the component each belongs to. */
  const calls = new Map<number, { component: string; controller: AbortController }>();

  async function call(id: number, component: string, key: string, input: unknown) {
    const entry = lookup(component, key);
    if (!entry) {
      return send({ type: "error", id, message: `Component "${component}" has no contract entry "${key}".` });
    }
    // A reused id would replace the running call here, leaving it impossible to cancel.
    if (calls.has(id)) {
      return;
    }
    if (calls.size >= MAX_CALLS) {
      return send({ type: "error", id, message: "Too many calls in progress." });
    }
    // The contract's own input was written by the model, which never sees the
    // data. Only input made by a component can be based on it.
    const fromContract = input === undefined || isDeepStrictEqual(input, entry.input);

    const controller = new AbortController();
    const { signal } = controller;
    const own = { component, controller };
    calls.set(id, own);
    // A cancelled call goes quiet.
    const post = (message: BridgeResponse) => signal.aborted || send(message);

    try {
      const results = dispatch({
        capabilities,
        name: entry.capability,
        input: fromContract ? entry.input : input,
        inputLabels: fromContract ? NO_LABELS : labels,
        approve,
        onLabels: (received) => received.forEach((label) => labels.add(label)),
        signal,
      });
      for await (const data of results) {
        post({ type: "next", id, data });
      }
      post({ type: "done", id });
    } catch (err) {
      post({ type: "error", id, message: err instanceof Error ? err.message : String(err) });
    } finally {
      if (calls.get(id) === own) calls.delete(id);
    }
  }

  /** Frees the id right away: a reloaded frame reuses ids before its old calls have wound down. */
  const cancel = (id: number) => {
    const call = calls.get(id);
    calls.delete(id);
    call?.controller.abort();
  };

  /** Cancels every call. */
  const close = () => {
    for (const id of [...calls.keys()]) cancel(id);
  };

  return {
    async handle(raw: unknown): Promise<void> {
      const parsed = BridgeRequest.safeParse(raw);
      if (!parsed.success) {
        return;
      }
      const message = parsed.data;
      switch (message.type) {
        case "call":
          return call(message.id, message.component, message.key, message.input);
        case "cancel":
          return cancel(message.id);
        case "reset":
          return close();
      }
    },

    /** Cancels the calls of one component, e.g. when it is removed or replaced. */
    cancelComponent(component: string) {
      for (const [id, call] of [...calls]) {
        if (call.component === component) cancel(id);
      }
    },

    close,
  };
}
