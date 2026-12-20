# Project instructions

## Language

Everything public on GitHub is written in English, even when the conversation with the maintainer is in Portuguese:

- commit messages, pull requests, issues and release notes;
- the repository description and topics;
- `README.md` and new files in `docs/`.

Brazilian Portuguese is kept in two places, next to English:

- **`README.pt-BR.md`**: the translation of `README.md`. Each file links to the other at the top. When you change one, change the other in the same commit.
- **The app interface**: it follows the system language, Portuguese or English. Every text shown to the user needs both versions, side by side: `tr("Salvar", "Save")` in TypeScript and Rust, or `trf!("Porta {port}", "Port {port}")` in Rust when it has values. The helpers are in `packages/insomnia/src/common/i18n.ts` and `src-tauri/src/i18n.rs`. Use `locale` for dates and numbers. Never compare against a translated text to make decisions. The interface inherited from Insomnia is in English only, and the MCP tools (names, parameters, descriptions and replies to Claude) are always in English, without `tr`.

If `README.md` is still in Portuguese, don't mix languages in it. Move the text to `README.pt-BR.md` and write the English `README.md` when the maintainer asks, and always before the repository becomes public.

Don't rewrite old commits or translate existing code comments just to change their language.

## Commits and releases

- Every push to `main` that changes anything other than `.md` files or `docs/` builds and publishes a new version, and installed apps update themselves to it.
- The release notes are the message of the last commit in the push, so write it for users: what changed for them, in plain English.
- Commit messages follow Conventional Commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:` and so on, with `!` for breaking changes (`feat!:`). After the type, say what changed for users, because this line opens the release notes: `feat: open the folder picker where you added the last project`.
- For a change that doesn't affect the app (a license, for example), add `[skip ci]` to the commit message.
- Never commit tokens, passwords, keys or real server names, including in screenshots and examples.
