// affiliate.cjs: LinkedAI affiliate program, part 1 (join, Stripe login, referral links, stats).
//
// Added NEXT TO the existing server. It does not touch /checkout, prices, plans,
// credits or the existing /webhook. Its data lives in its own Firestore collections:
//   affiliates/{uid}        one per affiliate: code, Stripe account id, status
//   affiliateCodes/{CODE}   code -> uid lookup + click counter (created with "must not exist", so codes are unique)
//   referrals/{uid}         one per referred customer: who referred them, the rate locked at sign-up
//   commissions/{chargeId}  (written by part 2, the affiliate webhook)
//   affiliatePayouts/{id}   (written by part 3, the daily payout job)
// Only the server's service account reads or writes these; the website goes through the routes below.
//
// Env vars (set on Render):
//   AFFILIATE_STATE_SECRET     any long random string (signs the Stripe onboarding round trip)
//   AFFILIATE_RATE             commission % for NEW referrals (default 50); existing referrals keep theirs
//   AFFILIATE_SITE_URL         website the affiliate is sent back to (default https://linkedai-ff45f.web.app)
//   AFFILIATE_BACKEND_URL      this server's public URL (default https://linkedai-backend.onrender.com)
//   STRIPE_AFFILIATE_WEBHOOK_SECRET  signing secret ("whsec_...") of the SECOND Stripe webhook (/affiliate/webhook)
//   AFFILIATE_HOLD_DAYS        days a commission is held before it can be paid (default 30)
//   AFFILIATE_MIN_PAYOUT       pay an affiliate once their ready balance reaches this (default 140, in the settlement currency)
//   AFFILIATE_CRON_TOKEN       long random string; the Oracle server sends it to /affiliate/daily once a day

const express = require('express');
const crypto = require('crypto');
const fetch = require('node-fetch');

const SITE = (process.env.AFFILIATE_SITE_URL || 'https://linkedai-ff45f.web.app').replace(/\/$/, '');
const BACKEND = (process.env.AFFILIATE_BACKEND_URL || 'https://linkedai-backend.onrender.com').replace(/\/$/, '');
const NEW_ACCOUNT_DAYS = 60;
// Stripe only allows transfers from a Canadian platform to accounts in these places.
const EEA = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IS', 'IE', 'IT', 'LV', 'LI',
  'LT', 'LU', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
const PAYABLE_COUNTRIES = new Set(['CA', 'US', 'GB', 'CH', ...EEA]);

function rateNow() {
  const r = Number(process.env.AFFILIATE_RATE || 50);
  return Number.isFinite(r) && r > 0 && r <= 100 ? r : 50;
}

// Gmail ignores dots and anything after "+", so treat those as the same person.
function normEmail(e) {
  let [user, domain] = String(e || '').trim().toLowerCase().split('@');
  if (!domain) return '';
  user = user.split('+')[0];
  if (domain === 'gmail.com' || domain === 'googlemail.com') { user = user.replace(/\./g, ''); domain = 'gmail.com'; }
  return `${user}@${domain}`;
}

function newCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I, so codes are easy to read
  const bytes = crypto.randomBytes(8);
  return Array.from(bytes, b => abc[b % abc.length]).join('');
}

// ---- Firestore REST (same service-account token the rest of server.js uses) ----
function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  if (typeof v === 'object') return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFs(x)])) } };
  return { stringValue: String(v) };
}
function fromFs(f) {
  if (!f) return null;
  if ('stringValue' in f) return f.stringValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return f.doubleValue;
  if ('booleanValue' in f) return f.booleanValue;
  if ('timestampValue' in f) return f.timestampValue;
  if ('nullValue' in f) return null;
  if ('arrayValue' in f) return (f.arrayValue.values || []).map(fromFs);
  if ('mapValue' in f) return docData({ fields: f.mapValue.fields || {} });
  return null;
}
function docData(doc) {
  return Object.fromEntries(Object.entries(doc.fields || {}).map(([k, v]) => [k, fromFs(v)]));
}

