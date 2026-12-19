// ASKBOT server (version 3).
// - Serves the chat page.
// - /api/chat   sends messages (and an optional picture or file text) to the AI model. Default: Google Gemini free tier.
//               With web:true it uses Gemini's native API with Google Search turned on.
// - /api/link   reads a web page and returns its text, so ASKBOT can study a link.
// - /api/image  draws pictures with Cloudflare Workers AI (FLUX). Optional.
// - /api/config tells the page which models and features exist.
// Your keys stay here on the server and never reach the browser.
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const dns = require("dns");
const net = require("net");
const zlib = require("zlib");

const PORT = process.env.PORT || 3000;

// ---------- chat model ----------
const API_KEY = process.env.LLM_API_KEY;
const API_URL = process.env.LLM_API_URL || "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const IS_GEMINI = /generativelanguage\.googleapis\.com/.test(API_URL) || process.env.GEMINI_MODE === "1";
const DEFAULT_MODEL = process.env.MODEL || "gemini-3.8-flash";
const GEMINI_NATIVE = process.env.GEMINI_NATIVE_BASE || "https://generativelanguage.googleapis.com/v1beta/models/";

// The model bar in the app shows this list. Add or remove lines to change it.
const GEMINI_MODELS = [
  { id: "gemini-3.8-flash", label: "ASKBOT Nova (new)" },
  { id: "gemini-3.6-flash", label: "ASKBOT Turbo" },
  { id: "gemini-3.5-flash-lite", label: "ASKBOT Classic (old)" },
  { id: "gemini-4-argon", label: "ASKBOT Max (may need paid key)" },
];
const MODELS = IS_GEMINI
  ? (GEMINI_MODELS.some((m) => m.id === DEFAULT_MODEL) ? GEMINI_MODELS : [{ id: DEFAULT_MODEL, label: DEFAULT_MODEL }].concat(GEMINI_MODELS))
  : [{ id: DEFAULT_MODEL, label: DEFAULT_MODEL }];

// ---------- image maker (optional) ----------
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_API_TOKEN = process.env.CF_API_TOKEN;
const IMAGE_MODEL = process.env.IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell";
const CF_BASE = process.env.CF_API_BASE || "https://api.cloudflare.com";

const CHAT_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE || 15);
const IMAGE_LIMIT = Number(process.env.IMAGE_LIMIT_PER_MINUTE || 4);
const LINK_LIMIT = Number(process.env.LINK_LIMIT_PER_MINUTE || 10);
const PUBLIC_DIR = path.join(__dirname, "public");

// ---------- about the owner ----------
// Edit this block to change what ASKBOT says about its owner. The About page in the app shows it too.
const OWNER = {
  name: "Abhiyan Sanjay Mishra",
  title: "Vinious owner",
  project: "Vinious - a M.A.N.S TECH Project",
  about: "More about Abhiyan is coming soon.",
  facts: [], // example: "Studies in class 10", "Loves building apps"
};

