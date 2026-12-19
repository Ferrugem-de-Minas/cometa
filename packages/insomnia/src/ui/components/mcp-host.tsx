import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import React, { type FC, useEffect, useRef, useState } from 'react';
import { Button } from 'react-aria-components';
import { useNavigate, useRevalidator } from 'react-router-dom';

import { handle, type McpApp } from '../../ai/mcp';
import * as models from '../../models';
import { Icon } from './icon';

/** Um pouco menos que o limite do lado Rust, para a resposta ainda chegar. */
const CONFIRM_TIMEOUT = 4.5 * 60 * 1000;

interface Question {
  title: string;
  items: string[];
  yes: string;
  answer: (yes: boolean) => void;
}

/** Atende o MCP enquanto o app está aberto e mostra as confirmações em qualquer tela. */
export const McpHost: FC = () => {
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  const [question, setQuestion] = useState<Question | null>(null);
  const router = useRef({ navigate, revalidate });
  router.current = { navigate, revalidate };

  useEffect(() => {
    const cancelled = new Set<string>();
    const open = new Map<string, () => void>();

    const app = (callId: string): McpApp => ({
      open: () => { },
      refresh: () => router.current.revalidate(),
      openIn: async (workspaceId, requestId) => {
        const workspace = await models.workspace.getById(workspaceId);
        const project = workspace && await models.project.getById(workspace.parentId);
        if (project) {
          router.current.navigate(`/organization/${project.parentId}/project/${project._id}/workspace/${workspaceId}/debug/request/${requestId}`);
        }
      },
      confirm: (title, items, yes) => new Promise(resolve => {
        if (cancelled.has(callId)) {
          resolve(false);
          return;
        }
        const answer = (value: boolean) => {
          clearTimeout(timer);
          open.delete(callId);
          setQuestion(null);
          resolve(value);
        };
        const timer = setTimeout(() => answer(false), CONFIRM_TIMEOUT);
        open.set(callId, () => answer(false));
        setQuestion({ title, items, yes, answer });
        invoke('mcp_attention').catch(() => { });
      }),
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
          throw new Error(error || 'a requisição não saiu');
        }
        return response;
      },
      readBody: async response => {
        const { preloadFiles } = await import('../../tauri/bridge/fs-core');
        await preloadFiles([response.bodyPath]);
        return models.response.getBodyBuffer(response, '')?.toString('utf8') || '';
      },
    });

    const listeners = Promise.all([
      listen<{ id: string; tool: string; args: Record<string, any> }>('mcp-call', ({ payload: { id, tool, args } }) => {
        handle(tool, args, app(id))
          .then(text => ({ ok: true, text }), err => ({ ok: false, text: err instanceof Error ? err.message : String(err) }))
          .then(reply => invoke('mcp_reply', { id, ...reply }))
          .finally(() => cancelled.delete(id));
      }),
      listen<string>('mcp-cancel', ({ payload }) => {
        cancelled.add(payload);
        open.get(payload)?.();
      }),
    ]);
    listeners.then(() => invoke('mcp_ready', { ready: true }));
    return () => {
      invoke('mcp_ready', { ready: false });
      open.forEach(close => close());
      listeners.then(off => off.forEach(f => f()));
    };
  }, []);

  if (!question) {
    return null;
  }
  const button = 'px-4 py-2 rounded-sm text-sm border border-solid border-[--hl-md] text-[--color-font] hover:bg-[--hl-xs] transition-colors';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div role="alertdialog" aria-modal="true" aria-label={question.title} className="w-[480px] max-w-[90vw] flex flex-col gap-3 p-5 rounded-md border border-solid border-[--hl-md] bg-[--color-bg] text-[--color-font] shadow-lg">
        <p className="flex items-center gap-2 text-xs text-[--hl]"><Icon icon="terminal" /> Pedido do terminal</p>
        <p className="font-semibold leading-normal">{question.title}</p>
        <ul className="text-sm max-h-60 overflow-y-auto flex flex-col gap-1">
          {question.items.map((item, i) => <li key={i} className="[overflow-wrap:anywhere] leading-normal">{item}</li>)}
        </ul>
        {/* O foco não vai para nenhum botão: um Enter digitado em outro campo não confirma nada. */}
        <div className="flex justify-end gap-2">
          <Button className={button} onPress={() => question.answer(false)}>Cancelar</Button>
          <Button className={`${button} !border-[--color-danger] !text-[--color-danger]`} onPress={() => question.answer(true)}>{question.yes}</Button>
        </div>
      </div>
    </div>
  );
};
