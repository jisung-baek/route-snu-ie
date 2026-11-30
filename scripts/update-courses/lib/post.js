// 학과 홈페이지 게시물(KBoard) 읽기: 제목에서 날짜 뽑기, 첨부 xlsx 내려받기.
// 사이트 구조가 바뀌면 이 파일만 고치면 됩니다.
const { createHash } = require("node:crypto");

const USER_AGENT = "route-snu-ie course updater (+https://route-snu-ie.vercel.app)";
const DATE_PATTERNS = [
  /(\d{4})\s*[.\-/]\s*(\d{1,2})\s*[.\-/]\s*(\d{1,2})/, // 2026.07.29 · 2026-7-29
  /(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/     // 2026년 7월 29일
];

function decodeEntities(text) {
  return text
    .replace(/&#8211;/g, "–").replace(/&#8212;/g, "—")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
}

function extractDate(text) {
  for (const pattern of DATE_PATTERNS) {
    const m = text.match(pattern);
    if (!m) continue;
    const [, y, mo, d] = m;
    const iso = `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(iso))) return iso;
  }
  return null;
}

function parsePostHtml(html, postUrl) {
  const titleMatch = html.match(/<title>([^<]*)<\/title>/i);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s*[–-]\s*SNU\s*$/, "").trim() : "";

  const origin = new URL(postUrl).origin;
  const attachments = [];
  // 다운로드 버튼: onclick="window.location.href='/archive/?...&action=kboard_file_download&...&file=file1'" title="다운로드 파일명.xlsx"
  const buttonPattern = /window\.location\.href='([^']*kboard_file_download[^']*)'[^>]*title="(?:다운로드\s*)?([^"]*)"/g;
  for (const m of html.matchAll(buttonPattern)) {
    attachments.push({ url: new URL(decodeEntities(m[1]), origin).toString(), name: decodeEntities(m[2]).trim() });
  }
  return { title, sourceDate: extractDate(title), attachments };
}

// 학과 서버(ie.snu.ac.kr)는 TLS 핸드셰이크에만 7~9초, 첫 바이트까지 11~14초가 걸립니다(2026-11-30 측정).
// Node 내장 fetch는 TCP+TLS 연결 제한이 10초로 고정이라, 핸드셰이크가 조금만 늦어져도 "fetch failed"
// (UND_ERR_CONNECT_TIMEOUT)로 끊깁니다. 그래서 같은 구현인 undici를 직접 써서 연결 제한을 늘립니다.
const { Agent, fetch } = require("undici");
const dispatcher = new Agent({ connect: { timeout: 60_000 } });

// 그래도 생기는 일시적 실패(연결 거부·끊김·5xx)는 몇 번 다시 시도하고, 그래도 안 되면 transient 표시를 붙여
// 던집니다. run.js는 이를 "unreachable"로 보고하고, 워크플로는 며칠 이어질 때만 Issue를 엽니다.
const NETWORK = { attempts: 3, delaysMs: [30_000, 90_000], timeoutMs: 90_000 };
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// fetch는 진짜 원인을 error.cause 안에 숨기고 "fetch failed"만 보여줍니다. 코드와 메시지를 끝까지 풀어 한 줄로 만듭니다.
// 예: "fetch failed ← UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: ie.snu.ac.kr:443, timeout: 10000ms)"
function describeError(error) {
  const parts = [];
  for (let e = error, depth = 0; e && depth < 5; e = e.cause, depth += 1) {
    const text = typeof e === "object" ? [e.code, e.message].filter(Boolean).join(": ") : String(e);
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join(" ← ") || String(error);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransient(error) {
  return Boolean(error.transient) || error.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed");
}

// read(res)까지 재시도 범위에 넣습니다. 본문을 받다가 끊기거나 제한 시간을 넘겨도 다시 시도합니다.
async function fetchWithRetry(url, init, read, options = {}) {
  const { attempts, delaysMs, timeoutMs, log } = { ...NETWORK, log: console.log, ...options };
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const res = await fetch(url, { ...init, dispatcher, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      if (TRANSIENT_STATUS.has(res.status)) throw Object.assign(new Error(`응답 ${res.status}`), { transient: true });
      return await read(res);
    } catch (error) {
      if (!isTransient(error)) throw error; // 404, xlsx가 아님 같은 문제는 다시 해도 같으므로 바로 실패
      lastError = error;
      log(`[update-courses] ${attempt}/${attempts}번째 시도 실패: ${describeError(error)}`);
      if (attempt < attempts) await sleep(delaysMs[attempt - 1] ?? delaysMs.at(-1) ?? 0);
    }
  }
  const error = new Error(`학과 서버에 연결하지 못했습니다 (${attempts}번 시도): ${describeError(lastError)}`, { cause: lastError });
  error.transient = true;
  throw error;
}

async function fetchText(url, options = {}) {
  const init = { headers: { "user-agent": USER_AGENT, ...(options.headers || {}) } };
  return fetchWithRetry(url, init, async (res) => {
    if (!res.ok) throw new Error(`${url} 응답 ${res.status}`);
    return { text: await res.text(), setCookie: res.headers.getSetCookie?.() || [] };
  }, options.network);
}

async function fetchPost(postUrl, network) {
  const { text, setCookie } = await fetchText(postUrl, { network });
  const cookie = setCookie.map((c) => c.split(";")[0]).join("; ");
  return { ...parsePostHtml(text, postUrl), cookie };
}

async function downloadAttachment(url, { cookie, referer, network }) {
  const init = { headers: { "user-agent": USER_AGENT, cookie, referer } };
  return fetchWithRetry(url, init, async (res) => {
    if (!res.ok) throw new Error(`첨부 다운로드 실패: 응답 ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") || "";
    // xlsx는 zip이라 "PK"로 시작합니다. 로그인 페이지 같은 HTML이 내려오면 여기서 걸립니다.
    const isZip = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
    if (!isZip) throw new Error(`첨부가 xlsx가 아닙니다 (content-type: ${contentType || "없음"}, ${buffer.length} bytes)`);
    return { buffer, sha256: createHash("sha256").update(buffer).digest("hex") };
  }, network);
}

module.exports = { parsePostHtml, extractDate, fetchPost, downloadAttachment, fetchWithRetry, describeError };
