// od/no-shell-imports-product: a shell file statically imports from a product directory.
// Which paths are shell and which are product is configured per repository (rule options).
import path from "node:path";
import type { TSESTree } from "@typescript-eslint/types";
import { docsUrl, message } from "../meta.ts";
import type { RuleContext, RuleListener, RuleModule } from "../types.ts";
import { compilePathPatterns, repoRelativePath } from "../utils/paths.ts";

const RULE = "no-shell-imports-product";

interface Options {
  shell?: string[];
  product?: string[];
  aliases?: Record<string, string>;
}

type ImportLike =
  | TSESTree.ImportDeclaration
  | TSESTree.ExportNamedDeclaration
  | TSESTree.ExportAllDeclaration;

function isTypeOnly(node: ImportLike): boolean {
  if (node.type === "ImportDeclaration") {
    if (node.importKind === "type") return true;
    return (
      node.specifiers.length > 0 &&
      node.specifiers.every((s) => s.type === "ImportSpecifier" && s.importKind === "type")
    );
  }
  if (node.exportKind === "type") return true;
  if (node.type === "ExportNamedDeclaration") {
    return node.specifiers.length > 0 && node.specifiers.every((s) => s.exportKind === "type");
  }
  return false;
}

/**
 * Aliases match whole path segments: `@` matches `@` and `@/x` but not the package `@scope/x`;
 * a prefix that ends in `/` (`@/`) matches what starts with it.
 */
function aliasMatches(spec: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return spec.startsWith(prefix);
  return spec === prefix || spec.startsWith(`${prefix}/`);
}

/** `./studio/src/` is written for `studio/src/`: paths are repo-relative either way. */
function repoPattern(pattern: string): string {
  return pattern.replace(/^(?:\.\/)+/, "");
}

/** Bundler queries name the same module: `./a.svg?url`, `./shader.glsl?raw` → the path alone. */
function withoutQuery(spec: string): string {
  const query = spec.indexOf("?");
  return query === -1 ? spec : spec.slice(0, query);
}

export const noShellImportsProduct: RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow shell files from statically importing product directories",
      url: docsUrl(RULE),
    },
    schema: [
      {
        type: "object",
        properties: {
          shell: { type: "array", items: { type: "string" } },
          product: { type: "array", items: { type: "string" } },
          aliases: { type: "object", additionalProperties: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      shellImportsProduct: message(RULE, {
        violation: "shell file imports product code from {{target}}.",
        fix: "reach the product through the product registry (a lazy `import()` in the registry entry) and the shared contract or shell SDK; shell code must not name product paths.",
        exemption:
          "inline disable comments are rejected. Known edges during the migration stay in oxlint-suppressions.json until the boundary work removes them; the shell/product split itself is the `shell` and `product` options in the lint config (owner review).",
      }),
    },
  },
  create(context: RuleContext): RuleListener {
    const options = (context.options[0] ?? {}) as Options;
    if (!options.shell?.length || !options.product?.length) return {};
    const isShell = compilePathPatterns(options.shell.map(repoPattern));
    const isProduct = compilePathPatterns(options.product.map(repoPattern));
    const rel = repoRelativePath(context);
    // A file is shell when it matches `shell` and is not itself inside a product directory.
    if (!isShell(rel) || isProduct(rel)) return {};
    const dir = path.posix.dirname(rel);
    const aliases = Object.entries(options.aliases ?? {}).toSorted(
      (a, b) => b[0].length - a[0].length,
    );

    function resolve(spec: string): string | null {
      if (spec.startsWith(".")) return path.posix.join(dir, spec);
      for (const [prefix, target] of aliases) {
        // Joined as path segments, so `"@/": "studio/src"` and `"@": "studio/src/"` both work.
        if (aliasMatches(spec, prefix)) return path.posix.join(target, spec.slice(prefix.length));
      }
      return null;
    }

    function check(node: ImportLike): void {
      if (!node.source || typeof node.source.value !== "string" || isTypeOnly(node)) return;
      const target = resolve(withoutQuery(node.source.value));
      if (target !== null && isProduct(target)) {
        context.report({ node, messageId: "shellImportsProduct", data: { target } });
      }
    }

    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
    };
  },
};