function makeDb(adminToken) {
  const project = process.env.FIREBASE_PROJECT_ID;
  const base = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents`;
  const H = async () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${await adminToken()}` });

  return {
    base,
    async get(path) {
      const r = await fetch(`${base}/${path}`, { headers: await H() });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`Firestore get ${path} failed (${r.status})`);
      return docData(await r.json());
    },
    // create only if it does not exist yet; returns false if it already existed
    async create(path, data) {
      const r = await fetch(`${base}/${path}?currentDocument.exists=false`, {
        method: 'PATCH', headers: await H(),
        body: JSON.stringify({ fields: toFs(data).mapValue.fields }),
      });
      if (r.status === 400 || r.status === 409 || r.status === 412) {
        const t = await r.text();
        if (/ALREADY_EXISTS|FAILED_PRECONDITION|already exists/i.test(t)) return false;
        throw new Error(`Firestore create ${path} failed (${r.status}): ${t.slice(0, 200)}`);
      }
      if (!r.ok) throw new Error(`Firestore create ${path} failed (${r.status})`);
      return true;
    },
    // update only the given fields (merge)
    async patch(path, data) {
      const mask = Object.keys(data).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
      const r = await fetch(`${base}/${path}?${mask}`, {
        method: 'PATCH', headers: await H(),
        body: JSON.stringify({ fields: toFs(data).mapValue.fields }),
      });
      if (!r.ok) throw new Error(`Firestore patch ${path} failed (${r.status})`);
    },
    async increment(path, field, by = 1) {
      const name = `${base.replace('https://firestore.googleapis.com/v1/', '')}/${path}`;
      const r = await fetch(`${base.replace(/\/documents$/, '')}/documents:commit`, {
        method: 'POST', headers: await H(),
        body: JSON.stringify({ writes: [{ transform: { document: name, fieldTransforms: [{ fieldPath: field, increment: { integerValue: String(by) } }] } }] }),
      });
      if (!r.ok) throw new Error(`Firestore increment failed (${r.status})`);
    },
    // all docs in a collection where field == value
    async where(collection, field, value, limit = 500) {
      const r = await fetch(`${base}:runQuery`, {
        method: 'POST', headers: await H(),
        body: JSON.stringify({ structuredQuery: {
          from: [{ collectionId: collection }],
          where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: toFs(value) } },
          limit,
        } }),
      });
      if (!r.ok) throw new Error(`Firestore query ${collection} failed (${r.status})`);
      return (await r.json()).filter(x => x.document).map(x => ({ id: x.document.name.split('/').pop(), ...docData(x.document) }));
    },
  };
}

// ---- sign-in check (same Firebase lookup the rest of server.js uses) ----
async function signedInUser(req) {
  const idToken = (req.headers.authorization || '').replace('Bearer ', '').trim();
  if (!idToken) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${process.env.FIREBASE_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }),
  });
  if (!r.ok) return null;
  const u = (await r.json()).users?.[0];
  if (!u?.localId) return null;
  return { uid: u.localId, email: u.email || '', createdAt: Number(u.createdAt || 0) };
}

