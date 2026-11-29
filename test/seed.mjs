// Reproduces the production upgrade that showed every staff member twice, and checks the repair.
process.env.WOFHRAD_MEMORY_DB = "1";
const { store } = await import("../netlify/lib/db.mjs");
const SEED = (await import("../netlify/lib/team-seed.mjs")).default;
const { allStaff } = await import("../netlify/lib/staff.mjs");
const { purged } = await import("../netlify/lib/util.mjs");
let pass = 0, fail = 0;
const ok = (c, l) => { c ? pass++ : fail++; console.log(c ? "ok  :" : "FAIL:", l); };

const st = store("staff"), meta = store("staff-meta");
const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const seedBatch = async (at) => {
  for (const [i, p] of SEED.entries()) {
    const id = crypto.randomUUID();
    await st.setJSON(id, { id, slug: slug(p.name), name: p.name, email: null, title: p.title, bio: "", photo: p.photo,
      leader: Boolean(p.leader), order: i, visible: true, role: "staff", status: "profile", createdAt: at, updatedAt: at });
  }
};

// The old version: a team seeded, with a marker that has no "done" flag, written long ago.
await seedBatch("2026-11-20T10:00:00.000Z");
await meta.setJSON("seeded", { at: "2026-11-20T10:00:00.000Z" });
let list = await Promise.all(Array.from({ length: 4 }, () => allStaff()));
ok(list.every((l) => l.length === SEED.length), `upgrading from the old marker does not create the team again (got ${list.map((l) => l.length).join(",")})`);
ok((await meta.get("seeded", { type: "json" })).done === true, "the old marker is marked finished");

// The state production was left in: a second copy, one copy of one person edited by an admin,
// and a person the admin added afterwards.
const first = (await allStaff())[0];
await seedBatch("2026-11-29T19:20:00.000Z");
const copies = (await store("staff").list()).blobs.length;
ok(copies === SEED.length * 2, "the test starts with every person twice");
const all = await Promise.all((await st.list()).blobs.map((b) => st.get(b.key, { type: "json" })));
const second = all.find((r) => r.name === first.name && r.createdAt.startsWith("2026-11-29"));
await st.setJSON(second.id, { ...second, email: "lead@example.org", status: "invited", updatedAt: "2026-11-29T20:00:00.000Z" });
const added = crypto.randomUUID();
await st.setJSON(added, { id: added, slug: "new-person", name: "New Person", title: "Officer", status: "profile", email: null, visible: true, order: 99, leader: false, createdAt: "2026-11-29T21:00:00.000Z", updatedAt: "2026-11-29T21:00:00.000Z" });
await meta.delete("dedupe-1");
const { removeSeedDuplicates } = await import("../netlify/lib/staff.mjs?again");
await removeSeedDuplicates();
const after = await Promise.all((await st.list()).blobs.map((b) => st.get(b.key, { type: "json" })));
const names = after.map((r) => r.name);
ok(new Set(names).size === names.length, `each person appears once after the repair (${after.length} records)`);
ok(after.length === SEED.length + 1, "the person added by the admin is kept");
ok(after.some((r) => r.id === second.id && r.email === "lead@example.org"), "the edited, invited copy is the one kept");
ok(purged.some((t) => t.includes("staff")), "the cached team list is cleared");
await removeSeedDuplicates();
ok((await st.list()).blobs.length === SEED.length + 1, "the repair runs once and changes nothing more");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
