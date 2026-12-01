// The issue forms (.github/ISSUE_TEMPLATE/). What is pinned: the bug form's
// required version field says where each route the form lists finds its
// version, including the routes that have no `qcr` to run `qcr version` with.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Field {
  type: string;
  id?: string;
  attributes: { label: string; description?: string; options?: string[] };
  validations?: { required?: boolean };
}
const bug = parse(readFileSync(join(root, ".github", "ISSUE_TEMPLATE", "bug.yml"), "utf8")) as {
  body: Field[];
};
const field = (id: string): Field => bug.body.find((f) => f.id === id)!;

describe("bug.yml", () => {
  // MUTATION: put "The output of `qcr version`." back as the whole
  // description — the pi plugin and the Action have no answer and this fails.
  it("asks every route it lists for its version, the ones without qcr included", () => {
    const version = field("version");
    expect(version.validations?.required).toBe(true);
    const asks = version.attributes.description!;
    expect(asks).toContain("`qcr version`");
    const routes = field("route").attributes.options!;
    // the routes that install no `qcr` of their own
    const noQcr = routes.filter((r) => !/qcr|clone/i.test(r));
    expect(noQcr).toEqual(["pi plugin", "GitHub Action"]);
    for (const route of noQcr) expect(asks, route).toContain(route);
    expect(asks).toContain("`pi --version`");
    expect(asks).toContain("`pi list`");
    expect(asks).toContain("`uses:`");
  });
});
