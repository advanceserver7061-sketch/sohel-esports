
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");

initializeApp();

const db = getDatabase();
const REGION = "asia-southeast1";

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please login first.");
  }
  return request.auth.uid;
}

async function requireAdmin(uid) {
  const snap = await db.ref("admins/" + uid).get();
  if (snap.val() !== true) {
    throw new HttpsError("permission-denied", "Admin access denied.");
  }
}

function clean(value, max = 100) {
  return String(value || "").trim().slice(0, max);
}

// CREATE PLAYER PROFILE + 500 DEMO COINS ONCE
exports.createPlayerProfile = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const d = request.data || {};

  const ffName = clean(d.ffName, 24);
  const state = clean(d.state, 40);
  const city = clean(d.city, 40);
  const level = Number(d.level);

  if (!ffName || !state || !city ||
      !Number.isInteger(level) || level < 1 || level > 100) {
    throw new HttpsError("invalid-argument", "Enter valid player details.");
  }

  const ref = db.ref("profiles/" + uid);
  const old = await ref.get();

  if (old.exists()) {
    return { success: true, message: "Profile already exists." };
  }

  const profile = {
    uid,
    ffName,
    state,
    city,
    level,
    coins: 500,
    wins: 0,
    verified: false,
    banned: false,
    createdAt: Date.now()
  };

  await ref.set(profile);
  await db.ref("transactions/" + uid).push({
    type: "WELCOME BONUS",
    amount: 500,
    at: Date.now()
  });

  return { success: true, coins: 500 };
});

// GET MY PROFILE
exports.getMyProfile = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const snap = await db.ref("profiles/" + uid).get();

  if (!snap.exists()) {
    throw new HttpsError("not-found", "Player profile not found.");
  }

  const p = snap.val();
  const adminSnap = await db.ref("admins/" + uid).get();

  return {
    ...p,
    isAdmin: adminSnap.val() === true
  };
});

// GET TOURNAMENTS
exports.getTournaments = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const snap = await db.ref("tournaments").get();
  const all = snap.val() || {};
  const result = {};

  for (const [id, t] of Object.entries(all)) {
    result[id] = {
      name: t.name,
      mode: t.mode,
      startAt: t.startAt,
      fee: t.fee,
      slots: t.slots,
      playerCount: t.playerCount || 0,
      status: t.status || "Open",
      players: t.players && t.players[uid] ? { [uid]: true } : {}
    };
  }

  return { tournaments: result };
});

// JOIN TOURNAMENT - DEMO COINS ONLY
exports.joinTournament = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const matchId = clean(request.data?.matchId, 100);

  if (!matchId) {
    throw new HttpsError("invalid-argument", "Match ID required.");
  }

  const rootRef = db.ref("/");
  const result = await rootRef.transaction(root => {
    if (!root) return;

    const p = root.profiles?.[uid];
    const t = root.tournaments?.[matchId];

    if (!p || !t || p.banned || !p.verified) return;
    if (t.status && t.status !== "Open") return;
    if (t.players?.[uid]) return;

    const count = Number(t.playerCount || 0);
    const slots = Number(t.slots || 0);
    const fee = Number(t.fee || 0);

    if (count >= slots || p.coins < fee) return;

    p.coins -= fee;
    t.playerCount = count + 1;
    t.players = t.players || {};
    t.players[uid] = true;

    root.transactions = root.transactions || {};
    root.transactions[uid] = root.transactions[uid] || {};
    const txId = "join_" + matchId + "_" + uid;
    root.transactions[uid][txId] = {
      type: "TOURNAMENT JOIN",
      amount: -fee,
      matchId,
      at: Date.now()
    };

    return root;
  }, undefined, false);

  if (!result.committed) {
    throw new HttpsError(
      "failed-precondition",
      "Cannot join. Check verification, balance, slots or match status."
    );
  }

  return { success: true };
});

// ROOM DETAILS: JOINED PLAYER ONLY
exports.getRoomDetails = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const matchId = clean(request.data?.matchId, 100);

  const [matchSnap, roomSnap] = await Promise.all([
    db.ref("tournaments/" + matchId).get(),
    db.ref("matchRooms/" + matchId).get()
  ]);

  const match = matchSnap.val();
  const room = roomSnap.val();

  if (!match || match.players?.[uid] !== true) {
    throw new HttpsError("permission-denied", "You have not joined this match.");
  }

  if (!room || room.open !== true) {
    throw new HttpsError("not-found", "Room details are not open yet.");
  }

  return { roomId: room.roomId, password: room.password };
});

