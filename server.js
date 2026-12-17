// Authoritative 3-8 Player Texas Hold'em Server (Pure Node.js + ws, NO AI bots)
// Serves public/index.html over HTTP and real-time rooms over WebSocket (/ws?room=XXXXXX)
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HTML_PATH = path.join(__dirname, 'public', 'index.html');
const MAX_SEATS = 8;
const MIN_PLAYERS = 3;

const SUITS = ['s', 'h', 'd', 'c'];
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const HAND_NAMES = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺', '皇家同花顺'];

function createShuffledDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ r, s, id: `${r}${s}` });
  const rand = new Uint32Array(deck.length);
  crypto.randomFillSync(rand);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rand[i] % (i + 1);
    const t = deck[i]; deck[i] = deck[j]; deck[j] = t;
  }
  return deck;
}

function eval5(cards) {
  const ranks = cards.map(c => c.r).sort((a, b) => b - a);
  const isFlush = cards.every(c => c.s === cards[0].s);
  let isStraight = false, straightHigh = 0;
  const uniq = [...new Set(ranks)];
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) { isStraight = true; straightHigh = uniq[0]; }
    else if (uniq[0] === 14 && uniq[1] === 5 && uniq[2] === 4 && uniq[3] === 3 && uniq[4] === 2) {
      isStraight = true; straightHigh = 5;
    }
  }
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const groups = Object.entries(counts).map(([r, c]) => ({ r: Number(r), c })).sort((a, b) => b.c - a.c || b.r - a.r);

  let cat = 0, tie = [];
  if (isFlush && isStraight) { cat = straightHigh === 14 ? 9 : 8; tie = [straightHigh]; }
  else if (groups[0].c === 4) { cat = 7; tie = [groups[0].r, groups[1].r]; }
  else if (groups[0].c === 3 && groups[1].c === 2) { cat = 6; tie = [groups[0].r, groups[1].r]; }
  else if (isFlush) { cat = 5; tie = ranks; }
  else if (isStraight) { cat = 4; tie = [straightHigh]; }
  else if (groups[0].c === 3) { cat = 3; tie = [groups[0].r, groups[1].r, groups[2].r]; }
  else if (groups[0].c === 2 && groups[1].c === 2) { cat = 2; tie = [groups[0].r, groups[1].r, groups[2].r]; }
  else if (groups[0].c === 2) { cat = 1; tie = [groups[0].r, groups[1].r, groups[2].r, groups[3].r]; }
  else { cat = 0; tie = ranks; }

  let score = cat;
  for (let i = 0; i < 5; i++) score = score * 15 + (tie[i] || 0);
  return { cat, score, name: HAND_NAMES[cat] };
}

function evaluateBestHand(cards) {
  if (!cards || cards.length < 5) return { cat: 0, score: 0, name: '高牌' };
  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++)
    for (let b = a + 1; b < n - 3; b++)
      for (let c = b + 1; c < n - 2; c++)
        for (let d = c + 1; d < n - 1; d++)
          for (let e = d + 1; e < n; e++) {
            const res = eval5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || res.score > best.score) best = res;
          }
  return best;
}

function calcBlinds(chips) {
  const sb = Math.max(5, Math.round((chips * 0.0125) / 5) * 5);
  return { sb, bb: sb * 2 };
}

class PokerRoom {
  constructor(roomId) {
    this.roomId = roomId;
    this.clients = new Map(); // connId -> ws
    this.hostConnId = null;
    this.startingChips = 2000;
    this.smallBlind = 25;
    this.bigBlind = 50;
    this.handNumber = 0;
    this.dealerIndex = 0;
    this.street = 0;
    this.pot = 0;
    this.currentBet = 0;
    this.minRaise = 50;
    this.activeIndex = -1;
    this.phase = 'lobby'; // 'lobby' | 'betting' | 'showdown' | 'gameover'
    this.deck = [];
    this.community = [];
    this.banner = '';
    this.log = [];
    this.seats = Array.from({ length: MAX_SEATS }, (_, id) => this.makeEmptySeat(id));
    this.turnTimer = null;
    this.cleanupTimer = null;
  }

  makeEmptySeat(id) {
    return {
      id, occupied: false, connId: null, playerToken: null,
      savedName: '', disconnected: false, isAI: false,
      name: `空位 ${id + 1}`, avatar: '💺',
      chips: this.startingChips, hole: [], roundBet: 0, totalBet: 0,
      folded: true, allIn: false, busted: true, acted: false, lastAction: ''
    };
  }

