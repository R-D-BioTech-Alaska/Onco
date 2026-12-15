import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { constants as fsConstants } from "node:fs";
import { randomBytes, createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { spawnSync } from "node:child_process";
import { loadPyodide } from "pyodide";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const QSA_BINARY = path.join(ROOT,"native","onco_qsa_cli");
let QSA_EXECUTABLE = QSA_BINARY;
let qsaPrepareTask = null;
async function prepareQsaBinary() {
  if (!qsaPrepareTask) {
    qsaPrepareTask = (async () => {
      await fs.access(QSA_BINARY);
      const candidates = [
        path.join(os.tmpdir(),"oncoforge-qsa-"+process.pid),
        path.join(process.env.HOME || os.tmpdir(),".cache","oncoforge","qsa-"+process.pid)
      ];
      let lastError = null;
      for (const destination of candidates) {
        try {
          await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
          await fs.copyFile(QSA_BINARY,destination);
          await fs.chmod(destination,0o700);
          await fs.access(destination,fsConstants.X_OK);
          QSA_EXECUTABLE = destination;
          return destination;
        } catch (error) {
          lastError = error;
          await fs.rm(destination,{force:true}).catch(()=>undefined);
        }
      }
      throw new Error("QSA executable could not be prepared in an executable Hostinger directory: "+String(lastError?.message||lastError||"unknown error"));
    })().catch(error => { qsaPrepareTask = null; throw error; });
  }
  return qsaPrepareTask;
}
const PORT = Number(process.env.PORT || 3000);
const PREFIX = "/lab/oncoforge/api";
const API_KEY = process.env.ONCOFORGE_API_KEY || "";
const ORIGIN = process.env.ONCOFORGE_ALLOWED_ORIGIN || "https://onco.rdbiotech.org";
const COOKIE = "__Host-oncoforge_session";
const PSH_CLIENT_ID = process.env.PSH_OAUTH_CLIENT_ID || "oncoforge";
const PSH_AUTH_URL = process.env.PSH_OAUTH_AUTHORIZATION_URL || "https://publicsciencehub.org/research/oncoforge-sso.php";
const PSH_TOKEN_URL = process.env.PSH_OAUTH_TOKEN_URL || "https://publicsciencehub.org/research/oncoforge-sso.php?action=token";
const PSH_REDIRECT_URI = process.env.PSH_OAUTH_REDIRECT_URI || "https://onco.rdbiotech.org/sso/callback";
const IDLE_MS = 30 * 60 * 1000;
const ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const scrypt = promisify(scryptCallback);
let pool = null, schemaTask = null, pyTask = null, pyQueue = Promise.resolve();
let qsaReceiptTest = "not_run";

class E extends Error {
  constructor(status, message, code = "error") { super(message); this.status = status; this.code = code; }
}
const id = () => randomBytes(16).toString("hex");
const sha = value => createHash("sha256").update(String(value)).digest("hex");
const safeReturn = value => {
  const s = String(value || "").trim();
  return s.startsWith("/") && !s.startsWith("//") && !s.includes("\r") && !s.includes("\n") ? s : "/workspace/";
};
const sqlTime = value => new Date(String(value).replace(" ", "T") + (String(value).endsWith("Z") ? "" : "Z")).getTime();
function runNativeQsa(qubits,marked,unmarked,iterations) {
  const result=spawnSync(QSA_EXECUTABLE,[String(Number(qubits)),String(Number(marked)),String(Number(unmarked)),String(Number(iterations))],{
    encoding:"utf8",
    timeout:15000,
    maxBuffer:1024*1024
  });
  if(result.error)throw result.error;
  if(result.status!==0)throw new Error(String(result.stderr||"Native QSA execution failed.").slice(0,1000));
  const probability=Number(String(result.stdout||"").trim());
  if(!Number.isFinite(probability)||probability<0||probability>1+1e-12)throw new Error("Native QSA returned an invalid probability.");
  return probability;
}

function dbPool() {
  if (pool) return pool;
  const {DB_HOST,DB_PORT,DB_NAME,DB_USER,DB_PASSWORD} = process.env;
  if (!DB_HOST || !DB_NAME || !DB_USER || !DB_PASSWORD) throw new E(503,"OncoForge database environment is incomplete.","database");
  pool = mysql.createPool({host:DB_HOST,port:Number(DB_PORT||3306),database:DB_NAME,user:DB_USER,password:DB_PASSWORD,waitForConnections:true,connectionLimit:8,queueLimit:50,connectTimeout:10000,charset:"utf8mb4",dateStrings:true,timezone:"Z"});
  return pool;
}
async function db() {
  if (!schemaTask) {
    schemaTask = (async () => {
      const p = dbPool();
      const ddl = [
        "CREATE TABLE IF NOT EXISTS of_users(id CHAR(32) PRIMARY KEY,email VARCHAR(254) NOT NULL,display_name VARCHAR(80) NOT NULL,password_hash VARCHAR(255) NOT NULL,role VARCHAR(24) NOT NULL DEFAULT 'researcher',status VARCHAR(24) NOT NULL DEFAULT 'active',created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,last_login_at DATETIME(3) NULL,UNIQUE KEY uq_of_email(email)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_identities(id CHAR(32) PRIMARY KEY,user_id CHAR(32) NOT NULL,provider VARCHAR(32) NOT NULL,subject VARCHAR(255) NOT NULL,email VARCHAR(254) NULL,created_at DATETIME(3) NOT NULL,UNIQUE KEY uq_of_identity(provider,subject),KEY ix_of_identity_user(user_id),CONSTRAINT fk_of_identity_user FOREIGN KEY(user_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_sessions(id CHAR(32) PRIMARY KEY,user_id CHAR(32) NOT NULL,token_hash CHAR(64) NOT NULL,csrf_token CHAR(64) NOT NULL,created_at DATETIME(3) NOT NULL,last_seen_at DATETIME(3) NOT NULL,expires_at DATETIME(3) NOT NULL,UNIQUE KEY uq_of_session_token(token_hash),KEY ix_of_session_user(user_id),KEY ix_of_session_expiry(expires_at),CONSTRAINT fk_of_session_user FOREIGN KEY(user_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_projects(id CHAR(32) PRIMARY KEY,owner_id CHAR(32) NOT NULL,name VARCHAR(140) NOT NULL,description TEXT NULL,profile_id VARCHAR(100) NOT NULL,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,KEY ix_of_project_owner(owner_id,updated_at),CONSTRAINT fk_of_project_owner FOREIGN KEY(owner_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_missions(id CHAR(32) PRIMARY KEY,project_id CHAR(32) NOT NULL,owner_id CHAR(32) NOT NULL,engine_mission_id VARCHAR(100) NULL,status VARCHAR(24) NOT NULL,title VARCHAR(180) NOT NULL,input_json LONGTEXT NOT NULL,report_json LONGTEXT NULL,error_text TEXT NULL,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,KEY ix_of_mission_project(project_id,created_at),CONSTRAINT fk_of_mission_project FOREIGN KEY(project_id) REFERENCES of_projects(id) ON DELETE CASCADE,CONSTRAINT fk_of_mission_owner FOREIGN KEY(owner_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_runs(id CHAR(32) PRIMARY KEY,project_id CHAR(32) NOT NULL,owner_id CHAR(32) NOT NULL,engine_run_id VARCHAR(100) NULL,status VARCHAR(24) NOT NULL,evidence_file_name VARCHAR(255) NOT NULL DEFAULT 'evidence.json',origin VARCHAR(40) NOT NULL DEFAULT 'user-provided',input_json LONGTEXT NOT NULL,report_json LONGTEXT NULL,error_text TEXT NULL,created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,KEY ix_of_run_project(project_id,created_at),CONSTRAINT fk_of_run_project FOREIGN KEY(project_id) REFERENCES of_projects(id) ON DELETE CASCADE,CONSTRAINT fk_of_run_owner FOREIGN KEY(owner_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_audit(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,actor_id CHAR(32) NULL,event VARCHAR(80) NOT NULL,object_type VARCHAR(40) NOT NULL,object_id VARCHAR(80) NOT NULL,details_json LONGTEXT NULL,created_at DATETIME(3) NOT NULL,KEY ix_of_audit_actor(actor_id,created_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_rate_limits(bucket CHAR(64) NOT NULL,window_start BIGINT NOT NULL,hits INT UNSIGNED NOT NULL,PRIMARY KEY(bucket,window_start)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_oauth_states(id CHAR(32) PRIMARY KEY,provider VARCHAR(32) NOT NULL,state_hash CHAR(64) NOT NULL,nonce VARCHAR(128) NOT NULL,code_verifier VARCHAR(128) NOT NULL,return_to VARCHAR(512) NOT NULL,context_json TEXT NULL,created_at DATETIME(3) NOT NULL,expires_at DATETIME(3) NOT NULL,UNIQUE KEY uq_of_oauth_state(state_hash)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci",
        "CREATE TABLE IF NOT EXISTS of_integrations(id CHAR(32) PRIMARY KEY,owner_id CHAR(32) NOT NULL,provider VARCHAR(32) NOT NULL,external_project_id CHAR(32) NOT NULL,external_project_title VARCHAR(200) NOT NULL,label VARCHAR(140) NOT NULL,endpoint VARCHAR(255) NOT NULL,encrypted_token MEDIUMTEXT NOT NULL,token_fingerprint CHAR(16) NOT NULL,scopes_json TEXT NOT NULL,tools_json MEDIUMTEXT NOT NULL,status VARCHAR(24) NOT NULL DEFAULT 'active',created_at DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL,expires_at DATETIME(3) NULL,last_used_at DATETIME(3) NULL,UNIQUE KEY uq_of_integration_project(owner_id,provider,external_project_id),KEY ix_of_integrations_owner(owner_id,status),CONSTRAINT fk_of_integration_owner FOREIGN KEY(owner_id) REFERENCES of_users(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
      ];
      for (const sql of ddl) await p.query(sql);
      try { await p.query("ALTER TABLE of_oauth_states ADD COLUMN context_json TEXT NULL"); }
      catch (error) { if (error.code !== "ER_DUP_FIELDNAME") throw error; }
      await p.query("DELETE FROM of_sessions WHERE expires_at < UTC_TIMESTAMP(3)");
    })().catch(e => { schemaTask = null; throw e; });
  }
  await schemaTask;
  return dbPool();
}
async function q(sql, values = []) { const [rows] = await (await db()).execute(sql, values); return rows; }
async function audit(uid,event,type,object,details={}) {
  await q("INSERT INTO of_audit(actor_id,event,object_type,object_id,details_json,created_at) VALUES(?,?,?,?,?,UTC_TIMESTAMP(3))",[uid||null,event,type,object,JSON.stringify(details)]);
}
function integrationEncryptionKey() {
  if(API_KEY.length<32)throw new E(503,"OncoForge integration encryption is not configured.","service");
  return createHash("sha256").update(API_KEY).digest();
}
function encryptIntegrationToken(token) {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",integrationEncryptionKey(),iv);
  const encrypted=Buffer.concat([cipher.update(String(token),"utf8"),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString("base64url");
}
function decryptIntegrationToken(value) {
  try {
    const raw=Buffer.from(String(value||""),"base64url");
    if(raw.length<29)throw new Error("Encrypted integration token is invalid.");
    const decipher=createDecipheriv("aes-256-gcm",integrationEncryptionKey(),raw.subarray(0,12));
    decipher.setAuthTag(raw.subarray(12,28));
    return Buffer.concat([decipher.update(raw.subarray(28)),decipher.final()]).toString("utf8");
  } catch {
    throw new E(503,"The stored Public Science Hub connection cannot be decrypted. Reconnect the project.","integration");
  }
}
async function pshMcpRequest(token,method,params={}) {
  const response=await fetch("https://publicsciencehub.org/mcp/",{
    method:"POST",
    headers:{
      "Authorization":"Bearer "+String(token),
      "Content-Type":"application/json",
      "Accept":"application/json",
      "MCP-Protocol-Version":"2025-03-26"
    },
    body:JSON.stringify({jsonrpc:"2.0",id:id(),method,params}),
    signal:AbortSignal.timeout(20000)
  });
  let payload={};try{payload=await response.json();}catch{}
  if(!response.ok||payload.error) {
    const message=String(payload.error?.message||payload.error||"Public Science Hub tool request failed.");
    throw new E(response.status===401?401:(response.status===403?403:502),message,"psh_mcp");
  }
  return payload.result||{};
}
async function verifyPshMcpToken(token) {
  if(!/^pshmcp_[a-f0-9]{64}$/.test(String(token||"")))throw new E(401,"Public Science Hub did not return a valid project token.","integration");
  await pshMcpRequest(token,"initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"OncoForge",version:"0.7.0"}});
  const listed=await pshMcpRequest(token,"tools/list");
  const projectResult=await pshMcpRequest(token,"tools/call",{name:"psh_get_project",arguments:{}});
  if(projectResult.isError)throw new E(502,"Public Science Hub could not verify the connected project.","integration");
  const project=projectResult.structuredContent||{};
  const tools=Array.isArray(listed.tools)?listed.tools:[];
  if(!/^[a-f0-9]{32}$/.test(String(project.id||""))||!String(project.title||"").trim()||!tools.length)throw new E(502,"Public Science Hub returned incomplete project connection details.","integration");
  return {project,tools};
}
async function storePshIntegration(ownerId,mcp) {
  if(!mcp||!/^pshmcp_[a-f0-9]{64}$/.test(String(mcp.token||"")))throw new E(401,"Public Science Hub did not return a project-scoped token.","integration");
  const verified=await verifyPshMcpToken(mcp.token);
  const project=verified.project;
  if(String(mcp.project_id||"")!==String(project.id))throw new E(502,"Public Science Hub project identity did not match the authorization response.","integration");
  const scopes=Array.isArray(mcp.scopes)?mcp.scopes.filter(x=>["read","write","publication_propose"].includes(x)):[];
  if(!scopes.includes("read"))throw new E(502,"The Public Science Hub connection has no read permission.","integration");
  const expiresAt=mcp.expires_at?new Date(mcp.expires_at):null;
  if(expiresAt&&!Number.isFinite(expiresAt.getTime()))throw new E(502,"Public Science Hub returned an invalid token expiry.","integration");
  const now=new Date(),encrypted=encryptIntegrationToken(mcp.token),fingerprint=sha(mcp.token).slice(0,16);
  await q(
    "INSERT INTO of_integrations(id,owner_id,provider,external_project_id,external_project_title,label,endpoint,encrypted_token,token_fingerprint,scopes_json,tools_json,status,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?) ON DUPLICATE KEY UPDATE external_project_title=VALUES(external_project_title),label=VALUES(label),endpoint=VALUES(endpoint),encrypted_token=VALUES(encrypted_token),token_fingerprint=VALUES(token_fingerprint),scopes_json=VALUES(scopes_json),tools_json=VALUES(tools_json),status='active',updated_at=VALUES(updated_at),expires_at=VALUES(expires_at)",
    [id(),ownerId,"publicsciencehub",project.id,String(project.title).slice(0,200),"Public Science Hub · "+String(project.title).slice(0,110),"https://publicsciencehub.org/mcp/",encrypted,fingerprint,JSON.stringify(scopes),JSON.stringify(verified.tools),now,now,expiresAt]
  );
  const rows=await q("SELECT id,external_project_id,external_project_title,label,scopes_json,tools_json,created_at,updated_at,expires_at,last_used_at FROM of_integrations WHERE owner_id=? AND provider='publicsciencehub' AND external_project_id=? LIMIT 1",[ownerId,project.id]);
  const saved=rows[0];
  await audit(ownerId,"integration_connected","integration",saved.id,{provider:"publicsciencehub",project_id:project.id,scopes});
  return {
    id:saved.id,
    provider:"publicsciencehub",
    projectId:saved.external_project_id,
    projectTitle:saved.external_project_title,
    label:saved.label,
    scopes:JSON.parse(saved.scopes_json||"[]"),
    tools:JSON.parse(saved.tools_json||"[]"),
    expiresAt:saved.expires_at,
    createdAt:saved.created_at
  };
}

function integrationView(row) {
  let scopes=[],tools=[];
  try{scopes=JSON.parse(row.scopes_json||"[]");}catch{}
  try{tools=JSON.parse(row.tools_json||"[]");}catch{}
  const expiry=row.expires_at?sqlTime(row.expires_at):null;
  const expired=!!row.expires_at&&(!Number.isFinite(expiry)||expiry<=Date.now());
  return {
    id:row.id,
    provider:row.provider,
    projectId:row.external_project_id,
    projectTitle:row.external_project_title,
    label:row.label,
    scopes:Array.isArray(scopes)?scopes:[],
    tools:Array.isArray(tools)?tools:[],
    createdAt:row.created_at,
    updatedAt:row.updated_at,
    expiresAt:row.expires_at,
    lastUsedAt:row.last_used_at,
    status:expired?"expired":row.status,
    expired
  };
}
async function integrationFor(ownerId,integrationId) {
  if(!/^[a-f0-9]{32}$/.test(String(integrationId||"")))throw new E(404,"Connected project not found.","not_found");
  const rows=await q("SELECT id,owner_id,provider,external_project_id,external_project_title,label,encrypted_token,scopes_json,tools_json,status,created_at,updated_at,expires_at,last_used_at FROM of_integrations WHERE id=? AND owner_id=? AND provider='publicsciencehub' LIMIT 1",[integrationId,ownerId]);
  const row=rows[0];
  if(!row||!["active","expired"].includes(row.status))throw new E(404,"Connected project not found.","not_found");
  const expiry=row.expires_at?sqlTime(row.expires_at):null;
  if(row.status==="expired"||(row.expires_at&&(!Number.isFinite(expiry)||expiry<=Date.now()))) {
    await q("UPDATE of_integrations SET status='expired',encrypted_token='',updated_at=UTC_TIMESTAMP(3) WHERE id=? AND owner_id=?",[row.id,ownerId]);
    throw new E(410,"This Public Science Hub connection has expired. Reconnect the project.","integration_expired");
  }
  let scopes=[],tools=[];
  try{scopes=JSON.parse(row.scopes_json||"[]");tools=JSON.parse(row.tools_json||"[]");}catch{}
  if(!Array.isArray(scopes)||!scopes.includes("read")||!Array.isArray(tools))throw new E(503,"The saved Public Science Hub connection metadata is invalid.","integration");
  return {row,scopes,tools,token:decryptIntegrationToken(row.encrypted_token)};
}
async function limit(req,scope,max,seconds) {
  const secret = process.env.SESSION_SECRET || API_KEY;
  const ip = String(req.headers["x-forwarded-for"]||req.socket.remoteAddress||"unknown").split(",")[0].trim();
  const bucket = createHmac("sha256",secret).update(scope+"|"+ip).digest("hex");
  const start = Math.floor(Date.now()/1000/seconds)*seconds;
  await q("INSERT INTO of_rate_limits(bucket,window_start,hits) VALUES(?,?,1) ON DUPLICATE KEY UPDATE hits=hits+1",[bucket,start]);
  const rows = await q("SELECT hits FROM of_rate_limits WHERE bucket=? AND window_start=?",[bucket,start]);
  if (Number(rows[0]?.hits||0)>max) throw new E(429,"Too many attempts. Try again later.","blocked");
}
function cookies(header) {
  const out={};
  for(const part of String(header||"").split(";")){const i=part.indexOf("=");if(i>0)out[part.slice(0,i).trim()]=decodeURIComponent(part.slice(i+1).trim());}
  return out;
}
function setCookie(res,token) { res.setHeader("Set-Cookie",COOKIE+"="+token+"; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=Lax"); }
function clearCookie(res) { res.setHeader("Set-Cookie",COOKIE+"=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax"); }
async function createSession(uid,res) {
  const token=randomBytes(32).toString("hex"),csrf=randomBytes(32).toString("hex"),now=new Date(),expires=new Date(Date.now()+ABSOLUTE_MS);
  await q("INSERT INTO of_sessions(id,user_id,token_hash,csrf_token,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?,?)",[id(),uid,sha(token),csrf,now,now,expires]);
  setCookie(res,token);
  return csrf;
}
async function session(req) {
  const token=cookies(req.headers.cookie)[COOKIE];
  if(!token||!/^[a-f0-9]{64}$/.test(token))return null;
  const rows=await q("SELECT s.id sid,s.user_id,s.csrf_token,s.created_at,s.last_seen_at,s.expires_at,u.email,u.display_name,u.role,u.status,u.created_at user_created_at FROM of_sessions s JOIN of_users u ON u.id=s.user_id WHERE s.token_hash=? LIMIT 1",[sha(token)]);
  const row=rows[0];if(!row||row.status!=="active")return null;
  const now=Date.now(),created=sqlTime(row.created_at),seen=sqlTime(row.last_seen_at),expires=sqlTime(row.expires_at);
  if(expires<=now||now-created>ABSOLUTE_MS||now-seen>IDLE_MS){await q("DELETE FROM of_sessions WHERE id=?",[row.sid]);return null;}
  if(now-seen>300000)await q("UPDATE of_sessions SET last_seen_at=UTC_TIMESTAMP(3) WHERE id=?",[row.sid]);
  return {id:row.sid,csrf:row.csrf_token,user:{id:row.user_id,email:row.email,display_name:row.display_name,role:row.role,created_at:row.user_created_at}};
}
function originCheck(req) {
  const origin=String(req.headers.origin||"");
  if(origin&&origin!==ORIGIN)throw new E(403,"Request origin is not permitted.","origin");
  if(!origin){
    const referer=String(req.headers.referer||"");
    try{if(!referer||new URL(referer).origin!==ORIGIN)throw new Error("bad origin");}
    catch{throw new E(403,"A same-origin request is required.","origin");}
  }
}

async function body(req,max=3145728) {
  const chunks=[];let n=0;
  for await(const c of req){n+=c.length;if(n>max)throw new E(413,"Request body is too large.","invalid");chunks.push(c);}
  const raw=Buffer.concat(chunks).toString("utf8");if(!raw)return {};
  const type=String(req.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
  if(type==="application/json"){try{const v=JSON.parse(raw);if(!v||typeof v!=="object"||Array.isArray(v))throw 0;return v;}catch{throw new E(400,"Request JSON is invalid.","invalid");}}
  if(type==="application/x-www-form-urlencoded")return Object.fromEntries(new URLSearchParams(raw));
  throw new E(415,"Unsupported request content type.","invalid");
}
function send(res,status,data,headers={}) {
  const b=Buffer.from(JSON.stringify(data));
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Content-Length":b.length,"Cache-Control":"no-store, private, max-age=0","X-Content-Type-Options":"nosniff","Referrer-Policy":"strict-origin-when-cross-origin",...headers});
  res.end(b);
}
const PY_BOOT = [
  "import os, sys, io, json, types",
  "sys.path.insert(0, '/app')",
  "wp = types.ModuleType('wsgiref')",
  "wp.__path__ = []",
  "ws = types.ModuleType('wsgiref.simple_server')",
  "ws.make_server = lambda *args, **kwargs: None",
  "sys.modules['wsgiref'] = wp",
  "sys.modules['wsgiref.simple_server'] = ws",
  "os.environ['ONCOFORGE_API_KEY'] = str(onco_key)",
  "os.environ['ONCOFORGE_OUTPUT_DIR'] = str(onco_output)",
  "os.environ['ONCOFORGE_ALLOWED_ORIGINS'] = str(onco_origin)",
  "os.makedirs(os.environ['ONCOFORGE_OUTPUT_DIR'], exist_ok=True)",
  "if onco_qsa_available:",
  "    qsa_module = types.ModuleType('qsa')",
  "    qsa_module.__version__ = '0.3.0'",
  "    qsa_module.__onco_backend__ = 'native-qstate-c-api'",
  "    class _OncoForgeSymmetryState:",
  "        __onco_backend__ = 'native-qstate-c-api'",
  "        def __init__(self, qubits, counts):",
  "            self.qubits = int(qubits)",
  "            self.counts = [int(value) for value in counts]",
  "            self.phase_count = 0",
  "            self.reflection_count = 0",
  "        @classmethod",
  "        def from_counts(cls, qubits, counts):",
  "            return cls(qubits, counts)",
  "        def phase(self, class_index, angle):",
  "            if int(class_index) != 0 or abs(abs(float(angle)) - 3.141592653589793) > 1e-12:",
  "                raise ValueError('OncoForge native QSA bridge supports the marked-class pi phase used by this receipt.')",
  "            self.phase_count += 1",
  "        def reflect(self):",
  "            self.reflection_count += 1",
  "        def class_probability(self, class_index):",
  "            if int(class_index) != 0 or self.phase_count != self.reflection_count:",
  "                raise ValueError('OncoForge native QSA bridge received an unsupported operation sequence.')",
  "            return float(onco_qsa_native(self.qubits, self.counts[0], self.counts[1], self.reflection_count))",
  "    qsa_module.SymmetryState = _OncoForgeSymmetryState",
  "    sys.modules['qsa'] = qsa_module",
  "from oncoforge.web_api import PortalAPI, PortalAPIConfig",
  "_onco = PortalAPI(PortalAPIConfig.from_env())",
  "def _onco_call(request_json):",
  "    r = json.loads(request_json)",
  "    raw = str(r.get('body','')).encode('utf-8')",
  "    env = {'REQUEST_METHOD':str(r.get('method','GET')),'PATH_INFO':str(r.get('path','/')),'QUERY_STRING':str(r.get('query','')),'CONTENT_TYPE':'application/json','CONTENT_LENGTH':str(len(raw)),'HTTP_AUTHORIZATION':'Bearer '+os.environ['ONCOFORGE_API_KEY'],'HTTP_ORIGIN':str(r.get('origin','')),'HTTP_HOST':'onco-engine.rdbiotech.org','SERVER_NAME':'onco-engine.rdbiotech.org','SERVER_PORT':'443','wsgi.version':(1,0),'wsgi.url_scheme':'https','wsgi.input':io.BytesIO(raw),'wsgi.errors':io.StringIO(),'wsgi.multithread':False,'wsgi.multiprocess':False,'wsgi.run_once':False}",
  "    captured = {}",
  "    def start_response(status, headers, exc_info=None):",
  "        captured['status'] = status",
  "        captured['headers'] = headers",
  "    raw_response = b''.join(_onco(env, start_response))",
  "    return json.dumps({'status':int(str(captured.get('status','500')).split(' ',1)[0]),'body':raw_response.decode('utf-8')})"
].join("\n");
async function initPython() {
  if(!pyTask){
    pyTask=(async()=>{
      if(API_KEY.length<32)throw new E(503,"OncoForge engine key is not configured.","service");
      const py=await loadPyodide({stdin:()=>null,stdout:message=>console.log('Pyodide:',message),stderr:message=>console.error('Pyodide:',message)});py.FS.mkdirTree("/app");
      async function copyTree(src,dst){
        const entries=await fs.readdir(src,{withFileTypes:true});
        for(const e of entries){
          if(e.name==="__pycache__"||e.name.endsWith(".pyc"))continue;
          const a=path.join(src,e.name),b=dst+"/"+e.name;
          if(e.isDirectory()){py.FS.mkdirTree(b);await copyTree(a,b);}
          else if(e.isFile()){py.FS.mkdirTree(path.posix.dirname(b));py.FS.writeFile(b,new Uint8Array(await fs.readFile(a)));}
        }
      }
      await copyTree(path.join(ROOT,"oncoforge"),"/app/oncoforge");
      py.globals.set("onco_key",API_KEY);
      py.globals.set("onco_output",process.env.ONCOFORGE_OUTPUT_DIR||"/tmp/oncoforge-output");
      py.globals.set("onco_origin",ORIGIN);
      let qsaAvailable=false;
      try { await prepareQsaBinary(); qsaAvailable=true; }
      catch(error) { console.error("OncoForge QSA native bridge unavailable:",error?.stack||String(error)); }
      py.globals.set("onco_qsa_available",qsaAvailable);
      py.globals.set("onco_qsa_native",runNativeQsa);
      console.log("OncoForge QSA native bridge:",qsaAvailable?"available":"not installed; classical fallback active");
      await py.runPythonAsync(PY_BOOT);
      if(qsaAvailable){
        try{
          const result=await py.runPythonAsync([
            "from oncoforge.core.onco_qsa import run_logic_gate_qsa",
            "_onco_qsa_test = run_logic_gate_qsa(",
            "    problem_id='hostinger-qsa-self-test',",
            "    problem_hash='hostinger-qsa-self-test-v1',",
            "    candidate_ids=['candidate-0','candidate-1','candidate-2','candidate-3'],",
            "    marked_candidate_ids=['candidate-0'],",
            "    classical_elapsed_ms=0.0,",
            "    max_logical_states=16,",
            "    execute=True,",
            ")",
            "_onco_qsa_test.get('status','missing')"
          ].join("\n"));
          qsaReceiptTest=String(result);
          if(qsaReceiptTest==="executed_exact")console.log("OncoForge QSA receipt self-test:",qsaReceiptTest);
          else console.error("OncoForge QSA receipt self-test returned:",qsaReceiptTest);
        }catch(error){
          qsaReceiptTest="failed";
          console.error("OncoForge QSA receipt self-test failed:",error?.stack||String(error));
        }
      }else{
        qsaReceiptTest="native_unavailable";
      }
      return py;
    })().catch(e=>{pyTask=null;console.error("Pyodide initialization failed:",e);throw e;});
  }
  return pyTask;
}
async function engine(method,route,payload={},queryString="") {
  const task=pyQueue.then(async()=>{
    const py=await initPython();
    py.globals.set("onco_request",JSON.stringify({method,path:PREFIX+route,query:queryString,body:Object.keys(payload).length?JSON.stringify(payload):"",origin:ORIGIN}));
    return JSON.parse(await py.runPythonAsync("_onco_call(onco_request)"));
  });
  pyQueue=task.catch(()=>undefined);
  return task;
}
function enginePayload(result) { let data={};try{data=JSON.parse(result.body||"{}");}catch{}return {status:result.status,data}; }
function email(value) {
  const v=String(value||"").trim().toLowerCase();
  if(v.length<5||v.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))throw new E(422,"Enter a valid email address.","invalid");
  return v;
}
async function hashPassword(value) {
  const salt=randomBytes(16),derived=await scrypt(value,salt,64,{N:16384,r:8,p:1,maxmem:64*1024*1024});
  return "scrypt$16384$8$1$"+salt.toString("base64")+"$"+Buffer.from(derived).toString("base64");
}
async function checkPassword(value,stored) {
  const p=String(stored||"").split("$");if(p.length!==6||p[0]!=="scrypt"||p[1]!=="16384"||p[2]!=="8"||p[3]!=="1")return false;
  const salt=Buffer.from(p[4],"base64"),expected=Buffer.from(p[5],"base64");if(salt.length!==16||expected.length!==64)return false;
  const actual=Buffer.from(await scrypt(value,salt,64,{N:16384,r:8,p:1,maxmem:64*1024*1024}));
  return timingSafeEqual(actual,expected);
}
async function projectFor(uid,pid) {
  if(!/^[a-f0-9]{32}$/.test(String(pid||"")))throw new E(404,"Project not found.","not_found");
  const rows=await q("SELECT id,owner_id,name,description,profile_id,created_at,updated_at FROM of_projects WHERE id=? AND owner_id=? LIMIT 1",[pid,uid]);
  if(!rows[0])throw new E(404,"Project not found.","not_found");
  return rows[0];
}
const projectView=p=>({id:p.id,name:p.name,description:p.description||"",profileId:p.profile_id,createdAt:p.created_at,updatedAt:p.updated_at});
async function dashboard(user,selected) {
  const [projects,reports,events]=await Promise.all([
    q("SELECT id,name,description,profile_id,created_at,updated_at FROM of_projects WHERE owner_id=? ORDER BY updated_at DESC LIMIT 50",[user.id]),
    q("SELECT id,title,status,created_at FROM of_missions WHERE owner_id=? ORDER BY created_at DESC LIMIT 30",[user.id]),
    q("SELECT id,event,details_json,created_at FROM of_audit WHERE actor_id=? ORDER BY id DESC LIMIT 30",[user.id])
  ]);
  const chosen=projects.some(p=>p.id===selected)?selected:(projects[0]?.id||null);
  return {projects:projects.map(projectView),reports:reports.map(r=>({id:r.id,title:r.title,createdAt:r.created_at,status:r.status})),audit:events.map(e=>{let d={};try{d=JSON.parse(e.details_json||"{}");}catch{}return{id:String(e.id),eventType:e.event,summary:e.event.replaceAll("."," ")+(d.name?": "+d.name:""),createdAt:e.created_at};}),defaultProjectId:chosen,initialProfileId:"generic_p53_loss_carcinoma"};
}
async function api(req,res,url,route) {
  const method=req.method.toUpperCase(),r=route.replace(/\/+$/,"")||"/";
  if(method==="OPTIONS"){res.writeHead(204,{"Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Methods":"GET, POST, DELETE, OPTIONS","Access-Control-Allow-Headers":"Content-Type, Authorization","Vary":"Origin","Content-Length":"0"});return res.end();}
  if(["POST","PUT","PATCH","DELETE"].includes(method))originCheck(req);
  if(method==="GET"&&r==="/health"){
    await db();
    const e=enginePayload(await engine("GET","/health"));
    let qsaNativeAvailable=false,qsaNativeTest="not_available";
    try{await prepareQsaBinary();qsaNativeAvailable=true;}catch(error){console.error("OncoForge QSA native bridge preparation failed:",error?.stack||String(error));}
    if(qsaNativeAvailable){
      try{
        const nativeProbability=runNativeQsa(2,1,3,1);
        qsaNativeTest=Math.abs(nativeProbability-1)<=1e-12?"pass":"fail";
        if(qsaNativeTest!=="pass")console.error("OncoForge QSA native self-test returned unexpected probability:",nativeProbability);
      }catch(error){
        qsaNativeTest="fail";
        console.error("OncoForge QSA native self-test failed:",error?.stack||String(error));
      }
    }
    return send(res,200,{ok:true,service:"oncoforge-api",api_version:"0.7.0",database:"ready",engine_status:e.status<400?"online":"offline",qsa_native_available:qsaNativeAvailable,qsa_native_test:qsaNativeTest,qsa_receipt_test:qsaReceiptTest,engine:e.data});
  }
  if(method==="GET"&&r==="/profiles"){const e=enginePayload(await engine("GET","/profiles"));return send(res,e.status,e.data);}
  if(method==="GET"&&r==="/auth/sso/start"){
    await limit(req,"sso_start",30,3600);
    await q("DELETE FROM of_oauth_states WHERE expires_at<UTC_TIMESTAMP(3)");
    const mode=url.searchParams.get("mode")==="connect"?"connect":"login";
    const returnTo=mode==="connect"?"/integrations/":safeReturn(url.searchParams.get("return_to")||"/workspace/");
    const state=randomBytes(32).toString("hex");
    const verifier=randomBytes(32).toString("base64url");
    const challenge=createHash("sha256").update(verifier).digest("base64url");
    const nonce=randomBytes(24).toString("base64url");
    const created=new Date(),expires=new Date(Date.now()+5*60*1000);
    const contextJson=JSON.stringify({mode});
    await q("INSERT INTO of_oauth_states(id,provider,state_hash,nonce,code_verifier,return_to,context_json,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)",[id(),"publicsciencehub",sha(state),nonce,verifier,returnTo,contextJson,created,expires]);
    const authorize=new URL(PSH_AUTH_URL);
    authorize.searchParams.set("action","authorize");
    authorize.searchParams.set("client_id",PSH_CLIENT_ID);
    authorize.searchParams.set("redirect_uri",PSH_REDIRECT_URI);
    authorize.searchParams.set("state",state);
    authorize.searchParams.set("code_challenge",challenge);
    authorize.searchParams.set("code_challenge_method","S256");
    if(mode==="connect")authorize.searchParams.set("mcp","1");
    return send(res,200,{authorization_url:authorize.toString(),mode});
  }
  if(method==="GET"&&r==="/auth/sso/callback"){
    const code=String(url.searchParams.get("code")||""),state=String(url.searchParams.get("state")||"");
    if(!/^[a-f0-9]{64}$/.test(code)||!/^[a-f0-9]{64}$/.test(state))throw new E(400,"Public Science Hub authorization response is invalid.","sso");
    const states=await q("SELECT id,code_verifier,return_to,context_json FROM of_oauth_states WHERE provider=? AND state_hash=? AND expires_at>UTC_TIMESTAMP(3) LIMIT 1",["publicsciencehub",sha(state)]);
    const saved=states[0];
    if(!saved)throw new E(401,"Public Science Hub sign-in expired. Start again.","sso");
    await q("DELETE FROM of_oauth_states WHERE id=?",[saved.id]);
    let stateContext={};try{stateContext=JSON.parse(saved.context_json||"{}");}catch{}
    const mode=stateContext.mode==="connect"?"connect":"login";
    const response=await fetch(PSH_TOKEN_URL,{
      method:"POST",
      headers:{"Content-Type":"application/json","Accept":"application/json"},
      body:JSON.stringify({client_id:PSH_CLIENT_ID,code,redirect_uri:PSH_REDIRECT_URI,code_verifier:saved.code_verifier}),
      signal:AbortSignal.timeout(15000)
    });
    let claims={};try{claims=await response.json();}catch{}
    if(!response.ok||claims.iss!=="https://publicsciencehub.org"||claims.aud!==PSH_CLIENT_ID||!/^[a-f0-9]{32}$/.test(String(claims.sub||""))||!/^[a-z0-9][a-z0-9_-]{2,29}$/i.test(String(claims.handle||""))){
      throw new E(401,String(claims.error||"Public Science Hub could not verify this sign-in."),"sso");
    }
    if(mode==="connect"&&!claims.mcp)throw new E(502,"Public Science Hub did not return the approved project connection.","integration");
    const currentSession=await session(req);
    const connection=await (await db()).getConnection();
    let userId=null;
    try{
      await connection.beginTransaction();
      const [linkedRows]=await connection.execute("SELECT u.id,u.status FROM of_identities i JOIN of_users u ON u.id=i.user_id WHERE i.provider=? AND i.subject=? LIMIT 1 FOR UPDATE",["publicsciencehub",claims.sub]);
      const linked=linkedRows[0];
      if(linked&&linked.status!=="active")throw new E(403,"This OncoForge identity is disabled.","sso");
      if(linked&&currentSession&&linked.id!==currentSession.user.id)throw new E(409,"This Public Science Hub identity is already linked to a different OncoForge account. Sign in to the account that owns it before connecting.","identity_conflict");
      if(linked){
        userId=linked.id;
      }else if(currentSession){
        userId=currentSession.user.id;
        await connection.execute("INSERT INTO of_identities(id,user_id,provider,subject,email,created_at) VALUES(?,?,?,?,?,?)",[id(),userId,"publicsciencehub",claims.sub,null,new Date()]);
        await connection.execute("INSERT INTO of_audit(actor_id,event,object_type,object_id,details_json,created_at) VALUES(?,?,?,?,?,?)",[userId,"account_linked","identity",claims.sub,JSON.stringify({provider:"publicsciencehub",handle:claims.handle,linked_to_existing_account:true}),new Date()]);
      }else{
        userId=id();
        const createdAt=new Date(),generatedPassword=randomBytes(48).toString("hex");
        const passwordHash=await hashPassword(generatedPassword);
        const syntheticEmail="psh-"+claims.sub+"@identity.invalid";
        await connection.execute("INSERT INTO of_users(id,email,display_name,password_hash,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",[userId,syntheticEmail,String(claims.handle).slice(0,80),passwordHash,"researcher","active",createdAt,createdAt]);
        await connection.execute("INSERT INTO of_identities(id,user_id,provider,subject,email,created_at) VALUES(?,?,?,?,?,?)",[id(),userId,"publicsciencehub",claims.sub,null,createdAt]);
        await connection.execute("INSERT INTO of_audit(actor_id,event,object_type,object_id,details_json,created_at) VALUES(?,?,?,?,?,?)",[userId,"account_linked","identity",claims.sub,JSON.stringify({provider:"publicsciencehub",handle:claims.handle}),createdAt]);
      }
      await connection.commit();
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
    await q("UPDATE of_users SET display_name=?,last_login_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3) WHERE id=?",[String(claims.handle).slice(0,80),userId]);
    await audit(userId,"account_login","user",userId,{provider:"publicsciencehub",subject:claims.sub,mode});
    let integration=null;
    if(mode==="connect")integration=await storePshIntegration(userId,claims.mcp);
    if(!currentSession)await createSession(userId,res);
    return send(res,200,{ok:true,redirectTo:safeReturn(saved.return_to),provider:"publicsciencehub",user:{id:userId,display_name:claims.handle},integration});
  }
  if(method==="GET"&&r==="/auth/session"){const s=await session(req);return send(res,200,{user:s?.user||null,csrfToken:s?.csrf||null});}
  if(method==="POST"&&(r==="/auth/signup"||r==="/auth/login")){
    const signup=r==="/auth/signup";await limit(req,signup?"signup":"login",signup?8:20,signup?3600:900);
    const b=await body(req,16384),addr=email(b.email),password=String(b.password||"");
    if(signup){
      const name=String(b.display_name||"").trim();
      if(name.length<2||name.length>80)throw new E(422,"Enter a display name between 2 and 80 characters.","invalid");
      if(password.length<12||password.length>128||!/[A-Z]/.test(password)||!/[a-z]/.test(password)||!/[0-9]/.test(password))throw new E(422,"Use at least 12 characters with uppercase, lowercase, and a number.","invalid");
      if(password!==String(b.password_confirmation||""))throw new E(422,"The passphrases do not match.","invalid");
      if((await q("SELECT id FROM of_users WHERE email=? LIMIT 1",[addr])).length)return send(res,409,{ok:false,error:"exists"});
      const uid=id(),hashed=await hashPassword(password),now=new Date(),d=await db(),conn=await d.getConnection();
      try{await conn.beginTransaction();await conn.execute("INSERT INTO of_users(id,email,display_name,password_hash,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",[uid,addr,name,hashed,"researcher","active",now,now]);await conn.execute("INSERT INTO of_identities(id,user_id,provider,subject,email,created_at) VALUES(?,?,?,?,?,?)",[id(),uid,"local",addr,addr,now]);await conn.execute("INSERT INTO of_audit(actor_id,event,object_type,object_id,details_json,created_at) VALUES(?,?,?,?,?,?)",[uid,"account_created","user",uid,JSON.stringify({provider:"local"}),now]);await conn.commit();}catch(e){await conn.rollback();if(e.code==="ER_DUP_ENTRY")return send(res,409,{ok:false,error:"exists"});throw e;}finally{conn.release();}
      await createSession(uid,res);return send(res,201,{ok:true,redirectTo:safeReturn(b.return_to)});
    }
    const rows=await q("SELECT id,password_hash,status FROM of_users WHERE email=? LIMIT 1",[addr]),u=rows[0];
    if(!u||u.status!=="active"||!(await checkPassword(password,u.password_hash)))return send(res,401,{ok:false,error:"invalid"});
    await q("UPDATE of_users SET last_login_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3) WHERE id=?",[u.id]);await audit(u.id,"account_login","user",u.id,{provider:"local"});await createSession(u.id,res);
    return send(res,200,{ok:true,redirectTo:safeReturn(b.return_to)});
  }
  if(method==="POST"&&r==="/auth/logout"){const s=await session(req);if(s){await q("DELETE FROM of_sessions WHERE id=?",[s.id]);await audit(s.user.id,"account_logout","user",s.user.id);}clearCookie(res);return send(res,200,{ok:true,redirectTo:"/login/"});}
  const s=await session(req);if(!s)throw new E(401,"Sign in to open your private OncoForge workspace.","auth");const user=s.user;
  if(method==="GET"&&r==="/integrations"){
    const rows=await q("SELECT id,provider,external_project_id,external_project_title,label,scopes_json,tools_json,status,created_at,updated_at,expires_at,last_used_at FROM of_integrations WHERE owner_id=? AND provider='publicsciencehub' AND status IN ('active','expired') ORDER BY updated_at DESC LIMIT 50",[user.id]);
    return send(res,200,{integrations:rows.map(integrationView)});
  }
  const toolCall=r.match(/^\\/integrations\\/([a-f0-9]{32})\\/tools\\/call$/);
  if(method==="POST"&&toolCall){
    await limit(req,"integration_tool_call",180,3600);
    const b=await body(req,1048576),name=String(b.name||""),args=b.arguments===undefined?{}:b.arguments;
    if(!/^psh_[a-z0-9_]{2,80}$/.test(name)||!args||typeof args!=="object"||Array.isArray(args))throw new E(422,"A valid Public Science Hub tool name and arguments object are required.","invalid");
    const integration=await integrationFor(user.id,toolCall[1]);
    const tool=integration.tools.find(item=>item&&item.name===name);
    if(!tool)throw new E(403,"This tool is not available to the connected project.","integration_scope");
    if(tool.annotations?.destructiveHint===true)throw new E(403,"Destructive tools are not available through this integration.","integration_scope");
    if(["psh_create_record","psh_revise_record","psh_link_evidence"].includes(name)&&!integration.scopes.includes("write"))throw new E(403,"This connection was not granted write permission.","integration_scope");
    if(name==="psh_propose_publication"&&!integration.scopes.includes("publication_propose"))throw new E(403,"This connection was not granted publication-proposal permission.","integration_scope");
    const result=await pshMcpRequest(integration.token,"tools/call",{name,arguments:args});
    if(result.isError){
      const message=String(result.content?.find(x=>x.type==="text")?.text||"Public Science Hub could not complete this tool call.");
      await audit(user.id,"integration_tool_failed","integration",integration.row.id,{project_id:integration.row.external_project_id,tool:name});
      return send(res,422,{ok:false,error:message,result:{name,content:result.content||[]}});
    }
    await q("UPDATE of_integrations SET last_used_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3) WHERE id=? AND owner_id=?",[integration.row.id,user.id]);
    await audit(user.id,"integration_tool_called","integration",integration.row.id,{project_id:integration.row.external_project_id,tool:name});
    return send(res,200,{ok:true,result:{name,structuredContent:result.structuredContent??null,content:result.content||[]}});
  }
  const disconnect=r.match(/^\\/integrations\\/([a-f0-9]{32})$/);
  if(method==="DELETE"&&disconnect){
    await limit(req,"integration_disconnect",30,3600);
    const rows=await q("SELECT id,external_project_id FROM of_integrations WHERE id=? AND owner_id=? AND provider='publicsciencehub' AND status IN ('active','expired') LIMIT 1",[disconnect[1],user.id]);
    if(!rows[0])throw new E(404,"Connected project not found.","not_found");
    await q("UPDATE of_integrations SET status='disconnected',encrypted_token='',updated_at=UTC_TIMESTAMP(3) WHERE id=? AND owner_id=?",[rows[0].id,user.id]);
    await audit(user.id,"integration_disconnected","integration",rows[0].id,{project_id:rows[0].external_project_id,local_only:true});
    return send(res,200,{ok:true,tokenRevocation:"local_only",message:"OncoForge has removed its stored access. Revoke the token in Public Science Hub to invalidate it immediately; otherwise it remains valid until expiry."});
  }
  if(method==="GET"&&r==="/portal/initial-data")return send(res,200,await dashboard(user,url.searchParams.get("project_id")));
  if(method==="GET"&&r==="/portal/projects"){const rows=await q("SELECT id,name,description,profile_id,created_at,updated_at FROM of_projects WHERE owner_id=? ORDER BY updated_at DESC LIMIT 100",[user.id]);return send(res,200,{projects:rows.map(projectView)});}
  if(method==="POST"&&r==="/portal/projects"){
    const b=await body(req,16384),name=String(b.name||"").trim(),description=String(b.description||"").trim(),profileId=String(b.profileId||"").trim();
    if(name.length<3||name.length>140||description.length>2000)throw new E(422,"Project name or description is invalid.","invalid");
    const profiles=enginePayload(await engine("GET","/profiles"));if(!profiles.data.profiles?.some(p=>p.id===profileId))throw new E(422,"Choose a supported OncoForge profile.","invalid");
    const pid=id(),now=new Date();await q("INSERT INTO of_projects(id,owner_id,name,description,profile_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",[pid,user.id,name,description,profileId,now,now]);await audit(user.id,"project_created","project",pid,{name,profile_id:profileId});
    return send(res,201,{project:{id:pid,name,description,profileId,createdAt:now.toISOString(),updatedAt:now.toISOString()}});
  }
  if(method==="GET"&&r.startsWith("/portal/projects/")){
    const project=await projectFor(user.id,r.split("/").pop()),runs=await q("SELECT id,status,evidence_file_name,origin,created_at,report_json,error_text FROM of_runs WHERE project_id=? AND owner_id=? ORDER BY created_at DESC LIMIT 100",[project.id,user.id]);
    return send(res,200,{project:projectView(project),runs:runs.map(x=>({id:x.id,status:x.status,evidenceFileName:x.evidence_file_name,origin:x.origin,createdAt:x.created_at,report:x.report_json?JSON.parse(x.report_json):{},error:x.error_text}))});
  }
  if(method==="POST"&&r==="/portal/missions"){
    const b=await body(req,65536),project=await projectFor(user.id,b.project_id||b.projectId),input={...b};delete input.project_id;delete input.projectId;
    const result=enginePayload(await engine("POST","/portal/missions",input));if(result.status>=400||!result.data.mission_id)return send(res,result.status,result.data);
    const mid=String(result.data.mission_id);if(!/^[a-f0-9]{32}$/.test(mid))throw new E(502,"The computation engine returned an invalid mission identifier.","engine");
    const created=new Date().toISOString(),title=String(result.data.profile?.display_name||project.name)+" mission";
    result.data.website_record={report_id:mid,created_at:created,routes:{experiment:"/lab/oncoforge/portal/experiments/"+mid,qsa:"/lab/oncoforge/portal/qsa/"+mid,report:"/lab/oncoforge/portal/reports/"+mid,report_json:"/lab/oncoforge/api/portal/reports/"+mid}};
    await q("INSERT INTO of_missions(id,project_id,owner_id,engine_mission_id,status,title,input_json,report_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",[mid,project.id,user.id,mid,"completed",title,JSON.stringify(input),JSON.stringify(result.data)]);
    await audit(user.id,"mission_completed","mission",mid,{project_id:project.id});return send(res,201,result.data);
  }
  if(method==="GET"&&r.startsWith("/portal/missions/")){
    const mid=r.split("/").pop(),rows=await q("SELECT id,project_id,status,title,report_json,created_at,error_text FROM of_missions WHERE id=? AND owner_id=? LIMIT 1",[mid,user.id]);if(!rows[0])throw new E(404,"Mission not found.","not_found");
    const x=rows[0];return send(res,200,{mission:{id:x.id,projectId:x.project_id,status:x.status,title:x.title,createdAt:x.created_at,report:x.report_json?JSON.parse(x.report_json):{},error:x.error_text}});
  }
  if(method==="GET"&&r.startsWith("/portal/reports/")){
    const rid=r.split("/").pop(),rows=await q("SELECT id,project_id,title,status,report_json,created_at FROM of_missions WHERE id=? AND owner_id=? LIMIT 1",[rid,user.id]);if(!rows[0])throw new E(404,"Report not found.","not_found");
    const x=rows[0],data={id:x.id,projectId:x.project_id,title:x.title,status:x.status,createdAt:x.created_at,report:x.report_json?JSON.parse(x.report_json):{}};
    if(url.searchParams.get("download")==="1"){const b=Buffer.from(JSON.stringify(data,null,2));res.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Content-Disposition":'attachment; filename="oncoforge-report-'+rid+'.json"',"Cache-Control":"no-store","Content-Length":b.length});return res.end(b);}
    return send(res,200,data);
  }
  if(method==="POST"&&r==="/target-forge/runs"){
    const b=await body(req,3*1024*1024),project=await projectFor(user.id,url.searchParams.get("project_id")||b.project_id),evidence=b.evidence,config=b.config&&typeof b.config==="object"&&!Array.isArray(b.config)?b.config:{};
    if(!evidence||typeof evidence!=="object"||Array.isArray(evidence))throw new E(422,"Evidence must be a JSON object.","invalid");
    const run=id(),fileName=path.basename(String(url.searchParams.get("file_name")||"evidence.json")).slice(0,255),origin=String(url.searchParams.get("origin")||"user-provided").slice(0,40),input={evidence,config};
    await q("INSERT INTO of_runs(id,project_id,owner_id,status,evidence_file_name,origin,input_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",[run,project.id,user.id,"running",fileName,origin,JSON.stringify(input)]);
    const result=enginePayload(await engine("POST","/target-forge/runs",input));
    if(result.status>=400||!result.data.report){const error=String(result.data.error||"Target Forge did not complete this run.");await q("UPDATE of_runs SET status='failed',error_text=?,updated_at=UTC_TIMESTAMP(3) WHERE id=?",[error,run]);await audit(user.id,"target_forge_failed","run",run,{project_id:project.id,error});return send(res,result.status>=400?result.status:502,{ok:false,website_run_id:run,run_id:run,error,details:result.data.details||[]});}
    await q("UPDATE of_runs SET engine_run_id=?,status='complete',report_json=?,updated_at=UTC_TIMESTAMP(3) WHERE id=?",[String(result.data.run_id||""),JSON.stringify(result.data.report),run]);await audit(user.id,"target_forge_completed","run",run,{project_id:project.id,engine_run_id:result.data.run_id});
    return send(res,201,{ok:true,website_run_id:run,run_id:run,status:"complete",report:result.data.report});
  }
  if(r.startsWith("/target-forge/runs/")){
    const rid=r.split("/").pop();if(!/^[a-f0-9]{32}$/.test(rid))throw new E(404,"Run not found.","not_found");
    if(method==="GET"){const rows=await q("SELECT id,project_id,status,evidence_file_name,origin,report_json,error_text,created_at FROM of_runs WHERE id=? AND owner_id=? LIMIT 1",[rid,user.id]);if(!rows[0])throw new E(404,"Run not found.","not_found");const x=rows[0];return send(res,200,{run:{id:x.id,project_id:x.project_id,status:x.status,evidenceFileName:x.evidence_file_name,origin:x.origin,report:x.report_json?JSON.parse(x.report_json):{},error:x.error_text,createdAt:x.created_at}});}
    if(method==="DELETE"){const rows=await q("SELECT project_id FROM of_runs WHERE id=? AND owner_id=? LIMIT 1",[rid,user.id]);if(!rows[0])throw new E(404,"Run not found.","not_found");await q("DELETE FROM of_runs WHERE id=? AND owner_id=?",[rid,user.id]);await audit(user.id,"target_forge_deleted","run",rid,{project_id:rows[0].project_id});return send(res,200,{ok:true});}
  }
  throw new E(404,"Unknown OncoForge API route.","not_found");
}
const server=http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url||"/","https://onco-engine.rdbiotech.org"),p=url.pathname;
    if(p==="/healthz")return send(res,200,{ok:true,service:"oncoforge-api-compute",runtime:"node-pyodide"});
    if(!p.startsWith(PREFIX))return send(res,404,{ok:false,error:"Not found."});
    return await api(req,res,url,p.slice(PREFIX.length)||"/");
  }catch(e){
    if(res.headersSent)return res.end();
    const status=e instanceof E?e.status:503,message=e instanceof E?e.message:"OncoForge could not complete this request.",code=e instanceof E?e.code:"service";
    if(status>=500)console.error("OncoForge backend error:",e);
    return send(res,status,{ok:false,error:message,code});
  }
});
server.listen(PORT,"0.0.0.0",()=>console.log("OncoForge API and Python computation service listening on port "+PORT));
process.on("unhandledRejection",e=>console.error("Unhandled rejection:",e));
process.on("uncaughtException",e=>console.error("Uncaught exception:",e));
