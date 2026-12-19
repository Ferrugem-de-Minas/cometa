# Cometa

Cliente de API para desktop feito com **Tauri 2 + Rust**, construído a partir do código do
**Insomnia 10.3.0** (dezembro de 2024, licença Apache 2.0). A interface é a do Insomnia, com nome,
logo e tema próprios; tudo o que no Insomnia rodava no Electron/Node agora roda em Rust.

Tudo fica salvo no seu computador. Não há conta, login nem nuvem.

## O que funciona

| Área | Situação |
| --- | --- |
| Requisições HTTP (REST) | Motor próprio em Rust (reqwest): redirects, cookies, proxy, HTTP/1.1 e HTTP/2, gzip/deflate/brotli, timeline no estilo do curl |
| Autenticação | Basic, Digest, NTLM, Bearer, API Key, AWS IAM, Hawk, ASAP, Netrc e OAuth 1.0/2.0 (inclui authorization code com PKCE em janela própria) |
| Certificados | Certificados de cliente (PEM/PFX) e CA personalizada, opção de não validar SSL |
| GraphQL | Consultas, variáveis e introspecção do schema |
| WebSocket | Em Rust (tokio-tungstenite) |
| Server-Sent Events | Em Rust, com a lista de eventos em tempo real |
| gRPC | Em Rust (tonic): unário, stream do servidor, stream do cliente, bidirecional, reflexão do servidor e Buf reflection |
| Scripts | Pre-request e after-response (`insomnia.*`), testes e Collection Runner |
| Assistente de IA | Chat com o Claude para organizar a coleção, criar rotas a partir de um cURL, renomear, mover e editar, com "Desfazer" |
| Coleções, ambientes, design de API (OpenAPI), template tags | Como no Insomnia |
| Importação/exportação | Insomnia, Postman (inclusive dump .zip), OpenAPI/Swagger, HAR, cURL, WSDL |
| Mock servers | Servidor de mocks embutido em `http://127.0.0.1:4010` (compatível com o mockbin), com histórico de chamadas |
| Git Sync | Clonar, commit, push, pull, branches e histórico (URL + usuário + token) |
| Plugins | Instalação pelo npm (Preferences → Plugins) e carregamento de plugins locais |
| Temas | Todos os do Insomnia, mais os temas Cometa claro e escuro |

### Diferenças em relação ao Insomnia

- Sem conta e sem nuvem: não há login, Cloud Sync nem colaboração. A IA da Kong saiu; no lugar
  há o assistente descrito abaixo, que é opcional.
  A organização "Pessoal" e o selo "Local" substituem a conta.
- Mocks "na nuvem" rodam no servidor embutido no próprio Cometa.
- Git Sync usa a aba **Git** (URL do repositório, usuário e token de acesso). Os botões de login com
  GitHub/GitLab do Insomnia dependiam dos aplicativos OAuth da Kong e foram retirados; para GitHub
  ou GitLab use um personal access token.
- Plugins rodam dentro da janela do app. Plugins que dependem de módulos nativos do Node não funcionam.

## Assistente de IA

O botão **Assistente**, no topo, abre um chat com o Claude sobre a coleção aberta. Exemplos:
"organize as rotas soltas em pastas por assunto", "dê nomes claros às rotas" ou "adicione esta
rota" com um cURL colado.

