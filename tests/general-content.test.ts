import { describe, expect, it } from "vitest";
import raw from "../src/data/bank.json";
import revision from "../server/content-revisions/2026.12.04-general.1.json";
import fingerprints from "../src/data/general-revision.json";
import { generalizeContent } from "../src/data/general-content";
import type { Bank } from "../src/domain/types";

const bundled = () => structuredClone(raw) as unknown as Bank;
function oldBank() {
  const bank = bundled();
  const changed = new Set<string>();
  for (const patch of revision.patches) {
    const item = (bank as any)[patch.entity].find(
      (item: any) => item.id === patch.id,
    );
    const parent = patch.path
      .slice(0, -1)
      .reduce((value: any, key) => value[key], item);
    parent[patch.path.at(-1)!] = structuredClone(patch.before);
    if (patch.entity === "questions") changed.add(patch.id);
  }
  for (const id of changed) {
    const item = bank.questions.find((item) => item.id === id)!;
    item.version = (item.version || 2) - 1;
  }
  bank.version = "2026.11.23-quality.2";
  return bank;
}

describe("generic content for existing offline caches", () => {
  it("upgrades every known old field with the same question versions and IDs", async () => {
    const old = oldBank();
    const before = structuredClone(old);
    expect(await generalizeContent(old)).toEqual(bundled());
    expect(old).toEqual(before);
    expect(fingerprints.patches).toHaveLength(revision.patches.length);
    expect(
      fingerprints.patches.every((patch) => !Object.hasOwn(patch, "before")),
    ).toBe(true);
  });
  it("preserves edited fields and additional public questions", async () => {
    const old = oldBank();
    const patch = revision.patches.find(
      (patch) => patch.entity === "questions",
    )!;
    const item = old.questions.find((item) => item.id === patch.id)!;
    const parent = patch.path
      .slice(0, -1)
      .reduce((value: any, key) => value[key], item);
    parent[patch.path.at(-1)!] = "维护者已经独立修订的内容。";
    const extra = {
      ...structuredClone(old.questions[0]!),
      id: "public:extra",
      prompt: "额外公开题目",
    };
    old.questions.push(extra);
    const next = await generalizeContent(old);
    const actual = next.questions.find((item) => item.id === patch.id)!;
    expect(patch.path.reduce((value: any, key) => value[key], actual)).toBe(
      "维护者已经独立修订的内容。",
    );
    expect(next.questions.at(-1)).toEqual(extra);
    expect(next.questions.map((item) => item.id)).toEqual(
      old.questions.map((item) => item.id),
    );
  });
  it("does not change an already current bank on repeated restoration", async () => {
    const current = bundled();
    const once = await generalizeContent(current);
    expect(await generalizeContent(once)).toEqual(current);
  });
});
