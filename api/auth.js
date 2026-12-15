const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://platform.womensipalliance.com';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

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
    const password = String(body.password || '');
    const name = (body.name || '').trim();

    if (!email || !email.includes('@')) {
      return sendJson(res, 400, { error: 'Please enter a valid work email address.' });
    }
    if (!password || password.length < 6) {
      return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
    }

    if (action === 'signup') {
      const personName = (body.personName || '').trim();
      const companyName = (body.companyName || name || '').trim();
      const phone = (body.phone || '').trim();
      const countryCode = (body.countryCode || '').trim();
      const countryIso = (body.countryIso || '').trim().toUpperCase();
      const displayName = companyName || personName || email.split('@')[0];

      const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email,
          password,
          email_confirm: true,
          user_metadata: {
            full_name: personName || displayName,
            person_name: personName || displayName,
            company_name: displayName,
            phone,
            country_code: countryCode,
            country_iso: countryIso,
            account_type: 'advertiser',
          },
        }),
      });

      const createData = await createRes.json().catch(() => ({}));
      if (!createRes.ok) {
        const msg = createData.msg || createData.message || createData.error_description || 'Could not create account.';
        const isDuplicate =
          createRes.status === 422 ||
          /already|exists|registered/i.test(msg);
        return sendJson(
          res,
          isDuplicate ? 409 : createRes.status,
          { error: isDuplicate ? 'An account with this email already exists. Please sign in.' : msg }
        );
      }

      const user = createData.user || createData;
      return sendJson(res, 200, {
        success: true,
        user: {
          id: user.id,
          email: user.email || email,
          name: displayName,
        },
      });
    }

    if (action === 'login') {
      const loginRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email, password }),
      });

      const loginData = await loginRes.json().catch(() => ({}));
      if (!loginRes.ok || !loginData.user) {
        return sendJson(res, 401, {
          error: loginData.error_description || loginData.msg || 'Invalid email or password.',
        });
      }

      let finalName =
        loginData.user.user_metadata?.company_name ||
        loginData.user.user_metadata?.full_name ||
        email.split('@')[0];

      try {
        const profRes = await fetch(
          `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(loginData.user.id)}&select=full_name`,
          {
            headers: {
              apikey: SUPABASE_SERVICE_KEY,
              Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            },
          }
        );
        if (profRes.ok) {
          const profs = await profRes.json();
          if (Array.isArray(profs) && profs[0]?.full_name) {
            finalName = profs[0].full_name;
          }
        }
      } catch {}

      return sendJson(res, 200, {
        success: true,
        user: {
          id: loginData.user.id,
          email: loginData.user.email || email,
          name: finalName,
        },
        access_token: loginData.access_token || '',
      });
    }

    return sendJson(res, 400, { error: 'Invalid auth action.' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Authentication service error.' });
  }
};
