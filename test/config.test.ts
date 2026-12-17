import { readdirSync } from "node:fs";
import { assertType, describe, expect, expectTypeOf, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { presets, type OxlintConfig } from "../src/config.ts";
import plugin from "../src/plugin/index.ts";
import type { RuleOptions } from "../src/plugin/rule-options.ts";

it("exports a path for every preset JSON file", () => {
  const files = readdirSync(new URL("../presets/", import.meta.url), { withFileTypes: true });
  const paths = files
    .filter((file) => file.isFile() && file.name.endsWith(".json"))
    .map(({ name }) => [
      name.slice(0, -".json".length),
      `./node_modules/${manifest.name}/presets/${name}`,
    ]);
  expect(presets).toEqual(Object.fromEntries(paths));
});

// An inline snapshot of each schema's fields. Compare the expanded JSON schemas in Vitest
// and the corresponding TypeScript option types in `pnpm typecheck`.
const optionFields = {
  "no-api-path-literal": { prefixes: "stringArray", client: "string" },
  "no-cjk-literal": { ignoreFields: "stringArray", pattern: "string" },
  "no-commented-out-code": null,
  "no-constant-flag": { pattern: "string" },
  "no-error-message-match": {
    identifierPattern: "string",
    errorPattern: "string",
    trackAliases: "boolean",
  },
  "no-locale-branch": {
    ignoreFields: "stringArray",
    trackAliases: "boolean",
    aliasPattern: "string",
  },
  "no-process-env": {
    allowLauncherEnv: "boolean",
    requireLauncherEnvParameter: "boolean",
    registry: "string",
  },
  "no-product-literal": { products: "stringArray", accessors: "stringArray" },
  "no-product-token": { products: "stringArray", allow: "stringArray" },
  "no-raw-fetch": { client: "string" },
  "no-raw-storage": { wrapper: "string" },
  "no-shell-imports-product": {
    shell: "stringArray",
    product: "stringArray",
    aliases: "stringRecord",
  },
  "no-swallowed-catch": { allowPromisifiedProbes: "boolean", cleanupCallees: "stringArray" },
  "no-window-bus": { allowEvents: "stringArray" },
} as const;

type FieldValues = {
  string: string;
  boolean: boolean;
  stringArray: string[];
  stringRecord: Record<string, string>;
};

const fieldSchemas = {
  string: { type: "string" },
  boolean: { type: "boolean" },
  stringArray: { type: "array", items: { type: "string" } },
  stringRecord: { type: "object", additionalProperties: { type: "string" } },
} satisfies Record<keyof FieldValues, object>;

type SchemaFields = Record<string, keyof FieldValues>;

type OptionalFields<Fields extends SchemaFields> = {
  -readonly [Field in keyof Fields]?: FieldValues[Fields[Field]];
};

type OptionsFromSnapshot<Rules extends Record<string, SchemaFields | null>> = {
  -readonly [Name in keyof Rules]: Rules[Name] extends SchemaFields
    ? OptionalFields<Rules[Name]>
    : never;
};

describe("rule option schemas", () => {
  it("covers the same rules and options as RuleOptions", () => {
    expect(Object.keys(plugin.rules).toSorted()).toEqual(Object.keys(optionFields).toSorted());
    expectTypeOf<OptionsFromSnapshot<typeof optionFields>>().toEqualTypeOf<RuleOptions>();
  });

  it.each(Object.entries(optionFields))("matches the options for od/%s", (name, fields) => {
    const schema = plugin.rules[name]?.meta.schema;
    if (fields === null) {
      expect(schema).toStrictEqual([]);
      return;
    }
    const properties = Object.fromEntries(
      Object.entries(fields).map(([field, kind]) => [field, fieldSchemas[kind]]),
    );
    expect(schema).toStrictEqual([{ type: "object", properties, additionalProperties: false }]);
  });
});

describe("OxlintConfig types", () => {
  it("accepts JSON preset paths and rule options at both levels", () => {
    assertType<OxlintConfig>({
      extends: [presets.base, presets["platform-boundary"]],
      rules: {
        "od/no-cjk-literal": ["off"],
        "od/no-commented-out-code": "error",
        "od/no-shell-imports-product": [
          "error",
          { shell: ["studio/"], aliases: { "@/": "studio/" } },
        ],
      },
      overrides: [
        {
          files: ["**/*.generated.ts"],
          rules: {
            "od/no-commented-out-code": ["off"],
            "od/no-locale-branch": ["warn", { trackAliases: false }],
            "no-console": ["warn", { allow: ["warn"] }],
          },
        },
      ],
    });
  });

  it("rejects invalid options and severity levels at both levels", () => {
    assertType<OxlintConfig>({
      rules: {
        // @ts-expect-error This rule has no options.
        "od/no-commented-out-code": ["error", {}],
        // @ts-expect-error The wrapper option is a string.
        "od/no-raw-storage": ["error", { wrapper: true }],
        // @ts-expect-error The severity uses "warn".
        "od/no-process-env": "warning",
      },
      overrides: [
        {
          files: ["**/*.generated.ts"],
          rules: {
            // @ts-expect-error The trackAliases option is a boolean.
            "od/no-locale-branch": ["warn", { trackAliases: "yes" }],
            // @ts-expect-error The severity uses "error".
            "od/no-window-bus": ["fatal", { allowEvents: ["ready"] }],
          },
        },
      ],
    });
  });
});
