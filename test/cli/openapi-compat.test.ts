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
    repo.commit("CI head");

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
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "openapi-compat/narrowed-request-to-enum",
      "openapi-compat/closed-enum-on-open-field",
    ]);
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

function compareSpecs(before: string, after: string, file = "spec.yaml") {
  const repo = makeRepo();
  repo.write(file, before);
  const base = repo.commit("base");
  repo.write(file, after);
  return (...args: string[]) => runCli(["--base", base, "--spec", file, ...args], repo.dir);
}

describe("OpenAPI diagnostic locations", () => {
  const spec = `openapi: 3.0.3
info: {title: demo, version: "1"}
paths:
  /items:
    get:
      parameters:
        - name: limit
          in: query
          required: false
          schema: {type: integer}
      responses:
        '200': {description: ok}
`;

  it("reports the changed required field in enforce and shadow modes", () => {
    const run = compareSpecs(spec, spec.replace("required: false", "required: true"));
    for (const [mode, code, severity] of [
      ["enforce", 1, "error"],
      ["shadow", 0, "notice"],
    ] as const) {
      const result = run("--mode", mode, "--format", "json");
      expect(result.code).toBe(code);
      expect(JSON.parse(result.stdout).diagnostics).toMatchObject([
        { line: 9, rule: "openapi-compat/param-became-required", severity },
      ]);
    }
    expect(run().stderr).toContain("spec.yaml:9:");
    expect(run("--format", "github").stderr).toContain("file=spec.yaml,line=9::");
  });

  it("selects the effective parameter by route, operation and in, including quoted flow YAML and CRLF", () => {
    const before = `openapi: 3.1.0
paths:
  /other:
    post: {parameters: [{name: "limit", in: query}]}
  '/items':
    parameters:
      - {name: limit, in: query}
    get: {parameters: [{name: limit, in: query}]}
    'post':
      parameters:
        - {name: limit, in: header}
        - {name: 'limit', in: query, "required": false}
`.replaceAll("\n", "\r\n");
    const run = compareSpecs(before, before.replace("false", "true"), "spec.yml");
    expect(JSON.parse(run("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 12, rule: "openapi-compat/param-became-required" },
    ]);
  });

  it("uses inherited parameters and follows chained local references to their definitions", () => {
    const before = `openapi: 3.1.0
paths:
  /items:
    parameters:
      - $ref: '#/components/parameters/P'
    get: {}
    post: {parameters: [{name: LIMIT, in: header}]}
components:
  parameters:
    P: {$ref: '#/components/parameters/a~1b~0c'}
    a/b~c:
      name: Limit
      in: header
      required: false
`;
    const run = compareSpecs(before, before.replace("false", "true"));
    expect(JSON.parse(run("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 14, message: expect.stringContaining("GET /items") },
    ]);
  });

  it.each(["123", "false"])("locates parameter references through the scalar key %s", (key) => {
    const before = `openapi: 3.1.0
components:
  parameters:
    ${key}:
      name: limit
      in: query
      required: false
paths:
  /items:
    get:
      parameters: [{$ref: '#/components/parameters/${key}'}]
`;
    const run = compareSpecs(before, before.replace("required: false", "required: true"));
    expect(JSON.parse(run("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 7, rule: "openapi-compat/param-became-required" },
    ]);
  });

  it("keeps identical body fields in their own operations for comparisons and open enums", () => {
    const repo = makeRepo();
    const body = `      requestBody:
        required: true
        content:
          application/json:
            schema:
              properties:
                utm_medium: {type: string, enum: [email]}
`;
    const head = `openapi: 3.1.0
paths:
  /items:
    post:
${body}    put:
${body}`;
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["spec.yaml"], openEnumFields: ["utm_*"] } }),
    );
    repo.write("spec.yaml", head.replaceAll(", enum: [email]", "").replace("true", "false"));
    const base = repo.commit("base");
    repo.write("spec.yaml", head);
    expect(runOpenApiCompat({ cwd: repo.dir, base }).diagnostics).toMatchObject([
      { line: 6, rule: "openapi-compat/request-body-became-required" },
      { line: 11, rule: "openapi-compat/narrowed-request-to-enum" },
      { line: 19, rule: "openapi-compat/narrowed-request-to-enum" },
      { line: 11, rule: "openapi-compat/closed-enum-on-open-field" },
      { line: 19, rule: "openapi-compat/closed-enum-on-open-field" },
    ]);
  });

  it("locates effective response schemas and surviving parents after removals", () => {
    const head = `openapi: 3.1.0
paths:
  /items:
    get:
      responses:
        200:
          content:
            application/json:
              schema:
                properties: {}
        2xx:
          $ref: '#/components/responses/Ok'
components:
  responses:
    Ok:
      content:
        application/json:
          schema:
            items:
              properties:
                'a.b': {type: integer}
`;
    const before = head
      .replace("properties: {}", "properties: {id: {type: string}}")
      .replace("2xx:", "201:")
      .replace("integer", "string")
      .replace(
        "      content:\n        application/json:",
        "      content:\n        text/plain: {}\n        application/json:",
      );
    const run = compareSpecs(before, head);
    expect(JSON.parse(run("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 10, rule: "openapi-compat/removed-response-property" },
      { line: 21, rule: "openapi-compat/incompatible-response-type" },
      { line: 16, rule: "openapi-compat/removed-response-media-type" },
    ]);
    const removed = compareSpecs(head, head.slice(0, head.indexOf("        2xx:")));
    expect(JSON.parse(removed("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 5, rule: "openapi-compat/removed-response-status" },
    ]);
  });

  it("follows a referenced request body to the matching union branch in an unchanged spec", () => {
    const repo = makeRepo();
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["spec.yaml"], openEnumFields: ["utm_*"] } }),
    );
    repo.write(
      "spec.yaml",
      `openapi: 3.1.0
paths:
  /items:
    post:
      requestBody: {$ref: '#/components/requestBodies/Body'}
components:
  requestBodies:
    Body:
      content:
        application/json:
          schema:
            oneOf:
              - properties:
                  utm_medium: {type: string}
              - properties:
                  utm_medium: {enum: [email]}
`,
    );
    const base = repo.commit("base");
    expect(runOpenApiCompat({ cwd: repo.dir, base }).diagnostics).toMatchObject([
      { line: 16, rule: "openapi-compat/closed-enum-on-open-field" },
    ]);
  });

  it("uses the parameter name when required is implicit and the operation for an alias", () => {
    const before = `openapi: 3.1.0
components:
  parameters:
    P: &p {name: limit, in: query, required: true}
paths:
  /items:
    get: {}
    post: {}
`;
    const run = compareSpecs(
      before,
      before.replace(
        "    get: {}\n    post: {}",
        `    get:
      parameters:
        - in: path
          name: id
    post:
      parameters: [*p]`,
      ),
    );
    expect(JSON.parse(run("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 10, rule: "openapi-compat/added-required-param" },
      { line: 11, rule: "openapi-compat/added-required-param" },
    ]);
  });

  it("uses surviving parents for removals and labels file-only diagnostics without a paths key", () => {
    const removed = compareSpecs(spec, "openapi: 3.0.3\npaths: {}\n");
    expect(removed().stderr).toContain("spec.yaml:2:");
    const operation = compareSpecs(spec, "openapi: 3.0.3\npaths:\n  /items: {}\n");
    expect(operation().stderr).toContain("spec.yaml:3:");
    const file = compareSpecs(spec, "openapi: 3.0.3\n");
    expect(file().stderr).toContain("spec.yaml: [file only]");
    expect(file().stderr).not.toContain("spec.yaml:1:");
    expect(JSON.parse(file("--format", "json").stdout).diagnostics).toMatchObject([
      { line: 1, message: expect.stringContaining("[file only]") },
    ]);
  });

  it.each(["new", "unchanged", "changed"])(
    "locates open enum schema checks in a %s spec",
    (state) => {
      const repo = makeRepo();
      const head = spec.replace("type: integer", "type: integer, enum: [10, 20]");
      repo.write(
        ".harness/config.json",
        JSON.stringify({
          openapiCompat: { specs: ["spec.yaml"], openEnumFields: ["limit"] },
        }),
      );
      if (state !== "new") repo.write("spec.yaml", state === "changed" ? spec : head);
      const base = repo.commit("base");
      repo.write("spec.yaml", head);
      const result = runOpenApiCompat({ cwd: repo.dir, base });
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          line: 10,
          rule: "openapi-compat/closed-enum-on-open-field",
        }),
      );
      expect(result.diagnostics.every((item) => item.line === 10)).toBe(true);
    },
  );

  it("labels a deleted YAML file without suggesting a precise line", () => {
    const repo = makeRepo();
    repo.write("spec.yaml", spec);
    const base = repo.commit("base");
    repo.remove("spec.yaml");
    const result = runCli(["--base", base, "--spec", "spec.yaml"], repo.dir);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("spec.yaml: [file only]");
  });

  it("keeps the existing JSON search and exit code", () => {
    const before = `{
  "openapi": "3.0.3",
  "paths": {"/items": {"get": {"parameters": [
    {"name": "limit", "in": "query",
     "required": false}
  ]}}}
}`;
    const run = compareSpecs(before, before.replace("false", "true"), "spec.json");
    const result = run("--format", "json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).diagnostics).toMatchObject([
      { line: 4, rule: "openapi-compat/param-became-required" },
    ]);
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
    repo.commit("CI head");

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

type Schema = Record<string, unknown>;

function expectCompatibility(before: Schema, after: Schema, code: 0 | 1, rules: string[]): void {
  expectDocumentCompatibility(
    "spec.json",
    JSON.stringify(before),
    JSON.stringify(after),
    code,
    rules,
  );
}

function expectDocumentCompatibility(
  file: string,
  before: string,
  after: string,
  code: 0 | 1,
  rules: string[],
): void {
  const repo = makeRepo();
  repo.write(file, before);
  const base = repo.commit("base");
  repo.write(file, after);
  const result = runCli(["--base", base, "--spec", file, "--format", "json"], repo.dir);
  expect(result.code).toBe(code);
  const report = JSON.parse(result.stdout) as { diagnostics: { rule: string; severity: string }[] };
  expect(report.diagnostics.map(({ rule, severity }) => ({ rule, severity }))).toEqual(
    rules.map((rule) => ({ rule: "openapi-compat/" + rule, severity: "error" })),
  );
}

const textType = { type: "string" };
const integerType = { type: "integer" };
const fooRef = { $ref: "#/components/schemas/Foo" };
const scalarUnion = { anyOf: [textType, integerType] };

function referencedRequest(foo: Schema, request: Schema = fooRef): Schema {
  return simpleSpec(request, textType, { schemas: { Foo: foo } });
}

function referencedResponse(foo: Schema): Schema {
  return simpleSpec(textType, fooRef, { schemas: { Foo: foo } });
}

function operationSpec(operation: Schema, components: Schema = {}): Schema {
  return { ...simpleSpec(textType), paths: { "/items": { post: operation } }, components };
}

function responseWith(properties: Schema): Schema {
  return {
    description: "ok",
    content: {
      "application/json": {
        schema: { type: "object", properties, required: Object.keys(properties) },
      },
    },
  };
}

const recursiveAllOf = (id: Schema) =>
  referencedResponse({ allOf: [fooRef, { type: "object", properties: { id } }] });

const success = responseWith({ id: textType });
const remote = (name: string) => ({ $ref: "https://example.invalid/" + name + ".yaml" });
const externalParameter = (target: string) =>
  operationSpec(
    { parameters: [{ $ref: "#/components/parameters/Q" }], responses: { 200: success } },
    { parameters: { Q: remote(target) } },
  );

const version30Request = (request: Schema) => ({
  ...referencedRequest(textType, request),
  openapi: "3.0.3",
});

const headerSpec = (name: string) =>
  operationSpec({
    parameters: [{ name, in: "header", required: true, schema: textType }],
    responses: { 200: { description: "ok" } },
  });

describe("OpenAPI schema comparisons across versions", () => {
  it("checks minLength outside anyOf", () => {
    expectCompatibility(simpleSpec(scalarUnion), simpleSpec({ ...scalarUnion, minLength: 1 }), 1, [
      "tightened-request-constraint",
    ]);
  });

  it("checks enum removals outside anyOf", () => {
    expectCompatibility(
      simpleSpec({ ...scalarUnion, enum: ["A", "B"] }),
      simpleSpec({ ...scalarUnion, enum: ["A"] }),
      1,
      ["removed-request-enum"],
    );
  });

  it("checks type narrowing outside anyOf", () => {
    expectCompatibility(
      simpleSpec(scalarUnion),
      simpleSpec({ ...scalarUnion, type: "string" }),
      1,
      ["incompatible-request-type"],
    );
  });

  it("checks required properties outside an unchanged union", () => {
    const schema = { anyOf: [{ type: "object" }, textType], properties: { q: textType } };
    expectCompatibility(simpleSpec(schema), simpleSpec({ ...schema, required: ["q"] }), 1, [
      "request-property-became-required",
    ]);
  });

  it("flags overlapping oneOf branches when integers also match number", () => {
    const branches = [textType, { type: "number" }];
    expectCompatibility(
      simpleSpec({ oneOf: branches }),
      simpleSpec({ oneOf: [...branches, integerType] }),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("flags a new not constraint behind a stable reference", () => {
    expectCompatibility(
      referencedRequest(textType),
      referencedRequest({ ...textType, not: { enum: ["bad"] } }),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("checks component changes behind unchanged object union references", () => {
    const branch = { type: "object", properties: { q: textType } };
    const request = { anyOf: [fooRef, textType] };
    expectCompatibility(
      referencedRequest(branch, request),
      referencedRequest({ ...branch, required: ["q"] }, request),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("keeps unchanged recursive union components passing", () => {
    const branch = { type: "object", properties: { child: fooRef } };
    const before = referencedRequest(branch, { anyOf: [fooRef, textType] });
    expectCompatibility(before, { ...before, info: { title: "new", version: "2" } }, 0, []);
  });

  const recursive = {
    type: "object",
    properties: { child: fooRef, id: textType },
    required: ["id"],
  };
  it("reports changed constraints beyond the comparison depth limit", () => {
    let before: Schema = { ...textType, enum: ["A", "B"] };
    let after: Schema = { ...textType, enum: ["A"] };
    for (let i = 0; i < 13; i++) {
      before = { type: "object", properties: { child: before } };
      after = { type: "object", properties: { child: after } };
    }
    expectCompatibility(simpleSpec(before), simpleSpec(after), 1, [
      "unsupported-schema-comparison",
    ]);
  });

  it("checks a recursive response child replaced by a string", () => {
    expectCompatibility(
      referencedResponse(recursive),
      referencedResponse({ ...recursive, properties: { child: textType, id: textType } }),
      1,
      ["incompatible-response-type"],
    );
  });

  it("allows widening a recursive request child to an unconstrained schema", () => {
    expectCompatibility(
      referencedRequest(recursive),
      referencedRequest({ ...recursive, properties: { child: {}, id: textType } }),
      0,
      [],
    );
  });

  it("terminates when the same recursive response pair repeats", () => {
    const before = referencedResponse(recursive);
    expectCompatibility(before, { ...before, info: { title: "new", version: "2" } }, 0, []);
  });

  it("checks changed fields alongside recursive allOf references", () => {
    expectCompatibility(recursiveAllOf(textType), recursiveAllOf({ type: "number" }), 1, [
      "incompatible-response-type",
    ]);
  });

  it("does not skip distinct counterparts of the same recursive response", () => {
    const before = referencedResponse(recursive);
    const after = referencedResponse({
      ...recursive,
      properties: {
        child: { type: "object", properties: { id: integerType, child: fooRef }, required: ["id"] },
        id: textType,
      },
    });
    expectCompatibility(before, after, 1, ["incompatible-response-type"]);
  });
});

describe("OpenAPI effective responses and offline references", () => {
  it("checks explicit 200 overrides against the previous 2XX fallback", () => {
    expectCompatibility(
      operationSpec({ responses: { "2XX": success } }),
      operationSpec({ responses: { "2XX": success, 200: responseWith({}) } }),
      1,
      ["removed-response-property"],
    );
  });

  it("accepts a matching 2XX fallback in place of 200", () => {
    expectCompatibility(
      operationSpec({ responses: { 200: success } }),
      operationSpec({ responses: { "2XX": success } }),
      0,
      [],
    );
  });

  it("checks remaining 2XX coverage when only 200 is retained", () => {
    expectCompatibility(
      operationSpec({ responses: { "2XX": success } }),
      operationSpec({ responses: { 200: success } }),
      1,
      ["removed-response-status"],
    );
  });

  it("flags a new external success response", () => {
    expectCompatibility(
      operationSpec({ responses: { 200: success } }),
      operationSpec({ responses: { 200: success, 201: remote("new") } }),
      1,
      ["unresolved-ref"],
    );
  });

  it("compares final unresolved parameter targets behind local references", () => {
    expectCompatibility(externalParameter("a"), externalParameter("b"), 1, ["unresolved-ref"]);
  });

  it("scans open enum fields behind local path references", () => {
    const repo = makeRepo();
    const spec = operationSpec({
      requestBody: {
        content: {
          "application/json": {
            schema: { type: "object", properties: { utm_id: { ...textType, enum: ["A"] } } },
          },
        },
      },
      responses: { 200: success },
    });
    const paths = spec.paths as Record<string, Schema>;
    repo.write(
      "spec.json",
      JSON.stringify({
        ...spec,
        paths: { "/items": { $ref: "#/components/pathItems/Items" } },
        components: { pathItems: { Items: paths["/items"] } },
      }),
    );
    const base = repo.commit("base");
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["spec.json"], openEnumFields: ["utm_*"] } }),
    );
    const result = runCli(["--base", base, "--format", "json"], repo.dir);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as {
      diagnostics: { rule: string; severity: string }[];
    };
    expect(report.diagnostics.map(({ rule, severity }) => [rule, severity])).toEqual([
      ["openapi-compat/closed-enum-on-open-field", "error"],
    ]);
  });

  it("flags a new optional property with an external reference", () => {
    expectCompatibility(
      simpleSpec({ type: "object" }),
      simpleSpec({ type: "object", properties: { note: remote("note") } }),
      1,
      ["unresolved-ref"],
    );
  });
});

describe("OpenAPI version and parameter semantics", () => {
  it("ignores reference siblings in OpenAPI 3.0", () => {
    expectCompatibility(
      version30Request(fooRef),
      version30Request({ ...fooRef, enum: ["A"] }),
      0,
      [],
    );
  });

  it("allows changing an exclusive lower bound to the same inclusive bound", () => {
    expectCompatibility(
      simpleSpec({ type: "number", exclusiveMinimum: 0 }),
      simpleSpec({ type: "number", minimum: 0 }),
      0,
      [],
    );
  });

  it("allows a weaker exclusive minimum", () => {
    expectCompatibility(
      simpleSpec({ type: "number", minimum: 5 }),
      simpleSpec({ type: "number", exclusiveMinimum: 0 }),
      0,
      [],
    );
  });

  it("rejects excluding the previous inclusive maximum", () => {
    expectCompatibility(
      simpleSpec({ type: "number", maximum: 5 }),
      simpleSpec({ type: "number", exclusiveMaximum: 5 }),
      1,
      ["tightened-request-constraint"],
    );
  });

  it("matches header names without regard to case", () => {
    expectCompatibility(headerSpec("X-ID"), headerSpec("x-id"), 0, []);
  });
});

const barRef = { $ref: "#/components/schemas/Bar" };
const nullableFoo = { anyOf: [fooRef, { type: "null" }] };
const objectFoo = { type: "object", properties: { id: textType } };

function objectUnion(branches: Schema[], foo: Schema = objectFoo): Schema {
  return simpleSpec({ anyOf: branches }, textType, {
    schemas: { Foo: foo, Bar: { type: "object", properties: { name: textType } } },
  });
}

function recursiveIntersection(extra: Schema): Schema {
  return referencedRequest({
    allOf: [
      { type: "object", properties: { child: fooRef, ...extra } },
      { type: "object", properties: { child: { description: "nested" } } },
    ],
  });
}

describe("OpenAPI union and intersection equivalence", () => {
  it("accepts reordered object references in anyOf", () => {
    expectCompatibility(objectUnion([fooRef, barRef]), objectUnion([barRef, fooRef]), 0, []);
  });

  it("still compares referenced constraints after reordering branches", () => {
    expectCompatibility(
      objectUnion([fooRef, barRef]),
      objectUnion([barRef, fooRef], { ...objectFoo, required: ["id"] }),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("preserves repeated branches when comparing oneOf", () => {
    expectCompatibility(
      simpleSpec({ oneOf: [objectFoo, textType] }),
      simpleSpec({ oneOf: [textType, objectFoo, objectFoo] }),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("ignores documentation changes to a referenced nullable object", () => {
    const request = { type: "object", properties: { user: nullableFoo } };
    expectCompatibility(
      referencedRequest({ ...objectFoo, description: "Old user doc" }, request),
      referencedRequest({ ...objectFoo, description: "New user doc" }, request),
      0,
      [],
    );
  });

  it("ignores nested schema annotations in reordered inline oneOf branches", () => {
    const documented = {
      type: "object",
      properties: {
        id: {
          ...textType,
          title: "Identifier",
          summary: "Key",
          description: "ID",
          example: "a",
          examples: ["b"],
          deprecated: true,
        },
      },
    };
    expectCompatibility(
      simpleSpec({ oneOf: [documented, textType] }),
      simpleSpec({ oneOf: [textType, objectFoo] }),
      0,
      [],
    );
  });

  it("keeps properties named description when comparing references", () => {
    const before = { type: "object", properties: { description: textType } };
    const after = { type: "object", properties: { description: integerType } };
    expectCompatibility(
      referencedRequest(before, nullableFoo),
      referencedRequest(after, nullableFoo),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("keeps annotation names inside literal enum values", () => {
    const before = { ...objectFoo, enum: [{ title: "A" }] };
    const after = { ...objectFoo, enum: [{ title: "B" }] };
    expectCompatibility(
      referencedRequest(before, nullableFoo),
      referencedRequest(after, nullableFoo),
      1,
      ["unsupported-schema-comparison"],
    );
  });

  it("terminates repeated allOf property pairs after adding an optional field", () => {
    expectCompatibility(
      recursiveIntersection({}),
      recursiveIntersection({ extra: textType }),
      0,
      [],
    );
  });

  it("terminates repeated allOf item pairs after relaxing a limit", () => {
    const before = { type: "array", items: fooRef };
    const annotation = { type: "array", items: { description: "nested" } };
    const base = referencedRequest({ allOf: [before, annotation, { maxItems: 10 }] });
    const head = referencedRequest({ allOf: [before, annotation] });
    expectCompatibility(base, head, 0, []);
  });

  it("detects tighter minItems in an untyped request union branch", () => {
    expectCompatibility(
      simpleSpec({ anyOf: [{ minItems: 1 }, textType] }),
      simpleSpec({ anyOf: [{ minItems: 2 }, textType] }),
      1,
      ["removed-request-union-branch"],
    );
  });

  it("detects wider maxItems in an untyped response union branch", () => {
    expectCompatibility(
      simpleSpec(textType, { anyOf: [{ maxItems: 2 }, textType] }),
      simpleSpec(textType, { anyOf: [{ maxItems: 3 }, textType] }),
      1,
      ["added-response-union-branch"],
    );
  });

  it("allows relaxed limits in an untyped request union branch", () => {
    expectCompatibility(
      simpleSpec({ anyOf: [{ minItems: 1, maxItems: 3 }, textType] }),
      simpleSpec({ anyOf: [{ maxItems: 5 }, textType] }),
      0,
      [],
    );
  });
});

function anchoredRequest(schema: string, version = "1.0.0"): string {
  return `openapi: 3.1.0
info: { title: Items, version: "${version}" }
paths:
  /items:
    post:
      requestBody:
        content:
          application/json:
            schema: ${schema}
      responses:
        "200": { description: ok }
`;
}

const recursiveNode = "&node { type: object, properties: { child: *node } }";
const broadEnum = { type: "string", enum: ["A", "B"] };
const narrowEnum = { type: "string", enum: ["A"] };

function expectReferencedNarrowing(
  branch: Schema,
  before: Schema = broadEnum,
  after: Schema = narrowEnum,
): void {
  const request = { anyOf: [branch, { type: "null" }] };
  expectCompatibility(referencedRequest(before, request), referencedRequest(after, request), 1, [
    "unsupported-schema-comparison",
  ]);
}

describe("OpenAPI schema graph traversal", () => {
  it.each(["anyOf", "oneOf"])(
    "accepts a version-only edit with a recursive YAML alias in %s",
    (kind) => {
      const schema = `{ ${kind}: [${recursiveNode}, { type: "null" }] }`;
      expectDocumentCompatibility(
        "spec.yaml",
        anchoredRequest(schema),
        anchoredRequest(schema, "2.0.0"),
        0,
        [],
      );
    },
  );

  it("accepts a version-only edit with a recursive YAML alias beside not", () => {
    const schema = "&node { type: object, not: { required: [bad] }, properties: { child: *node } }";
    expectDocumentCompatibility(
      "spec.yaml",
      anchoredRequest(schema),
      anchoredRequest(schema, "2.0.0"),
      0,
      [],
    );
  });

  it("keeps comparing constraints after a recursive YAML alias", () => {
    const before = `{ anyOf: [${recursiveNode}, { type: "null" }] }`;
    const after = before.replace("child: *node", "child: *node, id: { type: string }");
    expectDocumentCompatibility("spec.yaml", anchoredRequest(before), anchoredRequest(after), 1, [
      "unsupported-schema-comparison",
    ]);
  });

  it("checks references in tuple items", () => {
    expectReferencedNarrowing({ type: "array", items: [fooRef] });
  });

  it("checks references in additionalItems", () => {
    expectReferencedNarrowing({ type: "array", prefixItems: [textType], additionalItems: fooRef });
  });

  it("checks references in schema dependencies", () => {
    expectReferencedNarrowing(
      { type: "object", properties: { a: textType }, dependencies: { a: fooRef } },
      objectFoo,
      { ...objectFoo, required: ["id"] },
    );
  });

  it("follows local references through unknown dialect containers", () => {
    expectReferencedNarrowing({ type: "object", "x-constraints": [{ nested: [fooRef] }] });
  });

  it("does not follow reference-shaped literal values", () => {
    const request = {
      anyOf: [
        { type: "object", enum: [fooRef], const: fooRef, default: fooRef, examples: [fooRef] },
        textType,
      ],
    };
    expectCompatibility(
      referencedRequest(broadEnum, request),
      referencedRequest(narrowEnum, request),
      0,
      [],
    );
  });
});
