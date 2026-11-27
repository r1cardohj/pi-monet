import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { WebSocketServer } from "ws";

const dir = process.argv[2];
if (!dir) {
	console.error("usage: daemon.js <dir>");
	process.exit(1);
}

const STATE_FILE = path.join(dir, ".monet.json");
const IDLE_MS = 30 * 60 * 1000;
const MAX_ERRORS_PER_FILE = 200;
const MAX_FEEDBACK = 100;
const HISTORY_DIR = path.join(dir, ".history");
const MAX_VERSIONS = 30;
const pendingNote = new Map();
const restoring = new Set();

function histPath(file) {
	return path.join(HISTORY_DIR, file.replace(/[^\w.-]/g, "_") + ".json");
}
function readHist(file) {
	try {
		const raw = JSON.parse(fs.readFileSync(histPath(file), "utf8"));
		if (Array.isArray(raw)) return { current: raw.length, versions: raw };
		return raw;
	} catch {
		return { current: 0, versions: [] };
	}
}
function writeHist(file, hist) {
	fs.mkdirSync(HISTORY_DIR, { recursive: true });
	fs.writeFileSync(histPath(file), JSON.stringify(hist));
}
function hashOf(content) {
	return createHash("sha1").update(content).digest("hex").slice(0, 12);
}
function snapshot(file, content, note) {
	const hist = readHist(file);
	const hash = hashOf(content);
	hist.versions = hist.versions.slice(0, hist.current);
	const last = hist.versions[hist.versions.length - 1];
	if (last && last.hash === hash) {
		if (note && !last.note) {
			last.note = note;
			writeHist(file, hist);
		}
		return;
	}
	hist.versions.push({ ts: Date.now(), hash, size: Buffer.byteLength(content), note: note || "", content });
	while (hist.versions.length > MAX_VERSIONS) hist.versions.shift();
	hist.current = hist.versions.length;
	writeHist(file, hist);
	broadcast({ type: "history", path: file });
}
function restoreVersion(file, id) {
	const hist = readHist(file);
	if (id < 1 || id > hist.versions.length) return null;
	hist.current = id;
	writeHist(file, hist);
	restoring.add(file);
	fs.writeFileSync(path.join(dir, file), hist.versions[id - 1].content);
	broadcast({ type: "history", path: file });
	return { id };
}
const token = randomBytes(16).toString("hex");

let active = null;
let lastActivity = Date.now();
let shuttingDown = false;
const clients = new Set();
const knownFiles = new Set();
const errorBuffer = new Map();
const feedbackBuffer = [];
let agentStatus = "idle";
let agentSeq = 0;
const agentEvents = [];
const debounceTimers = new Map();

const MIME = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".svg": "image/svg+xml",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".md": "text/plain; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".wasm": "application/wasm",
};

const ERROR_SNIPPET = `<script>
(() => {
  const q = new URLSearchParams(location.search);
  const report = (message, stack) => {
    fetch("/api/client-error?token=" + encodeURIComponent(q.get("token") || ""), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: q.get("path"), message: String(message), stack: String(stack || "") })
    }).catch(() => {});
  };
  addEventListener("error", (e) => report(e.message, e.error && e.error.stack));
  addEventListener("unhandledrejection", (e) => report(e.reason && (e.reason.message || e.reason), e.reason && e.reason.stack));
  const origError = console.error;
  console.error = (...args) => {
    report(args.map((a) => {
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" "), "");
    origError.apply(console, args);
  };
})();
</script>`;

