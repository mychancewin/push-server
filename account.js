// ========================
// Accounts: PIN، دڵ و باڵانس تەنها لە سێرڤەر دەگۆڕدرێن
// ========================
const crypto = require("crypto");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

const MAX_HEARTS = Number(process.env.MAX_HEARTS || 10);
const HEART_PACKAGES = { 1: 1000, 3: 3000, 5: 4500, 10: 8000 };
const DEFAULT_DAILY = [100, 150, 200, 200, 250, 250, 350];
const MAX_FAILS = 8;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const failures = new Map(); // phone -> { n, at }
const SESSION_MS = 90 * 24 * 3600 * 1000;
const sha = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

const normPhone = (p) => {
  const s = String(p || "").replace(/\D/g, "").replace(/^964/, "").replace(/^0/, "");
  return /^7\d{9}$/.test(s) ? `0${s}` : "";
};
const iraqDate = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const int = (v) => parseInt(v, 10) || 0;
const publicUser = (u) => {
  const { pin, pinHash, pinSalt, ...rest } = u || {};
  return rest;
};

async function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = await scrypt(String(pin), salt, 32);
  return { hash: key.toString("hex"), salt };
}
async function checkHash(pin, rec) {
  const key = (await scrypt(String(pin), rec.salt, 32)).toString("hex");
  const a = Buffer.from(key), b = Buffer.from(String(rec.hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// تۆکنی کاتی: سێرڤەر تەنها hash ی تۆکن هەڵدەگرێت
async function createSession(db, phone) {
  const token = crypto.randomBytes(32).toString("hex");
  await db.ref(`authSessions/${sha(token)}`).set({ phone, exp: Date.now() + SESSION_MS });
  return token;
}
async function verifySession(db, phone, token) {
  if (!token) return false;
  const rec = (await db.ref(`authSessions/${sha(token)}`).once("value")).val();
  return !!rec && rec.phone === phone && Number(rec.exp) > Date.now();
}
async function dropSession(db, token) {
  if (token) await db.ref(`authSessions/${sha(token)}`).remove();
}
async function dropAllSessions(db, phone) {
  const all = (await db.ref("authSessions").once("value")).val() || {};
  for (const [h, rec] of Object.entries(all)) {
    if (rec && rec.phone === phone) await db.ref(`authSessions/${h}`).remove();
  }
}
async function setPin(db, phone, pin) {
  const { hash, salt } = await hashPin(pin);
  await db.ref(`authSecrets/${phone}`).set({ hash, salt, updatedAt: Date.now() });
}

// PIN ڕاست بێت؟ کۆنەکان (PINـی ڕووت لە users) لە یەکەم چوونەژوورەوەدا دەگوازرێنەوە بۆ authSecrets
async function verifyPin(db, phone, pin) {
  const sec = (await db.ref(`authSecrets/${phone}`).once("value")).val();
  if (sec && sec.hash && sec.salt) return checkHash(pin, sec);
  const user = (await db.ref(`users/${phone}`).once("value")).val();
  if (!user || user.pin === undefined || user.pin === null) return false;
  if (String(user.pin) !== String(pin)) return false;
  await setPin(db, phone, pin);
  await db.ref(`users/${phone}/pin`).remove();
  return true;
}

// نوێکردنەوەی بەکارهێنەر بە transaction. fn دەبێت شیئی نوێ یان undefined (واز لێ هێنان) بگەڕێنێتەوە
function registerAccount(app, db) {
  async function updateUser(phone, fn) {
    let result = null, aborted = false;
    const tx = await db.ref(`users/${phone}`).transaction((u) => {
      aborted = false; result = null;
      if (u === null) return u; // هەوڵی دووەم بە داتای ڕاستەقینە دەکرێتەوە
      const r = fn(u);
      if (r === undefined) { aborted = true; return undefined; }
      result = r;
      return r;
    });
    return { committed: tx.committed && !aborted && !!result, user: result };
  }

  function failGuard(phone) {
    const f = failures.get(phone) || { n: 0, at: Date.now() };
    if (Date.now() - f.at > FAIL_WINDOW_MS) { f.n = 0; f.at = Date.now(); }
    failures.set(phone, f);
    return f;
  }

  // ناسینەوەی بەکارهێنەر و PIN. وەڵامی هەڵە دەنێرێت ئەگەر پێویست بێت
  async function authed(req, res) {
    const phone = normPhone(req.body && req.body.phone);
    const pin = String((req.body && req.body.pin) || "");
    const token = String((req.body && req.body.token) || "");
    if (!phone || (!pin && !token)) { res.status(400).json({ success: false, message: "داواکاری هەڵەیە" }); return null; }
    const f = failGuard(phone);
    if (f.n >= MAX_FAILS) { res.status(429).json({ success: false, message: "هەوڵی زۆر، دواتر وەرە." }); return null; }
    const user = (await db.ref(`users/${phone}`).once("value")).val();
    const ok = token ? await verifySession(db, phone, token) : (!!user && (await verifyPin(db, phone, pin)));
    if (!user || !ok) {
      f.n++;
      res.status(403).json({ success: false, message: "تکایە دەرچوو و دووبارە بچۆ ژوورەوە." });
      return null;
    }
    f.n = 0;
    return { phone, user };
  }

  // پشکنینی OTP و سڕینەوەی کۆدەکە ئەگەر ڕاست بوو
  async function consumeOtp(phone, purpose, code) {
    const ref = db.ref(`otp_codes/${phone}`);
    const rec = (await ref.once("value")).val();
    if (!rec) return false;
    const tries = await ref.child("attempts").transaction((n) => (Number(n) || 0) + 1);
    if (Date.now() > Number(rec.expiresAt || 0) || Number(tries.snapshot.val()) > 5) { await ref.remove(); return false; }
    if (String(rec.code) !== String(code || "").trim() || rec.purpose !== purpose) return false;
    await ref.remove();
    return true;
  }

  const fail = (res, code, message) => res.status(code).json({ success: false, message });

  // ---------- چوونەژوورەوە ----------
  app.post("/api/account/login", async (req, res) => {
    try {
      const phone = normPhone(req.body && req.body.phone);
      const pin = String((req.body && req.body.pin) || "");
      if (!phone || !pin) return fail(res, 400, "داواکاری هەڵەیە");
      const f = failGuard(phone);
      if (f.n >= MAX_FAILS) return fail(res, 429, "هەوڵی زۆر، دواتر وەرە.");
      const user = (await db.ref(`users/${phone}`).once("value")).val();
      if (!user || !(await verifyPin(db, phone, pin))) {
        f.n++;
        return fail(res, 403, "ژمارەی مۆبایل یان وشەی نهێنی هەڵەیە.");
      }
      f.n = 0;
      const token = await createSession(db, phone);
      res.json({ success: true, token, user: publicUser(user) });
    } catch (err) {
      console.error("login error:", err);
      fail(res, 500, "هەڵە لە چوونەژوورەوە");
    }
  });

  app.post("/api/account/logout", async (req, res) => {
    try {
      await dropSession(db, String((req.body && req.body.token) || ""));
      res.json({ success: true });
    } catch (err) {
      fail(res, 500, "هەڵە");
    }
  });

  // ---------- تۆمارکردن (OTP + دروستکردنی هەژمار + پاداشتی بانگهێشت) ----------
  app.post("/api/account/register", async (req, res) => {
    try {
      const b = req.body || {};
      const phone = normPhone(b.phone);
      const pin = String(b.pin || "");
      const u = b.user || {};
      if (!phone || pin.length < 4 || pin.length > 32 || !u.id || !u.name) return fail(res, 400, "داواکاری هەڵەیە");
      if (!(await consumeOtp(phone, "register", b.code))) return fail(res, 400, "کۆدی دڵنیایی هەڵەیە یان بەسەرچووە");
      if ((await db.ref(`users/${phone}`).once("value")).val()) return fail(res, 409, "ئەم ژمارە مۆبایلە پێشتر تۆمار کراوە!");

      const settings = (await db.ref("settings/appSettings").once("value")).val() || {};
      const newUser = {
        id: String(u.id).slice(0, 40), name: String(u.name).slice(0, 80), email: String(u.email || "").slice(0, 120),
        phone, city: String(u.city || "").slice(0, 60), education: String(u.education || "").slice(0, 60),
        gender: String(u.gender || "").slice(0, 10), birthYear: int(u.birthYear),
        avatar: u.gender === "female" ? "avatar5" : "avatar1",
        hearts: 0, balance: 0, referralCount: 0, weeklyReferralCount: 0,
        referralWeekId: String(b.weekId || "").slice(0, 20),
        referredBy: String(b.referralCode || "").slice(0, 80),
        profileCompleted: false, phoneVerified: true, createdAt: Date.now()
      };
      await db.ref(`users/${phone}`).set(newUser);
      await setPin(db, phone, pin);

      // پاداشتی بانگهێشت بۆ ئەو کەسەی بانگی کردووە
      const cleanRef = String(b.referralCode || "").trim().toLowerCase();
      if (cleanRef && cleanRef !== newUser.id.toLowerCase()) {
        const reward = settings.referralRewardAmount > 0 ? int(settings.referralRewardAmount) : 250;
        const cap = settings.referralWeeklyCap > 0 ? int(settings.referralWeeklyCap) : 20;
        const all = (await db.ref("users").once("value")).val() || {};
        const ref = Object.entries(all).find(([k, x]) => x && k !== phone &&
          (String(x.id || "").trim().toLowerCase() === cleanRef || String(x.phone || "").trim() === cleanRef));
        if (ref) {
          const weekId = newUser.referralWeekId;
          await updateUser(ref[0], (x) => {
            const cur = x.referralWeekId === weekId ? int(x.weeklyReferralCount) : 0;
            if (cur >= cap) return undefined;
            return { ...x, balance: int(x.balance) + reward, referralCount: int(x.referralCount) + 1, weeklyReferralCount: cur + 1, referralWeekId: weekId };
          });
        }
      }
      res.json({ success: true });
    } catch (err) {
      console.error("register error:", err);
      fail(res, 500, "هەڵە لە تۆمارکردن");
    }
  });

  // ---------- گۆڕینی PIN بە کۆد ----------
  app.post("/api/account/reset-pin", async (req, res) => {
    try {
      const b = req.body || {};
      const phone = normPhone(b.phone);
      const newPin = String(b.newPin || "");
      if (!phone || newPin.length < 4 || newPin.length > 32) return fail(res, 400, "وشەی نهێنی کورتە");
      if (!(await db.ref(`users/${phone}`).once("value")).val()) return fail(res, 404, "هەژمار نەدۆزرایەوە");
      if (!(await consumeOtp(phone, "reset", b.code))) return fail(res, 400, "کۆدی دڵنیایی هەڵەیە یان بەسەرچووە");
      await setPin(db, phone, newPin);
      await db.ref(`users/${phone}/pin`).remove();
      await dropAllSessions(db, phone);
      await db.ref(`users/${phone}`).update({ phoneVerified: true });
      res.json({ success: true });
    } catch (err) {
      console.error("reset-pin error:", err);
      fail(res, 500, "هەڵە");
    }
  });

  // ---------- پاداشتی ڕۆژانە ----------
  app.post("/api/account/daily", async (req, res) => {
    try {
      const a = await authed(req, res); if (!a) return;
      const idx = int(req.body.dayIdx);
      if (idx < 0 || idx > 6) return fail(res, 400, "ڕۆژ هەڵەیە");
      const weekId = String(req.body.weekId || "").slice(0, 20);
      const settings = (await db.ref("settings/appSettings").once("value")).val() || {};
      const rewards = Array.isArray(settings.dailyRewards) && settings.dailyRewards.length === 7 ? settings.dailyRewards : DEFAULT_DAILY;
      const today = iraqDate();
      const reward = Math.max(0, int(rewards[idx]));
      const r = await updateUser(a.phone, (u) => {
        const streak = u.dailyStreak && u.dailyStreak.weekId === weekId ? u.dailyStreak : { weekId, claimedDays: {} };
        const claimed = { ...(streak.claimedDays || {}) };
        if (claimed[idx] || u.lastDailyClaimDate === today) return undefined;
        claimed[idx] = true;
        return { ...u, balance: int(u.balance) + reward, dailyStreak: { weekId, claimedDays: claimed }, lastDailyClaimDate: today };
      });
      if (!r.committed) return fail(res, 400, "ئەمڕۆ پێشتر دیارییەکەت وەرگرتووە!");
      res.json({ success: true, granted: reward, balance: r.user.balance, dailyStreak: r.user.dailyStreak, lastDailyClaimDate: r.user.lastDailyClaimDate });
    } catch (err) {
      console.error("daily error:", err);
      fail(res, 500, "هەڵە");
    }
  });

  // ---------- ناردنی دڵ بۆ هاوڕێ ----------
  app.post("/api/account/transfer", async (req, res) => {
    try {
      const a = await authed(req, res); if (!a) return;
      const count = int(req.body.count);
      const toId = String(req.body.toId || "").trim().toLowerCase();
      if (count < 1 || count > MAX_HEARTS || !toId) return fail(res, 400, "داواکاری هەڵەیە");
      if (toId === String(a.user.id || "").toLowerCase()) return fail(res, 400, "ناتوانیت دڵ بۆ خۆت بنێریت!");

      const all = (await db.ref("users").once("value")).val() || {};
      const target = Object.entries(all).find(([, x]) => x && String(x.id || "").toLowerCase() === toId);
      if (!target) return fail(res, 404, "بەکارهێنەر بەم ئایدییە نەدۆزرایەوە!");

      const debit = await updateUser(a.phone, (u) => (int(u.hearts) < count ? undefined : { ...u, hearts: int(u.hearts) - count }));
      if (!debit.committed) return fail(res, 400, "دڵی پێویستت نییە!");
      const credit = await updateUser(target[0], (u) => (int(u.hearts) + count > MAX_HEARTS ? undefined : { ...u, hearts: int(u.hearts) + count }));
      if (!credit.committed) {
        await updateUser(a.phone, (u) => ({ ...u, hearts: int(u.hearts) + count })); // گەڕاندنەوە
        return fail(res, 400, `هاوڕێکەت ناتوانێت لە ${MAX_HEARTS} دڵ زیاتری هەبێت!`);
      }
      const trId = "tr_" + Date.now();
      await db.ref(`heartTransfers/${trId}`).set({
        id: trId, fromUserId: a.user.id, fromUserName: a.user.name,
        toUserId: target[1].id, toUserName: target[1].name, hearts: count, timestamp: Date.now()
      });
      res.json({ success: true, hearts: debit.user.hearts, toName: target[1].name });
    } catch (err) {
      console.error("transfer error:", err);
      fail(res, 500, "هەڵە");
    }
  });

  // ---------- کڕینی دڵ بە باڵانس ----------
  app.post("/api/account/buy-hearts", async (req, res) => {
    try {
      const a = await authed(req, res); if (!a) return;
      const hearts = int(req.body.hearts);
      const price = HEART_PACKAGES[hearts];
      if (!price) return fail(res, 400, "پاکێجی هەڵەیە");
      const settings = (await db.ref("settings/appSettings").once("value")).val() || {};
      if (settings.enableHeartPurchase === false) return fail(res, 400, "کڕینی دڵ بە باڵانسی ناوخۆیی داخراوە.");
      const min = settings.minBalanceToBuyHeart >= 0 ? int(settings.minBalanceToBuyHeart) : 1000;
      const r = await updateUser(a.phone, (u) => {
        const bal = int(u.balance);
        if (bal < min || bal < price) return undefined;
        return { ...u, balance: bal - price, hearts: Math.min(MAX_HEARTS, int(u.hearts) + hearts) };
      });
      if (!r.committed) return fail(res, 400, "باڵانسەکەت بەش ناکات!");
      res.json({ success: true, balance: r.user.balance, hearts: r.user.hearts });
    } catch (err) {
      console.error("buy-hearts error:", err);
      fail(res, 500, "هەڵە");
    }
  });

  // ---------- بەکارهێنانی دڵ بۆ بەردەوامبوون (ڕێگای کۆن) ----------
  app.post("/api/account/spend-hearts", async (req, res) => {
    try {
      const a = await authed(req, res); if (!a) return;
      const amount = int(req.body.amount);
      if (amount < 1 || amount > MAX_HEARTS) return fail(res, 400, "داواکاری هەڵەیە");
      const r = await updateUser(a.phone, (u) => (int(u.hearts) < amount ? undefined : { ...u, hearts: int(u.hearts) - amount }));
      if (!r.committed) return fail(res, 400, "دڵی پێویستت نییە!");
      res.json({ success: true, hearts: r.user.hearts });
    } catch (err) {
      console.error("spend-hearts error:", err);
      fail(res, 500, "هەڵە");
    }
  });
}

module.exports = registerAccount;
module.exports.verifyPin = verifyPin;
module.exports.verifySession = verifySession;
module.exports.normPhone = normPhone;
