import { createHash } from "node:crypto";
import { store, readAll, update } from "./db.mjs";
import { newId, purge, randomToken, safeEqual } from "./util.mjs";
import SEED from "./team-seed.mjs";

// Staff profiles and accounts.
//
// A profile is what visitors see on the About page and at /team/<slug>. A profile may or may
// not have an account:
//   status "profile"  shown on the website, no login
//   status "invited"  an administrator has invited them; they have not set a password yet
//   status "active"   they can log in with their email address and password
// visible: false hides a profile from the website (for example during leave) without deleting it.

const emailKey = (email) => createHash("sha256").update(String(email).trim().toLowerCase()).digest("hex");
const tokenHash = (t) => createHash("sha256").update(String(t)).digest("hex");
export const SETUP_DAYS = 7;

export const slugify = (name) => String(name).toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "staff";

// The first request ever creates the starting team. Other requests arriving at the same moment
// wait until it has finished, so nobody is shown (or caches) a half-built or empty team.
// If any staff record already exists, the team is never created again, whatever the marker says.
// (An earlier version wrote a marker without "done", which a later version read as a crashed
// seed and re-ran, so every person appeared twice. removeSeedDuplicates() repairs that.)
const hasStaff = async () => (await store("staff").list()).blobs.length > 0;

export async function ensureSeeded() {
  const meta = store("staff-meta");
  const seen = await meta.get("seeded", { type: "json" });
  if (seen?.done) return removeSeedDuplicates();
  if (await hasStaff()) {
    if (!seen) await meta.setJSON("seeded", { at: new Date().toISOString(), done: true }, { onlyIfNew: true });
    else if (Date.now() - Date.parse(seen.at) > 60000) await meta.setJSON("seeded", { ...seen, done: true });
    else return waitForSeed(meta);
    return removeSeedDuplicates();
  }
  if (!seen) {
    const lock = await meta.setJSON("seeded", { at: new Date().toISOString(), done: false }, { onlyIfNew: true });
    if (lock.modified) {
      const st = store("staff");
      const now = new Date().toISOString();
      await Promise.all(SEED.map((p, i) => {
        const id = newId();
        return st.setJSON(id, {
          id, slug: slugify(p.name), name: p.name, email: null, title: p.title, bio: p.bio || "", photo: p.photo,
          leader: Boolean(p.leader), order: i, visible: true, role: "staff", status: "profile", createdAt: now, updatedAt: now,
        });
      }));
      await meta.setJSON("seeded", { at: now, done: true });
      return;
    }
  }
  return waitForSeed(meta);
}

// Someone else is seeding: wait for them (up to about 8 seconds).
async function waitForSeed(meta) {
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const m = await meta.get("seeded", { type: "json" });
    if (!m || m.done) return;
    // A seed that started long ago and never finished (a crashed request) is finished here,
    // without creating anyone again if some records were already written.
    if (Date.now() - Date.parse(m.at) > 60000) {
      if (await hasStaff()) { await meta.setJSON("seeded", { ...m, done: true }); return; }
      await meta.delete("seeded"); return ensureSeeded();
    }
  }
}

// One-time repair: where the starting team was created more than once, keep one copy of each
// person and delete the rest. A copy someone has edited, invited or given a login is always kept
// (and preferred); only untouched starting copies are deleted. Records added by an administrator
// are never touched.
let dedupeChecked = false;
export async function removeSeedDuplicates() {
  if (dedupeChecked) return;
  const meta = store("staff-meta");
  if (await meta.get("dedupe-1")) { dedupeChecked = true; return; }
  const lock = await meta.setJSON("dedupe-1", { at: new Date().toISOString() }, { onlyIfNew: true });
  dedupeChecked = true;
  if (!lock.modified) return;
  const st = store("staff");
  const list = await readAll(st);
  // Records written by a seed share one createdAt with many others.
  const batch = new Map();
  for (const r of list) batch.set(r.createdAt, (batch.get(r.createdAt) || 0) + 1);
  const fromSeed = (r) => batch.get(r.createdAt) >= Math.min(5, SEED.length);
  const identity = (r) => {
    const i = SEED.findIndex((p) => p.name === r.name || (p.photo && p.photo === r.photo) || slugify(p.name) === String(r.slug).replace(/-\d+$/, ""));
    return i < 0 ? null : i;
  };
  const untouched = (r) => r.status === "profile" && !r.email && r.updatedAt === r.createdAt;
  const groups = new Map();
  for (const r of list) {
    if (!fromSeed(r)) continue;
    const k = identity(r);
    if (k === null) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  let removed = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const score = (r) => (r.email ? 4 : 0) + (r.status !== "profile" ? 4 : 0) + (untouched(r) ? 0 : 2);
    g.sort((x, y) => score(y) - score(x) || String(x.createdAt).localeCompare(String(y.createdAt)));
    for (const r of g.slice(1)) if (untouched(r)) { await st.delete(r.id); removed++; }
  }
  await meta.setJSON("dedupe-1", { at: new Date().toISOString(), removed });
  if (removed) await purge(["staff"]);
}