const PICKER_SNIPPET = `<script>
(() => {
  let pickerOn = false;
  let current = null;
  let currentEl = null;
  const downStack = [];
  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #2563eb;background:rgba(37,99,235,.08);display:none;";
  document.documentElement.appendChild(overlay);
  const selOverlay = document.createElement("div");
  selOverlay.style.cssText = "position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #2563eb;background:rgba(37,99,235,.12);border-radius:4px;display:none;box-shadow:0 0 0 4px rgba(37,99,235,.22),0 0 18px rgba(37,99,235,.4);animation:canvasSelPulse 1.4s ease-in-out infinite;";
  document.documentElement.appendChild(selOverlay);
  const st = document.createElement("style");
  st.textContent = "@keyframes canvasPopIn{from{opacity:0;transform:scale(.96) translateY(6px)}to{opacity:1;transform:none}}.canvas-pop-in{animation:canvasPopIn .18s cubic-bezier(.16,1,.3,1)}.canvas-btn:hover{filter:brightness(.96)}@keyframes canvasSelPulse{0%,100%{box-shadow:0 0 0 4px rgba(37,99,235,.22),0 0 18px rgba(37,99,235,.4)}50%{box-shadow:0 0 0 6px rgba(37,99,235,.14),0 0 26px rgba(37,99,235,.55)}}";
  document.documentElement.appendChild(st);
  const pop = document.createElement("div");
  pop.style.cssText = "position:fixed;z-index:2147483647;display:none;background:linear-gradient(180deg,rgba(255,255,255,.78),rgba(255,255,255,.6));-webkit-backdrop-filter:blur(24px) saturate(1.8);backdrop-filter:blur(24px) saturate(1.8);border:1px solid rgba(255,255,255,.7);border-radius:16px;padding:12px;width:280px;box-shadow:0 12px 32px rgba(0,0,0,.18),0 2px 8px rgba(0,0,0,.08),inset 0 1px 0 rgba(255,255,255,.9);font:13px/1.4 system-ui,sans-serif;color:#1f2937;";
  const ta = document.createElement("textarea");
  ta.placeholder = "Write a comment… (Enter to send)";
  ta.style.cssText = "width:100%;height:68px;resize:vertical;background:rgba(255,255,255,.6);color:#1f2937;border:1px solid rgba(0,0,0,.08);border-radius:10px;padding:8px;font:inherit;outline:none;box-shadow:inset 0 1px 3px rgba(0,0,0,.06);transition:border-color .12s,box-shadow .12s;";
  ta.addEventListener("focus", () => { ta.style.borderColor = "#2563eb"; ta.style.boxShadow = "0 0 0 3px rgba(37,99,235,.12)"; });
  ta.addEventListener("blur", () => { ta.style.borderColor = "#e5e7eb"; ta.style.boxShadow = "none"; });
  const row = document.createElement("div");
  row.style.cssText = "display:flex;gap:8px;margin-top:8px;justify-content:flex-end;";
  const mkBtn = (text, primary) => {
    const b = document.createElement("button");
    b.textContent = text;
    b.className = "canvas-btn";
    b.style.cssText = primary
      ? "border:1px solid rgba(255,255,255,.4);border-radius:10px;padding:6px 14px;font:inherit;font-weight:500;cursor:pointer;color:#fff;background:linear-gradient(180deg,rgba(59,130,246,.92),rgba(37,99,235,.88));box-shadow:0 2px 8px rgba(37,99,235,.35),inset 0 1px 0 rgba(255,255,255,.4);"
      : "border:1px solid rgba(255,255,255,.8);border-radius:10px;padding:6px 14px;font:inherit;font-weight:500;cursor:pointer;color:#374151;background:rgba(255,255,255,.6);box-shadow:0 1px 2px rgba(0,0,0,.06),inset 0 1px 0 rgba(255,255,255,.9);";
    return b;
  };
  const sendBtn = mkBtn("Send to agent", true);
  const cancelBtn = mkBtn("Cancel", false);
  row.append(cancelBtn, sendBtn);
  const head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;gap:8px;margin-bottom:8px;justify-content:space-between;";
  const target = document.createElement("div");
  target.style.cssText = "flex:none;font:600 13px/1.3 ui-monospace,monospace;color:#2563eb;background:rgba(37,99,235,.12);padding:3px 9px;border-radius:6px;";
  const upBtn = mkBtn("", false);
  const downBtn = mkBtn("", false);
  const chev = (d) => '<svg width="14" height="14" style="width:14px;height:14px;display:block;flex:none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="' + d + '"/></svg>';
  upBtn.innerHTML = chev("M18 15l-6-6-6 6");
  downBtn.innerHTML = chev("M6 9l6 6 6-6");
  for (const b of [upBtn, downBtn]) { b.style.padding = "4px 7px"; b.style.color = "#2563eb"; b.style.display = "grid"; b.style.placeItems = "center"; }
  upBtn.title = "Select parent element";
  downBtn.title = "Back to child element";
  const nav = document.createElement("div");
  nav.style.cssText = "display:flex;gap:4px;";
  nav.append(upBtn, downBtn);
  head.append(target, nav);
  pop.append(head, ta, row);
  document.documentElement.appendChild(pop);

  function selectorFor(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    while (el && el.nodeType === 1 && el !== document.body) {
      let part = el.tagName.toLowerCase();
      if (el.classList.length) part += "." + [...el.classList].slice(0, 2).map((c) => CSS.escape(c)).join(".");
      const parent = el.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === el.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";
      }
      parts.unshift(part);
      el = parent;
    }
    return "body > " + parts.join(" > ");
  }

  function setPicker(on) {
    pickerOn = on;
    overlay.style.display = "none";
    selOverlay.style.display = "none";
    pop.style.display = "none";
    document.body.style.cursor = on ? "crosshair" : "";
  }

  function targetLabel(el) {
    let id = el.tagName.toLowerCase();
    if (el.id) id += "#" + el.id;
    else if (el.classList.length) id += "." + [...el.classList].slice(0, 2).join(".");
    return id;
  }

  function highlightSel(el) {
    const r = el.getBoundingClientRect();
    selOverlay.style.display = "block";
    selOverlay.style.left = r.left + "px";
    selOverlay.style.top = r.top + "px";
    selOverlay.style.width = r.width + "px";
    selOverlay.style.height = r.height + "px";
  }

  function selectEl(el) {
    currentEl = el;
    current = {
      path: new URLSearchParams(location.search).get("path") || "",
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 120),
      html: el.outerHTML.slice(0, 600),
    };
    target.textContent = targetLabel(el);
    downBtn.disabled = downStack.length === 0;
    downBtn.style.opacity = downStack.length ? "1" : ".4";
    highlightSel(el);
  }

  document.addEventListener("mousemove", (e) => {
    if ((!pickerOn && !e.altKey) || pop.style.display !== "none" || e.target.nodeType !== 1) {
      overlay.style.display = "none";
      return;
    }
    const r = e.target.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = r.left + "px";
    overlay.style.top = r.top + "px";
    overlay.style.width = r.width + "px";
    overlay.style.height = r.height + "px";
  }, true);

  addEventListener("keyup", (e) => {
    if (e.key === "Alt" && !pickerOn) overlay.style.display = "none";
  });

  document.addEventListener("click", (e) => {
    if ((!pickerOn && !e.altKey) || e.target.nodeType !== 1 || pop.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.target;
    downStack.length = 0;
    selectEl(el);
    pop.style.display = "block";
    pop.style.left = Math.max(8, Math.min(e.clientX, innerWidth - 300)) + "px";
    pop.style.top = Math.max(8, Math.min(e.clientY + 8, innerHeight - 160)) + "px";
    pop.classList.remove("canvas-pop-in");
    void pop.offsetWidth;
    pop.classList.add("canvas-pop-in");
    ta.value = "";
    ta.focus();
  }, true);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setPicker(false);
  }, true);

  cancelBtn.addEventListener("click", () => { pop.style.display = "none"; selOverlay.style.display = "none"; });
  upBtn.addEventListener("click", () => {
    if (!currentEl || !currentEl.parentElement || currentEl === document.body) return;
    downStack.push(currentEl);
    selectEl(currentEl.parentElement);
  });
  downBtn.addEventListener("click", () => {
    if (!downStack.length) return;
    selectEl(downStack.pop());
  });
  function submitComment() {
    const comment = ta.value.trim();
    if (!comment || !current) return;
    parent.postMessage({ type: "annotation", payload: { ...current, comment } }, "*");
    pop.style.display = "none";
    selOverlay.style.display = "none";
  }
  sendBtn.addEventListener("click", submitComment);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitComment();
    }
  });

  addEventListener("message", (e) => {
    if (e.data && e.data.type === "picker") setPicker(!!e.data.on);
  });

  let lastPointerPost = 0;
  document.addEventListener("mousemove", (e) => {
    const now = Date.now();
    if (now - lastPointerPost > 150) {
      lastPointerPost = now;
      parent.postMessage({ type: "pointer", y: e.clientY }, "*");
    }
  });
})();
</script>`;

