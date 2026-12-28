import { piece, NAMES } from '/pieces.js';

const $ = (id) => document.getElementById(id);
const nameOf = (color) => state.names?.[color] ?? PLAYER[state.seats[color]];
const PLAYER = { you: 'You', claude: 'Claude', stockfish: 'Stockfish' };
const FILES = 'abcdefgh';
let state = null, selected = null, flipped = false, manualFlip = false, deadline = null, receivedAt = 0, seenAt = null, drag = null;

const squares = Array.from({ length: 64 }, () => {
  const b = document.createElement('button');
  b.type = 'button';
  $('board').append(b);
  return b;
});
for (const select of $('setup').querySelectorAll('.seats select'))
  select.innerHTML = Object.entries(PLAYER).map(([v, n]) => `<option value="${v}">${n}</option>`).join('');

async function post(path, data) {
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!res.ok) showError((await res.json()).error);
  } catch { showError('Game server is not responding. Run "npm start" in the project folder.'); }
}
let errorUntil = 0;
function showError(text) {
  // Updates arrive constantly; leave a message up long enough to read.
  if (!text && Date.now() < errorUntil) return;
  errorUntil = text ? Date.now() + 5000 : 0;
  $('error').textContent = text ?? '';
  $('error').hidden = !text;
}

function pieces(fen) {
  const map = {};
  fen.split(' ')[0].split('/').forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += +ch;
      else map[FILES[f++] + (8 - r)] = { color: ch === ch.toUpperCase() ? 'w' : 'b', type: ch.toLowerCase() };
    }
  });
  return map;
}

function drawBoard() {
  const map = pieces(state.fen);
  const targets = new Set(state.legal.filter((m) => m.from === selected).map((m) => m.to));
  const movable = new Set(state.legal.map((m) => m.from));
  squares.forEach((el, i) => {
    const col = i % 8, row = Math.floor(i / 8);
    const f = flipped ? 7 - col : col, r = flipped ? row + 1 : 8 - row;
    const name = FILES[f] + r, p = map[name];
    el.dataset.sq = name;
    el.className = 'sq';
    el.classList.toggle('dark', (f + r) % 2 === 1);
    el.classList.toggle('last', name === state.last?.from || name === state.last?.to);
    el.classList.toggle('sel', name === selected);
    el.classList.toggle('target', targets.has(name));
    el.classList.toggle('mine', movable.has(name));
    el.classList.toggle('check', state.check && p?.type === 'k' && p.color === state.turn);
    el.setAttribute('aria-label', `${name}${p ? `, ${p.color === 'w' ? 'white' : 'black'} ${NAMES[p.type]}` : ''}${targets.has(name) ? ', legal move' : ''}`);
    el.innerHTML = (p ? piece(p.color, p.type) : '')
      + (row === 7 ? `<i class="f">${FILES[f]}</i>` : '') + (col === 0 ? `<i class="r">${r}</i>` : '');
  });
  drawRatings();
}

