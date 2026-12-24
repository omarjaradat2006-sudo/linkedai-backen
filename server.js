const express = require('express');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const fetch = require('node-fetch');
const { JWT } = require('google-auth-library');

const app = express();
app.use(require('./feedback.cjs'));

// ---- CONFIG ----
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY;
const FIREBASE_PROJECT = process.env.FIREBASE_PROJECT_ID;
const FIRESTORE_URL = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents`;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// ---- CORS ----
// The extension calls this backend from a chrome-extension:// origin, which the
// browser treats as cross-origin, so these headers are required.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ---- FIREBASE HELPERS ----
// Mint a Google OAuth token from a service account. Service accounts bypass
// Firestore security rules; ordinary signed-in users do not.

let _svcClient = null;
let _cachedToken = null;
let _cachedTokenExpiry = 0;

function getServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
  const json = JSON.parse(raw);
  if (json.private_key) json.private_key = json.private_key.replace(/\\n/g, '\n');
  return json;
}

async function getFirebaseAdminToken() {
  const now = Date.now();
  if (_cachedToken && now < _cachedTokenExpiry - 60000) return _cachedToken;

  if (!_svcClient) {
    const sa = getServiceAccount();
    _svcClient = new JWT({
      email: sa.client_email,
      key: sa.private_key,
      scopes: ['https://www.googleapis.com/auth/datastore'],
    });
  }

  const res = await _svcClient.getAccessToken();
  const token = typeof res === 'string' ? res : res && res.token;
  if (!token) throw new Error('Failed to mint Firestore access token');

  _cachedToken = token;
  _cachedTokenExpiry = (_svcClient.credentials && _svcClient.credentials.expiry_date) || now + 3300000;
  return token;
}

async function upgradeUserToPro(email, plan, interval) {
  const token = await getFirebaseAdminToken();
  const targetPlan = plan || 'pro';
  const billing = interval === 'year' ? 'year' : 'month';

  // Credits granted per plan. Must match the extension's PLANS object.
  const PLAN_CREDITS = { free: 150, lite: 600, pro: 1600, power: 4000 };
  const credits = PLAN_CREDITS[targetPlan] || PLAN_CREDITS.pro;

  const queryRes = await fetch(`${FIRESTORE_URL}:runQuery`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'users' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'email' },
            op: 'EQUAL',
            value: { stringValue: email },
          },
        },
        limit: 1,
      },
    }),
  });

  if (!queryRes.ok) {
    const body = await queryRes.text();
    throw new Error(`Firestore query failed (${queryRes.status}): ${body.slice(0, 300)}`);
  }
  const queryData = await queryRes.json();
  const doc = queryData[0]?.document;

  if (!doc) {
    console.log(`No user found for email: ${email} — storing pending upgrade`);
    await fetch(`${FIRESTORE_URL}/pendingUpgrades/${encodeEmail(email)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        fields: {
          email: { stringValue: email },
          plan: { stringValue: targetPlan },
          credits: { integerValue: String(credits) },
          createdAt: { stringValue: new Date().toISOString() },
        },
      }),
    });
    return;
  }

  // Add the new credits on top of whatever the user already had, so buying a
  // plan never wipes out credits they already paid for.
  const existing = parseInt(doc.fields?.credits?.integerValue || '0', 10) || 0;
  const newBalance = existing + credits;

  // A yearly subscription only bills once, so Stripe fires nothing in months
  // 2-12. We grant month 1 here and leave a schedule the drip picks up.
  const dripFields = billing === 'year'
    ? {
        creditsNextGrantAt: { stringValue: addMonths(new Date(), 1).toISOString() },
        creditsGrantsLeft: { integerValue: '11' },
      }
    : {
        creditsNextGrantAt: { nullValue: null },
        creditsGrantsLeft: { integerValue: '0' },
      };

  const docPath = `https://firestore.googleapis.com/v1/${doc.name}`;
  const masks = [
    'plan', 'credits', 'updatedAt', 'planInterval',
    'creditsPerMonth', 'creditsNextGrantAt', 'creditsGrantsLeft',
  ].map(f => `updateMask.fieldPaths=${f}`).join('&');

  const updateRes = await fetch(
    `${docPath}?${masks}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        fields: {
          plan: { stringValue: targetPlan },
          credits: { integerValue: String(newBalance) },
          updatedAt: { stringValue: new Date().toISOString() },
          planInterval: { stringValue: billing },
          creditsPerMonth: { integerValue: String(credits) },
          ...dripFields,
        },
      }),
    }
  );

  if (updateRes.ok) {
    console.log(`Upgraded ${email} to ${targetPlan} ${billing}ly (+${credits} credits, now ${newBalance})`);
  } else {
    const err = await updateRes.json();
    console.error('Failed to upgrade user:', err);
  }
}

async function grantCredits(email, amount, label) {
  const token = await getFirebaseAdminToken();
  const queryRes = await fetch(`${FIRESTORE_URL}:runQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'users' }],
        where: { fieldFilter: { field: { fieldPath: 'email' }, op: 'EQUAL', value: { stringValue: email } } },
        limit: 1,
      },
    }),
  });
  if (!queryRes.ok) {
    const body = await queryRes.text();
    throw new Error(`Firestore query failed (${queryRes.status}): ${body.slice(0, 300)}`);
  }
  const queryData = await queryRes.json();
  const doc = queryData[0]?.document;
  if (!doc) {
    console.warn('No user found to credit:', email);
    return;
  }
  const existing = parseInt(doc.fields?.credits?.integerValue || '0', 10) || 0;
  const next = existing + amount;
  const patchRes = await fetch(`https://firestore.googleapis.com/v1/${doc.name}?updateMask.fieldPaths=credits&updateMask.fieldPaths=updatedAt`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      fields: {
        credits: { integerValue: String(next) },
        updatedAt: { stringValue: new Date().toISOString() },
      },
    }),
  });
  if (!patchRes.ok) {
    const body = await patchRes.text();
    throw new Error(`Credit update failed (${patchRes.status}): ${body.slice(0, 300)}`);
  }
  console.log(`${label}: +${amount} credits for ${email}, now ${next}`);
}

