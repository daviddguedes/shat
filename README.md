# Shat

Conversas de texto que não ficam guardadas em lado nenhum.

**Online:** https://daviddguedes.github.io/shat/

## A ideia

- Nada é guardado num servidor. As mensagens vão **diretamente de navegador
  para navegador** por WebRTC (cifradas com DTLS).
- Tudo vive só na memória da página: sem `localStorage`, `IndexedDB` nem cookies.
- Fechaste ou atualizaste a página? Tudo desaparece: conversas, mensagens e o teu nome.
- Aspeto inspirado no Telegram: lista de conversas à esquerda, balões, "a escrever…",
  vistos, modo escuro automático e layout de telemóvel.

## Como usar

1. Escreve o teu nome e toca em **Começar**.
2. Cria uma conversa e envia o link de convite a quem quiseres.
3. Quem abrir o link escreve o nome e entra. Podem ser várias pessoas (grupo).

A conversa existe enquanto quem a criou tiver o Shat aberto. Se essa pessoa
fechar ou atualizar a página, a conversa acaba para todos.

## Como funciona

- App estático, sem build: `index.html`, `style.css`, `app.js` e
  `vendor/peerjs.min.js` (PeerJS 1.5.5, licença MIT em `vendor/PEERJS-LICENSE.txt`).
- O servidor público gratuito do PeerJS (`0.peerjs.com`) só serve para os
  navegadores se encontrarem (sinalização). Nunca vê as mensagens.
- Quando a rede não deixa ligação direta, o WebRTC pode usar os servidores TURN
  públicos do PeerJS, que só reencaminham dados já cifrados.
- Topologia em estrela: quem cria a conversa é o anfitrião e reencaminha as
  mensagens para os outros membros.
- O link de convite é `.../#j=<id-do-anfitrião>.<id-da-conversa>`. O `#` nunca é
  enviado ao servidor web.

### Limites conhecidos

- No iPhone, se o Safari for para segundo plano durante muito tempo, a ligação
  pode cair e a conversa termina.
- O servidor público do PeerJS é gratuito e sem garantias. Se um dia for preciso,
  dá para correr um servidor próprio (`npx peerjs --port 9000`).

## Correr localmente

```sh
python3 -m http.server 8080
```

Abre http://localhost:8080/. Para testar sem internet, com um servidor PeerJS local:

```sh
npx peerjs --port 9000 -H 127.0.0.1
# depois abre http://localhost:8080/?server=127.0.0.1:9000
```

(O parâmetro `server` só é aceite em `localhost`.)

## Publicar

O branch `gh-pages` tem os mesmos ficheiros na raiz (com `.nojekyll`).
Em Settings > Pages: Source = Deploy from a branch, branch `gh-pages`, pasta `/ (root)`.