function slide({ from, to }) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const at = (n) => squares.find((s) => s.dataset.sq === n);
  const a = at(from).getBoundingClientRect(), b = at(to).getBoundingClientRect();
  // Lift the piece out of its square so it stays above the others while it travels.
  at(to).style.zIndex = 4;
  const anim = at(to).querySelector('.piece')?.animate(
    [{ transform: `translate(${a.x - b.x}px, ${a.y - b.y}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
  if (anim) anim.onfinish = anim.oncancel = () => { at(to).style.zIndex = ''; };
}

const START = { q: 1, r: 2, b: 2, n: 2, p: 8 }, WORTH = { q: 9, r: 5, b: 3, n: 3, p: 1 };
// What this side has captured, worked out from the pieces the other side no longer has.
function captured(color) {
  const now = { w: { ...START }, b: { ...START } };
  for (const c of 'wb') for (const t in START) now[c][t] = 0;
  for (const p of Object.values(pieces(state.fen))) if (p.type !== 'k') now[p.color][p.type] += 1;
  const enemy = color === 'w' ? 'b' : 'w';
  // Extra pieces came from promoted pawns, so those pawns were not captured.
  const promoted = Object.keys(START).reduce((n, t) => n + (t === 'p' ? 0 : Math.max(0, now[enemy][t] - START[t])), 0);
  const worth = (c) => Object.keys(WORTH).reduce((n, t) => n + now[c][t] * WORTH[t], 0);
  const lead = worth(color) - worth(enemy);
  let html = '';
  const names = [];
  for (const t of ['p', 'n', 'b', 'r', 'q']) {
    const n = Math.max(0, START[t] - now[enemy][t] - (t === 'p' ? promoted : 0));
    for (let i = 0; i < n; i++) html += piece(enemy, t).replace('class="piece', `class="${i === 0 && html ? 'next ' : ''}piece`);
    if (n) names.push(`${n} ${NAMES[t]}${n > 1 ? 's' : ''}`);
  }
  const label = names.length ? `Captured ${names.join(', ')}` : 'No captures';
  return `<span class="taken" role="img" aria-label="${label}${lead > 0 ? `, ahead by ${lead}` : ''}">${html}${lead > 0 ? `<b>+${lead}</b>` : ''}</span>`;
}

function plate(el, color) {
  const who = state.seats[color];
  el.className = `player ${color}`;
  el.classList.toggle('on', !state.result && state.turn === color);
  const detail = who === 'stockfish' ? (state.engine.full ? 'Full strength' : `${state.engine.elo} Elo`)
    : who === 'claude' && state.model ? `${state.effort && state.effort !== 'none' ? `${state.effort} effort, ` : ''}${state.help === false ? 'no engine' : 'with engine'}`
      : color === 'w' ? 'White' : 'Black';
  el.dataset.color = color;
  el.innerHTML = `<span class="avatar ${who}" aria-hidden="true">${nameOf(color)[0]}</span><span class="who"><span class="name"><strong>${nameOf(color)}</strong><span class="detail">${detail}</span></span>${captured(color)}</span><span class="move"></span><time></time>`;
}

const RATING = {
  brilliant: ['Brilliant', '!!'], great: ['Great move', '!'], best: ['Best move', 'star'], excellent: ['Excellent', 'tick'], good: ['Good', 'tick'],
  inaccuracy: ['Inaccuracy', '?!'], mistake: ['Mistake', '?'], blunder: ['Blunder', '??'],
};
const SHAPE = {
  star: '<path d="M10 3.800l1.900 3.900 4.300.6-3.100 3 .7 4.300-3.800-2-3.800 2 .7-4.300-3.100-3 4.300-.6z"/>',
  tick: '<path d="M8.700 14.300l-3.900-3.900 1.600-1.600 2.300 2.300 4.900-5 1.600 1.600z"/>',
};
const percent = (n) => (n == null ? '' : n.toFixed(1));
const ratingIcon = (quality, className) => {
  const [name, mark] = RATING[quality];
  return `<svg class="${className} ${quality}" viewBox="0 0 20 20" role="img" aria-label="${name}"><circle cx="10" cy="10" r="10"/>${SHAPE[mark] ?? `<text x="10" y="14.300">${mark}</text>`}</svg>`;
};

// Ratings arrive a moment after the move, so they are drawn apart from the board itself.
function drawRatings() {
  for (const old of document.querySelectorAll('.badge')) old.remove();
  const recent = state.recent ?? [], quality = state.quality ?? [];
  const latest = recent.at(-1);
  $('verdict').hidden = !state.bar || !RATING[latest?.quality];
  $('tally').hidden = !state.bar || !quality.some((q) => RATING[q]);
  if (!state.bar) return;
  recent.forEach((m, i) => {
    // A piece just captured on its square has no badge of its own.
    if (!RATING[m.quality] || (i === 0 && recent.length > 1 && latest.to === m.to)) return;
    squares.find((s) => s.dataset.sq === m.to)?.insertAdjacentHTML('beforeend', ratingIcon(m.quality, 'badge'));
  });
  if (RATING[latest?.quality]) $('verdict').innerHTML = `${ratingIcon(latest.quality, 'icon')}<span>${state.san.at(-1)}: ${RATING[latest.quality][0].toLowerCase()}</span>`;
  const count = (q, side) => quality.filter((x, i) => x === q && i % 2 === side).length;
  $('tally').innerHTML = `<tr><th>Ratings</th><th>${nameOf('w')}</th><th>${nameOf('b')}</th></tr>`
    + Object.keys(RATING).filter((q) => quality.includes(q))
      .map((q) => `<tr><td>${ratingIcon(q, 'icon')} ${RATING[q][0]}</td><td>${count(q, 0)}</td><td>${count(q, 1)}</td></tr>`).join('')
    + `<tr><td>Accuracy</td><td>${percent(state.accuracy?.w)}</td><td>${percent(state.accuracy?.b)}</td></tr>`;
}

const clockText = (ms) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600);
  return `${h ? `${h}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const spent = (ms) => (ms < 9950 ? `${(ms / 1000).toFixed(1)}s` : ms < 60_000 ? `${Math.round(ms / 1000)}s` : clockText(ms));

