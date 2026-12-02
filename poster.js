/**
 * Instagram poster – publishes queued ReelOps posts from Firebase Realtime Database.
 * Enabled only when FIREBASE_SERVICE_ACCOUNT_PATH is set, so the uptime pinger keeps working without it.
 * Requires env: FIREBASE_SERVICE_ACCOUNT_PATH (service-account JSON file, e.g. a Render secret file at
 * /etc/secrets/firebase-service-account.json), FIREBASE_DATABASE_URL, APP_SECRET (same as ReelOps).
 *
 * Firebase layout (shared with ReelOps):
 *   reelops/posts/{id}     queue; status QUEUED -> PROCESSING -> CONTAINER_CREATED -> PUBLISHING -> PUBLISHED | FAILED
 *   reelops/accounts/{id}  { name, ig_user_id, access_token_ciphertext }
 *   reelops/workers/{name} { online, last_seen, activity, activity_at }
 */

const crypto = require("crypto");
const { initializeApp, cert } = require("firebase-admin/app");
const { getDatabase, ServerValue } = require("firebase-admin/database");

const WORKER = "render";
const GRAPH_BASE = `https://graph.instagram.com/${process.env.GRAPH_API_VERSION || "v22.0"}`;
const CHECK_EVERY_MS = 30 * 1000;
const MIN_PUBLISH_GAP_MS = Number(process.env.MIN_PUBLISH_GAP_MINUTES || 20) * 60 * 1000;
const STALE_CLAIM_MS = 30 * 60 * 1000;
const CONTAINER_POLL_MS = 10 * 1000;
const CONTAINER_TIMEOUT_MS = 15 * 60 * 1000;

function decryptSecret(value) {
  // Same format as ReelOps src/security.ts: base64url(iv).base64url(tag).base64url(ciphertext), AES-256-GCM, key = sha256(APP_SECRET).
  const [iv, tag, encrypted] = value.split(".");
  if (!iv || !tag || !encrypted) throw new Error("Invalid encrypted secret");
  const key = crypto.createHash("sha256").update(process.env.APP_SECRET).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
}

