// RAM Cache (Warm requests par 0ms database latency!)
const seenRam = new Set();
let historyRam = null;
let ownerSaved = false;
let migrated = false;

export default {
  async fetch(request, env, ctx) {
    if (request.method === "GET") {
      return new Response("JarviisX Easy-Pro (Next-ID + Dual-Guarantee + Dual-AI) Live!", { status: 200 });
    }

    if (request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleUpdate(update, env));
        return new Response("OK", { status: 200 });
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runMorningAlert(env));
  },
};

// ===================== SAFE AUTO-MIGRATION (NO DATA LOSS!) =====================
async function ensureSchema(env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_enc TEXT NOT NULL,
      supplier TEXT DEFAULT 'Self', status TEXT DEFAULT 'verified', guarantee_days REAL DEFAULT 0,
      created_at INTEGER NOT NULL, guarantee_end_at INTEGER, shared_with TEXT, shared_at INTEGER, notes TEXT,
      email TEXT, phone TEXT, category TEXT DEFAULT 'supplier', supplier_guarantee_end_at INTEGER
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS processed_messages (msg_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS chat_history (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, person TEXT NOT NULL, delta REAL NOT NULL, note TEXT, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
  ]);

  await Promise.allSettled([
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN email TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN phone TEXT").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN category TEXT DEFAULT 'supplier'").run(),
    env.DB.prepare("ALTER TABLE accounts ADD COLUMN supplier_guarantee_end_at INTEGER").run(),
  ]);
}

// ===================== TURBO UPDATE ROUTER =====================
async function handleUpdate(update, env) {
  const bgTasks = [];
  try {
    if (!migrated) {
      await ensureSchema(env);
      migrated = true;
    }

    if (update?.callback_query) {
      await handleCallback(update.callback_query, env);
      return;
    }

    const msg = update?.message || update?.edited_message;
    if (!msg) return;

    const fromId = String(msg.from?.id || "");
    const chatId = msg.chat?.id;
    const dedupId = `m_${msg.message_id}`;

    // 🔒 Security Check
    const allowedId = String(env.ALLOWED_USER_ID || "").trim();
    if (allowedId && fromId !== allowedId) {
      await sendTelegram(chatId, "⛔ <b>Access Denied.</b>", env);
      return;
    }

    if (seenRam.has(dedupId)) return;
    seenRam.add(dedupId);
    if (seenRam.size > 500) seenRam.clear();

    if (!ownerSaved) {
      ownerSaved = true;
      bgTasks.push(env.DB.prepare("INSERT OR REPLACE INTO bot_meta (k, v) VALUES ('owner_chat_id', ?)").bind(String(chatId)).run());
    }
    bgTasks.push(
      env.DB.prepare("INSERT OR IGNORE INTO processed_messages (msg_id, created_at) VALUES (?, ?)").bind(dedupId, Date.now()).run(),
      env.DB.prepare("DELETE FROM processed_messages WHERE created_at < ?").bind(Date.now() - 86400000).run()
    );

    // 🎙️ Voice Check
    let text = (msg.text || msg.caption || "").trim();
    if (!text && (msg.voice || msg.audio)) {
      bgTasks.push(sendTyping(chatId, env));
      const transcript = await transcribeVoice(msg.voice?.file_id || msg.audio?.file_id, env);
      if (!transcript) {
        await sendTelegram(chatId, "⚠️ Voice samajh nahi aayi bhai.", env);
        await Promise.allSettled(bgTasks);
        return;
      }
      bgTasks.push(sendTelegram(chatId, `🎙️ <i>"${escapeHtml(transcript)}"</i>`, env));
      text = transcript;
    }

    if (!text) return;

    // 1. Instant Dashboard (/start, menu, status)
    if (/^(\/start|menu|dashboard|status|report)$/i.test(text)) {
      const { msg: dash, buttons } = await buildDashboard(env);
      await sendTelegram(chatId, dash, env, buttons);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 2. Clear Memory
    if (/^(clear memory|forget|reset chat)$/i.test(text)) {
      historyRam = [];
      await env.DB.prepare("DELETE FROM chat_history").run();
      await sendTelegram(chatId, "🧹 Chat memory saaf!", env);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 3. Instant 0.05s Local Shortcuts (4-Line + Next + Search + Quick Actions)
    const local = tryLocalRegex(text);
    if (local) {
      await executeIntent(local, chatId, env, text, bgTasks);
      await Promise.allSettled(bgTasks);
      return;
    }

    // 4. Parallel Typing + Dual-Brain AI
    bgTasks.push(sendTyping(chatId, env));
    const intent = await askTurboAIBrain(text, env);
    await executeIntent(intent, chatId, env, text, bgTasks);
    await Promise.allSettled(bgTasks);
  } catch (err) {
    if (String(err?.message || "").includes("no such")) {
      migrated = false;
      await ensureSchema(env);
    }
    console.error("Update Error:", err);
  }
}

// ===================== CLICKABLE BUTTONS HANDLER =====================
async function handleCallback(cb, env) {
  const fromId = String(cb.from?.id || "");
  const chatId = cb.message?.chat?.id;
  const allowedId = String(env.ALLOWED_USER_ID || "").trim();

  if (allowedId && fromId !== allowedId) {
    await answerCallback(cb.id, "Access Denied!", env);
    return;
  }

  const [cmd, arg] = (cb.data || "").split(":");
  const bgTasks = [answerCallback(cb.id, "⚡", env)];

  switch (cmd) {
    case "dash": {
      const { msg, buttons } = await buildDashboard(env);
      await sendTelegram(chatId, msg, env, buttons);
      break;
    }
    case "next":
      await executeIntent({ action: "GET_NEXT_ID" }, chatId, env, null, bgTasks);
      break;
    case "list":
      await executeIntent({ action: "LIST_IDS", filter: arg || "all" }, chatId, env, null, bgTasks);
      break;
    case "stats":
      await executeIntent({ action: "SUPPLIER_STATS", supplier: null }, chatId, env, null, bgTasks);
      break;
    case "ledger":
      await executeIntent({ action: "LEDGER_SUMMARY", person: null }, chatId, env, null, bgTasks);
      break;
    case "excel":
      await executeIntent({ action: "EXPORT_CSV" }, chatId, env, null, bgTasks);
      break;
    case "unv":
      await executeIntent({ action: "UPDATE_STATUS", ids: [Number(arg)], status: "unverified" }, chatId, env, null, bgTasks);
      break;
    case "ver":
      await executeIntent({ action: "UPDATE_STATUS", ids: [Number(arg)], status: "verified" }, chatId, env, null, bgTasks);
      break;
    case "pers":
      await executeIntent({ action: "MOVE_CATEGORY", ids: [Number(arg)], category: "personal" }, chatId, env, null, bgTasks);
      break;
    case "give":
      await executeIntent({ action: "GIVE_ID", id: Number(arg), friend_name: "Friend" }, chatId, env, null, bgTasks);
      break;
    case "sold7":
      await executeIntent({ action: "SELL_ID", id: Number(arg), buyer: "Sold", guarantee_days: 7, price: 0 }, chatId, env, null, bgTasks);
      break;
    case "sold10":
      await executeIntent({ action: "SELL_ID", id: Number(arg), buyer: "Sold", guarantee_days: 10, price: 0 }, chatId, env, null, bgTasks);
      break;
    case "del":
      await executeIntent({ action: "DELETE_ID", id: Number(arg) }, chatId, env, null, bgTasks);
      break;
    case "copy": {
      const row = await findAccount(Number(arg), null, env);
      if (!row) await sendTelegram(chatId, "❌ ID nahi mili.", env);
      else {
        const pass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
        const parts = [`Username: ${row.username}`, `Password: ${pass}`];
        if (row.email) parts.push(`Email: ${row.email}`);
        if (row.phone) parts.push(`Mobile: ${row.phone}`);
        await sendTelegram(chatId, `<code>${escapeHtml(parts.join("\n"))}</code>`, env);
      }
      break;
    }
    case "copybulk": {
      const [startId, endId] = (arg || "").split("-").map(Number);
      if (startId && endId) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE id BETWEEN ? AND ? ORDER BY id ASC").bind(startId, endId).all();
        if (!results.length) await sendTelegram(chatId, "❌ IDs nahi mili.", env);
        else {
          const lines = [];
          for (const r of results) {
            const p = await decryptText(r.password_enc, env.ENCRYPTION_KEY);
            lines.push(`${r.username} / ${p}${r.email ? ` | ${r.email}` : ""}${r.phone ? ` | ${r.phone}` : ""}`);
          }
          await sendTelegram(chatId, `<code>${escapeHtml(lines.join("\n"))}</code>`, env);
        }
      }
      break;
    }
  }
  await Promise.allSettled(bgTasks);
}

// ===================== VOICE TRANSCRIPTION (GROQ WHISPER) =====================
async function transcribeVoice(fileId, env) {
  if (!fileId || !env.GROQ_API_KEY) return null;
  try {
    const fRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getFile?file_id=${fileId}`);
    const filePath = (await fRes.json())?.result?.file_path;
    if (!filePath) return null;

    const audioBuf = await (await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_TOKEN}/${filePath}`)).arrayBuffer();
    const form = new FormData();
    form.append("file", new Blob([audioBuf], { type: "audio/ogg" }), "voice.ogg");
    form.append("model", "whisper-large-v3-turbo");
    form.append("prompt", "Hinglish, Hindi, English, ID, password, next, verified, unverified, free adhar, personal, sell, give, guarantee, udhaar");

    const gRes = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: form,
    });
    if (!gRes.ok) return null;
    return ((await gRes.json())?.text || "").trim();
  } catch {
    return null;
  }
}

