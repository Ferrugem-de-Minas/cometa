import { locale, tr } from '../../common/i18n';
import { invoke } from '@tauri-apps/api/core';
import React, { type FC, useEffect, useState } from 'react';
import { Button, Dialog, DialogTrigger, Popover } from 'react-aria-components';

import { undoFromScreen } from '../../mcp/handle';
import { type Entry, undoable, useHistory } from '../../mcp/history';
import { useMcpRefresh } from '../hooks/use-mcp-refresh';
import { Icon } from './icon';

const button = 'px-3 py-1 flex items-center gap-2 rounded-sm text-xs border border-solid border-[--hl-md] hover:bg-[--hl-xs] disabled:opacity-50 transition-colors';

/** Como ligar o Claude Code do terminal ao app e o que ele já fez nesta sessão. */
export const McpButton: FC = () => {
  const [command, setCommand] = useState('');
  const [copied, setCopied] = useState(false);
  const history = useHistory();
  useEffect(() => {
    invoke<string>('mcp_command').then(setCommand);
  }, []);

  return (
    <DialogTrigger onOpenChange={() => setCopied(false)}>
      <Button className="px-3 py-1 flex items-center gap-2 text-xs rounded-full border border-solid border-[--hl-sm] text-[--color-font] hover:bg-[--hl-xs] transition-colors">
        <Icon icon="terminal" /> Claude
      </Button>
      <Popover placement="bottom end" className="w-[400px] max-h-[70vh] overflow-y-auto rounded-md border border-solid border-[--hl-md] bg-[--color-bg] text-[--color-font] shadow-lg">
        <Dialog aria-label={tr('Claude pelo terminal', 'Claude from the terminal')} className="outline-none p-4 flex flex-col gap-3 text-sm leading-normal">
          <p>{tr('Com o Cometa aberto, peça mudanças pelo Claude Code do terminal. Para ligar os dois, rode uma vez:', 'With Cometa open, ask for changes through Claude Code in the terminal. To connect the two, run once:')}</p>
          <div className="flex items-start gap-2">
            <span className="flex-1 min-w-0 p-2 rounded-sm bg-[--hl-xs] font-mono text-xs select-text break-all">{command}</span>
            <Button
              className={button}
              onPress={() => {
                window.clipboard.writeText(command);
                setCopied(true);
              }}
            >
              <Icon icon="copy" /> {copied ? tr('Copiado', 'Copied') : tr('Copiar', 'Copy')}
            </Button>
          </div>
          <p className="font-semibold pt-3 border-t border-solid border-[--hl-sm]">{tr('Feito pelo terminal', 'Done from the terminal')}</p>
          {history.length ? [...history].reverse().map((entry, i) => <Request key={history.length - i} entry={entry} />) : (
            <p className="text-[--hl]">{tr('Nada ainda nesta sessão.', 'Nothing in this session yet.')}</p>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
};

const Request: FC<{ entry: Entry }> = ({ entry }) => {
  const refresh = useMcpRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const undo = async () => {
    setBusy(true);
    await undoFromScreen(entry).catch(err => setError(tr(`Não consegui desfazer tudo: ${err instanceof Error ? err.message : err}`, `Couldn't undo everything: ${err instanceof Error ? err.message : err}`)));
    setBusy(false);
    refresh();
  };
  return (
    <div className="rounded-md border border-solid border-[--hl-sm] p-2 flex flex-col gap-2 text-xs">
      <p className="text-[--hl]">{entry.collectionName} · {new Date(entry.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</p>
      <ul className="flex flex-col gap-1 max-h-48 overflow-y-auto">
        {entry.results.map((r, i) => (
          <li key={i} className="flex items-start gap-2">
            <Icon icon={r.icon as any} className="w-3 mt-1 flex-shrink-0 text-[--hl]" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{r.label}</span>
          </li>
        ))}
      </ul>
      {entry.kept !== undefined ? (
        <p className="text-[--hl]">
          {tr('Desfeito.', 'Undone.')}{entry.kept ? tr(` ${entry.kept} ${entry.kept === 1 ? 'item ficou como está, porque mudou' : 'itens ficaram como estão, porque mudaram'} depois.`, ` ${entry.kept} ${entry.kept === 1 ? 'item was left as it is because it changed' : 'items were left as they are because they changed'} afterwards.`) : ''}
        </p>
      ) : entry.journal.size > 0 && (
        <Button className={`${button} self-start`} isDisabled={busy || undoable(entry.collectionId) !== entry} onPress={undo}>
          <Icon icon="rotate-left" />{tr(' Desfazer', ' Undo')}
        </Button>
      )}
      {error && <p className="text-[--color-danger]">{error}</p>}
    </div>
  );
};