async function downgradeUserToFree(email) {
  const token = await getFirebaseAdminToken();
  const queryRes = await fetch(`${FIRESTORE_URL}:runQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'users' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'email' },
            op: 'EQUAL',
            value: { stringValue: email },
          },
        },
        limit: 1,
      },
    }),
  });
  if (!queryRes.ok) {
    const body = await queryRes.text();
    throw new Error(`Firestore query failed (${queryRes.status}): ${body.slice(0, 300)}`);
  }
  const queryData = await queryRes.json();
  const doc = queryData[0]?.document;
  if (!doc) return;

  // Drop them to free but leave existing credits alone — they paid for those.
  await fetch(`https://firestore.googleapis.com/v1/${doc.name}?updateMask.fieldPaths=plan`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ fields: { plan: { stringValue: 'free' } } }),
  });
  console.log(`Downgraded ${email} to Free`);
}

function addMonths(date, n) {
  const d = new Date(date.getTime());
  const day = d.getDate();
  d.setMonth(d.getMonth() + n);
  // Clamp Jan 31 + 1 month to Feb 28/29 rather than letting it roll to March.
  if (d.getDate() < day) d.setDate(0);
  return d;
}

// Yearly plans bill once but earn credits monthly. Rather than run a cron, we
// top up lazily whenever the backend is touched and a month has come due.
async function applyMonthlyDrip(uid, token) {
  const url = `${FIRESTORE_URL}/users/${uid}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const doc = await res.json();
  const f = doc.fields || {};

  const nextAt = f.creditsNextGrantAt?.stringValue;
  let left = parseInt(f.creditsGrantsLeft?.integerValue || '0', 10) || 0;
  const perMonth = parseInt(f.creditsPerMonth?.integerValue || '0', 10) || 0;
  if (!nextAt || left <= 0 || perMonth <= 0) return doc;

  let credits = parseInt(f.credits?.integerValue || '0', 10) || 0;
  let due = new Date(nextAt);
  const now = new Date();
  let granted = 0;

  while (due <= now && left > 0) {
    credits += perMonth;
    left -= 1;
    granted += perMonth;
    due = addMonths(due, 1);
  }
  if (!granted) return doc;

  const masks = ['credits', 'creditsNextGrantAt', 'creditsGrantsLeft', 'updatedAt']
    .map(x => `updateMask.fieldPaths=${x}`).join('&');
  await fetch(`${url}?${masks}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      fields: {
        credits: { integerValue: String(credits) },
        creditsNextGrantAt: { stringValue: due.toISOString() },
        creditsGrantsLeft: { integerValue: String(left) },
        updatedAt: { stringValue: new Date().toISOString() },
      },
    }),
  });
  console.log(`Monthly drip: +${granted} credits for ${uid}, now ${credits} (${left} grants left)`);

  doc.fields.credits = { integerValue: String(credits) };
  return doc;
}

