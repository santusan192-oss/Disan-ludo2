const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const PUB = __dirname;
const FILES = new Set(['index.html','icon.svg','icon-192.png','icon-512.png','logo.svg','logo.png','manifest.json']);
const MIME = { '.html': 'text/html;charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };
const OFF = [0, 13, 26, 39];                       // start cell of each colour on the 52-cell loop
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const ORDER = [0, 2, 1, 3];                        // 2 players sit opposite each other
const abs = (s, p) => (OFF[s] + p - 1) % 52;
const rnd = n => Math.floor(Math.random() * n);
const rooms = new Map();

const srv = http.createServer((q, r) => {
  let f = q.url.split('?')[0];
  if (f === '/') f = '/index.html';
  const p = path.join(PUB, path.normalize(f));
  if (!FILES.has(path.basename(p)) || !fs.existsSync(p)) { r.writeHead(404); return r.end('Not found'); }
  r.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(r);
});
const wss = new WebSocketServer({ server: srv });

const act = R => R.players.filter(p => !p.left);
const movable = (R, s, d) => R.tok[s].map((p, i) => (p === 0 ? d === 6 : p + d <= 57) ? i : -1).filter(i => i >= 0);
const fresh = () => [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];

function pub(R, msg) {
  const m = JSON.stringify({
    t: 'state', room: R.code, phase: R.phase, turn: R.turn, dice: R.dice, mv: R.mv, tok: R.tok,
    host: R.host, winner: R.winner, msg: msg || '',
    players: R.players.map(p => ({ id: p.id, name: p.name, seat: p.seat, left: !!p.left }))
  });
  R.players.forEach(p => p.ws.readyState === 1 && p.ws.send(m));
}
function next(R) {
  const seats = act(R).map(p => p.seat);
  for (let i = 1; i <= 4; i++) { const s = (R.turn + i) % 4; if (seats.includes(s)) { R.turn = s; break; } }
  R.phase = 'roll'; R.dice = 0; R.mv = [];
}

wss.on('connection', ws => {
  let R = null, me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'join') {
      if (R) return;
      const code = String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (!code) return;
      let room = rooms.get(code);
      if (!room) {
        room = { code, players: [], phase: 'lobby', turn: 0, dice: 0, mv: [], tok: fresh(), winner: -1, host: null };
        rooms.set(code, room);
      }
      const seat = ORDER.find(s => !room.players.some(p => p.seat === s));
      if (room.phase !== 'lobby' || seat === undefined) {
        ws.send(JSON.stringify({ t: 'err', msg: room.phase !== 'lobby' ? 'That game has already started.' : 'Room is full (max 4 players).' }));
        return;
      }
      R = room;
      me = { id: Math.random().toString(36).slice(2, 8), ws, seat, name: String(m.name || 'Player').slice(0, 12) };
      R.players.push(me);
      if (!R.host) R.host = me.id;
      ws.send(JSON.stringify({ t: 'welcome', id: me.id }));
      pub(R, me.name + ' joined');
      return;
    }
    if (!R || !me) return;

    if (m.t === 'sig') {                           // WebRTC voice signalling relay
      const o = R.players.find(p => p.id === m.to);
      if (o && o.ws.readyState === 1) o.ws.send(JSON.stringify({ t: 'sig', from: me.id, data: m.data }));
      return;
    }
    if (m.t === 'start' && R.phase === 'lobby' && me.id === R.host && R.players.length > 1) {
      R.phase = 'roll'; R.turn = Math.min(...R.players.map(p => p.seat)); pub(R, 'Game started!'); return;
    }
    if (m.t === 'again' && R.phase === 'over' && me.id === R.host) {
      R.tok = fresh(); R.winner = -1; R.turn = Math.min(...act(R).map(p => p.seat)); R.phase = 'roll'; R.dice = 0; R.mv = [];
      pub(R, 'New game!'); return;
    }
    if (R.turn !== me.seat) return;

    if (m.t === 'roll' && R.phase === 'roll') {
      R.dice = 1 + rnd(6);
      R.mv = movable(R, me.seat, R.dice);
      if (R.mv.length) { R.phase = 'move'; pub(R, me.name + ' rolled ' + R.dice); }
      else {
        R.phase = 'wait'; pub(R, me.name + ' rolled ' + R.dice + ' – no move');
        setTimeout(() => { if (R.phase === 'wait') { next(R); pub(R, ''); } }, 1100);
      }
      return;
    }
    if (m.t === 'move' && R.phase === 'move' && R.mv.includes(m.tok)) {
      const s = me.seat, d = R.dice, t = R.tok[s];
      let cap = false;
      t[m.tok] = t[m.tok] === 0 ? 1 : t[m.tok] + d;
      const p = t[m.tok];
      if (p <= 51 && !SAFE.has(abs(s, p))) {
        R.tok.forEach((ts, o) => {
          if (o === s) return;
          ts.forEach((q, i) => { if (q > 0 && q <= 51 && abs(o, q) === abs(s, p)) { ts[i] = 0; cap = true; } });
        });
      }
      if (t.every(x => x === 57)) { R.phase = 'over'; R.winner = s; R.dice = 0; R.mv = []; pub(R, me.name + ' wins! 🎉'); return; }
      const extra = d === 6 || cap || p === 57;
      R.phase = 'roll'; R.dice = 0; R.mv = [];
      if (!extra) next(R);
      pub(R, cap ? 'Captured! Roll again' : '');
    }
  });

  ws.on('close', () => {
    if (!R || !me) return;
    if (R.phase === 'lobby') R.players = R.players.filter(p => p !== me); else me.left = true;
    if (!act(R).length) { rooms.delete(R.code); return; }
    if (R.host === me.id) R.host = act(R)[0].id;
    if (R.phase !== 'lobby' && R.phase !== 'over') {
      if (act(R).length === 1) { R.phase = 'over'; R.winner = act(R)[0].seat; R.mv = []; }
      else if (R.turn === me.seat) next(R);
    }
    pub(R, me.name + ' left');
  });
});

srv.listen(process.env.PORT || 3000, () => console.log('Disan Ludo running on port ' + (process.env.PORT || 3000)));
