import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startAdvisor } from "../src/advisor.js";

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail("Timed out waiting for the advisor");
    await delay(10);
  }
}

function completion(content: string) {
  return JSON.stringify({ choices: [{ message: { content } }] });
}

async function fixture(t: TestContext, timeoutMs = 5000) {
  const calls: { path: string | undefined; body: string; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", chunk => { body += chunk; });
    request.on("end", () => calls.push({ path: request.url, body, response }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/v1/chat/completions";
  const view = { day: 0, role: "ranger", options: [{ id: "h7", grass: 67, canopy: 24 }] };
  const answers: { day: number; answer: unknown }[] = [];
  const reports: string[] = [];
  let observations = 0;
  let open = true;
  const stop = startAdvisor({
    observe() { observations++; return open ? view : undefined; },
    submit(day, answer) { answers.push({ day, answer }); return true; },
  }, { url, model: "test-model", pollMs: 5, timeoutMs,
    onDecision: (day, result) => reports.push(day + " " + result) });
  t.after(() => {
    stop();
    server.close();
    server.closeAllConnections();
  });
  async function request(day: number) {
    view.day = day;
    await until(() => calls.length > day);
    return calls[day]!;
  }
  async function waitForPolls() {
    const before = observations;
    await until(() => observations >= before + 3);
  }
  return { calls, view, answers, reports, request, waitForPolls, stop, setOpen(value: boolean) { open = value; } };
}

test("advisor sends the ranger's complete observation and attempts each day once", async t => {
  const { request, view, calls, answers, reports, waitForPolls } = await fixture(t);
  const first = await request(0);
  assert.equal(first.path, "/v1/chat/completions");
  const { model, messages } = JSON.parse(first.body);
  assert.equal(model, "test-model");
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /巡林员/);
  assert.deepEqual(messages[1], { role: "user", content: JSON.stringify(view) });
  const clear = { action: "clear", target: "h7" };
  first.response.end(completion(JSON.stringify(clear)));
  await waitForPolls();
  assert.deepEqual(answers, [{ day: 0, answer: clear }]);
  assert.equal(calls.length, 1);

  (await request(1)).response.end(completion('{"action":"rest"}'));
  await until(() => answers.length === 2);
  assert.deepEqual(answers[1], { day: 1, answer: { action: "rest" } });
  assert.deepEqual(reports, ["0 accepted", "1 accepted"]);
});

test("a pending decision never overlaps another day and stopping cancels the request", async t => {
  const { request, view, calls, answers, stop } = await fixture(t);
  const first = await request(0);
  view.day++;
  await delay(50);
  assert.equal(calls.length, 1);
  first.response.end(completion('{"action":"rest"}'));
  const second = await request(1);
  stop();
  await until(() => second.response.destroyed);
  assert.deepEqual(answers, []);
});

test("closing the decision window discards a late answer even on the same day", async t => {
  const { request, answers, waitForPolls, setOpen, calls } = await fixture(t);
  const { response } = await request(0);
  setOpen(false);
  response.end(completion('{"action":"rest"}'));
  await waitForPolls();
  assert.deepEqual(answers, []);
  setOpen(true);
  await waitForPolls();
  assert.equal(calls.length, 1);
});

test("a stalled response times out, with no retry until the next day", async t => {
  const { request, calls, answers, reports, waitForPolls } = await fixture(t, 500);
  const { response } = await request(0);
  response.write('{"choices":[');
  await until(() => response.destroyed);
  await waitForPolls();
  assert.equal(calls.length, 1);
  (await request(1)).response.end(completion('{"action":"rest"}'));
  await until(() => answers.length === 1);
  assert.equal(answers[0]?.day, 1);
  assert.deepEqual(reports, ["0 timeout", "1 accepted"]);
});

test("redirects, failed requests and malformed or oversized replies yield no decision", async t => {
  const { request, calls, answers, waitForPolls } = await fixture(t);
  const rest = completion('{"action":"rest"}');
  (await request(0)).response.writeHead(307, { location: "/elsewhere" }).end();
  await waitForPolls();
  assert.equal(calls.length, 1);
  (await request(1)).response.writeHead(503).end(rest);
  (await request(2)).response.end(completion("not JSON"));
  (await request(3)).response.end(" ".repeat(65536) + rest);
  await waitForPolls();
  assert.deepEqual(answers, []);
  assert.equal(calls.length, 4);
});

test("invalid endpoints are rejected before polling, without echoing secrets", () => {
  const source = { observe: () => undefined, submit: () => false };
  for (const url of ["bad secret", "https://localhost", "http://127.0.0.1@remote.invalid", "http://user:secret@localhost"]) {
    assert.throws(() => startAdvisor(source, { url, model: "test" }), {
      message: "Advisor requires a loopback HTTP URL without credentials",
    });
  }
});
