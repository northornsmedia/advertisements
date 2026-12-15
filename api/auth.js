const crypto = require('crypto');
const nodemailer = require('nodemailer');

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://platform.womensipalliance.com';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BREVO_SMTP_USER = process.env.BREVO_SMTP_USER || 'c4477e001@smtp-brevo.com';
const BREVO_SMTP_PASS = process.env.BREVO_SMTP_KEY;
const FROM_EMAIL = process.env.ADVERTISER_FROM_EMAIL || 'advertisements@womensipalliance.com';

function sendJson(res, statusCode, payload) {
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  const buffers = [];
  for await (const chunk of req) {
    buffers.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(buffers).toString() || '{}');
  } catch {
    return {};
  }
}

function getSecret() {
  return SUPABASE_SERVICE_KEY || 'wipa-ads-fallback-secret';
}

function signToken(payloadObj) {
  const data = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

async function findAdvertiserByEmail(email) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/advertiser_accounts?email=eq.${encodeURIComponent(email)}&select=id,email,person_name,company_name,position,phone,country_code,country_iso,password_hash,credits,account_verified,verification_status,verification_country,website_url,registration_number,verification_doc_url,verification_doc_name,verification_submitted_at,created_at`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Database error (${res.status}): ${errText}`);
  }
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

function buildOtpEmailHtml(otp, recipientName) {
  const greeting = recipientName ? `Hi ${recipientName},` : 'Hello,';
  return `
  <!DOCTYPE html>
  <html>
  <body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px;">
      <tr>
        <td align="center">
          <table width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,0.06);">
            <tr>
              <td style="background:#1c1d21;padding:24px 28px;text-align:left;">
                <span style="display:inline-block;color:#ffffff;font-size:16px;font-weight:700;letter-spacing:-0.02em;">WIPA Ads</span>
                <span style="display:inline-block;color:#a1a1aa;font-size:12px;margin-left:8px;">Advertiser Portal</span>
              </td>
            </tr>
            <tr>
              <td style="padding:32px 28px;">
                <p style="margin:0 0 12px;font-size:15px;color:#18181b;font-weight:600;">${greeting}</p>
                <p style="margin:0 0 24px;font-size:14px;line-height:1.55;color:#52525b;">
                  Use the verification code below to verify your email address and complete your WIPA Ads advertiser registration.
                </p>
                <div style="background:#f4f4f5;border:1px solid #e4e4e7;border-radius:14px;padding:18px;text-align:center;margin-bottom:24px;">
                  <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#71717a;margin-bottom:6px;">Verification Code</div>
                  <div style="font-size:32px;font-weight:800;letter-spacing:0.22em;color:#18181b;font-family:'SF Mono',Menlo,Consolas,monospace;">${otp}</div>
                </div>
                <p style="margin:0;font-size:12.5px;line-height:1.5;color:#71717a;">
                  This code expires in <strong>10 minutes</strong>. If you did not request this, you can safely ignore this email.
                </p>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;border-top:1px solid #f4f4f5;background:#fafafa;font-size:11.5px;color:#a1a1aa;text-align:center;">
                &copy; 2026 WIPA Ads &bull; Women's IP Alliance
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
  </html>
  `;
}

