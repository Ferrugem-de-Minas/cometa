import { invoke } from '@tauri-apps/api/core';
import React, { type FC, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from 'react-aria-components';
import { useNavigate, useParams, useRevalidator } from 'react-router-dom';

import { type AppActions, type Entry, type Session, useSession } from '../../ai/session';
import { Icon } from './icon';

interface Status {
  installed: boolean;
  loggedIn: boolean;
  email: string;
}

interface Props {
  organizationId: string;
  projectId?: string;
  workspaceId?: string;
  onClose: () => void;
}

const button = 'px-3 py-1 flex items-center justify-center gap-2 rounded-sm text-xs text-[--color-font] border border-solid border-[--hl-md] hover:bg-[--hl-xs] disabled:opacity-50 transition-colors';
const primary = 'px-3 py-1 flex items-center justify-center gap-2 rounded-sm text-xs font-semibold text-[--color-font-surprise] bg-[--color-surprise] hover:bg-opacity-90 disabled:opacity-50 transition-colors';

/** Chat com o Claude ao lado da coleção aberta. */
export const Assistant: FC<Props> = props => {
  const [status, setStatus] = useState<Status | null>(null);
  const check = useCallback(() => invoke<Status>('ai_status').then(setStatus), []);
  useEffect(() => {
    check();
  }, [check]);

  return (
    <aside aria-label="Assistente" className="w-[380px] flex-shrink-0 h-full flex flex-col border-l border-solid border-[--hl-md] bg-[--color-bg] text-sm text-[--color-font]">
      {!status ? (
        <Shell onClose={props.onClose}><p className="text-[--hl]">Conferindo o Claude…</p></Shell>
      ) : !status.loggedIn ? (
        <Shell onClose={props.onClose}><Connect status={status} check={check} /></Shell>
      ) : !props.workspaceId ? (
        <Shell onClose={props.onClose}><p className="text-[--hl]">Abra uma coleção para conversar sobre ela.</p></Shell>
      ) : (
        <Chat {...props} workspaceId={props.workspaceId} onSignedOut={check} />
      )}
    </aside>
  );
};

const Header: FC<{ onClose: () => void; children?: React.ReactNode }> = ({ onClose, children }) => (
  <div className="flex items-center gap-2 px-3 h-[40px] flex-shrink-0 border-b border-solid border-[--hl-md]">
    <Icon icon="wand-magic-sparkles" className="text-[--color-surprise]" />
    <span className="font-semibold flex-1">Assistente</span>
    {children}
    <Button aria-label="Fechar o assistente" onPress={onClose} className="h-6 aspect-square flex items-center justify-center rounded-sm hover:bg-[--hl-xs]">
      <Icon icon="x" />
    </Button>
  </div>
);

const Shell: FC<{ onClose: () => void; children: React.ReactNode }> = ({ onClose, children }) => (
  <>
    <Header onClose={onClose} />
    <div className="p-4 flex flex-col gap-3 overflow-y-auto">{children}</div>
  </>
);

const Connect: FC<{ status: Status; check: () => Promise<void> }> = ({ status, check }) => {
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // O login termina no navegador: confere de tempos em tempos até aparecer.
  useEffect(() => {
    if (!url) {
      return;
    }
    const timer = setInterval(check, 3000);
    return () => clearInterval(timer);
  }, [url, check]);

  if (!status.installed) {
    return (
      <>
        <p>O assistente usa o Claude Code deste computador para entrar com a sua assinatura. Instale com:</p>
        <code className="p-2 rounded-sm bg-[--hl-xs] select-text break-all">npm install -g @anthropic-ai/claude-code</code>
        <Button className={button} onPress={() => check()}>Conferir de novo</Button>
      </>
    );
  }
  const attempt = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    await action().catch(err => setError(String(err)));
    setBusy(false);
  };
  return (
    <>
      <p>Converse com o Claude para organizar a coleção ou criar rotas a partir de um cURL. Ele usa a sua assinatura do Claude.</p>
      <Button className={primary} isDisabled={busy} onPress={() => attempt(async () => setUrl(await invoke<string>('ai_login')))}>
        <Icon icon="key" /> Conectar ao Claude
      </Button>
      {url && (
        <form
          className="flex flex-col gap-2"
          onSubmit={e => {
            e.preventDefault();
            attempt(async () => {
              await invoke('ai_login_code', { code });
              setCode('');
            });
          }}
        >
          <p className="text-[--hl]">A página do Claude abriu no navegador. Se aparecer um código, cole aqui:</p>
          <div className="flex gap-2">
            <input
              aria-label="Código do Claude"
              className="flex-1 min-w-0 px-2 py-1 rounded-sm border border-solid border-[--hl-sm] bg-[--color-bg] text-[--color-font]"
              value={code}
              onChange={e => setCode(e.target.value)}
            />
            <Button type="submit" className={button} isDisabled={busy || !code.trim()}>Enviar</Button>
          </div>
        </form>
      )}
      {error && <p className="text-[--color-danger]">{error}</p>}
    </>
  );
};

