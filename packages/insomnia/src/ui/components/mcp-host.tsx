import { tr } from '../../common/i18n';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import React, { type FC, useEffect, useRef, useState } from 'react';
import { Button } from 'react-aria-components';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';

import type { Field, McpApp } from '../../mcp/app';
import { isHttp } from '../../mcp/collection';
import { handle } from '../../mcp/handle';
import * as models from '../../models';
import type { Response as SavedResponse } from '../../models/response';
import { useMcpRefresh } from '../hooks/use-mcp-refresh';
import type { runCollectionActionParams } from '../routes/runner';
import { Icon } from './icon';

/** Sem resposta do usuário nesse tempo, vale como "não". */
const CONFIRM_TIMEOUT = 4.5 * 60 * 1000;

const attention = (on: boolean) => invoke('mcp_attention', { on }).catch(() => { });
const calm = () => attention(false);

interface Question {
  title: string;
  items: string[];
  yes: string;
  fields: Field[];
  /** null: não. */
  answer: (values: Record<string, string> | null) => void;
}

async function body(response: SavedResponse): Promise<Buffer> {
  if (!response.bodyPath) {
    return Buffer.from('');
  }
  const { preloadFiles } = await import('../../tauri/bridge/fs-core');
  await preloadFiles([response.bodyPath]);
  return Buffer.from(models.response.getBodyBuffer(response, '') || '');
}

