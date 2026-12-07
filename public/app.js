const socket = io();
const $ = (id) => document.getElementById(id);
let currentRoom = null;
let myId = null;
let latestState = null;
let toastTimer = null;
let lastMessageCount = 0;
let roleModalSeen = false;
let soundEnabled = false;
const AI_STORAGE_KEY = 'mafia-online-ai-keys-v1';
function loadAiConfig() {
  try { const value = JSON.parse(localStorage.getItem(AI_STORAGE_KEY) || '{}'); return { groqKey: String(value.groqKey || ''), geminiKey: String(value.geminiKey || '') }; }
  catch { return { groqKey: '', geminiKey: '' }; }
}
function saveAiConfig(config) { try { localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(config)); } catch { toast('تعذّر حفظ الإعدادات في هذا المتصفح.'); } }
let aiConfig = loadAiConfig();

const roleInfo = {
  mafia: { name: 'مافيا', icon: '♠', note: 'أنت من المافيا. تظاهر بأنك مواطن، ووجّه الشك بعيداً عن فريقك.' },
  detective: { name: 'محقق', icon: '⌕', note: 'أنت المحقق. حلّل أقوال اللاعبين وساعد المواطنين في كشف المافيا.' },
  doctor: { name: 'طبيب', icon: '✚', note: 'أنت الطبيب. راقب النقاش وساعد فريق المواطنين في الوصول إلى التصويت الصحيح.' },
  citizen: { name: 'مواطن', icon: '♟', note: 'أنت مواطن. استمع جيداً، اكتشف التناقضات، وصوّت ضد المافيا.' }
};

function toast(message) {
  const el = $('toast'); el.textContent = message; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}
function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
function showRoom() { $('homeView').classList.add('hidden'); $('roomView').classList.remove('hidden'); }
function showHome() { $('roomView').classList.add('hidden'); $('homeView').classList.remove('hidden'); currentRoom = null; latestState = null; myId = null; roleModalSeen = false; refreshRooms(); }
function requestRooms() { socket.emit('room:list-request'); }
function refreshRooms() { requestRooms(); }
function validName() {
  const name = $('playerName').value.trim();
  if (!name) { toast('اكتب اسمك أولاً.'); $('playerName').focus(); return null; }
  return name;
}

$('createRoom').addEventListener('click', () => {
  const name = validName(); if (!name) return;
  socket.emit('room:create', { name, maxPlayers: Number($('maxPlayers').value), isPrivate: $('visibility').value === 'private', aiConfig });
});
$('joinRoom').addEventListener('click', () => {
  const name = validName(); if (!name) return;
  const code = $('roomCode').value.trim().toUpperCase();
  if (code.length !== 5) { toast('رمز الغرفة يتكوّن من 5 أحرف أو أرقام.'); return; }
  socket.emit('room:join', { name, code });
});
$('roomCode').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5); });
$('refreshRooms').addEventListener('click', refreshRooms);
$('publicRooms').addEventListener('click', e => {
  const button = e.target.closest('[data-join-code]'); if (!button) return;
  const name = validName(); if (!name) return;
  socket.emit('room:join', { name, code: button.dataset.joinCode });
});
$('copyCode').addEventListener('click', async () => {
  if (!currentRoom) return;
  try { await navigator.clipboard.writeText(currentRoom); toast('تم نسخ رمز الغرفة.'); }
  catch { toast(`رمز الغرفة: ${currentRoom}`); }
});
$('leaveRoom').addEventListener('click', () => { socket.emit('room:leave'); showHome(); toast('غادرت الغرفة.'); });
$('addBot').addEventListener('click', () => socket.emit('room:add-bot', { engine: $('botEngine').value }));
$('openAiSettings').addEventListener('click', openAiSettings);
$('closeAiSettings').addEventListener('click', closeAiSettings);
$('aiSettingsModal').addEventListener('click', e => { if (e.target.matches('[data-close-settings]')) closeAiSettings(); });
$('aiSettingsModal').addEventListener('click', e => { const btn = e.target.closest('[data-toggle-secret]'); if (!btn) return; const input = $(btn.dataset.toggleSecret); input.type = input.type === 'password' ? 'text' : 'password'; btn.textContent = input.type === 'password' ? 'إظهار' : 'إخفاء'; });
$('saveAiSettings').addEventListener('click', () => {
  aiConfig = { groqKey: $('groqApiKey').value.trim(), geminiKey: $('geminiApiKey').value.trim() };
  saveAiConfig(aiConfig); updateAiKeyStatus();
  if (currentRoom && latestState?.me?.isHost && latestState.phase === 'lobby') socket.emit('room:ai-config', aiConfig);
  closeAiSettings(); toast('تم حفظ مفاتيح AI في هذا المتصفح.');
});
$('clearAiSettings').addEventListener('click', () => {
  aiConfig = { groqKey: '', geminiKey: '' }; $('groqApiKey').value = ''; $('geminiApiKey').value = '';
  saveAiConfig(aiConfig); updateAiKeyStatus();
  if (currentRoom && latestState?.me?.isHost && latestState.phase === 'lobby') socket.emit('room:ai-config', aiConfig);
  toast('تم مسح مفاتيح AI من هذا المتصفح.');
});
$('startGame').addEventListener('click', () => socket.emit('game:start'));
$('hideRole').addEventListener('click', () => $('roleBanner').classList.add('hidden'));
$('confirmRole').addEventListener('click', () => $('roleModal').classList.add('hidden'));
$('backHome').addEventListener('click', () => { socket.emit('room:leave'); showHome(); });
$('soundToggle').addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  $('soundToggle').classList.toggle('active', soundEnabled);
  $('soundToggle').textContent = soundEnabled ? '🔊 صوت AI يعمل' : '🔈 تشغيل صوت AI';
  if (!soundEnabled && 'speechSynthesis' in window) window.speechSynthesis.cancel();
  if (soundEnabled && !('speechSynthesis' in window)) { soundEnabled = false; $('soundToggle').classList.remove('active'); $('soundToggle').textContent = 'الصوت غير مدعوم'; toast('المتصفح لا يدعم تحويل النص إلى صوت.'); return; }
  if (soundEnabled) toast('سيتم نطق رسائل شخصيات AI بصوت المتصفح عند وصولها.');
});
$('chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const text = $('chatInput').value.trim(); if (!text) return;
  socket.emit('chat:send', { text }); $('chatInput').value = '';
});
$('voteTargets').addEventListener('click', e => {
  const button = e.target.closest('[data-vote-id]'); if (!button || button.disabled) return;
  socket.emit('vote:cast', { targetId: button.dataset.voteId });
});