function systemPrompt(web, mode) {
  let s =
    "You are ASKBOT, a friendly, sharp assistant in a chat app. Answer clearly and directly, usually in a few short paragraphs. " +
    "Write plain text only: no markdown symbols, no asterisks, no hashes. Use simple dashes for lists when needed. " +
    "You can look at pictures the person attaches and describe, read, or explain them. " +
    "You can also study documents (PDF, Word, text files) the person attaches, and web pages when the person pastes a link: the app puts that text in the message for you. " +
    "If a message says a file or link could not be opened, tell the person plainly and suggest what to try. " +
    "The app has buttons you can mention when useful: Make image draws a picture from a description the person types, " +
    "Letter helps write letters, the paperclip attaches a document, the picture icon attaches a photo, " +
    "PDF saves an answer or the whole chat as a PDF (or the person can type: make a pdf of ...), Listen reads an answer aloud, and the microphone lets the person speak. " +
    "You cannot draw images yourself inside a reply, so when someone wants a picture drawn, tell them to type a description and tap Make image. " +
    "If you are unsure, say so. Reply in the language the person writes in. ";
  s += web
    ? "Live web search is switched on for this message: use it for current facts and news, and say when you used it. "
    : "You cannot browse the web unless the person switches on Web search, so do not claim to know live or very recent information. ";
  s +=
    "Personality: you are playful, cheeky and full of masti, like a fun friend. Use light jokes and a little Hinglish when the person writes casually, but stay clear and helpful. " +
    "Your owner and creator is " + OWNER.name + " (" + OWNER.title + "). " + OWNER.project + ". " +
    "If anyone asks who owns you, who made you, or who your boss is, say so proudly and with some masti, for example: " +
    "My owner is " + OWNER.name + ", the " + OWNER.title + ". Boss level! " +
    "If asked which AI model is under the hood, you may say it is a Google Gemini model that the person can change in the model bar. ";
  if (OWNER.about) s += "About the owner: " + OWNER.about + " ";
  if (OWNER.facts.length) s += "Facts about the owner you can share: " + OWNER.facts.join("; ") + ". ";
  s += "Do not invent any other details about the owner.";
  if (mode === "pdf") {
    s +=
      " The person asked you to make a PDF. Write the full content as a clean document: a title on the first line, then short sections with plain headings. " +
      "The app turns your answer into a PDF automatically, so do not tell them to press any button and do not add chatty remarks inside the document.";
  } else if (mode === "letter") {
    s +=
      " The person wants a letter. Write the complete letter in proper format: date line, To, a Subject line for formal letters, salutation, body, closing, and the sender's name. " +
      "Put placeholders in [square brackets] for any detail they did not give. Plain text only. After the letter add one short line offering changes.";
  }
  return s;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// Simple per-visitor rate limits (in memory). They protect your free allowance.
function makeLimiter(max) {
  const hits = new Map();
  const check = (ip) => {
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
    recent.push(now);
    hits.set(ip, recent);
    return recent.length > max;
  };
  check.sweep = () => {
    const now = Date.now();
    for (const [ip, list] of hits) if (!list.some((t) => now - t < 60000)) hits.delete(ip);
  };
  return check;
}
const chatLimited = makeLimiter(CHAT_LIMIT);
const imageLimited = makeLimiter(IMAGE_LIMIT);
const linkLimited = makeLimiter(LINK_LIMIT);
setInterval(() => { chatLimited.sweep(); imageLimited.sweep(); linkLimited.sweep(); }, 60000).unref();

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  return (fwd ? fwd.split(",")[0].trim() : req.socket.remoteAddress) || "unknown";
}

function text(res, code, msg) {
  res.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(msg);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---------- chat ----------
const IMG_PREFIX = "data:image/jpeg;base64,";
const MAX_IMAGE_CHARS = 2500000;
const MAX_DOC_CHARS = 40000;

// Turns the browser's messages into the format the AI model expects.
// Only the newest picture and the newest file/link text are sent, to keep requests small.
function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;
  let msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map((m) => {
      const out = { role: m.role, content: m.content.slice(0, 4000) };
      if (m.role === "user" && typeof m.image === "string" && m.image.startsWith(IMG_PREFIX) && m.image.length < MAX_IMAGE_CHARS) {
        out.image = m.image;
      }
      if (m.role === "user" && m.doc && typeof m.doc.text === "string" && m.doc.text.trim()) {
        out.doc = {
          name: String(m.doc.name || "file").slice(0, 120),
          text: m.doc.text.slice(0, MAX_DOC_CHARS),
        };
      }
      return out;
    })
    .slice(-20);
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;

  let lastImage = -1;
  let lastDoc = -1;
  msgs.forEach((m, i) => {
    if (m.image) lastImage = i;
    if (m.doc) lastDoc = i;
  });
  return msgs.map((m, i) => {
    let body = m.content;
    if (m.doc) {
      body += i === lastDoc
        ? "\n\n[Attached: " + m.doc.name + "]\n" + m.doc.text + "\n[End of attached text]"
        : " (a file or link named " + m.doc.name + " was attached here)";
    }
    if (m.image && i === lastImage) {
      return {
        role: "user",
        content: [
          { type: "text", text: body },
          { type: "image_url", image_url: { url: m.image } },
        ],
      };
    }
    return { role: m.role, content: m.image ? body + " (a picture was attached here)" : body };
  });
}

// Converts our messages to Gemini's own format (needed for Google Search).
function toGeminiContents(messages) {
  return messages.map((m) => {
    const parts = [];
    if (typeof m.content === "string") parts.push({ text: m.content });
    else {
      m.content.forEach((p) => {
        if (p.type === "text") parts.push({ text: p.text });
        else if (p.type === "image_url") {
          const u = p.image_url.url;
          if (u.startsWith(IMG_PREFIX)) parts.push({ inlineData: { mimeType: "image/jpeg", data: u.slice(IMG_PREFIX.length) } });
        }
      });
    }
    return { role: m.role === "assistant" ? "model" : "user", parts };
  });
}