// Runs several times a second between server updates.
function tick() {
  const passed = state.ticking && !state.result ? Date.now() - receivedAt : 0;
  for (const id of ['top', 'bottom']) {
    const { color } = $(id).dataset, mine = !state.result && color === state.turn;
    const onMove = state.turnMs + passed;
    // With a clock: time left. Without one: total time used so far.
    const total = state.clock ? Math.max(0, state.clock[color] - (mine && state.clock.live ? passed : 0))
      : state.times.filter((_, i) => (i % 2 ? 'b' : 'w') === color).reduce((a, b) => a + b, 0) + (mine ? onMove : 0);
    const time = $(id).querySelector('time');
    time.textContent = clockText(total);
    time.classList.toggle('low', Boolean(state.clock) && total < 60_000);
    $(id).querySelector('.move').textContent = mine ? `${state.paused ? 'Paused at' : 'This move'} ${clockText(onMove)}` : '';
  }
}

// White's share of the bar follows winning chances, so +1 matters more than +9 to +10.
function drawBar() {
  $('showBar').checked = state.bar;
  $('bar').hidden = !state.bar;
  if (!state.bar) return;
  const e = state.eval, r = state.result;
  let share = 50, label = '', spoken = 'Analysing';
  if (r) {
    share = r.winner === 'w' ? 100 : r.winner === 'b' ? 0 : 50;
    label = r.winner === 'w' ? '1-0' : r.winner === 'b' ? '0-1' : '\u00bd';
    spoken = `Result ${label}`;
  } else if (e?.mate !== undefined) {
    share = e.mate > 0 ? 100 : 0;
    label = `M${Math.abs(e.mate)}`;
    spoken = `${e.mate > 0 ? 'White' : 'Black'} mates in ${Math.abs(e.mate)}`;
  } else if (e) {
    share = Math.min(97, Math.max(3, 100 / (1 + Math.exp(-0.00368208 * e.cp))));
    const pawns = Math.abs(e.cp / 100);
    label = (e.cp > 0 ? '+' : e.cp < 0 ? '\u2212' : '') + pawns.toFixed(pawns >= 10 ? 0 : 1);
    spoken = `Evaluation ${label}`;
  }
  $('fill').style.height = `${share}%`;
  $('bar').classList.toggle('flipped', flipped);
  $('bar').setAttribute('aria-label', `Analysis bar. ${spoken}`);
  // The number sits at the better side's end, on that side's color.
  const white = share >= 50;
  $('score').textContent = label;
  $('score').classList.toggle('light', !white);
  $('score').classList.toggle('high', white === flipped);
}

function statusText() {
  if (state.result) {
    const { winner, reason } = state.result;
    const who = winner && state.seats[winner];
    const head = winner ? `${nameOf(winner)} ${who === 'you' ? 'win' : 'wins'} by ${reason}.` : `Draw by ${reason}.`;
    if (deadline === null) return state.tournament?.done ? `${head} Tournament finished.` : head;
    return `${head} Next game in ${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}.`;
  }
  if (state.paused) return 'Paused. Press Resume clock to continue.';
  const check = state.check ? ' Check.' : '';
  if (state.toMove === 'you') return `Your move.${check}`;
  if (state.toMove === 'claude') {
    return seenAt && Date.now() - seenAt < 300_000
      ? `${nameOf(state.turn)} is thinking.${check}` : 'Waiting for Claude. Ask it in Claude Code to play its move.';
  }
  return `Stockfish is thinking.${check}`;
}

