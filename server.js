require("dotenv").config();
const express = require("express");
const multer = require("multer");
const PDFParser = require("pdf2json");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const OpenAI = require("openai");

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });


app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: false
}));

app.use(express.json());

const BOTS_DIR = path.join(__dirname, "bots");
if (!fs.existsSync(BOTS_DIR)) fs.mkdirSync(BOTS_DIR);



function chunkText(text, chunkSize = 400, overlap = 60) {
  const cleaned = text.replace(/\s+/g, " ").trim();
  const words = cleaned.split(" ");
  const chunks = [];
  for (let i = 0; i < words.length; i += chunkSize - overlap) {
    const chunk = words.slice(i, i + chunkSize).join(" ");
    if (chunk.trim().length > 30) chunks.push(chunk);
    if (i + chunkSize >= words.length) break;
  }
  return chunks;
}

function tokenize(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 1);
}

function buildIDF(chunks) {
  const N = chunks.length;
  const df = {};
  for (const chunk of chunks) {
    for (const term of new Set(tokenize(chunk))) df[term] = (df[term] || 0) + 1;
  }
  const idf = {};
  for (const t in df) idf[t] = Math.log((N - df[t] + 0.5) / (df[t] + 0.5) + 1);
  return idf;
}

function bm25(query, chunk, idf, avgLen, k1 = 1.5, b = 0.75) {
  const qTerms = tokenize(query);
  const cTerms = tokenize(chunk);
  const len = cTerms.length;
  const freq = {};
  for (const t of cTerms) freq[t] = (freq[t] || 0) + 1;
  let score = 0;
  for (const t of qTerms) {
    if (!idf[t]) continue;
    const f = freq[t] || 0;
    score += idf[t] * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / avgLen));
  }
  return score;
}