function encodeEmail(email) {
  return email.replace(/[@.]/g, '_');
}

// ---- STRIPE WEBHOOK ----
// Must come before express.json() because Stripe needs the raw body.
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;

  // Never accept an unsigned event: without the signing secret anyone could post
  // a fake "payment succeeded" and give themselves a plan or credits.
  if (!STRIPE_WEBHOOK_SECRET) {
    console.error('STRIPE_WEBHOOK_SECRET is not set; refusing webhook');
    return res.status(500).send('Webhook not configured');
  }
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature failed:', err.message);
    return res.status(400).send('Webhook Error');
  }

  console.log('Event:', event.type);

  try {
    if (event.type === 'checkout.session.completed' || event.type === 'invoice.payment_succeeded') {
      const obj = event.data.object;
      const email = obj.customer_email || obj.customer_details?.email;
      // The extension appends ?plan=lite|pro|power to the Stripe link.
      const meta = obj.metadata || {};
      const explicitCredits = parseInt(meta.credits || '0', 10);
      if (meta.kind === 'topup' && email && explicitCredits > 0) {
        // A top-up adds credits without changing the plan.
        await grantCredits(email, explicitCredits, 'Credit top-up');
      } else if (email) {
        await upgradeUserToPro(email, meta.plan || 'pro', meta.interval);
      }
    } else if (event.type === 'customer.subscription.deleted') {
      const customer = await stripe.customers.retrieve(event.data.object.customer);
      if (customer.email) await downgradeUserToFree(customer.email);
    }
  } catch (err) {
    console.error('Error handling event:', err);
  }

  res.json({ received: true });
});

const registerGenerateV2 = require('./generateV2');
// v2 reads and writes credits with the server's own admin token, so Firestore
// rules can forbid users from ever touching their credits themselves.
registerGenerateV2(app, { adminToken: getFirebaseAdminToken });

// Free help with thin job descriptions after a LinkedIn import. Never touches credits.
require('./profileAssist')(app);

// Affiliate program (separate routes and collections; does not touch checkout or /webhook).
require('./affiliate.cjs')(app, { stripe, adminToken: getFirebaseAdminToken });

// Simple per-user limit for the legacy /generate endpoint.
const _v1Hits = new Map();
function v1RateLimited(uid) {
  const t = Date.now();
  const hits = (_v1Hits.get(uid) || []).filter((x) => t - x < 3600000);
  hits.push(t);
  _v1Hits.set(uid, hits);
  return hits.length > 20;
}

app.use(express.json({ limit: '1mb' }));