function touch() {
	lastActivity = Date.now();
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

async function listFiles() {
	const entries = await fsp.readdir(dir, { withFileTypes: true });
	const files = [];
	for (const e of entries) {
		if (!e.isFile() || e.name.startsWith(".")) continue;
		const st = await fsp.stat(path.join(dir, e.name));
		files.push({ path: e.name, mtime: st.mtimeMs });
	}
	files.sort((a, b) => b.mtime - a.mtime);
	knownFiles.clear();
	for (const f of files) knownFiles.add(f.path);
	return files;
}

async function getState() {
	const files = await listFiles();
	if (active && !files.some((f) => f.path === active)) active = null;
	if (!active && files.length) active = files[0].path;
	return { dir, files: files.map((f) => f.path), active };
}

function broadcast(msg) {
	const data = JSON.stringify(msg);
	for (const ws of clients) {
		if (ws.readyState === 1) ws.send(data);
	}
}

async function syncState() {
	const state = await getState();
	broadcast({ type: "state", ...state });
	return state;
}

// Reject traversal, absolute paths, NUL, and dotfiles (state file holds the token).
function safePath(rel) {
	if (!rel || rel.includes("\0")) return null;
	if (rel.split(/[\\/]/).some((s) => s.startsWith("."))) return null;
	const abs = path.resolve(dir, rel);
	if (!abs.startsWith(dir + path.sep)) return null;
	return abs;
}

function readBody(req, limit = 64 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (c) => {
			size += c.length;
			if (size > limit) {
				reject(new Error("body too large"));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function pushError(file, message, stack) {
	let errs = errorBuffer.get(file);
	if (!errs) {
		errs = [];
		errorBuffer.set(file, errs);
	}
	const existing = errs.find((e) => e.message === message && e.stack === stack);
	if (existing) {
		existing.count++;
		existing.ts = Date.now();
		return;
	}
	errs.push({ message, stack, ts: Date.now(), count: 1 });
	if (errs.length > MAX_ERRORS_PER_FILE) errs.shift();
}

function collectErrors(filterPath) {
	const out = [];
	for (const [file, errs] of [...errorBuffer]) {
		if (filterPath && file !== filterPath) continue;
		out.push(...errs.map((e) => ({ path: file, ...e })));
		errorBuffer.delete(file);
	}
	return out.sort((a, b) => a.ts - b.ts);
}

const server = createServer(async (req, res) => {
	touch();
	const url = new URL(req.url, "http://127.0.0.1");
	const authed =
		url.searchParams.get("token") === token || req.headers["x-monet-token"] === token;
	const send = (code, body, headers = {}) => {
		res.writeHead(code, headers);
		res.end(body);
	};
	const json = (code, obj) => send(code, JSON.stringify(obj), { "content-type": "application/json" });

	try {
		if (url.pathname === "/api/client-error") {
			// Sandboxed artifact iframes send Origin: null.
			res.setHeader("access-control-allow-origin", "*");
			res.setHeader("access-control-allow-headers", "content-type");
			if (req.method === "OPTIONS") return send(204, "");
			if (!authed) return json(401, { error: "bad token" });
			if (req.method !== "POST") return json(405, { error: "method not allowed" });
			const body = JSON.parse(await readBody(req));
			const file = typeof body.path === "string" ? body.path : "(unknown)";
			pushError(file, String(body.message ?? "").slice(0, 4000), String(body.stack ?? "").slice(0, 8000));
			return json(200, { ok: true });
		}

		if (!authed) return json(401, { error: "bad token" });

		if (url.pathname === "/" && req.method === "GET") {
			const html = await fsp.readFile(new URL("./viewer.html", import.meta.url), "utf8");
			return send(200, html, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		}

		if (url.pathname === "/api/ping" && req.method === "GET") {
			return json(200, { ok: true, pid: process.pid });
		}

		if (url.pathname === "/api/state" && req.method === "GET") {
			return json(200, await getState());
		}

		if (url.pathname === "/file" && req.method === "GET") {
			const abs = safePath(url.searchParams.get("path"));
			if (!abs) return json(403, { error: "forbidden path" });
			let data;
			try {
				data = await fsp.readFile(abs);
			} catch {
				return json(404, { error: "not found" });
			}
			const ext = path.extname(abs).toLowerCase();
			let body = data;
			if (ext === ".html" || ext === ".htm") {
				const text = data.toString("utf8");
				body = /<head[^>]*>/i.test(text)
					? text.replace(/<head[^>]*>/i, (m) => m + ERROR_SNIPPET + PICKER_SNIPPET)
					: ERROR_SNIPPET + PICKER_SNIPPET + text;
			}
			return send(200, body, {
				"content-type": MIME[ext] ?? "application/octet-stream",
				"cache-control": "no-store",
			});
		}

		if (url.pathname === "/api/open" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			const abs = safePath(body.path);
			if (!abs || !fs.existsSync(abs)) return json(404, { error: "no such file" });
			active = path.relative(dir, abs);
			return json(200, await syncState());
		}

		if (url.pathname === "/api/errors" && req.method === "GET") {
			const wait = Math.min(Number(url.searchParams.get("wait")) || 0, 30000);
			const filterPath = url.searchParams.get("path") || null;
			const deadline = Date.now() + wait;
			let errors = collectErrors(filterPath);
			while (!errors.length && Date.now() < deadline) {
				await sleep(100);
				errors = collectErrors(filterPath);
			}
			return json(200, { errors });
		}

		if (url.pathname === "/api/feedback" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			if (typeof body.comment !== "string" || !body.comment.trim()) {
				return json(400, { error: "comment required" });
			}
			feedbackBuffer.push({
				path: String(body.path ?? "").slice(0, 300),
				selector: String(body.selector ?? "").slice(0, 500),
				tag: String(body.tag ?? "").slice(0, 40),
				text: String(body.text ?? "").slice(0, 200),
				html: String(body.html ?? "").slice(0, 800),
				comment: body.comment.trim().slice(0, 4000),
				ts: Date.now(),
			});
			if (feedbackBuffer.length > MAX_FEEDBACK) feedbackBuffer.shift();
			if (body.path) pendingNote.set(String(body.path), body.comment.trim().slice(0, 60));
			return json(200, { ok: true });
		}

		if (url.pathname === "/api/feedback" && req.method === "GET") {
			const wait = Math.min(Number(url.searchParams.get("wait")) || 0, 30000);
			const deadline = Date.now() + wait;
			let feedback = feedbackBuffer.splice(0);
			while (!feedback.length && Date.now() < deadline) {
				await sleep(100);
				feedback = feedbackBuffer.splice(0);
			}
			return json(200, { feedback });
		}

		if (url.pathname === "/api/agent-event") {
			res.setHeader("access-control-allow-origin", "*");
			res.setHeader("access-control-allow-headers", "content-type, x-monet-token");
			if (req.method === "OPTIONS") return send(204, "");
			if (!authed) return json(401, { error: "bad token" });
			if (req.method !== "POST") return json(405, { error: "method not allowed" });
			const ev = JSON.parse(await readBody(req));
			if (ev.kind === "job_start") {
				agentEvents.length = 0;
				agentStatus = "working";
			} else if (ev.kind === "job_end") {
				agentStatus = "idle";
			}
			const stamped = { ...ev, seq: ++agentSeq, ts: Date.now() };
			agentEvents.push(stamped);
			if (agentEvents.length > 60) agentEvents.shift();
			broadcast({ type: "agent", event: stamped, status: agentStatus });
			return json(200, { ok: true });
		}

		if (url.pathname === "/api/agent-state" && req.method === "GET") {
			return json(200, { status: agentStatus, events: agentEvents });
		}

		if (url.pathname === "/api/history" && req.method === "GET") {
			const file = url.searchParams.get("path");
			if (!file || !safePath(file)) return json(400, { error: "path required" });
			const hist = readHist(file);
			return json(200, {
				path: file,
				current: hist.current,
				versions: hist.versions.map((v, i) => ({ id: i + 1, ts: v.ts, hash: v.hash, size: v.size, note: v.note })),
			});
		}

		if (url.pathname === "/api/undo" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			const file = body.path;
			if (!file || !safePath(file)) return json(400, { error: "path required" });
			const hist = readHist(file);
			if (hist.current < 2) return json(400, { error: "nothing to undo" });
			return json(200, restoreVersion(file, hist.current - 1));
		}

		if (url.pathname === "/api/restore" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			const file = body.path;
			const id = Number(body.id);
			if (!file || !safePath(file) || !Number.isInteger(id)) return json(400, { error: "path and id required" });
			const r = restoreVersion(file, id);
			if (!r) return json(404, { error: "no such version" });
			return json(200, r);
		}

		if (url.pathname === "/api/note" && req.method === "POST") {
			const body = JSON.parse(await readBody(req));
			const file = body.path;
			if (!file || !safePath(file)) return json(400, { error: "path required" });
			const hist = readHist(file);
			if (!hist.versions.length) return json(404, { error: "no history" });
			hist.versions[hist.current - 1].note = String(body.note ?? "").slice(0, 60);
			writeHist(file, hist);
			broadcast({ type: "history", path: file });
			return json(200, { ok: true });
		}

		if (url.pathname === "/api/shutdown" && req.method === "POST") {
			json(200, { ok: true });
			shutdown();
			return;
		}

		return json(404, { error: "not found" });
	} catch (err) {
		return json(500, { error: String(err && err.message ? err.message : err) });
	}
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
	const url = new URL(req.url, "http://127.0.0.1");
	if (url.pathname !== "/ws" || url.searchParams.get("token") !== token) {
		socket.destroy();
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => {
		clients.add(ws);
		touch();
		getState().then((s) => {
			if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", ...s }));
		});
		ws.on("close", () => clients.delete(ws));
		ws.on("message", () => touch());
	});
});

const watcher = fs.watch(dir, (_event, filename) => {
	if (!filename || filename.startsWith(".")) return;
	clearTimeout(debounceTimers.get(filename));
	debounceTimers.set(
		filename,
		setTimeout(async () => {
			debounceTimers.delete(filename);
			touch();
			const isNew = !knownFiles.has(filename);
			const abs = path.join(dir, filename);
			if (fs.existsSync(abs)) {
				if (restoring.has(filename)) {
					restoring.delete(filename);
				} else {
					const note = pendingNote.get(filename) || "";
					pendingNote.delete(filename);
					snapshot(filename, fs.readFileSync(abs, "utf8"), note);
				}
				broadcast({ type: "reload", path: filename });
				if (isNew) active = filename;
			}
			await syncState();
		}, 80),
	);
});
watcher.on("error", () => shutdown());

const idleTimer = setInterval(() => {
	if (clients.size === 0 && Date.now() - lastActivity > IDLE_MS) shutdown();
}, 60_000);

function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	clearInterval(idleTimer);
	watcher.close();
	for (const ws of clients) ws.terminate();
	server.closeAllConnections();
	server.close();
	fs.rmSync(STATE_FILE, { force: true });
	process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(0, "127.0.0.1", async () => {
	const port = server.address().port;
	const state = {
		pid: process.pid,
		port,
		token,
		dir,
		url: `http://127.0.0.1:${port}/?token=${token}`,
		startedAt: Date.now(),
	};
	await fsp.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
	await syncState();
	for (const f of await listFiles()) {
		const content = fs.readFileSync(path.join(dir, f.path), "utf8");
		snapshot(f.path, content, readHist(f.path).versions.length ? "" : "baseline");
	}
});