#!/usr/bin/env node

import { parseArgs } from "node:util";
import { runOfflineSimulation, formatMarkdownReport } from "./simulate.mjs";
import { redactPrivateServerText, stripUrlUserInfo } from "./redact-url.mjs";

const DEFAULT_SERVER_URL = "http://127.0.0.1:21025";
const DEFAULT_TIMEOUT_MS = 1500;

const { values } = parseArgs({
  options: {
    ticks: { type: "string", short: "t", default: "1000" },
    seed: { type: "string", default: "private-test-server" },
    markdown: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    probe: { type: "boolean", default: true },
    "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
  },
});

const ticks = Number.parseInt(values.ticks, 10);
if (!Number.isFinite(ticks) || ticks <= 0) {
  throw new Error(`--ticks must be a positive integer, got ${values.ticks}`);
}

const timeoutMs = Number.parseInt(values["timeout-ms"], 10);
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  throw new Error(`--timeout-ms must be a positive integer, got ${values["timeout-ms"]}`);
}

const result = runOfflineSimulation({
  ticks,
  seed: values.seed,
  spawnConfig: "balanced",
});

const env = process.env;
const rawServerUrl = env.SCREEPS_SERVER_URL || DEFAULT_SERVER_URL;
const serverUrl = stripUrlUserInfo(rawServerUrl);
const liveProbe = values.probe
  ? await readPrivateServerStatus({ serverUrl: rawServerUrl, env, timeoutMs })
  : skippedProbe("disabled by --no-probe");

const status = {
  environment: "private/test-server status smoke",
  serverUrl,
  branch: env.SCREEPS_BRANCH || "sandbox",
  hasToken: Boolean(env.SCREEPS_TOKEN),
  liveProbe,
  simulation: result,
};

if (values.json) {
  console.log(redactPrivateServerText(JSON.stringify(status, null, 2), env, { redactKnownTokenPatterns: true }));
} else if (values.markdown) {
  console.log(formatMarkdownReport(result));
  console.log("\n## Private/test-server status");
  console.log(`- Server: ${serverUrl}`);
  console.log(`- Branch: ${status.branch}`);
  console.log(`- Live probe: ${formatProbeSummary(liveProbe)}`);
} else {
  console.log("Screeps private/test-server status smoke");
  console.log(`server: ${serverUrl}`);
  console.log(`branch: ${status.branch}`);
  console.log(`token configured: ${status.hasToken ? "yes (redacted)" : "no"}`);
  console.log(`live probe: ${formatProbeSummary(liveProbe)}`);
  if (liveProbe.version !== undefined) {
    console.log(`server version: ${liveProbe.version}`);
  }
  if (liveProbe.user !== undefined) {
    console.log(`user: ${liveProbe.user}`);
  }
  console.log(`ticks: ${result.ticks}`);
  console.log(`ok: ${result.ok}`);
  console.log(`final RCL: ${result.final.rcl}`);
  console.log(`creeps: ${result.final.creeps}`);
  console.log(`failures: ${result.failures.length}`);
}

export async function readPrivateServerStatus({ serverUrl, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  let baseUrl;
  try {
    baseUrl = new URL(serverUrl || DEFAULT_SERVER_URL);
    baseUrl.username = "";
    baseUrl.password = "";
  } catch {
    return { reachable: false, checked: [], error: "invalid SCREEPS_SERVER_URL" };
  }

  const checked = [];
  const version = await fetchJsonEndpoint(baseUrl, "/api/version", { env, timeoutMs });
  checked.push(version.summary);

  if (!version.ok) {
    return {
      reachable: false,
      checked,
      error: version.error,
    };
  }

  const userInfo = await fetchJsonEndpoint(baseUrl, "/api/user/info", { env, timeoutMs });
  checked.push(userInfo.summary);

  return {
    reachable: true,
    checked,
    version: extractVersion(version.data),
    user: extractUser(userInfo.data),
    userEndpointOk: userInfo.ok,
    userEndpointError: userInfo.ok ? undefined : userInfo.error,
  };
}

async function fetchJsonEndpoint(baseUrl, path, { env, timeoutMs }) {
  const url = new URL(path, baseUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { accept: "application/json" };
    if (env.SCREEPS_TOKEN) {
      headers.authorization = `Bearer ${env.SCREEPS_TOKEN}`;
    }

    const response = await fetch(url, { headers, signal: controller.signal });
    const text = await response.text();
    const data = parseJson(text);
    const summary = `${path} -> HTTP ${response.status}`;

    if (!response.ok) {
      return {
        ok: false,
        summary,
        data,
        error: redactPrivateServerText(`${summary}: ${text.slice(0, 160)}`, env, {
          redactKnownTokenPatterns: true,
        }),
      };
    }

    return { ok: true, summary, data };
  } catch (error) {
    const message = error?.name === "AbortError" ? `timed out after ${timeoutMs}ms` : String(error?.message || error);
    return {
      ok: false,
      summary: `${path} -> ${message}`,
      error: redactPrivateServerText(message, env, { redactKnownTokenPatterns: true }),
    };
  } finally {
    clearTimeout(timeout);
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function extractVersion(data) {
  if (!data || typeof data !== "object") {
    return undefined;
  }

  return data.version || data.serverVersion || data.protocol || data.ok || "reachable";
}

function extractUser(data) {
  if (!data || typeof data !== "object") {
    return undefined;
  }

  return data.username || data.user?.username || data.user?.name || data.name || data._id;
}

function skippedProbe(reason) {
  return { reachable: false, checked: [], error: reason };
}

function formatProbeSummary(probe) {
  if (probe.reachable) {
    return `reachable (${probe.checked.join(", ")})`;
  }

  return `unreachable (${probe.error || "no status"})`;
}