// ---- AI GENERATION ----
// The Anthropic key lives here and never leaves the server. It used to be
// hardcoded inside the extension, where anyone who installed it could unzip the
// bundle and read it.
app.post('/generate', async (req, res) => {
  try {
    if (!ANTHROPIC_API_KEY) {
      console.error('ANTHROPIC_API_KEY is not set');
      return res.status(500).json({ error: 'Server is not configured for AI yet.' });
    }

    const { prompt, maxTokens } = req.body || {};

    if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 10) {
      return res.status(400).json({ error: 'Missing or invalid prompt' });
    }

    // Only signed-in users get to spend our API budget.
    const idToken = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!idToken) {
      return res.status(401).json({ error: 'Please sign in and try again.' });
    }

    // Confirm the token is real rather than trusting any string the client sends.
    const verify = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!verify.ok) {
      return res.status(401).json({ error: 'Your session expired. Please sign out and back in.' });
    }
    const v1uid = (await verify.json()).users?.[0]?.localId;
    if (!v1uid) {
      return res.status(401).json({ error: 'Your session expired. Please sign out and back in.' });
    }

    // This endpoint does not charge credits, so it must not become a free,
    // unlimited AI for anyone who makes an account: cap it per user and only
    // serve accounts that still have credits.
    if (v1RateLimited(v1uid)) {
      return res.status(429).json({ error: 'Too many requests. Please wait a bit and try again.' });
    }
    const v1doc = await applyMonthlyDrip(v1uid, await getFirebaseAdminToken());
    const v1balance = parseInt(v1doc?.fields?.credits?.integerValue || '0', 10) || 0;
    if (!v1doc || v1balance <= 0) {
      return res.status(402).json({ error: 'You are out of credits.' });
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: Math.min(Number(maxTokens) || 1500, 2500),
        messages: [{ role: 'user', content: prompt.slice(0, 12000) }],
      }),
    });

    if (!anthropicRes.ok) {
      const errText = await anthropicRes.text();
      console.error('Anthropic error:', anthropicRes.status, errText.slice(0, 300));
      if (anthropicRes.status === 429) {
        return res.status(429).json({ error: 'The AI is busy right now. Try again in a moment.' });
      }
      if (anthropicRes.status === 401) {
        return res.status(500).json({ error: 'Server AI credentials are invalid.' });
      }
      return res.status(502).json({ error: 'Could not generate right now. Please try again.' });
    }

    const data = await anthropicRes.json();
    const text = data.content?.[0]?.text || '';
    if (!text) {
      return res.status(502).json({ error: 'The AI returned nothing. Please try again.' });
    }

    res.json({ text });
  } catch (err) {
    console.error('generate error:', err);
    res.status(500).json({ error: 'Could not generate right now. Please try again.' });
  }
});


// ---- CHECKOUT ----
// Creates a Stripe Checkout Session on demand. No payment links, no products to
// maintain: change a price here and it takes effect immediately.
// Prices in cents. Yearly is 20% off the monthly rate, which lands on clean
// per-month figures: $3.99, $7.99, $15.99.
const PLAN_PRICES = {
  lite:  { name: 'LinkedAI Lite',  month: 499,  year: 4788,  credits: 600 },
  pro:   { name: 'LinkedAI Pro',   month: 999,  year: 9588,  credits: 1600 },
  power: { name: 'LinkedAI Power', month: 1999, year: 19188, credits: 4000 },
};

const TOPUP_PRICES = {
  tp_1: { credits: 200,  bonus: 0,   amount: 199 },
  tp_2: { credits: 600,  bonus: 50,  amount: 499 },
  tp_3: { credits: 1400, bonus: 200, amount: 999 },
  tp_4: { credits: 3000, bonus: 600, amount: 1999 },
};

