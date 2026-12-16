export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health check URL
    if (request.method === "GET") {
      return new Response("Telegram Bot Active & Running!", { status: 200 });
    }

    // Telegram Incoming Webhook
    if (request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleTelegramUpdate(update, env));
        return new Response("OK", { status: 200 });
      } catch (err) {
        return new Response("Bad Request", { status: 400 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },
};

// ===================== MAIN HANDLER =====================
async function handleTelegramUpdate(update, env) {
  try {
    const msg = update?.message || update?.edited_message;
    if (!msg || !msg.text) return;

    const fromId = String(msg.from?.id);
    const chatId = msg.chat?.id;
    const msgId = String(msg.message_id);
    const text = msg.text.trim();

    // 🔒 Security Check 1: Sirf tumhara Telegram Account chalega
    const allowedId = String(env.ALLOWED_USER_ID || "").trim();
    if (allowedId && fromId !== allowedId) {
      await sendTelegram(chatId, "⛔ <b>Access Denied:</b> Yeh private bot hai.", env);
      return;
    }

    // 🔒 Security Check 2: Duplicate messages ignore karo
    const seen = await env.DB.prepare("SELECT msg_id FROM processed_messages WHERE msg_id = ?")
      .bind(msgId)
      .first();
    if (seen) return;

    await env.DB.prepare("INSERT INTO processed_messages (msg_id, created_at) VALUES (?, ?)")
      .bind(msgId, Date.now())
      .run();

    // Purane logs delete (24h+)
    await env.DB.prepare("DELETE FROM processed_messages WHERE created_at < ?")
      .bind(Date.now() - 86400000)
      .run();

    // Instant Dashboard shortcuts (Zero AI delay)
    if (/^(\/start|hi|hello|menu|status|dashboard|report)$/i.test(text)) {
      const dash = await buildDashboard(env);
      await sendTelegram(chatId, dash, env);
      return;
    }

    // AI Brain (Gemini) se Hinglish intent samjho
    const intent = await parseIntentWithGemini(text, env);
    await executeIntent(intent, chatId, env);
  } catch (err) {
    console.error("Handler Error:", err);
  }
}

// ===================== GEMINI AI BRAIN =====================
async function parseIntentWithGemini(userMessage, env) {
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;

  const systemPrompt = `You are an AI assistant for a personal ID & Guarantee Manager Telegram bot.
Understand Hinglish/Hindi/English natural messages and return ONLY raw valid JSON (no markdown wrapping) with one of these actions:

1. "ADD_ID": User wants to save a new account.
   Fields: { "action": "ADD_ID", "username": string, "password": string, "supplier": string (default "Self"), "guarantee_days": number (default 0), "notes": string (optional) }

2. "UPDATE_STATUS": User marks an ID verified or unverified.
   Fields: { "action": "UPDATE_STATUS", "id": number|null, "username": string|null, "status": "verified"|"unverified" }

3. "SHARE_ID": User gave/shared an ID to a friend/client.
   Fields: { "action": "SHARE_ID", "id": number|null, "username": string|null, "friend_name": string }

4. "LIST_IDS": User wants to view IDs (all, verified, unverified, shared, expiring, expired, or by supplier name).
   Fields: { "action": "LIST_IDS", "filter": "all"|"verified"|"unverified"|"shared"|"expiring"|"expired", "supplier": string|null }

5. "SUPPLIER_STATS": User asks for stats/count of a specific supplier or overall.
   Fields: { "action": "SUPPLIER_STATS", "supplier": string|null }

6. "GET_ID": User asks for details/password of one specific ID by number or username.
   Fields: { "action": "GET_ID", "id": number|null, "username": string|null }

7. "DELETE_ID": User wants to delete an ID.
   Fields: { "action": "DELETE_ID", "id": number }

8. "DASHBOARD": User asks for report/dashboard/status.
   Fields: { "action": "DASHBOARD" }

9. "CHAT": Unclear or chit-chat.
   Fields: { "action": "CHAT", "reply": "Short helpful Hinglish reply" }

Rules:
- Extract guarantee numbers properly ("10 din" -> 10, "1 week" -> 7).
- Return ONLY JSON.`;

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nUser message: "${userMessage}"` }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.1 },
      }),
    });

    if (!res.ok) {
      return { action: "CHAT", reply: "⚠️ AI connect nahi ho paya. 'Hi' likh kar dashboard dekhein." };
    }

    const data = await res.json();
    let raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    raw = raw.replace(/```json|```/gi, "").trim();
    return JSON.parse(raw);
  } catch {
    return { action: "CHAT", reply: "Samajh nahi aaya bhai. Example: 'Rahul ne ID di user1 pass123 10 din guarantee'" };
  }
}

// ===================== ACTION EXECUTOR =====================
async function executeIntent(intent, chatId, env) {
  const now = Date.now();

  switch (intent.action) {
    case "ADD_ID": {
      if (!intent.username || !intent.password) {
        return sendTelegram(chatId, "❌ Username aur Password dono batao.\n<i>Example: Rahul ne ID di user123 pass456 10 din guarantee</i>", env);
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
        `✅ <b>ID #${newId} Save Ho Gayi!</b>`,
        `👤 <b>Supplier:</b> ${escapeHtml(supplier)}`,
        `🔐 <b>User:</b> <code>${escapeHtml(intent.username.trim())}</code> <i>(Tap to copy)</i>`,
        `🔑 <b>Pass:</b> <code>${escapeHtml(intent.password)}</code> <i>(Tap to copy)</i>`,
        `📌 <b>Status:</b> ✅ Verified`,
        `🕒 <b>Start:</b> ${formatIST(now)}`,
        days > 0
          ? `⏳ <b>Guarantee End:</b> ${formatIST(endAt)} <i>(${days} din)</i>`
          : `⏳ <b>Guarantee:</b> Koi guarantee nahi`,
      ].join("\n");

      return sendTelegram(chatId, msg, env);
    }

    case "UPDATE_STATUS": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID database mein nahi mili.", env);

      const newStatus = intent.status === "unverified" ? "unverified" : "verified";
      await env.DB.prepare("UPDATE accounts SET status = ? WHERE id = ?").bind(newStatus, row.id).run();

      let msg =
        newStatus === "unverified"
          ? `⚠️ <b>ID #${row.id}</b> (<code>${escapeHtml(row.username)}</code>) ko <b>Unverified</b> mark kar diya!`
          : `✅ <b>ID #${row.id}</b> (<code>${escapeHtml(row.username)}</code>) wapas <b>Verified</b> ho gayi!`;

      if (newStatus === "unverified" && row.guarantee_end_at) {
        if (row.guarantee_end_at > now) {
          msg += `\n\n💡 <b>Guarantee Alert:</b> Yeh ID <b>${escapeHtml(row.supplier)}</b> ne di thi aur iski guarantee abhi <b>${timeLeft(row.guarantee_end_at, now)}</b> baaki hai (${formatIST(row.guarantee_end_at)} tak). Replacement maang sakte ho!`;
        } else {
          msg += `\n\n🔴 Is ID ki <b>${escapeHtml(row.supplier)}</b> se guarantee expire ho chuki hai.`;
        }
      }

      return sendTelegram(chatId, msg, env);
    }

    case "SHARE_ID": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili.", env);

      const friend = (intent.friend_name || "Friend").trim();
      await env.DB.prepare("UPDATE accounts SET shared_with = ?, shared_at = ? WHERE id = ?")
        .bind(friend, now, row.id)
        .run();

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);

      const notify = `🤝 <b>Record Updated!</b>\nID #${row.id} ab <b>${escapeHtml(friend)}</b> ko shared mark ho gayi (${formatIST(now)}).\n\n👇 Niche wale box par tap karo (copy ho jayega) aur seedha WhatsApp par paste kar do:`;
      await sendTelegram(chatId, notify, env);

      // WhatsApp Forward ready block (Single tap copy):
      const copyBox = `<code>Username: ${escapeHtml(row.username)}\nPassword: ${escapeHtml(plainPass)}</code>`;
      return sendTelegram(chatId, copyBox, env);
    }

    case "GET_ID": {
      const row = await findAccount(intent.id, intent.username, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili.", env);

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const icon = row.status === "verified" ? "✅ Verified" : "❌ Unverified";
      const gText = row.guarantee_end_at
        ? row.guarantee_end_at > now
          ? `🛡️ Active (${timeLeft(row.guarantee_end_at, now)} baaki)`
          : `🔴 Expired (${formatIST(row.guarantee_end_at)})`
        : "No Guarantee";

      const details = [
        `📋 <b>ID #${row.id} Details</b>`,
        `👤 Supplier: <b>${escapeHtml(row.supplier)}</b>`,
        `📌 Status: ${icon}`,
        `⏳ Guarantee: ${gText}`,
        row.shared_with ? `🤝 Shared With: <b>${escapeHtml(row.shared_with)}</b> (${formatIST(row.shared_at)})` : `🤝 Shared: Nahi`,
        `\n👇 <i>Tap on user/pass to copy:</i>`,
        `User: <code>${escapeHtml(row.username)}</code>`,
        `Pass: <code>${escapeHtml(plainPass)}</code>`,
      ].join("\n");

      return sendTelegram(chatId, details, env);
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
        params.push(now, now + 48 * 3600000);
      } else if (intent.filter === "expired") {
        query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at <= ?";
        params.push(now);
      }

      query += " ORDER BY id DESC LIMIT 20";
      const { results } = await env.DB.prepare(query).bind(...params).all();

      if (!results.length) {
        return sendTelegram(chatId, "📭 Is filter mein koi ID nahi mili.", env);
      }

      const lines = [`📋 <b>IDs List (${escapeHtml(intent.supplier || intent.filter || "All")}) — ${results.length} mili:</b>\n`];
      for (const r of results) {
        const pass = await decryptText(r.password_enc, env.ENCRYPTION_KEY);
        const icon = r.status === "verified" ? "✅" : "❌";
        const gInfo = r.guarantee_end_at
          ? r.guarantee_end_at > now
            ? `⏳ ${timeLeft(r.guarantee_end_at, now)}`
            : `🔴 Exp.`
          : "No G.";
        const shareInfo = r.shared_with ? ` | 🤝 ${escapeHtml(r.shared_with)}` : "";

        lines.push(`<b>#${r.id}</b> ${icon} <code>${escapeHtml(r.username)}</code> / <code>${escapeHtml(pass)}</code>\n   👤 ${escapeHtml(r.supplier)} | ${gInfo}${shareInfo}`);
      }

      return sendTelegram(chatId, lines.join("\n\n"), env);
    }

    case "SUPPLIER_STATS": {
      if (intent.supplier) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE LOWER(supplier) LIKE ?")
          .bind(`%${intent.supplier.toLowerCase()}%`)
          .all();

        if (!results.length) return sendTelegram(chatId, `📭 <b>${escapeHtml(intent.supplier)}</b> ki koi ID nahi mili.`, env);

        const total = results.length;
        const ver = results.filter((r) => r.status === "verified").length;
        const unv = total - ver;
        const activeG = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at > now).length;
        const expG = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at <= now).length;
        const shared = results.filter((r) => r.shared_with).length;

        const msg = [
          `📊 <b>${escapeHtml(results[0].supplier)} ka Poora Hisaab:</b>`,
          `📦 Total IDs: <b>${total}</b>`,
          `✅ Verified: <b>${ver}</b>`,
          `❌ Unverified: <b>${unv}</b>`,
          `🤝 Shared: <b>${shared}</b>`,
          `🛡️ Guarantee Active: <b>${activeG}</b>`,
          `🔴 Guarantee Expired: <b>${expG}</b>`,
          `\n<i>List dekhne ke liye likho: "${escapeHtml(results[0].supplier)} list"</i>`,
        ].join("\n");

        return sendTelegram(chatId, msg, env);
      } else {
        const { results } = await env.DB.prepare(
          `SELECT supplier,
            COUNT(*) as total,
            SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) as verified,
            SUM(CASE WHEN status = 'unverified' THEN 1 ELSE 0 END) as unverified
           FROM accounts GROUP BY LOWER(supplier) ORDER BY total DESC`
        ).all();

        if (!results.length) return sendTelegram(chatId, "📭 Abhi database khali hai.", env);

        const lines = ["📊 <b>Sabhi Suppliers ka Record:</b>\n"];
        for (const s of results) {
          lines.push(`👤 <b>${escapeHtml(s.supplier)}</b> — Total: <b>${s.total}</b> (✅ ${s.verified} | ❌ ${s.unverified})`);
        }
        return sendTelegram(chatId, lines.join("\n"), env);
      }
    }

    case "DELETE_ID": {
      if (!intent.id) return sendTelegram(chatId, "❌ Delete karne ke liye ID number batao (jaise: 'ID 5 delete karo').", env);
      await env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(intent.id).run();
      return sendTelegram(chatId, `🗑️ <b>ID #${intent.id}</b> delete ho gayi.`, env);
    }

    case "DASHBOARD": {
      const dash = await buildDashboard(env);
      return sendTelegram(chatId, dash, env);
    }

    default:
      return sendTelegram(chatId, intent.reply || "👋 <b>Hi!</b> Mujhe normal Hinglish mein bolo kya karna hai (jaise: 'Rahul ne ID di user pass 7 din guarantee').", env);
  }
}

// ===================== DASHBOARD =====================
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
    `📋 <b>ID Manager Dashboard</b>`,
    `🕒 ${formatIST(now)}`,
    `────────────────────`,
    `📦 Total IDs: <b>${total}</b>`,
    `✅ Verified: <b>${ver}</b>`,
    `❌ Unverified: <b>${unv}</b>`,
    `🤝 Shared: <b>${shared}</b>`,
  ].join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Guarantee Expiring Soon (48h):</b>`;
    for (const r of expiring.slice(0, 5)) {
      msg += `\n⚠️ <b>#${r.id}</b> (${escapeHtml(r.supplier)}) — <b>${timeLeft(r.guarantee_end_at, now)}</b> baaki`;
    }
  }

  msg += `\n\n💬 <b>Try Commands:</b>\n• <i>Rahul ne ID di user1 pass123 10 din guarantee</i>\n• <i>Verified IDs dikhao</i>\n• <i>ID 1 unverified ho gayi</i>\n• <i>ID 1 Aman ko de di</i>\n• <i>Rahul ka hisaab dikhao</i>`;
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

async function sendTelegram(chatId, htmlText, env) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlText,
      parse_mode: "HTML",
    }),
  });
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// AES-256-GCM Encryption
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