- Usa a sua assinatura do Claude, pelo [Claude Code](https://claude.com/claude-code) instalado no
  computador. Clique em **Conectar ao Claude** na primeira vez, se ainda não tiver feito login.
- O Claude só pede ações; quem executa é o Cometa, e só na coleção aberta. Excluir pede
  confirmação, e cada pedido tem um botão **Desfazer**. Ele não envia requisições.
- O Claude recebe os nomes e as URLs da coleção, as variáveis dos ambientes e, quando precisa, os
  detalhes de uma rota. Tokens, senhas e cookies são trocados por `‹oculto›` antes, pelo nome do
  campo ou pelo formato do valor. Um segredo num campo de nome comum pode passar.
- O cURL é lido dentro do app, então os segredos dele vão para a rota sem passar pelo Claude.
- As respostas das requisições não são enviadas. A conversa some ao fechar o app.

O código fica em `packages/insomnia/src/ai/` (leitura do cURL, ações, desfazer e conversa) e em
`src-tauri/src/ai.rs` (chamada do Claude Code).

### Pelo terminal (MCP)

Enquanto está aberto, o Cometa também atende o Claude Code do terminal. Cadastre uma vez:

```bash
claude mcp add --scope user cometa -- cometa mcp
```

No AppImage, troque `cometa` pelo caminho do arquivo; o painel do Assistente mostra o comando
pronto. Depois é só pedir: "leia as rotas deste backend e crie no Cometa as que faltam".

- Com o app fechado, as ferramentas avisam que é preciso abri-lo.
- **Excluir** e **enviar requisições** esperam a confirmação na janela do Cometa.
- O painel do Assistente mostra o que foi feito, com **Desfazer** para o pedido inteiro.
- Os segredos salvos são escondidos como no chat. O que você escrever no terminal, inclusive um
  cURL com token, o Claude vê.
- A comunicação é por um soquete local (`$XDG_RUNTIME_DIR/cometa.sock`) que só o seu usuário
  acessa. Não abre porta de rede.

O código fica em `src-tauri/src/mcp.rs` e em `packages/insomnia/src/ai/mcp.ts`; as ferramentas
são descritas em `mcp-tools.json`.

## Como rodar

Pré-requisitos:

- [Node.js](https://nodejs.org) 20 ou mais novo
- [Rust](https://rustup.rs) estável
- As dependências de sistema do Tauri: <https://v2.tauri.app/start/prerequisites/>
  (no Windows: WebView2 e as Build Tools do Visual Studio; no Linux: webkit2gtk 4.1 e afins)

```bash
npm install          # o .npmrc já desliga os scripts de instalação (Electron e libcurl não são usados)
npm run dev          # abre o Cometa em modo de desenvolvimento
npm run build        # gera os instaladores em src-tauri/target/release/bundle/
```

### Versões e atualização automática

Cada push na `main` roda o workflow `.github/workflows/ci.yml`, que testa, compila, assina e
publica uma versão nova para Linux (`.AppImage` e `.deb`) em
[Releases](https://github.com/Ferrugem-de-Minas/cometa/releases). Mudanças só em documentação não
geram versão.

O app instalado procura versão nova ao abrir e a cada 5 minutos, baixa em segundo plano e pergunta
antes de reiniciar. Prefira o **AppImage**: ele se atualiza sem pedir senha. O `.deb` pede a senha
do computador a cada atualização.

O número da versão é o `<maior>.<menor>` do `tauri.conf.json` mais o número da execução do workflow.

Os dados ficam na pasta do app (`%APPDATA%\app.cometa.desktop` no Windows,
`~/Library/Application Support/app.cometa.desktop` no macOS, `~/.local/share/app.cometa.desktop`
no Linux). O formato dos bancos é o mesmo do Insomnia (`insomnia.*.db`), e um backup é feito em
`backups/<versão>` na primeira abertura de cada versão.

## Como o código está organizado

```
packages/insomnia/        interface do Insomnia 10.3 (React), com as mudanças do Cometa
  src/tauri/              ponte entre a interface e o Rust (substitui o processo principal do Electron)
    shims/                substitutos de electron, fs, os, path, process...
    bridge/               window.main, diálogos, arquivos, menu de contexto, plugins, backup
    network/              HTTP, WebSocket, SSE e gRPC do lado da interface
  vite.tauri.config.ts    build da interface para o Tauri
packages/insomnia-sdk/    SDK dos scripts (insomnia.*), do Insomnia
packages/insomnia-testing/ testes unitários (mocha), do Insomnia
src-tauri/                app Tauri em Rust
  src/http.rs             motor HTTP (auth, cookies, redirects, timeline)
  src/ws.rs, sse.rs       WebSocket e Server-Sent Events
  src/grpc.rs             gRPC e reflexão
  src/mock.rs             servidor de mocks embutido
  src/githttp.rs          transporte HTTP do Git Sync
  src/plugins.rs          instalação de plugins pelo npm
  src/fs.rs, oauth.rs     arquivos, janela de OAuth, NTLM, dump do Postman
```

## Licença e créditos

O Cometa é baseado no [Insomnia](https://github.com/Kong/insomnia), © Kong Inc., distribuído sob a
[Apache License 2.0](LICENSE). Este projeto mantém essa licença. A lista das mudanças feitas sobre o
código original está em [NOTICE](NOTICE).

"Insomnia" e "Kong" são marcas da Kong Inc. O Cometa não é afiliado nem endossado pela Kong.
