// Re-export typescript-eslint's parser. This package exists only so that the parser resolves its
// `typescript` peer to TypeScript 6: typescript-estree 8.74 supports TypeScript < 6.1, and the
// root uses TypeScript 7.0, whose npm package has no compiler API. Used by the RuleTester suite.
import * as parser from "@typescript-eslint/parser";

export default parser;
