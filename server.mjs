import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { loadPyodide } from "pyodide";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const API_PREFIX = "/lab/oncoforge/api";
const API_KEY = process.env.ONCOFORGE_API_KEY || "";
const ALLOWED_ORIGIN = process.env.ONCOFORGE_ALLOWED_ORIGIN || "https://onco.rdbiotech.org";
let pyodidePromise = null;
let pyodideQueue = Promise.resolve();

function authorized(req) {
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Bearer ") || API_KEY.length < 32) return false;
  const token = Buffer.from(header.slice(7));
  const expected = Buffer.from(API_KEY);
  return token.length === expected.length && timingSafeEqual(token, expected);
}

async function readBody(req, max = 3 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > max) throw Object.assign(new Error("Request body is too large."), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const PY_BOOT = [
  "import os, sys, io, json, types",
  "sys.path.insert(0, '/app')",
  "wsgi_package = types.ModuleType('wsgiref')",
  "wsgi_package.__path__ = []",
  "wsgi_server = types.ModuleType('wsgiref.simple_server')",
  "wsgi_server.make_server = lambda *args, **kwargs: None",
  "sys.modules['wsgiref'] = wsgi_package",
  "sys.modules['wsgiref.simple_server'] = wsgi_server",
  "os.environ['ONCOFORGE_API_KEY'] = str(onco_api_key)",
  "os.environ['ONCOFORGE_OUTPUT_DIR'] = str(onco_output_dir)",
  "os.environ['ONCOFORGE_ALLOWED_ORIGINS'] = str(onco_allowed_origins)",
  "os.makedirs(os.environ['ONCOFORGE_OUTPUT_DIR'], exist_ok=True)",
  "from oncoforge.web_api import PortalAPI, PortalAPIConfig",
  "_onco_app = PortalAPI(PortalAPIConfig.from_env())",
  "def _onco_wsgi(request_json):",
  "    req = json.loads(request_json)",
  "    raw = str(req.get('body', '')).encode('utf-8')",
  "    env = {",
  "        'REQUEST_METHOD': str(req.get('method', 'GET')),",
  "        'PATH_INFO': str(req.get('path', '/')),",
  "        'QUERY_STRING': str(req.get('query', '')),",
  "        'CONTENT_TYPE': str(req.get('content_type', 'application/json')),",
  "        'CONTENT_LENGTH': str(len(raw)),",
  "        'HTTP_AUTHORIZATION': str(req.get('authorization', '')),",
  "        'HTTP_ORIGIN': str(req.get('origin', '')),",
  "        'HTTP_HOST': 'engine.onco.rdbiotech.org',",
  "        'SERVER_NAME': 'engine.onco.rdbiotech.org',",
  "        'SERVER_PORT': '443',",
  "        'wsgi.version': (1, 0),",
  "        'wsgi.url_scheme': 'https',",
  "        'wsgi.input': io.BytesIO(raw),",
  "        'wsgi.errors': io.StringIO(),",
  "        'wsgi.multithread': False,",
  "        'wsgi.multiprocess': False,",
  "        'wsgi.run_once': False,",
  "    }",
  "    captured = {}",
  "    def start_response(status, headers, exc_info=None):",
  "        captured['status'] = status",
  "        captured['headers'] = headers",
  "    result = b''.join(_onco_app(env, start_response))",
  "    status = int(str(captured.get('status', '500')).split(' ', 1)[0])",
  "    return json.dumps({'status': status, 'headers': captured.get('headers', []), 'body': result.decode('utf-8')})"
].join("\n");

async function initializePython() {
  if (!pyodidePromise) {
    pyodidePromise = (async () => {
      if (API_KEY.length < 32) throw new Error("ONCOFORGE_API_KEY is not configured.");
      const py = await loadPyodide();
      py.FS.mkdirTree("/app");
      async function copyTree(source, destination) {
        const entries = await fs.readdir(source, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name === "__pycache__" || entry.name.endsWith(".pyc")) continue;
          const from = path.join(source, entry.name);
          const to = destination + "/" + entry.name;
          if (entry.isDirectory()) {
            py.FS.mkdirTree(to);
            await copyTree(from, to);
          } else if (entry.isFile()) {
            py.FS.mkdirTree(path.posix.dirname(to));
            py.FS.writeFile(to, new Uint8Array(await fs.readFile(from)));
          }
        }
      }
      await copyTree(path.join(ROOT, "oncoforge"), "/app/oncoforge");
      py.globals.set("onco_api_key", API_KEY);
      py.globals.set("onco_output_dir", process.env.ONCOFORGE_OUTPUT_DIR || "/tmp/oncoforge-engine");
      py.globals.set("onco_allowed_origins", ALLOWED_ORIGIN);
      await py.runPythonAsync(PY_BOOT);
      return py;
    })().catch((error) => {
      pyodidePromise = null;
      console.error("OncoForge Python runtime failed to initialize:", error);
      throw error;
    });
  }
  return pyodidePromise;
}

async function callPython(req, bodyBuffer) {
  const task = pyodideQueue.then(async () => {
    const py = await initializePython();
    const url = new URL(req.url || "/", "https://engine.onco.rdbiotech.org");
    const request = {
      method: req.method || "GET",
      path: url.pathname,
      query: url.searchParams.toString(),
      content_type: req.headers["content-type"] || "application/json",
      body: bodyBuffer.toString("utf8"),
      authorization: req.headers.authorization || "",
      origin: ALLOWED_ORIGIN
    };
    py.globals.set("onco_request_json", JSON.stringify(request));
    return JSON.parse(await py.runPythonAsync("_onco_wsgi(onco_request_json)"));
  });
  pyodideQueue = task.catch(() => undefined);
  return task;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "https://engine.onco.rdbiotech.org");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: true, service: "oncoforge-python-engine", runtime: "pyodide" }));
    }
    if (!url.pathname.startsWith(API_PREFIX)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: false, error: "Not found." }));
    }
    if (!authorized(req)) {
      res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify({ ok: false, error: "Unauthorized." }));
    }
    const body = ["POST", "PUT", "PATCH"].includes(String(req.method).toUpperCase()) ? await readBody(req) : Buffer.alloc(0);
    const result = await callPython(req, body);
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    for (const [key, value] of result.headers || []) {
      const lower = String(key).toLowerCase();
      if (["content-type", "cache-control", "access-control-allow-origin", "access-control-allow-headers", "access-control-allow-methods"].includes(lower)) {
        headers[key] = value;
      }
    }
    const response = Buffer.from(result.body || "");
    headers["Content-Length"] = response.length;
    res.writeHead(result.status || 500, headers);
    res.end(response);
  } catch (error) {
    const status = Number(error.status || 500);
    if (status >= 500) console.error("OncoForge engine request failed:", error);
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: status === 413 ? error.message : "The OncoForge computation engine could not complete the request." }));
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("OncoForge Python computation service listening on port " + PORT);
});
process.on("unhandledRejection", error => console.error("Unhandled rejection:", error));