async function sendOtpEmail(toEmail, otp, recipientName) {
  if (!BREVO_SMTP_PASS) {
    throw new Error('Email service not configured: BREVO_SMTP_KEY is required');
  }
  const transporter = nodemailer.createTransport({
    host: 'smtp-relay.brevo.com',
    port: 587,
    secure: false,
    auth: {
      user: BREVO_SMTP_USER,
      pass: BREVO_SMTP_PASS,
    },
  });

  await transporter.sendMail({
    from: `"WIPA Ads" <${FROM_EMAIL}>`,
    to: toEmail,
    subject: `${otp} is your WIPA Ads verification code`,
    text: `Your WIPA Ads verification code is ${otp}. It expires in 10 minutes.`,
    html: buildOtpEmailHtml(otp, recipientName),
  });
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey');

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  if (!SUPABASE_SERVICE_KEY) {
    return sendJson(res, 500, { error: 'Server configuration error: SUPABASE_SERVICE_ROLE_KEY is required' });
  }

  try {
    const body = await readJsonBody(req);
    const action = (body.action || '').trim().toLowerCase();
    const email = (body.email || '').trim().toLowerCase();

    if (!email || !email.includes('@')) {
      return sendJson(res, 400, { error: 'Please enter a valid work email address.' });
    }

    // 1. Check if advertiser email exists
    if (action === 'check-email') {
      const existing = await findAdvertiserByEmail(email);
      return sendJson(res, 200, { exists: Boolean(existing) });
    }

    // 2. Check DB & send 6-digit OTP via Brevo SMTP
    if (action === 'send-otp') {
      const existing = await findAdvertiserByEmail(email);
      if (existing) {
        return sendJson(res, 409, {
          exists: true,
          error: 'An advertiser account already exists with this email. Would you like to log in?',
        });
      }

      const otp = String(crypto.randomInt(100000, 999999));
      const otpHash = crypto.createHmac('sha256', getSecret()).update(`${email}:${otp}`).digest('hex');
      const otpToken = signToken({
        email,
        otpHash,
        exp: Date.now() + 10 * 60 * 1000,
      });

      const recipientName = (body.personName || '').trim();
      await sendOtpEmail(email, otp, recipientName);

      return sendJson(res, 200, {
        success: true,
        otpToken,
        message: 'Verification code sent to your email.',
      });
    }

    // 3. Verify 6-digit OTP
    if (action === 'verify-otp') {
      const otp = String(body.otp || '').trim();
      const parsed = verifyToken(body.otpToken);
      if (!parsed || parsed.email !== email) {
        return sendJson(res, 400, { error: 'Verification code expired. Please resend a new code.' });
      }
      const expectedHash = crypto.createHmac('sha256', getSecret()).update(`${email}:${otp}`).digest('hex');
      if (expectedHash !== parsed.otpHash) {
        return sendJson(res, 400, { error: 'Invalid verification code. Please check and try again.' });
      }

      const verifiedToken = signToken({
        email,
        verified: true,
        exp: Date.now() + 30 * 60 * 1000,
      });
      return sendJson(res, 200, { success: true, verifiedToken });
    }

    // 4. Create isolated advertiser account in public.advertiser_accounts
    if (action === 'signup') {
      const password = String(body.password || '');
      if (!password || password.length < 6) {
        return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
      }

      const verified = verifyToken(body.verifiedToken);
      if (!verified || !verified.verified || verified.email !== email) {
        return sendJson(res, 400, { error: 'Please verify your email with the OTP code first.' });
      }

      const existing = await findAdvertiserByEmail(email);
      if (existing) {
        return sendJson(res, 409, {
          exists: true,
          error: 'An advertiser account already exists with this email. Please log in.',
        });
      }

      const personName = (body.personName || '').trim();
      const companyName = (body.companyName || body.name || '').trim();
      const phone = (body.phone || '').trim();
      const countryCode = (body.countryCode || '').trim();
      const countryIso = (body.countryIso || '').trim().toUpperCase();
      const displayCompany = companyName || personName || email.split('@')[0];
      const displayPerson = personName || displayCompany;

      const insertRes = await fetch(`${SUPABASE_URL}/rest/v1/advertiser_accounts`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify([{
          email,
          person_name: displayPerson,
          company_name: displayCompany,
          phone,
          country_code: countryCode,
          country_iso: countryIso,
          password_hash: hashPassword(password),
          email_verified: true,
        }]),
      });

      const createdRows = await insertRes.json().catch(() => []);
      if (!insertRes.ok || !Array.isArray(createdRows) || createdRows.length === 0) {
        return sendJson(res, insertRes.status || 500, {
          error: createdRows?.message || 'Could not create advertiser account.',
        });
      }

      const created = createdRows[0];
      return sendJson(res, 200, {
        success: true,
        user: {
          id: created.id,
          email: created.email,
          name: created.company_name,
          personName: created.person_name,
        },
      });
    }

    // 5. Login against isolated public.advertiser_accounts
    if (action === 'login') {
      const password = String(body.password || '');
      if (!password) {
        return sendJson(res, 400, { error: 'Please enter your password.' });
      }

      const account = await findAdvertiserByEmail(email);
      if (!account || !verifyPassword(password, account.password_hash)) {
        return sendJson(res, 401, { error: 'Invalid email or password.' });
      }

      return sendJson(res, 200, {
        success: true,
        user: {
          id: account.id,
          email: account.email,
          name: account.company_name || account.person_name || email.split('@')[0],
          personName: account.person_name,
          accountVerified: Boolean(account.account_verified),
          verificationStatus: account.verification_status || 'unverified',
        },
      });
    }

    // 6. Fetch advertiser profile & verification status
    if (action === 'get-profile') {
      const account = await findAdvertiserByEmail(email);
      if (!account) {
        return sendJson(res, 404, { error: 'Advertiser account not found.' });
      }
      return sendJson(res, 200, {
        success: true,
        profile: {
          id: account.id,
          email: account.email,
          personName: account.person_name,
          companyName: account.company_name,
          position: account.position || '',
          phone: account.phone || '',
          countryCode: account.country_code || '',
          countryIso: account.country_iso || '',
          accountVerified: Boolean(account.account_verified),
          verificationStatus: account.verification_status || 'unverified',
          balance: Number(account.credits || 0),
          verificationCountry: account.verification_country || '',
          websiteUrl: account.website_url || '',
          registrationNumber: account.registration_number || '',
          verificationDocName: account.verification_doc_name || '',
          verificationSubmittedAt: account.verification_submitted_at || null,
          createdAt: account.created_at,
        },
      });
    }

    // 7. Update advertiser profile
    if (action === 'update-profile') {
      const personName = (body.personName || '').trim();
      const companyName = (body.companyName || '').trim();
      const phone = (body.phone || '').trim();

      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/advertiser_accounts?email=eq.${encodeURIComponent(email)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            ...(personName ? { person_name: personName } : {}),
            ...(companyName ? { company_name: companyName } : {}),
            ...(phone ? { phone } : {}),
            updated_at: new Date().toISOString(),
          }),
        }
      );

      const updated = await patchRes.json().catch(() => []);
      if (!patchRes.ok || !Array.isArray(updated) || updated.length === 0) {
        return sendJson(res, patchRes.status || 500, { error: 'Could not update profile.' });
      }
      return sendJson(res, 200, { success: true, profile: updated[0] });
    }

    // 8. Submit advertiser account verification
    if (action === 'submit-verification') {
      const personName = (body.personName || '').trim();
      const position = (body.position || '').trim();
      const companyName = (body.companyName || '').trim();
      const verificationCountry = (body.country || '').trim();
      const websiteUrl = (body.websiteUrl || '').trim();
      const registrationNumber = (body.registrationNumber || '').trim();
      const docUrl = typeof body.attachmentDataUrl === 'string' ? body.attachmentDataUrl.trim() : '';
      const docName = (body.attachmentName || '').trim();

      if (!personName || !position || !companyName || !verificationCountry) {
        return sendJson(res, 400, { error: 'Please fill in country, your name, position, and company name.' });
      }
      if (!docUrl && !registrationNumber) {
        return sendJson(res, 400, { error: 'Please upload a company proof document or enter your business registration number.' });
      }

      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/advertiser_accounts?email=eq.${encodeURIComponent(email)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            person_name: personName,
            position,
            company_name: companyName,
            verification_country: verificationCountry,
            website_url: websiteUrl,
            registration_number: registrationNumber,
            ...(docUrl ? { verification_doc_url: docUrl, verification_doc_name: docName || 'Company Proof' } : {}),
            account_verified: false,
            verification_status: 'pending',
            verification_submitted_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }),
        }
      );

      const updated = await patchRes.json().catch(() => []);
      if (!patchRes.ok || !Array.isArray(updated) || updated.length === 0) {
        return sendJson(res, patchRes.status || 500, { error: 'Could not submit verification.' });
      }
      return sendJson(res, 200, {
        success: true,
        verificationStatus: updated[0].verification_status || 'pending',
        accountVerified: Boolean(updated[0].account_verified),
      });
    }

    // 9. Add USD funds to advertiser account balance
    if (action === 'add-funds') {
      const amountUsd = Number(body.amountUsd || 0);
      if (!Number.isFinite(amountUsd) || amountUsd < 10 || amountUsd > 100000) {
        return sendJson(res, 400, { error: 'Please enter an amount between $10 and $100,000.' });
      }

      const account = await findAdvertiserByEmail(email);
      if (!account) {
        return sendJson(res, 404, { error: 'Advertiser account not found.' });
      }

      const nextBalance = Math.round((Number(account.credits || 0) + amountUsd) * 100) / 100;
      const patchRes = await fetch(
        `${SUPABASE_URL}/rest/v1/advertiser_accounts?email=eq.${encodeURIComponent(email)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            credits: Math.round(nextBalance),
            updated_at: new Date().toISOString(),
          }),
        }
      );

      const updated = await patchRes.json().catch(() => []);
      if (!patchRes.ok || !Array.isArray(updated) || updated.length === 0) {
        return sendJson(res, patchRes.status || 500, { error: 'Could not add funds.' });
      }

      return sendJson(res, 200, {
        success: true,
        balance: Number(updated[0].credits || nextBalance),
      });
    }

    return sendJson(res, 400, { error: 'Invalid auth action.' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Authentication service error.' });
  }
};