// ===================== 4-LINE BLOCK DETECTOR + INSTANT SELL =====================
function parseFourLineBlocks(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 4) return null;

  const items = [];
  const used = new Set();

  for (let i = 0; i <= lines.length - 4; i++) {
    if (used.has(i)) continue;
    const u = lines[i];
    const p = lines[i + 1];
    const e = lines[i + 2];
    const m = lines[i + 3];

    const uValid = u && !/\s/.test(u) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u);
    const pValid = p && !/\s/.test(p);
    const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(e);
    const isDashEmail = /^(-|none|na|no)$/i.test(e);
    const phoneMatch = m.match(/^(?:\+?91[\s-]?)?(\d{7,12})(?:\s+(.*))?$/);

    if (uValid && pValid && (isEmail || isDashEmail) && phoneMatch) {
      used.add(i); used.add(i + 1); used.add(i + 2); used.add(i + 3);
      const phone = phoneMatch[1];
      const tag = (phoneMatch[2] || "").trim();

      let category = "free_adhar";
      let supplier = "FREE ADHAR";
      if (/personal/i.test(tag)) {
        category = "personal";
        supplier = "Personal";
      } else if (tag && !/free\s*a+d+h+a+r+/i.test(tag)) {
        category = "supplier";
        supplier = tag;
      }

      items.push({ username: u, password: p, email: isEmail ? e : null, phone, category, supplier });
      i += 3;
    }
  }

  if (!items.length) return null;

  const extraText = lines.filter((_, idx) => !used.has(idx)).join(" ")
    .replace(/\b(instant|ko|mein|me|ke|saath|sath|guarantee|rs|₹)\b/gi, " ")
    .replace(/\s+/g, " ").trim();

  // Check Instant Sell ("sell Aman 7 din 500" ya "sell 7")
  let instantSell = null;
  const sellMatch = extraText.match(/\bsell\b(?:\s+(?!din\b|day\b|days\b)([a-zA-Z_-]+))?(?:\s+(\d+)\s*(?:din|day|days|d)?)?(?:\s+(\d+))?/i);
  if (sellMatch) {
    instantSell = {
      buyer: sellMatch[1] || "Sold",
      days: Number(sellMatch[2]) || 0,
      price: Number(sellMatch[3]) || 0,
    };
  }

  const wantPersonal = !instantSell && /\bpersonal\b/i.test(extraText);
  const daysMatch = extraText.match(/(\d+)\s*(?:din|day|days|d)\b/i);
  const days = instantSell ? 0 : (daysMatch ? Number(daysMatch[1]) : 0);

  if (wantPersonal) {
    items.forEach((it) => { it.category = "personal"; it.supplier = "Personal"; });
  }

  return {
    action: "ADD_BULK",
    supplier: items[0].supplier,
    category: items[0].category,
    guarantee_days: days,
    instantSell,
    items,
  };
}

