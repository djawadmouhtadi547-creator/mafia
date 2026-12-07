require('dotenv').config();
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: false }, pingInterval: 25000, pingTimeout: 20000 });
const PORT = Number(process.env.PORT || 3000);
const rooms = new Map();
const socketsToRooms = new Map();
const ROUND_SECONDS = 45;
const VOTE_SECONDS = 35;
const MAX_MESSAGE_LENGTH = 420;
const BOT_NAMES = ['ظلّ الليل', 'أبو الشك', 'ليلى الغامضة', 'المراقب', 'نادر'];

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'mafia-online' }));
app.get('/api/rooms', (_req, res) => {
  res.json([...rooms.values()]
    .filter(r => !r.isPrivate && r.phase === 'lobby')
    .map(r => ({ code: r.code, host: r.players.find(p => p.id === r.hostId)?.name || 'لاعب', count: r.players.length, max: r.maxPlayers })));
});

function cleanAiConfig(value = {}) {
  return {
    groqKey: String(value.groqKey || '').trim().slice(0, 500),
    geminiKey: String(value.geminiKey || '').trim().slice(0, 500)
  };
}
function aiStatus(room) {
  return {
    groq: Boolean(room.aiConfig?.groqKey || process.env.GROQ_API_KEY),
    gemini: Boolean(room.aiConfig?.geminiKey || process.env.GEMINI_API_KEY)
  };
}
function hasAiKey(room, engine) {
  return engine === 'groq' ? aiStatus(room).groq : aiStatus(room).gemini;
}
function makeId() { return crypto.randomBytes(8).toString('hex'); }
function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join(''); }
  while (rooms.has(code));
  return code;
}
function cleanName(value) {
  return String(value || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 18) || 'لاعب';
}
function roomBySocket(socket) {
  const code = socketsToRooms.get(socket.id);
  return code ? rooms.get(code) : null;
}
function playerBySocket(room, socket) {
  return room?.players.find(p => p.socketId === socket.id && !p.isBot) || null;
}
function alivePlayers(room) { return room.players.filter(p => p.alive); }
function mafiaPlayers(room) { return room.players.filter(p => p.role === 'mafia'); }
function publicPlayer(p, reveal) {
  return { id: p.id, name: p.name, isBot: p.isBot, engine: p.engine || null, alive: p.alive, isHost: false, role: (reveal || !p.alive) ? p.role : null };
}
function getState(room, viewer) {
  const done = room.phase === 'finished';
  const voteCounts = {};
  if (room.phase === 'voting') {
    for (const targetId of Object.values(room.votes)) voteCounts[targetId] = (voteCounts[targetId] || 0) + 1;
  }
  const myVote = viewer && !viewer.isBot ? room.votes[viewer.id] || null : null;
  return {
    code: room.code,
    isPrivate: room.isPrivate,
    maxPlayers: room.maxPlayers,
    phase: room.phase,
    cycle: room.cycle,
    round: room.round,
    deadline: room.deadline,
    secondsLeft: room.deadline ? Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000)) : null,
    players: room.players.map(p => ({ ...publicPlayer(p, done), isHost: p.id === room.hostId })),
    messages: room.messages.slice(-100),
    me: viewer ? { id: viewer.id, name: viewer.name, isBot: viewer.isBot, alive: viewer.alive, role: (done || !viewer.alive) ? viewer.role : null, isHost: viewer.id === room.hostId } : null,
    myVote,
    voteCounts,
    mafiaTeam: viewer?.role === 'mafia' ? mafiaPlayers(room).map(p => ({ id: p.id, name: p.name })) : [],
    winner: room.winner || null,
    resultText: room.resultText || null,
    hostId: room.hostId,
    aiStatus: aiStatus(room)
  };
}
function emitRoom(room) {
  for (const p of room.players) {
    if (!p.isBot && p.socketId) io.to(p.socketId).emit('room:update', getState(room, p));
  }
}
function systemMessage(room, text) {
  room.messages.push({ id: makeId(), type: 'system', text, at: Date.now() });
  room.messages = room.messages.slice(-120);
}
function chatMessage(room, player, text, isBot = false) {
  room.messages.push({ id: makeId(), type: 'chat', playerId: player.id, name: player.name, text, at: Date.now(), isBot });
  room.messages = room.messages.slice(-120);
}
function emitError(socket, message) { socket.emit('app:error', { message }); }
function startDiscussionCycle(room) {
  room.phase = 'discussion';
  room.round = 1;
  room.votes = {};
  room.deadline = Date.now() + ROUND_SECONDS * 1000;
  systemMessage(room, `بدأت الجولة ${room.cycle}. أمامكم ثلاث جولات نقاش، ثم التصويت.`);
  systemMessage(room, `جولة النقاش 1 من 3 — ابدأوا تحليل كلام بعضكم.`);
  emitRoom(room);
  scheduleDeadline(room, 'discussion');
  runBotsForDiscussion(room);
}
function scheduleDeadline(room, phase) {
  const code = room.code;
  const expectedDeadline = room.deadline;
  setTimeout(() => {
    const current = rooms.get(code);
    if (!current || current.phase !== phase || current.deadline !== expectedDeadline) return;
    if (phase === 'discussion') {
      if (current.round < 3) {
        current.round += 1;
        current.deadline = Date.now() + ROUND_SECONDS * 1000;
        systemMessage(current, `انتهت الجولة السابقة. جولة النقاش ${current.round} من 3 بدأت الآن.`);
        emitRoom(current);
        scheduleDeadline(current, 'discussion');
        runBotsForDiscussion(current);
      } else {
        startVoting(current);
      }
    } else if (phase === 'voting') {
      finishVoting(current);
    }
  }, Math.max(0, expectedDeadline - Date.now()));
}
function startVoting(room) {
  room.phase = 'voting';
  room.deadline = Date.now() + VOTE_SECONDS * 1000;
  room.votes = {};
  systemMessage(room, 'انتهت الجولات الثلاث! بدأ التصويت. اختاروا لاعباً واحداً لإخراجه من اللعبة.');
  emitRoom(room);
  scheduleDeadline(room, 'voting');
  runBotsForVoting(room);
}
function evaluateWinner(room) {
  const alive = alivePlayers(room);
  const mafiaAlive = alive.filter(p => p.role === 'mafia').length;
  const townAlive = alive.length - mafiaAlive;
  if (mafiaAlive === 0) return 'town';
  if (mafiaAlive >= townAlive) return 'mafia';
  return null;
}
function finishGame(room, winner) {
  room.phase = 'finished';
  room.winner = winner;
  room.deadline = null;
  room.resultText = winner === 'town' ? 'فاز المواطنون! تم كشف جميع أفراد المافيا.' : 'فازت المافيا! أصبحت تسيطر على المدينة.';
  systemMessage(room, room.resultText);
  systemMessage(room, `كشف الأدوار: ${room.players.map(p => `${p.name} (${roleLabel(p.role)})`).join(' • ')}`);
  emitRoom(room);
}
function roleLabel(role) { return ({ mafia: 'مافيا', detective: 'محقق', doctor: 'طبيب', citizen: 'مواطن' })[role] || 'غير معروف'; }
function finishVoting(room) {
  if (room.phase !== 'voting') return;
  const counts = {};
  for (const targetId of Object.values(room.votes)) counts[targetId] = (counts[targetId] || 0) + 1;
  const top = Math.max(0, ...Object.values(counts));
  const leaders = Object.entries(counts).filter(([, n]) => n === top && top > 0).map(([id]) => id);
  if (leaders.length === 1) {
    const target = room.players.find(p => p.id === leaders[0] && p.alive);
    if (target) {
      target.alive = false;
      systemMessage(room, `تم إخراج ${target.name} من اللعبة. كان دوره: ${roleLabel(target.role)}.`);
    }
  } else {
    systemMessage(room, leaders.length > 1 ? 'تعادل التصويت! لم يتم إخراج أي لاعب.' : 'لم يصوّت أحد. انتهت الجولة دون إخراج لاعب.');
  }
  const winner = evaluateWinner(room);
  if (winner) { finishGame(room, winner); return; }
  room.cycle += 1;
  systemMessage(room, `ستبدأ دورة جديدة بعد لحظات. عدد اللاعبين المتبقين: ${alivePlayers(room).length}.`);
  emitRoom(room);
  setTimeout(() => {
    if (!rooms.has(room.code) || room.phase !== 'voting') return;
    startDiscussionCycle(room);
  }, 4500);
}
function assignRoles(room) {
  const list = [...room.players].sort(() => Math.random() - 0.5);
  const mafiaCount = list.length >= 11 ? 3 : list.length >= 7 ? 2 : 1;
  list.forEach((p, i) => { p.role = i < mafiaCount ? 'mafia' : 'citizen'; p.alive = true; });
  let rest = list.filter(p => p.role !== 'mafia');
  if (rest.length >= 1) rest[0].role = 'detective';
  if (rest.length >= 2) rest[1].role = 'doctor';
}
function createRoom(socket, payload) {
  if (roomBySocket(socket)) return emitError(socket, 'أنت داخل غرفة بالفعل. اخرج منها أولاً.');
  const name = cleanName(payload.name);
  const maxPlayers = Math.min(12, Math.max(4, Number(payload.maxPlayers) || 8));
  const code = makeCode();
  const player = { id: makeId(), name, socketId: socket.id, isBot: false, role: null, alive: true };
  const room = { code, hostId: player.id, isPrivate: Boolean(payload.isPrivate), maxPlayers, players: [player], phase: 'lobby', cycle: 0, round: 0, deadline: null, votes: {}, messages: [], winner: null, resultText: null, aiConfig: cleanAiConfig(payload.aiConfig) };
  rooms.set(code, room);
  socket.join(code);
  socketsToRooms.set(socket.id, code);
  systemMessage(room, `${name} أنشأ الغرفة. بانتظار بقية اللاعبين.`);
  emitRoom(room);
  socket.emit('room:entered', { code });
}
function joinRoom(socket, payload) {
  if (roomBySocket(socket)) return emitError(socket, 'أنت داخل غرفة بالفعل.');
  const code = String(payload.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return emitError(socket, 'لم نعثر على الغرفة. تأكد من الرمز.');
  if (room.phase !== 'lobby') return emitError(socket, 'بدأت المباراة بالفعل. لا يمكن الانضمام الآن.');
  if (room.players.length >= room.maxPlayers) return emitError(socket, 'الغرفة ممتلئة.');
  const player = { id: makeId(), name: cleanName(payload.name), socketId: socket.id, isBot: false, role: null, alive: true };
  room.players.push(player);
  socket.join(code);
  socketsToRooms.set(socket.id, code);
  systemMessage(room, `${player.name} انضم إلى الغرفة.`);
  emitRoom(room);
  socket.emit('room:entered', { code });
}
function addBot(room, engine) {
  if (room.players.length >= room.maxPlayers) return false;
  const selectedEngine = engine === 'groq' ? 'groq' : 'gemini';
  let name = BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
  let suffix = 2;
  while (room.players.some(p => p.name === name)) name = `${BOT_NAMES[0]} ${suffix++}`;
  room.players.push({ id: makeId(), name, isBot: true, engine: selectedEngine, role: null, alive: true, socketId: null });
  systemMessage(room, `انضم ${name} كشخصية ذكاء اصطناعي (${selectedEngine === 'groq' ? 'Groq' : 'Gemini'}).`);
  return true;
}
async function callAI(engine, prompt, aiConfig = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const groqKey = aiConfig.groqKey || process.env.GROQ_API_KEY;
    const geminiKey = aiConfig.geminiKey || process.env.GEMINI_API_KEY;
    if (engine === 'groq' && groqKey) {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: controller.signal,
        headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', temperature: 0.85, max_tokens: 130, messages: [{ role: 'system', content: 'أنت لاعب داخل لعبة مافيا اجتماعية. تكلّم بالعربية بجملة أو جملتين فقط. لا تكشف أنك ذكاء اصطناعي. لا تدّع معرفة أدوار لا تعرفها. أخرج JSON صالحاً فقط بالشكل {"message":"...","vote":"player-id أو null"}.' }, { role: 'user', content: prompt }] })
      });
      if (!response.ok) throw new Error(`Groq API ${response.status}`);
      const data = await response.json();
      return parseAI(data.choices?.[0]?.message?.content || '');
    }
    if (engine === 'gemini' && geminiKey) {
      const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ generationConfig: { temperature: 0.85, maxOutputTokens: 150, responseMimeType: 'application/json' }, contents: [{ role: 'user', parts: [{ text: `أنت لاعب داخل لعبة مافيا اجتماعية. تكلّم بالعربية بجملة أو جملتين فقط. لا تكشف أنك ذكاء اصطناعي. لا تدّع معرفة أدوار لا تعرفها. أخرج JSON صالحاً بالشكل {"message":"...","vote":"player-id أو null"}.\n${prompt}` }] }] })
      });
      if (!response.ok) throw new Error(`Gemini API ${response.status}`);
      const data = await response.json();
      return parseAI(data.candidates?.[0]?.content?.parts?.map(x => x.text || '').join('') || '');
    }
  } catch (err) {
    console.error(`${engine} AI error:`, err.message);
  } finally { clearTimeout(timeout); }
  return null;
}
function parseAI(raw) {
  const text = String(raw).replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(text); } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) { try { return JSON.parse(match[0]); } catch {} }
  }
  return { message: text.slice(0, 220), vote: null };
}
function aiPrompt(room, bot, task) {
  const others = alivePlayers(room).filter(p => p.id !== bot.id).map(p => ({ id: p.id, name: p.name }));
  const recent = room.messages.filter(m => m.type === 'chat').slice(-16).map(m => `${m.name}: ${m.text}`).join('\n');
  const role = bot.role === 'mafia' ? 'أنت من المافيا، حاول إخفاء هويتك وإقناع الآخرين' : `دورك ${roleLabel(bot.role)}، حاول مساعدة فريق المواطنين دون كشف دورك مباشرة`;
  const team = bot.role === 'mafia' ? `أفراد المافيا الآخرون: ${mafiaPlayers(room).filter(p => p.id !== bot.id).map(p => p.name).join('، ') || 'لا أحد'}` : '';
  return `اسمك ${bot.name}. ${role}. ${team}\nالمهمة: ${task}\nاللاعبون الأحياء: ${JSON.stringify(others)}\nآخر المحادثة:\n${recent || 'لا توجد رسائل بعد'}\nاكتب رسالة طبيعية قصيرة، لا تكرر كلامك السابق. إذا كانت المهمة تصويتاً فاختر vote كمعرّف لاعب من القائمة، وإلا اجعله null.`;
}
async function runBotMessage(room, bot) {
  if (!rooms.has(room.code) || room.phase !== 'discussion' || !bot.alive) return;
  const prompt = aiPrompt(room, bot, `نحن في الجولة ${room.round} من 3. شارك برأيك أو اسأل سؤالاً يكشف التناقضات.`);
  const result = await callAI(bot.engine, prompt, room.aiConfig);
  if (!rooms.has(room.code) || room.phase !== 'discussion') return;
  let message = result?.message;
  if (!message) {
    const fallbacks = bot.role === 'mafia'
      ? ['خلونا نركز على الأدلة بدل الاتهامات العشوائية.', 'أحس في شخص يغيّر كلامه، راجعوا الرسائل.', 'لا تستعجلوا بالحكم، نحتاج سبب واضح.']
      : ['مين عنده سبب واضح يشك في أحد؟', 'خلونا نقارن التصريحات بين الجولات.', 'أريد أسمع تفسير من اللي كان ساكت.'];
    message = fallbacks[Math.floor(Math.random() * fallbacks.length)];
  }
  chatMessage(room, bot, String(message).slice(0, 220), true);
  emitRoom(room);
}
function runBotsForDiscussion(room) {
  const bots = alivePlayers(room).filter(p => p.isBot);
  bots.forEach((bot, index) => setTimeout(() => runBotMessage(room, bot), 2500 + index * 3500));
}
async function runBotsForVoting(room) {
  const bots = alivePlayers(room).filter(p => p.isBot);
  for (const bot of bots) {
    const result = await callAI(bot.engine, aiPrompt(room, bot, 'اختر لاعباً واحداً للتصويت عليه بناءً على المحادثة.'), room.aiConfig);
    if (!rooms.has(room.code) || room.phase !== 'voting') return;
    const candidates = alivePlayers(room).filter(p => p.id !== bot.id);
    let target = candidates.find(p => p.id === result?.vote);
    if (!target && candidates.length) target = candidates[Math.floor(Math.random() * candidates.length)];
    if (target) room.votes[bot.id] = target.id;
  }
  emitRoom(room);
}

