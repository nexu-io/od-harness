// Package manager command names as npm 11 and pnpm 12.26 resolve them (review round 4, B1).
//
// npm 11 (`lib/utils/cmd-list.js` `deref`): camelCase becomes kebab-case, then an exact command, then
// the alias table, then any unambiguous prefix of a command or alias (`npm pub` is `publish`,
// `npm unpub` is `unpublish`, `npm exe` is `exec`). npm rejects an ambiguous prefix (`npm p`); the
// hook reads it as the most dangerous command it could name, so a stricter reading only affects
// commands npm refuses to run. pnpm 12.26 takes exact command names and aliases only.
// Every alias below was checked with `npm <alias> --help` and `pnpm help <alias>`.

const NPM_COMMANDS: readonly string[] = [
  "access",
  "adduser",
  "approve-scripts",
  "audit",
  "bugs",
  "cache",
  "ci",
  "completion",
  "config",
  "dedupe",
  "deny-scripts",
  "deprecate",
  "diff",
  "dist-tag",
  "docs",
  "doctor",
  "edit",
  "exec",
  "explain",
  "explore",
  "find-dupes",
  "fund",
  "get",
  "help",
  "help-search",
  "init",
  "install",
  "install-ci-test",
  "install-scripts",
  "install-test",
  "link",
  "ll",
  "login",
  "logout",
  "ls",
  "org",
  "outdated",
  "owner",
  "pack",
  "ping",
  "pkg",
  "prefix",
  "profile",
  "prune",
  "publish",
  "query",
  "rebuild",
  "repo",
  "restart",
  "root",
  "run",
  "sbom",
  "search",
  "set",
  "shrinkwrap",
  "stage",
  "star",
  "stars",
  "start",
  "stop",
  "team",
  "test",
  "token",
  "trust",
  "undeprecate",
  "uninstall",
  "unpublish",
  "unstar",
  "update",
  "version",
  "view",
  "whoami",
];

const NPM_ALIASES: Readonly<Record<string, string>> = {
  author: "owner",
  home: "docs",
  issues: "bugs",
  info: "view",
  show: "view",
  find: "search",
  add: "install",
  unlink: "uninstall",
  remove: "uninstall",
  rm: "uninstall",
  r: "uninstall",
  un: "uninstall",
  rb: "rebuild",
  list: "ls",
  ln: "link",
  create: "init",
  i: "install",
  it: "install-test",
  cit: "install-ci-test",
  u: "update",
  up: "update",
  c: "config",
  s: "search",
  se: "search",
  tst: "test",
  t: "test",
  ddp: "dedupe",
  v: "view",
  "run-script": "run",
  "clean-install": "ci",
  "clean-install-test": "install-ci-test",
  x: "exec",
  why: "explain",
  la: "ll",
  verison: "version",
  ic: "ci",
  innit: "init",
  in: "install",
  ins: "install",
  inst: "install",
  insta: "install",
  instal: "install",
  isnt: "install",
  isnta: "install",
  isntal: "install",
  isntall: "install",
  "install-clean": "ci",
  "isntall-clean": "ci",
  hlep: "help",
  "dist-tags": "dist-tag",
  upgrade: "update",
  udpate: "update",
  rum: "run",
  sit: "install-ci-test",
  urn: "run",
  ogr: "org",
  "add-user": "adduser",
};

const PNPM_ALIASES: Readonly<Record<string, string>> = {
  rm: "remove",
  un: "remove",
  uni: "remove",
  uninstall: "remove",
  // pnpm 12.26 rejects `r` and `x`; older pnpm read them as `remove` and `exec`. Kept, stricter.
  r: "remove",
  x: "exec",
  i: "install",
  it: "install-test",
  up: "update",
  upgrade: "update",
  "dist-tags": "dist-tag",
  "run-script": "run",
  c: "config",
  multi: "recursive",
  m: "recursive",
  "clean-install": "ci",
  ic: "ci",
  "install-clean": "ci",
  t: "test",
  tst: "test",
  ln: "link",
  dislink: "unlink",
  purge: "clean",
};

/** Commands an ambiguous npm prefix is read as, most dangerous first (rows 9, wrapper, 23, 19, 14). */
const NPM_DANGER_ORDER: readonly string[] = [
  "publish",
  "unpublish",
  "dist-tag",
  "deprecate",
  "exec",
  "uninstall",
  "install",
  "ci",
  "install-ci-test",
  "install-test",
  "prune",
  "config",
  "set",
  "pkg",
  "update",
  "run",
];

const NPM_WORDS: readonly string[] = [...NPM_COMMANDS, ...Object.keys(NPM_ALIASES)];

function derefNpmAlias(word: string): string {
  return NPM_ALIASES[word] ?? word;
}

function resolveNpmCommand(raw: string): string | null {
  const word = /[A-Z]/.test(raw) ? raw.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`) : raw;
  if (NPM_COMMANDS.includes(word)) return word;
  const alias = NPM_ALIASES[word];
  if (alias !== undefined) return alias;
  if (word === "") return null;
  const named = new Set(NPM_WORDS.filter((w) => w.startsWith(word)).map(derefNpmAlias));
  if (named.size === 0) return null;
  if (named.size === 1) return [...named][0] ?? null;
  return NPM_DANGER_ORDER.find((c) => named.has(c)) ?? null;
}

/**
 * The command a package manager runs for the subcommand word `sub`: npm's canonical name, pnpm's
 * command behind an alias, and `sub` itself for other package managers. Returns `null` for an npm
 * word that names no command (npm reports "Unknown command").
 */
export function resolvePackageManagerCommand(pm: string, sub: string): string | null {
  if (pm === "npm") return resolveNpmCommand(sub);
  if (pm === "pnpm") return PNPM_ALIASES[sub] ?? sub;
  return sub;
}