// ===================== INSTANT 0.05s LOCAL SHORTCUTS =====================
function tryLocalRegex(text) {
  // 0. Exact 4-Line Block(s) + optional Personal / Instant Sell
  const blockResult = parseFourLineBlocks(text);
  if (blockResult) return blockResult;

  // 1. "next" / "ek id do" -> Pick safest fresh Stock ID!
  if (/^(next|next id|ek id do|id do|give id)$/i.test(text)) return { action: "GET_NEXT_ID" };

  // 2. Direct Phone Prefix Search (4+ digits) or Email Search
  if (/^\d{4,13}$/.test(text)) return { action: "SEARCH_ID", query: text };
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return { action: "SEARCH_ID", query: text };

  const searchMatch = text.match(/^(?:no|num|number|phone|mail|email|search|find)\s+(\S+)$/i);
  if (searchMatch) return { action: "SEARCH_ID", query: searchMatch[1] };

  // 3. Single ID Lookup ("id 5" / "#5")
  const getMatch = text.match(/^(?:id\s*#?|get\s*#?|#)(\d+)$/i);
  if (getMatch) return { action: "GET_ID", id: Number(getMatch[1]) };

  // 4. Status & Category Shortcuts
  const unvMatch = text.match(/^(?:unv|unverified|kharab)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:unv|unverified|kharab)$/i);
  if (unvMatch) return { action: "UPDATE_STATUS", ids: [Number(unvMatch[1])], status: "unverified" };

  const verMatch = text.match(/^(?:ver|verified)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+(?:ver|verified)$/i);
  if (verMatch) return { action: "UPDATE_STATUS", ids: [Number(verMatch[1])], status: "verified" };

  const persMatch = text.match(/^(?:personal|pers)\s*#?(\d+)$/i) || text.match(/^(?:id\s*#?|#)(\d+)\s+personal$/i);
  if (persMatch) return { action: "MOVE_CATEGORY", ids: [Number(persMatch[1])], category: "personal" };

  // 5. Quick Sell / Give ("sell 5 10", "sell 5 Aman 7 500", "sell 5 Aman", "give 5 Rohit")
  const sellQuick = text.match(/^sell\s+#?(\d+)(?:\s+(?!\d+$)([a-zA-Z_-]+))?(?:\s+(\d+)\s*(?:din|days?|d)?)?(?:\s+(\d+))?$/i);
  if (sellQuick) {
    return {
      action: "SELL_ID",
      id: Number(sellQuick[1]),
      buyer: sellQuick[2] || "Sold",
      guarantee_days: Number(sellQuick[3]) || 0,
      price: Number(sellQuick[4]) || 0,
    };
  }
  const giveQuick = text.match(/^(?:give|gift|friend|dost)\s+#?(\d+)(?:\s+([a-zA-Z0-9_-]+))?$/i);
  if (giveQuick) return { action: "GIVE_ID", id: Number(giveQuick[1]), friend_name: giveQuick[2] || "Friend" };

  // 6. Quick Add ("add user pass 10 rahul")
  const addQuick = text.match(/^add\s+(\S+)\s+(\S+)(?:\s+(\d+))?(?:\s+(.+))?$/i);
  if (addQuick) {
    return {
      action: "ADD_BULK",
      supplier: addQuick[4] || "Self",
      category: "supplier",
      guarantee_days: Number(addQuick[3]) || 0,
      items: [{ username: addQuick[1], password: addQuick[2] }],
    };
  }

  // 7. Lists & Exports
  if (/^(stock|available|fresh)$/i.test(text)) return { action: "LIST_IDS", filter: "stock" };
  if (/^(verified|active|verified ids)$/i.test(text)) return { action: "LIST_IDS", filter: "verified" };
  if (/^(unverified|bad|kharab|unverified ids)$/i.test(text)) return { action: "LIST_IDS", filter: "unverified" };
  if (/^(shared|sold|sold ids|shared ids)$/i.test(text)) return { action: "LIST_IDS", filter: "shared" };
  if (/^(given|friends|dost)$/i.test(text)) return { action: "LIST_IDS", filter: "given" };
  if (/^(free adhar|free aadhar|free|adhar)$/i.test(text)) return { action: "LIST_IDS", filter: "free_adhar" };
  if (/^(personal|personal list|personal ids|prnsl)$/i.test(text)) return { action: "LIST_IDS", filter: "personal" };
  if (/^(expiring|expiry|khatam)$/i.test(text)) return { action: "LIST_IDS", filter: "expiring" };
  if (/^(all ids|sab id|list)$/i.test(text)) return { action: "LIST_IDS", filter: "all" };
  if (/^(excel|backup|csv|excel bhejo|export)$/i.test(text)) return { action: "EXPORT_CSV" };
  if (/^(udhaar|ledger|paise|hisaab|baaki)$/i.test(text)) return { action: "LEDGER_SUMMARY", person: null };

  const delMatch = text.match(/^(?:del|delete)\s*#?(\d+)$/i);
  if (delMatch) return { action: "DELETE_ID", id: Number(delMatch[1]) };

  return null;
}

// ===================== TURBO DUAL-BRAIN AI =====================
async function askTurboAIBrain(userMessage, env) {
  if (historyRam === null) {
    try {
      const hRows = await env.DB.prepare("SELECT role, content FROM chat_history ORDER BY id DESC LIMIT 6").all();
      historyRam = (hRows.results || []).reverse().map((h) => ({ role: h.role, content: h.content }));
    } catch {
      historyRam = [];
    }
  }

  const systemPrompt = `You are Jarviis, an ultra-fast witty Hinglish AI assistant + ID/Udhaar Manager.
Keep chat replies SHORT (1-2 lines). Use recent history for context.

Reply in ONE exact plain-text format (NO ** bold around keys):

1. Pick next available stock ID ("ek id do", "next id nikaalo"):
ACTION: GET_NEXT_ID

2. Save 1 or more IDs:
ACTION: ADD_BULK
CATEGORY: <free_adhar/personal/supplier>
SUPPLIER: <FREE ADHAR or Personal or supplier name>
DAYS: <number or 0>
ITEMS:
<user1> | <pass1> | <email or NONE> | <phone or NONE>

3. Search IDs by phone number, first 4 digits, email, or username:
ACTION: SEARCH_ID
QUERY: <digits or email or username>

4. Move IDs to Personal or Stock:
ACTION: MOVE_CATEGORY
IDS: <1 or 1,2>
CATEGORY: <personal or free_adhar>

5. Sell ID with buyer & guarantee days:
ACTION: SELL_ID
ID: <id>
BUYER: <buyer name or Sold>
DAYS: <guarantee days number or 0>
PRICE: <amount number or 0>

6. Give ID casually to friend ("aise hi de di", "trial"):
ACTION: GIVE_ID
ID: <id>
FRIEND: <friend name or Friend>

7. Mark verified/unverified:
ACTION: UPDATE_STATUS
IDS: <1 or 1,2>
STATUS: <verified or unverified>

8. One ID details:
ACTION: GET_ID
ID: <id>

9. List IDs:
ACTION: LIST_IDS
FILTER: <all/stock/verified/unverified/shared/given/free_adhar/personal/expiring/expired>
SUPPLIER: <name or NONE>

10. Supplier stats:
ACTION: SUPPLIER_STATS
SUPPLIER: <name or ALL>

11. Money/Udhaar entry:
ACTION: LEDGER_ADD
PERSON: <name>
TYPE: <LENA/PAID_BY_THEM/DENA/PAID_TO_THEM/CLEAR>
AMOUNT: <number or 0>
NOTE: <note>

12. Udhaar summary:
ACTION: LEDGER_SUMMARY
PERSON: <name or ALL>

13. Excel export:
ACTION: EXPORT_CSV

14. Delete ID:
ACTION: DELETE_ID
ID: <id>

15. General chat/greetings/questions/missing user-pass:
ACTION: CHAT
REPLY: <Short witty Hinglish reply>`;

  let lastErr = "";

  if (env.GROQ_API_KEY) {
    const groqModels = ["openai/gpt-oss-20b", "qwen/qwen3.8-27b", "openai/gpt-oss-120b"];
    const messages = [{ role: "system", content: systemPrompt }, ...historyRam, { role: "user", content: userMessage }];

    for (const model of groqModels) {
      try {
        const body = { model, messages, temperature: 0.3, max_completion_tokens: 700 };
        if (model.includes("gpt-oss")) body.reasoning_effort = "low";
        else if (model.includes("qwen")) body.reasoning_effort = "none";

        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (res.ok) {
          const raw = (await res.json())?.choices?.[0]?.message?.content || "";
          if (raw) return parseTextBrainOutput(raw);
        } else lastErr = `Groq ${model} (${res.status})`;
      } catch { lastErr = "Groq net err"; }
    }
  }

  if (env.GEMINI_API_KEY) {
    const geminiModels = ["gemini-3.5-flash-lite", "gemini-4-hydrogen"];
    const histText = historyRam.map((h) => `${h.role}: ${h.content}`).join("\n");
    const fullPrompt = `${systemPrompt}\n\nHistory:\n${histText}\n\nUser: "${userMessage}"`;

    for (const model of geminiModels) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: fullPrompt }] }] }),
        });
        if (res.ok) {
          const raw = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          if (raw) return parseTextBrainOutput(raw);
        } else lastErr = `Gemini ${model} (${res.status})`;
      } catch { lastErr = "Gemini net err"; }
    }
  }

  return { action: "CHAT", reply: `⚠️ AI busy (${lastErr}). 'Menu' likho.` };
}