socket.on('connect', () => { requestRooms(); });
socket.on('disconnect', () => toast('انقطع الاتصال. نحاول إعادة الاتصال…'));
socket.on('connect_error', () => toast('تعذّر الاتصال بالسيرفر.'));
socket.on('room:entered', data => { currentRoom = data.code; $('roomCodeLabel').textContent = data.code; showRoom(); });
socket.on('room:list', rooms => renderPublicRooms(rooms));
socket.on('app:error', data => toast(data?.message || 'حدث خطأ غير متوقع.'));
socket.on('game:role', data => {
  const info = roleInfo[data.role] || roleInfo.citizen;
  $('modalRoleIcon').textContent = info.icon; $('modalRoleName').textContent = info.name; $('modalRoleText').textContent = data.note || info.note;
  $('roleIcon').textContent = info.icon; $('roleName').textContent = info.name; $('roleDescription').textContent = info.note;
  $('roleBanner').classList.remove('hidden'); $('roleModal').classList.remove('hidden'); roleModalSeen = true;
});
socket.on('game:mafia-team', names => {
  $('mafiaTeam').textContent = `فريقك السري: ${names.join('، ')}`;
  $('mafiaTeam').classList.remove('hidden');
});
socket.on('room:update', state => { latestState = state; currentRoom = state.code; renderRoom(state); });
socket.on('room:ai-config-saved', status => { toast(`تم ربط المفاتيح: ${status.groq ? 'Groq ✓' : 'Groq —'} · ${status.gemini ? 'Gemini ✓' : 'Gemini —'}`); });

function openAiSettings() {
  $('groqApiKey').value = aiConfig.groqKey;
  $('geminiApiKey').value = aiConfig.geminiKey;
  $('groqApiKey').type = 'password'; $('geminiApiKey').type = 'password';
  document.querySelectorAll('[data-toggle-secret]').forEach(button => button.textContent = 'إظهار');
  updateAiKeyStatus(); $('aiSettingsModal').classList.remove('hidden');
}
function closeAiSettings() { $('aiSettingsModal').classList.add('hidden'); }
function updateAiKeyStatus() {
  $('groqKeyStatus').textContent = `Groq: ${aiConfig.groqKey ? 'مفتاح محفوظ ✓' : 'غير مضبوط'}`;
  $('geminiKeyStatus').textContent = `Gemini: ${aiConfig.geminiKey ? 'مفتاح محفوظ ✓' : 'غير مضبوط'}`;
}
updateAiKeyStatus();