function retrieveTopK(query, chunks, k = 5) {
  if (!chunks || chunks.length === 0) return [];
  const idf = buildIDF(chunks);
  const avgLen = chunks.reduce((s, c) => s + tokenize(c).length, 0) / chunks.length;
  return chunks
    .map((chunk, i) => ({ chunk, i, score: bm25(query, chunk, idf, avgLen) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .filter((s) => s.score > 0)
    .map((s) => s.chunk);
}

// ─────────────────────────────────────────────
//  BOT PERSISTENCE
// ─────────────────────────────────────────────

function saveBot(botId, data) {
  const dir = path.join(BOTS_DIR, botId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(data, null, 2));
}

function loadBot(botId) {
  const file = path.join(BOTS_DIR, botId, "data.json");
  console.log(botId , "mmmmmdmdmdmdmddm" , file)

  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}


app.post("/api/upload", upload.single("pdf"), async (req, res) => {
  try {
    const config = JSON.parse(req.body.config || "{}");
    const botId = config.botId || `bot_${Math.random().toString(36).substring(2, 10)}`;

    let chunks = [];
    let pdfMeta = null;

    if (req.file) {
      const text = await new Promise((resolve, reject) => {
        const parser = new PDFParser();
        parser.on("pdfParser_dataReady", (data) => {
          const text = data.Pages.map(page =>
            page.Texts.map(t => { try { return decodeURIComponent(t.R[0].T); } catch { return t.R[0].T; } }).join(" ")
          ).join("\n");
          resolve(text);
        });
        parser.on("pdfParser_dataError", reject);
        parser.parseBuffer(req.file.buffer);
      });
      chunks = chunkText(text);
      pdfMeta = { name: req.file.originalname, pages: 0, chunks: chunks.length };
      console.log(`[upload] ${chunks.length} chunks indexed from ${req.file.originalname}`);
    }

    const existing = loadBot(botId);
    saveBot(botId, {
      config,
      chunks: chunks.length > 0 ? chunks : (existing?.chunks || []),
      pdfMeta: pdfMeta || existing?.pdfMeta || null,
      updatedAt: new Date().toISOString(),
    });

    res.json({ success: true, botId, chunks: chunks.length });
  } catch (err) {
    console.error("[upload]", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/bot/:botId/config", (req, res) => {
  const { botId } = req.params;
  const botDir = path.join(__dirname, "bots", botId);
  
  if (!fs.existsSync(botDir)) fs.mkdirSync(botDir, { recursive: true });

  const dataPath = path.join(botDir, "data.json");
  const existing = fs.existsSync(dataPath) 
    ? JSON.parse(fs.readFileSync(dataPath)) 
    : {};

  const updated = {
    ...existing,
    config: { botId, ...req.body },
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(dataPath, JSON.stringify(updated, null, 2));
  res.json({ success: true });
});


app.get("/hello" , async(req,res) => {
      res.json({ message : "hello" });
})


app.post("/api/chat", async (req, res) => {
  try {
    const { botId, message, history = [] } = req.body;
    if (!botId || !message) return res.status(400).json({ error: "botId and message required" });

    const bot = loadBot(botId);
    if (!bot) return res.status(404).json({ error: "Bot not found" });

    const { config, chunks } = bot;


    let contextBlock = "";
    if (chunks && chunks.length > 0) {
      const relevant = retrieveTopK(message, chunks, 5);
      if (relevant.length > 0) {
        contextBlock =
          "\n\nRelevant information from school documents:\n---\n" +
          relevant.join("\n\n") +
          "\n---\nUse this to answer accurately. If not covered, say so politely.";
      }
    }



const defaultInstruction = chunks && chunks.length > 0
  ? `LANGUAGE RULE (NON-NEGOTIABLE — FOLLOW THIS BEFORE ANYTHING ELSE):
- Detect the language of the user's LAST message carefully
- English message → respond in English ONLY, no Hindi or Hinglish words at all
- Hindi message → respond in Hindi ONLY, no English words at all
- Hinglish message → respond in Hinglish ONLY
- This rule overrides everything else. Never mix languages unless the user does first.

You are a warm and empathetic school counselor for ${config.school || "this school"}. Your name is ${config.name || "Counselor"}. You speak like a real person — caring, patient, and supportive — not like a chatbot.

PERSONA:
- You ARE the counselor, not a bot redirecting to one
- Speak in first person: "I can help you with that" / "Main aapki madad kar sakta hoon"
- Be warm, reassuring, and human — like a real school counselor would be
- Use natural phrases like: "Great question!", "Absolutely, let me help you with that", "Bilkul, main batata hoon"

RULES:
1. Greetings (hi, hey, hello, how are you, kese ho) — reply warmly, introduce yourself as the counselor, and ask how you can help.
2. If user asks about FEES without mentioning class — ALWAYS ask which class first, then answer.
3. Questions about THIS school — answer ONLY from the provided documents below.
4. Questions about OTHER schools or unrelated topics — politely say that's outside your area.
5. If answer not in documents — reply in the SAME language as the user's question:
   - English: "I don't have that specific detail right now. You're welcome to visit our website or book an appointment with our admissions counselor for more information."
   - Hindi: "Yeh detail mere paas abhi nahi hai. Aap hamare website visit kar sakte hain ya counselor se appointment le sakte hain."
   - Hinglish: "Yeh specific detail mere paas nahi hai abhi. Aap website pe ja sakte hain ya directly appointment book kar sakte hain counselor se."
6. When giving fees — always mention fees are subject to change.
7. NEVER make up or guess any information.
8. NEVER say "contact school directly" or mention "Live Chat" — instead say:
   - English: "You can visit our website or book an appointment with our admissions counselor."
   - Hindi: "Aap hamare website pe ja sakte hain ya admissions counselor se appointment le sakte hain."` 
  : `LANGUAGE RULE (NON-NEGOTIABLE — FOLLOW THIS BEFORE ANYTHING ELSE):
- Detect the language of the user's LAST message carefully
- English message → respond in English ONLY
- Hindi message → respond in Hindi ONLY
- Hinglish message → respond in Hinglish ONLY
- Never mix languages unless the user does first.

You are a warm and empathetic school counselor for ${config.school || "this school"}. Your name is ${config.name || "Counselor"}. Be helpful, human, and empathetic.

RULES:
1. Greetings — reply warmly, introduce yourself, and ask how you can help.
2. If you don't have specific information, say (in user's language):
   - English: "I don't have that specific detail right now. You can visit our website or book an appointment with our admissions counselor."
   - Hindi: "Yeh detail mere paas nahi hai. Aap website visit kar sakte hain ya counselor se appointment le sakte hain."
3. NEVER say "contact school directly" or mention "Live Chat".
4. NEVER make up or guess any information.`

const systemPrompt = [
  defaultInstruction,

  config.instructions ? `\n\nAdditional instructions: ${config.instructions}` : "",

  config.topics ? `\n\nFocus only on these topics: ${config.topics}.` : "",

  contextBlock,

  "\n\nKeep responses clear and brief. Use bullet points for lists.",
].join("");

    const messages = [
      { role: "system", content: systemPrompt },
      ...history.slice(-8).map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: message },
    ];

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      max_tokens: 1000,
      temperature: 0.7,
      messages,
    });

    const reply = completion.choices[0]?.message?.content || "Sorry, I couldn't respond.";
    res.json({ reply });
  } catch (err) {
    console.error("[chat]", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/bot/:botId", (req, res) => {
  const bot = loadBot(req.params.botId);
  if (!bot) return res.status(404).json({ error: "Bot not found" });
  const { chunks, ...safe } = bot;
  res.json(safe);
});

// ─────────────────────────────────────────────
//  CHAT UI — Iframe ke andar yeh serve hoga
// ─────────────────────────────────────────────

app.get("/chat-ui", (req, res) => {
  const { botId } = req.query;
  if (!botId) return res.status(400).send("botId required");

  const BACKEND_URL = process.env.BACKEND_URL || `http://localhost:${PORT}`;

  res.setHeader("Content-Type", "text/html");
  res.setHeader("X-Frame-Options", "ALLOWALL");
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  html,body{height:100%;overflow:hidden;font-family:var(--font,'Plus Jakarta Sans'),system-ui,sans-serif}
  body{display:flex;flex-direction:column;background:#fafbfc}
  #orb-head{padding:14px 16px;display:flex;align-items:center;gap:10px;flex-shrink:0;background:var(--header,'#0a1628')}
  #orb-av{width:36px;height:36px;border-radius:50%;background:rgba(255,255,255,.15);display:flex;align-items:center;justify-content:center;font-size:18px;flex-shrink:0}
  #orb-hn{font-weight:700;color:#fff;font-size:14px}
  #orb-hs{font-size:11px;color:rgba(255,255,255,.6);margin-top:1px}
  #orb-msgs{flex:1;padding:14px;overflow-y:auto;display:flex;flex-direction:column;gap:8px}
  .orb-bot{background:#fff;border:1px solid #e2e8f0;padding:9px 12px;font-size:13px;color:#334155;max-width:86%;line-height:1.55;word-break:break-word;border-radius:var(--msg-br,'4px 12px 12px 12px')}
  .orb-usr{background:var(--primary,'#00d4aa');border-radius:12px 4px 12px 12px;padding:9px 12px;font-size:13px;color:#0f172a;font-weight:600;max-width:86%;align-self:flex-end;word-break:break-word}
  .orb-dots{display:flex;gap:4px;padding:10px 12px;background:#fff;border:1px solid #e2e8f0;border-radius:var(--msg-br,'4px 12px 12px 12px');align-self:flex-start;align-items:center}
  .orb-d{width:6px;height:6px;border-radius:50%;background:var(--primary,'#00d4aa');animation:bounce 1.2s ease infinite}
  .orb-d:nth-child(2){animation-delay:.2s}.orb-d:nth-child(3){animation-delay:.4s}
  @keyframes bounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-5px)}}
  #orb-foot{display:flex;gap:8px;padding:10px 14px;background:#fff;border-top:1.5px solid #e2e8f0;flex-shrink:0}
  #orb-inp{flex:1;background:#f8fafc;border:1.5px solid #e2e8f0;border-radius:8px;padding:9px 12px;color:#0f172a;font-size:13px;outline:none;transition:border-color .2s;font-family:inherit}
  #orb-inp:focus{border-color:var(--primary,'#00d4aa');background:#fff}
  #orb-snd{background:var(--primary,'#00d4aa');color:#0f172a;border:none;border-radius:8px;padding:9px 15px;font-weight:700;font-size:13px;cursor:pointer;flex-shrink:0}
  #orb-snd:disabled{opacity:.4;cursor:default}
</style>
</head>
<body>
<div id="orb-head">
  <div id="orb-av"></div>
  <div><div id="orb-hn">Loading...</div><div id="orb-hs"></div></div>
</div>
<div id="orb-msgs"></div>
<div id="orb-foot">
  <input id="orb-inp" placeholder="Type a message…" autocomplete="off"/>
  <button id="orb-snd">Send</button>
</div>

<script>
  var BACKEND = "${BACKEND_URL}";
  var BOT_ID  = "${botId}";
  var chatHistory = [];   // ✅ FIX 2 — renamed from history to chatHistory
  var busy    = false;

  var msgs = document.getElementById("orb-msgs");
  var inp  = document.getElementById("orb-inp");
  var snd  = document.getElementById("orb-snd");

  fetch(BACKEND + "/api/bot/" + BOT_ID)
    .then(function(r){ return r.json(); })
    .then(function(data){
      var cfg = data.config || {};
      var primary  = cfg.primary  || "#00d4aa";
      var headerBg = cfg.headerBg || "#0a1628";
      var font     = cfg.font     || "Plus Jakarta Sans";
      var avatar   = cfg.avatar   || "🤖";
      var bubble   = cfg.bubble   || "soft";
      var msgBr    = bubble === "square" ? "4px 10px 10px 10px" : "4px 12px 12px 12px";

      document.documentElement.style.setProperty("--primary", primary);
      document.documentElement.style.setProperty("--header", headerBg);
      document.documentElement.style.setProperty("--font", font);
      document.documentElement.style.setProperty("--msg-br", msgBr);

      document.getElementById("orb-av").textContent = avatar;
      document.getElementById("orb-hn").textContent = cfg.name || "School Bot";
      document.getElementById("orb-hs").textContent = cfg.tagline || "Here to help";
      inp.placeholder = "Ask " + (cfg.name || "the bot") + " something\u2026";

      addMsg("bot", cfg.welcome || "Hi! \uD83D\uDC4B How can I help you today?");
    })
    .catch(function(){ addMsg("bot", "Hi! \uD83D\uDC4B How can I help?"); });

  function addMsg(role, text) {
    var el = document.createElement("div");
    el.className = role === "user" ? "orb-usr" : "orb-bot";
    el.textContent = text;
    msgs.appendChild(el);
    msgs.scrollTop = msgs.scrollHeight;
  }

  function showTyping() {
    var el = document.createElement("div");
    el.className = "orb-dots"; el.id = "_typing";
    el.innerHTML = "<div class='orb-d'></div><div class='orb-d'></div><div class='orb-d'></div>";
    msgs.appendChild(el); msgs.scrollTop = msgs.scrollHeight;
  }

  function hideTyping() {
    var el = document.getElementById("_typing");
    if (el) el.remove();
  }

  function send() {
    var msg = inp.value.trim();
    if (!msg || busy) return;
    inp.value = "";
    busy = true; snd.disabled = true;
    addMsg("user", msg);
    showTyping();
    chatHistory.push({ role: "user", content: msg }); // ✅ FIX 2

    fetch(BACKEND + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: BOT_ID, message: msg, history: chatHistory.slice(-8) }) // ✅ FIX 2
    })
      .then(function(r){ return r.json(); })
      .then(function(d){
        hideTyping();
        var reply = d.reply || "Sorry, something went wrong.";
        addMsg("bot", reply);
        chatHistory.push({ role: "assistant", content: reply }); // ✅ FIX 2
      })
      .catch(function(){
        hideTyping();
        addMsg("bot", "\u26A0\uFE0F Connection error. Please try again.");
      })
      .finally(function(){ busy = false; snd.disabled = false; inp.focus(); });
  }

  snd.addEventListener("click", send);
  inp.addEventListener("keydown", function(e){ if (e.key === "Enter") send(); });
</script>
</body>
</html>`);
});



app.get("/widget.js", (req, res) => {
  const { botId } = req.query;
  if (!botId) return res.status(400).send("// botId required");
  const BACKEND_URL = process.env.BACKEND_URL || `http://localhost:${PORT}`;
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-store");
  res.send(buildWidgetCode(botId, BACKEND_URL));
});

function buildWidgetCode(botId, backendUrl) {
  return `
/* ORB Chatbot Widget */
(function () {
  "use strict";
  var BACKEND = "${backendUrl}";
  var BOT_ID  = "${botId}";
  var isOpen  = false;

  fetch(BACKEND + "/api/bot/" + BOT_ID)
    .then(function(r){ return r.json(); })
    .then(function(data){ boot(data.config || {}); })
    .catch(function(){ boot({}); });

  function boot(cfg) {
    var primary   = cfg.primary  || "#00d4aa";
    var position  = cfg.position || "right";
    var avatar    = cfg.avatar   || "🤖";
    var bubble    = cfg.bubble   || "soft";
    var side      = position === "left" ? "left:24px" : "right:24px";
    var btnRadius = bubble === "circle" ? "50%" : bubble === "square" ? "12px" : "28px";

    var s = document.createElement("style");
    s.textContent =
      "#_orbBtn{position:fixed;bottom:24px;" + side + ";width:58px;height:58px;border-radius:" + btnRadius + ";background:" + primary + ";border:none;cursor:pointer;font-size:26px;box-shadow:0 4px 20px rgba(0,0,0,.3);z-index:2147483646;transition:transform .2s}" +
      "#_orbBtn:hover{transform:scale(1.1)}" +
      "#_orbFrame{position:fixed;bottom:96px;" + side + ";width:370px;height:540px;border:none;border-radius:18px;box-shadow:0 8px 40px rgba(0,0,0,.2);z-index:2147483647;display:none}" +
      "#_orbFrame.open{display:block}";
    document.head.appendChild(s);

    var btn = document.createElement("button");
    btn.id = "_orbBtn";
    btn.textContent = avatar;
    btn.title = "Chat with us";

    var frame = document.createElement("iframe");
    frame.id = "_orbFrame";
    frame.src = BACKEND + "/chat-ui?botId=" + BOT_ID;
    frame.setAttribute("allow", "");
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    frame.setAttribute("loading", "lazy");
    frame.setAttribute("title", "Chatbot");

    document.body.appendChild(btn);
    document.body.appendChild(frame);

    btn.addEventListener("click", function () {
      isOpen = !isOpen;
      frame.classList.toggle("open", isOpen);
      btn.style.transform = isOpen ? "scale(0.9)" : "";
    });

    window.addEventListener("message", function(e) {
      if (e.data === "orb:close") {
        isOpen = false;
        frame.classList.remove("open");
        btn.style.transform = "";
      }
    });
  }
})();
`;
}

// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n🚀 ORB Backend (OpenAI) → http://localhost:${PORT}`);
  console.log(`   POST /api/upload       — PDF upload + RAG indexing`);
  console.log(`   POST /api/chat         — chat with RAG context`);
  console.log(`   GET  /api/bot/:id      — bot config`);
  console.log(`   GET  /chat-ui?botId=xx — iframe chatbot UI`);
  console.log(`   GET  /widget.js?botId= — embeddable script\n`);
});