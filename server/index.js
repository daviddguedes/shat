// Servidor de sinalização do Shat.
//
// Só ajuda os navegadores a encontrarem-se (troca de ofertas/respostas WebRTC).
// As mensagens do chat nunca passam por aqui: vão diretas entre navegadores.
//
// Privacidade:
// - Não escreve registos: nada de console.log de ligações, IDs ou IPs.
// - Não guarda nada em disco nem em base de dados. Só tem em memória a lista
//   de quem está ligado agora; desaparece quando a pessoa sai ou o servidor reinicia.
// - "Descoberta" de pares desligada: ninguém pode pedir a lista de quem está online.
// - Só aceita ligações vindas das origens em ALLOWED_ORIGINS (o site do Shat).
import { PeerServer } from 'peer';
import { WebSocketServer } from 'ws';

const port = Number(process.env.PORT) || 9000;
const allowed = (process.env.ALLOWED_ORIGINS || 'https://daviddguedes.github.io')
  .split(',').map((s) => s.trim()).filter(Boolean);
const originOk = (origin) => !!origin && allowed.includes(origin);

const server = PeerServer({
  port,
  host: '0.0.0.0',
  path: '/',
  key: 'shat',
  allow_discovery: false,
  concurrent_limit: 2000,
  // Sem esta opção o Express não olha para o IP do cliente; não usamos IPs para nada.
  proxied: false,
  corsOptions: { origin: allowed },
  createWebSocketServer: (options) => new WebSocketServer({
    ...options,
    maxPayload: 64 * 1024,
    verifyClient: (info) => originOk(info.origin),
  }),
});

// Erros de sockets individuais (ligações que caem) não devem derrubar o servidor
// nem ser escritos em registo.
server.on('error', () => {});
