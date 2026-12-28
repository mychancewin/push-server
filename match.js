// دادوەری پێشبڕکێی ئاستی ١ و ٢: سێرڤەر وەڵامەکان دەپشکنێت و براوە دیاری دەکات
const crypto = require("crypto");

const LEVELS = ["level1", "level2"];
const LOCK_MS = Number(process.env.LOCK_MS ?? 45000); // ٤٥ چرکەی کۆتایی کەسی نوێ وەرناگیرێت
const LOBBY_MS = 60 * 60 * 1000; // ١ کاتژمێر پێش دەستپێک دەرگا دەکرێتەوە
const REVEAL_MS = Number(process.env.REVEAL_MS || 9000); // کاتی بینینی وەڵام و بەکارهێنانی دڵ
const GRACE_MS = 800;

function heartCost(level, n) {
  if (level === "level1") return n <= 4 ? 1 : n <= 9 ? 3 : 5;
  return n <= 5 ? 1 : n <= 9 ? 2 : 3;
}
// کاتی ئەدمین بە کاتی عێراقە
function parseStart(value) {
  const raw = String(value || "");
  if (!raw) return NaN;
  return new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}+03:00`).getTime();
}
const matchId = (level, startTime) => `${level}_${String(startTime).replace(/[^a-zA-Z0-9]/g, "_")}`;
function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

module.exports = function setupMatches(app, db) {
  const matches = new Map();
  const attempts = new Map(); // سنووری هەڵەی وشەی نهێنی

  const publish = (m, data) => {
    m.public = { id: m.id, level: m.level, title: m.title, winnersWanted: m.winnersWanted, startTs: m.startTs,
      joined: m.players.size, alive: [...m.players.values()].filter((p) => p.alive).length, ...data };
    return db.ref(`matches/${m.id}`).set(m.public);
  };

  async function ensureMatch(level) {
    const lv = (await db.ref(`levels/${level}`).once("value")).val();
    if (!lv || lv.status !== "scheduled") return null;
    const startTs = parseStart(lv.startTime);
    if (!Number.isFinite(startTs)) return null;
    const id = matchId(level, lv.startTime);
    if (matches.has(id)) return matches.get(id);
    const now = Date.now();
    if (now < startTs - LOBBY_MS || now > startTs + 60 * 1000) return null;
    const old = (await db.ref(`matches/${id}`).once("value")).val();
    if (old && old.phase !== "lobby") return null; // پێشتر کراوە
    if (matches.has(id)) return matches.get(id);
    const winnersWanted = level === "level1" ? 1 : Math.min(3, Math.max(1, parseInt(lv.winnersCount, 10) || 1));
    const m = { id, level, startTs, title: lv.title || level, winnersWanted, players: new Map(),
      questions: [], index: -1, phase: "lobby", deadline: startTs };
    matches.set(id, m);
    await publish(m, { phase: "lobby" });
    return m;
  }

  async function nextQuestion(m) {
    m.index++;
    const q = m.questions[m.index];
    const ms = Math.max(1, parseInt(q.time, 10) || 10) * 1000;
    for (const p of m.players.values()) { p.choice = null; p.revived = false; p.answeredAt = 0; }
    m.questionStart = Date.now();
    m.deadline = m.questionStart + ms;
    m.phase = "question";
    await publish(m, { phase: "question", number: m.index + 1, total: m.questions.length,
      q: q.q, options: q.options, endsAt: m.deadline, duration: ms });
  }

  async function reveal(m) {
    m.phase = "reveal";
    const q = m.questions[m.index];
    const counts = q.options.map(() => 0);
    for (const p of m.players.values()) {
      if (!p.alive) continue;
      if (p.choice !== null) counts[p.choice]++;
      p.correct = p.choice === Number(q.correct);
      if (p.correct) { p.correctCount++; p.totalMs += p.answeredAt - m.questionStart; }
    }
    m.deadline = Date.now() + REVEAL_MS;
    await publish(m, { phase: "reveal", number: m.index + 1, total: m.questions.length,
      q: q.q, options: q.options, correct: Number(q.correct), counts, endsAt: m.deadline });
  }

  async function finish(m, winners) {
    m.phase = "finished";
    const now = Date.now();
    const won = new Set(winners.map((p) => p.key));
    await publish(m, { phase: "finished", endedAt: now,
      winners: winners.map((p) => ({ id: p.id, name: p.name })) });
    const rows = {};
    for (const p of m.players.values()) {
      rows[`${m.id}_${p.key}`] = { matchId: m.id, level: m.level, phone: p.key, userId: p.id, userName: p.name,
        correctCount: p.correctCount, totalQuestions: m.index + 1, isWinner: won.has(p.key), timestamp: now };
    }
    if (m.players.size) await db.ref("participations").update(rows);
    setTimeout(() => matches.delete(m.id), 10 * 60 * 1000).unref();
  }

  async function settle(m) {
    const alive = [...m.players.values()].filter((p) => p.alive);
    let survivors = alive.filter((p) => p.correct || p.revived);
    // ئەگەر هیچ کەس نەمایەوە، ئەم پرسیارە کەس دەرناکات
    if (!survivors.length) survivors = alive;
    else for (const p of alive) if (!survivors.includes(p)) p.alive = false;

    if (survivors.length <= m.winnersWanted) return finish(m, survivors);
    if (m.index + 1 >= m.questions.length) {
      // پرسیار نەما: زۆرترین وەڵامی ڕاست، پاشان خێراترین
      survivors.sort((a, b) => b.correctCount - a.correctCount || a.totalMs - b.totalMs);
      return finish(m, survivors.slice(0, m.winnersWanted));
    }
    return nextQuestion(m);
  }

  async function advance(m) {
    if (m.phase === "lobby") {
      const bank = (await db.ref(`questionBank/${m.level}`).once("value")).val();
      m.questions = shuffle(Object.values(bank || {}).filter((q) => q && q.q && Array.isArray(q.options)));
      if (!m.questions.length || !m.players.size) return finish(m, []);
      return nextQuestion(m);
    }
    if (m.phase === "question") return reveal(m);
    if (m.phase === "reveal") return settle(m);
  }

  let busy = false, lastScan = 0;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (Date.now() - lastScan > 15000) {
        lastScan = Date.now();
        for (const level of LEVELS) await ensureMatch(level);
      }
      for (const m of matches.values()) {
        const extra = m.phase === "question" ? GRACE_MS : 0;
        if (m.phase !== "finished" && Date.now() >= m.deadline + extra) await advance(m);
      }
    } catch (err) {
      console.error("match loop:", err.message);
    } finally {
      busy = false;
    }
  }, 250);

  const fail = (res, code, message) => res.status(code).json({ success: false, message });
  const route = (path, fn) => app.post(path, async (req, res) => {
    try { await fn(req.body || {}, res); }
    catch (err) { console.error(path, err.message); fail(res, 500, "هەڵەی سێرڤەر"); }
  });
  function findPlayer(body) {
    const m = matches.get(String(body.matchId || ""));
    const p = m && [...m.players.values()].find((x) => x.token === body.token);
    return { m, p };
  }
  async function status(m, p) {
    const hearts = Number((await db.ref(`users/${p.key}/hearts`).once("value")).val()) || 0;
    const needsHeart = m.phase === "reveal" && p.alive && !p.correct && !p.revived;
    return { success: true, alive: p.alive, needsHeart, cost: needsHeart ? heartCost(m.level, m.index + 1) : 0, hearts };
  }

  route("/api/match/join", async (b, res) => {
    const level = LEVELS.includes(b.level) ? b.level : null;
    const phone = String(b.phone || "");
    if (!level || !/^07\d{9}$/.test(phone)) return fail(res, 400, "داواکاری هەڵەیە");
    const tries = attempts.get(phone) || { n: 0, at: Date.now() };
    if (Date.now() - tries.at > 15 * 60 * 1000) { tries.n = 0; tries.at = Date.now(); }
    if (tries.n >= 8) return fail(res, 429, "هەوڵی زۆر، دواتر وەرە.");
    const user = (await db.ref(`users/${phone}`).once("value")).val();
    if (!user || String(user.pin) !== String(b.pin)) {
      tries.n++; attempts.set(phone, tries);
      return fail(res, 403, "تکایە دەرچوو و دووبارە بچۆ ژوورەوە.");
    }
    let m = await ensureMatch(level);
    if (!m) {
      // پێشبڕکێی دەستپێکردوو
      m = [...matches.values()].find((x) => x.level === level && x.phase !== "finished");
    }
    if (!m) return fail(res, 404, "هێشتا دەرگای ئەم پێشبڕکێیە نەکراوەتەوە.");
    let p = m.players.get(phone);
    if (!p) {
      if (m.phase !== "lobby" || Date.now() > m.startTs - LOCK_MS) {
        return res.json({ success: true, matchId: m.id, spectator: true });
      }
      p = { key: phone, id: user.id || "", name: user.name || "", alive: true, choice: null,
        revived: false, correct: false, correctCount: 0, totalMs: 0, answeredAt: 0 };
      m.players.set(phone, p);
      await publish(m, { phase: "lobby" });
    }
    p.token = crypto.randomBytes(24).toString("hex");
    res.json({ ...(await status(m, p)), matchId: m.id, token: p.token });
  });

  route("/api/match/answer", async (b, res) => {
    const { m, p } = findPlayer(b);
    if (!p) return fail(res, 403, "تۆ لەم پێشبڕکێیەدا نیت");
    const q = m.questions[m.index];
    const choice = Number(b.choice);
    if (!p.alive || m.phase !== "question" || Number(b.number) !== m.index + 1 ||
        Date.now() > m.deadline - 2000 + GRACE_MS || !Number.isInteger(choice) || choice < 0 || choice >= q.options.length) {
      return fail(res, 409, "وەڵام وەرنەگیرا");
    }
    p.choice = choice;
    p.answeredAt = Date.now();
    res.json({ success: true });
  });

  route("/api/match/status", async (b, res) => {
    const { m, p } = findPlayer(b);
    if (!p) return fail(res, 403, "تۆ لەم پێشبڕکێیەدا نیت");
    res.json(await status(m, p));
  });

  route("/api/match/revive", async (b, res) => {
    const { m, p } = findPlayer(b);
    if (!p || m.phase !== "reveal" || !p.alive || p.correct || p.revived) return fail(res, 409, "کاتی بەکارهێنانی دڵ نەماوە");
    const cost = heartCost(m.level, m.index + 1);
    const number = m.index;
    p.revived = true; // پێشوەختە، بۆ ڕێگری لە دوو جار داشکاندن
    let enough = false;
    const tx = await db.ref(`users/${p.key}/hearts`).transaction((cur) => {
      const h = Number(cur) || 0;
      enough = h >= cost;
      return enough ? h - cost : cur;
    });
    if (!tx.committed || !enough) { p.revived = false; return fail(res, 400, "دڵی پێویستت نییە"); }
    if (m.index !== number || m.phase !== "reveal") {
      p.revived = false;
      await db.ref(`users/${p.key}/hearts`).transaction((cur) => (Number(cur) || 0) + cost);
      return fail(res, 409, "کاتی بەکارهێنانی دڵ نەماوە");
    }
    res.json({ success: true, hearts: tx.snapshot.val() });
  });
};
