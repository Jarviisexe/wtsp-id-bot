export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health check
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Bot Active", { status: 200 });
    }

    // 1. Meta Webhook Verification (GET /webhook)
    if (request.method === "GET" && url.pathname === "/webhook") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (mode === "subscribe" && token === env.VERIFY_TOKEN) {
        return new Response(challenge, { status: 200 });
      }
      return new Response("Forbidden", { status: 403 });
    }

    // 2. Incoming WhatsApp Messages (POST /webhook)
    if (request.method === "POST" && url.pathname === "/webhook") {
      const rawBody = await request.text();

      // Security Layer 1: Meta HMAC-SHA256 Signature Check
      const signature = request.headers.get("x-hub-signature-256");
      const isValid = await verifyMetaSignature(rawBody, signature, env.META_APP_SECRET);
      if (!isValid) {
        return new Response("Invalid Signature", { status: 403 });
      }

      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      // Meta ko turant 200 OK bhejo aur processing background mein karo
      ctx.waitUntil(handleWebhook(body, env));
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },
};

// ===================== MAIN HANDLER =====================
async function handleWebhook(body, env) {
  try {
    const msg = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg || msg.type !== "text") return;

    const from = msg.from; // e.g., 919876543210
    const msgId = msg.id;
    const text = (msg.text?.body || "").trim();

    // Security Layer 2: Sirf tumhara WhatsApp number allowed hai
    const allowedNumbers = (env.ALLOWED_PHONE || "").split(",").map((n) => n.trim());
    if (!allowedNumbers.includes(from)) {
      return; // Anjaan number ko silent ignore
    }

    // Duplicate Webhook Retry Rokna
    const seen = await env.DB.prepare("SELECT msg_id FROM processed_messages WHERE msg_id = ?")
      .bind(msgId)
      .first();
    if (seen) return;

    await env.DB.prepare("INSERT INTO processed_messages (msg_id, created_at) VALUES (?, ?)")
      .bind(msgId, Date.now())
      .run();

    // Purane processed IDs clean karo (24h+)
    await env.DB.prepare("DELETE FROM processed_messages WHERE created_at < ?")
      .bind(Date.now() - 86400000)
      .run();

    // Instant Dashboard shortcut (Zero AI delay for Hi/Menu)
    if (/^(hi|hello|hey|menu|start|status|report)$/i.test(text)) {
      const dash = await buildDashboard(env);
      await sendWhatsApp(from, dash, env);
      return;
    }

    // AI Brain (Gemini) se Hinglish intent samjho
    const intent = await parseIntentWithGemini(text, env);
    await executeIntent(intent, from, env);
  } catch (err) {
    console.error("Bot Error:", err);
  }
}

