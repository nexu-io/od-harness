import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { runOpenApiCompat } from "../../src/cli/openapi-compat.ts";
import { diffOpenApi, parseOpenApiDocument } from "../../src/openapi/diff.ts";
import { createRepo, type TempRepo } from "./repo.ts";

const repos: TempRepo[] = [];

function makeRepo(): TempRepo {
  const repo = createRepo();
  repos.push(repo);
  return repo;
}

function runCli(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    stdout.push(String(line));
  });
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    stderr.push(String(line));
  });
  const code = main(["openapi-compat", ...args], cwd);
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

function simpleSpec(
  requestSchema: Record<string, unknown>,
  responseSchema: Record<string, unknown> = {
    type: "object",
    properties: { id: { type: "string" } },
  },
  components: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Demo", version: "1.0.0" },
    paths: {
      "/v1/items": {
        post: {
          requestBody: {
            required: false,
            content: { "application/json": { schema: requestSchema } },
          },
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: responseSchema } },
            },
          },
        },
      },
    },
    ...(Object.keys(components).length > 0 ? { components } : {}),
  };
}

afterEach(() => {
  while (repos.length > 0) repos.pop()?.cleanup();
  vi.restoreAllMocks();
});

describe("openapi-compat config and target selection", () => {
  it("rejects unknown keys in openapiCompat and spec entries with exit 2", () => {
    const repo = makeRepo();
    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string" })));
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { spec: ["specs/orders.json"] } }),
    );
    const base = repo.commit("base");

    const topTypo = runCli(["--base", base], repo.dir);
    expect(topTypo.code).toBe(2);
    expect(topTypo.stderr).toContain("unknown key(s) in openapiCompat: spec");

    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: [{ path: "specs/orders.json", typo: true }] } }),
    );
    const specTypo = runCli(["--base", base], repo.dir);
    expect(specTypo.code).toBe(2);
    expect(specTypo.stderr).toContain("unknown key(s) in openapiCompat.specs[0]: typo");
  });

  it("exits 2 when invoked with no configured specs and no --spec flag", async () => {
    const repo = makeRepo();
    repo.write(
      ".harness/config.json",
      JSON.stringify({ verify: { lint: false, size: false, ratchet: false, openapiCompat: true } }),
    );
    const base = repo.commit("base");

    const direct = runCli(["--base", base], repo.dir);
    expect(direct.code).toBe(2);
    expect(direct.stderr).toContain("No OpenAPI specs selected");

    vi.restoreAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const verifyCode = await main(["verify", "--ci", "--base", base, "--format", "json"], repo.dir);
    expect(verifyCode).toBe(2);
  });

  it("fails with exit 1 when a configured spec is removed from .harness/config.json", () => {
    const repo = makeRepo();
    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string" })));
    repo.write("specs/billing.json", JSON.stringify(simpleSpec({ type: "string" })));
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["specs/orders.json", "specs/billing.json"] } }),
    );
    const base = repo.commit("base");

    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["specs/orders.json"] } }),
    );
    const result = runCli(["--base", base, "--format", "json"], repo.dir);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/removed-configured-spec",
    ]);
  });

  it("preserves per-spec settings when selecting a configured path with --spec", () => {
    const repo = makeRepo();
    repo.write(
      "specs/orders.json",
      JSON.stringify(
        simpleSpec({ type: "object", properties: { utm_source: { type: "string" } } }),
      ),
    );
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        openapiCompat: {
          mode: "enforce",
          specs: [
            {
              id: "orders-api",
              path: "specs/orders.json",
              mode: "shadow",
              openEnumFields: ["utm_*"],
            },
          ],
        },
      }),
    );
    const base = repo.commit("base");

    repo.write(
      "specs/orders.json",
      JSON.stringify(
        simpleSpec({
          type: "object",
          properties: { utm_source: { type: "string", enum: ["google"] } },
        }),
      ),
    );
    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as {
      ok: boolean;
      diagnostics: { rule: string; severity: string; message: string }[];
    };
    expect(report.ok).toBe(true);
    expect(
      report.diagnostics.some((d) => d.rule === "openapi-compat/closed-enum-on-open-field"),
    ).toBe(true);
    for (const item of report.diagnostics) {
      expect(item.severity).toBe("notice");
      expect(item.message).toContain("[orders-api]");
    }
  });

  it("checks openEnumFields policy changes even when the OpenAPI spec is byte-identical", () => {
    const repo = makeRepo();
    repo.write(
      "specs/orders.json",
      JSON.stringify(
        simpleSpec({
          type: "object",
          properties: { utm_source: { type: "string", enum: ["google", "direct"] } },
        }),
      ),
    );
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["specs/orders.json"] } }),
    );
    const base = repo.commit("base");

    repo.write(
      ".harness/config.json",
      JSON.stringify({
        openapiCompat: { openEnumFields: ["utm_*"], specs: ["specs/orders.json"] },
      }),
    );
    const result = runCli(["--base", base, "--format", "json"], repo.dir);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/closed-enum-on-open-field",
    ]);
  });
});

