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

afterEach(() => {
  while (repos.length > 0) repos.pop()?.cleanup();
  vi.restoreAllMocks();
});

const BASE_SPEC = {
  openapi: "3.1.0",
  info: { title: "Orders", version: "1.0.0" },
  paths: {
    "/v1/orders": {
      post: {
        parameters: [
          {
            name: "locale",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["en", "ja"] },
          },
        ],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateOrderRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrderResponse" },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      CreateOrderRequest: {
        type: "object",
        required: ["planId"],
        properties: {
          planId: { type: "string", minLength: 1, maxLength: 64 },
          quantity: { type: "integer", minimum: 1, maximum: 10 },
          channel: { type: "string", enum: ["web", "ios"] },
          note: { type: ["string", "null"] },
          utm_source: { type: "string" },
        },
      },
      OrderResponse: {
        type: "object",
        required: ["id", "status"],
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: ["pending", "paid"] },
        },
      },
    },
  },
};

function cloneBase(): typeof BASE_SPEC {
  return structuredClone(BASE_SPEC);
}

describe("openapi diff engine", () => {
  it("reports backward-incompatible request and response changes", () => {
    const head = cloneBase();
    const post = head.paths["/v1/orders"].post;
    post.parameters[0]!.required = true;
    post.requestBody.required = true;
    const req = head.components.schemas.CreateOrderRequest as Record<string, unknown>;
    req.required = ["planId", "coupon"];
    const props = req.properties as Record<string, Record<string, unknown>>;
    props.coupon = { type: "string" };
    props.planId = { type: "string", minLength: 3, maxLength: 32 };
    props.channel = { type: "string", enum: ["web"] };
    props.note = { type: "string" };
    req.additionalProperties = false;

    const res = head.components.schemas.OrderResponse as Record<string, unknown>;
    res.required = ["id"];
    const resProps = res.properties as Record<string, Record<string, unknown>>;
    resProps.id = { type: ["string", "null"] };

    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(BASE_SPEC), "base.json"),
      parseOpenApiDocument(JSON.stringify(head), "head.json"),
    );
    const rules = new Set(findings.filter((f) => f.direction === "backward").map((f) => f.rule));
    expect(rules.has("param-became-required")).toBe(true);
    expect(rules.has("request-body-became-required")).toBe(true);
    expect(rules.has("added-required-request-property")).toBe(true);
    expect(rules.has("removed-request-enum")).toBe(true);
    expect(rules.has("request-became-non-nullable")).toBe(true);
    expect(rules.has("tightened-request-constraint")).toBe(true);
    expect(rules.has("response-property-became-optional")).toBe(true);
    expect(rules.has("response-became-nullable")).toBe(true);
  });

  it("reports rollout-sensitive additions as forward notices without backward errors", () => {
    const head = cloneBase();
    const post = head.paths["/v1/orders"].post;
    (post.parameters as Record<string, unknown>[]).push({
      name: "dryRun",
      in: "query",
      required: false,
      schema: { type: "boolean" },
    });
    head.components.schemas.CreateOrderRequest.properties.channel.enum.push("desktop");
    head.components.schemas.OrderResponse.properties.status.enum.push("refunded");
    (head.paths as Record<string, unknown>)["/v1/orders/preview"] = {
      post: { responses: { "200": { description: "ok" } } },
    };

    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(BASE_SPEC), "base.json"),
      parseOpenApiDocument(JSON.stringify(head), "head.json"),
    );
    expect(findings.filter((f) => f.direction === "backward")).toEqual([]);
    const forwardRules = new Set(
      findings.filter((f) => f.direction === "forward").map((f) => f.rule),
    );
    expect(forwardRules).toEqual(
      new Set(["added-path", "added-request-param", "added-request-enum", "added-response-enum"]),
    );
  });

  it("resolves allOf schemas and recursive $ref cycles without failing", () => {
    const base = {
      openapi: "3.0.3",
      paths: {
        "/v1/nodes": {
          get: {
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/Node" } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          BaseNode: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
          Node: {
            allOf: [
              { $ref: "#/components/schemas/BaseNode" },
              { type: "object", properties: { child: { $ref: "#/components/schemas/Node" } } },
            ],
          },
        },
      },
    };
    const head = structuredClone(base);
    delete (head.components.schemas.BaseNode.properties as Record<string, unknown>).id;
    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(base), "base.json"),
      parseOpenApiDocument(JSON.stringify(head), "head.json"),
    );
    expect(findings.some((f) => f.rule === "removed-response-property")).toBe(true);
  });

  it("flags closed enums on configured openEnumFields patterns", () => {
    const head = cloneBase();
    (
      head.components.schemas.CreateOrderRequest.properties.utm_source as Record<string, unknown>
    ).enum = ["google", "direct"];
    const findings = diffOpenApi(
      parseOpenApiDocument(JSON.stringify(BASE_SPEC), "base.json"),
      parseOpenApiDocument(JSON.stringify(head), "head.json"),
      ["utm_*"],
    );
    expect(
      findings.some((f) => f.direction === "open-enum" && f.rule === "closed-enum-on-open-field"),
    ).toBe(true);
  });
});