// ===================== GEMINI AI BRAIN =====================
async function parseIntentWithGemini(userMessage, env) {
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;

  const systemPrompt = `You are an AI assistant for a personal WhatsApp ID & Guarantee Manager bot.
Understand Hinglish/Hindi/English messages and return ONLY valid JSON with one of these actions:

1. "ADD_ID": User wants to save a new ID/account.
   Fields: { "action": "ADD_ID", "username": string, "password": string, "supplier": string (default "Self"), "guarantee_days": number (default 0), "notes": string (optional) }

2. "UPDATE_STATUS": User says an ID became unverified or verified.
   Fields: { "action": "UPDATE_STATUS", "id": number|null, "username": string|null, "status": "verified"|"unverified" }

3. "SHARE_ID": User gave/shared an ID to a friend/client.
   Fields: { "action": "SHARE_ID", "id": number|null, "username": string|null, "friend_name": string }

4. "LIST_IDS": User wants to view IDs (all, verified, unverified, shared, expiring, expired, or by supplier name).
   Fields: { "action": "LIST_IDS", "filter": "all"|"verified"|"unverified"|"shared"|"expiring"|"expired", "supplier": string|null }

5. "SUPPLIER_STATS": User asks how many IDs a specific person/supplier gave, or wants a supplier-wise summary.
   Fields: { "action": "SUPPLIER_STATS", "supplier": string|null }

6. "GET_ID": User asks for details or password of one specific ID by number or username.
   Fields: { "action": "GET_ID", "id": number|null, "username": string|null }

7. "DELETE_ID": User wants to delete an ID.
   Fields: { "action": "DELETE_ID", "id": number }

8. "DASHBOARD": User asks for summary/overview/morning report.
   Fields: { "action": "DASHBOARD" }

9. "CHAT": General question or unclear message.
   Fields: { "action": "CHAT", "reply": "Short helpful reply in Hinglish" }

Rules:
- Extract numbers properly (e.g. "10 din" -> 10, "1 hafta" -> 7, "1 mahina" -> 30).
- If user mentions "kiski guarantee khatam hone wali hai" -> use LIST_IDS with filter "expiring".
- Return ONLY raw JSON.`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nUser message: "${userMessage}"` }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
    }),
  });

  if (!res.ok) {
    return { action: "CHAT", reply: "⚠️ AI se connect nahi ho paya. Thodi der baad try karo ya 'Hi' likho." };
  }

  const data = await res.json();
  let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  raw = raw.replace(/```json|```/gi, "").trim();

  try {
    return JSON.parse(raw);
  } catch {
    return { action: "CHAT", reply: "Samajh nahi aaya bhai. Example: 'Rahul ne ID di hai user123 pass456 10 din guarantee'" };
  }
}

// ===================== ACTION EXECUTOR =====================
async function executeIntent(intent, to, env) {
  const now = Date.now();

  switch (intent.action) {
    case "ADD_ID": {
      if (!intent.username || !intent.password) {
        return sendWhatsApp(to, "❌ Username aur Password dono batao.\nExample: *Rahul ne ID di user123 pass456 10 din guarantee*", env);
      }

      const supplier = (intent.supplier || "Self").trim();
      const days = Number(intent.guarantee_days) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
      const encPass = await encryptText(intent.password, env.ENCRYPTION_KEY);

      const result = await env.DB.prepare(
        `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, notes)
         VALUES (?, ?, ?, 'verified', ?, ?, ?, ?)`
      )
        .bind(intent.username.trim(), encPass, supplier, days, now, endAt, intent.notes || null)
        .run();

      const newId = result.meta?.last_row_id;
      const msg = [
        `✅ *ID #${newId} Save Ho Gayi!*`,
        `👤 *Supplier:* ${supplier}`,
        `🔐 *User:* \`${intent.username.trim()}\``,
        `🔑 *Pass:* \`${intent.password}\` *(DB mein Encrypted)*`,
        `📌 *Status:* Verified`,
        `🕒 *Start:* ${formatIST(now)}`,
        days > 0
          ? `⏳ *Guarantee End:* ${formatIST(endAt)} _(${days} din)_`
          : `⏳ *Guarantee:* Koi guarantee nahi`,
      ].join("\n");

      return sendWhatsApp(to, msg, env);
    }

    case "UPDATE_STATUS": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendWhatsApp(to, "❌ Yeh ID database mein nahi mili.", env);

      const newStatus = intent.status === "unverified" ? "unverified" : "verified";
      await env.DB.prepare("UPDATE accounts SET status = ? WHERE id = ?").bind(newStatus, row.id).run();

      let msg =
        newStatus === "unverified"
          ? `⚠️ *ID #${row.id}* (\`${row.username}\`) ko *Unverified* mark kar diya!`
          : `✅ *ID #${row.id}* (\`${row.username}\`) wapas *Verified* mark ho gayi!`;

      // Smart Guarantee Check
      if (newStatus === "unverified" && row.guarantee_end_at) {
        if (row.guarantee_end_at > now) {
          msg += `\n\n💡 *Guarantee Alert:* Yeh ID *${row.supplier}* ne di thi aur iski guarantee abhi *${timeLeft(row.guarantee_end_at, now)}* baaki hai (${formatIST(row.guarantee_end_at)} tak). Replacement maang sakte ho!`;
        } else {
          msg += `\n\n🔴 Is ID ki *${row.supplier}* se guarantee expire ho chuki hai (${formatIST(row.guarantee_end_at)}).`;
        }
      }

      return sendWhatsApp(to, msg, env);
    }

    case "SHARE_ID": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendWhatsApp(to, "❌ Yeh ID nahi mili.", env);

      const friend = (intent.friend_name || "Friend").trim();
      await env.DB.prepare("UPDATE accounts SET shared_with = ?, shared_at = ? WHERE id = ?")
        .bind(friend, now, row.id)
        .run();

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);

      await sendWhatsApp(
        to,
        `🤝 *Record Updated!*\nID #${row.id} (\`${row.username}\`) ab *${friend}* ko shared mark ho gayi (${formatIST(now)}).\n\n👇 Niche wala message direct *${friend}* ko *Forward* kar do:`,
        env
      );

      // Alag clean message taaki bina copy-paste ke direct Forward ho sake!
      return sendWhatsApp(to, `Username: ${row.username}\nPassword: ${plainPass}`, env);
    }

    case "GET_ID": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendWhatsApp(to, "❌ Yeh ID nahi mili.", env);

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const statusIcon = row.status === "verified" ? "✅ Verified" : "❌ Unverified";
      const gText = row.guarantee_end_at
        ? row.guarantee_end_at > now
          ? `🛡️ Active (${timeLeft(row.guarantee_end_at, now)} baaki | End: ${formatIST(row.guarantee_end_at)})`
          : `🔴 Expired (${formatIST(row.guarantee_end_at)})`
        : "No Guarantee";

      const details = [
        `📋 *ID #${row.id} Details*`,
        `👤 Supplier: *${row.supplier}*`,
        `📌 Status: ${statusIcon}`,
        `⏳ Guarantee: ${gText}`,
        row.shared_with ? `🤝 Shared With: *${row.shared_with}* (${formatIST(row.shared_at)})` : `🤝 Shared: Nahi`,
      ].join("\n");

      await sendWhatsApp(to, details, env);
      return sendWhatsApp(to, `Username: ${row.username}\nPassword: ${plainPass}`, env);
    }

    case "LIST_IDS": {
      let query = "SELECT * FROM accounts WHERE 1=1";
      const params = [];

      if (intent.supplier) {
        query += " AND LOWER(supplier) LIKE ?";
        params.push(`%${intent.supplier.toLowerCase()}%`);
      }

      if (intent.filter === "verified") query += " AND status = 'verified'";
      else if (intent.filter === "unverified") query += " AND status = 'unverified'";
      else if (intent.filter === "shared") query += " AND shared_with IS NOT NULL";
      else if (intent.filter === "expiring") {
        query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at > ? AND guarantee_end_at <= ?";
        params.push(now, now + 48 * 3600000); // Agle 48 ghante mein expire hone wali
      } else if (intent.filter === "expired") {
        query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at <= ?";
        params.push(now);
      }

      query += " ORDER BY id DESC LIMIT 20";
      const { results } = await env.DB.prepare(query).bind(...params).all();

      if (!results.length) {
        return sendWhatsApp(to, "📭 Is filter mein koi ID nahi mili.", env);
      }

      const lines = [`📋 *IDs List (${intent.supplier || intent.filter || "All"}) — ${results.length} mili:*\n`];
      for (const r of results) {
        const pass = await decryptText(r.password_enc, env.ENCRYPTION_KEY);
        const icon = r.status === "verified" ? "✅" : "❌";
        const gInfo = r.guarantee_end_at
          ? r.guarantee_end_at > now
            ? `⏳ ${timeLeft(r.guarantee_end_at, now)}`
            : `🔴 Expired`
          : "No G.";
        const shareInfo = r.shared_with ? ` | 🤝 ${r.shared_with}` : "";

        lines.push(`*#${r.id}* ${icon} \`${r.username}\` / \`${pass}\`\n   👤 ${r.supplier} | ${gInfo}${shareInfo}`);
      }

      return sendWhatsApp(to, lines.join("\n\n").slice(0, 4000), env);
    }

    case "SUPPLIER_STATS": {
      if (intent.supplier) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE LOWER(supplier) LIKE ?")
          .bind(`%${intent.supplier.toLowerCase()}%`)
          .all();

        if (!results.length) return sendWhatsApp(to, `📭 *${intent.supplier}* ki koi ID nahi mili.`, env);

        const total = results.length;
        const ver = results.filter((r) => r.status === "verified").length;
        const unv = total - ver;
        const activeG = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at > now).length;
        const expG = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at <= now).length;
        const shared = results.filter((r) => r.shared_with).length;

        const msg = [
          `📊 *${results[0].supplier} ka Poora Hisaab:*`,
          `📦 Total IDs: *${total}*`,
          `✅ Verified: *${ver}*`,
          `❌ Unverified: *${unv}*`,
          `🤝 Shared: *${shared}*`,
          `🛡️ Guarantee Active: *${activeG}*`,
          `🔴 Guarantee Expired: *${expG}*`,
          `\n_List dekhne ke liye likho: "${results[0].supplier} ki list dikhao"_`,
        ].join("\n");

        return sendWhatsApp(to, msg, env);
      } else {
        const { results } = await env.DB.prepare(
          `SELECT supplier,
            COUNT(*) as total,
            SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) as verified,
            SUM(CASE WHEN status = 'unverified' THEN 1 ELSE 0 END) as unverified
           FROM accounts GROUP BY LOWER(supplier) ORDER BY total DESC`
        ).all();

        if (!results.length) return sendWhatsApp(to, "📭 Abhi database khali hai.", env);

        const lines = ["📊 *Sabhi Suppliers ka Record:*\n"];
        for (const s of results) {
          lines.push(`👤 *${s.supplier}* — Total: *${s.total}* (✅ ${s.verified} | ❌ ${s.unverified})`);
        }
        return sendWhatsApp(to, lines.join("\n"), env);
      }
    }

    case "DELETE_ID": {
      if (!intent.id) return sendWhatsApp(to, "❌ Delete karne ke liye ID number batao (jaise: 'ID 5 delete karo').", env);
      await env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(intent.id).run();
      return sendWhatsApp(to, `🗑️ *ID #${intent.id}* permanently delete ho gayi.`, env);
    }

    case "DASHBOARD": {
      const dash = await buildDashboard(env);
      return sendWhatsApp(to, dash, env);
    }

    default:
      return sendWhatsApp(
        to,
        intent.reply || "👋 *Hi!* Mujhe normal Hinglish mein batao kya karna hai (jaise: 'Rahul ne ID di user pass 7 din guarantee').",
        env
      );
  }
}

