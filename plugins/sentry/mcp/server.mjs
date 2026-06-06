import fs from "node:fs";
import os from "node:os";
import readline from "node:readline";

const SERVER_NAME = "Sentry MCP";
const SERVER_VERSION = "0.1.0";
const DEFAULT_BASE_URL = "https://sentry.io";
const DEFAULT_ENVIRONMENT = "production";
const DEFAULT_TIME_RANGE = "24h";
const MAX_LIMIT = 50;

const JsonRpcError = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function readLocalToken() {
  const configPath = `${os.homedir()}/.sentryclirc`;
  try {
    const config = fs.readFileSync(configPath, "utf8");
    const match = config.match(/^\s*token\s*=\s*(\S+)\s*$/m);
    return match?.[1] ?? "";
  } catch {
    return "";
  }
}

function getToken() {
  const token = process.env.SENTRY_AUTH_TOKEN || readLocalToken();
  if (!token) {
    throw new Error(
      "Missing SENTRY_AUTH_TOKEN and no token found in ~/.sentryclirc.",
    );
  }
  return token;
}

function requiredString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value, fallback) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : fallback;
}

function limitValue(value, fallback = 20) {
  const parsed = Number.parseInt(String(value ?? fallback), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.min(parsed, MAX_LIMIT);
}

function buildUrl(baseUrl, path, params = {}) {
  const url = new URL(path, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function redactString(value) {
  return value
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[REDACTED_IP]");
}

function redactData(value) {
  if (typeof value === "string") {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactData(item));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        ["email", "ip", "ip_address"].includes(key.toLowerCase())
          ? "[REDACTED]"
          : redactData(item),
      ]),
    );
  }
  return value;
}

async function requestJson(path, params = {}) {
  const baseUrl = optionalString(process.env.SENTRY_BASE_URL, DEFAULT_BASE_URL);
  const url = buildUrl(baseUrl, path, params);
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${getToken()}`,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Sentry HTTP ${response.status}: ${body || response.statusText}`);
  }
  return body ? JSON.parse(body) : null;
}

function countStats(issue, timeRange) {
  const buckets = issue?.stats?.[timeRange] ?? [];
  if (!Array.isArray(buckets)) {
    return 0;
  }
  return buckets.reduce((total, bucket) => {
    return total + (Array.isArray(bucket) && typeof bucket[1] === "number" ? bucket[1] : 0);
  }, 0);
}

function compactIssue(issue, project, timeRange) {
  return {
    project,
    id: issue.id,
    shortId: issue.shortId,
    title: issue.title,
    culprit: issue.culprit,
    status: issue.status,
    substatus: issue.substatus,
    priority: issue.priority,
    totalCount: Number.parseInt(issue.count ?? "0", 10),
    windowCount: countStats(issue, timeRange),
    userCount: issue.userCount,
    firstSeen: issue.firstSeen,
    lastSeen: issue.lastSeen,
    permalink: issue.permalink,
    metadataType: issue.metadata?.type,
    metadataValue: issue.metadata?.value,
  };
}

async function listProjects(args) {
  const org = optionalString(args.org, process.env.SENTRY_ORG);
  const orgSlug = requiredString(org, "org");
  const projects = await requestJson(`/api/0/organizations/${orgSlug}/projects/`);
  return projects.map((project) => ({
    slug: project.slug,
    name: project.name,
    platform: project.platform,
  }));
}

async function listIssues(args) {
  const org = requiredString(args.org ?? process.env.SENTRY_ORG, "org");
  const project = requiredString(args.project ?? process.env.SENTRY_PROJECT, "project");
  const timeRange = optionalString(args.timeRange, DEFAULT_TIME_RANGE);
  const environment = optionalString(args.environment, DEFAULT_ENVIRONMENT);
  const query = optionalString(args.query, "is:unresolved");
  const limit = limitValue(args.limit);
  const issues = await requestJson(`/api/0/projects/${org}/${project}/issues/`, {
    statsPeriod: timeRange,
    environment,
    query,
    limit,
    per_page: limit,
    sort: optionalString(args.sort, "freq"),
  });
  return issues.map((issue) => compactIssue(issue, project, timeRange));
}

async function issueEvents(args) {
  const org = requiredString(args.org ?? process.env.SENTRY_ORG, "org");
  const issueId = requiredString(args.issueId, "issueId");
  const timeRange = optionalString(args.timeRange, DEFAULT_TIME_RANGE);
  const environment = optionalString(args.environment, DEFAULT_ENVIRONMENT);
  const limit = limitValue(args.limit);
  return requestJson(`/api/0/organizations/${org}/issues/${issueId}/events/`, {
    statsPeriod: timeRange,
    environment,
    limit,
    per_page: limit,
    query: optionalString(args.query, ""),
  });
}