async function graph(path, token, body) {
  const response = await fetch(`${GRAPH_BASE}${path}`, body
    ? { method: "POST", body: new URLSearchParams({ ...body, access_token: token }) }
    : { headers: { Authorization: `Bearer ${token}` } });
  const payload = await response.json();
  if (!response.ok || payload.error) throw new Error(payload.error?.message || `Instagram API HTTP ${response.status}`);
  return payload;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[${new Date().toISOString()}] poster – ${message}`);
}

function start() {
  for (const name of ["FIREBASE_DATABASE_URL", "APP_SECRET"]) {
    if (!process.env[name]) {
      console.error(`${name} is required when FIREBASE_SERVICE_ACCOUNT_PATH is set; poster disabled.`);
      return;
    }
  }

  initializeApp({ credential: cert(JSON.parse(require("fs").readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH, "utf8"))), databaseURL: process.env.FIREBASE_DATABASE_URL });
  const root = getDatabase().ref("reelops");
  const workerRef = root.child(`workers/${WORKER}`);
  const postsRef = root.child("posts");

  // Presence without polling: Firebase's server writes online=false when this connection drops.
  getDatabase().ref(".info/connected").on("value", async (snapshot) => {
    if (snapshot.val() !== true) return;
    await workerRef.onDisconnect().update({ online: false, last_seen: ServerValue.TIMESTAMP });
    await workerRef.update({ online: true, last_seen: ServerValue.TIMESTAMP });
    log("connected to Firebase");
  });

  const setActivity = (activity) => workerRef.update({ activity, activity_at: ServerValue.TIMESTAMP }).catch(() => {});

  // Keep an in-memory copy of unfinished posts; Firebase pushes changes, so checking due posts costs no reads.
  const pending = new Map();
  const unfinished = new Set(["QUEUED", "PROCESSING", "CONTAINER_CREATED"]);
  const track = (snapshot) => {
    const post = snapshot.val();
    if (post && unfinished.has(post.status)) pending.set(snapshot.key, post);
    else pending.delete(snapshot.key);
  };
  postsRef.on("child_added", (s) => { track(s); void tick(); });
  postsRef.on("child_changed", (s) => { track(s); void tick(); });
  postsRef.on("child_removed", (s) => pending.delete(s.key));

  let busy = false;
  let lastPublishedAt = 0;

  function isClaimable(post, now) {
    if (post.status === "QUEUED") return Date.parse(post.scheduled_at) <= now;
    // Another worker died mid-post: take it over. PUBLISHING is never taken over (it may already be live).
    return (post.status === "PROCESSING" || post.status === "CONTAINER_CREATED") && now - (post.claimed_at || 0) > STALE_CLAIM_MS;
  }

  async function claim(id) {
    const result = await postsRef.child(id).transaction((post) => {
      if (!post || !isClaimable(post, Date.now())) return undefined;
      return { ...post, status: post.container_id ? "CONTAINER_CREATED" : "PROCESSING", claimed_by: WORKER, claimed_at: Date.now(), updated_at: new Date().toISOString() };
    });
    return result.committed ? result.snapshot.val() : null;
  }

  async function publish(id, post) {
    const update = (values) => postsRef.child(id).update({ ...values, updated_at: new Date().toISOString() });
    const account = (await root.child(`accounts/${post.account_id}`).get()).val();
    if (!account) throw new Error("Account not found in Firebase; save the account in ReelOps again");
    const token = decryptSecret(account.access_token_ciphertext);

    let containerId = post.container_id;
    if (!containerId) {
      await setActivity(`creating container for ${post.video_name || id}`);
      containerId = (await graph(`/${account.ig_user_id}/media`, token, {
        media_type: "REELS", video_url: post.video_url, caption: post.caption || "", share_to_feed: String(Boolean(post.share_to_feed))
      })).id;
      await update({ status: "CONTAINER_CREATED", container_id: containerId });
    }

    await setActivity(`waiting for Instagram to process ${post.video_name || id}`);
    for (const deadline = Date.now() + CONTAINER_TIMEOUT_MS; ;) {
      const { status_code: code, status } = await graph(`/${containerId}?fields=status_code,status`, token);
      if (code === "FINISHED") break;
      if (code === "ERROR" || code === "EXPIRED") throw new Error(`Container ${code}: ${status || "no detail"}`);
      if (Date.now() > deadline) throw new Error("Timed out waiting for Instagram to process the Reel");
      await wait(CONTAINER_POLL_MS);
    }

    await update({ status: "PUBLISHING" });
    const mediaId = (await graph(`/${account.ig_user_id}/media_publish`, token, { creation_id: containerId })).id;
    await update({ status: "PUBLISHED", published_media_id: mediaId, last_error: null, published_at: new Date().toISOString() });
    log(`published ${id} as ${mediaId}`);
  }

  async function tick() {
    if (busy || Date.now() - lastPublishedAt < MIN_PUBLISH_GAP_MS) return;
    const now = Date.now();
    const due = [...pending.entries()].filter(([, post]) => isClaimable(post, now))
      .sort(([, a], [, b]) => a.scheduled_at.localeCompare(b.scheduled_at));
    if (due.length === 0) return;

    busy = true;
    try {
      for (const [id] of due) {
        const post = await claim(id);
        if (!post) continue; // someone else got it or it changed
        try {
          await publish(id, post);
          lastPublishedAt = Date.now();
          await setActivity(`published ${post.video_name || id}`);
        } catch (error) {
          log(`failed ${id}: ${error.message}`);
          await postsRef.child(id).update({ status: "FAILED", last_error: error.message, retry_count: (post.retry_count || 0) + 1, updated_at: new Date().toISOString() });
          await setActivity(`failed ${post.video_name || id}: ${error.message}`);
        }
        break; // one post per tick; the publish gap spaces the rest out
      }
    } finally {
      busy = false;
    }
  }

  setInterval(() => void tick(), CHECK_EVERY_MS);
  log(`poster enabled, min gap ${MIN_PUBLISH_GAP_MS / 60000} min`);
}

module.exports = { start, decryptSecret };
