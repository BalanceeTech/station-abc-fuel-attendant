const base = (process.env.CHORD_BASE_URL || "https://api.chordhq.xyz").replace(/\/$/, "");
const h = { Authorization: "Bearer " + process.env.CHORD_API_KEY };
const j = await (await fetch(`${base}/v1/threads?workspace_id=${process.env.CHORD_WORKSPACE_ID}&limit=20`, { headers: h })).json();
const threads: any[] = Array.isArray(j) ? j : j.data ?? j.items ?? j.threads ?? [];
for (const t of threads.sort((a, b) => b.created_at - a.created_at).slice(0, 8)) {
  console.log(`\n=== thread ${t.id} | ${t.channel_id} | participant ${t.channel_participant_id} | teammate ${t.teammate_id?.slice(0, 8)} | ${t.control_state} | ${new Date(t.created_at).toISOString()}`);
  const tj = await (await fetch(`${base}/v1/threads/${t.id}/turns?limit=30`, { headers: h })).json();
  const turns: any[] = Array.isArray(tj) ? tj : tj.data ?? tj.items ?? tj.turns ?? [];
  for (const u of turns.sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))) {
    const who = u.sender?.kind ?? u.direction ?? "?";
    const text = (u.text ?? u.content ?? u.message ?? "").toString().replace(/\s+/g, " ").slice(0, 400);
    console.log(`  [${who}] ${text}`);
    const steps = u.steps ?? u.tool_calls ?? u.metadata?.steps;
    if (Array.isArray(steps)) for (const s of steps) console.log(`     ↳ ${s.tool_name ?? s.title}: ${s.success === false ? "FAIL " : ""}${String(s.result ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
  }
}