export async function getStaff(id) {
  if (!id || !/^[a-f0-9-]{36}$/.test(id)) return null;
  return store("staff").get(id, { type: "json" });
}

export async function allStaff() {
  await ensureSeeded();
  const list = await readAll(store("staff"));
  return list.sort((a, b) => (b.leader - a.leader) || (a.order - b.order) || a.name.localeCompare(b.name));
}

export async function findByEmail(email) {
  if (!email) return null;
  const ref = await store("staff-email").get(emailKey(email), { type: "json" });
  return ref ? getStaff(ref.id) : null;
}

// Claims an email address for one profile. Fails if another profile already has it.
export async function claimEmail(email, id) {
  const res = await store("staff-email").setJSON(emailKey(email), { id }, { onlyIfNew: true });
  if (res.modified) return true;
  const ref = await store("staff-email").get(emailKey(email), { type: "json" });
  if (ref?.id === id) return true;
  // A leftover claim pointing at a deleted profile can be taken over.
  if (ref && !(await getStaff(ref.id))) { await store("staff-email").setJSON(emailKey(email), { id }); return true; }
  return false;
}
export const releaseEmail = (email) => email ? store("staff-email").delete(emailKey(email)) : null;

export async function uniqueSlug(name, exceptId) {
  const list = await readAll(store("staff"));
  const base = slugify(name);
  let slug = base, n = 2;
  while (list.some((s) => s.slug === slug && s.id !== exceptId)) slug = `${base}-${n++}`;
  return slug;
}

export const photoUrl = (s, small) => {
  if (!s.photo) return null;
  if (s.photo.startsWith("/")) return s.photo;
  return `/api/image?id=${s.photo}${small ? "&size=sm" : ""}`;
};

// What the public may see.
export const publicView = (s) => ({ slug: s.slug, name: s.name, title: s.title, bio: s.bio || "", photoUrl: photoUrl(s, true), photoFull: photoUrl(s), leader: Boolean(s.leader) });

// What an administrator sees in the Team tab: everything except secrets.
export const adminView = (s) => ({
  id: s.id, slug: s.slug, name: s.name, email: s.email, title: s.title, bio: s.bio || "", photoUrl: photoUrl(s, true), leader: Boolean(s.leader),
  order: s.order, visible: s.visible !== false, role: s.role, status: s.status, lastLoginAt: s.lastLoginAt || null,
  setupExpires: s.setupExpires || null, createdAt: s.createdAt, updatedAt: s.updatedAt,
});

// A one-time link for setting a password (an invitation, or a reset). Only a hash of the
// token is stored, so the link can't be rebuilt from the database.
export async function issueSetupLink(id, purpose, origin) {
  const token = randomToken();
  const s = await update(store("staff"), id, (r) => r ? {
    ...r, setupHash: tokenHash(token), setupPurpose: purpose, setupExpires: new Date(Date.now() + SETUP_DAYS * 86400e3).toISOString(),
    status: r.status === "active" ? "active" : "invited",
  } : undefined);
  if (!s) return null;
  return { staff: s, url: `${origin}/admin.html?setup=${id}.${token}` };
}

export async function checkSetupLink(t) {
  const [id, token] = String(t || "").split(".");
  const s = await getStaff(id);
  if (!s || !s.setupHash || !token || !safeEqual(s.setupHash, tokenHash(token))) return null;
  if (!(new Date(s.setupExpires) > new Date())) return null;
  return s;
}