const escape = (text) => { const el = document.createElement('i'); el.textContent = text; return el.innerHTML; };
function drawTournament() {
  const t = state.tournament, running = Boolean(t?.active);
  const player = t?.model ? ` Played by ${t.model}, ${t.effort} effort.` : '';
  $('cupText').textContent = !t ? 'Claude plays Stockfish at each level in turn, swapping colors every game.'
    : t.done ? `${t.name} (#${t.id}): finished, ${t.total} games.${player}`
      : running ? `${t.name} (#${t.id}): game ${Math.min(t.played + (state.result ? 0 : 1), t.total)} of ${t.total}, Stockfish at ${t.current === 'full' ? 'full strength' : t.current}. Claude plays ${t.help === false ? 'without' : 'with'} its search engine.${player}`
        : `${t.name} (#${t.id}): left after ${t.played} of ${t.total} games.${player}`;
  $('cupTable').hidden = !t;
  if (t) $('cupTable').innerHTML = '<tr><th>Elo</th><th>Won</th><th>Drawn</th><th>Lost</th><th>Score</th></tr>'
    + t.levels.map((l) => `<tr class="${running && l.elo === t.current ? 'now' : ''}"><td>${l.elo === 'full' ? 'Full strength' : l.elo}</td><td>${l.wins}</td><td>${l.draws}</td><td>${l.losses}</td><td>${l.points}/${l.played}</td></tr>`).join('');
  $('cupButton').hidden = !running;
  $('cupForm').hidden = running;
  const list = state.tournaments ?? [];
  const listHtml = list.length ? '<tr><th>Name</th><th>Played</th><th>Points</th><th></th></tr>' + list.map((x) => `<tr><td>${escape(x.name)} <small>#${x.id}</small></td><td>${x.played}/${x.total}</td><td>${x.points}</td><td>${x.status === 'paused' && !running ? `<button type="button" data-continue="${x.id}">Continue</button>` : x.played ? `<a href="/games.pgn?tournament=${x.id}" download>PGN</a>` : ''}</td></tr>`).join('') : '<tr><td>None yet.</td></tr>';
  if ($('cupList').dataset.html !== listHtml) $('cupList').innerHTML = $('cupList').dataset.html = listHtml;
  for (const el of $('setup').elements) el.disabled = running;
  $('engine').disabled = running;
  $('locked').hidden = !running;
}

function drawSide() {
  drawBar();
  drawRatings();
  drawTournament();
  plate($('top'), flipped ? 'w' : 'b');
  plate($('bottom'), flipped ? 'b' : 'w');
  tick();
  $('status').textContent = statusText();
  $('pause').textContent = state.paused ? 'Resume clock' : 'Pause clock';
  $('pause').disabled = Boolean(state.result);
  $('comment').textContent = state.comment ? `${nameOf(state.seats.w === 'claude' ? 'w' : 'b')}: ${state.comment}` : '';
  $('comment').hidden = !state.comment;
  const t = state.tokens, n = (x) => x.toLocaleString('en-US');
  $('tokens').hidden = !t;
  if (t) $('tokens').textContent = `Tokens this game: ${n(t.total)}. Output ${n(t.output)} (thinking ${n(t.thinking)}), new input ${n(t.input)}, cached input ${n(t.cached)}.`;
  const rows = [];
  state.san.forEach((san, i) => {
    if (i % 2 === 0) rows.push(`<li><span>${i / 2 + 1}.</span>`);
    const q = state.bar && ['brilliant', 'great', 'inaccuracy', 'mistake', 'blunder'].includes(state.quality?.[i]) ? ratingIcon(state.quality[i], 'icon') : '';
    rows[rows.length - 1] += `<span class="m ${i === state.san.length - 1 ? 'now' : ''}">${q}${san}<small>${spent(state.times[i])}</small></span>`;
  });
  const html = rows.join('') || '<li class="empty">No moves yet. White starts.</li>';
  // Redraw only on change, so scrolling back through the moves is not interrupted.
  if (html !== movesHtml) {
    const added = state.san.length !== movesShown;
    $('moves').innerHTML = movesHtml = html;
    movesShown = state.san.length;
    if (added) $('moves').scrollTop = $('moves').scrollHeight;
  }
  $('resign').disabled = Boolean(state.result) || !Object.values(state.seats).includes('you');
  if (document.activeElement !== $('elo')) $('elo').value = state.engine.elo;
  $('eloOut').textContent = state.engine.full ? 'unlimited' : $('elo').value;
  $('full').checked = state.engine.full;
  $('elo').disabled = state.engine.full;
  const standing = (state.standings ?? []).map((p) => `<tr><td>${p.player}</td><td>${p.wins}</td><td>${p.draws}</td><td>${p.losses}</td><td>${p.points}/${p.games}</td><td>${percent(p.accuracy)}</td></tr>`);
  $('scores').innerHTML = standing.length ? `<tr><th>Player</th><th>Won</th><th>Drawn</th><th>Lost</th><th>Score</th><th>Accuracy</th></tr>${standing.join('')}` : '<tr><td>No finished games yet.</td></tr>';
}

