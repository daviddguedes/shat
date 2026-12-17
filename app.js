/*
 * Shat: conversas efémeras de navegador para navegador.
 *
 * Nada é guardado: não há localStorage, IndexedDB, cookies nem servidor de
 * mensagens. As mensagens viajam por WebRTC (cifradas com DTLS) diretamente
 * entre os navegadores. O servidor público do PeerJS só serve para os
 * navegadores se encontrarem (sinalização) e nunca vê o conteúdo.
 *
 * Topologia: quem cria a conversa é o anfitrião. Cada convidado liga-se ao
 * anfitrião, que reencaminha as mensagens para os outros membros. Se o
 * anfitrião fechar a página, a conversa acaba.
 */
(() => {
  'use strict';

  const MAX_TEXT = 4000;
  const MAX_NAME = 32;
  const MAX_CHAT_NAME = 40;
  const JOIN_TIMEOUT_MS = 20000;
  const TYPING_MS = 4000;

  // ---------- Utilitários ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const randHex = (bytes) => {
    const a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  };
  const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, max);
  const oneLine = (s, max) => clean(s, max).replace(/\s+/g, ' ').trim();
  const isStr = (s) => typeof s === 'string';
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };

  const PALETTE = [
    ['#ff885e', '#ff516a'], ['#ffcd6a', '#ffa85c'], ['#82b1ff', '#665fff'],
    ['#a0de7e', '#54cb68'], ['#53edd6', '#28c9b7'], ['#72d5fd', '#2a9ef1'],
    ['#e0a2f3', '#d669ed'],
  ];
  const NAME_COLORS = ['#e17076', '#eda86c', '#a695e7', '#7bc862', '#6ec9cb', '#65aadd', '#ee7aae'];
  const hash = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) | 0; return Math.abs(h); };
  const initials = (name) => {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    const first = (w) => Array.from(w)[0] || '';
    const s = parts.length > 1 ? first(parts[0]) + first(parts[parts.length - 1]) : first(parts[0] || '?');
    return s.toUpperCase();
  };
  const paintAvatar = (node, seed, name) => {
    const [a1, a2] = PALETTE[hash(seed) % PALETTE.length];
    node.style.setProperty('--a1', a1);
    node.style.setProperty('--a2', a2);
    node.textContent = initials(name);
  };
  const nameColor = (seed) => NAME_COLORS[hash(seed) % NAME_COLORS.length];

  const ICON_CHECK = '<svg viewBox="0 0 24 24"><path d="M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>';
  const ICON_CHECK2 = '<svg viewBox="0 0 24 24"><path d="M18 7l-1.41-1.41-6.34 6.34 1.41 1.41L18 7zm4.24-1.41L11.66 16.17 7.48 12l-1.41 1.41L11.66 19l12-12-1.42-1.41zM.41 13.41 6 19l1.41-1.41L1.83 12 .41 13.41z"/></svg>';
  const ICON_CLOCK = '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z"/></svg>';

  let toastTimer = null;
  const toast = (msg) => {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
  };

  // ---------- Estado (só em memória) ----------
  const state = {
    me: { id: null, name: '' },
    peer: null,
    peerReady: false,
    chats: new Map(), // key -> chat
    order: [],        // keys, mais recente primeiro
    active: null,
    pendingJoins: [], // convites à espera de a ligação ficar pronta
    waking: false,    // true enquanto o servidor de sinalização acorda
  };

  // Convite no link: #j=<idDoAnfitrião>.<idDaConversa>
  const parseInvite = (hashStr) => {
    const m = /^#j=(shat-[a-f0-9]{16})\.([a-f0-9]{12})$/.exec(hashStr || '');
    return m ? { host: m[1], room: m[2] } : null;
  };
  const inviteLink = (chat) => location.origin + location.pathname + '#j=' + chat.host + '.' + chat.room;

  const coarse = matchMedia('(pointer: coarse)').matches;
  const mobile = () => matchMedia('(max-width: 760px)').matches;

  // ---------- Ligação PeerJS ----------
  // Servidor de sinalização próprio (pasta server/, alojado no Render).
  // Só serve para os navegadores se encontrarem: nunca vê as mensagens.
  const SIGNAL = { host: 'shat-signal.onrender.com', port: 443, path: '/', secure: true, key: 'shat' };
  // Servidores STUN/TURN usados pelo WebRTC para atravessar routers.
  // TURN só é usado quando a ligação direta falha e só reencaminha dados já cifrados.
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ];

  let reconnectDelay = 1000;
  function signalServer() {
    // Só em desenvolvimento local é possível apontar para outro servidor de sinalização.
    if (['localhost', '127.0.0.1'].includes(location.hostname)) {
      const p = new URLSearchParams(location.search);
      const srv = p.get('server');
      if (srv) {
        const [host, port] = srv.split(':');
        return { host, port: Number(port) || 9000, path: p.get('path') || '/', secure: false, key: SIGNAL.key };
      }
    }
    return SIGNAL;
  }
  function peerOptions() {
    const opts = { debug: 0, ...signalServer(), config: { iceServers: ICE_SERVERS } };
    if (['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).get('debug')) opts.debug = 3;
    return opts;
  }

  // O plano gratuito do Render adormece o servidor ao fim de 15 minutos sem uso.
  // Antes de ligar, pedimos a página inicial do servidor até ele responder
  // (acordá-lo pode demorar até um minuto). Começa logo ao abrir a página.
  let serverAwake = null;
  function wakeServer() {
    if (serverAwake) return serverAwake;
    const s = signalServer();
    const url = (s.secure ? 'https://' : 'http://') + s.host + ':' + s.port + s.path;
    serverAwake = (async () => {
      const started = Date.now();
      for (;;) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 15000);
        try {
          const r = await fetch(url, { cache: 'no-store', signal: ctrl.signal, credentials: 'omit' });
          const info = r.ok ? await r.json() : null;
          if (info && /peerjs/i.test(String(info.name))) return;
        } catch (e) { /* ainda a acordar */ }
        finally { clearTimeout(t); }
        state.waking = Date.now() - started > 120000 ? 'slow' : true;
        if (state.peer && !state.peerReady) setNet(state.waking === 'slow' ? 'bad' : 'connecting');
        await new Promise((res) => setTimeout(res, 2000));
      }
    })();
    serverAwake.then(() => { state.waking = false; });
    return serverAwake;
  }

  function startPeer() {
    state.me.id = 'shat-' + randHex(8);
    state.peer = { destroyed: false, destroy() { this.destroyed = true; } };
    setNet('connecting');
    const placeholder = state.peer;
    wakeServer().then(() => { if (!placeholder.destroyed) openPeer(state.me.id); });
  }

  function openPeer(id) {
    const peer = new Peer(id, peerOptions());
    state.peer = peer;
    setNet('connecting');

    peer.on('open', () => {
      state.peerReady = true;
      reconnectDelay = 1000;
      setNet('ok');
      const joins = state.pendingJoins.splice(0);
      joins.forEach((inv) => joinChat(inv));
    });
    peer.on('connection', (conn) => onIncoming(conn));
    peer.on('disconnected', () => {
      state.peerReady = false;
      setNet('connecting');
      if (peer.destroyed) return;
      setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    });
    peer.on('error', (err) => {
      const type = err && err.type;
      if (type === 'peer-unavailable') {
        const m = /(shat-[a-f0-9]{16})/.exec(String(err.message || ''));
        if (m) {
          for (const chat of state.chats.values()) {
            if (!chat.isHost && chat.host === m[1] && chat.status === 'connecting') {
              endGuestChat(chat, 'Esta conversa já não existe. Quem a criou fechou o Shat.');
            }
          }
        }
        return;
      }
      if (type === 'unavailable-id') {
        // Muito improvável: o id aleatório já existe. Recomeçar com outro.
        peer.destroy();
        state.me.id = 'shat-' + randHex(8);
        openPeer(state.me.id);
        return;
      }
      if (type === 'browser-incompatible') {
        setNet('bad', 'Este navegador não suporta o Shat');
        return;
      }
      if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed') {
        setNet('connecting');
        if (!peer.destroyed && peer.disconnected) {
          setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, reconnectDelay);
          reconnectDelay = Math.min(reconnectDelay * 2, 30000);
        }
        return;
      }
      console.warn('[shat]', type, err);
    });
  }

  function setNet(kind, text) {
    const n = $('net-status');
    n.className = 'net' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '');
    n.textContent = text || (kind === 'ok' ? 'online'
      : state.waking === 'slow' ? 'Servidor indisponível. A tentar…'
      : state.waking ? 'A acordar o servidor…' : 'A ligar…');
  }

  // ---------- Conversas ----------
  function newChat({ key, room, host, name, isHost }) {
    const chat = {
      key, room, host, isHost,
      name: name || 'A ligar…',
      status: isHost ? 'open' : 'connecting', // connecting | open | closed
      closedText: '',
      members: new Map(), // peerId -> { name }
      conns: new Map(),   // só anfitrião: peerId -> DataConnection
      conn: null,         // só convidado: DataConnection para o anfitrião
      messages: [],
      unread: 0,
      typing: new Map(),  // peerId -> timeout
      lastTypingSent: 0,
    };
    state.chats.set(key, chat);
    state.order.unshift(key);
    return chat;
  }

  function createChat(name) {
    const room = randHex(6);
    const key = state.me.id + '.' + room;
    const chat = newChat({ key, room, host: state.me.id, name, isHost: true });
    chat.members.set(state.me.id, { name: state.me.name });
    addSystem(chat, 'Criaste a conversa. Convida pessoas com o link.');
    renderList();
    openChat(key);
    showInvite(chat);
  }

  function joinChat(inv) {
    const key = inv.host + '.' + inv.room;
    if (state.chats.has(key)) {
      const existing = state.chats.get(key);
      if (existing.status !== 'closed') { openChat(key); return; }
      removeChat(key);
    }
    if (inv.host === state.me.id) { toast('Esta conversa é tua.'); return; }
    if (!state.peerReady) { state.pendingJoins.push(inv); return; }

    const chat = newChat({ key, room: inv.room, host: inv.host, isHost: false });
    renderList();
    openChat(key);

    const conn = state.peer.connect(inv.host, { reliable: true, serialization: 'json' });
    chat.conn = conn;
    const timer = setTimeout(() => {
      if (chat.status === 'connecting') {
        try { conn.close(); } catch (e) { /* ignorar */ }
        endGuestChat(chat, 'Não foi possível ligar. Quem criou a conversa pode ter fechado o Shat, ou a rede bloqueia ligações diretas.');
      }
    }, JOIN_TIMEOUT_MS);

    conn.on('open', () => {
      conn.send({ t: 'hello', room: inv.room, name: state.me.name });
    });
    conn.on('data', (d) => { clearTimeout(timer); onGuestData(chat, d); });
    conn.on('close', () => {
      clearTimeout(timer);
      if (chat.status !== 'closed') endGuestChat(chat, 'A conversa terminou. Quem a criou saiu ou perdeu a ligação.');
    });
    conn.on('error', () => { /* tratado em close/timeout */ });
  }

  function endGuestChat(chat, text) {
    if (chat.status === 'closed') return;
    chat.status = 'closed';
    chat.closedText = text;
    chat.members.clear();
    chat.typing.forEach((t) => clearTimeout(t));
    chat.typing.clear();
    addSystem(chat, text);
    renderList();
    if (state.active === chat.key) renderChat();
  }

  function removeChat(key) {
    state.chats.delete(key);
    state.order = state.order.filter((k) => k !== key);
    if (state.active === key) state.active = null;
  }

  function leaveChat(chat) {
    if (chat.isHost) {
      for (const conn of chat.conns.values()) {
        try { conn.send({ t: 'end' }); } catch (e) { /* ignorar */ }
        setTimeout(() => { try { conn.close(); } catch (e) { /* ignorar */ } }, 300);
      }
      chat.conns.clear();
    } else if (chat.conn) {
      chat.status = 'closed';
      try { chat.conn.close(); } catch (e) { /* ignorar */ }
    }
    removeChat(chat.key);
    closeModal();
    if (mobile()) setMobileView(false);
    renderList();
    renderChat();
  }

  // ---------- Anfitrião: receber convidados ----------
  function onIncoming(conn) {
    let chat = null;
    let peerId = conn.peer;
    const kick = (reason) => {
      try { conn.send({ t: 'nope', reason }); } catch (e) { /* ignorar */ }
      setTimeout(() => { try { conn.close(); } catch (e) { /* ignorar */ } }, 300);
    };

    conn.on('data', (d) => {
      if (!d || typeof d !== 'object' || !isStr(d.t)) return;
      if (!chat) {
        if (d.t !== 'hello' || !isStr(d.room)) return kick('bad');
        const key = state.me.id + '.' + d.room;
        const c = state.chats.get(key);
        if (!c || !c.isHost) return kick('gone');
        const name = oneLine(d.name, MAX_NAME) || 'Anónimo';
        const old = c.conns.get(peerId);
        if (old && old !== conn) { try { old.close(); } catch (e) { /* ignorar */ } }
        chat = c;
        c.conns.set(peerId, conn);
        c.members.set(peerId, { name });
        conn.send({
          t: 'welcome',
          name: c.name,
          members: Array.from(c.members, ([id, m]) => ({ id, name: m.name })),
        });
        broadcast(c, { t: 'join', id: peerId, name }, peerId);
        addSystem(c, name + ' entrou na conversa');
        bumpChat(c);
        return;
      }
      onHostData(chat, peerId, conn, d);
    });

    conn.on('close', () => {
      if (!chat || chat.conns.get(peerId) !== conn) return;
      chat.conns.delete(peerId);
      const m = chat.members.get(peerId);
      chat.members.delete(peerId);
      clearTyping(chat, peerId);
      if (state.chats.get(chat.key) === chat) {
        broadcast(chat, { t: 'leave', id: peerId });
        addSystem(chat, (m ? m.name : 'Alguém') + ' saiu da conversa');
        renderList();
        if (state.active === chat.key) renderHeader();
      }
    });
    conn.on('error', () => { /* tratado em close */ });
  }

  function onHostData(chat, from, conn, d) {
    const member = chat.members.get(from);
    if (!member) return;
    if (d.t === 'msg') {
      const text = clean(d.text, MAX_TEXT);
      if (!text.trim() || !isStr(d.id)) return;
      const id = clean(d.id, 40);
      const ts = Date.now();
      const msg = { id, from, name: member.name, text, ts, out: false };
      clearTyping(chat, from);
      broadcast(chat, { t: 'msg', id, from, name: member.name, text, ts }, from);
      conn.send({ t: 'ack', id, ts });
      addMessage(chat, msg);
    } else if (d.t === 'typing') {
      broadcast(chat, { t: 'typing', from }, from);
      setTyping(chat, from);
    } else if (d.t === 'bye') {
      try { conn.close(); } catch (e) { /* ignorar */ }
    }
  }

  function broadcast(chat, payload, exceptId) {
    for (const [id, conn] of chat.conns) {
      if (id === exceptId || !conn.open) continue;
      try { conn.send(payload); } catch (e) { /* ignorar */ }
    }
  }

  // ---------- Convidado: receber do anfitrião ----------
  function onGuestData(chat, d) {
    if (!d || typeof d !== 'object' || !isStr(d.t) || chat.status === 'closed') return;
    switch (d.t) {
      case 'welcome': {
        chat.status = 'open';
        chat.name = oneLine(d.name, MAX_CHAT_NAME) || 'Conversa';
        chat.members.clear();
        if (Array.isArray(d.members)) {
          d.members.slice(0, 500).forEach((m) => {
            if (m && isStr(m.id)) chat.members.set(m.id, { name: oneLine(m.name, MAX_NAME) || 'Anónimo' });
          });
        }
        chat.members.set(state.me.id, { name: state.me.name });
        addSystem(chat, 'Entraste na conversa');
        bumpChat(chat);
        break;
      }
      case 'nope':
        endGuestChat(chat, d.reason === 'gone'
          ? 'Esta conversa já não existe. Quem a criou fechou ou atualizou a página.'
          : 'Não foi possível entrar na conversa.');
        try { chat.conn.close(); } catch (e) { /* ignorar */ }
        break;
      case 'end':
        endGuestChat(chat, d.why === 'left'
          ? 'A conversa terminou: quem a criou fechou ou atualizou a página.'
          : 'Quem criou a conversa terminou-a.');
        break;
      case 'join': {
        if (!isStr(d.id)) return;
        const name = oneLine(d.name, MAX_NAME) || 'Anónimo';
        chat.members.set(d.id, { name });
        addSystem(chat, name + ' entrou na conversa');
        break;
      }
      case 'leave': {
        if (!isStr(d.id)) return;
        const m = chat.members.get(d.id);
        chat.members.delete(d.id);
        clearTyping(chat, d.id);
        addSystem(chat, (m ? m.name : 'Alguém') + ' saiu da conversa');
        break;
      }
      case 'msg': {
        const text = clean(d.text, MAX_TEXT);
        if (!text.trim() || !isStr(d.from)) return;
        const from = d.from;
        const known = chat.members.get(from);
        const name = known ? known.name : (oneLine(d.name, MAX_NAME) || 'Anónimo');
        clearTyping(chat, from);
        addMessage(chat, { id: clean(d.id, 40), from, name, text, ts: Number(d.ts) || Date.now(), out: false });
        break;
      }
      case 'ack': {
        const msg = chat.messages.find((m) => m.out && m.id === d.id);
        if (msg) {
          msg.status = 'sent';
          msg.delivered = chat.members.size > 1;
          if (state.active === chat.key) updateTicks(msg);
        }
        break;
      }
      case 'typing':
        if (isStr(d.from) && chat.members.has(d.from)) setTyping(chat, d.from);
        break;
      default:
        break;
    }
    if (state.active === chat.key) renderHeader();
  }

  // ---------- Mensagens ----------
  function addSystem(chat, text) {
    addMessage(chat, { sys: true, text, ts: Date.now() });
  }

  function addMessage(chat, msg) {
    chat.messages.push(msg);
    if (chat.messages.length > 2000) chat.messages.splice(0, chat.messages.length - 2000);
    const visible = state.active === chat.key && !document.hidden && (!mobile() || appEl.classList.contains('show-chat'));
    if (!msg.out && !msg.sys && !visible) chat.unread++;
    if (!msg.sys) bumpChat(chat, false);
    if (state.active === chat.key) appendMessageNode(chat, msg, true);
    renderList();
    updateTitle();
  }

  function bumpChat(chat, render = true) {
    state.order = [chat.key, ...state.order.filter((k) => k !== chat.key)];
    if (render) {
      renderList();
      if (state.active === chat.key) renderChat();
    }
  }

  function sendMessage(text) {
    const chat = state.chats.get(state.active);
    if (!chat || chat.status !== 'open') return;
    text = clean(text, MAX_TEXT);
    if (!text.trim()) return;
    const id = randHex(8);
    const ts = Date.now();
    const msg = { id, from: state.me.id, name: state.me.name, text, ts, out: true, status: 'sending' };
    chat.lastTypingSent = 0;
    if (chat.isHost) {
      broadcast(chat, { t: 'msg', id, from: state.me.id, name: state.me.name, text, ts });
      msg.status = 'sent';
      msg.delivered = chat.members.size > 1;
    } else {
      try { chat.conn.send({ t: 'msg', id, text }); } catch (e) { toast('Não foi possível enviar.'); return; }
    }
    addMessage(chat, msg);
  }

  function sendTyping() {
    const chat = state.chats.get(state.active);
    if (!chat || chat.status !== 'open') return;
    const now = Date.now();
    if (now - chat.lastTypingSent < 2500) return;
    chat.lastTypingSent = now;
    if (chat.isHost) broadcast(chat, { t: 'typing', from: state.me.id });
    else { try { chat.conn.send({ t: 'typing' }); } catch (e) { /* ignorar */ } }
  }

  function setTyping(chat, peerId) {
    clearTimeout(chat.typing.get(peerId));
    chat.typing.set(peerId, setTimeout(() => clearTyping(chat, peerId), TYPING_MS));
    refreshTypingViews(chat);
  }
  function clearTyping(chat, peerId) {
    if (!chat.typing.has(peerId)) return;
    clearTimeout(chat.typing.get(peerId));
    chat.typing.delete(peerId);
    refreshTypingViews(chat);
  }
  function refreshTypingViews(chat) {
    renderList();
    if (state.active === chat.key) renderHeader();
  }
  function typingText(chat) {
    const names = Array.from(chat.typing.keys()).map((id) => (chat.members.get(id) || {}).name).filter(Boolean);
    if (!names.length) return '';
    if (names.length === 1) return names[0] + ' está a escrever…';
    if (names.length === 2) return names[0] + ' e ' + names[1] + ' estão a escrever…';
    return names.length + ' pessoas estão a escrever…';
  }

  // ---------- Desenho ----------
  const appEl = $('app');

  function renderList() {
    const list = $('chat-list');
    list.textContent = '';
    $('list-empty').hidden = state.order.length > 0;
    for (const key of state.order) {
      const chat = state.chats.get(key);
      if (!chat) continue;
      const li = el('li', 'chat-item' + (key === state.active ? ' active' : ''));
      li.dataset.key = key;
      const av = el('div', 'avatar');
      paintAvatar(av, chat.key, chat.name);
      const body = el('div', 'ci-body');
      const top = el('div', 'ci-top');
      top.append(el('span', 'ci-name', chat.name));
      const last = [...chat.messages].reverse().find((m) => !m.sys) || chat.messages[chat.messages.length - 1];
      if (last) top.append(el('span', 'ci-time', hhmm(last.ts)));
      const bottom = el('div', 'ci-bottom');
      const typing = chat.status === 'open' ? typingText(chat) : '';
      const prev = el('div', 'ci-preview' + (typing ? ' typing' : ''));
      if (typing) prev.textContent = typing;
      else if (chat.status === 'closed') prev.append(el('span', 'ci-closed', 'Conversa terminada'));
      else if (chat.status === 'connecting') prev.textContent = 'A ligar…';
      else if (last && !last.sys) {
        prev.append(el('span', 'who', (last.out ? 'Tu' : last.name) + ': '));
        prev.append(document.createTextNode(last.text.replace(/\s+/g, ' ')));
      } else if (last) prev.textContent = last.text;
      bottom.append(prev);
      if (chat.unread) bottom.append(el('span', 'badge live', String(chat.unread > 999 ? '999+' : chat.unread)));
      body.append(top, bottom);
      li.append(av, body);
      li.addEventListener('click', () => openChat(key));
      list.append(li);
    }
  }

  function statusLine(chat) {
    if (chat.status === 'connecting') return { text: 'a ligar…', accent: true };
    if (chat.status === 'closed') return { text: 'conversa terminada', accent: false };
    const t = typingText(chat);
    if (t) return { text: t, accent: true };
    const n = chat.members.size;
    if (n <= 1) return { text: 'à espera de alguém…', accent: false };
    return { text: n + ' membros', accent: false };
  }

  function renderHeader() {
    const chat = state.chats.get(state.active);
    if (!chat) return;
    paintAvatar($('chat-avatar'), chat.key, chat.name);
    $('chat-name').textContent = chat.name;
    const s = statusLine(chat);
    const st = $('chat-status');
    st.textContent = s.text;
    st.className = 'chat-status' + (s.accent ? ' accent' : '');
    $('invite-btn').hidden = chat.status !== 'open';
    const open = chat.status === 'open';
    $('composer').hidden = !open;
    $('closed-bar').hidden = open;
    $('closed-bar').textContent = chat.status === 'connecting' ? 'A ligar à conversa…' : (chat.closedText || 'Conversa terminada.');
    if (!$('modal-info').hidden) fillInfo(chat);
  }

  let lastRendered = null; // último nó de mensagem, para agrupar balões
  function renderChat() {
    const chat = state.chats.get(state.active);
    const has = !!chat;
    $('chat-empty').hidden = has;
    $('chat-header').hidden = !has;
    $('messages').hidden = !has;
    if (!has) { $('composer').hidden = true; $('closed-bar').hidden = true; return; }
    renderHeader();
    const box = $('messages');
    box.textContent = '';
    lastRendered = null;
    const notice = el('div', 'sys notice');
    notice.append(el('span', 'pill', '🔒 As mensagens vão direto entre navegadores e só existem nesta página. Se a atualizares, desaparecem.'));
    box.append(notice);
    chat.messages.forEach((m) => appendMessageNode(chat, m, false));
    box.scrollTop = box.scrollHeight;
  }

  const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]}'»]/gi;
  function fillText(node, text) {
    let last = 0;
    text.replace(URL_RE, (url, idx) => {
      if (idx > last) node.append(document.createTextNode(text.slice(last, idx)));
      const a = el('a', null, url);
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow';
      node.append(a);
      last = idx + url.length;
      return url;
    });
    if (last < text.length) node.append(document.createTextNode(text.slice(last)));
  }
  const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️|\s){1,24}$/u;
  const isBigEmoji = (t) => EMOJI_ONLY.test(t) && /\p{Extended_Pictographic}/u.test(t) && Array.from(t.replace(/\s/g, '')).length <= 12;

  function appendMessageNode(chat, msg, live) {
    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (msg.sys) {
      const s = el('div', 'sys');
      s.append(el('span', 'pill', msg.text));
      box.append(s);
      lastRendered = null;
    } else {
      const sameAuthor = lastRendered && lastRendered.from === msg.from && msg.ts - lastRendered.ts < 5 * 60 * 1000;
      if (sameAuthor) lastRendered.row.classList.remove('last');
      const row = el('div', 'row ' + (msg.out ? 'out' : 'in') + ' last' + (sameAuthor ? '' : ' gap'));
      if (!msg.out) {
        const slot = el('div', 'avatar-slot');
        row.append(slot);
        if (sameAuthor && lastRendered.slot) lastRendered.slot.textContent = '';
        const av = el('div', 'avatar avatar-xs');
        paintAvatar(av, msg.from, msg.name);
        slot.append(av);
        row._slot = slot;
      }
      const b = el('div', 'bubble');
      const big = isBigEmoji(msg.text);
      if (big) b.classList.add('big-emoji');
      if (!msg.out && !sameAuthor && !big) {
        const sn = el('div', 'sender', msg.name);
        sn.style.color = nameColor(msg.from);
        b.append(sn);
      }
      const textSpan = el('span', 'text');
      fillText(textSpan, msg.text);
      b.append(textSpan);
      const meta = el('span', 'meta');
      meta.append(document.createTextNode(hhmm(msg.ts)));
      if (msg.out) {
        const tick = el('span', 'tick');
        meta.append(tick);
        msg._tick = tick;
        paintTick(msg);
      }
      b.append(meta);
      row.append(b);
      box.append(row);
      lastRendered = { from: msg.from, ts: msg.ts, row, slot: row._slot };
    }
    if (live && (nearBottom || msg.out)) box.scrollTop = box.scrollHeight;
  }

  function paintTick(msg) {
    if (!msg._tick) return;
    msg._tick.innerHTML = msg.status === 'sending' ? ICON_CLOCK : (msg.delivered ? ICON_CHECK2 : ICON_CHECK);
  }
  function updateTicks(msg) { paintTick(msg); }

  function updateTitle() {
    let n = 0;
    for (const c of state.chats.values()) n += c.unread;
    document.title = n ? '(' + n + ') Shat' : 'Shat';
  }

  function openChat(key) {
    const chat = state.chats.get(key);
    if (!chat) return;
    state.active = key;
    chat.unread = 0;
    updateTitle();
    renderList();
    renderChat();
    if (mobile()) setMobileView(true);
    if (!coarse && chat.status === 'open') setTimeout(() => $('msg-input').focus(), 0);
  }

  // Em telemóvel, a lista e a conversa são ecrãs diferentes. O botão "voltar"
  // do sistema volta à lista em vez de sair da página (e perder tudo).
  function setMobileView(showChat) {
    const was = appEl.classList.contains('show-chat');
    appEl.classList.toggle('show-chat', showChat);
    if (showChat && !was) history.pushState({ shat: 'chat' }, '');
    if (!showChat && was && history.state && history.state.shat === 'chat') history.back();
    if (showChat) {
      const chat = state.chats.get(state.active);
      if (chat) { chat.unread = 0; updateTitle(); renderList(); }
    }
  }
  window.addEventListener('popstate', () => {
    if (appEl.classList.contains('show-chat')) {
      appEl.classList.remove('show-chat');
      closeModal();
    }
  });

  // ---------- Janelas ----------
  function openModal(id) {
    $('modal-backdrop').hidden = false;
    for (const m of document.querySelectorAll('.modal')) m.hidden = m.id !== id;
  }
  function closeModal() {
    $('modal-backdrop').hidden = true;
    for (const m of document.querySelectorAll('.modal')) m.hidden = true;
  }
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop') || e.target.hasAttribute('data-close')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('modal-backdrop').hidden) closeModal();
  });

  function showNewChat() {
    $('new-name').value = '';
    openModal('modal-new');
    setTimeout(() => $('new-name').focus(), 0);
  }

  function showInvite(chat) {
    const link = inviteLink(chat);
    $('invite-link').textContent = link;
    const hostName = chat.isHost ? 'tu' : ((chat.members.get(chat.host) || {}).name || 'quem criou a conversa');
    $('invite-host').textContent = hostName;
    $('share-btn').hidden = !navigator.share;
    openModal('modal-invite');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
      ta.remove();
      return ok;
    }
  }

  function fillInfo(chat) {
    paintAvatar($('info-avatar'), chat.key, chat.name);
    $('info-title').textContent = chat.name;
    $('info-sub').textContent = statusLine(chat).text;
    const ul = $('member-list');
    ul.textContent = '';
    const ids = Array.from(chat.members.keys()).sort((a, b) => (a === chat.host ? -1 : b === chat.host ? 1 : 0));
    for (const id of ids) {
      const m = chat.members.get(id);
      const li = el('li');
      const av = el('div', 'avatar avatar-sm');
      paintAvatar(av, id, m.name);
      const t = el('div');
      t.append(el('div', 'm-name', m.name + (id === state.me.id ? ' (tu)' : '')));
      t.append(el('div', 'm-role', id === chat.host ? 'criou a conversa' : 'membro'));
      li.append(av, t);
      ul.append(li);
    }
    if (!ids.length) ul.append(el('li', 'm-role', 'Ninguém ligado.'));
    $('leave-btn').textContent = chat.isHost ? 'Terminar conversa' : (chat.status === 'closed' ? 'Apagar conversa' : 'Sair da conversa');
  }

  // Acordar o servidor enquanto a pessoa escreve o nome.
  wakeServer();

  // ---------- Eventos da interface ----------
  $('welcome-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = oneLine($('name-input').value, MAX_NAME);
    if (!name) return;
    state.me.name = name;
    $('welcome').hidden = true;
    appEl.hidden = false;
    document.documentElement.classList.add('in-app');
    $('me-name').textContent = name;
    renderList();
    renderChat();
    startPeer();
    paintAvatar($('me-avatar'), state.me.id, name);
    const inv = parseInvite(location.hash);
    history.replaceState(null, '', location.pathname + location.search);
    if (inv) joinChat(inv);
  });

  $('new-chat-btn').addEventListener('click', showNewChat);
  $('empty-new-btn').addEventListener('click', showNewChat);
  $('new-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = oneLine($('new-name').value, MAX_CHAT_NAME);
    if (!name) return;
    closeModal();
    createChat(name);
  });

  $('back-btn').addEventListener('click', () => setMobileView(false));
  $('invite-btn').addEventListener('click', () => {
    const chat = state.chats.get(state.active);
    if (chat) showInvite(chat);
  });
  const openInfo = () => {
    const chat = state.chats.get(state.active);
    if (!chat) return;
    fillInfo(chat);
    openModal('modal-info');
  };
  $('info-btn').addEventListener('click', openInfo);
  $('chat-title-btn').addEventListener('click', openInfo);
  $('leave-btn').addEventListener('click', () => {
    const chat = state.chats.get(state.active);
    if (chat) leaveChat(chat);
  });

  $('copy-btn').addEventListener('click', async () => {
    const ok = await copyText($('invite-link').textContent);
    toast(ok ? 'Link copiado' : 'Não deu para copiar. Seleciona o link e copia à mão.');
  });
  $('share-btn').addEventListener('click', async () => {
    const chat = state.chats.get(state.active);
    if (!chat) return;
    try {
      await navigator.share({ title: 'Shat', text: 'Vem conversar comigo no Shat: ' + chat.name, url: inviteLink(chat) });
    } catch (e) { /* cancelado */ }
  });

  const input = $('msg-input');
  const autosize = () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
  };
  input.addEventListener('input', () => { autosize(); if (input.value.trim()) sendTyping(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });
  // Tocar no botão de enviar não tira o foco da caixa de texto: o teclado
  // fica aberto e o Safari não volta a deslocar a página (evita o "salto").
  $('send-btn').addEventListener('pointerdown', (e) => { if (document.activeElement === input) e.preventDefault(); });
  $('send-btn').addEventListener('mousedown', (e) => { if (document.activeElement === input) e.preventDefault(); });
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value;
    if (!text.trim()) return;
    sendMessage(text);
    input.value = '';
    autosize();
    if (coarse && document.activeElement !== input) input.focus({ preventScroll: true });
  });

  // Ao voltar ao separador, limpar não lidas da conversa aberta.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    const chat = state.chats.get(state.active);
    if (chat && (!mobile() || appEl.classList.contains('show-chat'))) {
      chat.unread = 0;
      updateTitle();
      renderList();
    }
  });

  // Avisar antes de fechar/atualizar: tudo se perde.
  window.addEventListener('beforeunload', (e) => {
    if (state.chats.size === 0) return;
    e.preventDefault();
    e.returnValue = '';
  });
  // Ao sair, avisar os outros de imediato.
  window.addEventListener('pagehide', () => {
    for (const chat of state.chats.values()) {
      if (chat.isHost) broadcast(chat, { t: 'end', why: 'left' });
    }
    if (state.peer) { try { state.peer.destroy(); } catch (e) { /* ignorar */ } }
  });

  // iPhone/Safari: o teclado não encolhe a página, só a área visível.
  // Ajustar a app à área visível para o cabeçalho e a caixa de texto ficarem
  // sempre no sítio certo, sem espaço em branco por cima do teclado.
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const box = $('messages');
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      // A app fica presa ao topo da área visível e o fundo fica no ponto
      // mais alto entre o fim da área visível e o fim da janela (onde o
      // navegador põe a sua própria barra). Assim funciona tanto nos
      // navegadores que tapam a página com o teclado (iOS antigo) como nos
      // que encolhem a janela (Android, iOS 26), sem números fixos.
      const root = document.documentElement;
      const zoomed = vv.scale > 1.01;
      // A página nunca deve ter scroll: se o navegador a deslocou para
      // mostrar a caixa de texto, voltar ao topo (a app já se ajusta sozinha).
      if (!zoomed && (window.scrollY || document.documentElement.scrollTop || document.body.scrollTop)) {
        window.scrollTo(0, 0);
        document.documentElement.scrollTop = 0;
        document.body.scrollTop = 0;
      }
      const top = zoomed ? 0 : Math.max(0, vv.offsetTop);
      const layoutH = root.clientHeight;
      const inset = zoomed ? 0 : Math.max(0, layoutH - vv.height - vv.offsetTop);
      root.style.setProperty('--vv-top', top + 'px');
      root.style.setProperty('--kb-inset', inset + 'px');
      root.classList.toggle('kb-open', !zoomed && screen.height - vv.height > 250);
      if (atBottom) box.scrollTop = box.scrollHeight;
    };
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; fit(); }); };
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    addEventListener('resize', schedule);
    // Repor de imediato (sem esperar pelo próximo frame) para não se ver o salto.
    addEventListener('scroll', () => { if (window.scrollY) fit(); schedule(); });
    vv.addEventListener('scroll', () => { if (window.scrollY) fit(); });
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', () => setTimeout(schedule, 50));
    fit();

    // Diagnóstico: abrir com ?debug para ver as medidas do ecrã.
    if (new URLSearchParams(location.search).has('debug')) {
      const probe = el('div');
      probe.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;pointer-events:none';
      const box = el('div');
      box.style.cssText = 'position:fixed;left:4px;top:60px;z-index:99;background:rgba(200,0,0,.85);color:#fff;font:12px/1.3 monospace;padding:4px 6px;border-radius:6px;pointer-events:none;white-space:pre';
      document.body.append(probe, box);
      const show = () => {
        const a = appEl.getBoundingClientRect();
        const c = $('composer').getBoundingClientRect();
        box.textContent = [
          'inner ' + innerWidth + 'x' + innerHeight,
          'client ' + document.documentElement.clientHeight,
          'inset ' + getComputedStyle(document.documentElement).getPropertyValue('--kb-inset'),
          'vv h ' + vv.height.toFixed(1) + ' top ' + vv.offsetTop.toFixed(1) + ' pageTop ' + vv.pageTop.toFixed(1),
          'scrollY ' + scrollY,
          'fixedBottom ' + probe.getBoundingClientRect().bottom.toFixed(1),
          'app ' + a.top.toFixed(1) + '..' + a.bottom.toFixed(1),
          'composer bottom ' + c.bottom.toFixed(1),
          'screen ' + screen.height,
        ].join('\n');
      };
      vv.addEventListener('resize', show);
      vv.addEventListener('scroll', show);
      addEventListener('scroll', show);
      setInterval(show, 500);
    }
  }

  // Arrastar o dedo só faz scroll de zonas com scroll (mensagens, lista,
  // janelas, caixa de texto longa). Tudo o resto fica parado: sem isto o
  // Safari arrasta a página inteira quando o teclado está aberto.
  let touchY = 0;
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) touchY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return; // deixar o zoom com dois dedos
    const dy = e.touches[0].clientY - touchY; // > 0: dedo para baixo (scroll para cima)
    let node = e.target instanceof Element ? e.target : null;
    while (node && node !== document.body) {
      const st = getComputedStyle(node);
      if (/(auto|scroll)/.test(st.overflowY) && node.scrollHeight > node.clientHeight + 1) {
        const atTop = node.scrollTop <= 0;
        const atBottom = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
        if ((dy > 0 && atTop) || (dy < 0 && atBottom)) break; // chegou ao limite
        return; // esta zona pode fazer scroll: deixar
      }
      node = node.parentElement;
    }
    if (e.cancelable) e.preventDefault();
  }, { passive: false });

  // Ecrã inicial
  if (parseInvite(location.hash)) {
    $('welcome-invite').hidden = false;
    $('welcome-btn').textContent = 'Entrar na conversa';
  }
  if (typeof Peer === 'undefined' || !window.RTCPeerConnection) {
    $('welcome-btn').disabled = true;
    $('welcome-invite').hidden = false;
    $('welcome-invite').textContent = 'Este navegador não suporta ligações diretas (WebRTC).';
  }
})();