function renderPublicRooms(rooms) {
  const root = $('publicRooms');
  if (!rooms?.length) { root.innerHTML = '<div class="empty-rooms">لا توجد غرف عامة حالياً. أنشئ غرفة وادعُ أصدقاءك.</div>'; return; }
  root.innerHTML = rooms.map(room => `<div class="public-room"><div><b>${escapeText(room.host)}</b><br><span>${room.count}/${room.max} لاعبين · ${escapeText(room.code)}</span></div><button data-join-code="${escapeText(room.code)}">انضمام</button></div>`).join('');
}
function renderRoom(state) {
  showRoom(); $('roomCodeLabel').textContent = state.code;
  $('roomTitle').innerHTML = `الغرفة <em>${escapeText(state.code)}</em>`;
  $('playerCount').textContent = `${state.players.length}/${state.maxPlayers}`;
  const me = state.me;
  const isHost = Boolean(me?.isHost);
  $('hostControls').classList.toggle('hidden', !(isHost && state.phase === 'lobby'));
  $('waitingNote').classList.toggle('hidden', isHost || state.phase !== 'lobby');
  $('startGame').disabled = state.players.length < 4;
  $('startGame').title = state.players.length < 4 ? 'نحتاج 4 لاعبين على الأقل' : '';
  renderPlayers(state.players, me);
  renderChat(state.messages, me);
  renderPhase(state, me);
  const canChat = state.phase === 'discussion' && me?.alive;
  $('chatInput').disabled = !canChat; $('sendChat').disabled = !canChat;
  $('chatInput').placeholder = canChat ? 'اكتب رسالتك…' : state.phase === 'voting' ? 'التصويت جارٍ الآن…' : 'الشات غير متاح الآن';
  $('phaseEyebrow').textContent = phaseName(state.phase);
  $('roomSubtitle').textContent = state.phase === 'lobby' ? 'اجمع أصدقاءك، ثم ابدأ المباراة عندما يكتمل العدد.' : state.phase === 'finished' ? 'انتهت هذه المباراة.' : `الدورة ${state.cycle} · ${state.phase === 'discussion' ? `جولة النقاش ${state.round} من 3` : 'مرحلة التصويت'}`;
  if (me?.role && !roleModalSeen && state.phase !== 'lobby') showRoleFromState(me.role);
}
function phaseName(phase) { return ({ lobby: 'غرفة الانتظار', discussion: 'جولات النقاش', voting: 'مرحلة التصويت', finished: 'نهاية المباراة' })[phase] || ''; }
function renderPlayers(players, me) {
  $('playersList').innerHTML = players.map((p, index) => {
    const isMe = p.id === me?.id; const dead = !p.alive;
    const avatar = p.isBot ? 'AI' : (p.name.trim()[0] || '؟');
    const role = p.role ? ` · ${escapeText(roleInfo[p.role]?.name || p.role)}` : '';
    const engine = p.isBot ? `ذكاء اصطناعي ${p.engine === 'groq' ? 'Groq' : 'Gemini'}` : (p.isHost ? 'مضيف الغرفة' : 'لاعب');
    return `<div class="player-card" style="opacity:${dead ? '.5' : '1'}"><div class="player-avatar">${escapeText(avatar)}</div><div class="player-meta"><b>${escapeText(p.name)} ${isMe ? '<small>(أنت)</small>' : ''} ${p.isHost ? '<span class="host-tag">HOST</span>' : ''}</b><small>${engine}${dead ? role : ''}</small></div><span class="player-status ${dead ? 'dead' : ''}">${dead ? 'مُخرج' : 'حي'}</span></div>`;
  }).join('');
}
function renderChat(messages, me) {
  const root = $('chatMessages');
  const shouldStick = root.scrollHeight - root.scrollTop - root.clientHeight < 75;
  const visible = messages || [];
  if (!visible.length) { root.innerHTML = '<div class="chat-welcome"><span>✦</span><b>مرحباً بكم</b><p>ستظهر رسائل اللاعبين هنا عند بدء المباراة.</p></div>'; lastMessageCount = 0; return; }
  if (soundEnabled && visible.length > lastMessageCount && 'speechSynthesis' in window) {
    visible.slice(lastMessageCount).filter(msg => msg.type === 'chat' && msg.isBot).forEach(msg => {
      const utterance = new SpeechSynthesisUtterance(msg.text);
      utterance.lang = 'ar-SA'; utterance.rate = 0.94; utterance.pitch = 0.94;
      window.speechSynthesis.speak(utterance);
    });
  }
  root.innerHTML = visible.map(msg => {
    if (msg.type === 'system') return `<div class="message system">${escapeText(msg.text)}</div>`;
    const own = msg.playerId === me?.id;
    const time = new Date(msg.at).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' });
    return `<div class="message ${own ? 'own' : ''}"><div class="message-head"><b class="${msg.isBot ? 'bot-chip' : ''}">${escapeText(msg.name)}${msg.isBot ? ' · AI' : ''}</b><small>${time}</small></div><div class="message-bubble">${escapeText(msg.text)}</div></div>`;
  }).join('');
  if (shouldStick || visible.length !== lastMessageCount) root.scrollTop = root.scrollHeight;
  lastMessageCount = visible.length;
}
function renderPhase(state, me) {
  const lobby = state.phase === 'lobby';
  $('lobbyArt').classList.toggle('hidden', !lobby);
  $('phaseProgress').classList.toggle('hidden', state.phase !== 'discussion' && state.phase !== 'voting');
  $('timerBox').classList.toggle('hidden', lobby || state.phase === 'finished');
  $('votingArea').classList.toggle('hidden', state.phase !== 'voting');
  $('finishedArea').classList.toggle('hidden', state.phase !== 'finished');
  $('mafiaTeam').classList.toggle('hidden', !(me?.role === 'mafia' || $('mafiaTeam').textContent));
  $('gameLabel').textContent = lobby ? 'مرحلة الانتظار' : state.phase === 'discussion' ? `الدورة ${state.cycle} · الجولة ${state.round}/3` : state.phase === 'voting' ? 'حان وقت القرار' : 'النتيجة النهائية';
  $('gameTitle').textContent = lobby ? 'المدينة نائمة' : state.phase === 'discussion' ? 'من يقول الحقيقة؟' : state.phase === 'voting' ? 'صوّت قبل انتهاء الوقت' : 'انكشف المستور';
  if (state.phase === 'discussion' || state.phase === 'voting') {
    const active = state.phase === 'voting' ? 4 : state.round;
    document.querySelectorAll('.progress-step').forEach((step, i) => {
      step.classList.toggle('active', i + 1 === active);
      step.classList.toggle('done', i + 1 < active);
    });
  }
  if (state.phase === 'voting') renderVoteTargets(state, me);
  if (state.phase === 'finished') {
    $('winnerTitle').textContent = state.winner === 'mafia' ? 'فازت المافيا' : 'فاز المواطنون';
    $('winnerText').textContent = state.resultText || '';
  }
  updateTimer(state);
}
function renderVoteTargets(state, me) {
  const alive = state.players.filter(p => p.alive && p.id !== me?.id);
  const alreadyVoted = Boolean(state.myVote);
  $('voteTargets').innerHTML = alive.map(p => {
    const selected = state.myVote === p.id; const count = state.voteCounts?.[p.id] || 0;
    const disabled = !me?.alive;
    return `<button class="vote-target ${selected ? 'selected' : ''}" data-vote-id="${escapeText(p.id)}" ${disabled ? 'disabled' : ''}><span>${escapeText(p.name)}${p.isBot ? ' · AI' : ''}</span><small>${count ? `${count} صوت` : selected ? 'صوتك' : 'تصويت'}</small></button>`;
  }).join('');
  $('voteStatus').textContent = !me?.alive ? 'تم إخراجك، لا يمكنك التصويت.' : alreadyVoted ? 'تم تسجيل صوتك. يمكنك تغييره قبل انتهاء الوقت.' : 'لم تصوّت بعد. اختر لاعباً.';
}
function updateTimer(state) {
  if (!state.deadline || state.phase === 'lobby' || state.phase === 'finished') return;
  const seconds = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
  $('timerValue').textContent = `00:${String(seconds).padStart(2, '0')}`;
}
setInterval(() => { if (latestState) updateTimer(latestState); }, 250);
function showRoleFromState(role) {
  const info = roleInfo[role] || roleInfo.citizen;
  $('roleIcon').textContent = info.icon; $('roleName').textContent = info.name; $('roleDescription').textContent = info.note;
  $('roleBanner').classList.remove('hidden');
}

// The public room browser refreshes periodically; the room itself is kept alive by the server.
setInterval(() => { if (!currentRoom) requestRooms(); }, 7000);