  addClient(connId, ws) {
    clearTimeout(this.cleanupTimer);
    this.clients.set(connId, ws);
    this.sendStateTo(connId, ws);
  }

  removeClient(connId) {
    this.clients.delete(connId);
    const seat = this.seats.find(s => s.connId === connId);
    if (seat) {
      if (this.phase === 'lobby') {
        // In lobby, free the seat so someone else can join cleanly
        this.seats[seat.id] = this.makeEmptySeat(seat.id);
      } else {
        // Active match: keep playerToken & chips so same device can rejoin without resetting
        seat.connId = null;
        seat.disconnected = true;
        seat.name = `${seat.savedName} (离线)`;
        if (this.phase === 'betting' && this.activeIndex === seat.id) {
          this.scheduleDisconnectAutoPass();
        }
      }
      if (this.hostConnId === connId) {
        const nextHuman = this.seats.find(s => s.occupied && s.connId && !s.disconnected);
        this.hostConnId = nextHuman ? nextHuman.connId : null;
      }
      this.broadcastState();
    }
    // Preserve room for 10 minutes after last disconnect so accidental exits can recover chips
    if (this.clients.size === 0) {
      clearTimeout(this.turnTimer);
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = setTimeout(() => {
        if (this.clients.size === 0) rooms.delete(this.roomId);
      }, 10 * 60 * 1000);
    }
  }