function receive(next) {
  const prev = state;
  state = next;
  receivedAt = Date.now();
  deadline = next.restartIn === null ? null : Date.now() + next.restartIn;
  seenAt = next.claudeSeenAgo === null ? null : Date.now() - next.claudeSeenAgo;
  if (!prev) {
    $('setup').elements.time.value = next.timeControl;
    $('setup').elements.help.checked = next.helpSetting !== false;
    const cup = $('cupForm').elements;
    cup.time.innerHTML = $('setup').elements.time.innerHTML;
    cup.time.value = '5+0';
    cup.levels.value = next.defaults.levels.join(', ');
    cup.perLevel.value = next.defaults.perLevel;
  }
  const newGame = prev?.game !== next.game;
  if (newGame) {
    manualFlip = false;
    $('setup').elements.w.value = next.seats.w;
    $('setup').elements.b.value = next.seats.b;
  }
  if (!manualFlip) flipped = next.seats.b === 'you' && next.seats.w !== 'you';
  // Presence pings also arrive here, so only reset the board when the position changed.
  if (newGame || prev.san.length !== next.san.length || prev.paused !== next.paused || next.result) {
    selected = null; endDrag();
    if ($('promo').open) $('promo').close();
    drawBoard();
    if (!newGame && prev.san.length !== next.san.length && next.last && dropped !== next.last.to) slide(next.last);
    dropped = null;
  }
  showError(next.error);
  drawSide();
}

let dropped = null, movesHtml = '', movesShown = -1;
function tryMove(from, to, viaDrag) {
  const options = state.legal.filter((m) => m.from === from && m.to === to);
  if (!options.length) return false;
  const send = (promotion) => { dropped = viaDrag ? to : null; post('/api/you/move', { game: state.game, from, to, promotion }); };
  if (options[0].promotion) {
    $('promo').innerHTML = ['q', 'r', 'b', 'n'].map((t) => `<button type="button" value="${t}" aria-label="${NAMES[t]}">${piece(state.turn, t)}</button>`).join('');
    $('promo').onclick = (e) => { const b = e.target.closest('button'); $('promo').close(); if (b) send(b.value); };
    $('promo').showModal();
  } else send();
  return true;
}

const tabs = [...document.querySelectorAll('[role=tab]')];
function openTab(tab) {
  for (const t of tabs) {
    t.setAttribute('aria-selected', t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = t !== tab;
  }
  if (tab.id === 'tab-game') $('moves').scrollTop = $('moves').scrollHeight;
}
for (const tab of tabs) {
  tab.onclick = () => openTab(tab);
  tab.onkeydown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  };
}

function choose(sq) {
  if (selected && selected !== sq && tryMove(selected, sq, false)) return;
  selected = selected !== sq && state.legal.some((m) => m.from === sq) ? sq : null;
  drawBoard();
}

