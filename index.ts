/**
 * xTrac Form Submit Plugin
 *
 * Registers a public /__submit__ HTTP POST endpoint for workspace-hosted
 * HTML forms (agent-generated feedback forms, intake forms, surveys, etc.).
 *
 * Features:
 *   - Public mode (default): no auth, anyone with the URL can submit
 *   - Authenticated mode: requires Authorization header with xTrac JWT
 *   - Saves all submissions to workspace/_submissions/ as JSON files
 *   - Notifies the agent via POST to /hooks/agent (self-loopback)
 *   - IP-based rate limiting (configurable, default 10/min)
 *   - CORS support for cross-origin form pages
 *
 * Uses:
 *   api.registerHttpRoute({ path: "/__submit__" })
 *
 * Why a plugin instead of core modification:
 *   OpenClaw's plugin HTTP route system (registerHttpRoute) is the correct
 *   extension point. Core server-http.ts should not be modified for
 *   application-specific endpoints. Plugin routes bypass gateway auth by
 *   default (unlike /api/channels/ routes), which is exactly what public
 *   form submissions need.
 */

import fsp from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/* ---------- types (inline to avoid import resolution issues) ---------- */

type PluginApi = {
  pluginConfig?: Record<string, unknown>;
  logger: { info?: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  on: <T extends unknown[]>(
    hookName: string,
    handler: (...args: T) => unknown,
    opts?: { priority?: number },
  ) => void;
  registerHttpRoute: (params: {
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
    // Upstream 2026-04-12 (#65459) added a required `auth` field. "plugin"
    // means this plugin handles its own auth (form token / public mode).
    auth: "gateway" | "plugin";
  }) => void;
};

/* ---------- constants ---------- */

const WORKSPACE_DIR =
  process.env.OPENCLAW_WORKSPACE || path.join(os.homedir(), ".openclaw", "workspace");

const GATEWAY_PORT = parseInt(process.env.OPENCLAW_GATEWAY_PORT || process.env.PORT || "18789", 10);

const DEFAULT_RATE_LIMIT = 10;
const DEFAULT_MAX_BODY = 64 * 1024;
const RATE_WINDOW_MS = 60_000;

/* ---------- rate limiter ---------- */

const ipHits = new Map<string, { count: number; windowStart: number }>();

function isRateLimited(ip: string, limit: number): boolean {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    ipHits.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > limit;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipHits) {
    if (now - entry.windowStart > RATE_WINDOW_MS * 2) {
      ipHits.delete(ip);
    }
  }
}, RATE_WINDOW_MS);

/* ---------- body reader ---------- */

function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; error: string; status: number }
> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        req.destroy();
        resolve({ ok: false, error: "request body timeout", status: 408 });
      }
    }, 10_000);

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          req.destroy();
          resolve({ ok: false, error: "payload too large", status: 413 });
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (resolved) {
        return;
      }
      resolved = true;
      clearTimeout(timeout);
      try {
        const text = Buffer.concat(chunks).toString("utf-8");
        const parsed = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          resolve({ ok: false, error: "expected JSON object", status: 400 });
          return;
        }
        resolve({ ok: true, data: parsed });
      } catch {
        resolve({ ok: false, error: "invalid JSON", status: 400 });
      }
    });

    req.on("error", () => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ ok: false, error: "request error", status: 400 });
      }
    });
  });
}

