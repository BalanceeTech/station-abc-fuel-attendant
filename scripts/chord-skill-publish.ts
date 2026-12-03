/**
 * Publish skill/station-abc-fuel-attendant to the Chord teammate as a new version.
 *
 *   npm run chord:skill
 *
 * Reads CHORD_API_KEY and CHORD_TEAMMATE_ID from .env. Saves a draft with every file in the
 * skill folder (same paths as the original ZIP upload), then publishes it. Chord keeps every
 * earlier version, so this can be rolled back from the teammate's Skills panel.
 */
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const base = (process.env.CHORD_BASE_URL ?? "https://api.chordhq.xyz").replace(/\/$/, "");
const key = process.env.CHORD_API_KEY;
const teammate = process.env.CHORD_TEAMMATE_ID;
if (!key || !teammate) throw new Error("CHORD_API_KEY and CHORD_TEAMMATE_ID must be set in .env");
const SKILL_DIR = "skill";
const SKILL_NAME = "station-abc-fuel-attendant";

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = text;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  if (res.status >= 300) throw new Error(`${method} ${path} → HTTP ${res.status}\n${JSON.stringify(json, null, 2)}`);
  return json;
};

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    if (f.startsWith(".")) return [];
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const files = walk(join(SKILL_DIR, SKILL_NAME)).map((p) => {
  const content = readFileSync(p, "utf8");
  return {
    path: relative(SKILL_DIR, p).split("\\").join("/"),
    content,
    media_type: "text/markdown",
    sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    size_bytes: Buffer.byteLength(content, "utf8"),
  };
});

const list = await api("GET", `/v1/teammates/${teammate}/skills`);
const skills: any[] = list.skills ?? list.data ?? [];
const skill =
  skills.find((s) => (s.entrypoint ?? "").startsWith(`${SKILL_NAME}/`)) ??
  skills.find((s) => /station abc|fuel/i.test(s.name ?? ""));
if (!skill) throw new Error(`No existing skill like ${SKILL_NAME} on this teammate. Skills: ${skills.map((s) => s.name).join(", ")}`);
const id = skill.id ?? skill.skill_id;
console.log(`Skill: ${skill.name} (${id}), version ${skill.version}, entrypoint ${skill.entrypoint}`);

const draft = await api("PUT", `/v1/teammates/${teammate}/skills/${id}/draft`, {
  expected_version: skill.version,
  name: skill.name,
  entrypoint: skill.entrypoint ?? `${SKILL_NAME}/SKILL.md`,
  files,
  idempotency_key: randomUUID(),
});
const v = draft.version ?? draft.skill?.version ?? draft.data?.version ?? skill.version;
console.log(`✓ Draft saved (${files.length} files), version ${v}`);

const pub = await api("POST", `/v1/teammates/${teammate}/skills/${id}/publish`, {
  expected_version: v,
  idempotency_key: randomUUID(),
  summary: "Per-tool identity; no placeholder phone; don't correct greetings; console-chat handling",
});
console.log(`✓ Published. ${JSON.stringify({ version: pub.version ?? pub.skill?.version, revision: pub.revision_id ?? pub.skill?.published_revision_id })}`);
