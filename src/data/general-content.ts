import bundled from "./bank.json";
import revision from "./general-revision.json";
import type { Bank } from "../domain/types";

type Entity = "questions" | "coverage" | "groups" | "chains" | "topics";
type RecordValue = Record<string, any>;
const entities: Entity[] = [
  "questions",
  "coverage",
  "groups",
  "chains",
  "topics",
];
const fingerprint = async (value: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
};

/** Upgrade known old cached fields without shipping personal before-values to the browser. */
export async function generalizeContent(source: Bank): Promise<Bank> {
  const next = structuredClone(source);
  const targets = new Map(
    entities.map((entity) => [
      entity,
      new Map(
        (Array.isArray(next[entity])
          ? (next[entity] as RecordValue[])
          : []
        ).map((item) => [item.id, item]),
      ),
    ]),
  );
  const references = new Map(
    entities.map((entity) => [
      entity,
      new Map(
        (bundled[entity] as RecordValue[]).map((item) => [item.id, item]),
      ),
    ]),
  );
  const changedQuestions = new Set<string>();
  let changed = false;
  for (const patch of revision.patches) {
    const entity = patch.entity as Entity;
    const target = targets.get(entity)?.get(patch.id);
    const reference = references.get(entity)?.get(patch.id);
    const key = patch.path.at(-1)!;
    const parent = patch.path
      .slice(0, -1)
      .reduce((value: any, part) => value?.[part], target);
    const after = patch.path.reduce(
      (value: any, part) => value?.[part],
      reference,
    );
    if (
      !parent ||
      after === undefined ||
      parent[key] === undefined ||
      JSON.stringify(parent[key]) === JSON.stringify(after)
    )
      continue;
    if ((await fingerprint(parent[key])) !== patch.beforeHash) continue;
    parent[key] = structuredClone(after);
    changed = true;
    if (entity === "questions") changedQuestions.add(patch.id);
  }
  for (const id of changedQuestions) {
    const question = targets.get("questions")!.get(id)!;
    const reference = references.get("questions")!.get(id)!;
    question.version = Math.max(
      (question.version || 1) + 1,
      reference.version || 1,
    );
  }
  if (changed) next.version = revision.bankVersion;
  return next;
}
