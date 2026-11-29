// =====================================================================
// EARNING APP + PWA + 21-DAY CHECK-IN + LUCKY SPIN
// Guest mode: everyone can use the app without login. Login/Register is needed only to WITHDRAW.
// Forgot password: user requests -> admin creates a 6-digit code (Admin panel) -> user sets a new password.
// Single-file Cloudflare Worker (frontend + backend) + D1 database
// Binding: D1 "DB" | Variable: ADMIN_EMAIL
// =====================================================================
const DEF = { name: "EarnBD", cur: "৳", 
  ci: "0.2,0.3,0.4,0.5,0.6,0.8,1,1.2,1.5,1.8,2,2.5,3,3.5,4,4.5,5,6,7,8,10",
  ref: 5, secs: 20, minw: 100, wd: 1, notice: "",
  spin: "0.1,0.2,0.5,1,2,5,10,0", guest: 1, wm: "bkash,nagad,paypal" };
const NUM = ["ref", "secs", "minw", "wd", "guest"];
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const r2 = n => Math.round(n * 100) / 100;
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const day = t => Math.floor((t + 216e5) / 864e5);
const EM = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
async function hash(p, salt) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(p), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
const ch = async st => (await st.run()).meta.changes;
const credit = (db, u, amt, k) => [
  db.prepare("UPDATE users SET bal=ROUND(bal+?,2) WHERE id=?").bind(amt, u),
  db.prepare("INSERT INTO hist(u,k,amt,ts) VALUES(?,?,?,?)").bind(u, k, amt, Date.now())];

let READY = false;
async function init(db) {
  if (READY) return;
  await db.batch([
    "CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT,email TEXT UNIQUE,name TEXT,pw TEXT,salt TEXT,bal REAL DEFAULT 0,code TEXT UNIQUE,refby INTEGER DEFAULT 0,refok INTEGER DEFAULT 0,banned INTEGER DEFAULT 0,created INTEGER,lci INTEGER DEFAULT 0,streak INTEGER DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS sess(t TEXT PRIMARY KEY,u INTEGER,exp INTEGER)",
    "CREATE TABLE IF NOT EXISTS farm(u INTEGER PRIMARY KEY,s INTEGER DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT,url TEXT,rw REAL,on1 INTEGER DEFAULT 1)",
    "CREATE TABLE IF NOT EXISTS tdone(u INTEGER,t INTEGER,s INTEGER,d INTEGER DEFAULT 0,PRIMARY KEY(u,t))",
    "CREATE TABLE IF NOT EXISTS hist(id INTEGER PRIMARY KEY AUTOINCREMENT,u INTEGER,k TEXT,amt REAL,ts INTEGER)",
    "CREATE INDEX IF NOT EXISTS hu ON hist(u,id)",
    "CREATE TABLE IF NOT EXISTS wd(id INTEGER PRIMARY KEY AUTOINCREMENT,u INTEGER,m TEXT,a TEXT,amt REAL,st TEXT DEFAULT 'p',ts INTEGER)",
    "CREATE TABLE IF NOT EXISTS spin(u INTEGER PRIMARY KEY,d INTEGER DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS rst(u INTEGER PRIMARY KEY,req INTEGER,code TEXT,exp INTEGER DEFAULT 0,tries INTEGER DEFAULT 0)",
    "CREATE TABLE IF NOT EXISTS cfg(k TEXT PRIMARY KEY,v TEXT)"].map(s => db.prepare(s)));
  READY = true;
}
async function getCfg(db) {
  const o = { ...DEF };
  (await db.prepare("SELECT k,v FROM cfg").all()).results.forEach(r => { if (r.k in DEF) o[r.k] = NUM.includes(r.k) ? Number(r.v) : r.v });
  return o;
}
async function mkSess(db, u, days = 30) {
  const t = rnd(24);
  await db.prepare("INSERT INTO sess(t,u,exp) VALUES(?,?,?)").bind(t, u, Date.now() + days * 864e5).run();
  await db.prepare("DELETE FROM sess WHERE exp<?").bind(Date.now()).run();
  return t;
}
// Auto email (optional): set MAIL_FROM + RESEND_API_KEY (or BREVO_API_KEY). Without them the admin sends the code by hand.
const mailOn = env => !!(env.MAIL_FROM && (env.RESEND_API_KEY || env.BREVO_API_KEY));
async function sendMail(env, to, subject, text) {
  try {
    if (env.RESEND_API_KEY) {
      const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + env.RESEND_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }) });
      return r.ok;
    }
    if (env.BREVO_API_KEY) {
      const m = String(env.MAIL_FROM).match(/^(.*)<(.+)>$/), sender = m ? { name: m[1].trim() || "Support", email: m[2].trim() } : { name: "Support", email: String(env.MAIL_FROM).trim() };
      const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json" }, body: JSON.stringify({ sender, to: [{ email: to }], subject, textContent: text }) });
      return r.ok;
    }
  } catch (e) { }
  return false;
}
async function setPw(db, id, pw) {
  const salt = rnd(8);
  await db.prepare("UPDATE users SET pw=?,salt=? WHERE id=?").bind(await hash(pw, salt), salt, id).run();
  await db.prepare("DELETE FROM sess WHERE u=?").bind(id).run();
  await db.prepare("DELETE FROM rst WHERE u=?").bind(id).run();
}
// Referral bonus: paid once, only when the invited user is REGISTERED and has earned something (task, check-in or spin)
async function maybeRef(db, u, c) {
  if (!u.refby || u.refok || !u.email) return;
  if (!await db.prepare("SELECT 1 x FROM hist WHERE u=? AND k IN ('task','ci','spin') LIMIT 1").bind(u.id).first()) return;
  if (await ch(db.prepare("UPDATE users SET refok=1 WHERE id=? AND refok=0").bind(u.id)))
    await db.batch(credit(db, u.refby, c.ref, "ref"));
}

