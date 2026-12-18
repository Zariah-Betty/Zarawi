// Zarawi backend: Express REST API + SQLite (node:sqlite). Gateways live in integrations.js.
const crypto = require('crypto');
const express = require('express'), bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken');
const PDFDocument = require('pdfkit'), path = require('path');
const { DatabaseSync } = require('node:sqlite');
const gw = require('./integrations'), makePdf = require('./documents');
const SECRET = process.env.JWT_SECRET || 'zarawi-dev-secret';
const db = new DatabaseSync(path.join(__dirname, 'zarawi.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, phone TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, funded_capital REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS risk_settings(user_id INTEGER PRIMARY KEY REFERENCES users(id), risk_percent REAL DEFAULT 1, daily_loss_limit REAL DEFAULT 5000, cumulative_daily_loss REAL DEFAULT 0, loss_day TEXT, account_status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS trades(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), instrument TEXT NOT NULL, market TEXT, direction TEXT, entry_price REAL, exit_price REAL, position_size REAL NOT NULL, stop_loss_price REAL, pnl REAL, status TEXT DEFAULT 'open', opened_at TEXT DEFAULT CURRENT_TIMESTAMP, closed_at TEXT);
CREATE TABLE IF NOT EXISTS subscriptions(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), phone TEXT, amount REAL, status TEXT DEFAULT 'pending', receipt TEXT, period_end TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS coaching_logs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), message TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER REFERENCES users(id), channel TEXT, body TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);`);

const q = (s, ...p) => db.prepare(s).get(...p), qa = (s, ...p) => db.prepare(s).all(...p), run = (s, ...p) => db.prepare(s).run(...p);
const today = () => new Date().toISOString().slice(0, 10);
const bad = (res, m, c = 400) => res.status(c).json({ error: m });
const PHONE = /^(?:\+?254|0)[17]\d{8}$/, otps = new Map();

// Additive upgrades, so an existing zarawi.db keeps its data
for (const c of ['subscriptions invoice_no TEXT', 'subscriptions checkout_request_id TEXT', 'subscriptions merchant_request_id TEXT', 'subscriptions result_desc TEXT', 'subscriptions paid_at TEXT', 'subscriptions queried_at INTEGER', 'notifications status TEXT', 'notifications error TEXT']) {
  const [t, ...col] = c.split(' '); try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${col.join(' ')}`); } catch {}
}
// Append-only record of everything Daraja tells us
db.exec('CREATE TABLE IF NOT EXISTS payment_events(id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id INTEGER, type TEXT, payload TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
const event = (sid, type, data) => run('INSERT INTO payment_events(subscription_id,type,payload) VALUES(?,?,?)', sid, type, JSON.stringify(data));

// One entry point for all messages. Every attempt is logged with its outcome.
async function notify(uid, body, { channels = ['email'], subject = 'Zarawi notification', attachments, secret } = {}) {
  const u = q('SELECT * FROM users WHERE id=?', uid), results = {};
  for (const c of channels) {
    let status = 'sent', error = null;
    if (!gw.ready[c]()) { status = 'not_configured'; console.log(`[${c} not configured -> user ${uid}] ${body}`); }
    else try {
      if (c === 'sms') await gw.sendSms(u.phone, body); else await gw.sendEmail(u.email, u.full_name, subject, body, attachments);
    } catch (e) { status = 'failed'; error = e.message; console.error(`${c} failed: ${e.message}`); }
    run('INSERT INTO notifications(user_id,channel,body,status,error) VALUES(?,?,?,?,?)', uid, c, secret ? '[one-time code]' : body, status, error);
    results[c] = status;
  }
  return results;
}
// Reads risk row and resets the daily counter when a new day starts
const risk = uid => {
  let r = q('SELECT * FROM risk_settings WHERE user_id=?', uid);
  if (r.loss_day !== today()) {
    run("UPDATE risk_settings SET cumulative_daily_loss=0, account_status='active', loss_day=? WHERE user_id=?", today(), uid);
    r = q('SELECT * FROM risk_settings WHERE user_id=?', uid);
  }
  return r;
};
// Rule-based coaching grounded in the trader's own trades (swap for an LLM call in production)
const coach = uid => {
  const ts = qa("SELECT * FROM trades WHERE user_id=? AND status='closed' ORDER BY id DESC LIMIT 10", uid), r = risk(uid), n = [];
  let streak = 0; for (const t of ts) { if (t.pnl < 0) streak++; else break; }
  if (!ts.length) n.push('Close a few trades and I will start spotting patterns in your own data.');
  if (streak >= 2) n.push(`You have lost ${streak} trades in a row. Pause and review your plan instead of trying to win it back.`);
  for (let i = 0; i < ts.length - 1; i++) if (ts[i + 1].pnl < 0 && ts[i].position_size > ts[i + 1].position_size * 1.25) { n.push('Your size grew right after a loss. That is a common revenge-trading pattern. Keep size tied to your risk percentage.'); break; }
  const used = r.cumulative_daily_loss / r.daily_loss_limit;
  if (r.account_status === 'locked') n.push('Your daily loss limit was reached, so trade logging is locked until tomorrow. Use the break to review your last trades.');
  else if (used >= 0.5) n.push(`You have used ${Math.round(used * 100)}% of today's loss limit. Slow down.`);
  if (!n.length) n.push('Your recent trading looks steady. Keep sizing by your risk rule.');
  const m = n.join(' ') + ' (Behavioural guidance, not financial advice.)';
  run('INSERT INTO coaching_logs(user_id,message) VALUES(?,?)', uid, m); notify(uid, m, { subject: 'Your Zarawi coaching' }); return m;
};
const stats = (uid, days) => {
  const t = qa("SELECT * FROM trades WHERE user_id=? AND status='closed' AND closed_at>=datetime('now',?)", uid, `-${days} days`);
  const w = t.filter(x => x.pnl > 0).length, net = t.reduce((a, x) => a + x.pnl, 0);
  const rs = t.filter(x => x.stop_loss_price).map(x => Math.abs(x.entry_price - x.stop_loss_price) * x.position_size);
  return { total_trades: t.length, wins: w, win_rate: t.length ? +(w / t.length * 100).toFixed(1) : 0, net_pnl: +net.toFixed(2), avg_risk: rs.length ? +(rs.reduce((a, b) => a + b, 0) / rs.length).toFixed(2) : 0 };
};
const DAYS = { weekly: 7, biweekly: 14, monthly: 30 };

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const auth = (req, res, next) => { try { req.uid = jwt.verify((req.headers.authorization || '').slice(7), SECRET).id; next(); } catch { bad(res, 'Please log in again.', 401); } };

// ---- 4.3.1 Accounts + 2FA
app.post('/api/auth/register', (req, res) => {
  const { full_name, email, phone, password, funded_capital } = req.body;
  if (!full_name || !/^\S+@\S+\.\S+$/.test(email || '')) return bad(res, 'Enter your name and a valid email.');
  if (!PHONE.test(phone || '')) return bad(res, 'Use a Kenyan phone number, e.g. 0712345678.');
  if (!/^(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/.test(password || '')) return bad(res, 'Password needs 8+ characters, a number and a special character.');
  try {
    const id = Number(run('INSERT INTO users(full_name,email,phone,password_hash,funded_capital) VALUES(?,?,?,?,?)', full_name, email, phone, bcrypt.hashSync(password, 10), Math.max(0, Number(funded_capital) || 0)).lastInsertRowid);
    run('INSERT INTO risk_settings(user_id,loss_day) VALUES(?,?)', id, today());
    res.json({ ok: true });
  } catch { bad(res, 'That email or phone is already registered.'); }
});
app.post('/api/auth/login', async (req, res) => {
  const u = q('SELECT * FROM users WHERE email=?', req.body.email || '');
  if (!u || !bcrypt.compareSync(req.body.password || '', u.password_hash)) return bad(res, 'Wrong email or password.', 401);
  const code = String(crypto.randomInt(100000, 1000000)), msg = `Your Zarawi code is ${code}. It is valid for 5 minutes.`;
  otps.set(u.id, { code, exp: Date.now() + 5 * 60 * 1000, tries: 0 });
  let r = await notify(u.id, msg, { channels: ['sms'], secret: true });
  if (r.sms !== 'sent') r = { ...r, ...await notify(u.id, msg, { secret: true, subject: 'Your Zarawi login code' }) };
  const sent = r.sms === 'sent' || r.email === 'sent';
  // The code is only shown on screen in development
  const dev = process.env.SHOW_OTP === 'true';
  if (!sent && !dev) return bad(res, 'We could not send your code. Please try again.', 502);
  res.json({ user_id: u.id, sim: dev ? msg : `Code sent by ${r.sms === 'sent' ? 'SMS' : 'email'}.` });
});
app.post('/api/auth/verify-otp', (req, res) => {
  const id = Number(req.body.user_id), o = otps.get(id);
  if (!o || o.exp < Date.now() || ++o.tries > 5 || o.code !== String(req.body.code).trim()) return bad(res, 'That code is wrong or has expired.');
  otps.delete(id);
  res.json({ token: jwt.sign({ id }, SECRET, { expiresIn: '12h' }) });
});

// ---- 4.3.2 / 4.3.4 Trades, P&L, loss-limit lock
app.get('/api/trades', auth, (req, res) => res.json(qa('SELECT * FROM trades WHERE user_id=? ORDER BY id DESC', req.uid)));
app.get('/api/trades/meta/status', auth, (req, res) => {
  const r = risk(req.uid), u = q('SELECT full_name,funded_capital FROM users WHERE id=?', req.uid);
  const s = q("SELECT period_end FROM subscriptions WHERE user_id=? AND status='success' ORDER BY id DESC LIMIT 1", req.uid);
  res.json({ name: u.full_name, capital: u.funded_capital, status: r.account_status, cumulative: r.cumulative_daily_loss, limit: r.daily_loss_limit, sub_until: s ? s.period_end : null });
});
app.post('/api/trades', auth, (req, res) => {
  if (risk(req.uid).account_status === 'locked') return bad(res, 'Your account is locked until tomorrow. Step away from the screen.', 423);
  const b = req.body, e = +b.entry_price, s = +b.position_size, sl = b.stop_loss_price ? +b.stop_loss_price : null;
  if (!b.instrument || !['stocks', 'forex', 'crypto'].includes(b.market) || !['long', 'short'].includes(b.direction)) return bad(res, 'Fill in instrument, market and direction.');
  if (!(e > 0) || !(s > 0)) return bad(res, 'Entry price and position size must be above 0.');
  const id = Number(run('INSERT INTO trades(user_id,instrument,market,direction,entry_price,position_size,stop_loss_price) VALUES(?,?,?,?,?,?,?)', req.uid, b.instrument, b.market, b.direction, e, s, sl).lastInsertRowid);
  res.json({ id });
});
app.put('/api/trades/:id/close', auth, (req, res) => {
  const t = q('SELECT * FROM trades WHERE id=? AND user_id=?', req.params.id, req.uid), x = +req.body.exit_price;
  if (!t || t.status !== 'open') return bad(res, 'Open trade not found.', 404);
  if (!(x > 0)) return bad(res, 'Enter a valid exit price.');
  const pnl = +((x - t.entry_price) * t.position_size * (t.direction === 'long' ? 1 : -1)).toFixed(2);
  run("UPDATE trades SET exit_price=?, pnl=?, status='closed', closed_at=CURRENT_TIMESTAMP WHERE id=?", x, pnl, t.id);
  const r = risk(req.uid); let locked = false, sim = null, cum = r.cumulative_daily_loss;
  if (pnl < 0) {
    cum += -pnl; run('UPDATE risk_settings SET cumulative_daily_loss=? WHERE user_id=?', cum, req.uid);
    if (cum >= r.daily_loss_limit) {
      run("UPDATE risk_settings SET account_status='locked' WHERE user_id=?", req.uid); locked = true;
      sim = `Zarawi: you have reached your daily loss limit of KES ${r.daily_loss_limit}. Trade logging is locked until tomorrow.`;
      notify(req.uid, sim, { channels: ['sms', 'email'], subject: 'Daily loss limit reached' }); coach(req.uid);
    }
  }
  res.json({ pnl, locked, cumulative: cum, sim });
});

// ---- 4.3.3 Risk and position size
app.get('/api/risk', auth, (req, res) => res.json({ ...risk(req.uid), funded_capital: q('SELECT funded_capital FROM users WHERE id=?', req.uid).funded_capital }));
app.put('/api/risk', auth, (req, res) => {
  const p = +req.body.risk_percent, l = +req.body.daily_loss_limit, f = +req.body.funded_capital;
  if (!(p >= 0.5 && p <= 5)) return bad(res, 'Risk per trade must be between 0.5% and 5%.');
  if (!(l > 0)) return bad(res, 'Daily loss limit must be above 0.');
  run('UPDATE risk_settings SET risk_percent=?, daily_loss_limit=? WHERE user_id=?', p, l, req.uid);
  if (f >= 0) run('UPDATE users SET funded_capital=? WHERE id=?', f, req.uid);
  res.json({ ok: true });
});
app.post('/api/risk/position-size', auth, (req, res) => {
  const b = +req.body.balance, p = +req.body.risk_percent, e = +req.body.entry_price, s = +req.body.stop_loss_price;
  if (!(p >= 0.5 && p <= 5)) return bad(res, 'Risk per trade must be between 0.5% and 5%. Please re-enter.');
  if (!(b > 0 && e > 0 && s > 0) || e === s) return bad(res, 'Enter balance, entry price and a stop-loss that differs from entry.');
  let size = (b * p / 100) / Math.abs(e - s); const max = b / e, capped = size > max; if (capped) size = max;
  res.json({ size: +size.toFixed(4), risk_amount: +(b * p / 100).toFixed(2), capped });
});

// ---- 4.3.5 Reports (JSON + PDF)
app.get('/api/reports/:period', auth, (req, res) => DAYS[req.params.period] ? res.json(stats(req.uid, DAYS[req.params.period])) : bad(res, 'Unknown period.', 404));
app.get('/api/reports/:period/pdf', auth, (req, res) => {
  if (!DAYS[req.params.period]) return bad(res, 'Unknown period.', 404);
  const s = stats(req.uid, DAYS[req.params.period]), u = q('SELECT full_name FROM users WHERE id=?', req.uid), d = new PDFDocument({ margin: 50 });
  res.type('pdf'); res.setHeader('Content-Disposition', `attachment; filename=zarawi-${req.params.period}-report.pdf`); d.pipe(res);
  d.fontSize(22).text('Zarawi Financial Report'); d.moveDown(0.3).fontSize(11).fillColor('#666').text(`${u.full_name} | ${req.params.period} | generated ${today()}`);
  d.moveDown().fillColor('#000').fontSize(14);
  [['Total trades', s.total_trades], ['Wins', s.wins], ['Win rate', s.win_rate + '%'], ['Net profit/loss', 'KES ' + s.net_pnl.toFixed(2)], ['Average risk per trade', 'KES ' + s.avg_risk.toFixed(2)]].forEach(([k, v]) => d.text(`${k}: ${v}`).moveDown(0.4));
  d.moveDown().fontSize(9).fillColor('#666').text('Zarawi is a capital-management tool. It does not provide licensed financial advice or trading signals.'); d.end();
});

// ---- 4.3.7 Subscription via M-Pesa Daraja STK push
const getSub = id => q('SELECT * FROM subscriptions WHERE id=?', id);
const userOf = uid => q('SELECT full_name,email FROM users WHERE id=?', uid);
async function sendReceipt(id) {
  const s = getSub(id), msg = `Zarawi: payment of KES ${s.amount} received. ${s.receipt ? 'M-Pesa receipt ' + s.receipt + '. ' : ''}Active until ${s.period_end}.`;
  await notify(s.user_id, msg, { channels: ['sms'] });
  await notify(s.user_id, msg + ' Your receipt is attached.', { subject: `Receipt ${s.invoice_no}`, attachments: [{ name: `receipt-${s.invoice_no}.pdf`, data: await makePdf('receipt', s, userOf(s.user_id)) }] });
}
// Applies a Daraja result once; repeats are harmless
function settle(id, code, desc, receipt) {
  const s = getSub(id);
  if (s.status === 'success') {
    if (receipt && !s.receipt) { run('UPDATE subscriptions SET receipt=? WHERE id=?', receipt, id); sendReceipt(id).catch(console.error); }
    return;
  }
  if (code === 0) {
    const last = q("SELECT MAX(period_end) e FROM subscriptions WHERE user_id=? AND status='success'", s.user_id).e;
    const from = Math.max(Date.now(), last ? Date.parse(last) : 0), end = new Date(from + 30 * 864e5).toISOString().slice(0, 10);
    run("UPDATE subscriptions SET status='success', receipt=?, period_end=?, result_desc=?, paid_at=CURRENT_TIMESTAMP WHERE id=?", receipt || null, end, desc, id);
    sendReceipt(id).catch(console.error);
  } else if (s.status === 'pending') {
    run("UPDATE subscriptions SET status='failed', result_desc=? WHERE id=?", desc, id);
    notify(s.user_id, `Zarawi: your M-Pesa payment did not go through (${desc}). Please try again.`, { channels: ['sms', 'email'], subject: 'Payment not completed' });
  }
}
// Fallback for lost callbacks: ask Daraja directly
async function reconcile(s) {
  if (s.status !== 'pending' || !s.checkout_request_id || !gw.ready.mpesa()) return;
  const now = Date.now(); if (now - Date.parse(s.created_at + 'Z') < 15000 || now - (s.queried_at || 0) < 10000) return;
  run('UPDATE subscriptions SET queried_at=? WHERE id=?', now, s.id);
  try {
    const r = await gw.stkQuery(s.checkout_request_id); event(s.id, 'query', r);
    if (r.ResultCode !== undefined && Number(r.ResultCode) !== 4999) settle(s.id, Number(r.ResultCode), r.ResultDesc);
  } catch (e) { console.log(`Payment ${s.invoice_no} still unconfirmed: ${e.message}`); }
}
setInterval(async () => { for (const s of qa("SELECT * FROM subscriptions WHERE status='pending' AND created_at>=datetime('now','-1 day')")) await reconcile(s).catch(console.error); }, 60000).unref();

app.post('/api/subscription/pay', auth, async (req, res) => {
  const ph = req.body.phone || ''; if (!PHONE.test(ph)) return bad(res, 'Enter a valid Kenyan M-Pesa number.');
  if (!gw.ready.mpesa()) return bad(res, 'M-Pesa is not configured on this server.', 503);
  if (q("SELECT id FROM subscriptions WHERE user_id=? AND status='pending' AND created_at>=datetime('now','-90 seconds')", req.uid)) return bad(res, 'A payment prompt is already waiting on your phone.', 409);
  const id = Number(run('INSERT INTO subscriptions(user_id,phone,amount) VALUES(?,?,499)', req.uid, gw.msisdn(ph)).lastInsertRowid);
  const inv = `ZW${String(id).padStart(6, '0')}`; run('UPDATE subscriptions SET invoice_no=? WHERE id=?', inv, id);
  try {
    const r = await gw.stkPush(ph, 499, inv); event(id, 'request', r);
    if (r.ResponseCode !== '0') throw new Error(r.ResponseDescription);
    run('UPDATE subscriptions SET checkout_request_id=?, merchant_request_id=? WHERE id=?', r.CheckoutRequestID, r.MerchantRequestID, id);
  } catch (e) {
    event(id, 'request_error', { message: e.message }); run("UPDATE subscriptions SET status='failed', result_desc=? WHERE id=?", e.message, id);
    console.error('STK push failed:', e.message); return bad(res, 'M-Pesa could not start the payment. Please try again.', 502);
  }
  makePdf('invoice', getSub(id), userOf(req.uid)).then(data => notify(req.uid, `Your invoice ${inv} for KES 499 is attached.`, { subject: `Invoice ${inv}`, attachments: [{ name: `invoice-${inv}.pdf`, data }] })).catch(console.error);
  res.json({ id, message: 'STK push sent. Enter your M-Pesa PIN on your phone.' });
});
// Daraja calls this; the secret in the path keeps strangers from faking payments
app.post('/api/payments/callback/:token', (req, res) => {
  if (!process.env.MPESA_CALLBACK_SECRET || req.params.token !== process.env.MPESA_CALLBACK_SECRET) return res.sendStatus(404);
  const c = req.body?.Body?.stkCallback;
  const s = c && q('SELECT * FROM subscriptions WHERE checkout_request_id=?', c.CheckoutRequestID || '');
  event(s ? s.id : null, 'callback', req.body);
  if (s) {
    const item = n => c.CallbackMetadata?.Item?.find(i => i.Name === n)?.Value;
    if (Number(c.ResultCode) === 0 && Number(item('Amount')) < s.amount) run("UPDATE subscriptions SET status='review' WHERE id=? AND status!='success'", s.id);
    else settle(s.id, Number(c.ResultCode), c.ResultDesc, item('MpesaReceiptNumber'));
  }
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});
app.get('/api/subscription', auth, (req, res) => res.json(
  q("SELECT * FROM subscriptions WHERE user_id=? AND status='success' ORDER BY id DESC LIMIT 1", req.uid) || q('SELECT * FROM subscriptions WHERE user_id=? ORDER BY id DESC LIMIT 1', req.uid) || {}));
app.get('/api/subscription/:id', auth, async (req, res) => {
  const s = q('SELECT * FROM subscriptions WHERE id=? AND user_id=?', req.params.id, req.uid);
  if (!s) return res.json({});
  await reconcile(s); res.json(getSub(s.id));
});
app.get('/api/payments', auth, (req, res) => res.json(qa('SELECT * FROM subscriptions WHERE user_id=? ORDER BY id DESC', req.uid)));
app.get('/api/subscription/:id/:kind.pdf', auth, async (req, res) => {
  const s = q('SELECT * FROM subscriptions WHERE id=? AND user_id=?', req.params.id, req.uid), k = req.params.kind;
  if (!s || !s.invoice_no || !['invoice', 'receipt'].includes(k) || (k === 'receipt' && s.status !== 'success')) return bad(res, 'Document not available.', 404);
  res.attachment(`${k}-${s.invoice_no}.pdf`).send(await makePdf(k, s, userOf(req.uid)));
});

// ---- 4.3.6 Coaching
app.get('/api/coaching', auth, (req, res) => res.json(qa('SELECT * FROM coaching_logs WHERE user_id=? ORDER BY id DESC', req.uid)));
app.post('/api/coaching', auth, (req, res) => res.json({ message: coach(req.uid) }));

app.use((e, req, res, next) => { console.error(e); bad(res, 'Server error. Please try again.', 500); });
app.listen(process.env.PORT || 3000, () => console.log('Zarawi running at http://localhost:3000 | configured: ' + (Object.keys(gw.ready).filter(k => gw.ready[k]()).join(', ') || 'no gateways')));