function parseTextBrainOutput(rawText) {
  const clean = rawText.replace(/\*\*/g, "").trim();

  if (/ACTION:\s*GET_NEXT_ID/i.test(clean)) return { action: "GET_NEXT_ID" };

  if (/ACTION:\s*ADD_BULK/i.test(clean)) {
    const category = clean.match(/CATEGORY:\s*(\w+)/i)?.[1]?.toLowerCase() || "supplier";
    const supplier = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim() || (category === "free_adhar" ? "FREE ADHAR" : category === "personal" ? "Personal" : "Self");
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    const itemsPart = clean.split(/ITEMS:/i)[1] || "";
    const items = [];

    for (const rawLine of itemsPart.split("\n")) {
      const line = rawLine.replace(/^[\d.)•\-*\s]+/, "").trim();
      if (!line) continue;
      const parts = line.includes("|") ? line.split("|").map((s) => s.trim()) : line.split(/\s+/);
      const u = parts[0] || "";
      const p = parts[1] || "";
      const em = parts[2] && !/^NONE$/i.test(parts[2]) ? parts[2] : null;
      const ph = parts[3] && !/^NONE$/i.test(parts[3]) ? parts[3].replace(/\D/g, "") : null;
      if (u && p && !/^</.test(u)) items.push({ username: u, password: p, email: em, phone: ph, category, supplier });
    }
    if (items.length > 0) return { action: "ADD_BULK", supplier, category, guarantee_days: days, items };
  }

  if (/ACTION:\s*SEARCH_ID/i.test(clean)) {
    const query = clean.match(/QUERY:\s*([^\n]+)/i)?.[1]?.trim();
    if (query) return { action: "SEARCH_ID", query };
  }

  if (/ACTION:\s*MOVE_CATEGORY/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const category = clean.match(/CATEGORY:\s*(\w+)/i)?.[1]?.toLowerCase() || "personal";
    if (ids.length) return { action: "MOVE_CATEGORY", ids, category };
  }

  if (/ACTION:\s*SELL_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    const buyer = clean.match(/(?:BUYER|FRIEND):\s*([^\n]+)/i)?.[1]?.trim() || "Sold";
    const days = Number(clean.match(/DAYS:\s*(\d+)/i)?.[1]) || 0;
    const price = Number(clean.match(/PRICE:\s*(\d+(?:\.\d+)?)/i)?.[1]) || 0;
    if (id) return { action: "SELL_ID", id, buyer, guarantee_days: days, price };
  }

  if (/ACTION:\s*GIVE_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    const friend = clean.match(/FRIEND:\s*([^\n]+)/i)?.[1]?.trim() || "Friend";
    if (id) return { action: "GIVE_ID", id, friend_name: friend };
  }

  if (/ACTION:\s*UPDATE_STATUS/i.test(clean)) {
    const ids = (clean.match(/IDS?:\s*([^\n]+)/i)?.[1] || "").match(/\d+/g)?.map(Number) || [];
    const status = clean.match(/STATUS:\s*(verified|unverified)/i)?.[1] || "unverified";
    if (ids.length) return { action: "UPDATE_STATUS", ids, status };
  }

  if (/ACTION:\s*LEDGER_ADD/i.test(clean)) {
    const person = clean.match(/PERSON:\s*([^\n]+)/i)?.[1]?.trim();
    const type = clean.match(/TYPE:\s*(\w+)/i)?.[1]?.toUpperCase() || "LENA";
    const amount = Number(clean.match(/AMOUNT:\s*(\d+(?:\.\d+)?)/i)?.[1]) || 0;
    const note = clean.match(/NOTE:\s*([^\n]+)/i)?.[1]?.trim() || "";
    if (person) return { action: "LEDGER_ADD", person, type, amount, note };
  }

  if (/ACTION:\s*LEDGER_SUMMARY/i.test(clean)) {
    const person = clean.match(/PERSON:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "LEDGER_SUMMARY", person: !person || /^ALL$/i.test(person) ? null : person };
  }

  if (/ACTION:\s*EXPORT_CSV/i.test(clean)) return { action: "EXPORT_CSV" };
  if (/ACTION:\s*GET_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    if (id) return { action: "GET_ID", id };
  }
  if (/ACTION:\s*SUPPLIER_STATS/i.test(clean)) {
    const supp = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "SUPPLIER_STATS", supplier: !supp || /^ALL$/i.test(supp) ? null : supp };
  }
  if (/ACTION:\s*LIST_IDS/i.test(clean)) {
    const filter = clean.match(/FILTER:\s*(\w+)/i)?.[1]?.trim() || "all";
    const supp = clean.match(/SUPPLIER:\s*([^\n]+)/i)?.[1]?.trim();
    return { action: "LIST_IDS", filter, supplier: !supp || /^NONE$/i.test(supp) ? null : supp };
  }
  if (/ACTION:\s*DELETE_ID/i.test(clean)) {
    const id = Number(clean.match(/ID:\s*(\d+)/i)?.[1]);
    if (id) return { action: "DELETE_ID", id };
  }

  const replyMatch = clean.match(/REPLY:\s*([\s\S]+)/i);
  if (replyMatch) return { action: "CHAT", reply: replyMatch[1].trim() };

  return { action: "CHAT", reply: rawText.trim() };
}