describe("effective bounds and unconstrained vs null-only schemas", () => {
  it("fails when adding the first minLength: 1 on a string request", () => {
    const repo = makeRepo();
    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string" })));
    const base = repo.commit("base");

    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string", minLength: 1 })));
    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/tightened-request-constraint",
    ]);
  });

  it("allows adding minLength: 0 because it does not reject empty strings", () => {
    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "string" })), "base.json"),
      parseOpenApiDocument(
        JSON.stringify(simpleSpec({ type: "string", minLength: 0 })),
        "head.json",
      ),
    );
    expect(findings).toEqual([]);
  });

  it("distinguishes unconstrained schemas from null-only schemas in both request and response", () => {
    const reqNarrowed = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(simpleSpec({})), "base.json"),
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "null" })), "head.json"),
    );
    expect(reqNarrowed.map((f) => f.rule)).toEqual(["incompatible-request-type"]);

    const nullToString = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "null" })), "base.json"),
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "string" })), "head.json"),
    );
    expect(nullToString.map((f) => f.rule)).toEqual(["incompatible-request-type"]);

    const resWidened = diffOpenApi(
      parseOpenApiDocument(
        JSON.stringify(simpleSpec({ type: "string" }, { type: "null" })),
        "base.json",
      ),
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "string" }, {})), "head.json"),
    );
    expect(resWidened.map((f) => f.rule)).toEqual(["incompatible-response-type"]);
  });
});

describe("request bodies, media types and 2XX responses", () => {
  it("fails when removing the whole requestBody", () => {
    const repo = makeRepo();
    const baseSpec = simpleSpec({ type: "object", properties: { name: { type: "string" } } });
    repo.write("specs/orders.json", JSON.stringify(baseSpec));
    const base = repo.commit("base");

    const headSpec = structuredClone(baseSpec);
    delete (headSpec.paths as Record<string, Record<string, Record<string, unknown>>>)["/v1/items"]!
      .post!.requestBody;
    repo.write("specs/orders.json", JSON.stringify(headSpec));

    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual(["openapi-compat/removed-request-body"]);
  });

  it("passes when keeping a request media type and dropping only its schema", () => {
    const repo = makeRepo();
    const baseSpec = simpleSpec({ type: "object", properties: { name: { type: "string" } } });
    repo.write("specs/orders.json", JSON.stringify(baseSpec));
    const base = repo.commit("base");

    const headSpec = structuredClone(baseSpec);
    const media = (
      headSpec.paths as Record<
        string,
        Record<string, Record<string, Record<string, Record<string, Record<string, unknown>>>>>
      >
    )["/v1/items"]!.post!.requestBody!.content!["application/json"]!;
    delete media.schema;
    repo.write("specs/orders.json", JSON.stringify(headSpec));

    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as { diagnostics: unknown[] };
    expect(report.diagnostics).toEqual([]);
  });

  it("checks 2XX wildcard responses for removed status and removed properties", () => {
    const baseDoc = {
      openapi: "3.1.0",
      paths: {
        "/v1/items": {
          get: {
            responses: {
              "2XX": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { id: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const droppedProp = structuredClone(baseDoc);
    delete (
      droppedProp.paths["/v1/items"].get.responses["2XX"].content["application/json"].schema
        .properties as Record<string, unknown>
    ).id;

    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(baseDoc), "base.json"),
      parseOpenApiDocument(JSON.stringify(droppedProp), "head.json"),
    );
    expect(findings.map((f) => f.rule)).toEqual(["removed-response-property"]);
  });
});

describe("unions, allOf bounds and OpenAPI 3.1 $ref siblings", () => {
  it("fails when dropping the integer branch of a string-or-integer request union", () => {
    const repo = makeRepo();
    repo.write(
      "specs/orders.json",
      JSON.stringify(simpleSpec({ oneOf: [{ type: "string" }, { type: "integer" }] })),
    );
    const base = repo.commit("base");

    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ oneOf: [{ type: "string" }] })));
    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/removed-request-union-branch",
    ]);
  });

  it("fails when adding a bound through allOf", () => {
    const repo = makeRepo();
    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string" })));
    const base = repo.commit("base");

    repo.write(
      "specs/orders.json",
      JSON.stringify(simpleSpec({ allOf: [{ type: "string" }, { minLength: 2 }] })),
    );
    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/tightened-request-constraint",
    ]);
  });

  it("fails when adding an enum beside an OpenAPI 3.1 $ref", () => {
    const repo = makeRepo();
    const components = { schemas: { Tag: { type: "string" } } };
    repo.write(
      "specs/orders.json",
      JSON.stringify(simpleSpec({ $ref: "#/components/schemas/Tag" }, undefined, components)),
    );
    const base = repo.commit("base");

    repo.write(
      "specs/orders.json",
      JSON.stringify(
        simpleSpec({ $ref: "#/components/schemas/Tag", enum: ["a"] }, undefined, components),
      ),
    );
    const result = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/narrowed-request-to-enum",
    ]);
  });

  it("explicitly flags unsupported schema comparisons instead of silently passing", () => {
    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(simpleSpec({ type: "string" })), "base.json"),
      parseOpenApiDocument(
        JSON.stringify(simpleSpec({ type: "string", not: { enum: ["reserved"] } })),
        "head.json",
      ),
    );
    expect(findings.map((f) => f.rule)).toEqual(["unsupported-schema-comparison"]);
  });
});

