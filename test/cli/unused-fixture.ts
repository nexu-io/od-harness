import { repo } from "./repo-fixture.ts";

export function setup(): string {
  repo.write(
    "package.json",
    JSON.stringify({
      name: "app",
      private: true,
      type: "module",
      main: "src/index.ts",
      dependencies: { "left-pad": "1.3.0" },
    }),
  );
  repo.write("src/index.ts", 'import { used } from "./lib/a.ts";\nconsole.log(used);\n');
  repo.write("src/lib/a.ts", "export const used = 1;\nexport const stale = 2;\n");
  repo.write("src/orphan.ts", "export const orphan = 1;\n");
  return repo.commit("base");
}