// ===================== DASHBOARD REPORT =====================
async function buildDashboard(env) {
  const now = Date.now();
  const next48h = now + 48 * 3600000;

  const { results } = await env.DB.prepare("SELECT * FROM accounts").all();
  const total = results.length;
  const ver = results.filter((r) => r.status === "verified").length;
  const unv = total - ver;
  const shared = results.filter((r) => r.shared_with).length;
  const expiring = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next48h);

  let msg = [
    `📋 *ID Manager Dashboard*`,
    `🕒 ${formatIST(now)}`,
    `───────────────`,
    `📦 Total IDs: *${total}*`,
    `✅ Verified: *${ver}*`,
    `❌ Unverified: *${unv}*`,
    `🤝 Shared: *${shared}*`,
  ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ *Guarantee Expiring Soon (48h):*`;
    for (const r of expiring.slice(0, 5)) {
      msg += `\n⚠️ *#${r.id}* (${r.supplier}) — *${timeLeft(r.guarantee_end_at, now)}* baaki`;
    }
  }

  msg += `\n\n💬 *Aise baat karo:*\n• _"Rahul ne ID di user1 pass123 10 din guarantee"_\n• _"Verified IDs dikhao"_\n• _"ID 2 unverified ho gayi"_\n• _"ID 2 Aman ko de di"_\n• _"Rahul ki kitni IDs hain?"_`;
  return msg;
}

