import { expect, it } from "vitest";
import { runOpenApiCompat } from "../../src/cli/openapi-compat.ts";
import { createRepo } from "./repo.ts";

const shared = `openapi: 3.1.0
info: {title: Demo, version: '1'}
components:
  schemas:
    Common:
      properties:
        utm_medium: {type: string}
paths:
  /items:
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Common'
              properties:
                utm_medium: {enum: [email]}
      responses: {'200': {description: ok}}
    put:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/Common'
              properties:
                utm_medium: {enum: [sms]}
      responses: {'200': {description: ok}}
`;

function diagnostics(head: string) {
  const repo = createRepo();
  try {
    repo.write(
      ".harness/config.json",
      JSON.stringify({ openapiCompat: { specs: ["spec.yaml"], openEnumFields: ["utm_*"] } }),
    );
    repo.write("spec.yaml", head.replaceAll(/enum: \[\w+\]/g, "type: string"));
    const base = repo.commit("base");
    repo.write("spec.yaml", head);
    return runOpenApiCompat({ cwd: repo.dir, base }).diagnostics;
  } finally {
    repo.cleanup();
  }
}

it("locates 3.1 enum constraints beside each operation's reference to the same schema", () => {
  expect(diagnostics(shared)).toMatchObject([
    { line: 17, rule: "openapi-compat/narrowed-request-to-enum" },
    { line: 26, rule: "openapi-compat/narrowed-request-to-enum" },
    { line: 17, rule: "openapi-compat/closed-enum-on-open-field" },
    { line: 26, rule: "openapi-compat/closed-enum-on-open-field" },
  ]);
});

it("keeps the shared enum location when siblings only provide types", () => {
  const head = shared
    .replaceAll(/enum: \[\w+\]/g, "type: string")
    .replace("type: string", "enum: [email]");
  expect(diagnostics(head).map((item) => item.line)).toEqual([7, 7, 7, 7]);
});

it("falls back to each operation's schema for ambiguous 3.1 enums and ignores 3.0 siblings", () => {
  const head = shared.replace("type: string", "enum: [email]").replace("[sms]", "[email]");
  expect(diagnostics(head).map((item) => item.line)).toEqual([14, 23, 14, 23]);
  expect(diagnostics(head.replace("3.1.0", "3.0.3")).map((item) => item.line)).toEqual([
    7, 7, 7, 7,
  ]);
});

it("does not redirect a local constraint to a different operation", () => {
  const head = `openapi: 3.1.0
paths:
  /a:
    post:
      requestBody:
        content:
          application/json:
            schema:
              properties:
                utm_medium: {type: string}
  /b:
    post:
      requestBody:
        content:
          application/json:
            schema:
              $ref: '#/paths/~1a/post/requestBody/content/application~1json/schema'
              properties:
                utm_medium: {enum: [email]}
`;
  expect(diagnostics(head).map((item) => item.line)).toEqual([19, 19]);
  expect(diagnostics(head.replace("3.1.0", "3.0.3"))).toEqual([]);
});