function endDrag() {
  if (!drag) return;
  drag.svg.style.transform = '';
  drag.el.style.zIndex = '';
  drag = null;
}
let swallowClick = false;
$('board').addEventListener('pointerdown', (e) => {
  swallowClick = false;
  const el = e.target.closest('.sq');
  if (e.button || !state || !el || !state.legal.some((m) => m.from === el.dataset.sq)) return;
  drag = { from: el.dataset.sq, el, x: e.clientX, y: e.clientY, moved: false, svg: el.querySelector('.piece') };
});
addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 6) return;
  if (!drag.moved) {
    drag.moved = true;
    selected = drag.from;
    drawBoard();
    drag.svg = drag.el.querySelector('.piece');
    drag.el.style.zIndex = 5;
  }
  drag.svg.style.transform = `translate(${dx}px, ${dy}px)`;
});
addEventListener('pointerup', (e) => {
  if (!drag) return;
  const { from, moved } = drag;
  endDrag();
  if (!moved) return;
  swallowClick = true;
  const to = document.elementFromPoint(e.clientX, e.clientY)?.closest('.sq')?.dataset.sq;
  if (to && to !== from) tryMove(from, to, true);
  selected = null;
  drawBoard();
});
addEventListener('pointercancel', endDrag);
$('board').addEventListener('click', (e) => {
  const el = e.target.closest('.sq');
  if (swallowClick) { swallowClick = false; return; }
  if (el && state) choose(el.dataset.sq);
});

$('flip').onclick = () => { flipped = !flipped; manualFlip = true; drawBoard(); drawSide(); };
$('resign').onclick = () => { if (confirm('Resign this game?')) post('/api/you/resign', { game: state.game }); };
$('setup').onsubmit = (e) => {
  e.preventDefault();
  if (state.san.length && !state.result && !confirm('Abandon the current game? It will not be scored.')) return;
  post('/api/new', { seats: { w: e.target.elements.w.value, b: e.target.elements.b.value }, time: e.target.elements.time.value, help: e.target.elements.help.checked });
  openTab(tabs[0]);
};
$('elo').oninput = () => { $('eloOut').textContent = $('elo').value; };
$('elo').onchange = () => post('/api/engine', { elo: +$('elo').value });
$('full').onchange = () => post('/api/engine', { full: $('full').checked });

const midGame = () => state.san.length && !state.result;
$('cupButton').onclick = () => {
  if (midGame() && !confirm('Leave now? The current game is dropped and replayed when you continue. To take a break, use Pause clock instead.')) return;
  post('/api/tournament', { action: 'leave' });
};
const dropOk = () => !midGame() || confirm('Abandon the current game? It will not be scored.');
$('cupForm').onsubmit = (e) => {
  e.preventDefault();
  if (!dropOk()) return;
  const { name, levels, perLevel, time, help } = e.target.elements;
  post('/api/tournament', {
    action: 'start', name: name.value, perLevel: +perLevel.value, time: time.value, help: help.checked,
    levels: levels.value.split(/[\s,]+/).filter(Boolean).map((l) => (/^\d+$/.test(l) ? +l : l.toLowerCase())),
  });
};
$('cupList').onclick = (e) => {
  const id = e.target.closest('[data-continue]')?.dataset.continue;
  if (id && dropOk()) post('/api/tournament', { action: 'continue', id: +id });
};
$('showBar').onchange = () => post('/api/bar', { on: $('showBar').checked });

$('pause').onclick = () => post('/api/pause', { on: !state.paused });

setInterval(() => { if (state) { tick(); if (!state.error && errorUntil && Date.now() > errorUntil) showError(null); const t = statusText(); if ($('status').textContent !== t) $('status').textContent = t; } }, 250);

(function connect() {
  const ws = new WebSocket(`ws://${location.host}`);
  ws.onopen = () => { errorUntil = 0; };
  ws.onmessage = (e) => receive(JSON.parse(e.data));
  ws.onclose = () => { showError('Lost connection to the game server. Reconnecting.'); setTimeout(connect, 1000); };
})();