// ---------------------------------------------------------------- API
async function api(req, env) {
  const db = env.DB; await init(db);
  let b; try { b = await req.json() } catch (e) { return J({ e: "Bad request" }, 400) }
  const a = String(b.a || ""), now = Date.now(), c = await getCfg(db);

  const tok = (req.headers.get("authorization") || "").slice(7);
  const s = tok ? await db.prepare("SELECT u FROM sess WHERE t=? AND exp>?").bind(tok, now).first() : null;
  const refOf = async code => code ? await db.prepare("SELECT id FROM users WHERE code=?").bind(String(code).slice(0, 12)).first() : null;

  if (a === "guest") {
    if (!c.guest) return J({ e: "Guest mode is off. Please register or login." }, 403);
    const code = rnd(4), rf = await refOf(b.ref);
    try { await db.prepare("INSERT INTO users(name,code,refby,created) VALUES(?,?,?,?)").bind("Guest", code, rf ? rf.id : 0, now).run() }
    catch (e) { return J({ e: "Please try again" }, 500) }
    const g = await db.prepare("SELECT id FROM users WHERE code=?").bind(code).first();
    return J({ t: await mkSess(db, g.id, 365) });
  }
  if (a === "reg") {
    const em = String(b.email || "").trim().toLowerCase(), nm = String(b.name || "").trim().slice(0, 30), pw = String(b.pass || "");
    if (!EM.test(em) || em.length > 100) return J({ e: "Invalid email" }, 400);
    if (!nm) return J({ e: "Enter your name" }, 400);
    if (pw.length < 6 || pw.length > 100) return J({ e: "Password must be 6+ characters" }, 400);
    const salt = rnd(8), ph = await hash(pw, salt);
    const cur = s ? await db.prepare("SELECT id,email,banned,refby,refok FROM users WHERE id=?").bind(s.u).first() : null;
    if (cur && !cur.email) { // a guest registers: balance and progress are kept
      if (cur.banned) return J({ e: "Account blocked" }, 403);
      try { await db.prepare("UPDATE users SET email=?,name=?,pw=?,salt=? WHERE id=? AND email IS NULL").bind(em, nm, ph, salt, cur.id).run() }
      catch (e) { return J({ e: "Email already registered" }, 400) }
      await maybeRef(db, { ...cur, email: em }, c);
      return J({ t: tok, msg: "Account created ✓" });
    }
    const code = rnd(4), rf = await refOf(b.ref);
    try { await db.prepare("INSERT INTO users(email,name,pw,salt,code,refby,created) VALUES(?,?,?,?,?,?,?)").bind(em, nm, ph, salt, code, rf ? rf.id : 0, now).run() }
    catch (e) { return J({ e: "Email already registered" }, 400) }
    const nu = await db.prepare("SELECT id FROM users WHERE email=?").bind(em).first();
    return J({ t: await mkSess(db, nu.id), msg: "Welcome!" });
  }
  if (a === "login") {
    const em = String(b.email || "").trim().toLowerCase();
    const u = await db.prepare("SELECT id,pw,salt,banned FROM users WHERE email=?").bind(em).first();
    if (!u || u.pw !== await hash(String(b.pass || ""), u.salt)) return J({ e: "Wrong email or password" }, 400);
    if (u.banned) return J({ e: "Account blocked" }, 403);
    return J({ t: await mkSess(db, u.id) });
  }
  if (a === "fpr") { // forgot password: email the code automatically if mail is set up, else the admin sends it
    const em = String(b.email || "").trim().toLowerCase(), auto = mailOn(env);
    const x = await db.prepare("SELECT id,banned FROM users WHERE email=?").bind(em).first();
    if (x && !x.banned) {
      const old = await db.prepare("SELECT req FROM rst WHERE u=?").bind(x.id).first();
      if (!old || now - old.req > 6e4) {
        const code = auto ? String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000) : null;
        await db.prepare("INSERT INTO rst(u,req,code,exp,tries) VALUES(?,?,?,?,0) ON CONFLICT(u) DO UPDATE SET req=excluded.req,code=excluded.code,exp=excluded.exp,tries=0").bind(x.id, now, code, code ? now + 18e5 : 0).run();
        if (code) await sendMail(env, em, (c.name || "App") + " password reset code", "Your password reset code is " + code + "\n\nIt is valid for 30 minutes. If you did not ask for it, ignore this email.");
      }
    }
    return J({ msg: auto ? "If this email is registered, a 6-digit code was sent. Check your inbox and spam folder." : "Request sent. Ask the admin for your 6-digit code, then choose \"I already have a code\"." });
  }
  if (a === "fpc") { // forgot password: use the code the admin gave
    const em = String(b.email || "").trim().toLowerCase(), code = String(b.code || "").trim(), pw = String(b.pass || "");
    if (pw.length < 6 || pw.length > 100) return J({ e: "Password must be 6+ characters" }, 400);
    const x = await db.prepare("SELECT id,banned FROM users WHERE email=?").bind(em).first();
    const r = x ? await db.prepare("SELECT code,exp,tries FROM rst WHERE u=?").bind(x.id).first() : null;
    if (!r || !r.code || r.exp < now || r.tries >= 5) return J({ e: "Invalid or expired code" }, 400);
    if (r.code !== code) { await db.prepare("UPDATE rst SET tries=tries+1 WHERE u=?").bind(x.id).run(); return J({ e: "Invalid or expired code" }, 400) }
    if (x.banned) return J({ e: "Account blocked" }, 403);
    await setPw(db, x.id, pw);
    return J({ t: await mkSess(db, x.id), msg: "Password changed ✓" });
  }
  if (!s) return J({ e: "auth" }, 401);
  const u = await db.prepare("SELECT * FROM users WHERE id=?").bind(s.u).first();
  if (!u || u.banned) return J({ e: "Account blocked" }, 403);
  const adm = !!env.ADMIN_EMAIL && u.email === env.ADMIN_EMAIL.trim().toLowerCase();
  if (a.startsWith("ad") && !adm) return J({ e: "No access" }, 403);

  if (a === "cpw") {
    const pw = String(b.pass || "");
    if (!u.email) return J({ e: "Register first" }, 400);
    if (pw.length < 6 || pw.length > 100) return J({ e: "Password must be 6+ characters" }, 400);
    if (u.pw !== await hash(String(b.old || ""), u.salt)) return J({ e: "Current password is wrong" }, 400);
    await setPw(db, u.id, pw);
    return J({ t: await mkSess(db, u.id), msg: "Password changed ✓" });
  }

  if (a === "me") {
    await maybeRef(db, u, c);
    const tk = (await db.prepare("SELECT t.id,t.title,t.url,t.rw,d.s,d.d FROM tasks t LEFT JOIN tdone d ON d.t=t.id AND d.u=? WHERE t.on1=1 ORDER BY t.id DESC").bind(u.id).all()).results;
    const h = (await db.prepare("SELECT k,amt,ts FROM hist WHERE u=? ORDER BY id DESC LIMIT 30").bind(u.id).all()).results;
    const w = (await db.prepare("SELECT id,m,a,amt,st,ts FROM wd WHERE u=? ORDER BY id DESC LIMIT 15").bind(u.id).all()).results;
    const rc = await db.prepare("SELECT COUNT(*) n,COALESCE(SUM(refok),0) k FROM users WHERE refby=?").bind(u.id).first();
    const sp = await db.prepare("SELECT d FROM spin WHERE u=?").bind(u.id).first();
    const dn = day(now);
    return J({ u: { id: u.id, name: u.name, email: u.email, bal: u.bal, code: u.code, n: u.lci === dn || u.lci === dn - 1 ? u.streak : 0, ci: u.lci === dn, lci: u.lci, d: dn, spun: !!(sp && sp.d === dn) }, now, c, tk, h, w, rc, adm });
  }
  if (a === "ci") {
    const arr = c.ci.split(",").map(Number).filter(v => isFinite(v) && v > 0);
    if (!arr.length) return J({ e: "Check-in not configured" }, 400);
    const DAYS = 21;
    const rewards = []; for (let i = 0; i < DAYS; i++) rewards.push(arr[i % arr.length]);
    const d = day(now);
    if (u.lci === d) return J({ e: "Already checked in today" }, 400);
    let st = u.lci === d - 1 ? u.streak + 1 : 1;
    if (st > DAYS) st = 1;
    const rw = r2(rewards[st - 1] || 0);
    if (!await ch(db.prepare("UPDATE users SET lci=?,streak=? WHERE id=? AND lci<?").bind(d, st, u.id, d)))
      return J({ e: "Already checked in today" }, 400);
    await db.batch(credit(db, u.id, rw, "ci"));
    return J({ msg: "Day " + st + " ✓ +" + c.cur + rw });
  }
  if (a === "spin") {
    const d = day(now);
    const arr = (c.spin || "").split(",").map(Number).filter(v => isFinite(v) && v >= 0);
    if (!arr.length) return J({ e: "Spin not configured" }, 400);
    const existing = await db.prepare("SELECT d FROM spin WHERE u=?").bind(u.id).first();
    if (!existing) {
      try { await db.prepare("INSERT INTO spin(u,d) VALUES(?,?)").bind(u.id, d).run(); }
      catch (err) { return J({ e: "Come back tomorrow" }, 400); }
    } else {
      if (existing.d === d) return J({ e: "Come back tomorrow" }, 400);
      const n = await ch(db.prepare("UPDATE spin SET d=? WHERE u=? AND d<>?").bind(d, u.id, d));
      if (!n) return J({ e: "Come back tomorrow" }, 400);
    }
    const idx = Math.floor(Math.random() * arr.length);
    const rw = r2(arr[idx]);
    if (rw > 0) await db.batch(credit(db, u.id, rw, "spin"));
    return J({ msg: rw > 0 ? "You won " + c.cur + rw + "! 🎉" : "Better luck tomorrow!", idx, rw });
  }
  if (a === "ts") {
    const id = Number(b.id);
    if (!await db.prepare("SELECT id FROM tasks WHERE id=? AND on1=1").bind(id).first()) return J({ e: "Task not found" }, 400);
    await db.prepare("INSERT OR IGNORE INTO tdone(u,t,s) VALUES(?,?,?)").bind(u.id, id, now).run();
    return J({});
  }
  if (a === "tc") {
    const id = Number(b.id), t = await db.prepare("SELECT rw FROM tasks WHERE id=? AND on1=1").bind(id).first();
    if (!t) return J({ e: "Task not found" }, 400);
    if (!await ch(db.prepare("UPDATE tdone SET d=1 WHERE u=? AND t=? AND d=0 AND s<=?").bind(u.id, id, now - c.secs * 1000))) return J({ e: "Please wait for the timer" }, 400);
    await db.batch(credit(db, u.id, t.rw, "task"));
    return J({ msg: "Task done +" + c.cur + t.rw });
  }
  if (a === "wr") {
    if (!u.email) return J({ e: "Please register or login to withdraw", need: 1 }, 400);
    const m = String(b.m), ac = String(b.ac || "").trim(), amt = r2(Number(b.amt));
    if (!c.wd) return J({ e: "Withdraw is closed right now" }, 400);
    if (!c.wm.split(",").map(x => x.trim()).includes(m) || !["bkash", "nagad", "paypal"].includes(m)) return J({ e: "Choose a method" }, 400);
    if (m === "paypal" ? !EM.test(ac) : !/^01[3-9][0-9]{8}$/.test(ac)) return J({ e: m === "paypal" ? "Enter your PayPal email" : "Enter a valid 11-digit number" }, 400);
    if (!(amt >= c.minw)) return J({ e: "Minimum withdraw is " + c.cur + c.minw }, 400);
    if ((await db.prepare("SELECT COUNT(*) n FROM wd WHERE u=? AND st='p'").bind(u.id).first()).n >= 1) return J({ e: "You already have a pending request" }, 400);
    if (!await ch(db.prepare("UPDATE users SET bal=ROUND(bal-?,2) WHERE id=? AND bal>=?").bind(amt, u.id, amt))) return J({ e: "Not enough balance" }, 400);
    await db.batch([db.prepare("INSERT INTO wd(u,m,a,amt,ts) VALUES(?,?,?,?,?)").bind(u.id, m, ac, amt, now),
      db.prepare("INSERT INTO hist(u,k,amt,ts) VALUES(?,?,?,?)").bind(u.id, "wd", -amt, now)]);
    return J({ msg: "Withdraw request sent ✓" });
  }

  // ------------------------------------------------------------ admin
  if (a === "ad") {
    const rawq = String(b.q || "").trim(), q = "%" + rawq.toLowerCase() + "%";
    const st = await db.prepare("SELECT COUNT(*) n,COALESCE(SUM(email IS NULL),0) g,COALESCE(SUM(bal),0) b FROM users").first();
    const w = (await db.prepare("SELECT w.id,w.m,w.a,w.amt,u.email FROM wd w JOIN users u ON u.id=w.u WHERE w.st='p' ORDER BY w.id LIMIT 50").all()).results;
    const wh = (await db.prepare("SELECT w.id,w.m,w.a,w.amt,w.st,u.email FROM wd w JOIN users u ON u.id=w.u WHERE w.st<>'p' ORDER BY w.id DESC LIMIT 30").all()).results;
    const rq = (await db.prepare("SELECT r.u id,u.email,r.req,(r.code IS NOT NULL AND r.exp>?) hc FROM rst r JOIN users u ON u.id=r.u ORDER BY r.req DESC LIMIT 30").bind(now).all()).results;
    const t = (await db.prepare("SELECT id,title,url,rw FROM tasks WHERE on1=1 ORDER BY id DESC").all()).results;
    const us = rawq ? (await db.prepare("SELECT id,email,name,bal,banned FROM users WHERE email LIKE ? OR name LIKE ? OR CAST(id AS TEXT)=? LIMIT 10").bind(q, q, rawq).all()).results : [];
    return J({ st, w, wh, rq, t, us });
  }
  if (a === "adu") {
    const id = Number(b.id);
    const z = await db.prepare("SELECT id,email,name,bal,banned,streak,lci,refby,refok,created FROM users WHERE id=?").bind(id).first();
    if (!z) return J({ e: "User not found" }, 400);
    const h = (await db.prepare("SELECT k,amt,ts FROM hist WHERE u=? ORDER BY id DESC LIMIT 25").bind(id).all()).results;
    const w = (await db.prepare("SELECT m,a,amt,st FROM wd WHERE u=? ORDER BY id DESC LIMIT 15").bind(id).all()).results;
    const tc = (await db.prepare("SELECT COUNT(*) n FROM tdone WHERE u=? AND d=1").bind(id).first()).n;
    const rc = (await db.prepare("SELECT COUNT(*) n FROM users WHERE refby=?").bind(id).first()).n;
    return J({ d: { z, h, w, tc, rc } });
  }
  if (a === "adrc") { // create a one-time reset code for a user (valid 24h)
    const id = Number(b.id), x = await db.prepare("SELECT email FROM users WHERE id=?").bind(id).first();
    if (!x || !x.email) return J({ e: "User not found" }, 400);
    const code = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
    await db.prepare("INSERT INTO rst(u,req,code,exp,tries) VALUES(?,?,?,?,0) ON CONFLICT(u) DO UPDATE SET code=excluded.code,exp=excluded.exp,tries=0").bind(id, now, code, now + 864e5).run();
    return J({ code, email: x.email, msg: "Code created" });
  }
  if (a === "adpw") {
    const id = Number(b.id), pw = String(b.pass || "").trim(), x = await db.prepare("SELECT email FROM users WHERE id=?").bind(id).first();
    if (!x || !x.email) return J({ e: "User not found" }, 400);
    if (pw.length < 6 || pw.length > 100) return J({ e: "Password must be 6+ characters" }, 400);
    await setPw(db, id, pw);
    return J({ msg: "Password changed" });
  }
  if (a === "adte") {
    const rw = r2(Number(b.rw)), t = String(b.title || "").trim().slice(0, 80), url = String(b.url || "").trim();
    if (!t || !/^https?:\/\//.test(url) || !(rw > 0)) return J({ e: "Title, a full link (https://) and reward are needed" }, 400);
    await db.prepare("UPDATE tasks SET title=?,url=?,rw=? WHERE id=?").bind(t, url, rw, Number(b.id)).run();
    return J({ msg: "Task saved" });
  }
  if (a === "adw") {
    const id = Number(b.id), w = await db.prepare("SELECT u,amt FROM wd WHERE id=? AND st='p'").bind(id).first();
    if (!w) return J({ e: "Already handled" }, 400);
    if (b.ok) { await db.prepare("UPDATE wd SET st='d' WHERE id=? AND st='p'").bind(id).run(); return J({ msg: "Marked as paid" }) }
    if (await ch(db.prepare("UPDATE wd SET st='r' WHERE id=? AND st='p'").bind(id))) await db.batch(credit(db, w.u, w.amt, "refund"));
    return J({ msg: "Rejected and refunded" });
  }
  if (a === "adj") {
    const amt = r2(Number(b.amt)); if (!amt) return J({ e: "Enter an amount" }, 400);
    await db.batch(credit(db, Number(b.id), amt, "admin")); return J({ msg: "Balance adjusted" });
  }
  if (a === "adb") { await db.prepare("UPDATE users SET banned=? WHERE id=? AND (email IS NULL OR email<>?)").bind(b.on ? 1 : 0, Number(b.id), u.email).run(); return J({ msg: "Done" }) }
  if (a === "adt") {
    const rw = r2(Number(b.rw)), t = String(b.title || "").trim().slice(0, 80), url = String(b.url || "").trim();
    if (!t || !/^https?:\/\//.test(url) || !(rw > 0)) return J({ e: "Title, a full link (https://) and reward are needed" }, 400);
    await db.prepare("INSERT INTO tasks(title,url,rw) VALUES(?,?,?)").bind(t, url, rw).run(); return J({ msg: "Task added" });
  }
  if (a === "adx") { await db.prepare("UPDATE tasks SET on1=0 WHERE id=?").bind(Number(b.id)).run(); return J({ msg: "Task removed" }) }
  if (a === "adcfg") {
    for (const k of Object.keys(DEF)) {
      if (b[k] === undefined) continue;
      let v = String(b[k]).slice(0, 400);
      if (NUM.includes(k)) { v = Number(v); if (!isFinite(v) || v < 0) return J({ e: "Invalid " + k }, 400) }
      if (k === "wm") { v = v.split(",").map(x => x.trim().toLowerCase()).filter(x => ["bkash", "nagad", "paypal"].includes(x)).join(","); if (!v) return J({ e: "Choose at least one withdraw method" }, 400) }
      await db.prepare("INSERT INTO cfg(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(k, String(v)).run();
    }
    return J({ msg: "Settings saved" });
  }
  return J({ e: "Unknown action" }, 400);
}

// ---------------------------------------------------------------- PWA assets
const SW = `const CACHE='spc-v2';
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['/','/icon.svg','/manifest.json'])));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==CACHE).map(x=>caches.delete(x)))));self.clients.claim()});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(u.pathname==='/api'||e.request.method!=='GET')return;
  e.respondWith(fetch(e.request).then(res=>{
    if(res.ok){const c=res.clone();caches.open(CACHE).then(k=>k.put(e.request,c))}
    return res
  }).catch(()=>caches.match(e.request).then(r=>r||caches.match('/'))))
});`;

const MANIFEST = JSON.stringify({
  name: "SPC Earn", short_name: "SPC",
  description: "Complete tasks, check in, get paid",
  start_url: "/", display: "standalone",
  background_color: "#050B1A", theme_color: "#050B1A",
  orientation: "portrait",
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" }
  ]
});

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#1A1F2E"/><circle cx="256" cy="220" r="150" fill="none" stroke="#4F82FF" stroke-width="6" opacity="0.25"/><g transform="translate(256 220)" fill="none" stroke="#6BA6FF" stroke-width="14" stroke-linecap="round"><circle r="24" fill="#4F82FF" stroke="none"/><path d="M0-24V-100M-24 0H-100M24 0H100M0 24V100M-18-18L-72-72M18-18L72-72M-18 18L-72 72M18 18L72 72"/></g><text x="256" y="430" text-anchor="middle" fill="#E4E8F0" font-family="Arial,sans-serif" font-weight="900" font-size="72">SPC</text></svg>';

export default {
  async fetch(req, env) {
    try {
      const p = new URL(req.url).pathname;
      if (p === "/api" && req.method === "POST") return await api(req, env);
      if (p === "/manifest.json") return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json", "cache-control": "public,max-age=3600" } });
      if (p === "/sw.js") return new Response(SW, { headers: { "content-type": "application/javascript", "cache-control": "no-cache" } });
      if (p === "/icon.svg") return new Response(ICON, { headers: { "content-type": "image/svg+xml", "cache-control": "public,max-age=86400" } });
      return new Response(HTML, { headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" } });
    } catch (e) { return J({ e: "Server error" }, 500) }
  }
};

// ---------------------------------------------------------------- Frontend
const HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#050B1A"><title>Earn</title>
<link rel="manifest" href="/manifest.json">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
html{scroll-behavior:smooth}body{background:#1A1F2E;color:#E4E8F0;font-family:'Inter',Arial,sans-serif;overflow-x:hidden}
:root{--bg:#050B1A;--bg-soft:#0B1630;--card:#0A1730;--card-hover:#102248;--border:rgba(110,160,255,.12);--border-strong:rgba(110,160,255,.24);--blue:#4F82FF;--blue-soft:#7CB4FF;--gold:#F0D27A;--gold2:#C79A3B;--blue-glow:rgba(79,130,255,.25);--text:#E8F0FF;--text-dim:#7F93B8;--text-soft:#AEBFE0;--success:#4ADE80;--warning:#FBBF24;--danger:#F87171;
--a:#4ADE80;--gd:#FBBF24;--ln:rgba(255,255,255,.12);--mu:#8B95AD;--rd:#F87171}
.bg-glow{position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:0}.glow{position:absolute;border-radius:50%;filter:blur(5.625rem);opacity:.15}
.glow1{width:18.75rem;height:18.75rem;background:#4F82FF;top:-100px;left:-100px;animation:gf 20s ease-in-out infinite}.glow2{width:15rem;height:15rem;background:#6BA6FF;top:40%;right:-120px;animation:gf 24s ease-in-out infinite reverse}.glow3{width:17.5rem;height:17.5rem;background:#3A63CC;bottom:0;left:-100px;animation:gf 22s ease-in-out infinite}
@keyframes gf{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(1.875rem,-40px) scale(1.15)}}
#app{width:100%;max-width:32.5rem;margin:auto;min-height:100vh;padding:0.875rem 1rem calc(6.875rem + env(safe-area-inset-bottom));position:relative;z-index:1}
.fade-in{animation:fi .5s cubic-bezier(.2,.8,.2,1) both}@keyframes fi{from{opacity:0;transform:translateY(0.875rem)}to{opacity:1;transform:none}}
header{display:flex;align-items:center;justify-content:space-between;padding:0.625rem 0 1rem}.brand{display:flex;align-items:center;gap:0.75rem}
.spider-logo{width:3.25rem;height:3.25rem;border-radius:1rem;display:grid;place-items:center;background:linear-gradient(145deg,#4F82FF,#3A63CC);box-shadow:0 0.25rem 1.25rem rgba(79,130,255,.35)}.spider-logo svg{width:1.75rem;height:1.75rem;color:#fff}
.brand-name{font-size:1.25rem;font-weight:900;letter-spacing:1px;line-height:1;background:linear-gradient(135deg,#E4E8F0,#6BA6FF);-webkit-background-clip:text;background-clip:text;color:transparent}.brand-sub{font-size:0.75rem;color:var(--text-dim);font-weight:600;margin-top:0.3125rem}
.profile{display:flex;align-items:center;gap:0.4375rem;border:1px solid var(--border);border-radius:1.5rem;background:var(--card);padding:0.375rem 0.75rem 0.375rem 0.375rem;font-size:0.75rem;font-weight:700;cursor:pointer;max-width:8.75rem}.profile span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.avatar{width:1.75rem;height:1.75rem;border-radius:50%;background:linear-gradient(135deg,#4F82FF,#6BA6FF);display:grid;place-items:center;font-size:0.75rem;color:#fff;font-weight:800;flex:none}
.hero{min-height:12.5rem;border-radius:1.5rem;padding:1.375rem 1.125rem;margin-bottom:0.875rem;background:linear-gradient(135deg,#2D3A5C,#1E2942);overflow:hidden;position:relative;box-shadow:0 0.5rem 1.875rem rgba(0,0,0,.25);border:1px solid var(--border-strong)}
.hero::before{content:"";position:absolute;top:-50%;right:-20%;width:18.75rem;height:18.75rem;border-radius:50%;background:radial-gradient(circle,rgba(79,130,255,.2),transparent 70%)}
.hero-copy{position:relative;z-index:2;width:62%}.hero h1{font-size:1.875rem;line-height:1;font-weight:900;letter-spacing:-1px;color:#F0F3F9;word-break:break-word}
.hero h1 span{background:linear-gradient(90deg,#6BA6FF,#A8C4FF);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero h2{font-size:1.188rem;line-height:1.15;font-weight:800;margin:0.5rem 0 0.625rem}.hero p{font-size:0.6875rem;color:var(--text-soft);margin-bottom:1rem;line-height:1.5}
.cta{border:none;border-radius:1.625rem;padding:0.8125rem 1.25rem;background:linear-gradient(135deg,#4F82FF,#3A63CC);color:#fff;font-size:0.7812rem;font-weight:800;font-family:inherit;cursor:pointer;box-shadow:0 0.25rem 1rem rgba(79,130,255,.4)}.cta:active{transform:scale(.95)}
.hero-art{position:absolute;right:-10px;top:0;width:52%;height:100%;display:grid;place-items:center}
.web{position:absolute;width:11.25rem;height:11.25rem;border-radius:50%;border:1px solid rgba(107,166,255,.2);animation:spin 25s linear infinite}
.web::before,.web::after{content:"";position:absolute;inset:1.125rem;border:1px solid rgba(107,166,255,.18);border-radius:50%;transform:rotate(35deg) scaleX(.55)}.web::after{transform:rotate(-35deg) scaleX(.55)}
.spider-art{color:#6BA6FF;z-index:1;filter:drop-shadow(0 0.25rem 0.75rem rgba(79,130,255,.4));animation:fl 3s ease-in-out infinite;text-align:center}.spider-art svg{width:3.875rem;height:3.875rem}
@keyframes spin{to{transform:rotate(360deg)}}@keyframes fl{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.6;transform:scale(1.05)}}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:0.5rem;margin-bottom:0.875rem}.stat{background:var(--card);border:1px solid var(--border);border-radius:0.875rem;padding:0.6875rem 0.5rem;text-align:center}
.stat-val{font-size:1rem;font-weight:900;line-height:1;font-variant-numeric:tabular-nums}.stat-val.blue{color:var(--blue-soft)}.stat-val.green{color:var(--success)}.stat-lbl{font-size:0.5938rem;color:var(--text-dim);font-weight:600;margin-top:0.25rem}
.balance{border-radius:1.5rem;padding:1.25rem;background:var(--card);border:1px solid var(--border-strong);box-shadow:0 0.375rem 1.5rem rgba(0,0,0,.2);margin-bottom:0.875rem;position:relative;overflow:hidden}
.balance::before{content:"";position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,#4F82FF,transparent)}
.bal-top small{font-size:0.7188rem;color:var(--text-dim);font-weight:600}.amount{font-size:clamp(1.625rem,6.5vw,2rem);font-weight:900;letter-spacing:-1px;line-height:1.1;margin:0.5rem 0 0.375rem;font-variant-numeric:tabular-nums}
.usd{font-size:0.6875rem;color:var(--text-dim);font-weight:500;margin-bottom:1rem}.bal-actions{display:flex;gap:0.5625rem}
.bal-actions button{flex:1;border:1px solid var(--border-strong);border-radius:0.875rem;padding:0.75rem 0.5rem;background:var(--bg-soft);color:var(--text);font-weight:700;font-size:0.75rem;font-family:inherit;cursor:pointer}
.bal-actions button.primary{background:linear-gradient(135deg,#4F82FF,#3A63CC);border-color:transparent;color:#fff;box-shadow:0 0.25rem 0.875rem rgba(79,130,255,.35)}.bal-actions button:active{transform:scale(.96)}
.streak{display:flex;align-items:center;gap:0.75rem;background:linear-gradient(135deg,rgba(251,191,36,.15),rgba(251,191,36,.08));border-radius:1rem;padding:0.75rem 0.875rem;margin-bottom:0.875rem;border:1px solid rgba(251,191,36,.25)}
.streak-icon{width:2.375rem;height:2.375rem;border-radius:50%;background:rgba(251,191,36,.15);display:grid;place-items:center;font-size:1.375rem;flex:none}.streak-text{flex:1;min-width:0}.streak-text b{font-size:0.7812rem;color:#FCD34D;display:block;font-weight:800}.streak-text small{font-size:0.6562rem;color:var(--text-soft);display:block;margin-top:2px}
.streak-cta{background:linear-gradient(135deg,#FBBF24,#F59E0B);color:#1A1F2E;border:none;border-radius:1.25rem;padding:0.5rem 0.875rem;font-size:0.6875rem;font-weight:800;font-family:inherit;cursor:pointer;flex:none}.streak-cta:disabled{opacity:.5}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:0.625rem;margin-bottom:0.875rem}.tile{border:1px solid var(--border);border-radius:1.125rem;background:var(--card);display:flex;align-items:center;justify-content:center;flex-direction:column;text-align:center;gap:0.4375rem;padding:0.875rem 0.25rem;cursor:pointer;position:relative}
.tile:active{transform:scale(.95)}.tile-icon{width:2.375rem;height:2.375rem;border-radius:0.75rem;display:grid;place-items:center;background:rgba(79,130,255,.15);color:var(--blue-soft)}.tile-icon svg{width:1.188rem;height:1.188rem}
.tile strong{font-size:0.6875rem;font-weight:700}.tile small{font-size:0.5938rem;color:var(--text-dim)}.badge-dot{position:absolute;top:0.5625rem;right:0.5625rem;width:0.4375rem;height:0.4375rem;border-radius:50%;background:var(--success);box-shadow:0 0 0.375rem var(--success);animation:pulse 1.5s infinite}
.tasks{border:1px solid var(--border);border-radius:1.375rem;background:var(--card);overflow:hidden;margin-bottom:0.875rem}.section-head{padding:0.9375rem 1.125rem;background:rgba(79,130,255,.06);border-bottom:1px solid var(--border)}.section-head h3{font-size:0.9375rem;font-weight:800;margin:0}
.task{display:flex;align-items:center;gap:0.6875rem;padding:0.9375rem 1.125rem;border-bottom:1px solid var(--border)}.task:last-child{border-bottom:none}
.task-icon{width:2.75rem;height:2.75rem;border-radius:0.875rem;display:grid;place-items:center;flex:none;background:rgba(79,130,255,.12);font-size:1.25rem}.task-text{flex:1;min-width:0}
.task-text b{font-size:0.8125rem;display:block;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.task-text small{font-size:0.6875rem;color:var(--text-dim);display:block;margin-top:0.1875rem}
.task-right{display:flex;flex-direction:column;align-items:flex-end;gap:0.375rem;flex:none}.reward{font-size:0.6875rem;color:var(--blue-soft);font-weight:800}
.start{border:none;border-radius:1.25rem;padding:0.5625rem 1rem;background:linear-gradient(135deg,#4F82FF,#3A63CC);color:#fff;font-size:0.6875rem;font-weight:800;font-family:inherit;cursor:pointer;white-space:nowrap;box-shadow:0 0.1875rem 0.625rem rgba(79,130,255,.3)}
.start.gold{background:linear-gradient(135deg,#FBBF24,#F59E0B);color:#1A1F2E}.start:active{transform:scale(.94)}.start:disabled{background:rgba(74,222,128,.15);color:var(--success);box-shadow:none}
.progress-wrap{height:0.25rem;background:rgba(79,130,255,.12);border-radius:0.25rem;margin-top:0.4375rem;overflow:hidden}.progress-bar{height:100%;background:linear-gradient(90deg,#4F82FF,#6BA6FF);border-radius:0.25rem;transition:width .3s linear}
.promos{display:grid;grid-template-columns:1fr 1fr;gap:0.6875rem;margin-bottom:0.875rem}.promo{border:1px solid var(--border);border-radius:1.125rem;background:var(--card);display:flex;align-items:center;gap:0.625rem;padding:0.875rem;cursor:pointer}.promo:active{transform:scale(.97)}
.promo .emoji{width:2.75rem;height:2.75rem;border-radius:0.8125rem;background:rgba(79,130,255,.12);display:grid;place-items:center;flex:none;font-size:1.375rem}.promo b{font-size:0.75rem;display:block;margin-bottom:0.25rem}.promo small{font-size:0.625rem;color:var(--text-dim)}
nav{position:fixed;bottom:0;left:50%;transform:translateX(-50%);width:100%;max-width:32.5rem;height:calc(4.625rem + env(safe-area-inset-bottom));padding-bottom:env(safe-area-inset-bottom);background:rgba(26,31,46,.96);backdrop-filter:blur(1.25rem);border-top:1px solid var(--border-strong);display:flex;justify-content:space-around;align-items:center;z-index:10}
.navitem{font-size:0.625rem;color:var(--text-dim);text-align:center;min-width:3.25rem;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:0.25rem;padding:0.375rem 0;position:relative;cursor:pointer}.navitem svg{width:1.375rem;height:1.375rem}
.navitem.active{color:var(--blue-soft)}.navitem.active::before{content:"";position:absolute;top:-6px;left:50%;transform:translateX(-50%);width:1.5rem;height:0.1875rem;border-radius:0 0 0.1875rem 0.1875rem;background:var(--blue)}
.nav-spider{width:3.625rem;height:3.625rem;border-radius:50%;display:grid;place-items:center;background:linear-gradient(145deg,#4F82FF,#3A63CC);box-shadow:0 0.25rem 1rem rgba(79,130,255,.4);margin-top:-26px;cursor:pointer}.nav-spider svg{width:1.625rem;height:1.625rem;color:#fff}.nav-spider:active{transform:scale(.92)}
#ts{position:fixed;bottom:calc(6rem + env(safe-area-inset-bottom));left:50%;transform:translateX(-50%) translateY(1.25rem);background:#2D3A5C;padding:0.75rem 1.25rem;border-radius:1.375rem;font-size:0.75rem;font-weight:600;z-index:20;opacity:0;pointer-events:none;transition:.35s;border:1px solid var(--border-strong);box-shadow:0 0.5rem 1.5rem rgba(0,0,0,.4);max-width:92%;text-align:center}#ts.on{opacity:1;transform:translateX(-50%)}
.confetti{position:fixed;width:0.5rem;height:0.5rem;z-index:30;pointer-events:none;border-radius:2px}
.c{background:var(--card);border:1px solid var(--border);border-radius:1.125rem;padding:1rem;margin-bottom:0.75rem}.g{display:grid;gap:0.625rem;grid-template-columns:repeat(auto-fit,minmax(8.125rem,1fr))}
.b{width:100%;padding:0.75rem;border:0;border-radius:0.875rem;background:linear-gradient(135deg,#4F82FF,#3A63CC);color:#fff;font-weight:800;font-size:0.875rem;font-family:inherit;margin-top:0.375rem;box-shadow:0 0.25rem 0.875rem rgba(79,130,255,.3);cursor:pointer}.b:active{transform:scale(.97)}.b:disabled{background:rgba(74,222,128,.12);color:var(--success);box-shadow:none}
.b.x{background:var(--danger);color:#fff;box-shadow:none}.b.gd{background:linear-gradient(135deg,#FBBF24,#F59E0B);color:#1A1F2E}.b.l{background:none;box-shadow:none;color:var(--text-dim);font-weight:500}
.r .b{width:auto;padding:0.5rem 0.75rem;font-size:0.8125rem;margin:0}.r{display:flex;justify-content:space-between;gap:0.5rem;align-items:center;word-break:break-all;padding:0.5rem 0}
input,select{width:100%;padding:0.75rem;margin:0.3125rem 0;border-radius:0.75rem;border:1px solid var(--border-strong);background:var(--bg-soft);color:var(--text);font-size:1rem;font-family:inherit}
.m{color:var(--text-dim);font-size:0.75rem}h3{margin:0.875rem 0 0.5rem}.big{font-size:2.125rem;font-weight:900;color:var(--blue-soft)}
.stat3{display:grid;grid-template-columns:repeat(3,1fr);gap:0.5rem;margin:0.375rem 0 0.75rem;text-align:center}.stat3>div{background:var(--bg-soft);border:1px solid var(--border);border-radius:0.75rem;padding:0.5625rem 0.25rem}.stat3 span{display:block;color:var(--text-dim);font-size:0.625rem;text-transform:uppercase}.stat3 b{font-size:0.9375rem}
.sg{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:0.25rem;background:var(--bg-soft);border:1px solid var(--border);border-radius:0.875rem;padding:0.25rem;margin-bottom:0.75rem}.sg a{padding:0.625rem 0;text-align:center;border-radius:0.625rem;color:var(--text-dim);font-weight:700;font-size:0.8125rem;cursor:pointer}.sg a.on{background:linear-gradient(135deg,#4F82FF,#3A63CC);color:#fff}
.chp{display:inline-block;padding:2px 0.5625rem;border-radius:0.75rem;font-size:0.625rem;font-weight:800}.chp.a{background:rgba(74,222,128,.15);color:var(--success)}.chp.p{background:rgba(251,191,36,.15);color:var(--warning)}.chp.x{background:rgba(248,113,113,.15);color:var(--danger)}
/* CHECK-IN GRID */
.ck-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:0.3125rem;margin:0.75rem 0 0.875rem}
.ck-d{border:1px solid var(--border);border-radius:0.625rem;padding:0.4375rem 2px;text-align:center;font-size:0.5625rem;line-height:1.3}
.ck-d b{font-size:0.625rem;display:block;margin:2px 0}
.ck-d.ck-c{background:rgba(74,222,128,.12);border-color:rgba(74,222,128,.4)}
.ck-d.ck-c b{color:var(--success)}
.ck-d.ck-t{background:rgba(251,191,36,.12);border-color:rgba(251,191,36,.5);animation:pulse 1.5s ease-in-out infinite}
.ck-d.ck-t b{color:var(--warning)}
.ck-d.ck-l{opacity:.45}
/* SPIN */
.spin-wrap{position:relative;width:min(17.5rem,76vw);height:min(17.5rem,76vw);margin:1.5rem auto 1.75rem}
.spin-wheel{position:absolute;inset:0;border-radius:50%;box-shadow:0 0 0 0.5rem rgba(79,130,255,.15),0 0.625rem 2.5rem rgba(79,130,255,.4);transition:transform 4.5s cubic-bezier(.17,.67,.2,1);overflow:hidden}
.spin-wheel::after{content:"";position:absolute;inset:0;border-radius:50%;box-shadow:inset 0 0 2.5rem rgba(0,0,0,.35);pointer-events:none}
.spin-lbl{position:absolute;transform:translate(-50%,-50%);font-size:0.75rem;font-weight:900;color:#fff;text-shadow:0 1px 0.1875rem rgba(0,0,0,.7);pointer-events:none;white-space:nowrap;z-index:1}
.spin-pointer{position:absolute;top:-16px;left:50%;transform:translateX(-50%);font-size:1.875rem;color:#fff;z-index:2;filter:drop-shadow(0 2px 0.5rem rgba(79,130,255,.8))}
.spin-btn{margin-top:0.375rem;padding:0.9375rem 2.625rem;border-radius:1.75rem;border:0;background:linear-gradient(135deg,#4F82FF,#3A63CC);color:#fff;font-weight:900;font-size:0.9375rem;font-family:inherit;cursor:pointer;box-shadow:0 0.375rem 1.25rem rgba(79,130,255,.5);letter-spacing:.5px}
.spin-btn:active{transform:scale(.95)}
.spin-btn:disabled{opacity:.5;cursor:default}
@media(max-width:390px){.hero h1{font-size:1.625rem}.hero-copy{width:66%}.spider-art svg{width:3rem;height:3rem}.tile strong{font-size:0.625rem}.ck-grid{gap:0.25rem}.ck-d{padding:0.375rem 1px;font-size:0.5rem}.ck-d b{font-size:0.5625rem}.spin-lbl{font-size:0.625rem}}

html{font-size:clamp(14px,3.9vw,17.5px)}
body{background:repeating-conic-gradient(from 0deg at 50% 0,rgba(79,157,255,.045) 0 1deg,transparent 1deg 14deg),repeating-radial-gradient(circle at 50% 0,rgba(79,157,255,.04) 0 1px,transparent 1px 2.7rem),radial-gradient(120% 55% at 50% -8%,#0B2B66 0,transparent 62%),#050B1A;background-attachment:fixed}
.c,.stat,.tasks,.tile,.balance,.promo{background:linear-gradient(160deg,#0B1834,#070F22)}
nav{background:rgba(5,11,26,.94)}#ts{background:#0F2250}
.ttl{text-align:center;padding:.2rem 0 1rem}
.ttl h1{font-size:clamp(1.5rem,7.5vw,2.4rem);font-weight:900;letter-spacing:.02em;color:var(--gold);text-shadow:0 0 1.2rem rgba(240,210,122,.25);word-break:break-word}
.ttl span{display:block;margin-top:.4rem;font-size:.8rem;font-weight:800;letter-spacing:.12em;color:var(--blue-soft)}
.mcard{display:flex;align-items:center;gap:.9rem;padding:1rem;border:1.5px solid rgba(240,210,122,.55);border-radius:1.2rem;background:linear-gradient(160deg,rgba(18,38,84,.75),rgba(7,15,34,.9));margin-bottom:1rem;position:relative;box-shadow:0 .5rem 1.8rem rgba(0,0,0,.4)}
.mav{flex:none;width:clamp(3.4rem,17vw,4.6rem);aspect-ratio:1;border-radius:50%;display:grid;place-items:center;font-size:1.8rem;font-weight:900;color:#04122E;background:linear-gradient(135deg,#7CB4FF,#2F6BFF);border:.18rem solid var(--gold)}
.mi{min-width:0;flex:1}.mi b{display:block;font-size:clamp(1.1rem,5vw,1.5rem);font-weight:900;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-right:4.6rem}
.mi small{display:block;color:var(--blue-soft);font-size:.8rem;margin:.15rem 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mi em{display:block;font-style:normal;font-size:.75rem;font-weight:700;color:var(--gold)}
.vb{position:absolute;top:.7rem;right:.7rem;padding:.25rem .9rem;border-radius:2rem;font-size:.7rem;font-weight:900;letter-spacing:.08em;color:#2A1D02;background:linear-gradient(135deg,#F6DC8D,#C79A3B)}
.hl{text-align:center;margin:1.2rem 0 .9rem}.hl h2{font-size:clamp(1.5rem,8vw,2.6rem);font-weight:900;color:var(--blue-soft);text-shadow:0 0 1.5rem rgba(79,157,255,.45)}
.hl p{color:var(--text-dim);font-size:clamp(.8rem,3.4vw,1rem);font-weight:600;margin-top:.3rem}
.sbx{display:grid;grid-template-columns:repeat(3,1fr);gap:.6rem;margin-bottom:1rem}.sbx div{text-align:center;padding:.7rem .3rem;border:1px solid rgba(240,210,122,.3);border-radius:.9rem;background:rgba(8,16,36,.7)}
.sbx span{display:block;font-size:clamp(.55rem,2.5vw,.7rem);font-weight:800;color:var(--text-dim);letter-spacing:.06em}.sbx b{display:block;font-size:clamp(1.1rem,5.5vw,1.7rem);font-weight:900;margin-top:.2rem}
.banner{display:block;width:100%;text-align:center;border:0;border-radius:1.1rem;padding:1.1rem .8rem;margin:0 0 .8rem;cursor:pointer;font-family:inherit;color:#241A02;background:linear-gradient(135deg,#F6DC8D,#C79A3B);box-shadow:0 .4rem 1.6rem rgba(240,210,122,.25)}
.banner b{display:block;font-size:clamp(1.2rem,6.2vw,2rem);font-weight:900}.banner small{display:block;font-size:clamp(.7rem,3vw,.9rem);font-weight:700;margin-top:.2rem}.banner:active{transform:scale(.98)}
.joinme{text-align:center;font-size:.78rem;font-weight:700;color:var(--text-soft);word-break:break-all;margin-bottom:.2rem}
</style></head><body><div class="bg-glow"><div class="glow glow1"></div><div class="glow glow2"></div><div class="glow glow3"></div></div><div id="app"><p class="m" style="padding:40px;text-align:center">Loading…</p></div><div id="ts"></div><nav id="nav"></nav>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let TK=localStorage.getItem("t"),S=null,tab="h",wsub="w",off=0,AD=null,AQ="",mode="login",AU=null,LC=null,DI=null,wheelRot=0;
const money=n=>S.c.cur+(+n).toFixed(2);
const fmt=ms=>{const s=Math.max(0,Math.floor(ms/1e3));return Math.floor(s/3600)+"h "+Math.floor(s%3600/60)+"m "+s%60+"s"};
const sv=(p,w)=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="'+(w||2)+'" stroke-linecap="round" stroke-linejoin="round">'+p+'</svg>';
const SPD=sv('<circle cx="12" cy="12" r="2.5"/><path d="M12 9.5V4M9 10l-4-3M15 10l4-3M9.5 12H4M14.5 12H20M9 14l-4 3M15 14l4 3M12 14.5V20"/>',1.8);
const IC={h:'<path d="M3 10l9-7 9 7v10a2 2 0 01-2 2H5a2 2 0 01-2-2V10z"/>',t:'<rect x="3" y="4" width="18" height="18" rx="3"/><path d="M8 10h8M8 14h5"/>',w:'<rect x="2" y="6" width="20" height="14" rx="3"/><path d="M2 10h20M16 14h2"/>',p:'<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-7 8-7s8 3 8 7"/>',
 cal:'<rect x="3" y="4" width="18" height="18" rx="3"/><path d="M3 10h18M8 2v4M16 2v4"/>',us:'<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3 3-5 6-5s6 2 6 5M17 11a3 3 0 100-6M21 20c0-2-1.5-3.5-4-4"/>',ck:'<path d="M9 11l3 3 8-8"/><path d="M20 12v6a2 2 0 01-2 2H6a2 2 0 01-2-2V6a2 2 0 012-2h9"/>',
 spin:'<circle cx="12" cy="12" r="10"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12"/><circle cx="12" cy="12" r="3"/>'};
function toast(m){const e=$("ts");e.textContent=m;e.className="on";clearTimeout(toast.t);toast.t=setTimeout(()=>{e.className=""},2600)}
function confetti(el){if(!el)return;const r=el.getBoundingClientRect(),cl=["#4F82FF","#6BA6FF","#4ADE80","#FBBF24","#A8C4FF"];
 for(let i=0;i<22;i++){const c=document.createElement("div");c.className="confetti";c.style.background=cl[i%5];c.style.left=r.left+r.width/2+"px";c.style.top=r.top+r.height/2+"px";document.body.appendChild(c);
  const an=Math.random()*6.28,v=70+Math.random()*140,dx=Math.cos(an)*v,dy=Math.sin(an)*v-90;
  c.animate([{transform:"translate(0,0) rotate(0)",opacity:1},{transform:"translate("+dx+"px,"+(dy+200)+"px) rotate("+Math.random()*720+"deg)",opacity:0}],{duration:1000+Math.random()*400,easing:"cubic-bezier(.2,.7,.3,1)"}).onfinish=()=>c.remove()}}
async function api(a,d){const r=await fetch("/api",{method:"POST",headers:{authorization:"Bearer "+(TK||"")},body:JSON.stringify(Object.assign({a:a},d||{}))});const j=await r.json();
 if(r.status===401&&["login","reg","guest","fpr","fpc"].indexOf(a)<0){TK=null;localStorage.removeItem("t");S=null;setTimeout(boot,0);throw 0}return j}
async function load(){S=await api("me");off=S.now-Date.now();if(S.adm&&tab=="a")await adload();render()}
async function adload(q){if(q!==undefined)AQ=q;AD=await api("ad",{q:AQ})}
async function act(a,d,el){try{const j=await api(a,d);if(j.e){toast(j.e);return}
 if(j.t){TK=j.t;localStorage.setItem("t",TK);localStorage.setItem("rg","1");mode="login"}
 if(j.code)LC={e:j.email,c:j.code};
 if(j.msg){toast(j.msg);if(["ci","tc"].indexOf(a)>-1)confetti(el)}
 if(a=="fpr"){mode="reset";render();return}
 await load()}catch(e){}}
function authCard(){const em='<input name="email" type="email" placeholder="Email">',m=mode;let x='<div class="c fade-in" data-f>';
 if(m=="reg")x+='<b>Create account</b><input name="name" placeholder="Your name">'+em+'<input name="pass" type="password" placeholder="Password (6+ characters)"><button class="b" data-a="reg">Register</button><button class="b l" data-a="mode" data-m="login">Have an account? Login</button>';
 else if(m=="forgot")x+='<b>Forgot password</b><p class="m">Enter your email. You will get a 6-digit code (by email, or from the admin).</p>'+em+'<button class="b" data-a="fpr">Request reset code</button><button class="b l" data-a="mode" data-m="reset">I already have a code</button><button class="b l" data-a="mode" data-m="login">Back to login</button>';
 else if(m=="reset")x+='<b>Reset password</b>'+em+'<input name="code" inputmode="numeric" placeholder="6-digit code from admin"><input name="pass" type="password" placeholder="New password (6+ characters)"><button class="b" data-a="fpc">Set new password</button><button class="b l" data-a="mode" data-m="login">Back to login</button>';
 else x+='<b>Login</b>'+em+'<input name="pass" type="password" placeholder="Password"><button class="b" data-a="login">Login</button><button class="b l" data-a="mode" data-m="forgot">Forgot password?</button><button class="b l" data-a="mode" data-m="reg">New here? Register</button>';
 return x+'</div>'}
function auth(){return '<div class="fade-in" style="text-align:center;padding:40px 0 18px"><div class="spider-logo" style="margin:0 auto 12px">'+SPD+'</div><div class="brand-name" style="font-size:26px">EARN</div><div class="m" style="margin-top:6px">Complete tasks. Check in. Get paid.</div></div>'+authCard()}
function head(){const u=S.u;return '<header class="fade-in"><div class="brand"><div class="spider-logo">'+SPD+'</div><div><div class="brand-name">'+esc(S.c.name.toUpperCase())+'</div><div class="brand-sub">Task Earn</div></div></div><div class="profile" data-a="tab" data-t="p"><div class="avatar">'+esc((u.name||"?").charAt(0).toUpperCase())+'</div><span>'+esc(u.name.split(" ")[0])+'</span></div></header>'}
function ci(){const u=S.u,arr=S.c.ci.split(",").map(Number),L=arr.length,cnt=u.ci?((u.n-1)%L)+1:u.n%L;return{arr:arr,cnt:cnt,done:u.ci}}
function home(){const u=S.u,c=S.c,k=ci(),done=S.tk.filter(t=>t.d).length,lk=location.origin+"/?ref="+u.code;
 return (u.email?'':'<div class="c" data-a="tab" data-t="w" style="cursor:pointer;border-color:rgba(79,130,255,.4)"><b>👤 You are using the app as Guest</b><p class="m" style="margin-top:4px">Register (free) to withdraw your balance. Tap here.</p></div>')+(c.notice?'<div class="c" style="border-color:rgba(251,191,36,.4);text-align:center">📢 '+esc(c.notice)+'</div>':'')+
 '<section class="ttl fade-in"><h1>'+esc(c.name.toUpperCase())+'</h1><span>PROUD MEMBER</span></section>'+
 '<section class="mcard fade-in"><div class="mav">'+esc((u.name||"?").charAt(0).toUpperCase())+'</div><div class="mi"><b>'+esc(u.name)+'</b><small>'+(u.email?esc(u.email):'Guest account')+'</small><em>Member #'+u.id+' &nbsp;|&nbsp; '+(u.email?'Verified':'Not registered')+'</em></div><div class="vb">'+(u.email?'MEMBER':'GUEST')+'</div></section>'+
 '<section class="hl fade-in"><h2>EARN EVERY DAY</h2><p>Complete tasks, check in and spin to grow your balance</p></section>'+
 '<section class="sbx fade-in"><div><span>TASKS DONE</span><b>'+done+'</b></div><div><span>REFERRALS</span><b>'+S.rc.k+'</b></div><div><span>STREAK</span><b>'+u.n+' d</b></div></section>'+
 '<section class="balance fade-in"><div class="bal-top"><small>Your Balance</small></div><div class="amount">'+money(u.bal)+'</div><div class="usd">Minimum withdraw '+money(c.minw)+' · bKash · Nagad · PayPal</div><div class="bal-actions"><button class="primary" data-a="tab" data-t="w">Withdraw</button><button data-a="tab" data-t="r">Invite & Earn</button></div></section>'+
 '<section class="streak fade-in"><div class="streak-icon">🔥</div><div class="streak-text"><b>'+u.n+'-Day Streak!</b><small>'+(k.done?'Come back tomorrow for more':'Claim today bonus +'+money(k.arr[k.cnt]||0))+'</small></div><button class="streak-cta" data-a="ci"'+(k.done?' disabled':'')+'>'+(k.done?'✓ Done':'Claim')+'</button></section>'+
 '<section class="tiles fade-in"><div class="tile" data-a="tab" data-t="t"><div class="tile-icon">'+sv(IC.cal)+'</div><strong>Tasks</strong><small>'+S.tk.filter(t=>!t.d).length+' open</small></div><div class="tile" data-a="tab" data-t="c">'+(k.done?'':'<div class="badge-dot"></div>')+'<div class="tile-icon">'+sv(IC.ck)+'</div><strong>Check-in</strong><small>'+(k.done?'Done ✓':'21 days')+'</small></div><div class="tile" data-a="tab" data-t="s">'+(u.spun?'':'<div class="badge-dot"></div>')+'<div class="tile-icon">'+sv(IC.spin)+'</div><strong>Spin</strong><small>'+(u.spun?'Spun ✓':'Win big')+'</small></div><div class="tile" data-a="tab" data-t="r"><div class="tile-icon">'+sv(IC.us)+'</div><strong>Refer</strong><small>+'+money(c.ref)+'</small></div></section>'+
 '<button class="banner fade-in" data-a="tab" data-t="t"><b>START EARNING</b><small>Complete tasks and claim your daily rewards</small></button>'+
 '<p class="joinme">Join me: '+esc(lk)+'</p><button class="b l" data-a="cp" data-l="'+esc(lk)+'">Copy my invite link</button>'}
function checkin(){const u=S.u,arr=(S.c.ci||"").split(",").map(Number).filter(v=>isFinite(v)&&v>0);
 if(!arr.length) return '<div class="c"><b>📅 21-Day Check-in</b><p class="m">Not configured.</p></div>';
 const DAYS=21,rewards=[];for(let i=0;i<DAYS;i++)rewards.push(arr[i%arr.length]);
 const claimed=u.n||0,checked=u.ci,cycleDone=claimed>=DAYS&&!checked;
 let todayIdx=-1;if(!checked&&!cycleDone)todayIdx=claimed+1;
 let grid="";for(let i=1;i<=DAYS;i++){const isC=i<=claimed,isT=i===todayIdx,cls=isC?'ck-c':isT?'ck-t':'ck-l',icon=isC?'✓':isT?'🎁':'🔒';
  grid+='<div class="ck-d '+cls+'"><div class="m">Day '+i+'</div><b>'+money(rewards[i-1])+'</b><div class="m">'+icon+'</div></div>'}
 let btn;
 if(checked)btn='<button class="b" disabled>✓ Checked in today</button>';
 else if(cycleDone)btn='<button class="b gd" data-a="ci">🎉 Start New Cycle (Day 1)</button>';
 else btn='<button class="b gd" data-a="ci">Claim Day '+todayIdx+' · +'+money(rewards[todayIdx-1])+'</button>';
 return '<div class="c"><b style="font-size:17px">📅 21-Day Check-in</b><p class="m">Consecutive: '+(u.n||0)+' day'+((u.n||0)===1?'':'s')+'. Miss a day to reset.</p><div class="ck-grid">'+grid+'</div>'+btn+'</div>'}
function tasks(){const now=Date.now()+off,T=S.c.secs*1e3;
 return '<section class="tasks"><div class="section-head"><h3>⚡ Tasks</h3></div>'+(S.tk.length?S.tk.map(k=>{const l=k.s?k.s+T-now:0,pr=k.d?100:!k.s?0:Math.min(100,(1-l/T)*100);
 const bt=k.d?'<button class="start" disabled>✓ Done</button>':!k.s?'<button class="start" data-a="ts" data-id="'+k.id+'" data-url="'+esc(k.url)+'">Start</button>':l>0?'<button class="start" disabled>'+Math.ceil(l/1e3)+'s</button>':'<button class="start gold" data-a="tc" data-id="'+k.id+'">Claim</button>';
 return '<div class="task"><div class="task-icon">🔗</div><div class="task-text"><b>'+esc(k.title)+'</b><small>Open the link, wait '+S.c.secs+'s</small><div class="progress-wrap"><div class="progress-bar" style="width:'+pr+'%"></div></div></div><div class="task-right"><div class="reward">+'+money(k.rw)+'</div>'+bt+'</div></div>'}).join(""):'<div class="task m">No tasks yet. Come back soon.</div>')+'</section>'}
function spinPage(){const c=S.c,rewards=(c.spin||"0").split(",").map(Number).filter(v=>isFinite(v)&&v>=0);
 if(!rewards.length)return '<div class="c"><b>🎡 Lucky Spin</b><p class="m">Not configured.</p></div>';
 const segA=360/rewards.length,colors=['#4F82FF','#6BA6FF','#3A63CC','#4ADE80','#FBBF24','#A8C4FF','#F87171','#2D3A5C'];
 const stops=rewards.map((r,i)=>colors[i%colors.length]+' '+(i*segA)+'deg '+((i+1)*segA)+'deg').join(',');
 let labels="";for(let i=0;i<rewards.length;i++){const ang=(-90+(i+0.5)*segA)*Math.PI/180,x=50+Math.cos(ang)*38,y=50+Math.sin(ang)*38;
  labels+='<span class="spin-lbl" style="left:'+x+'%;top:'+y+'%">'+money(rewards[i])+'</span>'}
 const spun=S.u.spun;
 return '<div class="c" style="text-align:center;padding:20px 14px"><b style="font-size:18px">🎡 Lucky Spin</b><p class="m" style="margin-top:6px">'+(spun?'Come back tomorrow for another spin!':'Spin once a day for a chance to win!')+'</p>'+
 '<div class="spin-wrap"><div class="spin-pointer">▼</div><div class="spin-wheel" id="spinWheel" style="background:conic-gradient('+stops+')">'+labels+'</div></div>'+
 '<button class="spin-btn" id="spinBtn" data-a="spin"'+(spun?' disabled':'')+'>'+(spun?'✓ Spun Today':'🎯 SPIN NOW')+'</button></div>'}
async function doSpin(btn){if(!S||S.u.spun||btn.disabled)return;btn.disabled=true;btn.textContent="Spinning...";
 try{const j=await api("spin");if(j.e){toast(j.e);btn.disabled=false;btn.textContent="🎯 SPIN NOW";return}
  const rewards=(S.c.spin||"").split(",").map(Number).filter(v=>isFinite(v)&&v>=0);
  const segA=360/rewards.length,base=j.idx*segA+segA/2,targetMod=(360-base)%360,currentMod=((wheelRot%360)+360)%360;
  const delta=((targetMod-currentMod)+360)%360;wheelRot+=360*6+delta;
  const w=$("spinWheel");if(w)w.style.transform="rotate("+wheelRot+"deg)";
  setTimeout(async()=>{toast(j.rw>0?"🎉 You won "+money(j.rw)+"!":"😅 Better luck tomorrow!");if(j.rw>0)confetti(btn);await load()},4700)
 }catch(e){if(e!==0)toast("Network error");btn.disabled=false;btn.textContent="🎯 SPIN NOW"}}
function refer(){const l=location.origin+"/?ref="+S.u.code,c=S.c;
 return '<div class="c"><b>👥 Earn '+money(c.ref)+' per successful referral</b><input readonly value="'+esc(l)+'"><div class="g"><button class="b" data-a="cp" data-l="'+esc(l)+'">Copy link</button><button class="b" data-a="sh" data-l="'+esc(l)+'">Share</button></div></div>'+
 '<div class="c"><div class="stat3"><div><span>Total</span><b>'+S.rc.n+'</b></div><div><span>Pending</span><b>'+(S.rc.n-S.rc.k)+'</b></div><div><span>Successful</span><b>'+S.rc.k+'</b></div></div><div class="r"><span class="m">Referral earnings</span><b>'+money(S.rc.k*c.ref)+'</b></div></div>'+
 '<div class="c"><b>How it works</b><p class="m" style="margin-top:6px">1. Share your link. 2. Your friend registers. 3. Your friend completes their first task, check-in or spin. Then you get '+money(c.ref)+' once.</p></div>'}
const KN={farm:"Farm",ci:"Check-in",task:"Task",ref:"Referral",wd:"Withdraw",refund:"Refund",admin:"Admin",spin:"Spin"};
const WS={p:'<span class="chp p">PENDING</span>',d:'<span class="chp a">PAID</span>',r:'<span class="chp x">REJECTED</span>'};
const WM={bkash:"bKash",nagad:"Nagad",paypal:"PayPal"};
function wallet(){const u=S.u,g=!u.email;let x='<section class="balance"><div class="bal-top"><small>Your Balance</small></div><div class="amount">'+money(u.bal)+'</div><div class="usd">'+esc(u.name)+' · minimum withdraw '+money(S.c.minw)+'</div></section>'+
 '<div class="sg">'+[["w","Withdraw"],["h","History"]].map(t=>'<a data-a="ws" data-s="'+t[0]+'" class="'+(wsub==t[0]?'on':'')+'">'+t[1]+'</a>').join("")+'</div>';
 if(wsub=="w"){
  if(g)x+='<div class="c"><b>🔒 Login or register to withdraw</b><p class="m" style="margin-top:6px">You can use the whole app without an account. To withdraw, register: <b>your '+money(u.bal)+' balance stays with you</b>. Already have an account? Login instead (you will switch to that account).</p></div>'+authCard();
  else{const ms=(S.c.wm||"").split(",").filter(v=>WM[v]);
   x+=(S.c.wd&&ms.length?'<div class="c" data-f><b>Withdraw</b><p class="m">Requests are reviewed and paid manually by an admin.</p><select name="m">'+ms.map(v=>'<option value="'+v+'">'+WM[v]+'</option>').join("")+'</select><input name="ac" placeholder="Number or PayPal email"><input name="amt" type="number" step="any" placeholder="Amount"><button class="b gd" data-a="wr">Request withdraw</button></div>':'<div class="c" style="text-align:center;padding:30px 14px"><b>Withdraw is closed</b><p class="m">Please check back later.</p></div>')+
   (S.w.length?'<div class="c"><b>Withdraw requests</b>'+S.w.map(w=>'<div class="r" style="border-top:1px solid var(--ln)"><span>'+w.m+' · '+esc(w.a)+'<br><span class="m">'+new Date(w.ts).toLocaleDateString()+'</span></span><span style="text-align:right"><b>'+money(w.amt)+'</b><br>'+WS[w.st]+'</span></div>').join("")+'</div>':'')}}
 else x+='<div class="c"><b>Wallet history</b>'+(S.h.map(h=>'<div class="r" style="border-top:1px solid var(--ln)"><span>'+(KN[h.k]||h.k)+'<br><span class="m">'+new Date(h.ts).toLocaleString()+'</span></span><b style="color:'+(h.amt<0?'var(--rd)':'var(--a)')+'">'+(h.amt>=0?'+':'')+money(h.amt)+'</b></div>').join("")||'<p class="m">Nothing yet.</p>')+'</div>';
 return x}
function profile(){const u=S.u,g=!u.email;const instBtn=DI?'<button class="b gd" data-a="install">📲 Install App</button>':'';
 return '<div class="c" style="text-align:center"><div class="avatar" style="width:64px;height:64px;font-size:26px;margin:0 auto 10px">'+esc((u.name||"?").charAt(0).toUpperCase())+'</div><b style="font-size:18px">'+esc(u.name)+'</b><div class="m">'+(g?'Guest · not registered':esc(u.email))+'</div></div>'+
 '<div class="stat3"><div><span>Balance</span><b>'+money(u.bal)+'</b></div><div><span>Streak</span><b>'+u.n+' d</b></div><div><span>Invited</span><b>'+S.rc.k+'</b></div></div>'+instBtn+
 (g?'<div class="c"><b>Save your progress</b><p class="m" style="margin-top:6px">Register (free) to withdraw, and to keep your balance if you change phone or clear your browser.</p></div>'+authCard():'<div class="c" data-f><b>Change password</b><input name="old" type="password" placeholder="Current password"><input name="pass" type="password" placeholder="New password (6+ characters)"><button class="b" data-a="cpw">Change password</button></div>')+
 (S.adm?'<button class="b" data-a="tab" data-t="a">🛠 Admin panel</button>':'')+(g?'':'<button class="b l" data-a="out">Log out</button>')}
const CF=[["name","Site name"],["cur","Currency symbol"],["ci","Check-in rewards (comma separated)"],["ref","Referral bonus"],["secs","Task timer (seconds)"],["minw","Minimum withdraw"],["wd","Withdraw open (1 = yes, 0 = no)"],["wm","Withdraw methods (comma: bkash,nagad,paypal)"],["guest","Allow guest use without login (1 = yes, 0 = no)"],["notice","Notice on home page"],["spin","Spin rewards (comma separated)"]];
function admin(){if(!AD)return"";const L='style="border-top:1px solid var(--ln)"';
 let x='<div class="c"><b>🛠 Admin</b><p class="m">Users: '+AD.st.n+' (guests '+AD.st.g+') · Total user balance: '+money(AD.st.b)+'</p></div>';
 if(LC)x+='<div class="c" style="border-color:var(--gd)"><b>🔑 Reset code</b><p class="m">'+esc(LC.e)+'</p><div class="big" style="text-align:center;letter-spacing:6px">'+esc(LC.c)+'</div><p class="m">Valid for 24 hours. Send this code to the user.</p></div>';
 x+='<div class="c"><b>Password reset requests</b>'+(AD.rq.map(r=>'<div class="r" '+L+'><span>'+esc(r.email)+'<br><span class="m">'+new Date(r.req).toLocaleString()+(r.hc?' · code created':'')+'</span></span><button class="b gd" data-a="adrc" data-id="'+r.id+'">Get code</button></div>').join("")||'<p class="m">None</p>')+'</div>';
 x+='<div class="c"><b>Withdraw requests</b>'+(AD.w.map(w=>'<div class="r" '+L+'><span>'+esc(w.email)+'<br><span class="m">'+w.m+' · '+esc(w.a)+' · '+money(w.amt)+'</span></span><span style="display:flex;gap:6px"><button class="b gd" data-a="adw" data-id="'+w.id+'" data-ok="1">Paid</button><button class="b x" data-a="adw" data-id="'+w.id+'" data-ok="">✕</button></span></div>').join("")||'<p class="m">None</p>')+'</div>';
 x+='<div class="c"><b>Recent withdraws</b>'+(AD.wh.map(w=>'<div class="r" '+L+'><span>'+esc(w.email)+'<br><span class="m">'+w.m+' · '+esc(w.a)+' · '+money(w.amt)+'</span></span>'+WS[w.st]+'</div>').join("")||'<p class="m">None</p>')+'</div>';
 x+='<div class="c" data-f><b>Add task</b><input name="title" placeholder="Title"><input name="url" placeholder="https://link"><input name="rw" type="number" step="any" placeholder="Reward"><button class="b" data-a="adt">Add</button></div>';
 x+=AD.t.map(t=>'<div class="c" data-f><b>Task #'+t.id+'</b><input name="title" value="'+esc(t.title)+'"><input name="url" value="'+esc(t.url)+'"><input name="rw" type="number" step="any" value="'+t.rw+'"><div class="g"><button class="b" data-a="adte" data-id="'+t.id+'">Save</button><button class="b x" data-a="adx" data-id="'+t.id+'">Remove</button></div></div>').join("");
 x+='<div class="c" data-f><b>Find user</b><input name="q" value="'+esc(AQ)+'" placeholder="email, name or user id"><button class="b" data-a="ads">Search</button></div>';
 x+=AD.us.map(z=>'<div class="c" data-f><b>'+esc(z.name)+'</b> · '+(z.email?esc(z.email):'Guest #'+z.id)+'<br><span class="m">ID '+z.id+' · Balance '+money(z.bal)+(z.banned?' · BLOCKED':'')+'</span><input name="amt" type="number" step="any" placeholder="+ add / - deduct"><button class="b" data-a="adj" data-id="'+z.id+'">Adjust balance</button>'+(z.email?'<input name="pass" placeholder="New password for this user"><button class="b" data-a="adpw" data-id="'+z.id+'">Set password</button>':'')+'<div class="g"><button class="b" data-a="adu" data-id="'+z.id+'">View details</button><button class="b x" data-a="adb" data-id="'+z.id+'" data-on="'+(z.banned?'':'1')+'">'+(z.banned?'Unblock':'Block')+'</button></div></div>').join("");
 if(AU){const z=AU.z;x+='<div class="c"><b>User #'+z.id+' details</b><p class="m">'+esc(z.name)+' · '+(z.email?esc(z.email):'Guest')+'<br>Balance '+money(z.bal)+' · Streak '+z.streak+' · Tasks done '+AU.tc+' · Referred '+AU.rc+(z.refby?' · Invited by #'+z.refby:'')+'<br>Joined '+new Date(z.created).toLocaleDateString()+'</p><b>Latest activity</b>'+(AU.h.map(h=>'<div class="r" '+L+'><span>'+(KN[h.k]||h.k)+'<br><span class="m">'+new Date(h.ts).toLocaleString()+'</span></span><b>'+(h.amt>=0?'+':'')+money(h.amt)+'</b></div>').join("")||'<p class="m">None</p>')+(AU.w.length?'<b>Withdraws</b>'+AU.w.map(w=>'<div class="r" '+L+'><span>'+w.m+' · '+esc(w.a)+'</span><span>'+money(w.amt)+' '+WS[w.st]+'</span></div>').join(""):'')+'</div>'}
 x+='<div class="c" data-f><b>Settings</b>'+CF.map(f=>'<span class="m">'+f[1]+'</span><input name="'+f[0]+'" value="'+esc(S.c[f[0]])+'">').join("")+'<button class="b" data-a="adcfg">Save settings</button></div>';return x+'<button class="b l" data-a="tab" data-t="p">← Back</button>'}
function render(){if(!S){$("app").innerHTML=auth();$("nav").innerHTML="";return}
 $("app").innerHTML=head()+({h:home,t:tasks,c:checkin,s:spinPage,r:refer,w:wallet,p:profile,a:admin})[tab]();
 const ni=(t,n)=>'<div class="navitem'+((tab==t||(t=="p"&&tab=="a"))?' active':'')+'" data-a="tab" data-t="'+t+'">'+sv(IC[t])+n+'</div>';
 $("nav").innerHTML=ni("h","Home")+ni("t","Tasks")+'<div class="nav-spider" data-a="tab" data-t="r">'+sv('<circle cx="12" cy="12" r="2.8"/><path d="M12 9.2V4M9.2 10L5 7M14.8 10L19 7M9.5 12H4M14.5 12H20M9.2 14L5 17M14.8 14L19 17M12 14.8V20" stroke-width="1.6"/>')+'</div>'+ni("w","Wallet")+ni("p","Profile")}
document.onclick=async e=>{const b=e.target.closest("[data-a]");if(!b)return;const d=Object.assign({},b.dataset),a=d.a,F=b.closest("[data-f]");
 if(F)F.querySelectorAll("input,select").forEach(i=>{if(i.name)d[i.name]=i.value});
 if(a=="tab"){tab=d.t;if(tab=="a"&&S.adm)await adload();render();scrollTo(0,0)}
 else if(a=="ws"){wsub=d.s;render()}
 else if(a=="mode"){mode=d.m;render()}
 else if(a=="out"){TK=null;localStorage.removeItem("t");localStorage.removeItem("rg");S=null;tab="h";boot()}
 else if(a=="retry"){boot()}
 else if(a=="adu"){const j=await api("adu",{id:d.id});if(j.e)toast(j.e);else{AU=j.d;render()}}
 else if(a=="cp"){try{await navigator.clipboard.writeText(d.l);toast("Copied ✓")}catch(x){toast(d.l)}}
 else if(a=="sh"){if(navigator.share)navigator.share({text:"Join and earn: "+d.l}).catch(()=>{});else{try{await navigator.clipboard.writeText(d.l);toast("Copied ✓")}catch(x){toast(d.l)}}}
 else if(a=="ts"){const w=window.open(d.url,"_blank","noopener");if(w)act("ts",{id:d.id});else toast("Popup blocked — allow popups")}
 else if(a=="ads"){await adload(d.q);render()}
 else if(a=="install"){if(DI){DI.prompt();DI.userChoice.then(c=>{if(c.outcome==="accepted")toast("Installed! 🎉");DI=null;render()})}}
 else if(a=="spin"){doSpin(b)}
 else{if(a=="reg")d.ref=new URLSearchParams(location.search).get("ref")||"";act(a,d,b)}};
setInterval(()=>{if(!S)return;const n=Date.now()+off,c=S.c;
 if(tab=="t"&&S.tk.some(k=>k.s&&!k.d&&n-k.s<c.secs*1e3+1e3))render()},1000);
window.addEventListener("beforeinstallprompt",e=>{e.preventDefault();DI=e;if(S&&tab==="p")render()});
if("serviceWorker" in navigator){window.addEventListener("load",()=>{navigator.serviceWorker.register("/sw.js").catch(()=>{})})}
async function boot(){
 try{if(TK){await load();return}}catch(e){if(e===0)return;$("app").innerHTML='<div class="c m" style="margin-top:60px;text-align:center">Network error.<button class="b" data-a="retry">Retry</button></div>';$("nav").innerHTML="";return}
 if(localStorage.getItem("rg")==="1"){mode="login";S=null;render();return}
 try{const j=await api("guest",{ref:new URLSearchParams(location.search).get("ref")||""});
  if(j.t){TK=j.t;localStorage.setItem("t",TK);localStorage.setItem("rg","0");mode="reg";await load();return}}catch(e){}
 mode="login";S=null;render()}
boot();
</script></body></html>`;

// =====================================================================
// DEPLOYMENT (unchanged from before) + PWA notes:
// - manifest.json, sw.js, icon.svg are auto-served by this Worker
// - "Install App" button appears on Profile page when PWA is installable
// - Service worker caches shell + icons, never /api
// - 21-day check-in: config key "ci" = 21 comma-separated rewards
// - Lucky spin: config key "spin" = comma-separated segments (last can be 0)
// =====================================================================