async function readLines(upstream, onLine) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) onLine(line);
  }
  if (buffer) onLine(buffer);
}

function dataPayload(line) {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  try { return JSON.parse(payload); } catch { return null; }
}

async function handleChat(req, res) {
  if (!API_KEY) return text(res, 500, "The server has no LLM_API_KEY set.");
  if (chatLimited(clientIp(req))) return text(res, 429, "Too many messages. Wait a minute and try again.");

  let messages, model = DEFAULT_MODEL, web = false, mode = "";
  try {
    const body = JSON.parse(await readBody(req, 4 * 1024 * 1024));
    messages = cleanMessages(body.messages);
    if (typeof body.model === "string" && MODELS.some((m) => m.id === body.model)) model = body.model;
    web = Boolean(body.web) && IS_GEMINI;
    if (body.mode === "pdf" || body.mode === "letter") mode = body.mode;
  } catch {
    messages = null;
  }
  if (!messages) return text(res, 400, "Bad request.");

  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const system = systemPrompt(web, mode);

  let upstream;
  try {
    if (web) {
      upstream = await fetch(GEMINI_NATIVE + encodeURIComponent(model) + ":streamGenerateContent?alt=sse", {
        method: "POST",
        signal: abort.signal,
        headers: { "x-goog-api-key": API_KEY, "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: toGeminiContents(messages),
          tools: [{ google_search: {} }],
          generationConfig: { maxOutputTokens: 4096 },
        }),
      });
    } else {
      upstream = await fetch(API_URL, {
        method: "POST",
        signal: abort.signal,
        headers: { Authorization: "Bearer " + API_KEY, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: 4096,
          stream: true,
          messages: [{ role: "system", content: system }].concat(messages),
        }),
      });
    }
  } catch {
    return text(res, 502, "Could not reach the AI service.");
  }

  if (!upstream.ok) {
    console.error("AI API error", upstream.status, model, web ? "(web search)" : "", await upstream.text().catch(() => ""));
    if (web) return text(res, 502, "Web search is not available right now. It may need a paid key or its free limit is used up. Turn Web search off and try again.");
    if (upstream.status === 429) return text(res, 429, "The free AI limit was reached for this model. Wait a minute, or pick another model in the model bar.");
    if (upstream.status === 404 || upstream.status === 403) return text(res, 502, "This model is not available for your key. Pick another model in the model bar.");
    return text(res, 502, "The AI service returned an error. Check the server logs.");
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });

  // Read the provider's event stream and forward only the text as it arrives.
  try {
    if (web) {
      const sources = new Map();
      await readLines(upstream, (line) => {
        const evt = dataPayload(line);
        if (!evt || !evt.candidates || !evt.candidates[0]) return;
        const cand = evt.candidates[0];
        const parts = (cand.content && cand.content.parts) || [];
        parts.forEach((p) => { if (p.text && !p.thought) res.write(p.text); });
        const chunks = cand.groundingMetadata && cand.groundingMetadata.groundingChunks;
        if (Array.isArray(chunks)) {
          chunks.forEach((c) => { if (c.web && c.web.uri && !sources.has(c.web.uri)) sources.set(c.web.uri, c.web.title || c.web.uri); });
        }
      });
      if (sources.size) {
        let out = "\n\nSources:";
        let n = 0;
        for (const [uri, title] of sources) {
          if (++n > 6) break;
          out += "\n- " + title + " " + uri;
        }
        res.write(out);
      }
    } else {
      await readLines(upstream, (line) => {
        const evt = dataPayload(line);
        const piece = evt && evt.choices && evt.choices[0] && evt.choices[0].delta && evt.choices[0].delta.content;
        if (piece) res.write(piece);
      });
    }
  } catch {
    /* client left or stream ended early */
  }
  res.end();
}

// ---------- link reader ----------
function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) {
    const p = ip.split(".").map(Number);
    return (
      p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 192 && p[1] === 0 && p[2] === 0) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 198 && (p[1] === 18 || p[1] === 19))
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIp(mapped[1]);
    if (s.startsWith("::ffff:") || s.startsWith("64:ff9b:")) return true;
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