/** Atende o MCP enquanto o app está aberto e mostra as confirmações em qualquer tela. */
export const McpHost: FC = () => {
  const navigate = useNavigate();
  const refresh = useMcpRefresh();
  const [question, setQuestion] = useState<Question | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const router = useRef({ navigate, refresh });
  router.current = { navigate, refresh };

  useEffect(() => {
    const cancelled = new Set<string>();
    const open = new Map<string, () => void>();

    const ask = (callId: string, title: string, items: string[], yes: string, fields: Field[]) => new Promise<Record<string, string> | null>(resolve => {
      if (cancelled.has(callId)) {
        resolve(null);
        return;
      }
      const answer = (value: Record<string, string> | null) => {
        clearTimeout(timer);
        open.delete(callId);
        setQuestion(null);
        // O que foi digitado em uma pergunta não pode ficar para a próxima.
        setValues({});
        attention(false);
        resolve(value);
      };
      const timer = setTimeout(() => answer(null), CONFIRM_TIMEOUT);
      open.set(callId, () => answer(null));
      setQuestion({ title, items, yes, fields, answer });
      attention(true);
    });

    const app = (callId: string): McpApp => ({
      refresh: () => router.current.refresh(),
      cancelled: () => cancelled.has(callId),
      openIn: async (workspaceId, requestId) => {
        const workspace = await models.workspace.getById(workspaceId);
        const project = workspace && await models.project.getById(workspace.parentId);
        if (project) {
          router.current.navigate(`/organization/${project.parentId}/project/${project._id}/workspace/${workspaceId}/debug/request/${requestId}`);
        }
      },
      go: path => router.current.navigate(path),
      onCancel: stop => open.set(callId, stop),
      confirm: async (title, items, yes) => !!(await ask(callId, title, items, yes, [])),
      ask: (title, items, yes, fields) => ask(callId, title, items, yes, fields),
      send: async (workspaceId, requestId) => {
        const { sendAction } = await import('../routes/request');
        const before = await models.requestMeta.updateOrCreateByParentId(requestId, {});
        const result = await sendAction({
          request: new Request('http://cometa.local/send', { method: 'POST', body: JSON.stringify({ requestId }) }),
          params: { requestId, workspaceId },
          context: undefined,
        } as any);
        const after = await models.requestMeta.getByParentId(requestId);
        const response = after?.activeResponseId && after.activeResponseId !== before.activeResponseId ? await models.response.getById(after.activeResponseId) : null;
        if (!response && result instanceof Response) {
          const error = new URL(result.headers.get('Location') || '/', 'http://cometa.local').searchParams.get('error');
          throw new Error(error || 'the request was not sent');
        }
        return response;
      },
      run: async (workspaceId, routes, { folderId, iterations, bail, delay, data }) => {
        const { runCollectionAction, getExecution, cancelExecution } = await import('../routes/runner');
        if (getExecution(workspaceId) !== undefined) {
          throw new Error('the Runner is already running in this collection; wait for it to finish');
        }
        if (cancelled.has(callId)) {
          throw new Error('canceled');
        }
        const workspace = await models.workspace.getById(workspaceId);
        const project = workspace && await models.project.getById(workspace.parentId);
        const input: runCollectionActionParams = {
          requests: routes.map(r => ({ id: r._id, name: r.name, url: r.url, method: isHttp(r) ? r.method : '', parentId: r.parentId, ancestorIds: [], ancestorNames: [] })),
          iterationCount: iterations, delay, bail, userUploadEnvs: data.map((row, i) => ({ name: `data ${i + 1}`, data: row, dataPropertyOrder: null })), targetFolderId: folderId,
        };
        open.set(callId, () => cancelExecution(workspaceId));
        try {
          const result = await runCollectionAction({
            request: new Request('http://cometa.local/run', { method: 'POST', body: JSON.stringify(input) }),
            params: { organizationId: project?.parentId, projectId: project?._id, workspaceId },
            context: undefined,
          } as any);
          return result instanceof Response ? new URL(result.headers.get('Location') || '/', 'http://cometa.local').searchParams.get('error') : null;
        } finally {
          open.delete(callId);
        }
      },
      readBody: async response => (await body(response)).toString('utf8'),
      bodyBytes: body,
    });

    const listeners = Promise.all([
      listen<{ id: string; tool: string; args: Record<string, any> }>('mcp-call', ({ payload: { id, tool, args } }) => {
        handle(tool, args, app(id))
          .then(text => ({ ok: true, text }), err => ({ ok: false, text: err instanceof Error ? err.message : String(err) }))
          .then(reply => invoke('mcp_reply', { id, ...reply }))
          .finally(() => {
            cancelled.delete(id);
            open.delete(id);
          });
      }),
      listen<string>('mcp-cancel', ({ payload }) => {
        cancelled.add(payload);
        open.get(payload)?.();
      }),
    ]);
    listeners.then(() => invoke('mcp_ready', { ready: true }));
    window.addEventListener('focus', calm);
    return () => {
      invoke('mcp_ready', { ready: false });
      window.removeEventListener('focus', calm);
      open.forEach(close => close());
      listeners.then(off => off.forEach(f => f()));
    };
  }, []);

  if (!question) {
    return null;
  }
  const button = 'px-4 py-2 rounded-sm text-sm border border-solid border-[--hl-md] text-[--color-font] hover:bg-[--hl-xs] transition-colors';
  // Acima de tudo: com um menu ou janela do app aberto, ele engoliria o primeiro clique.
  return createPortal(
    <div data-react-aria-top-layer="true" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div role="alertdialog" aria-modal="true" aria-label={question.title} className="w-[560px] max-w-[90vw] flex flex-col gap-3 p-5 rounded-md border border-solid border-[--hl-md] bg-[--color-bg] text-[--color-font] shadow-lg">
        <p className="flex items-center gap-2 text-xs text-[--hl]"><Icon icon="terminal" />{tr(' Pedido do terminal', ' Request from the terminal')}</p>
        <p className="font-semibold leading-normal">{question.title}</p>
        <ul className="text-sm max-h-[50vh] overflow-y-auto flex flex-col gap-1">
          {question.items.map((item, i) => <li key={i} className="[overflow-wrap:anywhere] whitespace-pre-wrap leading-normal">{item}</li>)}
        </ul>
        {question.fields.map(field => (
          <label key={field.key} className="flex flex-col gap-1 text-sm">
            {field.label}
            <input
              type={field.secret ? 'password' : 'text'}
              autoComplete="off"
              className="px-2 py-1 rounded-sm border border-solid border-[--hl-md] bg-[--color-bg] text-[--color-font]"
              value={values[field.key] || ''}
              onChange={e => {
                const { value } = e.currentTarget;
                setValues(v => ({ ...v, [field.key]: value }));
              }}
            />
          </label>
        ))}
        {question.fields.some(f => f.secret) && <p className="text-xs text-[--hl]">{tr('O que você digitar aqui fica no app e não vai para o Claude.', 'What you type here stays in the app and does not go to Claude.')}</p>}
        {/* O foco não vai para nenhum botão: um Enter digitado em outro campo não confirma nada. */}
        <div className="flex justify-end gap-2">
          <Button className={button} onPress={() => question.answer(null)}>{tr('Cancelar', 'Cancel')}</Button>
          <Button className={`${button} !border-[--color-danger] !text-[--color-danger]`} isDisabled={question.fields.some(f => !f.optional && !values[f.key])} onPress={() => question.answer(Object.fromEntries(question.fields.map(f => [f.key, values[f.key] || ''])))}>{question.yes}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
};