// ===================== ACTION EXECUTOR =====================
async function executeIntent(intent, chatId, env, userText, bgTasks = []) {
  const now = Date.now();

  if (intent.action === "CHAT") {
    const reply = intent.reply || "Bolo bhai!";
    await sendTelegram(chatId, escapeHtml(reply), env);
    if (userText) queueHistorySave(userText, reply, env, bgTasks);
    return;
  }

  switch (intent.action) {
    case "GET_NEXT_ID": {
      const row = await env.DB.prepare(
        "SELECT * FROM accounts WHERE status = 'verified' AND shared_with IS NULL AND category NOT IN ('personal', 'given') ORDER BY id ASC LIMIT 1"
      ).first();

      if (!row) {
        return sendTelegram(chatId, "📭 <b>Stock Khali Hai Bhai!</b>\nKoi fresh available ID nahi bachi (Personal aur Sold IDs safe alag rakhi hain).", env, [[{ text: "🏠 Dashboard", callback_data: "dash:main" }]]);
      }

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const badge = categoryBadge(row.category, row.supplier);
      const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);
      const gNote = supG ? (supG > now ? `🛡️ Supplier G: ${timeLeft(supG, now)}` : "🔴 Supplier G. Exp") : "No Supplier G.";

      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      const msg = [
        `⚡ <b>Next Available ID #${row.id}</b> (${badge})`,
        `${gNote}\n`,
        `👇 <i>Tap box to copy & forward:</i>`,
        `<code>${escapeHtml(copyParts.join("\n"))}</code>`,
      ].join("\n");

      const buttons = [
        [
          { text: "💰 Sold (7d)", callback_data: `sold7:${row.id}` },
          { text: "💰 Sold (10d)", callback_data: `sold10:${row.id}` },
          { text: "🎁 Friend", callback_data: `give:${row.id}` },
        ],
        [
          { text: "👤 Personal", callback_data: `pers:${row.id}` },
          { text: "❌ Kharab", callback_data: `unv:${row.id}` },
          { text: "➡️ Next", callback_data: "next:id" },
        ],
      ];

      return sendTelegram(chatId, msg, env, buttons);
    }

    case "ADD_BULK": {
      const sell = intent.instantSell;
      const days = sell ? sell.days : (Number(intent.guarantee_days) || 0);
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;

      const encList = await Promise.all(intent.items.map((it) => encryptText(it.password, env.ENCRYPTION_KEY)));
      const stmts = intent.items.map((it, idx) => {
        const supp = (it.supplier || intent.supplier || "Self").trim();
        const cat = it.category || intent.category || "supplier";
        const supG = !sell && days > 0 ? endAt : null;

        return env.DB.prepare(
          `INSERT INTO accounts (username, password_enc, supplier, status, guarantee_days, created_at, guarantee_end_at, email, phone, category, supplier_guarantee_end_at, shared_with, shared_at)
           VALUES (?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          it.username, encList[idx], supp, days, now, endAt, it.email || null, it.phone || null, cat, supG,
          sell ? sell.buyer : null, sell ? now : null
        );
      });

      const batchRes = await env.DB.batch(stmts);
      const saved = intent.items.map((it, idx) => ({ id: batchRes[idx]?.meta?.last_row_id, ...it }));

      if (sell && sell.price > 0) {
        bgTasks.push(env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)")
          .bind(sell.buyer, sell.price, `${saved.length} ID Instant Sold`, now).run());
      }

      if (saved.length === 1) {
        const s = saved[0];
        const badge = categoryBadge(s.category, s.supplier);
        const copyParts = [`Username: ${s.username}`, `Password: ${s.password}`];
        if (s.email) copyParts.push(`Email: ${s.email}`);
        if (s.phone) copyParts.push(`Mobile: ${s.phone}`);

        const lines = sell
          ? [
              `🤝 <b>ID #${s.id} Instant Sold!</b> -> <b>${escapeHtml(sell.buyer)}</b> (${badge})`,
              days > 0 ? `⏳ Buyer Guarantee: <b>${days}d</b> (${formatIST(endAt)})` : "",
              sell.price > 0 ? `💰 ₹${sell.price} udhaar mein add!` : "",
              `<code>${escapeHtml(copyParts.join("\n"))}</code>`,
            ].filter(Boolean)
          : [
              `✅ <b>ID #${s.id} Saved!</b> (${badge})`,
              `🔐 <code>${escapeHtml(s.username)}</code> / <code>${escapeHtml(s.password)}</code>`,
              s.email ? `📧 <code>${escapeHtml(s.email)}</code>` : "",
              s.phone ? `📱 <code>${escapeHtml(s.phone)}</code>` : "",
              days > 0 ? `⏳ End: ${formatIST(endAt)} (${days}d)` : "",
            ].filter(Boolean);

        const buttons = sell
          ? [[{ text: "❌ Kharab", callback_data: `unv:${s.id}` }, { text: "🏠 Dashboard", callback_data: "dash:main" }]]
          : [
              [
                s.category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${s.id}` } : null,
                { text: "💰 Sold 7d", callback_data: `sold7:${s.id}` },
                { text: "🎁 Friend", callback_data: `give:${s.id}` },
              ].filter(Boolean),
              [
                { text: "📋 Copy", callback_data: `copy:${s.id}` },
                { text: "❌ Kharab", callback_data: `unv:${s.id}` },
                { text: "🗑️ Del", callback_data: `del:${s.id}` },
              ],
            ];

        await sendTelegram(chatId, lines.join("\n"), env, buttons);
        if (userText) queueHistorySave(userText, `[Saved ID #${s.id} (${badge})]`, env, bgTasks);
      } else {
        const firstId = saved[0].id;
        const lastId = saved[saved.length - 1].id;
        const badge = categoryBadge(saved[0].category, saved[0].supplier);
        const lines = [
          `✅ <b>${saved.length} IDs ${sell ? `Instant Sold (${escapeHtml(sell.buyer)})` : "Saved"}!</b> (${badge}${days > 0 ? ` | ${days}d` : ""})\n`,
          ...saved.map((s) => `<b>#${s.id}</b> <code>${escapeHtml(s.username)}</code> / <code>${escapeHtml(s.password)}</code>${s.phone ? ` | 📱 ${escapeHtml(s.phone)}` : ""}`),
        ];
        const buttons = [[{ text: "📋 Sab Copy Box", callback_data: `copybulk:${firstId}-${lastId}` }, { text: "🏠 Dashboard", callback_data: "dash:main" }]];
        await sendTelegram(chatId, lines.join("\n").slice(0, 4000), env, buttons);
        if (userText) queueHistorySave(userText, `[Saved ${saved.length} IDs #${firstId}-#${lastId}]`, env, bgTasks);
      }
      return;
    }

    case "SEARCH_ID": {
      const q = (intent.query || "").trim();
      if (!q) return sendTelegram(chatId, "❌ Number ya mail batao bhai.", env);

      const res = /^\d{4,6}$/.test(q)
        ? await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 30").bind(`${q}%`, `%${q.toLowerCase()}%`).all()
        : await env.DB.prepare("SELECT * FROM accounts WHERE phone LIKE ? OR LOWER(email) LIKE ? OR LOWER(username) LIKE ? ORDER BY id DESC LIMIT 30").bind(`%${q}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`).all();

      const results = res.results || [];
      if (!results.length) return sendTelegram(chatId, `📭 <code>${escapeHtml(q)}</code> se judi koi ID nahi mili.`, env);

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const lines = [`🔍 <b>Search "${escapeHtml(q)}" — ${results.length} ID mili:</b>\n`];

      results.forEach((r, i) => {
        const icon = r.status === "verified" ? "✅" : "❌";
        const badge = categoryBadge(r.category, r.supplier);
        const soldTag = r.shared_with
          ? ` | 🤝 ${escapeHtml(r.shared_with)}${r.guarantee_end_at ? (r.guarantee_end_at > now ? ` (⏳ ${timeLeft(r.guarantee_end_at, now)})` : " (🔴 Exp)") : ""}`
          : "";

        lines.push([
          `<b>#${r.id}</b> ${icon} ${badge}${soldTag}`,
          `👤 <code>${escapeHtml(r.username)}</code> / 🔑 <code>${escapeHtml(passes[i])}</code>`,
          r.email ? `📧 <code>${escapeHtml(r.email)}</code>` : "",
          r.phone ? `📱 <code>${escapeHtml(r.phone)}</code>` : "",
        ].filter(Boolean).join("\n"));
      });

      const buttons = results.length === 1
        ? [[
            results[0].category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${results[0].id}` } : null,
            { text: "💰 Sold 7d", callback_data: `sold7:${results[0].id}` },
            { text: "📋 Copy", callback_data: `copy:${results[0].id}` },
            results[0].status === "verified" ? { text: "❌ Kharab", callback_data: `unv:${results[0].id}` } : { text: "✅ Verify", callback_data: `ver:${results[0].id}` },
          ].filter(Boolean)]
        : [[{ text: "🏠 Dashboard", callback_data: "dash:main" }]];

      return sendTelegram(chatId, lines.join("\n\n").slice(0, 4000), env, buttons);
    }

    case "MOVE_CATEGORY": {
      const ids = intent.ids || [];
      const cat = intent.category === "free_adhar" ? "free_adhar" : "personal";
      const stmts = ids.map((id) => env.DB.prepare("UPDATE accounts SET category = ?, shared_with = NULL WHERE id = ?").bind(cat, id));
      if (stmts.length) await env.DB.batch(stmts);

      const label = cat === "personal" ? "👤 Personal Lock" : "🆓 FREE ADHAR";
      await sendTelegram(chatId, `✅ <b>ID #${ids.join(", #")}</b> ab <b>${label}</b> mein shift ho gayi!`, env);
      if (userText) queueHistorySave(userText, `[Moved IDs ${ids.join(",")} to ${cat}]`, env, bgTasks);
      return;
    }

    case "GIVE_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const friend = (intent.friend_name || "Friend").trim();
      bgTasks.push(env.DB.prepare("UPDATE accounts SET category = 'given', shared_with = ?, shared_at = ? WHERE id = ?").bind(friend, now, row.id).run());

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      await sendTelegram(chatId, `🎁 <b>ID #${row.id}</b> -> <b>${escapeHtml(friend)}</b> ko aise hi di (${formatIST(now)})\n<code>${escapeHtml(copyParts.join("\n"))}</code>`, env);
      if (userText) queueHistorySave(userText, `[Given ID #${row.id} to ${friend}]`, env, bgTasks);
      return;
    }

    case "SELL_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const buyer = (intent.buyer || "Sold").trim();
      const days = Number(intent.guarantee_days) || 0;
      const price = Number(intent.price) || 0;
      const endAt = days > 0 ? now + Math.round(days * 86400000) : null;
      const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);

      bgTasks.push(
        env.DB.prepare(
          "UPDATE accounts SET shared_with = ?, shared_at = ?, guarantee_days = ?, guarantee_end_at = ?, supplier_guarantee_end_at = ? WHERE id = ?"
        ).bind(buyer, now, days, endAt, supG, row.id).run()
      );

      let extraNote = "";
      if (price > 0) {
        bgTasks.push(env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)").bind(buyer, price, `ID #${row.id} sold`, now).run());
        extraNote = `\n💰 ₹${price} udhaar mein add!`;
      }

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const gTxt = days > 0 ? `\n⏳ Buyer Guarantee: <b>${days} din</b> (${formatIST(endAt)} tak)` : "";
      const copyParts = [`Username: ${row.username}`, `Password: ${plainPass}`];
      if (row.email) copyParts.push(`Email: ${row.email}`);
      if (row.phone) copyParts.push(`Mobile: ${row.phone}`);

      await sendTelegram(chatId, `🤝 <b>ID #${row.id} Sold!</b> -> <b>${escapeHtml(buyer)}</b>${gTxt}${extraNote}\n<code>${escapeHtml(copyParts.join("\n"))}</code>`, env);
      if (userText) queueHistorySave(userText, `[Sold ID #${row.id} to ${buyer}, ${days}d]`, env, bgTasks);
      return;
    }

    case "UPDATE_STATUS": {
      const ids = intent.ids || [];
      const newStatus = intent.status === "unverified" ? "unverified" : "verified";
      const rows = await Promise.all(ids.map((id) => findAccount(id, null, env)));

      const updateStmts = [];
      const msgs = [];
      rows.forEach((row, idx) => {
        if (!row) { msgs.push(`❌ ID #${ids[idx]} nahi mili.`); return; }
        updateStmts.push(env.DB.prepare("UPDATE accounts SET status = ? WHERE id = ?").bind(newStatus, row.id));
        let line = newStatus === "unverified"
          ? `⚠️ <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) <b>Unverified</b>!`
          : `✅ <b>#${row.id}</b> (<code>${escapeHtml(row.username)}</code>) <b>Verified</b>!`;

        if (newStatus === "unverified") {
          if (row.shared_with && row.guarantee_end_at) {
            line += row.guarantee_end_at > now
              ? `\n   🤝 Buyer (<b>${escapeHtml(row.shared_with)}</b>) ki <b>${timeLeft(row.guarantee_end_at, now)}</b> guarantee baaki hai.`
              : `\n   🤝 Buyer (<b>${escapeHtml(row.shared_with)}</b>) guarantee expire ho chuki.`;
          }
          const supG = row.supplier_guarantee_end_at || (!row.shared_with ? row.guarantee_end_at : null);
          if (supG) {
            line += supG > now
              ? `\n   💡 <b>${escapeHtml(row.supplier)}</b> se tumhari <b>${timeLeft(supG, now)}</b> replacement baaki hai — maang lo!`
              : `\n   🔴 Supplier (<b>${escapeHtml(row.supplier)}</b>) guarantee expire.`;
          } else if (row.category === "free_adhar") {
            line += `\n   ℹ️ FREE ADHAR ID (no supplier).`;
          }
        }
        msgs.push(line);
      });

      if (updateStmts.length) bgTasks.push(env.DB.batch(updateStmts));
      await sendTelegram(chatId, msgs.join("\n"), env);
      if (userText) queueHistorySave(userText, `[Marked IDs ${ids.join(",")} as ${newStatus}]`, env, bgTasks);
      return;
    }

    case "LEDGER_ADD": {
      const person = intent.person.trim();
      const amt = Number(intent.amount) || 0;
      if (intent.type === "CLEAR") {
        await env.DB.prepare("DELETE FROM ledger WHERE LOWER(person) = ?").bind(person.toLowerCase()).run();
        await sendTelegram(chatId, `✅ <b>${escapeHtml(person)}</b> ka hisaab clear (₹0)!`, env);
        if (userText) queueHistorySave(userText, `[Cleared ledger for ${person}]`, env, bgTasks);
        return;
      }
      if (amt <= 0) return sendTelegram(chatId, "❌ Sahi amount batao bhai.", env);
      let delta = (intent.type === "PAID_BY_THEM" || intent.type === "DENA") ? -amt : amt;

      await env.DB.prepare("INSERT INTO ledger (person, delta, note, created_at) VALUES (?, ?, ?, ?)").bind(person, delta, intent.note || intent.type, now).run();
      const balRes = await env.DB.prepare("SELECT SUM(delta) as bal FROM ledger WHERE LOWER(person) = ?").bind(person.toLowerCase()).first();
      const net = Number(balRes?.bal || 0);
      const statusTxt = net > 0 ? `📈 Lene hain: <b>₹${net}</b>` : net < 0 ? `📉 Dene hain: <b>₹${Math.abs(net)}</b>` : `✅ Barabar (₹0)`;

      await sendTelegram(chatId, `💰 <b>${escapeHtml(person)}</b> — Saved!\n${statusTxt}`, env);
      if (userText) queueHistorySave(userText, `[Ledger ${person}: ${delta}, net=${net}]`, env, bgTasks);
      return;
    }

    case "LEDGER_SUMMARY": {
      if (intent.person) {
        const res = await env.DB.prepare("SELECT person, SUM(delta) as bal FROM ledger WHERE LOWER(person) LIKE ? GROUP BY LOWER(person)")
          .bind(`%${intent.person.toLowerCase()}%`).first();
        if (!res) return sendTelegram(chatId, `📭 <b>${escapeHtml(intent.person)}</b> ka koi hisaab nahi.`, env);
        const bal = Number(res.bal || 0);
        return sendTelegram(chatId, `💰 <b>${escapeHtml(res.person)}</b>: ${bal > 0 ? `📈 Lene: <b>₹${bal}</b>` : bal < 0 ? `📉 Dene: <b>₹${Math.abs(bal)}</b>` : "✅ Barabar (₹0)"}`, env);
      }

      const { results } = await env.DB.prepare("SELECT person, SUM(delta) as bal FROM ledger GROUP BY LOWER(person) HAVING bal != 0 ORDER BY bal DESC").all();
      if (!results.length) return sendTelegram(chatId, "✅ Koi udhaar baaki nahi!", env);

      let totalLena = 0, totalDena = 0;
      const lines = ["💰 <b>Udhaar Ledger:</b>\n"];
      for (const r of results) {
        const b = Number(r.bal);
        if (b > 0) { totalLena += b; lines.push(`📈 <b>${escapeHtml(r.person)}</b>: ₹${b} <i>(lena)</i>`); }
        else { totalDena += Math.abs(b); lines.push(`📉 <b>${escapeHtml(r.person)}</b>: ₹${Math.abs(b)} <i>(dena)</i>`); }
      }
      lines.push(`\n💵 Lena: <b>₹${totalLena}</b> | 💸 Dena: <b>₹${totalDena}</b>`);
      return sendTelegram(chatId, lines.join("\n"), env);
    }

    case "EXPORT_CSV": {
      const { results } = await env.DB.prepare("SELECT * FROM accounts ORDER BY id DESC").all();
      if (!results.length) return sendTelegram(chatId, "📭 Database khali hai.", env);

      const csvEsc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const rows = [["ID", "Username", "Password", "Email", "Phone", "Category", "Supplier", "Status", "Buyer Days", "Buyer Guarantee End", "Supplier Guarantee End", "Sold/Given To", "Given Time"].map(csvEsc).join(",")];

      results.forEach((r, i) => {
        const supG = r.supplier_guarantee_end_at || (!r.shared_with ? r.guarantee_end_at : null);
        rows.push([
          r.id, r.username, passes[i], r.email || "", r.phone || "", r.category || "supplier", r.supplier, r.status, r.guarantee_days,
          r.shared_with && r.guarantee_end_at ? formatIST(r.guarantee_end_at) : "None",
          supG ? formatIST(supG) : "None", r.shared_with || "No", r.shared_at ? formatIST(r.shared_at) : "",
        ].map(csvEsc).join(","));
      });

      return sendDocument(chatId, "\uFEFF" + rows.join("\n"), `JarviisX_IDs_${new Date().toISOString().slice(0, 10)}.csv`, `📊 ${results.length} IDs Exported!`, env);
    }

    case "GET_ID": {
      const row = await findAccount(intent.id, null, env);
      if (!row) return sendTelegram(chatId, "❌ Yeh ID nahi mili bhai.", env);

      const plainPass = await decryptText(row.password_enc, env.ENCRYPTION_KEY);
      const icon = row.status === "verified" ? "✅" : "❌";
      const badge = categoryBadge(row.category, row.supplier);
      const gText = row.guarantee_end_at ? (row.guarantee_end_at > now ? `⏳ ${timeLeft(row.guarantee_end_at, now)}` : `🔴 Expired`) : "No G.";

      const details = [
        `📋 <b>ID #${row.id}</b> ${icon} ${badge} | ${gText}`,
        row.shared_with ? `🤝 To: <b>${escapeHtml(row.shared_with)}</b>` : "",
        `User: <code>${escapeHtml(row.username)}</code>`,
        `Pass: <code>${escapeHtml(plainPass)}</code>`,
        row.email ? `📧 <code>${escapeHtml(row.email)}</code>` : "",
        row.phone ? `📱 <code>${escapeHtml(row.phone)}</code>` : "",
      ].filter(Boolean).join("\n");

      const buttons = [
        [
          row.category !== "personal" ? { text: "👤 Personal", callback_data: `pers:${row.id}` } : null,
          { text: "💰 Sold 7d", callback_data: `sold7:${row.id}` },
          { text: "🎁 Friend", callback_data: `give:${row.id}` },
        ].filter(Boolean),
        [
          { text: "📋 Copy", callback_data: `copy:${row.id}` },
          row.status === "verified" ? { text: "❌ Kharab", callback_data: `unv:${row.id}` } : { text: "✅ Verify", callback_data: `ver:${row.id}` },
          { text: "🗑️ Del", callback_data: `del:${row.id}` },
        ],
      ];
      return sendTelegram(chatId, details, env, buttons);
    }

    case "LIST_IDS": {
      let query = "SELECT * FROM accounts WHERE 1=1";
      const params = [];

      if (intent.supplier) { query += " AND LOWER(supplier) LIKE ?"; params.push(`%${intent.supplier.toLowerCase()}%`); }
      if (intent.filter === "stock") query += " AND status = 'verified' AND shared_with IS NULL AND category NOT IN ('personal', 'given')";
      else if (intent.filter === "verified") query += " AND status = 'verified'";
      else if (intent.filter === "unverified") query += " AND status = 'unverified'";
      else if (intent.filter === "shared") query += " AND shared_with IS NOT NULL AND category != 'given'";
      else if (intent.filter === "given") query += " AND category = 'given'";
      else if (intent.filter === "free_adhar") query += " AND category = 'free_adhar' AND shared_with IS NULL";
      else if (intent.filter === "personal") query += " AND category = 'personal' AND shared_with IS NULL";
      else if (intent.filter === "expiring") { query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at > ? AND guarantee_end_at <= ?"; params.push(now, now + 48 * 3600000); }
      else if (intent.filter === "expired") { query += " AND guarantee_end_at IS NOT NULL AND guarantee_end_at <= ?"; params.push(now); }

      query += " ORDER BY id DESC LIMIT 20";
      const { results } = await env.DB.prepare(query).bind(...params).all();
      if (!results.length) return sendTelegram(chatId, "📭 Is list mein koi ID nahi mili.", env);

      const passes = await Promise.all(results.map((r) => decryptText(r.password_enc, env.ENCRYPTION_KEY)));
      const lines = [`📋 <b>List (${escapeHtml(intent.supplier || intent.filter || "All")}) — ${results.length}:</b>\n`];
      results.forEach((r, i) => {
        const icon = r.status === "verified" ? "✅" : "❌";
        const gInfo = r.guarantee_end_at ? (r.guarantee_end_at > now ? `⏳ ${timeLeft(r.guarantee_end_at, now)}` : `🔴 Exp`) : "";
        const extra = [categoryBadge(r.category, r.supplier), gInfo, r.shared_with ? `🤝 ${escapeHtml(r.shared_with)}` : ""].filter(Boolean).join(" | ");
        const contact = [r.email ? `📧 <code>${escapeHtml(r.email)}</code>` : "", r.phone ? `📱 <code>${escapeHtml(r.phone)}</code>` : ""].filter(Boolean).join(" | ");
        lines.push(`<b>#${r.id}</b> ${icon} <code>${escapeHtml(r.username)}</code> / <code>${escapeHtml(passes[i])}</code>\n   ${extra}${contact ? `\n   ${contact}` : ""}`);
      });

      return sendTelegram(chatId, lines.join("\n\n").slice(0, 4000), env, [[
        { text: "⚡ Next ID", callback_data: "next:id" },
        { text: "📥 Excel", callback_data: "excel:all" },
        { text: "🏠 Menu", callback_data: "dash:main" },
      ]]);
    }

    case "SUPPLIER_STATS": {
      if (intent.supplier) {
        const { results } = await env.DB.prepare("SELECT * FROM accounts WHERE LOWER(supplier) LIKE ?").bind(`%${intent.supplier.toLowerCase()}%`).all();
        if (!results.length) return sendTelegram(chatId, `📭 <b>${escapeHtml(intent.supplier)}</b> ki koi ID nahi mili.`, env);

        const total = results.length;
        const ver = results.filter((r) => r.status === "verified").length;
        const activeG = results.filter((r) => (r.supplier_guarantee_end_at || r.guarantee_end_at) > now).length;
        const shared = results.filter((r) => r.shared_with).length;
        return sendTelegram(chatId, `📊 <b>${escapeHtml(results[0].supplier)}:</b> Total <b>${total}</b> | ✅ ${ver} | ❌ ${total - ver} | 🤝 ${shared} | 🛡️ ${activeG}`, env);
      }

      const { results } = await env.DB.prepare(
        `SELECT supplier, COUNT(*) as total, SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) as verified,
         SUM(CASE WHEN status = 'unverified' THEN 1 ELSE 0 END) as unverified FROM accounts GROUP BY LOWER(supplier) ORDER BY total DESC`
      ).all();
      if (!results.length) return sendTelegram(chatId, "📭 Database khali hai.", env);

      const lines = ["📊 <b>Suppliers & Pools:</b>"];
      for (const s of results) lines.push(`👤 <b>${escapeHtml(s.supplier)}</b>: ${s.total} (✅ ${s.verified} | ❌ ${s.unverified})`);
      return sendTelegram(chatId, lines.join("\n"), env);
    }

    case "DELETE_ID": {
      if (!intent.id) return sendTelegram(chatId, "❌ ID number batao bhai.", env);
      bgTasks.push(env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(intent.id).run());
      return sendTelegram(chatId, `🗑️ <b>ID #${intent.id}</b> deleted!`, env);
    }

    default:
      return sendTelegram(chatId, "Bolo bhai!", env);
  }
}

// ===================== DASHBOARD & MORNING CRON =====================
async function buildDashboard(env) {
  const now = Date.now();
  const next48h = now + 48 * 3600000;

  const [accRes, lenaRes] = await env.DB.batch([
    env.DB.prepare("SELECT id, supplier, status, guarantee_end_at, supplier_guarantee_end_at, shared_with, category FROM accounts"),
    env.DB.prepare("SELECT SUM(bal) as t FROM (SELECT SUM(delta) as bal FROM ledger GROUP BY LOWER(person) HAVING bal > 0)"),
  ]);

  const results = accRes?.results || [];
  const total = results.length;
  const stock = results.filter((r) => r.status === "verified" && !r.shared_with && r.category !== "personal" && r.category !== "given").length;
  const personal = results.filter((r) => r.category === "personal" && !r.shared_with).length;
  const freeAdhar = results.filter((r) => r.category === "free_adhar" && !r.shared_with).length;
  const sold = results.filter((r) => r.shared_with && r.category !== "given").length;
  const given = results.filter((r) => r.category === "given").length;
  const unv = results.filter((r) => r.status === "unverified").length;
  const expiring = results.filter((r) => r.guarantee_end_at && r.guarantee_end_at > now && r.guarantee_end_at <= next48h);
  const totalLena = Number(lenaRes?.results?.[0]?.t || 0);

  let msg = [
    `📋 <b>JarviisX Pro Dashboard</b> (${formatIST(now)})`,
    `🟢 Stock: <b>${stock}</b> | 👤 Personal: <b>${personal}</b> | 🆓 Free Adhar: <b>${freeAdhar}</b>`,
    `🤝 Sold: <b>${sold}</b> | 🎁 Friend: <b>${given}</b> | ❌ Kharab: <b>${unv}</b> (Total: ${total})`,
    totalLena > 0 ? `💰 Market Udhaar Lena: <b>₹${totalLena}</b>` : "",
  ].filter(Boolean).join("\n");

  if (expiring.length > 0) {
    msg += `\n\n⏰ <b>Expiring Soon:</b>`;
    for (const r of expiring.slice(0, 5)) msg += `\n⚠️ #${r.id} (${escapeHtml(r.shared_with || r.supplier)}) — <b>${timeLeft(r.guarantee_end_at, now)}</b>`;
  }

  const buttons = [
    [{ text: "⚡ Next ID Do", callback_data: "next:id" }, { text: "🟢 Stock", callback_data: "list:stock" }],
    [{ text: "🆓 Free Adhar", callback_data: "list:free_adhar" }, { text: "👤 Personal", callback_data: "list:personal" }, { text: "🤝 Sold", callback_data: "list:shared" }],
    [{ text: "🎁 Friend", callback_data: "list:given" }, { text: "❌ Kharab", callback_data: "list:unverified" }, { text: "⏰ Expiring", callback_data: "list:expiring" }],
    [{ text: "📊 Suppliers", callback_data: "stats:all" }, { text: "💰 Udhaar", callback_data: "ledger:all" }, { text: "📥 Excel", callback_data: "excel:all" }],
  ];
  return { msg, buttons };
}

async function runMorningAlert(env) {
  try {
    await ensureSchema(env);
    const meta = await env.DB.prepare("SELECT v FROM bot_meta WHERE k = 'owner_chat_id'").first();
    const chatId = meta?.v || env.ALLOWED_USER_ID;
    if (!chatId) return;
    const { msg, buttons } = await buildDashboard(env);
    await sendTelegram(chatId, `☀️ <b>Good Morning Boss!</b>\n\n${msg}`, env, buttons);
  } catch (err) {
    console.error("Cron Error:", err);
  }
}

// ===================== HELPERS & SECURITY =====================
function categoryBadge(cat, supplier) {
  if (cat === "free_adhar") return "🆓 FREE ADHAR";
  if (cat === "personal") return "👤 Personal";
  if (cat === "given") return "🎁 Friend";
  return escapeHtml(supplier || "Self");
}

function queueHistorySave(userMsg, botReply, env, bgTasks) {
  if (!historyRam) historyRam = [];
  historyRam.push({ role: "user", content: userMsg.slice(0, 400) }, { role: "assistant", content: botReply.slice(0, 400) });
  if (historyRam.length > 10) historyRam = historyRam.slice(-10);

  bgTasks.push(
    env.DB.prepare("INSERT INTO chat_history (role, content, created_at) VALUES (?, ?, ?), (?, ?, ?)")
      .bind("user", userMsg.slice(0, 400), Date.now(), "assistant", botReply.slice(0, 400), Date.now())
      .run(),
    env.DB.prepare("DELETE FROM chat_history WHERE id NOT IN (SELECT id FROM chat_history ORDER BY id DESC LIMIT 12)").run()
  );
}

async function findAccount(id, username, env) {
  if (id) return env.DB.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first();
  if (username) return env.DB.prepare("SELECT * FROM accounts WHERE LOWER(username) = ? ORDER BY id DESC LIMIT 1").bind(username.toLowerCase().trim()).first();
  return null;
}

function sendTyping(chatId, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action: "typing" }),
  });
}

function answerCallback(cbId, text, env) {
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: cbId, text }),
  });
}

async function sendTelegram(chatId, htmlText, env, inlineButtons = null) {
  const payload = { chat_id: chatId, text: htmlText, parse_mode: "HTML" };
  if (inlineButtons) payload.reply_markup = { inline_keyboard: inlineButtons };

  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    delete payload.parse_mode;
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }
}

async function sendDocument(chatId, content, filename, caption, env) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new Blob([content], { type: "text/csv;charset=utf-8" }), filename);
  form.append("caption", caption);
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendDocument`, { method: "POST", body: form });
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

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
    timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true,
  });
}

function timeLeft(endMs, nowMs) {
  const diff = endMs - nowMs;
  if (diff <= 0) return "Expired";
  const hrs = Math.floor(diff / 3600000);
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return days > 0 ? `${days}d ${remHrs}h` : `${remHrs}h`;
}