describe("od-harness openapi-compat CLI", () => {
  it("supports YAML specs, shadow mode, enforce mode, and JSON/GitHub output", () => {
    const repo = makeRepo();
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        openapiCompat: {
          mode: "shadow",
          openEnumFields: ["utm_*"],
          specs: [{ id: "orders", path: "specs/orders.yaml" }],
        },
      }),
    );
    repo.write(
      "specs/orders.yaml",
      [
        "openapi: '3.0.3'",
        "paths:",
        "  /v1/orders:",
        "    get:",
        "      responses:",
        "        '200':",
        "          description: ok",
        "    delete:",
        "      responses:",
        "        '204':",
        "          description: deleted",
      ].join("\n") + "\n",
    );
    const base = repo.commit("base");

    repo.write(
      "specs/orders.yaml",
      [
        "openapi: '3.0.3'",
        "paths:",
        "  /v1/orders:",
        "    get:",
        "      responses:",
        "        '200':",
        "          description: ok",
      ].join("\n") + "\n",
    );

    const shadow = runOpenApiCompat({ cwd: repo.dir, base });
    expect(shadow.ok).toBe(true);
    expect(shadow.diagnostics).toHaveLength(1);
    expect(shadow.diagnostics[0]?.severity).toBe("notice");
    expect(shadow.diagnostics[0]?.message).toContain("[shadow]");

    const enforced = runOpenApiCompat({ cwd: repo.dir, base, mode: "enforce" });
    expect(enforced.ok).toBe(false);
    expect(enforced.diagnostics[0]?.severity).toBe("error");
    expect(enforced.diagnostics[0]?.rule).toBe("openapi-compat/removed-operation");

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const code = main(
      ["openapi-compat", "--base", base, "--mode", "enforce", "--format", "json"],
      repo.dir,
    );
    expect(code).toBe(1);
    const report = JSON.parse(logs.join("\n")) as { ok: boolean; diagnostics: { rule: string }[] };
    expect(report.ok).toBe(false);
    expect(report.diagnostics[0]?.rule).toBe("openapi-compat/removed-operation");
  });

  it("follows git renames and reports deleted specs", () => {
    const repo = makeRepo();
    repo.write("specs/old.json", JSON.stringify(BASE_SPEC, null, 2));
    const base = repo.commit("base");

    repo.move("specs/old.json", "specs/orders.json");
    const head = cloneBase();
    head.components.schemas.CreateOrderRequest.properties.channel.enum.push("android");
    repo.write("specs/orders.json", JSON.stringify(head, null, 2));
    repo.stage("specs/orders.json");

    const moved = runOpenApiCompat({ cwd: repo.dir, base, specs: ["specs/orders.json"] });
    expect(moved.ok).toBe(true);
    expect(moved.diagnostics.map((d) => d.rule)).toEqual(["openapi-compat/added-request-enum"]);

    repo.remove("specs/orders.json");
    const removed = runOpenApiCompat({ cwd: repo.dir, base, specs: ["specs/old.json"] });
    expect(removed.ok).toBe(false);
    expect(removed.diagnostics[0]?.rule).toBe("openapi-compat/removed-spec");
  });

  it("runs inside od-harness verify when verify.openapiCompat is enabled", async () => {
    const repo = makeRepo();
    repo.write(
      ".harness/config.json",
      JSON.stringify({
        openapiCompat: {
          mode: "enforce",
          specs: ["specs/orders.json"],
        },
        verify: {
          lint: false,
          size: false,
          ratchet: false,
          openapiCompat: true,
        },
      }),
    );
    repo.write("specs/orders.json", JSON.stringify(BASE_SPEC, null, 2));
    const base = repo.commit("base");

    const broken = cloneBase();
    delete (broken.paths as Record<string, unknown>)["/v1/orders"];
    repo.write("specs/orders.json", JSON.stringify(broken, null, 2));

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

  it("returns exit code 2 on invalid arguments or malformed config", () => {
    const repo = makeRepo();
    repo.write("specs/orders.json", JSON.stringify(BASE_SPEC));
    const base = repo.commit("base");

    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(main(["openapi-compat"], repo.dir)).toBe(2);
    expect(main(["openapi-compat", "--base", base, "--merge-base", base], repo.dir)).toBe(2);
    expect(main(["openapi-compat", "--base", base, "--mode", "invalid"], repo.dir)).toBe(2);

    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["../escape.json"] } }),
    );
    expect(main(["openapi-compat", "--base", base], repo.dir)).toBe(2);
  });
});