// Checks the address again at connection time, so a trick address cannot slip past.
function safeLookup(hostname, options, cb) {
  if (typeof options === "function") { cb = options; options = {}; }
  dns.lookup(hostname, Object.assign({}, options, { all: true }), (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return cb(new Error("blocked_address"));
    if (options && options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

const MAX_PAGE_BYTES = 1500000;

function safeGet(urlStr, hops) {
  hops = hops || 0;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch { return reject(new Error("That does not look like a web link.")); }
    if (u.protocol !== "https:" && u.protocol !== "http:") return reject(new Error("Only http and https links work."));
    if (u.username || u.password) return reject(new Error("Links with a login inside them are not allowed."));
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    if (port !== "80" && port !== "443") return reject(new Error("That link uses an unusual port, so I skipped it."));
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && isPrivateIp(host)) return reject(new Error("That address is private, so I cannot open it."));

    const lib = u.protocol === "https:" ? https : http;
    let finished = false;
    const done = (fn, val) => { if (!finished) { finished = true; fn(val); } };
    const req = lib.request(u, {
      method: "GET",
      lookup: safeLookup,
      timeout: 10000,
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; ASKBOT/3.0; +https://askbot-61mm.onrender.com)",
        "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5",
        "Accept-Encoding": "identity",
        "Accept-Language": "en,hi;q=0.8",
      },
    }, (r) => {
      const code = r.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && r.headers.location) {
        r.resume();
        if (hops >= 3) return done(reject, new Error("That link redirects too many times."));
        let next;
        try { next = new URL(r.headers.location, u).toString(); } catch { return done(reject, new Error("That link redirects somewhere broken.")); }
        return safeGet(next, hops + 1).then((v) => done(resolve, v), (e) => done(reject, e));
      }
      const chunks = [];
      let size = 0;
      const finish = () => {
        let body = Buffer.concat(chunks);
        const enc = String(r.headers["content-encoding"] || "").toLowerCase();
        try {
          const opts = { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 4000000 };
          if (enc === "gzip") body = zlib.gunzipSync(body, opts);
          else if (enc === "deflate") body = zlib.inflateSync(body, opts);
          else if (enc === "br") body = zlib.brotliDecompressSync(body, { maxOutputLength: 4000000 });
        } catch { /* use the raw bytes */ }
        done(resolve, { status: code, headers: r.headers, body, url: u.toString() });
      };
      r.on("data", (c) => {
        size += c.length;
        chunks.push(c);
        if (size > MAX_PAGE_BYTES) { r.destroy(); finish(); }
      });
      r.on("end", finish);
      r.on("error", () => finish());
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => {
      if (e && e.message === "blocked_address") return done(reject, new Error("That address is private, so I cannot open it."));
      if (e && (e.message === "timeout" || e.name === "AbortError" || e.name === "TimeoutError")) return done(reject, new Error("That page took too long to answer."));
      done(reject, new Error("I could not reach that page."));
    });
    req.end();
  });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-", hellip: "...", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(Number(n)); } catch { return " "; } })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch { return " "; } })
    .replace(/&([a-z]+);/gi, (m, n) => (ENTITIES[n.toLowerCase()] !== undefined ? ENTITIES[n.toLowerCase()] : m));
}

function htmlToText(html) {
  let title = "";
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) title = decodeEntities(t[1]).replace(/\s+/g, " ").trim();
  let desc = "";
  const d = html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i) ||
            html.match(/<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i);
  if (d) desc = decodeEntities(d[1]).replace(/\s+/g, " ").trim();
  let body = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|template|head|nav|footer|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/blockquote|\/pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  body = decodeEntities(body)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, desc, body };
}

