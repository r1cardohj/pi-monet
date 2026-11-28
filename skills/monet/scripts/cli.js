#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMON = path.join(SCRIPTS_DIR, "daemon.js");

function parseArgs(argv) {
	const args = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--dir") args.dir = argv[++i];
		else if (a === "--path") args.path = argv[++i];
		else if (a === "--wait") args.wait = Number(argv[++i]);
		else if (a === "--width") args.width = Number(argv[++i]);
		else if (a === "--height") args.height = Number(argv[++i]);
		else if (a === "--full") args.full = true;
		else if (a === "--selector") args.selector = argv[++i];
		else if (a === "--pad") args.pad = Number(argv[++i]);
		else if (a === "--no-open") args.noOpen = true;
		else if (a.startsWith("--")) fail(`unknown flag: ${a}`);
		else args._.push(a);
	}
	return args;
}

function fail(message) {
	process.stderr.write(JSON.stringify({ error: message }, null, 2) + "\n");
	process.exit(1);
}

function out(obj) {
	process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
// Custom session ids (--session-id / SDK) may contain path separators.
const sessionId = (process.env.PI_SESSION_ID ?? "").replace(/[^a-zA-Z0-9_-]/g, "-");
const dir = path.resolve(args.dir ?? path.join(process.cwd(), ".pi", "monet", sessionId));
const statePath = path.join(dir, ".monet.json");

function readState() {
	try {
		return JSON.parse(fs.readFileSync(statePath, "utf8"));
	} catch {
		return null;
	}
}

function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function api(state, route, { method = "GET", body, timeout = 5000 } = {}) {
	const res = await fetch(`http://127.0.0.1:${state.port}${route}`, {
		method,
		headers: { "x-monet-token": state.token, ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
		signal: AbortSignal.timeout(timeout),
	});
	const text = await res.text();
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		data = { raw: text };
	}
	if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
	return data;
}

async function runningState() {
	const state = readState();
	if (!state || !pidAlive(state.pid)) return null;
	try {
		await api(state, "/api/ping", { timeout: 1500 });
		return state;
	} catch {
		return null;
	}
}

function isWsl() {
	if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
	try {
		return /microsoft/i.test(fs.readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

function openBrowser(url) {
	let cmd;
	let argv;
	if (isWsl()) {
		cmd = "cmd.exe";
		argv = ["/c", "start", "", url];
	} else if (process.platform === "darwin") {
		cmd = "open";
		argv = [url];
	} else if (process.platform === "win32") {
		cmd = "cmd";
		argv = ["/c", "start", "", url];
	} else {
		cmd = "xdg-open";
		argv = [url];
	}
	try {
		const child = spawn(cmd, argv, { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

async function killStale(state) {
	// Only signal a pid that is actually our daemon (pid may have been reused).
	try {
		const cmdline = fs.readFileSync(`/proc/${state.pid}/cmdline`, "utf8");
		if (cmdline.includes("daemon.js")) {
			process.kill(state.pid, "SIGTERM");
			await new Promise((r) => setTimeout(r, 300));
		}
	} catch {}
}

async function start() {
	await fsp.mkdir(dir, { recursive: true });
	let state = await runningState();
	let reused = true;
	if (!state) {
		reused = false;
		const stale = readState();
		if (stale && pidAlive(stale.pid)) await killStale(stale);
		const logFd = fs.openSync(path.join(dir, ".monet.log"), "a");
		const child = spawn(process.execPath, [DAEMON, dir], {
			detached: true,
			stdio: ["ignore", logFd, logFd],
		});
		child.unref();
		fs.closeSync(logFd);
		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setTimeout(r, 100));
			state = await runningState();
			if (state) break;
		}
		if (!state) fail(`daemon failed to start; see ${path.join(dir, ".monet.log")}`);
	}
	const browserOpened = args.noOpen ? false : openBrowser(state.url);
	out({ running: true, reused, url: state.url, dir, port: state.port, pid: state.pid, browserOpened });
}

async function stop() {
	const state = await runningState();
	if (!state) {
		fs.rmSync(statePath, { force: true });
		out({ running: false, stopped: false });
		return;
	}
	try {
		await api(state, "/api/shutdown", { method: "POST", timeout: 2000 });
	} catch {}
	for (let i = 0; i < 30 && pidAlive(state.pid); i++) {
		await new Promise((r) => setTimeout(r, 100));
	}
	if (pidAlive(state.pid)) {
		try {
			process.kill(state.pid, "SIGTERM");
		} catch {}
	}
	out({ running: false, stopped: true });
}

async function status() {
	const state = await runningState();
	if (!state) {
		out({ running: false, dir });
		return;
	}
	const s = await api(state, "/api/state");
	out({ running: true, url: state.url, dir, port: state.port, pid: state.pid, files: s.files, active: s.active });
}

async function requireRunning() {
	const state = await runningState();
	if (!state) fail("canvas is not running; run: cli.js start");
	return state;
}

async function list() {
	const state = await requireRunning();
	const s = await api(state, "/api/state");
	out({ files: s.files, active: s.active });
}

async function open() {
	const file = args._[1] ?? args.path;
	if (!file) fail("usage: cli.js open <file>");
	const state = await requireRunning();
	const s = await api(state, "/api/open", { method: "POST", body: { path: file } });
	out({ active: s.active });
}

async function errors() {
	const state = await requireRunning();
	const wait = Number.isFinite(args.wait) ? args.wait : 0;
	const query = new URLSearchParams();
	if (wait > 0) query.set("wait", String(wait));
	if (args.path) query.set("path", args.path);
	const suffix = query.size ? `?${query}` : "";
	const s = await api(state, `/api/errors${suffix}`, { timeout: wait + 5000 });
	out(s);
}

async function feedback() {
	const state = await requireRunning();
	const wait = Number.isFinite(args.wait) ? args.wait : 0;
	const suffix = wait > 0 ? `?wait=${wait}` : "";
	const s = await api(state, `/api/feedback${suffix}`, { timeout: wait + 5000 });
	out(s);
}

async function screenshot() {
	const state = await requireRunning();
	let file = args._[1] ?? args.path;
	if (!file) {
		const s = await api(state, "/api/state");
		file = s.active;
	}
	if (!file) fail("no active artifact; specify a file");
	const childArgs = [path.join(SCRIPTS_DIR, "screenshot.js"), "--dir", dir, "--path", file];
	if (args.full) childArgs.push("--full");
	if (args.selector) childArgs.push("--selector", args.selector);
	if (args.pad) childArgs.push("--pad", String(args.pad));
	if (args.width) childArgs.push("--width", String(args.width));
	if (args.height) childArgs.push("--height", String(args.height));
	const result = await new Promise((resolve) => {
		const child = spawn(process.execPath, childArgs, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("close", () => resolve({ stdout, stderr }));
	});
	if (result.stdout.trim()) process.stdout.write(result.stdout.trim() + "\n");
	else fail(result.stderr.trim() || "screenshot failed");
}

async function activeFile(state) {
	const file = args._[1] ?? args.path;
	if (file) return file;
	const s = await api(state, "/api/state");
	if (!s.active) fail("no active artifact; specify a file");
	return s.active;
}

async function history() {
	const state = await requireRunning();
	const file = await activeFile(state);
	out(await api(state, `/api/history?path=${encodeURIComponent(file)}`));
}

async function undo() {
	const state = await requireRunning();
	const file = await activeFile(state);
	out(await api(state, "/api/undo", { method: "POST", body: { path: file } }));
}

async function restore() {
	const state = await requireRunning();
	const file = args._[1];
	const id = Number(args._[2]);
	if (!file || !Number.isInteger(id)) fail("usage: cli.js restore <file> <id>");
	out(await api(state, "/api/restore", { method: "POST", body: { path: file, id } }));
}

async function note() {
	const state = await requireRunning();
	const file = args._[1];
	const text = args._.slice(2).join(" ");
	if (!file || !text) fail("usage: cli.js note <file> <text>");
	out(await api(state, "/api/note", { method: "POST", body: { path: file, note: text } }));
}

const commands = { start, stop, status, list, open, errors, feedback, screenshot, history, undo, restore, note };
if (!cmd || !commands[cmd]) {
	fail(`usage: cli.js <${Object.keys(commands).join("|")}> [--dir DIR] [--no-open] [--wait MS] [--path FILE]`);
}
await commands[cmd]();