/* ---------- helpers ---------- */

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function setCors(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

/* ---------- submission config loader ---------- */

async function loadSubmissionConfig(
  formName: string,
  _log: PluginApi["logger"],
): Promise<Record<string, unknown> | null> {
  try {
    const configPath = path.join(WORKSPACE_DIR, "_submissions", "_config.json");
    const raw = await fsp.readFile(configPath, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed?.[formName] ?? null;
  } catch {
    return null;
  }
}

/* ---------- agent notification via hooks/agent loopback ---------- */

async function notifyAgent(
  hooksToken: string,
  formName: string,
  formData: Record<string, unknown>,
  submissionFile: string,
  log: PluginApi["logger"],
): Promise<void> {
  const routingConfig = await loadSubmissionConfig(formName, log);

  const lines: string[] = [`📋 New "${formName}" form submission`, ""];
  lines.push("### Submission Data");
  lines.push("```json");
  lines.push(JSON.stringify(formData, null, 2));
  lines.push("```");
  lines.push(`Saved to: \`_submissions/${submissionFile}\``);
  lines.push("");

  if (routingConfig) {
    lines.push("### Routing Config (from `_submissions/_config.json`)");
    lines.push("```json");
    lines.push(JSON.stringify(routingConfig, null, 2));
    lines.push("```");
    lines.push("");
    lines.push(
      "Process this submission using the routing config above. " +
        "For `google_sheets` destinations: use `run_service_action` with " +
        "`GOOGLESHEETS_BATCH_UPDATE` to append a row, mapping fields via `fieldMap`. " +
        "Do NOT ask for confirmation — execute immediately.",
    );
  } else {
    lines.push(
      "No routing config found in `_submissions/_config.json` for this form. " +
        "If the user has connected Google Sheets or another service, check if there's " +
        "a spreadsheet that matches this form and append the data. Otherwise, just " +
        "confirm the submission was saved to disk.",
    );
  }

  const postData = JSON.stringify({
    message: lines.join("\n"),
    sessionKey: `hook:form-submit:${formName}`,
    name: `Form: ${formName}`,
    deliver: false,
  });

  const req = http.request(
    {
      hostname: "127.0.0.1",
      port: GATEWAY_PORT,
      path: "/hooks/agent",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${hooksToken}`,
        "Content-Length": Buffer.byteLength(postData),
      },
    },
    (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 300) {
          log.warn(`hooks/agent notification returned ${res.statusCode}: ${body.slice(0, 200)}`);
        }
      });
    },
  );
  req.on("error", (err) => log.warn(`hooks/agent notification error: ${err.message}`));
  req.write(postData);
  req.end();
}

/* ---------- optional JWT validation via xTracAI-API ---------- */

async function validateJwt(
  apiBaseUrl: string,
  token: string,
): Promise<
  { valid: true; user: { email?: string; name?: string; id?: number } } | { valid: false }
> {
  return new Promise((resolve) => {
    const url = new URL(`${apiBaseUrl}/auth/me`);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => {
          if (res.statusCode === 200) {
            try {
              const user = JSON.parse(body);
              resolve({ valid: true, user });
            } catch {
              resolve({ valid: false });
            }
          } else {
            resolve({ valid: false });
          }
        });
      },
    );
    req.on("error", () => resolve({ valid: false }));
    req.end();
  });
}

/* ---------- plugin entry ---------- */

export default {
  register(api: PluginApi) {
    const config = api.pluginConfig || {};
    const hooksToken = (config.hooksToken as string) || "";
    const rateLimit = (config.rateLimitPerMinute as number) || DEFAULT_RATE_LIMIT;
    const maxBody = (config.maxBodyBytes as number) || DEFAULT_MAX_BODY;
    const apiBaseUrl = (config.apiBaseUrl as string) || "";
    const workspaceId = (config.workspaceId as number) || 0;
    const log = api.logger;

    if (!hooksToken) {
      log.warn(
        "xtrac-form-submit: hooksToken not configured — agent notifications will be skipped",
      );
    }

    api.registerHttpRoute({
      path: "/__submit__",
      // "plugin" auth mode: the plugin handles its own authentication via
      // the payload's _auth field (public form mode or token mode) plus
      // per-IP rate limiting. Gateway-level auth would block public forms
      // embedded on customer websites, which is the primary use case.
      auth: "plugin",
      handler: async (req, res) => {
        // CORS preflight
        if (req.method === "OPTIONS") {
          setCors(req, res);
          res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
          res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
          res.setHeader("Access-Control-Max-Age", "86400");
          res.statusCode = 204;
          res.end();
          return;
        }

        if (req.method !== "POST") {
          res.statusCode = 405;
          res.setHeader("Allow", "POST, OPTIONS");
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("Method Not Allowed");
          return;
        }

        setCors(req, res);

        // Rate limiting
        const clientIp = getClientIp(req);
        if (isRateLimited(clientIp, rateLimit)) {
          sendJson(res, 429, { ok: false, error: "Too many submissions. Please try again later." });
          return;
        }

        // Read body
        const body = await readBody(req, maxBody);
        if (!body.ok) {
          sendJson(res, body.status, { ok: false, error: body.error });
          return;
        }

        const payload = body.data;
        const formName = typeof payload._form === "string" ? payload._form : "workspace-form";
        const authMode = typeof payload._auth === "string" ? payload._auth : "public";
        const { _form: _, _auth: __, ...formData } = payload;

        // Auth check for authenticated forms
        if (authMode === "authenticated") {
          const authHeader = req.headers.authorization;
          if (!authHeader || !authHeader.startsWith("Bearer ")) {
            sendJson(res, 401, {
              ok: false,
              error: "Authentication required",
              login_url: apiBaseUrl ? `${apiBaseUrl.replace("/api/v1", "")}/login` : undefined,
            });
            return;
          }

          if (apiBaseUrl) {
            const token = authHeader.slice(7);
            const validation = await validateJwt(apiBaseUrl, token);
            if (!validation.valid) {
              sendJson(res, 401, { ok: false, error: "Invalid or expired token" });
              return;
            }
            // Enrich form data with verified identity
            formData._verified_email = validation.user.email;
            formData._verified_name = validation.user.name;
            formData._verified_user_id = validation.user.id;
          }
        }

        // Save submission to workspace/_submissions/
        let submissionFile = "";
        try {
          const submissionsDir = path.join(WORKSPACE_DIR, "_submissions");
          await fsp.mkdir(submissionsDir, { recursive: true });
          const ts = new Date().toISOString().replace(/[:.]/g, "-");
          const safeName = formName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
          submissionFile = `${safeName}_${ts}.json`;
          await fsp.writeFile(
            path.join(submissionsDir, submissionFile),
            JSON.stringify(
              {
                _form: formName,
                _submitted_at: new Date().toISOString(),
                _client_ip: clientIp,
                _auth_mode: authMode,
                ...formData,
              },
              null,
              2,
            ),
          );
        } catch (err) {
          log.warn(
            `Failed to save submission file: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        // Notify agent via hooks/agent loopback (includes routing config if available)
        if (hooksToken) {
          notifyAgent(
            hooksToken,
            formName,
            formData as Record<string, unknown>,
            submissionFile,
            log,
          ).catch((err) => log.warn(`notifyAgent failed: ${err}`));
        }

        // Also relay to xTracAI-API for DB storage (if configured)
        if (apiBaseUrl && workspaceId) {
          relayToApi(apiBaseUrl, workspaceId, formName, formData as Record<string, unknown>, log);
        }

        sendJson(res, 200, { ok: true, message: "Submission received" });
      },
    });

    log.info?.(
      `xtrac-form-submit: registered /__submit__ (rate=${rateLimit}/min, auth modes: public + authenticated)`,
    );
  },
};

/* ---------- API relay (best-effort DB storage) ---------- */

function relayToApi(
  apiBaseUrl: string,
  workspaceId: number,
  formName: string,
  data: Record<string, unknown>,
  log: PluginApi["logger"],
): void {
  const postData = JSON.stringify({
    workspace_id: workspaceId,
    form_name: formName,
    data,
  });

  const url = new URL(`${apiBaseUrl}/public/workspace-form-relay`);
  const isHttps = url.protocol === "https:";
  const mod = isHttps ? require("node:https") : http;

  const req = mod.request(
    {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(postData),
      },
    },
    (res: IncomingMessage) => {
      res.resume(); // drain response
    },
  );
  req.on("error", (err: Error) => log.warn(`API relay error: ${err.message}`));
  req.write(postData);
  req.end();
}
