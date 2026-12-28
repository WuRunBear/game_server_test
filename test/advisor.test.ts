import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import test, { type TestContext } from "node:test";
import { createAdvisor } from "../client/advisor.js";

function completion(content: string) {
  return JSON.stringify({ choices: [{ message: { content } }] });
}

async function fixture(t: TestContext, respond: RequestListener, timeoutMs = 3000) {
  const server = createServer(respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/v1/chat/completions";
  return createAdvisor({ url, model: "test-model", timeoutMs });
}

test("advisor sends the complete observation, including the player's offer", async t => {
  const view = { day: 0, options: [{ id: "h7", grass: 67, canopy: 24 }],
    offer: { target: "h8", previous: "unconfirmed" } };
  const answer = { action: "clear", target: "h7" };
  let body = "";
  const advise = await fixture(t, (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    request.setEncoding("utf8").on("data", chunk => { body += chunk; });
    request.on("end", () => response.end(completion(JSON.stringify(answer))));
  });
  assert.deepEqual(await advise(view, t.signal), answer);
  const { model, messages } = JSON.parse(body);
  assert.equal(model, "test-model");
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /巡林员.*offer.*unconfirmed/);
  assert.deepEqual(messages[1], { role: "user", content: JSON.stringify(view) });
});

test("a stalled model times out without retrying and can answer the next request", async t => {
  let calls = 0;
  const advise = await fixture(t, (_, response) => {
    if (++calls === 1) response.write('{"choices":[');
    else response.end(completion('{"action":"rest"}'));
  }, 500);
  assert.equal(await advise({}, t.signal), "timeout");
  assert.deepEqual(await advise({}, t.signal), { action: "rest" });
  assert.equal(calls, 2);
});

test("redirects, errors and malformed or oversized replies yield no decision", async t => {
  const rest = completion('{"action":"rest"}');
  let calls = 0;
  const advise = await fixture(t, (_, response) => {
    switch (++calls) {
      case 1: return response.writeHead(307, { location: "/elsewhere" }).end();
      case 2: return response.writeHead(503).end(rest);
      case 3: return response.end(completion("not JSON"));
      case 4: return response.end(completion("[]"));
      case 5: return response.end(" ".repeat(65536) + rest);
      default: response.end(rest);
    }
  });
  for (let i = 0; i < 5; i++) assert.equal(await advise({}, t.signal), "unavailable");
  assert.equal(calls, 5);
});

test("invalid model settings are rejected without echoing the URL", () => {
  for (const url of ["bad secret", "https://localhost", "http://127.0.0.1@remote.invalid", "http://user:secret@localhost"]) {
    assert.throws(() => createAdvisor({ url, model: "test" }), error =>
      error instanceof Error && error.message.includes("RANGER_URL") && !error.message.includes("secret"));
  }
  assert.throws(() => createAdvisor({ url: "http://localhost", model: " " }), /RANGER_MODEL/);
});
