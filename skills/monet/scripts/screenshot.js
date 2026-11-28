#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

function fail(message) {
	process.stderr.write(JSON.stringify({ error: message }) + "\n");
	process.exit(1);
}

const argv = process.argv.slice(2);
const arg = (name, def) => {
	const i = argv.indexOf(name);
	return i >= 0 ? argv[i + 1] : def;
};
// Custom session ids (--session-id / SDK) may contain path separators.
const sessionId = (process.env.PI_SESSION_ID ?? "").replace(/[^a-zA-Z0-9_-]/g, "-");
const dir = path.resolve(arg("--dir", path.join(process.cwd(), ".pi", "monet", sessionId)));
const full = argv.includes("--full");
const width = Number(arg("--width", "1280"));
const height = Number(arg("--height", "900"));

let state;
try {
	state = JSON.parse(fs.readFileSync(path.join(dir, ".monet.json"), "utf8"));
} catch {
	fail("canvas is not running; run: cli.js start");
}
const file = arg("--path", null);
if (!file) fail("usage: screenshot.js --dir DIR --path FILE [--full] [--selector CSS] [--pad N] [--width N] [--height N]");
const selector = arg("--selector", null);
const pad = Math.min(200, Math.max(0, Number(arg("--pad", "8"))));
const artifactUrl = `http://127.0.0.1:${state.port}/file?path=${encodeURIComponent(file)}&token=${state.token}`;

function isWsl() {
	try {
		return (
			fs.readFileSync("/proc/sys/kernel/osrelease", "utf8").toLowerCase().includes("microsoft") ||
			Boolean(process.env.WSL_INTEROP) ||
			Boolean(process.env.WSL_DISTRO_NAME)
		);
	} catch {
		return Boolean(process.env.WSL_DISTRO_NAME);
	}
}

function findChrome() {
	if (process.env.BROWSER_BIN && fs.existsSync(process.env.BROWSER_BIN)) return process.env.BROWSER_BIN;
	const candidates = [
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
	];
	if (isWsl()) {
		candidates.push(
			"/mnt/c/Program Files/Google/Chrome/Application/chrome.exe",
			"/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe",
			"/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
			"/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe",
		);
	}
	return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
	constructor(ws) {
		this.ws = ws;
		this.id = 0;
		this.pending = new Map();
		ws.on("message", (d) => {
			const m = JSON.parse(d);
			if (m.id && this.pending.has(m.id)) {
				const { res, rej } = this.pending.get(m.id);
				this.pending.delete(m.id);
				m.error ? rej(new Error(m.error.message)) : res(m.result);
			}
		});
	}
	send(method, params = {}, sessionId) {
		return new Promise((res, rej) => {
			const i = ++this.id;
			this.pending.set(i, { res, rej });
			this.ws.send(JSON.stringify({ id: i, method, params, sessionId }));
		});
	}
}

const chrome = findChrome();
if (!chrome) fail("no Chrome/Chromium found; set BROWSER_BIN");

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pi-monet-shot-"));
let userDataDir = profile;
if (isWsl() && chrome.toLowerCase().endsWith(".exe")) {
	try {
		userDataDir = execFileSync("wslpath", ["-w", profile], { encoding: "utf8" }).trim();
	} catch {}
}
const proc = spawn(
	chrome,
	[
		"--headless",
		"--remote-debugging-port=0",
		`--user-data-dir=${userDataDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-extensions",
		"--disable-gpu",
		"--disable-dev-shm-usage",
		"--hide-scrollbars",
		`--window-size=${width},${height}`,
		"about:blank",
	],
	{ detached: true, stdio: "ignore" },
);
proc.unref();

const globalTimeout = setTimeout(() => {
	try { proc.kill("SIGKILL"); } catch {}
	fail("screenshot timed out (30s)");
}, 30000);

let cdp;
try {
	let port;
	for (let i = 0; i < 60; i++) {
		try {
			port = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
			if (port) break;
		} catch {}
		await sleep(250);
	}
	if (!port) fail("Chrome did not start (no DevToolsActivePort)");
	let version;
	for (let i = 0; i < 60; i++) {
		try {
			version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })).json();
			break;
		} catch {
			await sleep(250);
		}
	}
	if (!version?.webSocketDebuggerUrl) fail("Chrome did not expose a debug endpoint");

	cdp = await new Promise((resolve, reject) => {
		const ws = new WebSocket(version.webSocketDebuggerUrl);
		ws.on("open", () => resolve(new CDP(ws)));
		ws.on("error", reject);
	});

	const { targetId } = await cdp.send("Target.createTarget", { url: artifactUrl });
	const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
	await cdp.send("Page.enable", {}, sessionId);
	await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);

	for (let i = 0; i < 40; i++) {
		const r = await cdp.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId);
		if (r.result?.value === "complete") break;
		await sleep(150);
	}
	await sleep(900);

	let params = { format: "png" };
	let element = null;
	if (selector) {
		const expr = `(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return null;
			const r = el.getBoundingClientRect();
			return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height };
		})()`;
		const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
		if (r.exceptionDetails) fail(`selector evaluation failed: ${r.exceptionDetails.text}`);
		if (!r.result?.value) fail(`no element matches selector: ${selector}`);
		const rect = r.result.value;
		if (!rect.width || !rect.height) fail(`element has zero size: ${selector}`);
		element = rect;
	}
	if (full) {
		const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
		const size = metrics.cssContentSize || metrics.contentSize;
		params = {
			...params,
			captureBeyondViewport: true,
			clip: { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 },
		};
	} else if (element) {
		const metrics = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
		const size = metrics.cssContentSize || metrics.contentSize;
		const x = Math.max(0, element.x - pad);
		const y = Math.max(0, element.y - pad);
		params = {
			...params,
			captureBeyondViewport: true,
			clip: {
				x,
				y,
				width: Math.min(element.width + pad * 2, size.width - x),
				height: Math.min(element.height + pad * 2, size.height - y),
				scale: 1,
			},
		};
	}
	const { data } = await cdp.send("Page.captureScreenshot", params, sessionId);

	const shotsDir = path.join(dir, ".shots");
	fs.mkdirSync(shotsDir, { recursive: true });
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const outPath = path.join(shotsDir, `${file.replace(/[^\w.-]/g, "_")}-${stamp}.png`);
	fs.writeFileSync(outPath, Buffer.from(data, "base64"));

	await cdp.send("Browser.close");
	process.stdout.write(JSON.stringify({ path: outPath, artifact: file, width, height, full, ...(element ? { selector } : {}) }) + "\n");
} catch (e) {
	fail(String(e && e.message ? e.message : e));
} finally {
	clearTimeout(globalTimeout);
	try { cdp?.ws.close(); } catch {}
	try { proc.kill("SIGKILL"); } catch {}
	fs.rmSync(profile, { recursive: true, force: true });
	setTimeout(() => process.exit(0), 100);
}