// ADMIN: CREATE TOURNAMENT
exports.adminCreateTournament = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const d = request.data || {};
  const name = clean(d.name, 60);
  const mode = clean(d.mode, 30);
  const startAt = Number(d.startAt);
  const fee = Number(d.fee);
  const slots = Number(d.slots);

  const modes = ["Full Map", "Clash Squad", "Lone Wolf 1v1", "Lone Wolf 2v2"];

  if (!name || !modes.includes(mode) ||
      !Number.isFinite(startAt) || startAt <= Date.now() ||
      !Number.isInteger(fee) || fee < 0 || fee > 5000 ||
      !Number.isInteger(slots) || slots < 2 || slots > 100) {
    throw new HttpsError("invalid-argument", "Tournament details are invalid.");
  }

  const ref = db.ref("tournaments").push();
  await ref.set({
    name, mode, startAt, fee, slots,
    playerCount: 0,
    players: {},
    status: "Open",
    createdAt: Date.now(),
    createdBy: uid
  });

  return { success: true, matchId: ref.key };
});

// ADMIN: SET ROOM DETAILS
exports.adminSetRoom = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const id = clean(request.data?.matchId, 100);
  const roomId = clean(request.data?.roomId, 100);
  const password = clean(request.data?.password, 100);

  if (!id || !roomId || !password) {
    throw new HttpsError("invalid-argument", "Room details are required.");
  }

  const match = await db.ref("tournaments/" + id).get();
  if (!match.exists()) {
    throw new HttpsError("not-found", "Tournament not found.");
  }

  await db.ref("matchRooms/" + id).set({
    roomId,
    password,
    open: true,
    updatedAt: Date.now()
  });

  return { success: true };
});

// ADMIN: VERIFY PLAYER LEVEL
exports.adminVerifyPlayer = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const target = clean(request.data?.uid, 150);
  if (!target) throw new HttpsError("invalid-argument", "Player UID required.");

  await db.ref("profiles/" + target + "/verified")
    .set(request.data.verified === true);

  return { success: true };
});

// ADMIN: BAN OR UNBAN PLAYER
exports.adminBanPlayer = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const target = clean(request.data?.uid, 150);
  if (!target) throw new HttpsError("invalid-argument", "Player UID required.");

  await db.ref("profiles/" + target + "/banned")
    .set(request.data.banned === true);

  return { success: true };
});

// ADMIN: DELETE TOURNAMENT
exports.adminDeleteTournament = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const id = clean(request.data?.matchId, 100);
  if (!id) throw new HttpsError("invalid-argument", "Match ID required.");

  await Promise.all([
    db.ref("tournaments/" + id).remove(),
    db.ref("matchRooms/" + id).remove()
  ]);

  return { success: true };
});

// ADMIN: LIST PLAYERS
exports.adminListPlayers = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const snap = await db.ref("profiles").get();
  const all = snap.val() || {};

  return {
    players: Object.entries(all).map(([id, p]) => ({
      uid: id,
      ffName: p.ffName || "",
      level: p.level || 0,
      verified: p.verified === true,
      banned: p.banned === true
    }))
  };
});

// LEADERBOARD
exports.getLeaderboard = onCall({ region: REGION }, async request => {
  requireUser(request);

  const snap = await db.ref("profiles").get();
  const all = snap.val() || {};

  const players = Object.values(all)
    .filter(p => !p.banned)
    .map(p => ({
      ffName: p.ffName || "Player",
      wins: Number(p.wins || 0)
    }))
    .sort((a, b) => b.wins - a.wins)
    .slice(0, 50);

  return { players };
});

// MY TRANSACTIONS
exports.getMyTransactions = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  const snap = await db.ref("transactions/" + uid).get();
  const all = snap.val() || {};

  return {
    transactions: Object.values(all)
      .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
      .slice(0, 100)
  };
});

// ADMIN: PUBLISH RESULT
exports.adminPublishResult = onCall({ region: REGION }, async request => {
  const uid = requireUser(request);
  await requireAdmin(uid);

  const matchId = clean(request.data?.matchId, 100);
  const winnerUid = clean(request.data?.winnerUid, 150);
  const description = clean(request.data?.description, 300);

  if (!matchId || !winnerUid) {
    throw new HttpsError("invalid-argument", "Match and winner are required.");
  }

  const matchSnap = await db.ref("tournaments/" + matchId).get();
  const match = matchSnap.val();

  if (!match || match.players?.[winnerUid] !== true) {
    throw new HttpsError("failed-precondition", "Winner must be a joined player.");
  }

  await db.ref("results/" + matchId).set({
    matchId,
    winnerUid,
    description,
    publishedAt: Date.now(),
    publishedBy: uid
  });

  await db.ref("profiles/" + winnerUid + "/wins")
    .transaction(wins => (Number(wins) || 0) + 1);

  return { success: true };
});