// ===================== HELPERS & SECURITY =====================
async function findAccount(id, username, env) {
  if (id) {
    return env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first();
  }
  if (username) {
    return env.DB.prepare("SELECT * FROM accounts WHERE LOWER(username) = ? ORDER BY id DESC LIMIT 1")
      .bind(username.toLowerCase().trim())
      .first();
  }
  return null;
}

async function sendWhatsApp(to, bodyText, env) {
  const version = env.WA_API_VERSION || "v26.0";
  const url = `https://graph.facebook.com/${version}/${env.PHONE_NUMBER_ID}/messages`;

  await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "text",
      text: { body: bodyText },
    }),
  });
}

// Meta HMAC-SHA256 Webhook Verification (Constant-time)
async function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  if (!signatureHeader || !appSecret) return false;
  const expectedPrefix = "sha256=";
  if (!signatureHeader.startsWith(expectedPrefix)) return false;

  const receivedHex = signatureHeader.slice(expectedPrefix.length);
  const enc = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const computedHex = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  if (receivedHex.length !== computedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < receivedHex.length; i++) {
    diff |= receivedHex.charCodeAt(i) ^ computedHex.charCodeAt(i);
  }
  return diff === 0;
}

// AES-256-GCM Encryption for Passwords
async function getAesKey(secret) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptText(plainText, secret) {
  const key = await getAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plainText));
  const toB64 = (arr) => btoa(String.fromCharCode(...new Uint8Array(arr)));
  return `${toB64(iv)}:${toB64(cipher)}`;
}

async function decryptText(encryptedStr, secret) {
  try {
    const [ivB64, dataB64] = encryptedStr.split(":");
    const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const key = await getAesKey(secret);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(ivB64) }, key, fromB64(dataB64));
    return new TextDecoder().decode(plain);
  } catch {
    return "[Decrypt Error]";
  }
}

// India Time (IST) & Countdown Formatter
function formatIST(ms) {
  return new Date(ms).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function timeLeft(endMs, nowMs) {
  const diff = endMs - nowMs;
  if (diff <= 0) return "Expired";
  const hrs = Math.floor(diff / 3600000);
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return days > 0 ? `${days} din ${remHrs} ghante` : `${remHrs} ghante`;
}
