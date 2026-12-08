import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { request } from "../capabilities/define.js";
import type { ApprovalRequest } from "../protocol.js";
import { createApprovals, describeInput } from "./approvals.js";

const capability = request({ description: "Delete", effect: "destructive", input: z.string(), binding: () => {} });

const setup = () => {
  const shown: (ApprovalRequest | null)[] = [];
  const approvals = createApprovals((request) => shown.push(request));
  const ask = (signal = new AbortController().signal) =>
    approvals.ask({ name: "files.delete", capability, input: "a.txt", reasons: [] }, signal);
  const answer = (approved: boolean) => approvals.answer({ id: shown.at(-1)!.id, approved });
  return { approvals, shown, ask, answer };
};

test("asks one thing at a time", async () => {
  const { shown, ask, answer } = setup();
  const first = ask();
  await assert.rejects(ask(), /Another action is waiting/);
  assert.equal(shown.length, 1);
  answer(true);
  assert.equal(await first, true);
});

test("an aborted request counts as no, is taken down, and can't be answered later", async () => {
  const { approvals, shown, ask } = setup();
  const controller = new AbortController();
  const asked = ask(controller.signal);
  const { id } = shown[0]!;
  controller.abort();
  approvals.answer({ id, approved: true });
  assert.equal(await asked, false);
  assert.equal(shown.at(-1), null);
  assert.equal(await ask(controller.signal), false);
});

test("stops asking after three refusals in a row", async () => {
  const { ask, answer } = setup();
  for (const approved of [false, false, true, false, false, false]) {
    const asked = ask();
    answer(approved);
    assert.equal(await asked, approved);
  }
  await assert.rejects(ask(), /Reload the page/);
});

test("shows all of the input, with invisible characters escaped", () => {
  assert.equal(describeInput("a‮gpj.exe"), "'a\\u{202e}gpj.exe'");
  assert.match(describeInput({ a: { b: { c: { d: { e: "deep" } } } } }), /deep/);
  assert.match(describeInput(["x".repeat(20_000) + "end"]), /end/);
  assert.match(describeInput([...Array(500).keys()]), /499/);
});
