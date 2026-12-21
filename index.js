const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// ========================
// Environment Variables
// ========================
const PORT = process.env.PORT || 10000;
const SMS_WEBHOOK_SECRET = (process.env.SMS_WEBHOOK_SECRET || "").trim();
const BULKSMSIRAQ_API_KEY = (process.env.BULKSMSIRAQ_API_KEY || "").trim();
const BULKSMSIRAQ_SENDER_ID = (process.env.BULKSMSIRAQ_SENDER_ID || "xallat").trim();
const FIREBASE_DB_URL = (process.env.FIREBASE_DB_URL || "").trim();
const MAX_HEARTS = Number(process.env.MAX_HEARTS || 100);
const REFERRAL_REWARD_IQD = Number(process.env.REFERRAL_REWARD_IQD || 500);
const MIN_REDEEM_IQD = Number(process.env.MIN_REDEEM_IQD || 3000);

// ========================
// Firebase Admin Setup
// ========================
let db = null;
try {
  const serviceAccountRaw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (serviceAccountRaw) {
    const serviceAccount = JSON.parse(serviceAccountRaw);
    const databaseURL =
      FIREBASE_DB_URL ||
      `https://${serviceAccount.project_id}-default-rtdb.firebaseio.com`;

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL
    });
    db = admin.database();
    console.log("Firebase Admin initialized for:", serviceAccount.project_id);
  } else {
    console.warn("FIREBASE_SERVICE_ACCOUNT is missing.");
  }
} catch (err) {
  console.error("Firebase init error:", err.message);
}

// ========================
// Helpers
// ========================
function cleanDigits(val) {
  return String(val || "").replace(/[^0-9]/g, "");
}

function normalizeIraqPhone(phone) {
  const d = cleanDigits(phone);
  if (!d) return "";
  if (d.startsWith("9647") && d.length === 13) return d.slice(-10);
  if (d.startsWith("07") && d.length === 11) return d.slice(-10);
  if (d.startsWith("7") && d.length === 10) return d;
  return d.length >= 10 ? d.slice(-10) : d;
}

function toE164Iraq(phone) {
  const norm = normalizeIraqPhone(phone);
  return norm ? `+964${norm}` : "";
}

function toIraq964(phone) {
  const norm = normalizeIraqPhone(phone);
  return norm ? `964${norm}` : "";
}

function generateOtpCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function extractAmountFromSms(text) {
  const t = String(text || "");
  const matches = t.match(/\d{1,3}(?:[.,]\d{3})+|\d{3,6}/g) || [];
  for (const m of matches) {
    const num = Number(m.replace(/[.,]/g, ""));
    if (num >= 250 && num <= 250000) {
      return num;
    }
  }
  return 0;
}

function isAuthorizedSecret(req) {
  const expectedSecret = SMS_WEBHOOK_SECRET || "XALAT_SMS_WEBHOOK_SECRET";
  const incomingSecret = String(
    req.headers["x-webhook-secret"] ||
      req.query.secret ||
      (req.body && req.body.secret) ||
      ""
  ).trim();
  return incomingSecret === expectedSecret;
}

// خوێندنەوەی نرخی هەر دڵێک لە Firebase (بۆ داشکاندن لە ئەدمینەوە)
async function getHeartPriceFromDb() {
  if (!db) return 500;
  try {
    const snap = await db.ref("settings/heartPrice").once("value");
    const val = Number(snap.val());
    return val > 0 ? val : 500;
  } catch (_) {
    return 500;
  }
}