  handleMessage(connId, ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'join') {
      const name = String(msg.name || '玩家').trim().slice(0, 12) || '玩家';
      const avatar = String(msg.avatar || '😎').slice(0, 4);
      const token = String(msg.playerToken || '').trim().slice(0, 64) || connId;

      // 1. Reclaim seat for the exact same device (preserves chips & hand)
      let seat = this.seats.find(s => s.occupied && s.playerToken === token);
      if (seat) {
        if (seat.connId && seat.connId !== connId && this.clients.has(seat.connId)) {
          const oldWs = this.clients.get(seat.connId);
          this.clients.delete(seat.connId);
          try { oldWs.close(); } catch (_) {}
        }
        const wasOffline = seat.disconnected;
        seat.connId = connId;
        seat.disconnected = false;
        seat.savedName = name;
        seat.name = name;
        seat.avatar = avatar;
        if (!this.hostConnId) this.hostConnId = connId;
        this.pushLog(`${seat.avatar} ${seat.name} ${wasOffline ? `重连回到牌桌（保留筹码 ${seat.chips}）` : '已就座'}`);
        this.broadcastState();
        return;
      }

      // 2. Different device (even with identical nickname) -> never overwrite/kick another player
      seat = this.seats.find(s => !s.occupied);
      if (!seat) {
        ws.send(JSON.stringify({ type: 'error', message: `房间已满（${MAX_SEATS}/${MAX_SEATS}）` }));
        return;
      }
      const midGame = this.phase !== 'lobby' && this.phase !== 'gameover';
      seat.occupied = true;
      seat.connId = connId;
      seat.playerToken = token;
      seat.disconnected = false;
      seat.isAI = false;
      seat.savedName = name;
      seat.name = name;
      seat.avatar = avatar;
      seat.chips = this.startingChips;
      seat.hole = [];
      seat.roundBet = 0;
      seat.totalBet = 0;
      seat.folded = midGame; // Wait for next hand if joining mid-game
      seat.allIn = false;
      seat.busted = false;
      seat.acted = midGame;
      seat.lastAction = midGame ? '下局加入' : '';
      if (!this.hostConnId) this.hostConnId = connId;
      this.pushLog(`${seat.avatar} ${seat.name} 加入了房间（座位 ${seat.id + 1}）`);
      this.broadcastState();
    } else if (msg.type === 'start_match') {
      if (connId !== this.hostConnId) return;
      const seatedCount = this.seats.filter(s => s.occupied).length;
      if (seatedCount < MIN_PLAYERS) {
        ws.send(JSON.stringify({ type: 'error', message: `至少需要 ${MIN_PLAYERS} 位玩家才能开局（当前 ${seatedCount}/${MAX_SEATS}）` }));
        return;
      }
      const chips = Math.max(200, Math.min(1000000, Math.round(Number(msg.startingChips) || 2000)));
      const { sb, bb } = calcBlinds(chips);
      this.startingChips = chips;
      this.smallBlind = sb;
      this.bigBlind = bb;
      this.handNumber = 0;
      this.seats.forEach(s => {
        if (s.occupied) {
          s.chips = chips;
          s.busted = false;
          s.folded = false;
        } else {
          s.busted = true;
          s.folded = true;
        }
      });
      this.startNewHand();
    } else if (msg.type === 'next_hand') {
      if (this.phase !== 'showdown') return;
      this.startNewHand();
    } else if (msg.type === 'action') {
      if (this.phase !== 'betting') return;
      const seat = this.seats[this.activeIndex];
      if (!seat || seat.connId !== connId) return;
      clearTimeout(this.turnTimer);
      this.executeAction(seat, msg.action);
    }
  }

  pushLog(text) {
    this.log.unshift(text);
    if (this.log.length > 50) this.log.pop();
  }

  nextActiveSeat(fromIdx) {
    for (let step = 1; step <= MAX_SEATS; step++) {
      const idx = (fromIdx + step) % MAX_SEATS;
      const s = this.seats[idx];
      if (s.occupied && !s.busted) return idx;
    }
    return -1;
  }

  startNewHand() {
    clearTimeout(this.turnTimer);
    const alive = this.seats.filter(s => s.occupied && !s.busted);
    if (alive.length <= 1) {
      this.phase = 'gameover';
      this.banner = alive[0] ? `🏆 ${alive[0].name} 赢得整场胜利！` : '牌局结束';
      this.broadcastState();
      return;
    }

    this.handNumber++;
    this.phase = 'betting';
    this.street = 0;
    this.pot = 0;
    this.currentBet = 0;
    this.minRaise = this.bigBlind;
    this.community = [];
    this.deck = createShuffledDeck();
    this.dealerIndex = this.nextActiveSeat(this.dealerIndex);

    this.seats.forEach(s => {
      if (s.occupied && !s.busted) {
        s.hole = [this.deck.pop(), this.deck.pop()];
        s.roundBet = 0; s.totalBet = 0; s.folded = false; s.allIn = false; s.acted = false; s.lastAction = '';
      } else {
        s.hole = [];
        s.roundBet = 0; s.totalBet = 0; s.folded = true; s.allIn = false; s.acted = true; s.lastAction = '';
      }
    });

    const sbIdx = alive.length === 2 ? this.dealerIndex : this.nextActiveSeat(this.dealerIndex);
    const bbIdx = this.nextActiveSeat(sbIdx);
    this.postBlind(this.seats[sbIdx], this.smallBlind, '小盲');
    this.postBlind(this.seats[bbIdx], this.bigBlind, '大盲');
    this.currentBet = Math.max(this.seats[sbIdx].roundBet, this.seats[bbIdx].roundBet);
    this.banner = `第 ${this.handNumber} 局 · 已洗牌发牌（${alive.length}人）`;
    this.pushLog(`━━ 第 ${this.handNumber} 局开始（${alive.length}人，盲注 ${this.smallBlind}/${this.bigBlind}）━━`);

    const firstToAct = alive.length === 2 ? sbIdx : this.nextActiveSeat(bbIdx);
    this.promptNextPlayer(firstToAct);
  }

  postBlind(seat, amount, label) {
    const actual = Math.min(seat.chips, amount);
    seat.chips -= actual; seat.roundBet += actual; seat.totalBet += actual; this.pot += actual;
    if (seat.chips === 0) seat.allIn = true;
    seat.lastAction = `${label} ${actual}`;
  }

  findNextActor(startIdx) {
    for (let i = 0; i < MAX_SEATS; i++) {
      const idx = (startIdx + i) % MAX_SEATS;
      const s = this.seats[idx];
      if (s.occupied && !s.busted && !s.folded && !s.allIn && (!s.acted || s.roundBet < this.currentBet)) return idx;
    }
    return -1;
  }

  promptNextPlayer(candidateIdx) {
    const contenders = this.seats.filter(s => s.occupied && !s.busted && !s.folded);
    if (contenders.length === 1) {
      const w = contenders[0];
      w.chips += this.pot;
      this.banner = `🏆 ${w.name} 赢得底池 +${this.pot}`;
      this.pushLog(this.banner);
      this.pot = 0; this.phase = 'showdown'; this.activeIndex = -1;
      this.broadcastState();
      return;
    }

    const actorIdx = this.findNextActor(candidateIdx);
    const canAct = contenders.filter(s => !s.allIn);
    if (actorIdx === -1 || (canAct.length <= 1 && canAct.every(s => s.roundBet >= this.currentBet))) {
      this.advanceStreet();
      return;
    }

    this.activeIndex = actorIdx;
    this.broadcastState();
    if (this.seats[actorIdx].disconnected) {
      this.scheduleDisconnectAutoPass();
    }
  }

  // No AI bot: disconnected players only auto-check (if free) or auto-fold so the table never hangs
  scheduleDisconnectAutoPass() {
    clearTimeout(this.turnTimer);
    this.turnTimer = setTimeout(() => {
      if (this.phase !== 'betting') return;
      const seat = this.seats[this.activeIndex];
      if (!seat || !seat.disconnected) return;
      const toCall = Math.max(0, this.currentBet - seat.roundBet);
      this.executeAction(seat, { type: toCall === 0 ? 'check' : 'fold' });
    }, 1800);
  }

  executeAction(seat, action) {
    const toCall = Math.max(0, this.currentBet - seat.roundBet);
    if (action.type === 'fold') {
      seat.folded = true; seat.acted = true; seat.lastAction = seat.disconnected ? '离线弃牌' : '弃牌';
      this.pushLog(`${seat.name} ${seat.lastAction}`);
    } else if (action.type === 'check' && toCall === 0) {
      seat.acted = true; seat.lastAction = seat.disconnected ? '离线过牌' : '过牌';
      this.pushLog(`${seat.name} ${seat.lastAction}`);
    } else if (action.type === 'call') {
      const paid = Math.min(seat.chips, toCall);
      seat.chips -= paid; seat.roundBet += paid; seat.totalBet += paid; this.pot += paid; seat.acted = true;
      if (seat.chips === 0) { seat.allIn = true; seat.lastAction = `🔥 梭哈 ${seat.roundBet}`; }
      else seat.lastAction = `跟注 ${paid}`;
      this.pushLog(`${seat.name} ${seat.lastAction}`);
    } else if (action.type === 'raise') {
      const target = Math.min(seat.roundBet + seat.chips, Math.max(Number(action.amount) || 0, this.currentBet + this.minRaise));
      const added = target - seat.roundBet;
      if (target - this.currentBet > this.minRaise) this.minRaise = target - this.currentBet;
      this.currentBet = target;
      seat.chips -= added; seat.roundBet += added; seat.totalBet += added; this.pot += added; seat.acted = true;
      this.seats.forEach(s => { if (s.occupied && s.id !== seat.id && !s.folded && !s.allIn && !s.busted) s.acted = false; });
      if (seat.chips === 0) { seat.allIn = true; seat.lastAction = `🔥 梭哈 ${seat.roundBet}`; }
      else seat.lastAction = `加注至 ${seat.roundBet}`;
      this.pushLog(`${seat.name} ${seat.lastAction}`);
    } else if (action.type === 'allin') {
      const added = seat.chips;
      const nextBet = seat.roundBet + added;
      if (nextBet > this.currentBet) {
        if (nextBet - this.currentBet >= this.minRaise) this.minRaise = nextBet - this.currentBet;
        this.currentBet = nextBet;
        this.seats.forEach(s => { if (s.occupied && s.id !== seat.id && !s.folded && !s.allIn && !s.busted) s.acted = false; });
      }
      seat.chips = 0; seat.roundBet = nextBet; seat.totalBet += added; this.pot += added;
      seat.allIn = true; seat.acted = true; seat.lastAction = `🔥 梭哈 ${nextBet}`;
      this.banner = `🔥 ${seat.name} 梭哈 ALL-IN (${nextBet})！`;
      this.pushLog(this.banner);
    }
    this.promptNextPlayer((seat.id + 1) % MAX_SEATS);
  }

  advanceStreet() {
    this.street++;
    this.currentBet = 0;
    this.minRaise = this.bigBlind;
    this.seats.forEach(s => {
      s.roundBet = 0;
      if (s.occupied && !s.folded && !s.allIn && !s.busted) { s.acted = false; s.lastAction = ''; }
      else s.acted = true;
    });

    if (this.street === 1) { this.deck.pop(); this.community.push(this.deck.pop(), this.deck.pop(), this.deck.pop()); this.banner = '翻牌圈 (Flop)'; }
    else if (this.street === 2) { this.deck.pop(); this.community.push(this.deck.pop()); this.banner = '转牌圈 (Turn)'; }
    else if (this.street === 3) { this.deck.pop(); this.community.push(this.deck.pop()); this.banner = '河牌圈 (River)'; }
    else { this.runShowdown(); return; }

    const contenders = this.seats.filter(s => s.occupied && !s.busted && !s.folded);
    if (contenders.filter(s => !s.allIn).length <= 1) {
      this.broadcastState();
      this.turnTimer = setTimeout(() => this.advanceStreet(), 1100);
    } else {
      this.promptNextPlayer(this.nextActiveSeat(this.dealerIndex));
    }
  }

  runShowdown() {
    this.phase = 'showdown';
    this.activeIndex = -1;
    const contenders = this.seats.filter(s => s.occupied && !s.busted && !s.folded);
    contenders.forEach(s => { s.evalRes = evaluateBestHand(s.hole.concat(this.community)); s.lastAction = s.evalRes.name; });

    const levels = [...new Set(this.seats.filter(s => s.totalBet > 0).map(s => s.totalBet))].sort((a, b) => a - b);
    let prev = 0;
    const wins = new Map();
    for (const lvl of levels) {
      let slice = 0;
      this.seats.forEach(s => { if (s.totalBet > prev) slice += Math.min(s.totalBet, lvl) - prev; });
      const elig = contenders.filter(s => s.totalBet >= lvl);
      if (slice > 0 && elig.length > 0) {
        const bestScore = Math.max(...elig.map(s => s.evalRes.score));
        const winners = elig.filter(s => s.evalRes.score === bestScore);
        const share = Math.floor(slice / winners.length);
        let rem = slice - share * winners.length;
        winners.forEach(w => { const b = rem > 0 ? 1 : 0; if (rem > 0) rem--; wins.set(w.id, (wins.get(w.id) || 0) + share + b); });
      }
      prev = lvl;
    }

    const parts = [];
    wins.forEach((amt, id) => {
      const s = this.seats[id];
      s.chips += amt;
      parts.push(`${s.name}(${s.evalRes.name}) +${amt}`);
    });
    this.pot = 0;
    this.seats.forEach(s => { if (s.occupied && s.chips <= 0) { s.chips = 0; s.busted = true; } });
    this.banner = `🏆 摊牌: ${parts.join(' | ')}`;
    this.pushLog(this.banner);
    this.broadcastState();
  }

  sendStateTo(connId, ws) {
    if (ws.readyState !== 1) return;
    const mySeat = this.seats.find(s => s.connId === connId);
    const humanCount = this.seats.filter(s => s.occupied).length;
    ws.send(JSON.stringify({
      type: 'state',
      roomId: this.roomId,
      maxSeats: MAX_SEATS,
      minPlayers: MIN_PLAYERS,
      humanCount,
      mySeatId: mySeat ? mySeat.id : -1,
      isHost: connId === this.hostConnId,
      phase: this.phase,
      startingChips: this.startingChips,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      handNumber: this.handNumber,
      dealerIndex: this.dealerIndex,
      street: this.street,
      pot: this.pot,
      currentBet: this.currentBet,
      minRaise: this.minRaise,
      activeIndex: this.activeIndex,
      community: this.community,
      banner: this.banner,
      log: this.log,
      seats: this.seats.map(s => ({
        id: s.id, occupied: s.occupied, disconnected: s.disconnected,
        name: s.name, avatar: s.avatar, isAI: false,
        chips: s.chips, roundBet: s.roundBet, totalBet: s.totalBet,
        folded: s.folded, allIn: s.allIn, busted: s.busted, lastAction: s.lastAction,
        hole: (s.connId === connId || (this.phase === 'showdown' && s.occupied && !s.folded))
          ? s.hole
          : (s.hole.length ? [null, null] : [])
      }))
    }));
  }

  broadcastState() {
    for (const [cid, ws] of this.clients.entries()) this.sendStateTo(cid, ws);
  }
}

const rooms = new Map();

const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  fs.readFile(HTML_PATH, 'utf8', (err, data) => {
    if (err) {
      res.writeHead(500);
      res.end('Failed to load index.html');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const roomId = (url.searchParams.get('room') || '888888').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || '888888';
  const connId = crypto.randomBytes(8).toString('hex');

  if (!rooms.has(roomId)) rooms.set(roomId, new PokerRoom(roomId));
  const room = rooms.get(roomId);
  room.addClient(connId, ws);

  ws.on('message', (data) => room.handleMessage(connId, ws, data.toString()));
  ws.on('close', () => room.removeClient(connId));
});

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '127.0.0.1';
}

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLanIp();
  console.log('\n=================================================');
  console.log('  ♠ 3D 德州扑克联机服务已启动（3～8人纯真人）');
  console.log(`  本机打开:   http://localhost:${PORT}`);
  console.log(`  同Wi-Fi手机: http://${ip}:${PORT}`);
  console.log('=================================================\n');
});
