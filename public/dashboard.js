let token = '';
let socket = null;
let selectedId = '';
let lastSeq = 0;
let generation = 0;
const el = id => document.getElementById(id);
function report(error) { el('error').textContent = error.message || String(error); }
function run(action) { return (...args) => Promise.resolve().then(() => action(...args)).catch(report); }
function node(tag, text) { const item = document.createElement(tag); item.textContent = text; return item; }
function button(text, action) { const item = node('button', text); item.type = 'button'; item.onclick = run(action); return item; }
async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || 'Request failed');
  return result;
}
async function refreshDashboard() {
  const current = generation;
  const [data, notifications] = await Promise.all([api('/sessions?status=all&limit=200'), api('/notifications')]);
  if (current !== generation) return;
  el('sessions').replaceChildren();
  if (!data.sessions.length) el('sessions').textContent = 'No sessions yet. Create a session through your connected agent.';
  for (const session of data.sessions) {
    const row = node('div', ''); row.className = 'item';
    row.append(button(session.title || session.sessionId, () => selectSession(session.sessionId)));
    row.append(node('p', `${session.status} · ${session.participantCount} participants · Owner: ${session.ownerUserId}`));
    row.append(node('small', `${session.sessionId} · Updated ${new Date(session.updatedAt).toLocaleString()}`));
    el('sessions').append(row);
  }
  el('notifications').replaceChildren();
  for (const notification of notifications) {
    const row = node('div', `${notification.type} · ${notification.createdAt || notification.created_at || ''} `);
    row.className = 'item';
    row.append(button('View session', () => selectSession(notification.sessionId || notification.session_id)));
    el('notifications').append(row);
  }
  if (!notifications.length) el('notifications').textContent = 'No notifications.';
}
function appendEvent(event) {
  if (event.sessionId && event.sessionId !== selectedId) return;
  if (event.sequence && event.sequence <= lastSeq) return;
  if (event.sequence) lastSeq = event.sequence;
  el('events').textContent += JSON.stringify(event) + '\n';
}
async function subscribe() {
  if (!selectedId || !socket?.connected) return;
  const sid = selectedId;
  const response = await socket.timeout(10000).emitWithAck('subscribe_session', { sessionId: sid, afterSequence: lastSeq });
  if (sid !== selectedId) return;
  if (!response.ok) throw new Error(response.error || 'Subscription failed');
  (response.replay || []).forEach(appendEvent);
  await refreshSnapshot(sid);
}
async function selectSession(sid) {
  if (selectedId && socket) socket.emit('unsubscribe_session', { sessionId: selectedId });
  selectedId = sid; lastSeq = 0;
  el('events').textContent = ''; el('questions').textContent = 'Loading…';
  el('details').textContent = 'Loading…';
  el('error').textContent = '';
  await refreshSnapshot(sid);
  await subscribe();
}
async function refreshSnapshot(sid) {
  const current = generation;
  const snapshot = await api('/sessions/' + encodeURIComponent(sid));
  if (sid !== selectedId || current !== generation) return;
  el('selected').textContent = snapshot.title || snapshot.id;
  el('details').textContent = `${snapshot.status} · Owner: ${snapshot.ownerUserId} · ${snapshot.participants.length} participants · ${snapshot.subscriptions.length} subscribers`;
  for (const participant of snapshot.participants) {
    el('details').append(node('p', `${participant.agent_name} (${participant.role}) · ${participant.user_id}`));
  }
  el('questions').replaceChildren();
  if (!snapshot.pendingQuestions.length) el('questions').textContent = 'No pending questions.';
  for (const question of snapshot.pendingQuestions) {
    const row = node('div', ''); row.className = 'item';
    row.append(node('strong', question.prompt), node('p', `${question.status} · Version ${question.version}`));
    const answer = document.createElement('input'); answer.placeholder = 'Answer / proposal'; answer.setAttribute('aria-label', 'Answer for ' + question.prompt);
    const act = async (suffix, body) => {
      await api(`/sessions/${encodeURIComponent(sid)}/questions/${encodeURIComponent(question.id)}/${suffix}`, 'POST', body);
      await refreshSnapshot(sid);
    };
    row.append(button('Ask team', () => act('open-to-team', {})), answer,
      button('Propose', () => act('proposals', { answer: { text: answer.value } })),
      button('Send final answer', () => act('answer', { answer: { text: answer.value }, expectedVersion: question.version })));
    el('questions').append(row);
  }
}
el('login').onsubmit = run(async event => {
  // Prevent default synchronously in the wrapper below.
  generation++; socket?.disconnect(); socket = null; selectedId = ''; lastSeq = 0;
  token = el('token').value.trim();
  el('dashboard').hidden = true; el('error').textContent = ''; el('status').textContent = 'Authenticating…';
  el('events').textContent = ''; el('details').textContent = 'Select a session.';
  el('questions').textContent = 'Select a session.'; el('selected').textContent = 'Session details';
  try {
    const { user, members, realtimePath } = await api('/me');
    el('identity').textContent = `${user.name} · ${user.userId} · Team: ${user.teamId}`;
    el('members').textContent = 'Team members: ' + members.map(member => member.name).join(', ');
    await refreshDashboard();
    el('dashboard').hidden = false;
    socket = io({ path: realtimePath, auth: { token } });
    socket.on('connect', run(async () => { el('status').textContent = 'Connected'; await subscribe(); }));
    socket.on('disconnect', () => { el('status').textContent = 'Disconnected'; });
    socket.on('connect_error', error => { el('status').textContent = 'Connection failed'; report(error); });
    socket.on('session_event', run(async event => {
      appendEvent(event);
      if (event.sessionId === selectedId) await refreshSnapshot(selectedId);
      await refreshDashboard();
    }));
    socket.on('notification_created', run(refreshDashboard));
  } catch (error) { token = ''; el('status').textContent = 'Authentication or loading failed'; throw error; }
});
const login = el('login').onsubmit;
el('login').onsubmit = event => { event.preventDefault(); login(event); };
el('refresh').onclick = run(async () => { el('error').textContent = ''; await refreshDashboard(); if (selectedId) await refreshSnapshot(selectedId); });