app.post('/checkout', async (req, res) => {
  try {
    const { kind, id, origin, interval } = req.body || {};
    const billing = interval === 'year' ? 'year' : 'month';
    // Only send buyers back to our own site after payment.
    const ALLOWED_ORIGINS = [
      'https://linkedai-ff45f.web.app',
      'https://linkedai-ff45f.firebaseapp.com',
      'chrome-extension://pjbdjikbmncplbhiljcdipkhoidklngp',
    ];
    const site = ALLOWED_ORIGINS.includes(origin) ? origin : 'https://linkedai-ff45f.web.app';

    const idToken = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!idToken) return res.status(401).json({ error: 'Please sign in first.' });

    // Confirm the token is real and find out who is buying.
    const lookup = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!lookup.ok) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });

    const info = await lookup.json();
    const user = info.users?.[0];
    if (!user) return res.status(401).json({ error: 'Your session expired. Please sign in again.' });

    const email = user.email;
    const uid = user.localId;

    // Reuse the Stripe customer so a person does not accumulate duplicates.
    const existing = await stripe.customers.list({ email, limit: 1 });
    const customer = existing.data.length
      ? existing.data[0]
      : await stripe.customers.create({ email, metadata: { uid } });

    if (kind === 'topup') {
      const pack = TOPUP_PRICES[id];
      if (!pack) return res.status(400).json({ error: 'Unknown credit pack.' });
      const total = pack.credits + pack.bonus;

      const session = await stripe.checkout.sessions.create({
        customer: customer.id,
        mode: 'payment',
        line_items: [{
          price_data: {
            currency: 'cad',
            product_data: {
              name: `${total.toLocaleString()} LinkedAI credits`,
              description: pack.bonus
                ? `${pack.credits.toLocaleString()} credits plus ${pack.bonus.toLocaleString()} bonus. Credits never expire.`
                : 'Credits never expire.',
            },
            unit_amount: pack.amount,
          },
          quantity: 1,
        }],
        success_url: `${site}/pricing.html?purchase=success`,
        cancel_url: `${site}/pricing.html?purchase=cancelled`,
        client_reference_id: uid,
        metadata: { uid, email, kind: 'topup', credits: String(total) },
      });

      return res.json({ url: session.url });
    }

    const plan = PLAN_PRICES[id];
    if (!plan) return res.status(400).json({ error: 'Unknown plan.' });

    const amount = billing === 'year' ? plan.year : plan.month;
    const planMeta = { uid, plan: id, interval: billing, credits: String(plan.credits) };

    const session = await stripe.checkout.sessions.create({
      customer: customer.id,
      mode: 'subscription',
      line_items: [{
        price_data: {
          currency: 'cad',
          product_data: {
            name: billing === 'year' ? `${plan.name} (yearly)` : plan.name,
            description: billing === 'year'
              ? `${plan.credits.toLocaleString()} credits every month, billed once a year.`
              : `${plan.credits.toLocaleString()} credits every month.`,
          },
          unit_amount: amount,
          recurring: { interval: billing },
        },
        quantity: 1,
      }],
      success_url: `${site}/pricing.html?upgrade=success`,
      cancel_url: `${site}/pricing.html?upgrade=cancelled`,
      client_reference_id: uid,
      metadata: { ...planMeta, email, kind: 'subscription' },
      subscription_data: { metadata: planMeta },
    });

    res.json({ url: session.url });

  } catch (err) {
    console.error('checkout error:', err);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// ---- CREDITS ----
// Lets the extension pull the authoritative balance rather than trusting the
// copy it holds locally.
app.get('/credits', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '').trim();
    if (!idToken) return res.status(401).json({ error: 'Not signed in' });

    const lookup = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!lookup.ok) return res.status(401).json({ error: 'Session expired' });

    const info = await lookup.json();
    const uid = info.users?.[0]?.localId;
    if (!uid) return res.status(401).json({ error: 'Session expired' });

    const token = await getFirebaseAdminToken();
    // Grants any months a yearly subscriber has become due for.
    const doc = await applyMonthlyDrip(uid, token);
    if (!doc) return res.json({ balance: null });
    res.json({
      balance: parseInt(doc.fields?.credits?.integerValue || '0', 10) || 0,
      plan: doc.fields?.plan?.stringValue || 'free',
      interval: doc.fields?.planInterval?.stringValue || 'month',
    });
  } catch (err) {
    console.error('credits error:', err);
    res.status(500).json({ error: 'Could not read credits' });
  }
});

// ---- CHECK PENDING UPGRADE (called by extension) ----
app.post('/check-upgrade', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email required' });

  try {
    const token = await getFirebaseAdminToken();

    const pendingRes = await fetch(`${FIRESTORE_URL}/pendingUpgrades/${encodeEmail(email)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (pendingRes.ok) {
      const pending = await pendingRes.json();
      const plan = pending.fields?.plan?.stringValue;
      if (plan) {
        await upgradeUserToPro(email, plan);
        await fetch(`${FIRESTORE_URL}/pendingUpgrades/${encodeEmail(email)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        return res.json({ upgraded: true, plan });
      }
    }

    res.json({ upgraded: false });
  } catch (err) {
    console.error('Check upgrade error:', err);
    res.status(500).json({ error: 'Internal error' });
  }
});

// ---- HEALTH CHECK ----
app.get('/', (req, res) =>
  res.json({
    status: 'LinkedAI backend running',
    ai: ANTHROPIC_API_KEY ? 'configured' : 'MISSING ANTHROPIC_API_KEY',
  })
);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`LinkedAI backend running on port ${PORT}`));