async function productionSummary(args) {
  const org = requiredString(args.org ?? process.env.SENTRY_ORG, "org");
  const timeRange = optionalString(args.timeRange, DEFAULT_TIME_RANGE);
  const environment = optionalString(args.environment, DEFAULT_ENVIRONMENT);
  const limit = limitValue(args.limit, 20);
  const projects = Array.isArray(args.projects) && args.projects.length > 0
    ? args.projects.map((project) => requiredString(project, "project"))
    : (await listProjects({ org })).map((project) => project.slug);

  const rows = [];
  for (const project of projects) {
    const issues = await requestJson(`/api/0/projects/${org}/${project}/issues/`, {
      statsPeriod: timeRange,
      environment,
      query: optionalString(args.query, "is:unresolved"),
      limit: MAX_LIMIT,
      per_page: MAX_LIMIT,
      sort: "freq",
    });
    for (const issue of issues) {
      rows.push(compactIssue(issue, project, timeRange));
    }
  }

  rows.sort((a, b) => (
    b.windowCount - a.windowCount
    || b.totalCount - a.totalCount
    || String(b.lastSeen ?? "").localeCompare(String(a.lastSeen ?? ""))
  ));

  return {
    org,
    environment,
    timeRange,
    projectsChecked: projects,
    issueRows: rows.length,
    activeIssuesInWindow: rows.filter((row) => row.windowCount > 0).length,
    eventsInWindow: rows.reduce((total, row) => total + row.windowCount, 0),
    issues: rows.filter((row) => row.windowCount > 0).slice(0, limit),
  };
}

const tools = [
  {
    name: "sentry_list_projects",
    title: "List Sentry Projects",
    description: "List projects in a Sentry organization using read-only Sentry API access.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string", description: "Sentry organization slug. Defaults to SENTRY_ORG." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "sentry_list_issues",
    title: "List Sentry Issues",
    description: "List compact Sentry issue rows for one project.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string" },
        project: { type: "string" },
        environment: { type: "string", default: DEFAULT_ENVIRONMENT },
        timeRange: { type: "string", enum: ["24h", "14d"], default: DEFAULT_TIME_RANGE },
        query: { type: "string", default: "is:unresolved" },
        sort: { type: "string", default: "freq" },
        limit: { type: "number", default: 20 },
      },
      required: ["org", "project"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "sentry_issue_events",
    title: "List Sentry Issue Events",
    description: "Fetch sampled events for one Sentry issue.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string" },
        issueId: { type: "string" },
        environment: { type: "string", default: DEFAULT_ENVIRONMENT },
        timeRange: { type: "string", enum: ["24h", "14d"], default: DEFAULT_TIME_RANGE },
        query: { type: "string" },
        limit: { type: "number", default: 5 },
      },
      required: ["org", "issueId"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "sentry_production_summary",
    title: "Summarize Production Errors",
    description: "Summarize top unresolved production errors across Sentry projects.",
    inputSchema: {
      type: "object",
      properties: {
        org: { type: "string" },
        projects: { type: "array", items: { type: "string" } },
        environment: { type: "string", default: DEFAULT_ENVIRONMENT },
        timeRange: { type: "string", enum: ["24h", "14d"], default: DEFAULT_TIME_RANGE },
        query: { type: "string", default: "is:unresolved" },
        limit: { type: "number", default: 20 },
      },
      required: ["org"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

async function callTool(name, args) {
  if (name === "sentry_list_projects") {
    return listProjects(args);
  }
  if (name === "sentry_list_issues") {
    return listIssues(args);
  }
  if (name === "sentry_issue_events") {
    return issueEvents(args);
  }
  if (name === "sentry_production_summary") {
    return productionSummary(args);
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handleRequest(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions:
        "Read-only Sentry issue and event inspection. Uses SENTRY_AUTH_TOKEN or ~/.sentryclirc and defaults environment to production.",
    });
    return;
  }
  if (method === "ping") {
    sendResult(id, {});
    return;
  }
  if (method === "tools/list") {
    sendResult(id, { tools });
    return;
  }
  if (method === "tools/call") {
    try {
      const data = redactData(await callTool(params?.name, params?.arguments ?? {}));
      sendResult(id, {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      });
    } catch (error) {
      sendError(
        id,
        JsonRpcError.INVALID_PARAMS,
        error instanceof Error ? error.message : String(error),
      );
    }
    return;
  }
  if (id !== undefined) {
    sendError(id, JsonRpcError.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on("line", (line) => {
  if (!line.trim()) {
    return;
  }
  try {
    const message = JSON.parse(line);
    void handleRequest(message);
  } catch (error) {
    sendError(null, JsonRpcError.INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
  }
});