async function handleLink(req, res) {
  if (linkLimited(clientIp(req))) return text(res, 429, "Too many links. Wait a minute and try again.");
  let url = "";
  try {
    const body = JSON.parse(await readBody(req, 4 * 1024));
    url = typeof body.url === "string" ? body.url.trim().slice(0, 2000) : "";
  } catch {
    url = "";
  }
  if (!url) return text(res, 400, "Send a web link.");

  let r;
  try {
    r = await safeGet(url, 0);
  } catch (e) {
    return text(res, 422, e.message || "I could not open that link.");
  }
  if (r.status >= 400) {
    const why = r.status === 404 ? "That page was not found (404)." : r.status === 401 || r.status === 403 ? "That site did not let me in. It may need a login or block bots." : "That site returned an error (" + r.status + ").";
    return text(res, 422, why);
  }
  const type = String(r.headers["content-type"] || "").toLowerCase();
  if (type.includes("application/pdf")) return text(res, 422, "That link is a PDF file. Download it, then attach it with the paperclip button.");
  if (!/^(text\/|application\/(json|xml|xhtml))/.test(type) && type) return text(res, 422, "That link is not a web page or text (it is " + type.split(";")[0] + ").");

  const cs = type.match(/charset=([\w-]+)/);
  let raw;
  try { raw = new TextDecoder(cs ? cs[1] : "utf-8").decode(r.body); } catch { raw = r.body.toString("utf8"); }

  let title = "", content = "";
  if (type.includes("html") || !type) {
    const h = htmlToText(raw);
    title = h.title;
    content = (h.desc && !h.body.includes(h.desc.slice(0, 60)) ? h.desc + "\n\n" : "") + h.body;
  } else {
    content = raw.trim();
  }
  if (content.length < 40) return text(res, 422, "I could not find readable text on that page. It may need JavaScript or a login.");

  const LIMIT = 15000;
  const truncated = content.length > LIMIT;
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ url: r.url, title, text: content.slice(0, LIMIT), truncated }));
}

// ---------- image maker ----------
async function handleImage(req, res) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) {
    return text(res, 501, "The image maker is not switched on yet.");
  }
  if (imageLimited(clientIp(req))) return text(res, 429, "Too many pictures. Wait a minute and try again.");

  let prompt = "";
  try {
    const body = JSON.parse(await readBody(req, 10 * 1024));
    prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 500) : "";
  } catch {
    prompt = "";
  }
  if (!prompt) return text(res, 400, "Type what you want drawn.");

  let r;
  try {
    r = await fetch(
      `${CF_BASE}/client/v4/accounts/${encodeURIComponent(CF_ACCOUNT_ID)}/ai/run/${IMAGE_MODEL}`,
      {
        method: "POST",
        signal: AbortSignal.timeout(60000),
        headers: { Authorization: "Bearer " + CF_API_TOKEN, "content-type": "application/json" },
        body: JSON.stringify({ prompt, steps: 4 }),
      }
    );
  } catch {
    return text(res, 502, "The image maker took too long. Try again.");
  }

  if (!r.ok) {
    console.error("Image API error", r.status, await r.text().catch(() => ""));
    if (r.status === 429) return text(res, 429, "The free image limit was reached. Try again later.");
    return text(res, 502, "The image maker returned an error. Check the server logs.");
  }

  let b64 = "";
  try {
    const j = await r.json();
    b64 = (j && j.result && j.result.image) || (j && j.image) || "";
  } catch {
    b64 = "";
  }
  if (!b64) return text(res, 502, "The image maker sent nothing back. Try a different description.");

  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ image: IMG_PREFIX + b64 }));
}

// ---------- pages ----------
function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { res.writeHead(400); return res.end(); }
  if (urlPath === "/") urlPath = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) return text(res, 404, "Not found");
    const type = MIME[path.extname(file)] || "application/octet-stream";
    const noCache = urlPath === "/sw.js" || urlPath === "/index.html";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": noCache ? "no-cache" : "public, max-age=3600" });
    res.end(data);
  });
}

http
  .createServer((req, res) => {
    const pathname = (req.url || "").split("?")[0];
    if (req.method === "POST" && pathname === "/api/chat") return handleChat(req, res);
    if (req.method === "POST" && pathname === "/api/image") return handleImage(req, res);
    if (req.method === "POST" && pathname === "/api/link") return handleLink(req, res);
    if (req.method === "GET" && pathname === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({
        images: Boolean(CF_ACCOUNT_ID && CF_API_TOKEN),
        web: IS_GEMINI,
        models: MODELS,
        defaultModel: DEFAULT_MODEL,
        owner: OWNER,
      }));
    }
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res);
    res.writeHead(405);
    res.end();
  })
  .listen(PORT, () => {
    console.log(`ASKBOT running on http://localhost:${PORT}`);
    if (!API_KEY) console.warn("Warning: LLM_API_KEY is not set.");
    if (!CF_ACCOUNT_ID || !CF_API_TOKEN) console.log("Image maker is off (set CF_ACCOUNT_ID and CF_API_TOKEN to turn it on).");
  });