// ---- signed "state" for the Stripe login round trip, so nobody can attach their Stripe to someone else ----
function stateSecret() {
  const s = process.env.AFFILIATE_STATE_SECRET;
  if (!s || s.length < 16) throw new Error('AFFILIATE_STATE_SECRET is not set (needs 16+ characters)');
  return s;
}
function signState(uid) {
  const body = Buffer.from(JSON.stringify({ uid, t: Date.now(), n: crypto.randomBytes(6).toString('hex') })).toString('base64url');
  const sig = crypto.createHmac('sha256', stateSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readState(state) {
  const [body, sig] = String(state || '').split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', stateSecret()).update(body).digest('base64url');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  const s = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (Date.now() - s.t > 30 * 60 * 1000) return null; // 30 minutes to finish the Stripe login
  return s;
}

// Has this email ever paid on this Stripe account? Also returns their Stripe customer ids.
async function stripeHistory(stripe, email) {
  const ids = [];
  let paid = false;
  if (!email) return { ids, paid };
  const customers = await stripe.customers.list({ email, limit: 10 });
  for (const c of customers.data) {
    ids.push(c.id);
    if (!paid) {
      const charges = await stripe.charges.list({ customer: c.id, limit: 20 });
      paid = charges.data.some(ch => ch.paid && ch.status === 'succeeded');
    }
  }
  return { ids, paid };
}

// Tiny in-memory limiter for the public click counter.
const _hits = new Map();
function limited(key, max, ms) {
  const t = Date.now();
  const list = (_hits.get(key) || []).filter(x => t - x < ms);
  list.push(t);
  _hits.set(key, list);
  if (_hits.size > 5000) _hits.clear();
  return list.length > max;
}

module.exports = function registerAffiliate(app, { stripe, adminToken }) {
  const db = makeDb(adminToken);
  const json = express.json({ limit: '20kb' });
  const fail = (res, code, error) => res.status(code).json({ error });

  // ---- 1. Payout setup with Stripe Express: Stripe's own short, branded page (name, birth date, bank). ----
  // We never see bank details. Payouts go to the affiliate's Express account; Stripe pays their bank.
  async function expressStatus(acctId) {
    const a = await stripe.accounts.retrieve(acctId);
    return {
      detailsSubmitted: !!a.details_submitted,
      payoutsReady: a.capabilities?.transfers === 'active' && !!a.payouts_enabled,
      country: a.country,
    };
  }
  async function onboardingLink(uid, acctId) {
    const state = encodeURIComponent(signState(uid));
    const link = await stripe.accountLinks.create({
      account: acctId,
      type: 'account_onboarding',
      refresh_url: `${BACKEND}/affiliate/stripe/refresh?state=${state}`,
      return_url: `${BACKEND}/affiliate/stripe/return?state=${state}`,
    });
    return link.url;
  }

  app.post('/affiliate/stripe/connect', json, async (req, res) => {
    try {
      const user = await signedInUser(req);
      if (!user) return fail(res, 401, 'Please sign in first.');
      let aff = await db.get(`affiliates/${user.uid}`);
      if (aff?.status === 'blocked') return fail(res, 403, 'This affiliate account is paused. Contact support.');
      let acctId = aff?.stripeAccountId;
      if (!acctId) {
        const country = String(req.body?.country || '').toUpperCase();
        if (!PAYABLE_COUNTRIES.has(country)) return fail(res, 400, 'Choose the country you live in (Canada, the US, the UK, the EEA or Switzerland).');
        const acct = await stripe.accounts.create({
          type: 'express',
          country,
          email: user.email,
          business_type: 'individual',
          capabilities: { transfers: { requested: true } },
          business_profile: { product_description: 'LinkedAI affiliate: receives referral commissions' },
          metadata: { uid: user.uid, program: 'linkedai-affiliate' },
        }, { idempotencyKey: `aff-express-${user.uid}` });
        acctId = acct.id;
        const now = new Date().toISOString();
        if (aff) await db.patch(`affiliates/${user.uid}`, { stripeAccountId: acctId, stripeCountry: country, updatedAt: now });
        else await db.create(`affiliates/${user.uid}`, {
          uid: user.uid, code: null, stripeAccountId: acctId, stripeCountry: country, stripeReady: false,
          status: 'active', createdAt: now, updatedAt: now,
        });
        console.log(`Affiliate ${user.uid} started Stripe Express (${country})`);
      }
      res.json({ url: await onboardingLink(user.uid, acctId) });
    } catch (err) {
      console.error('affiliate connect error:', err.message);
      fail(res, 500, 'Could not open Stripe. Please try again.');
    }
  });

  // Stripe sends the affiliate back here when they finish (or leave) the Stripe page.
  app.get('/affiliate/stripe/return', async (req, res) => {
    const back = (q) => res.redirect(`${SITE}/affiliate.html?stripe=${q}`);
    try {
      const s = readState(req.query.state);
      if (!s) return back('expired');
      const aff = await db.get(`affiliates/${s.uid}`);
      if (!aff?.stripeAccountId) return back('error');
      const st = await expressStatus(aff.stripeAccountId);
      await db.patch(`affiliates/${s.uid}`, { stripeReady: st.detailsSubmitted, stripePayoutsReady: st.payoutsReady, updatedAt: new Date().toISOString() });
      back(st.detailsSubmitted ? 'connected' : 'unfinished');
    } catch (err) {
      console.error('affiliate return error:', err.message);
      back('error');
    }
  });

  // The Stripe link expired before they finished: make a fresh one.
  app.get('/affiliate/stripe/refresh', async (req, res) => {
    try {
      const s = readState(req.query.state);
      const aff = s && await db.get(`affiliates/${s.uid}`);
      if (!aff?.stripeAccountId) return res.redirect(`${SITE}/affiliate.html?stripe=expired`);
      res.redirect(await onboardingLink(s.uid, aff.stripeAccountId));
    } catch (err) {
      console.error('affiliate refresh error:', err.message);
      res.redirect(`${SITE}/affiliate.html?stripe=error`);
    }
  });

  // Open the affiliate's own small Stripe dashboard (payouts, bank details).
  app.post('/affiliate/stripe/dashboard', json, async (req, res) => {
    try {
      const user = await signedInUser(req);
      if (!user) return fail(res, 401, 'Please sign in first.');
      const aff = await db.get(`affiliates/${user.uid}`);
      if (!aff?.stripeAccountId) return fail(res, 400, 'Set up payouts first.');
      const link = await stripe.accounts.createLoginLink(aff.stripeAccountId);
      res.json({ url: link.url });
    } catch (err) {
      console.error('affiliate dashboard error:', err.message);
      fail(res, 500, 'Finish your Stripe payout setup first, then try again.');
    }
  });

  // ---- 2. Generate my link (only after Stripe is connected) ----
  app.post('/affiliate/join', json, async (req, res) => {
    try {
      const user = await signedInUser(req);
      if (!user) return fail(res, 401, 'Please sign in first.');
      const aff = await db.get(`affiliates/${user.uid}`);
      if (!aff?.stripeAccountId) return fail(res, 400, 'Set up payouts with Stripe first, then generate your link.');
      if (!aff.stripeReady) {
        const st = await expressStatus(aff.stripeAccountId);
        if (!st.detailsSubmitted) return fail(res, 400, 'Finish your Stripe payout setup first, then generate your link.');
        await db.patch(`affiliates/${user.uid}`, { stripeReady: true, stripePayoutsReady: st.payoutsReady });
      }
      if (aff.status === 'blocked') return fail(res, 403, 'This affiliate account is paused. Contact support.');
      if (aff.code) return res.json({ code: aff.code, link: `${SITE}/?ref=${aff.code}` });

      let code = null;
      for (let i = 0; i < 6 && !code; i++) {
        const c = newCode();
        if (await db.create(`affiliateCodes/${c}`, { uid: user.uid, clicks: 0, createdAt: new Date().toISOString() })) code = c;
      }
      if (!code) return fail(res, 500, 'Could not make a code. Please try again.');
      const { ids } = await stripeHistory(stripe, user.email);
      await db.patch(`affiliates/${user.uid}`, {
        code, email: user.email, emailNorm: normEmail(user.email), stripeCustomerIds: ids, updatedAt: new Date().toISOString(),
      });
      console.log(`Affiliate ${user.uid} joined with code ${code}`);
      res.json({ code, link: `${SITE}/?ref=${code}` });
    } catch (err) {
      console.error('affiliate join error:', err.message);
      fail(res, 500, 'Could not create your link. Please try again.');
    }
  });

  // ---- 3. Count a click on someone's link (public, no sign-in) ----
  app.post('/affiliate/click', json, async (req, res) => {
    try {
      const code = String(req.body?.code || '').toUpperCase();
      if (!/^[A-Z0-9]{8}$/.test(code)) return res.json({ ok: false });
      const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
      if (limited(`click:${ip}:${code}`, 1, 6 * 3600 * 1000)) return res.json({ ok: true }); // 1 per person per 6h
      if (!(await db.get(`affiliateCodes/${code}`))) return res.json({ ok: false });
      await db.increment(`affiliateCodes/${code}`, 'clicks');
      res.json({ ok: true });
    } catch (err) {
      console.error('affiliate click error:', err.message);
      res.json({ ok: false });
    }
  });

  // ---- 4. Attach a referral to the signed-in NEW account (called by the website right after sign-in) ----
  app.post('/affiliate/attach', json, async (req, res) => {
    try {
      const user = await signedInUser(req);
      if (!user) return fail(res, 401, 'Please sign in first.');
      const code = String(req.body?.code || '').toUpperCase();
      if (!/^[A-Z0-9]{8}$/.test(code)) return res.json({ attached: false, reason: 'bad_code' });

      // first link wins: if this account already has a referrer, never overwrite it
      if (await db.get(`referrals/${user.uid}`)) return res.json({ attached: false, reason: 'already_referred' });

      const codeDoc = await db.get(`affiliateCodes/${code}`);
      if (!codeDoc) return res.json({ attached: false, reason: 'bad_code' });
      const aff = await db.get(`affiliates/${codeDoc.uid}`);
      if (!aff || aff.status === 'blocked') return res.json({ attached: false, reason: 'bad_code' });

      // no self-referrals: same user or same email
      if (aff.uid === user.uid || codeDoc.uid === user.uid) return res.json({ attached: false, reason: 'self' });
      if (aff.emailNorm && aff.emailNorm === normEmail(user.email)) return res.json({ attached: false, reason: 'self' });

      // only brand-new accounts (made in the last 60 days)
      if (!user.createdAt || Date.now() - user.createdAt > NEW_ACCOUNT_DAYS * 86400000) {
        return res.json({ attached: false, reason: 'not_new' });
      }
      // never paid before, and not one of the affiliate's own Stripe customers
      const { ids, paid } = await stripeHistory(stripe, user.email);
      if (paid) return res.json({ attached: false, reason: 'already_paid' });
      const affIds = new Set(aff.stripeCustomerIds || []);
      if (ids.some(id => affIds.has(id))) return res.json({ attached: false, reason: 'self' });
      const userDoc = await db.get(`users/${user.uid}`);
      if (userDoc && userDoc.plan && userDoc.plan !== 'free') return res.json({ attached: false, reason: 'already_paid' });

      const created = await db.create(`referrals/${user.uid}`, {
        uid: user.uid, email: user.email, emailNorm: normEmail(user.email),
        affiliateUid: aff.uid, code, rate: rateNow(), // rate is locked in now; changing AFFILIATE_RATE later won't change it
        stripeCustomerIds: ids, attachedAt: new Date().toISOString(),
        firstPaidAt: null, endsAt: null, // set by the affiliate webhook on the first payment (+12 months)
      });
      if (!created) return res.json({ attached: false, reason: 'already_referred' });
      console.log(`Referral: ${user.uid} attached to affiliate ${aff.uid} (${code})`);
      res.json({ attached: true });
    } catch (err) {
      console.error('affiliate attach error:', err.message);
      fail(res, 500, 'Could not save the referral.');
    }
  });

  // ---- 5. My affiliate dashboard numbers ----
  app.get('/affiliate/me', async (req, res) => {
    try {
      const user = await signedInUser(req);
      if (!user) return fail(res, 401, 'Please sign in first.');
      const aff = await db.get(`affiliates/${user.uid}`);
      const base = {
        rate: rateNow(),
        minPayout: Number(process.env.AFFILIATE_MIN_PAYOUT || 140),
        holdDays: Number(process.env.AFFILIATE_HOLD_DAYS || 30),
        payableCountries: [...PAYABLE_COUNTRIES],
      };
      if (!aff) return res.json({ ...base, stripeStarted: false, stripeConnected: false, joined: false });
      if (aff.stripeAccountId && !aff.stripeReady) {
        // they may have finished on Stripe without coming back through our return page
        const st = await expressStatus(aff.stripeAccountId).catch(() => null);
        if (st?.detailsSubmitted) { aff.stripeReady = true; await db.patch(`affiliates/${user.uid}`, { stripeReady: true, stripePayoutsReady: st.payoutsReady }); }
      }

      const [codeDoc, refs, comms, payouts] = await Promise.all([
        aff.code ? db.get(`affiliateCodes/${aff.code}`) : null,
        db.where('referrals', 'affiliateUid', user.uid),
        db.where('commissions', 'affiliateUid', user.uid),
        db.where('affiliatePayouts', 'affiliateUid', user.uid),
      ]);
      const sum = (st) => comms.filter(c => c.status === st).reduce((n, c) => n + (c.amount || 0), 0);
      const currency = (comms[0]?.currency || 'cad').toUpperCase();
      res.json({
        ...base,
        stripeStarted: !!aff.stripeAccountId,
        stripeConnected: !!aff.stripeReady,
        joined: !!aff.code,
        code: aff.code || null,
        link: aff.code ? `${SITE}/?ref=${aff.code}` : null,
        stats: {
          clicks: codeDoc?.clicks || 0,
          signups: refs.length,
          customers: refs.filter(r => r.firstPaidAt).length,
          currency,
          // amounts in cents of `currency`
          held: sum('held'),
          ready: sum('ready'),
          paid: sum('paid'),
          clawback: comms.filter(c => c.status === 'clawback').reduce((n, c) => n + Math.abs(c.amount || 0), 0),
        },
        recentPayouts: payouts.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 10)
          .map(p => ({ amount: p.amount, currency: p.currency, createdAt: p.createdAt, status: p.status })),
      });
    } catch (err) {
      console.error('affiliate me error:', err.message);
      fail(res, 500, 'Could not load your affiliate stats.');
    }
  });

  // ---- 6. Affiliate webhook (a SECOND Stripe webhook; the original /webhook is untouched) ----
  // Listens to: charge.succeeded, charge.refunded, charge.dispute.created
  // Every charge is re-read through the API so the shape doesn't depend on the webhook's API version.
  const HOLD_DAYS = () => Number(process.env.AFFILIATE_HOLD_DAYS || 30);
  const addMonths = (d, n) => { const x = new Date(d); const day = x.getUTCDate(); x.setUTCMonth(x.getUTCMonth() + n); if (x.getUTCDate() < day) x.setUTCDate(0); return x; };

  // Which LinkedAI user paid, and how much of it was tax? Returns null for anything that isn't a LinkedAI checkout
  // (e.g. Growth Architect payments on the same Stripe account).
  async function linkedaiPayment(charge) {
    if (charge.invoice) {
      const inv = await stripe.invoices.retrieve(typeof charge.invoice === 'string' ? charge.invoice : charge.invoice.id, { expand: ['subscription'] });
      const sub = inv.subscription && typeof inv.subscription === 'object' ? inv.subscription : null;
      const uid = sub?.metadata?.uid;
      if (!uid || !sub.metadata.plan) return null;          // only subscriptions made by LinkedAI's /checkout
      return { uid, kind: 'subscription', tax: inv.tax || 0 };
    }
    if (!charge.payment_intent) return null;
    const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id;
    const sessions = await stripe.checkout.sessions.list({ payment_intent: pi, limit: 1 });
    const sess = sessions.data[0];
    if (!sess || sess.metadata?.kind !== 'topup' || !sess.metadata?.uid) return null; // only LinkedAI credit packs
    return { uid: sess.metadata.uid, kind: 'topup', tax: sess.total_details?.amount_tax || 0 };
  }

  async function onChargeSucceeded(chargeId) {
    const charge = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
    if (!charge.paid || charge.status !== 'succeeded') return 'not paid';
    if (await db.get(`commissions/${charge.id}`)) return 'already recorded';
    const pay = await linkedaiPayment(charge);
    if (!pay) return 'not a LinkedAI payment';
    const ref = await db.get(`referrals/${pay.uid}`);
    if (!ref) return 'not referred';
    const aff = await db.get(`affiliates/${ref.affiliateUid}`);
    if (!aff || aff.status === 'blocked') return 'affiliate missing or blocked';

    // Self-referral check again at payment time: the paying Stripe customer must not belong to the affiliate.
    if (charge.customer && (aff.stripeCustomerIds || []).includes(charge.customer)) return 'self (same Stripe customer)';
    const payerEmail = normEmail(charge.billing_details?.email || charge.receipt_email || '');
    if (payerEmail && aff.emailNorm && payerEmail === aff.emailNorm) return 'self (same email)';

    // First 12 months from the first payment only.
    const paidAt = new Date(charge.created * 1000);
    let endsAt = ref.endsAt ? new Date(ref.endsAt) : null;
    if (!ref.firstPaidAt) {
      endsAt = addMonths(paidAt, 12);
      await db.patch(`referrals/${pay.uid}`, { firstPaidAt: paidAt.toISOString(), endsAt: endsAt.toISOString(),
        stripeCustomerIds: [...new Set([...(ref.stripeCustomerIds || []), charge.customer].filter(Boolean))] });
    }
    if (endsAt && paidAt > endsAt) return 'past 12 months';

    // Amount actually paid, in the currency it settled in, with tax taken out (discounts are already excluded).
    const bt = charge.balance_transaction;
    const settled = bt && typeof bt === 'object' ? bt.amount : charge.amount;
    const currency = bt && typeof bt === 'object' ? bt.currency : charge.currency;
    const taxShare = charge.amount > 0 ? Math.min(1, Math.max(0, pay.tax / charge.amount)) : 0;
    const base = Math.round(settled * (1 - taxShare));
    const rate = Number(ref.rate || 50);
    const amount = Math.floor(base * rate / 100);
    if (amount <= 0) return 'zero';

    const created = await db.create(`commissions/${charge.id}`, {
      affiliateUid: ref.affiliateUid, referralUid: pay.uid, chargeId: charge.id, kind: pay.kind,
      base, rate, amount, originalAmount: amount, currency, status: 'held',
      availableAt: new Date(Date.now() + HOLD_DAYS() * 86400000).toISOString(),
      clawedBack: 0, createdAt: new Date().toISOString(),
    });
    return created ? `held ${amount} ${currency}` : 'already recorded';
  }

  // A refund (fraction 0..1 of the charge) or a chargeback (fraction 1).
  async function onMoneyBack(chargeId, fraction, why) {
    const c = await db.get(`commissions/${chargeId}`);
    if (!c) return 'no commission';
    const owedBack = Math.round(c.originalAmount * Math.min(1, fraction));
    const now = new Date().toISOString();
    if (c.status === 'held' || c.status === 'ready') {
      // not paid out yet: shrink or cancel it
      const left = c.originalAmount - owedBack;
      await db.patch(`commissions/${chargeId}`, left > 0
        ? { amount: left, updatedAt: now, note: `${why}: reduced` }
        : { amount: 0, status: 'cancelled', updatedAt: now, note: `${why}: cancelled` });
      return left > 0 ? `reduced to ${left}` : 'cancelled';
    }
    if (c.status === 'paid') {
      // already paid: take it back from the next payout
      const more = owedBack - (c.clawedBack || 0);
      if (more <= 0) return 'nothing more to claw back';
      await db.create(`commissions/${chargeId}_cb_${owedBack}`, {
        affiliateUid: c.affiliateUid, referralUid: c.referralUid, chargeId, kind: 'clawback',
        amount: -more, currency: c.currency, status: 'clawback', reason: why, createdAt: now,
      });
      await db.patch(`commissions/${chargeId}`, { clawedBack: owedBack, updatedAt: now });
      return `clawback ${more}`;
    }
    return `left as ${c.status}`;
  }

  app.post('/affiliate/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const secret = process.env.STRIPE_AFFILIATE_WEBHOOK_SECRET;
    if (!secret) return res.status(500).send('Affiliate webhook not configured');
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
    } catch (err) {
      console.error('Affiliate webhook signature failed:', err.message);
      return res.status(400).send('Webhook Error');
    }
    try {
      const o = event.data.object;
      let result = 'ignored';
      if (event.type === 'charge.succeeded') result = await onChargeSucceeded(o.id);
      else if (event.type === 'charge.refunded') {
        const ch = await stripe.charges.retrieve(o.id);
        result = await onMoneyBack(ch.id, ch.amount ? ch.amount_refunded / ch.amount : 1, 'refund');
      } else if (event.type === 'charge.dispute.created') {
        result = await onMoneyBack(typeof o.charge === 'string' ? o.charge : o.charge?.id, 1, 'chargeback');
      }
      console.log(`Affiliate webhook ${event.type}: ${result}`);
      res.json({ received: true });
    } catch (err) {
      // 500 makes Stripe retry later; every write above is safe to repeat.
      console.error('Affiliate webhook error:', err.message);
      res.status(500).send('retry');
    }
  });

  // ---- 7. Daily job: held -> ready after the hold, then pay everyone at/over the minimum (minus clawbacks) ----
  // Called once a day by the Oracle server:  POST /affiliate/daily  (Authorization: Bearer AFFILIATE_CRON_TOKEN)
  // Add ?dry=1 to see what WOULD happen without moving money.
  function cronOk(req) {
    const want = process.env.AFFILIATE_CRON_TOKEN || '';
    const got = (req.headers.authorization || '').replace('Bearer ', '').trim();
    return want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
  }

  let _dailyRunning = false;
  app.post('/affiliate/daily', async (req, res) => {
    if (!cronOk(req)) return res.status(401).json({ error: 'unauthorized' });
    if (_dailyRunning) return res.status(409).json({ error: 'already running' });
    _dailyRunning = true;
    const dry = req.query.dry === '1';
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const minCents = Math.round(Number(process.env.AFFILIATE_MIN_PAYOUT || 140) * 100);
    const report = { dry, madeReady: 0, payouts: [], skipped: [] };
    try {
      // 1) held -> ready once the hold is over
      for (const c of await db.where('commissions', 'status', 'held', 5000)) {
        if (c.availableAt && new Date(c.availableAt) <= now && c.amount > 0) {
          if (!dry) await db.patch(`commissions/${c.id}`, { status: 'ready', updatedAt: now.toISOString() });
          c.status = 'ready';
          report.madeReady++;
        }
      }
      // 2) group ready commissions and open clawbacks by affiliate + currency
      const ready = (await db.where('commissions', 'status', 'ready', 5000)).filter(c => c.amount > 0);
      if (dry) ready.push(...(await db.where('commissions', 'status', 'held', 5000)).filter(c => c.availableAt && new Date(c.availableAt) <= now && c.amount > 0));
      const claws = await db.where('commissions', 'status', 'clawback', 5000);
      const groups = new Map();
      for (const c of [...ready, ...claws]) {
        const k = `${c.affiliateUid}|${c.currency}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(c);
      }
      for (const [k, items] of groups) {
        const [affUid, currency] = k.split('|');
        const net = items.reduce((n, c) => n + c.amount, 0);
        if (net < minCents) { report.skipped.push({ affUid, currency, net, why: 'under minimum' }); continue; }
        const aff = await db.get(`affiliates/${affUid}`);
        if (!aff?.stripeAccountId) { report.skipped.push({ affUid, net, why: 'no Stripe account' }); continue; }
        if (aff.status === 'blocked') { report.skipped.push({ affUid, net, why: 'blocked' }); continue; }
        const st = await expressStatus(aff.stripeAccountId).catch(() => null);
        if (!st?.payoutsReady) { report.skipped.push({ affUid, net, why: 'Stripe payout setup not finished' }); continue; }
        const payoutId = `${affUid}_${currency}_${today}`;
        if (dry) { report.payouts.push({ affUid, currency, amount: net, items: items.length, dry: true }); continue; }

        // The payout record is written BEFORE the transfer, and the transfer uses it as its idempotency key,
        // so a crash or a second run the same day can never pay twice.
        const isNew = await db.create(`affiliatePayouts/${payoutId}`, {
          affiliateUid: affUid, currency, amount: net, status: 'pending', commissionIds: items.map(c => c.id),
          destination: aff.stripeAccountId, createdAt: now.toISOString(),
        });
        let rec = isNew ? null : await db.get(`affiliatePayouts/${payoutId}`);
        if (rec && rec.status !== 'pending') { report.skipped.push({ affUid, why: `already ${rec.status} today` }); continue; }
        const ids = rec ? rec.commissionIds : items.map(c => c.id);
        const amount = rec ? rec.amount : net;
        try {
          const tr = await stripe.transfers.create({
            amount, currency, destination: rec ? rec.destination : aff.stripeAccountId,
            description: 'LinkedAI affiliate commission', metadata: { payoutId, affiliateUid: affUid },
          }, { idempotencyKey: `aff-payout-${payoutId}` });
          for (const id of ids) {
            const c = items.find(x => x.id === id);
            await db.patch(`commissions/${id}`, c && c.status === 'clawback'
              ? { status: 'settled', payoutId, updatedAt: now.toISOString() }
              : { status: 'paid', payoutId, paidAt: now.toISOString(), updatedAt: now.toISOString() });
          }
          await db.patch(`affiliatePayouts/${payoutId}`, { status: 'paid', transferId: tr.id, paidAt: now.toISOString() });
          report.payouts.push({ affUid, currency, amount, transferId: tr.id });
          console.log(`Affiliate payout ${payoutId}: ${amount} ${currency} -> ${tr.id}`);
        } catch (err) {
          // e.g. not enough available balance yet; commissions stay "ready" and tomorrow's run tries again
          await db.patch(`affiliatePayouts/${payoutId}`, { status: 'failed', error: String(err.message).slice(0, 300) });
          report.skipped.push({ affUid, amount, why: 'transfer failed: ' + String(err.message).slice(0, 150) });
          console.error(`Affiliate payout ${payoutId} failed:`, err.message);
        }
      }
      console.log(`Affiliate daily: ${report.madeReady} made ready, ${report.payouts.length} payouts, ${report.skipped.length} skipped${dry ? ' (dry run)' : ''}`);
      res.json(report);
    } catch (err) {
      console.error('Affiliate daily error:', err.message);
      res.status(500).json({ error: err.message, report });
    } finally {
      _dailyRunning = false;
    }
  });

  console.log('Affiliate routes ready');
};

// exported for tests
module.exports._test = { normEmail, newCode, signState, readState, PAYABLE_COUNTRIES, toFs, docData };