describe("external $ref handling and recursive allOf cycles", () => {
  it("keeps unchanged external 200 response references passing after a metadata-only edit", () => {
    const repo = makeRepo();
    const baseSpec = {
      openapi: "3.1.0",
      info: { title: "Orders", version: "1.0.0" },
      paths: {
        "/v1/orders": {
          get: { responses: { "200": { $ref: "./common.yaml#/components/responses/Ok" } } },
        },
      },
    };
    repo.write("specs/orders.json", JSON.stringify(baseSpec));
    const base = repo.commit("base");

    const metadataOnly = structuredClone(baseSpec);
    metadataOnly.info.title = "Orders API";
    repo.write("specs/orders.json", JSON.stringify(metadataOnly));

    const unchanged = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(unchanged.code).toBe(0);
    expect((JSON.parse(unchanged.stdout) as { diagnostics: unknown[] }).diagnostics).toEqual([]);

    const changedRef = structuredClone(baseSpec);
    changedRef.paths["/v1/orders"].get.responses["200"].$ref =
      "./common.yaml#/components/responses/OkV2";
    repo.write("specs/orders.json", JSON.stringify(changedRef));

    const changed = runCli(
      ["--base", base, "--spec", "specs/orders.json", "--format", "json"],
      repo.dir,
    );
    expect(changed.code).toBe(1);
    const report = JSON.parse(changed.stdout) as { diagnostics: { rule: string }[] };
    expect(report.diagnostics.map((d) => d.rule)).toEqual(["openapi-compat/unresolved-ref"]);
  });

  it("handles recursive allOf schemas without overflowing the stack", () => {
    const baseSpec = simpleSpec(
      { $ref: "#/components/schemas/Recursive" },
      { $ref: "#/components/schemas/Recursive" },
      {
        schemas: {
          Recursive: {
            allOf: [
              { $ref: "#/components/schemas/Recursive" },
              { type: "object", properties: { name: { type: "string" } } },
            ],
          },
        },
      },
    );
    const headSpec = structuredClone(baseSpec);
    (headSpec.info as Record<string, string>).version = "1.0.1";

    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(baseSpec), "base.json"),
      parseOpenApiDocument(JSON.stringify(headSpec), "head.json"),
    );
    expect(findings).toEqual([]);
  });
});

describe("YAML specs, forward notices, renames and verify integration", () => {
  it("reports forward rollout notices with exit 0 and follows git renames", () => {
    const repo = makeRepo();
    repo.write(
      "specs/old.yaml",
      [
        "openapi: '3.0.3'",
        "paths:",
        "  /v1/orders:",
        "    post:",
        "      requestBody:",
        "        content:",
        "          application/json:",
        "            schema:",
        "              type: object",
        "              properties:",
        "                channel:",
        "                  type: string",
        "                  enum: [web, ios]",
        "      responses:",
        "        '200':",
        "          description: ok",
      ].join("\n") + "\n",
    );
    const base = repo.commit("base");

    repo.move("specs/old.yaml", "specs/orders.yaml");
    repo.write(
      "specs/orders.yaml",
      [
        "openapi: '3.0.3'",
        "paths:",
        "  /v1/orders:",
        "    post:",
        "      requestBody:",
        "        content:",
        "          application/json:",
        "            schema:",
        "              type: object",
        "              properties:",
        "                channel:",
        "                  type: string",
        "                  enum: [web, ios, android]",
        "      responses:",
        "        '200':",
        "          description: ok",
      ].join("\n") + "\n",
    );
    repo.stage("specs/orders.yaml");

    const moved = runOpenApiCompat({ cwd: repo.dir, base, specs: ["specs/orders.yaml"] });
    expect(moved.ok).toBe(true);
    expect(moved.diagnostics.map((d) => d.rule)).toEqual(["openapi-compat/added-request-enum"]);
  });

  it("runs inside od-harness verify when verify.openapiCompat is enabled", async () => {
    const repo = makeRepo();
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        openapiCompat: { mode: "enforce", specs: ["specs/orders.json"] },
        verify: { lint: false, size: false, ratchet: false, openapiCompat: true },
      }),
    );
    repo.write("specs/orders.json", JSON.stringify(simpleSpec({ type: "string" })));
    const base = repo.commit("base");

    const broken = simpleSpec({ type: "string" });
    delete (broken.paths as Record<string, unknown>)["/v1/items"];
    repo.write("specs/orders.json", JSON.stringify(broken));

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const exitCode = await main(["verify", "--ci", "--base", base, "--format", "json"], repo.dir);
    expect(exitCode).toBe(1);
    const report = JSON.parse(logs.join("\n")) as {
      ok: boolean;
      checks: { id: string; status: string }[];
    };
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "openapi-compat")?.status).toBe("failed");
  });
});
