import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { createRepo, type TempRepo } from "./repo.ts";

// Each Vitest file owns a pristine template. Its serial cases get separate writable copies.
let template: TempRepo;
export let repo: TempRepo;

beforeAll(() => {
  template = createRepo();
});
afterAll(() => template.cleanup());

beforeEach(() => {
  repo = createRepo(template);
});
afterEach(() => repo.cleanup());
