import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { CODEX_HOOKS, record } from "./agent-project.ts";
import { childEnv } from "./child-env.ts";
import { commonGitDir } from "./git.ts";

function readCodexHooks(root: string): Promise<{ config: unknown; hooks: unknown }> {
  return new Promise((resolve, reject) => {
    const stdio: ["pipe", "pipe", "ignore"] = ["pipe", "pipe", "ignore"];
    const options = { cwd: root, stdio };
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/s", "/c", "codex app-server --stdio"], {
            ...options,
            env: childEnv({ NoDefaultCurrentDirectoryInExePath: "1" }),
          })
        : spawn("codex", ["app-server", "--stdio"], options);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let config: unknown;
    let pending = 1;
    let settled = false;
    const finish = (error?: Error, hooks?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      if (error) reject(error);
      else resolve({ config, hooks });
    };
    const timeout = setTimeout(() => finish(new Error("app-server timed out")), 10_000);
    child.once("error", () => finish(new Error("could not start app-server")));
    child.once("close", () => finish(new Error("app-server exited before responding")));
    child.stdin.on("error", () => finish(new Error("could not write to app-server")));
    const send = (message: object): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    lines.on("line", (line) => {
      let response: Record<string, unknown> | undefined;
      try {
        response = record(JSON.parse(line));
      } catch {
        finish(new Error("app-server returned invalid JSON"));
        return;
      }
      if (settled || response?.["id"] !== pending) return;
      if (response["error"] || !("result" in response)) {
        finish(new Error("app-server rejected the read-only request"));
        return;
      }
      pending++;
      if (pending === 2) {
        send({ method: "initialized" });
        send({ id: pending, method: "config/read", params: { cwd: root, includeLayers: true } });
      } else if (pending === 3) {
        config = response["result"];
        send({ id: pending, method: "hooks/list", params: { cwds: [root] } });
      } else {
        finish(undefined, response["result"]);
      }
    });
    send({
      id: pending,
      method: "initialize",
      params: {
        clientInfo: { name: "od-harness", version: "1" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

function comparablePath(file: string): string {
  const normalized = path.normalize(file);
  if (process.platform !== "win32") return normalized;
  return normalized
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "")
    .toLowerCase();
}

function samePath(left: string, right: string): boolean {
  return comparablePath(left) === comparablePath(right);
}

export async function checkCodexTrust(root: string): Promise<string[]> {
  const commonDir = realpathSync(commonGitDir(root));
  const sources = [path.join(root, CODEX_HOOKS)];
  if (path.basename(commonDir) === ".git") {
    sources.push(path.join(path.dirname(commonDir), CODEX_HOOKS));
  }
  const { config, hooks } = await readCodexHooks(root);
  const layers = record(config)?.["layers"];
  const data = record(hooks)?.["data"];
  const entry = Array.isArray(data)
    ? data
        .map(record)
        .find((item) => typeof item?.["cwd"] === "string" && samePath(item["cwd"], root))
    : undefined;
  if (
    !Array.isArray(layers) ||
    !Array.isArray(entry?.["hooks"]) ||
    !Array.isArray(entry["errors"])
  ) {
    return ["Codex app-server returned an incomplete hook or project report."];
  }
  for (const item of layers) {
    const layer = record(item);
    const name = record(layer?.["name"]);
    if (name?.["type"] !== "project") continue;
    const folder = name["dotCodexFolder"];
    if (
      folder !== undefined &&
      (typeof folder !== "string" ||
        !sources.some((source) => samePath(folder, path.dirname(source))))
    ) {
      continue;
    }
    if (layer?.["disabledReason"]) {
      return [
        "Codex project configuration is disabled. Open Codex in this repository and trust the project.",
      ];
    }
  }
  const errors: string[] = [];
  if (entry["errors"].length > 0)
    errors.push("Codex reported hook loading errors. Review them in /hooks.");
  const projectHooks = entry["hooks"].map(record).filter((hook) => {
    const sourcePath = hook?.["sourcePath"];
    return (
      hook?.["source"] === "project" &&
      typeof sourcePath === "string" &&
      sources.some((source) => samePath(sourcePath, source))
    );
  });
  if (projectHooks.length === 0) {
    errors.push(`Codex did not load ${CODEX_HOOKS}. Check project trust and run od-harness init.`);
  }
  for (const hook of projectHooks) {
    const event =
      typeof hook?.["eventName"] === "string" && /^[a-z]+$/i.test(hook["eventName"])
        ? ` ${hook["eventName"]}`
        : "";
    const status = hook?.["trustStatus"];
    if (status === "untrusted" || status === "modified") {
      errors.push(`Codex${event} hook is ${status}. Review and trust it in /hooks.`);
    } else if (status !== "trusted" && status !== "managed") {
      errors.push(`Codex${event} hook has an unknown trust status. Review it in /hooks.`);
    }
    if (hook?.["enabled"] !== true)
      errors.push(`Codex${event} hook is disabled. Review it in /hooks.`);
  }
  return errors;
}