// ناردنی کۆد لە ڕێگەی BulkSMSIraq (v5 OTP API - WhatsApp + SMS fallback)
async function sendViaBulkSMSIraq(normPhone, code, type = "whatsapp") {
  if (!BULKSMSIRAQ_API_KEY) {
    console.log("[BulkSMSIraq] SKIP: BULKSMSIRAQ_API_KEY not configured");
    return { ok: false, error: "BULKSMSIRAQ_API_KEY not configured" };
  }
  try {
    const recipient = toIraq964(normPhone);
    const endpoint = "https://api.bulksmsiraq.com/api/v5/otp/send";
    const channel = type === "plain" || type === "sms" ? "sms" : "whatsapp";

    console.log(`[BulkSMSIraq] Sending ${channel} OTP to ${recipient} (Sender: ${BULKSMSIRAQ_SENDER_ID.toLowerCase()})...`);

    const payload = {
      recipient: recipient,
      sender_id: BULKSMSIRAQ_SENDER_ID.toLowerCase(),
      channel: channel,
      fallback: "sms",
      message: `کۆدی دڵنیایی تۆ بریتییە لە: ${code}`,
      lang: "en"
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${BULKSMSIRAQ_API_KEY}`
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    console.log(`[BulkSMSIraq] Status: ${res.status} | Response:`, JSON.stringify(data));
    return { ok: res.ok && data.status !== "error" && data.success !== false, data };
  } catch (err) {
    console.error("[BulkSMSIraq] Error:", err.message);
    return { ok: false, error: err.message };
  }
}

async function findUserKeyByPhoneOrId(dbRef, { phone, userId }) {
  const norm = normalizeIraqPhone(phone);
  const candidates = [];
  if (norm) candidates.push(`0${norm}`, norm);
  if (userId) candidates.push(String(userId).trim());

  for (const key of candidates) {
    const snap = await dbRef.ref(`users/${key}`).once("value");
    if (snap.exists()) return key;
  }

  const allSnap = await dbRef.ref("users").once("value");
  const users = allSnap.val() || {};
  for (const [key, u] of Object.entries(users)) {
    if (!u) continue;
    if (norm && normalizeIraqPhone(u.phone) === norm) return key;
    if (userId && String(u.id || "").toLowerCase() === String(userId).toLowerCase()) return key;
  }
  return null;
}

// ========================
// Push Handler
// ========================
async function handleSendPush(req, res) {
  try {
    if (!isAuthorizedSecret(req)) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const { title, body, url = "./index.html", targetPhone, targetUserId } = req.body || {};
    if (!title || !body) {
      return res.status(400).json({ success: false, message: "title و body پێویستن." });
    }

    const targetNorm = normalizeIraqPhone(targetPhone);
    const [usersSnap, tokensSnap] = await Promise.all([
      db.ref("users").once("value"),
      db.ref("fcmTokens").once("value")
    ]);

    const users = usersSnap.val() || {};
    const fcmTokensNode = tokensSnap.val() || {};

    const seenTokens = new Set();
    const tokenEntries = [];

    const addToken = (source, key, token) => {
      const clean = typeof token === "string" ? token.trim() : "";
      if (!clean || seenTokens.has(clean)) return;
      seenTokens.add(clean);
      tokenEntries.push({ source, key, token: clean });
    };

    for (const [key, u] of Object.entries(users)) {
      if (!u || u.notifPermission !== "granted") continue;
      if (targetNorm && normalizeIraqPhone(u.phone) !== targetNorm) continue;
      if (targetUserId && String(u.id || "").toLowerCase() !== String(targetUserId).toLowerCase()) continue;
      addToken("users", key, u.fcmToken);
    }

    for (const [key, val] of Object.entries(fcmTokensNode)) {
      const token = typeof val === "string" ? val : (val && val.token) || (val && val.fcmToken);
      const phone = (val && val.phone) || key;
      const uid = (val && val.userId) || "";
      if (targetNorm && normalizeIraqPhone(phone) !== targetNorm) continue;
      if (targetUserId && String(uid).toLowerCase() !== String(targetUserId).toLowerCase()) continue;
      addToken("fcmTokens", key, token);
    }

    if (tokenEntries.length === 0) {
      return res.json({
        success: true,
        sentCount: 0,
        failedCount: 0,
        message: "هیچ بەکارهێنەرێک fcmTokenـی چالاکی نییە."
      });
    }

    const tokens = tokenEntries.map((t) => t.token);
    const message = {
      notification: { title: String(title), body: String(body) },
      webpush: {
        notification: {
          title: String(title),
          body: String(body),
          icon: "./app-icon-192.png",
          badge: "./app-icon-192.png",
          dir: "rtl",
          lang: "ku"
        },
        fcmOptions: { link: String(url) }
      },
      data: {
        title: String(title),
        body: String(body),
        url: String(url),
        timestamp: String(Date.now())
      },
      tokens
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    const cleanupPromises = [];
    response.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error) {
        const code = resp.error.code || "";
        if (
          code === "messaging/registration-token-not-registered" ||
          code === "messaging/invalid-registration-token"
        ) {
          const entry = tokenEntries[idx];
          if (entry) {
            if (entry.source === "users") {
              cleanupPromises.push(db.ref(`users/${entry.key}/fcmToken`).remove());
            } else {
              cleanupPromises.push(db.ref(`fcmTokens/${entry.key}`).remove());
            }
          }
        }
      }
    });
    if (cleanupPromises.length > 0) {
      await Promise.allSettled(cleanupPromises);
    }

    return res.json({
      success: true,
      sentCount: response.successCount,
      failedCount: response.failureCount,
      cleanedTokens: cleanupPromises.length
    });
  } catch (err) {
    console.error("send-push error:", err);
    return res.status(500).json({ success: false, message: err.message || "هەڵە لە ناردنی نۆتیفیکەیشن" });
  }
}

// ========================
// Routes
// ========================
app.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "push-server",
    firebaseReady: Boolean(db),
    timestamp: Date.now()
  });
});

// 1) Send OTP (BulkSMSIraq v5 - WhatsApp یەکەم، SMS جێگرەوە)
app.post("/api/send-otp", async (req, res) => {
  try {
    const { phone, e164Phone, purpose = "register", channel = "whatsapp" } = req.body || {};
    const norm = normalizeIraqPhone(phone || e164Phone);
    if (!norm || norm.length < 10) {
      return res.status(400).json({ success: false, message: "ژمارەی مۆبایل هەڵەیە" });
    }

    const finalE164 = toE164Iraq(norm);
    const code = generateOtpCode();
    const expiresAt = Date.now() + 5 * 60 * 1000;

    console.log(`[OTP] New request -> phone: 0${norm} | channel: ${channel} | code: ${code}`);

    if (db) {
      await db.ref(`otp_codes/${norm}`).set({
        code,
        purpose,
        e164Phone: finalE164,
        expiresAt,
        createdAt: Date.now(),
        attempts: 0
      });
    }

    let usedChannel = channel === "sms" ? "sms" : "whatsapp";
    let sendResult = await sendViaBulkSMSIraq(norm, code, usedChannel);

    if (!sendResult.ok && usedChannel === "whatsapp") {
      console.log("[OTP] WhatsApp failed, falling back to SMS via BulkSMSIraq...");
      usedChannel = "sms";
      sendResult = await sendViaBulkSMSIraq(norm, code, "sms");
    }

    if (!sendResult.ok) {
      console.error("[OTP] FAILED:", sendResult.error || sendResult.data);
      return res.status(502).json({
        success: false,
        message: "ناردنی کۆدی دڵنیایی سەرکەوتوو نەبوو",
        error: sendResult.error || sendResult.data
      });
    }

    res.json({
      success: true,
      channel: usedChannel,
      phone: `0${norm}`,
      e164Phone: finalE164,
      expiresAt
    });
  } catch (err) {
    console.error("send-otp error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە ناردنی OTP" });
  }
});

// 2) Verify OTP
app.post("/api/verify-otp", async (req, res) => {
  try {
    const { phone, e164Phone, code } = req.body || {};
    const norm = normalizeIraqPhone(phone || e164Phone);
    const cleanCode = String(code || "").trim();

    if (!norm || !cleanCode) {
      return res.status(400).json({ success: false, message: "ژمارە یان کۆد بەتاڵە" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const ref = db.ref(`otp_codes/${norm}`);
    const snap = await ref.once("value");
    const record = snap.val();

    if (!record) {
      return res.status(400).json({ success: false, message: "هیچ کۆدێک بۆ ئەم ژمارەیە نەدۆزرایەوە" });
    }
    if (Date.now() > Number(record.expiresAt || 0)) {
      await ref.remove();
      return res.status(400).json({ success: false, message: "کاتی کۆدی دڵنیایی بەسەرچووە" });
    }
    if (String(record.code) !== cleanCode) {
      await ref.update({ attempts: Number(record.attempts || 0) + 1 });
      return res.status(400).json({ success: false, message: "کۆدی دڵنیایی هەڵەیە" });
    }

    await ref.remove();
    res.json({ success: true, verified: true, phone: `0${norm}` });
  } catch (err) {
    console.error("verify-otp error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە پشکنینی OTP" });
  }
});

// 3) Register / Update User FCM Token
app.post("/api/register-fcm-token", async (req, res) => {
  try {
    if (!isAuthorizedSecret(req)) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const { phone, userId, fcmToken, notifPermission = "granted", devicePlatform = "mobile" } = req.body || {};
    const token = String(fcmToken || "").trim();
    if (!token) {
      return res.status(400).json({ success: false, message: "fcmToken پێویستە" });
    }

    const userKey = await findUserKeyByPhoneOrId(db, { phone, userId });
    if (!userKey) {
      return res.status(404).json({ success: false, message: "بەکارهێنەر نەدۆزرایەوە" });
    }

    const now = Date.now();
    await Promise.all([
      db.ref(`users/${userKey}`).update({
        fcmToken: token,
        notifPermission,
        devicePlatform,
        fcmUpdatedAt: now
      }),
      db.ref(`fcmTokens/${userKey}`).set({
        token,
        phone: normalizeIraqPhone(phone),
        userId: userId || "",
        devicePlatform,
        updatedAt: now
      })
    ]);

    res.json({ success: true, userKey });
  } catch (err) {
    console.error("register-fcm-token error:", err);
    res.status(500).json({ success: false, message: "هەڵە لە پاشەکەوتکردنی تۆکن" });
  }
});

// 4) Send FCM Push Notification
app.post("/api/send-push", handleSendPush);
app.post("/send-notification", handleSendPush);

// 5) Heart Balance Purchase Request
app.post("/api/heart-balance-request", async (req, res) => {
  try {
    const payload = req.body || {};
    const reqId = String(payload.reqId || `req_${Date.now()}`).trim();
    const userId = String(payload.userId || "").trim();
    const senderNorm = normalizeIraqPhone(payload.senderPhone || payload.senderE164);
    const receiverNorm = normalizeIraqPhone(payload.receiverPhone || payload.receiverE164);
    const hearts = Number(payload.hearts || 0);
    const amount = Number(payload.amount || 0);

    if (!userId || hearts <= 0 || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: "زانیارییەکانی داواکاری (userId / hearts / amount) تەواو نین"
      });
    }

    const record = {
      reqId,
      userId,
      userName: payload.userName || "",
      accountPhone: normalizeIraqPhone(payload.accountPhone),
      senderPhone: senderNorm,
      receiverPhone: receiverNorm,
      hearts,
      amount,
      paymentMethod: payload.paymentMethod || "باڵانس / مۆبایل",
      status: "pending",
      timestamp: Number(payload.timestamp || Date.now()),
      createdAt: Date.now()
    };

    if (db) {
      await db.ref(`heartRequests/${reqId}`).set(record);
    }

    res.json({ success: true, reqId, status: "pending" });
  } catch (err) {
    console.error("heart-balance-request error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە تۆمارکردنی داواکاری" });
  }
});

// 6) SMS Forwarder Webhook
app.post("/api/sms-webhook", async (req, res) => {
  try {
    if (!isAuthorizedSecret(req)) {
      console.warn("SMS Webhook rejected: invalid secret");
      return res.status(401).json({ success: false, message: "Unauthorized webhook secret" });
    }

    const body = req.body || {};
    const sender = String(body.sender || body.from || body.key || "").trim();
    const message = String(body.message || body.text || body.body || "").trim();

    if (!message) {
      return res.status(400).json({ success: false, message: "Empty SMS message" });
    }

    const logId = `sms_${Date.now()}`;
    const amount = extractAmountFromSms(message);
    const senderNorm = normalizeIraqPhone(sender);

    if (db) {
      await db.ref(`smsLogs/${logId}`).set({
        sender,
        senderNorm,
        message,
        amount,
        receivedAt: Date.now()
      });
    }

    if (!db || amount <= 0) {
      return res.json({ success: true, matched: false, logId, amount });
    }

    const now = Date.now();
    const thirtyMinAgo = now - 30 * 60 * 1000;
    const reqSnap = await db
      .ref("heartRequests")
      .orderByChild("status")
      .equalTo("pending")
      .once("value");

    const pendingObj = reqSnap.val() || {};
    const pendingList = Object.values(pendingObj).filter(
      (r) => Number(r.timestamp || r.createdAt || 0) >= thirtyMinAgo && Number(r.amount) === amount
    );

    let matchedReq = null;

    if (senderNorm) {
      const exactSender = pendingList.filter((r) => r.senderPhone === senderNorm);
      if (exactSender.length === 1) {
        matchedReq = exactSender[0];
      }
    }

    if (!matchedReq && pendingList.length === 1) {
      matchedReq = pendingList[0];
    }

    if (!matchedReq) {
      return res.json({
        success: true,
        matched: false,
        reason: pendingList.length > 1 ? "ambiguous_multiple_matches" : "no_matching_request",
        logId,
        amount
      });
    }

    const userKey = await findUserKeyByPhoneOrId(db, {
      phone: matchedReq.accountPhone || matchedReq.senderPhone,
      userId: matchedReq.userId
    });

    if (!userKey) {
      return res.json({
        success: true,
        matched: false,
        reason: "user_not_found",
        reqId: matchedReq.reqId,
        logId,
        amount
      });
    }

    await db.ref(`heartRequests/${matchedReq.reqId}`).update({
      status: "approved",
      approvedAt: now,
      matchedSmsLogId: logId,
      resolvedUserKey: userKey
    });

    const userHeartsRef = db.ref(`users/${userKey}/hearts`);
    await userHeartsRef.transaction((current) => {
      const next = (Number(current) || 0) + Number(matchedReq.hearts || 0);
      return Math.min(next, MAX_HEARTS);
    });

    res.json({
      success: true,
      matched: true,
      reqId: matchedReq.reqId,
      userKey,
      userId: matchedReq.userId,
      heartsAdded: matchedReq.hearts,
      maxHearts: MAX_HEARTS,
      logId
    });
  } catch (err) {
    console.error("sms-webhook error:", err);
    res.status(500).json({ success: false, message: "Internal webhook error" });
  }
});

// 7) Redeem Referral Code (500 IQD per invite)
app.post("/api/apply-referral", async (req, res) => {
  try {
    const { newPhone, inviteCode } = req.body || {};
    const normNew = normalizeIraqPhone(newPhone);
    const cleanCode = String(inviteCode || "").trim().toUpperCase();

    if (!normNew || !cleanCode) {
      return res.status(400).json({ success: false, message: "ژمارەی نوێ یان کۆدی بانگهێشت بەتاڵە" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const usedSnap = await db.ref(`referralsUsed/${normNew}`).once("value");
    if (usedSnap.exists()) {
      return res.status(400).json({ success: false, message: "ئەم ژمارەیە پێشتر کۆدی بانگهێشتی بەکارهێناوە" });
    }

    const usersSnap = await db.ref("users").once("value");
    const users = usersSnap.val() || {};
    let inviterKey = null;
    let inviterData = null;

    for (const [key, u] of Object.entries(users)) {
      if (!u) continue;
      const uCode = String(u.inviteCode || u.id || "").trim().toUpperCase();
      if (uCode && uCode === cleanCode) {
        inviterKey = key;
        inviterData = u;
        break;
      }
    }

    if (!inviterKey) {
      return res.status(404).json({ success: false, message: "کۆدی بانگهێشت نەدۆزرایەوە" });
    }
    if (normalizeIraqPhone(inviterData.phone) === normNew) {
      return res.status(400).json({ success: false, message: "ناتوانیت کۆدی خۆت بەکاربهێنیت" });
    }

    const now = Date.now();
    await db.ref(`users/${inviterKey}/walletBalance`).transaction((curr) => (Number(curr) || 0) + REFERRAL_REWARD_IQD);
    await db.ref(`users/${inviterKey}/inviteCount`).transaction((curr) => (Number(curr) || 0) + 1);

    await db.ref(`referralsUsed/${normNew}`).set({
      inviterKey,
      inviteCode: cleanCode,
      rewardAmount: REFERRAL_REWARD_IQD,
      createdAt: now
    });

    res.json({
      success: true,
      message: `${REFERRAL_REWARD_IQD} دینار خرایە سەر باڵانسی خاوەنی کۆدەکە`,
      rewardAmount: REFERRAL_REWARD_IQD
    });
  } catch (err) {
    console.error("apply-referral error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە بەکارهێنانی کۆدی بانگهێشت" });
  }
});

// 8) Buy Hearts with Referral Wallet Balance (Min 3,000 IQD -> adds to locked referralHearts)
app.post("/api/buy-hearts-with-balance", async (req, res) => {
  try {
    const { buyerPhone, buyerUserId, hearts } = req.body || {};
    const heartsNum = Number(hearts || 0);

    if (heartsNum <= 0) {
      return res.status(400).json({ success: false, message: "ژمارەی دڵ هەڵەیە" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const buyerKey = await findUserKeyByPhoneOrId(db, { phone: buyerPhone, userId: buyerUserId });
    if (!buyerKey) {
      return res.status(404).json({ success: false, message: "هەژماری بەکارهێنەر نەدۆزرایەوە" });
    }

    const currentBalSnap = await db.ref(`users/${buyerKey}/walletBalance`).once("value");
    const currentBal = Number(currentBalSnap.val() || 0);

    if (currentBal < MIN_REDEEM_IQD) {
      return res.status(400).json({
        success: false,
        message: `باڵانسەکەت بگەیەنە ${MIN_REDEEM_IQD} دینار بۆ ئەوەی بتوانیت بیگۆڕیتەوە بە دڵی سوور.`
      });
    }

    const heartPrice = await getHeartPriceFromDb();
    const totalPrice = heartsNum * heartPrice;

    const balanceRef = db.ref(`users/${buyerKey}/walletBalance`);
    const txResult = await balanceRef.transaction((current) => {
      const bal = Number(current) || 0;
      if (bal < totalPrice) return;
      return bal - totalPrice;
    });

    if (!txResult.committed) {
      return res.status(400).json({ success: false, message: "باڵانسی پێویستت نییە بۆ ئەم کڕینە" });
    }

    // زیادکردن بۆ referralHearts (تەنیا بۆ یاریکردن و ناتوانرێت بنێردرێت بۆ کەسی تر)
    const refHeartsRef = db.ref(`users/${buyerKey}/referralHearts`);
    await refHeartsRef.transaction((current) => (Number(current) || 0) + heartsNum);

    res.json({
      success: true,
      heartsAdded: heartsNum,
      spentAmount: totalPrice,
      heartPriceUsed: heartPrice,
      newBalance: txResult.snapshot.val()
    });
  } catch (err) {
    console.error("buy-hearts-with-balance error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە کڕینی دڵ بە باڵانس" });
  }
});

// 9) Transfer Purchased Hearts Only (Locks referralHearts)
app.post("/api/transfer-hearts", async (req, res) => {
  try {
    const { senderPhone, senderUserId, receiverPhone, receiverUserId, amount } = req.body || {};
    const transferNum = Number(amount || 0);

    if (transferNum <= 0) {
      return res.status(400).json({ success: false, message: "ژمارەی دڵ هەڵەیە" });
    }
    if (!db) {
      return res.status(500).json({ success: false, message: "Firebase ئامادە نییە" });
    }

    const senderKey = await findUserKeyByPhoneOrId(db, { phone: senderPhone, userId: senderUserId });
    const receiverKey = await findUserKeyByPhoneOrId(db, { phone: receiverPhone, userId: receiverUserId });

    if (!senderKey) return res.status(404).json({ success: false, message: "هەژماری نێرەر نەدۆزرایەوە" });
    if (!receiverKey) return res.status(404).json({ success: false, message: "هەژماری وەرگر نەدۆزرایەوە" });
    if (senderKey === receiverKey) return res.status(400).json({ success: false, message: "ناتوانیت دڵ بۆ خۆت بنێریت" });

    const senderSnap = await db.ref(`users/${senderKey}`).once("value");
    const senderData = senderSnap.val() || {};
    const purchasedHearts = Number(senderData.hearts || 0);

    if (transferNum > purchasedHearts) {
      return res.status(400).json({
        success: false,
        message: `لە ${purchasedHearts} دڵ زیاتر ناتوانیت بنێریت؛ چونکە ئەوانی تر لە ڕێگەی بانگەشە و بانگهێشتەوە بەدەست هێنراون و تەنیا خۆت دەتوانیت یارییان پێ بکەیت.`
      });
    }

    const txResult = await db.ref(`users/${senderKey}/hearts`).transaction((curr) => {
      const val = Number(curr) || 0;
      if (val < transferNum) return;
      return val - transferNum;
    });

    if (!txResult.committed) {
      return res.status(400).json({ success: false, message: "دڵی کڕدراوی پێویستت نییە" });
    }

    await db.ref(`users/${receiverKey}/hearts`).transaction((curr) => Math.min((Number(curr) || 0) + transferNum, MAX_HEARTS));

    res.json({
      success: true,
      transferred: transferNum,
      remainingPurchasedHearts: txResult.snapshot.val()
    });
  } catch (err) {
    console.error("transfer-hearts error:", err);
    res.status(500).json({ success: false, message: "هەڵەی سێرڤەر لە ناردنی دڵ" });
  }
});


// ========================
// Auto Scheduler for Level 1 & Level 2 Notifications (30m, 10m, 5m)
// ========================
async function sendPushToAllActiveTokens(title, body, url = "./index.html") {
  if (!db) return;
  try {
    const [usersSnap, tokensSnap] = await Promise.all([
      db.ref("users").once("value"),
      db.ref("fcmTokens").once("value")
    ]);
    const users = usersSnap.val() || {};
    const fcmTokensNode = tokensSnap.val() || {};
    const seen = new Set();
    const tokens = [];

    const addTok = (t) => {
      const clean = typeof t === "string" ? t.trim() : "";
      if (clean && !seen.has(clean)) { seen.add(clean); tokens.push(clean); }
    };
    Object.values(users).forEach((u) => { if (u && u.notifPermission === "granted") addTok(u.fcmToken); });
    Object.values(fcmTokensNode).forEach((val) => addTok(typeof val === "string" ? val : (val && (val.token || val.fcmToken))));

    if (!tokens.length) return;
    await admin.messaging().sendEachForMulticast({
      notification: { title: String(title), body: String(body) },
      webpush: {
        notification: { title: String(title), body: String(body), icon: "./app-icon-192.png", dir: "rtl", lang: "ku" },
        fcmOptions: { link: String(url) }
      },
      data: { title: String(title), body: String(body), url: String(url), timestamp: String(Date.now()) },
      tokens
    });
    console.log(`[AUTO-PUSH] Sent "${title}" to ${tokens.length} tokens`);
  } catch (err) {
    console.error("[AUTO-PUSH] Error:", err.message);
  }
}

async function checkScheduledLevelNotifications() {
  if (!db) return;
  try {
    const snap = await db.ref("levels").once("value");
    const levels = snap.val() || {};
    const now = Date.now();

    for (const key of ["level1", "level2"]) {
      const lv = levels[key];
      if (!lv || lv.status !== "scheduled" || !lv.startTime) continue;

      const startTs = new Date(lv.startTime).getTime();
      if (isNaN(startTs) || startTs <= now) continue;

      const diffMin = (startTs - now) / 60000;
      const sentFlags = lv.autoNotifsSent || {};
      const sessionKey = String(lv.startTime).replace(/[^a-zA-Z0-9]/g, "_");
      const title = lv.title || (key === "level1" ? "ئاستی یەکەم" : "ئاستی دووەم");

      // ٣٠ خولەک پێش دەستپێکردن
      if (diffMin <= 30 && diffMin > 10 && !sentFlags[`${sessionKey}_30m`]) {
        await db.ref(`levels/${key}/autoNotifsSent/${sessionKey}_30m`).set(now);
        await sendPushToAllActiveTokens(
          `⏰ ${title}`,
          `ئاگاداربە! تەنیا ٣٠ خولەک ماوە بۆ دەستپێکردنی ${title}.`
        );
      }
      // ١٠ خولەک پێش دەستپێکردن
      else if (diffMin <= 10 && diffMin > 5 && !sentFlags[`${sessionKey}_10m`]) {
        await db.ref(`levels/${key}/autoNotifsSent/${sessionKey}_10m`).set(now);
        await sendPushToAllActiveTokens(
          `⏳ ${title}`,
          `تەنیا ١٠ خولەک ماوە بۆ دەستپێکردنی ${title}! خۆت ئامادە بکە.`
        );
      }
      // ٥ خولەک پێش دەستپێکردن
      else if (diffMin <= 5 && diffMin > 0.5 && !sentFlags[`${sessionKey}_5m`]) {
        await db.ref(`levels/${key}/autoNotifsSent/${sessionKey}_5m`).set(now);
        await sendPushToAllActiveTokens(
          `🔥 ${title} ئامادەیە!`,
          `تەنیا ٥ خولەک ماوە! ئێستا وەرە ناو بەرنامە و بۆکسەکە بکەرەوە.`
        );
      }
    }
  } catch (err) {
    console.error("[SCHEDULER] Error:", err.message);
  }
}

// پشکنینی کاتی ئاستی ١ و ٢ هەر ٣٠ چرکە جارێک
setInterval(checkScheduledLevelNotifications, 30 * 1000);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`push-server running on port ${PORT}`);
});