const EXAMPLES = [
  'Organize as rotas soltas em pastas por assunto',
  'Dê nomes claros às rotas que só têm a URL como nome',
  'Crie uma rota a partir deste cURL: ',
];

const Chat: FC<Props & { workspaceId: string; onSignedOut: () => void }> = ({ organizationId, projectId, workspaceId, onClose, onSignedOut }) => {
  const session = useSession(workspaceId);
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  const { requestId } = useParams() as { requestId?: string };
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const count = session.entries.length;

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [count, session.busy]);

  const app: AppActions = {
    open: id => navigate(`/organization/${organizationId}/project/${projectId}/workspace/${workspaceId}/debug/request/${id}`),
    refresh: revalidate,
  };
  const send = () => {
    if (!text.trim() || session.busy) {
      return;
    }
    setText('');
    session.send(text, requestId, app).then(onSignedOut);
  };

  return (
    <>
      <Header onClose={onClose}>
        {count > 0 && (
          <Button className="px-2 h-6 text-xs rounded-sm text-[--hl] hover:bg-[--hl-xs] disabled:opacity-50" isDisabled={session.busy} onPress={() => session.clear()}>
            Nova conversa
          </Button>
        )}
      </Header>
      <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-3" aria-live="polite">
        {count === 0 && (
          <div className="flex flex-col gap-2">
            <p className="text-[--hl] leading-normal">Peça mudanças nesta coleção ou cole um cURL. Tokens e senhas salvos nas rotas e no cURL não são enviados ao Claude.</p>
            {EXAMPLES.map(example => (
              <Button
                key={example}
                className="text-left px-3 py-2 rounded-md border border-solid border-[--hl-sm] hover:bg-[--hl-xs] leading-normal"
                onPress={() => {
                  setText(example);
                  input.current?.focus();
                }}
              >
                {example.trim()}
              </Button>
            ))}
            <Terminal />
          </div>
        )}
        {session.entries.map((entry, i) => <EntryView key={i} entry={entry} session={session} app={app} />)}
        {session.busy && !session.entries.some(e => e.kind === 'confirm' && e.answer === undefined) && (
          <p className="flex items-center gap-2 text-[--hl]"><Icon icon="spinner" className="animate-spin" /> Trabalhando…</p>
        )}
        <div ref={bottom} />
      </div>
      <div className="p-3 border-t border-solid border-[--hl-md] flex flex-col gap-2">
        <textarea
          ref={input}
          aria-label="Mensagem para o assistente"
          placeholder="Peça algo ou cole um cURL"
          rows={4}
          className="w-full resize-none rounded-md border border-solid border-[--hl-sm] focus:border-[--color-surprise] outline-none bg-[--color-bg] text-[--color-font] p-2 leading-normal"
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="flex items-center justify-between">
          <span className="text-xs text-[--hl]">Shift+Enter quebra a linha</span>
          {session.busy ? (
            <Button className={button} onPress={() => session.stop()}><Icon icon="stop" /> Parar</Button>
          ) : (
            <Button className={primary} isDisabled={!text.trim()} onPress={send}><Icon icon="paper-plane" /> Enviar</Button>
          )}
        </div>
      </div>
    </>
  );
};

