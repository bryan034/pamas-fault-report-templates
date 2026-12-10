import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { templateJson, TemplateRequestError } from "../lib/template-api.ts";

process.env.NEXT_PUBLIC_TEMPLATE_API_BASE_URL = "";
globalThis.window = { setTimeout: (callback) => setTimeout(callback, 0) };

let calls = 0;
const respond = (...responses) => {
  globalThis.fetch = async () => responses[Math.min(calls++, responses.length - 1)]();
};
const asleep = () => new Response("Template service unavailable; retry shortly.", { status: 503 });
const failure = (body, status) => () => Response.json(body, { status });
beforeEach(() => { calls = 0; });

test("a read waits for a sleeping backend to wake", async () => {
  respond(asleep, () => Response.json({ ok: true }));
  assert.deepEqual(await templateJson("/api/templates"), { ok: true });
  assert.equal(calls, 2);
});

test("a backend that stays asleep gives an actionable message", async () => {
  respond(asleep);
  await assert.rejects(templateJson("/api/templates"), (error) =>
    error instanceof TemplateRequestError && error.status === 503 && /try again/i.test(error.message));
  assert.equal(calls, 3);
});

test("writes are never repeated", async () => {
  respond(asleep);
  await assert.rejects(templateJson("/api/templates/1", { method: "DELETE" }), TemplateRequestError);
  assert.equal(calls, 1);
});

test("application errors keep their detail and are not retried", async () => {
  respond(failure({ detail: "Converter is offline" }, 503));
  await assert.rejects(templateJson("/api/templates"), { message: "Converter is offline" });
  assert.equal(calls, 1);
});

test("validation errors drop the framework prefix", async () => {
  respond(failure({ detail: [{ msg: "Value error, Enter a valid email" }] }, 422));
  await assert.rejects(templateJson("/api/access/users"), { message: "Enter a valid email" });
});

test("an unreadable success response is explained", async () => {
  respond(() => new Response("<html></html>"));
  await assert.rejects(templateJson("/api/templates"), /unexpected response/);
});
