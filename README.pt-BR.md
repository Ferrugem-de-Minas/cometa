# Cometa

[English](README.md) | **Português**

Cliente de API para desktop feito com **Tauri 2 + Rust**, construído a partir do código do
**Insomnia 10.3.0** (dezembro de 2024, licença Apache 2.0). A interface é a do Insomnia, com nome,
logo e tema próprios. O Electron saiu: rede, arquivos, mocks e atualizações rodam em Rust, enquanto a
interface, o banco de dados, os templates, os scripts e os plugins continuam em JavaScript, no WebView do sistema.

A interface é em inglês, como a do Insomnia. As partes próprias do Cometa aparecem em português quando o
sistema está em português.

Tudo fica salvo no seu computador. Não há conta, login nem nuvem.

> **Sem Electron e sem Chromium embutido.** A janela usa o WebKit que o Linux já tem. A interface ocupa cerca
> de 230 MB ao abrir e 360 MB logo depois de passar por 40 requisições, e volta para cerca de 240 MB quando
> fica parada (PSS mais swap, no Ubuntu 24.04, em uma coleção com 635 requisições).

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
| MCP | O Claude Code do terminal faz tudo o que o app faz (rotas de todos os tipos, ambientes, Git, testes, mocks, importação e exportação, plugins, preferências), com "Desfazer" |
| Coleções, ambientes, design de API (OpenAPI), template tags | Como no Insomnia |
| Importação/exportação | Insomnia, Postman (inclusive dump .zip), OpenAPI/Swagger, HAR, cURL, WSDL |
| Mock servers | Servidor de mocks embutido em `http://127.0.0.1:4010` (compatível com o mockbin), com histórico de chamadas |
| Git Sync | Clonar, commit, push, pull, branches e histórico (URL + usuário + token) |
| Plugins | Instalação pelo npm (Preferences → Plugins) e carregamento de plugins locais |
| Temas | Todos os do Insomnia, mais os temas Cometa claro e escuro |

### Diferenças em relação ao Insomnia

- Sem conta e sem nuvem: não há login, Cloud Sync nem colaboração. A IA da Kong saiu; no lugar
  há o MCP descrito abaixo, que é opcional.
  A organização "Pessoal" e o selo "Local" substituem a conta.
- Mocks "na nuvem" rodam no servidor embutido no próprio Cometa.
- Git Sync usa a aba **Git** (URL do repositório, usuário e token de acesso). Os botões de login com
  GitHub/GitLab do Insomnia dependiam dos aplicativos OAuth da Kong e foram retirados; para GitHub
  ou GitLab use um personal access token.
- Plugins rodam dentro da janela do app. Plugins que dependem de módulos nativos do Node não funcionam.
- A prévia em HTML de uma resposta não roda scripts nem carrega folhas de estilo externas, e PDFs abrem no
  leitor de PDF do sistema.

## Uso pelo terminal (MCP)

Enquanto está aberto, o Cometa atende pedidos do [Claude Code](https://claude.com/claude-code) do terminal. Cadastre uma vez:

```bash
claude mcp add --scope user cometa -- cometa mcp
```

No AppImage, troque `cometa` pelo caminho do arquivo; o botão **Claude**, no topo, mostra o comando
pronto. Depois é só pedir: "leia as rotas deste backend e crie no Cometa as que faltam".

- Com o app fechado, as ferramentas avisam que é preciso abri-lo.
- Ele cobre o app inteiro: projetos, coleções, rotas HTTP, GraphQL, WebSocket, SSE e gRPC (inclusive de vários cURLs
  de uma vez), ambientes, scripts, Runner, respostas guardadas, geração de código, documentos OpenAPI, suítes de teste,
  mocks, cookies, certificados, Git Sync, importação e exportação, plugins e preferências.
- **Espera a sua confirmação na janela do Cometa:** excluir, salvar scripts e testes, enviar, conectar, rodar pastas,
  exportar, enviar para o Git, plugins e preferências que afetam a segurança. Ela mostra o endereço com as variáveis
  resolvidas e os arquivos que vão junto; um script de antes do envio ainda pode trocá-lo.
- **Tokens do Git e senhas de certificado são digitados na janela do app**, nunca na conversa.
- O botão **Claude** mostra o que foi feito, com **Desfazer** para o pedido inteiro. O histórico
  some ao fechar o app. Git, requisições enviadas e respostas excluídas não são desfeitos.
- O Claude recebe nomes, URLs, variáveis e, quando pede, os detalhes das rotas e as respostas, as dos
  envios e as guardadas. Tokens, senhas e cookies viram `‹hidden›` antes, pelo nome do campo ou pelo formato do
  valor; um segredo num campo de nome comum pode passar. O que você escrever no terminal,
  inclusive um cURL com token, ele vê.
- A comunicação é por um soquete local (`$XDG_RUNTIME_DIR/cometa.sock`) que só o seu usuário
  acessa. Não abre porta de rede.

Os nomes das ferramentas e as respostas delas ao Claude são sempre em inglês. O código fica em
`src-tauri/src/mcp.rs` e em `packages/insomnia/src/mcp/`; as ferramentas
são descritas em `tools.json`.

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
`backups/<versão>` na primeira abertura de cada versão. Ficam guardados os 10 mais recentes.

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