/** Como usar o Cometa pelo Claude Code do terminal (MCP). */
const Terminal: FC = () => {
  const [command, setCommand] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    invoke<string>('mcp_command').then(setCommand);
  }, []);
  return (
    <div className="mt-2 pt-3 border-t border-solid border-[--hl-sm] flex flex-col gap-2 leading-normal">
      <p className="text-[--hl]"><Icon icon="terminal" /> Também dá para pedir pelo Claude Code do terminal, com o Cometa aberto. Rode uma vez:</p>
      <span className="p-2 rounded-sm bg-[--hl-xs] font-mono text-xs select-text break-all">{command}</span>
      <Button
        className={`${button} self-start`}
        onPress={() => {
          window.clipboard.writeText(command);
          setCopied(true);
        }}
      >
        <Icon icon="copy" /> {copied ? 'Copiado' : 'Copiar'}
      </Button>
    </div>
  );
};

const EntryView: FC<{ entry: Entry; session: Session; app: AppActions }> = ({ entry, session, app }) => {
  switch (entry.kind) {
    case 'user':
      return <div className="flex-shrink-0 self-end max-w-[90%] max-h-48 overflow-y-auto rounded-md px-3 py-2 bg-[--hl-sm] whitespace-pre-wrap [overflow-wrap:anywhere] leading-normal select-text">{entry.text}</div>;
    case 'assistant':
      return <div className="whitespace-pre-wrap [overflow-wrap:anywhere] leading-normal select-text">{rich(entry.text)}</div>;
    case 'error':
      return <div className="text-[--color-danger] [overflow-wrap:anywhere] leading-normal select-text">{entry.text}</div>;
    case 'results':
      return (
        <ul className="flex-shrink-0 flex flex-col gap-1 rounded-md border border-solid border-[--hl-sm] p-2 text-xs max-h-64 overflow-y-auto">
          {entry.external && <li className="flex items-center gap-2 text-[--hl]"><Icon icon="terminal" className="w-3" /> Pelo terminal</li>}
          {entry.results.map((r, i) => (
            <li key={i} className={`flex items-start gap-2 leading-normal ${r.ok ? '' : 'text-[--color-warning]'}`}>
              <Icon icon={r.icon as any} className="w-3 mt-1 flex-shrink-0 text-[--hl]" />
              <span className="flex-1 min-w-0 [overflow-wrap:anywhere]">{r.label}</span>
              {r.openId && <Button className="text-[--color-surprise] hover:underline" onPress={() => app.open(r.openId!)}>Abrir</Button>}
            </li>
          ))}
        </ul>
      );
    case 'confirm':
      return (
        <div className="rounded-md border border-solid border-[--color-danger] p-3 flex flex-col gap-2">
          <p className="font-semibold">{entry.title}</p>
          <ul className="text-xs max-h-40 overflow-y-auto flex flex-col gap-1">
            {entry.items.map((item, i) => <li key={i} className="[overflow-wrap:anywhere]">{item}</li>)}
          </ul>
          {entry.answer === undefined ? (
            <div className="flex gap-2">
              <Button className={`${button} !border-[--color-danger] text-[--color-danger]`} onPress={() => session.answer(entry, true)}>Excluir</Button>
              <Button className={button} onPress={() => session.answer(entry, false)}>Cancelar</Button>
            </div>
          ) : <p className="text-xs text-[--hl]">{entry.answer ? 'Confirmado' : 'Cancelado'}</p>}
        </div>
      );
    case 'undo':
      return entry.state === 'done' ? (
        <p className="text-xs text-[--hl]">
          Desfeito.{entry.kept ? ` ${entry.kept} ${entry.kept === 1 ? 'item ficou como está, porque mudou' : 'itens ficaram como estão, porque mudaram'} depois.` : ''}
        </p>
      ) : (
        <Button className={`${button} self-start`} isDisabled={!session.canUndo(entry)} onPress={() => session.undo(entry, app)}>
          <Icon icon="rotate-left" /> Desfazer
        </Button>
      );
    default:
      return null;
  }
};

/** Só `código` e **negrito**. */
function rich(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g).map((part, i) => {
    if (/^`.+`$/.test(part)) {
      return <span key={i} className="px-1 rounded-sm bg-[--hl-xs] font-mono text-xs">{part.slice(1, -1)}</span>;
    }
    return /^\*\*.+\*\*$/.test(part) ? <strong key={i}>{part.slice(2, -2)}</strong> : part;
  });
}