io.on('connection', socket => {
  socket.on('room:create', payload => createRoom(socket, payload || {}));
  socket.on('room:join', payload => joinRoom(socket, payload || {}));
  socket.on('room:list-request', () => socket.emit('room:list', [...rooms.values()].filter(r => !r.isPrivate && r.phase === 'lobby').map(r => ({ code: r.code, host: r.players.find(p => p.id === r.hostId)?.name || 'لاعب', count: r.players.length, max: r.maxPlayers }))));
  socket.on('room:ai-config', payload => {
    const room = roomBySocket(socket); const player = room && playerBySocket(room, socket);
    if (!room || !player || room.hostId !== player.id) return emitError(socket, 'إعدادات الذكاء الاصطناعي متاحة لمضيف الغرفة فقط.');
    if (room.phase !== 'lobby') return emitError(socket, 'يمكن تغيير مفاتيح API قبل بدء المباراة فقط.');
    room.aiConfig = cleanAiConfig(payload);
    socket.emit('room:ai-config-saved', aiStatus(room));
    emitRoom(room);
  });
  socket.on('room:add-bot', payload => {
    const room = roomBySocket(socket); const player = room && playerBySocket(room, socket);
    if (!room || !player || room.hostId !== player.id || room.phase !== 'lobby') return emitError(socket, 'إضافة الشخصيات متاحة للمضيف قبل بدء المباراة.');
    const engine = payload?.engine === 'groq' ? 'groq' : 'gemini';
    if (!hasAiKey(room, engine)) return emitError(socket, `أضف مفتاح ${engine === 'groq' ? 'Groq' : 'Gemini'} من زر إعدادات AI أعلى الصفحة أولاً.`);
    if (!addBot(room, engine)) return emitError(socket, 'الغرفة ممتلئة.');
    emitRoom(room);
  });
  socket.on('game:start', () => {
    const room = roomBySocket(socket); const player = room && playerBySocket(room, socket);
    if (!room || !player || room.hostId !== player.id || room.phase !== 'lobby') return emitError(socket, 'فقط مضيف الغرفة يستطيع بدء المباراة.');
    if (room.players.length < 4) return emitError(socket, 'نحتاج 4 لاعبين على الأقل لبدء المباراة.');
    assignRoles(room);
    room.cycle = 1;
    room.messages = [];
    systemMessage(room, 'بدأت المباراة! الأدوار سريّة. لا تكشف دورك لأحد.');
    for (const p of room.players) {
      if (!p.isBot && p.socketId) io.to(p.socketId).emit('game:role', { role: p.role, label: roleLabel(p.role), note: roleNote(p.role) });
    }
    const mafia = mafiaPlayers(room);
    mafia.forEach(p => { if (!p.isBot && p.socketId) io.to(p.socketId).emit('game:mafia-team', mafia.map(x => x.name)); });
    startDiscussionCycle(room);
  });
  socket.on('chat:send', payload => {
    const room = roomBySocket(socket); const player = room && playerBySocket(room, socket);
    if (!room || !player || room.phase !== 'discussion') return emitError(socket, 'الشات متاح أثناء جولات النقاش فقط.');
    if (!player.alive) return emitError(socket, 'لا يستطيع اللاعب المُخرج إرسال رسائل.');
    const text = String(payload?.text || '').trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!text) return;
    const last = player.lastMessageAt || 0;
    if (Date.now() - last < 650) return;
    player.lastMessageAt = Date.now();
    chatMessage(room, player, text);
    emitRoom(room);
    const bot = alivePlayers(room).filter(p => p.isBot)[Math.floor(Math.random() * Math.max(1, alivePlayers(room).filter(p => p.isBot).length))];
    if (bot && Math.random() < 0.33) setTimeout(() => runBotMessage(room, bot), 1200);
  });
  socket.on('vote:cast', payload => {
    const room = roomBySocket(socket); const player = room && playerBySocket(room, socket);
    if (!room || !player || room.phase !== 'voting') return emitError(socket, 'التصويت غير متاح الآن.');
    if (!player.alive) return emitError(socket, 'اللاعبون المُخرجون لا يصوّتون.');
    const target = room.players.find(p => p.id === payload?.targetId && p.alive && p.id !== player.id);
    if (!target) return emitError(socket, 'اختر لاعباً آخر ما زال في اللعبة.');
    room.votes[player.id] = target.id;
    systemMessage(room, `${player.name} أدلى بصوته.`);
    emitRoom(room);
    const voters = alivePlayers(room).length;
    const submitted = alivePlayers(room).filter(p => room.votes[p.id]).length;
    if (submitted >= voters) finishVoting(room);
  });
  socket.on('room:leave', () => leaveSocket(socket));
  socket.on('disconnect', () => leaveSocket(socket));
});
function roleNote(role) {
  return ({
    mafia: 'أنت من المافيا. تظاهر بأنك مواطن، ووجّه الشك بعيداً عن فريقك.',
    detective: 'أنت المحقق. حلّل أقوال اللاعبين وساعد المواطنين في كشف المافيا.',
    doctor: 'أنت الطبيب. راقب النقاش وحاول حماية فريق المواطنين بإقناعهم بالتصويت الصحيح.',
    citizen: 'أنت مواطن. استمع جيداً، اكتشف التناقضات، وصوّت ضد المافيا.'
  })[role] || '';
}
function leaveSocket(socket) {
  const room = roomBySocket(socket);
  if (!room) return;
  const player = playerBySocket(room, socket);
  socketsToRooms.delete(socket.id);
  if (player) {
    room.players = room.players.filter(p => p.id !== player.id);
    systemMessage(room, `${player.name} غادر الغرفة.`);
    if (room.hostId === player.id) {
      const next = room.players.find(p => !p.isBot);
      room.hostId = next?.id || room.players[0]?.id || null;
      if (room.hostId) systemMessage(room, `${room.players.find(p => p.id === room.hostId)?.name} أصبح مضيف الغرفة.`);
    }
  }
  if (room.players.filter(p => !p.isBot).length === 0 && room.phase === 'lobby') {
    rooms.delete(room.code);
    return;
  }
  if (room.phase !== 'lobby' && room.phase !== 'finished') {
    const winner = evaluateWinner(room);
    if (winner) finishGame(room, winner);
  }
  emitRoom(room);
}

server.listen(PORT, '0.0.0.0', () => console.log(`Mafia Online listening on ${PORT}`));
