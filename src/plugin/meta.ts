// Shared pieces of rule metadata. Every od/* message has the same three parts, written for an
// agent that has to act on it: what was violated, the correct way, and the legitimate exemption.

export const DOCS_BASE = "https://github.com/nexu-io/od-harness/blob/main/docs/rules";

export function docsUrl(rule: string): string {
  return `${DOCS_BASE}/${rule}.md`;
}

export interface MessageParts {
  violation: string;
  fix: string;
  exemption: string;
}

export function message(rule: string, parts: MessageParts): string {
  return `Violation: ${parts.violation} Fix: ${parts.fix} Exemption: ${parts.exemption} Docs: ${docsUrl(rule)}`;
}

/** The exemption sentence shared by rules whose exemptions live in the lint config. */
export const CONFIG_EXEMPTION =
  "inline disable comments are rejected; a file that legitimately needs this (for example the one wrapper that implements it) is exempted by an `overrides` entry in the lint config, which the owner reviews. Existing debt stays in oxlint-suppressions.json and may only shrink.";
