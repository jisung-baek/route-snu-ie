// 학과 서버가 느리거나 연결을 끊을 때: 다시 시도하고, 끝내 실패하면 원인 코드가 보이는 transient 오류를 던지는지.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { fetchWithRetry, fetchPost, describeError } = require("../lib/post");

const FAST = { delaysMs: [0], timeoutMs: 2000, log: () => {} };
const readText = async (res) => {
  if (!res.ok) throw new Error(`응답 ${res.status}`);
  return res.text();
};

// handler(req, res, n): n번째 요청(1부터)에 어떻게 응답할지
async function withServer(handler, fn) {
  let count = 0;
  const server = http.createServer((req, res) => handler(req, res, ++count));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/`, () => count);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("연결이 끊기면 다시 시도해서 성공한다", async () => {
  await withServer((req, res, n) => (n < 3 ? req.socket.destroy() : res.end("ok")), async (url, count) => {
    assert.equal(await fetchWithRetry(url, {}, readText, { ...FAST, attempts: 3 }), "ok");
    assert.equal(count(), 3);
  });
});

test("503은 다시 시도하고, 404는 바로 실패한다", async () => {
  await withServer((req, res, n) => { res.statusCode = n === 1 ? 503 : 200; res.end("ok"); }, async (url, count) => {
    assert.equal(await fetchWithRetry(url, {}, readText, { ...FAST, attempts: 2 }), "ok");
    assert.equal(count(), 2);
  });
  await withServer((req, res) => { res.statusCode = 404; res.end(); }, async (url, count) => {
    await assert.rejects(fetchWithRetry(url, {}, readText, { ...FAST, attempts: 3 }), (error) => !error.transient && /404/.test(error.message));
    assert.equal(count(), 1);
  });
});

test("끝내 연결하지 못하면 transient 오류에 원인 코드를 담는다", async () => {
  await withServer((req) => req.socket.destroy(), async (url, count) => {
    await assert.rejects(fetchPost(url, { ...FAST, attempts: 2 }), (error) => {
      assert.equal(error.transient, true);
      assert.match(error.message, /학과 서버에 연결하지 못했습니다 \(2번 시도\): fetch failed ← \S+/);
      return true;
    });
    assert.equal(count(), 2);
  });
});

test("응답이 제한 시간을 넘기면 다시 시도한다", async () => {
  await withServer(() => {}, async (url, count) => {
    await assert.rejects(fetchWithRetry(url, {}, readText, { ...FAST, attempts: 2, timeoutMs: 200 }), (error) => error.transient && /TimeoutError|timeout/i.test(error.message));
    assert.equal(count(), 2);
  });
});

test("describeError는 cause를 끝까지 풀어 쓴다", () => {
  const inner = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
  assert.equal(describeError(new TypeError("fetch failed", { cause: inner })), "fetch failed ← UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error");
});
