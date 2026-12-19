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
| Coleções, ambientes, design de API (OpenAPI), template tags | Como no Insomnia |
| Importação/exportação | Insomnia, Postman (inclusive dump .zip), OpenAPI/Swagger, HAR, cURL, WSDL |
| Mock servers | Servidor de mocks embutido em `http://127.0.0.1:4010` (compatível com o mockbin), com histórico de chamadas |
| Git Sync | Clonar, commit, push, pull, branches e histórico (URL + usuário + token) |
| Plugins | Instalação pelo npm (Preferences → Plugins) e carregamento de plugins locais |
| Temas | Todos os do Insomnia, mais os temas Cometa claro e escuro |

### Diferenças em relação ao Insomnia

- Sem conta e sem nuvem: não há login, Cloud Sync, colaboração, IA nem atualizações automáticas.
  A organização "Pessoal" e o selo "Local" substituem a conta.
- Mocks "na nuvem" rodam no servidor embutido no próprio Cometa.
- Git Sync usa a aba **Git** (URL do repositório, usuário e token de acesso). Os botões de login com
  GitHub/GitLab do Insomnia dependiam dos aplicativos OAuth da Kong e foram retirados; para GitHub
  ou GitLab use um personal access token.
- Plugins rodam dentro da janela do app. Plugins que dependem de módulos nativos do Node não funcionam.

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

Também dá para gerar os instaladores de Windows, macOS e Linux pelo GitHub Actions:
o workflow `.github/workflows/build.yml` roda a cada tag `v*` ou manualmente.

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
