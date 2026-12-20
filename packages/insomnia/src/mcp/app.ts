/** O que o MCP precisa da interface. Quem fornece é ui/components/mcp-host.tsx. */
import type { Response as SavedResponse } from '../models/response';
import type { Route } from './collection';

export interface RunOptions {
  folderId: string;
  iterations: number;
  bail: boolean;
  delay: number;
  /** Uma linha por iteração, com as variáveis dela. */
  data: Record<string, any>[];
}

export interface Field {
  key: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
}

export interface McpApp {
  refresh: () => void;
  /** O terminal desistiu do pedido. */
  cancelled: () => boolean;
  /** Abre uma rota de qualquer coleção. */
  openIn: (workspaceId: string, requestId: string) => Promise<void>;
  confirm: (title: string, items: string[], yes: string) => Promise<boolean>;
  /** Como confirm, com campos que a pessoa digita na janela: senhas não passam pelo Claude. */
  ask: (title: string, items: string[], yes: string, fields: Field[]) => Promise<Record<string, string> | null>;
  /** Chamado quando o terminal desiste do pedido. */
  onCancel: (stop: () => void) => void;
  /** Abre um caminho do app, como `/organization/…`. */
  go: (path: string) => void;
  /** Envia como o botão Send; lança se a requisição nem chegou a sair. */
  send: (workspaceId: string, requestId: string) => Promise<SavedResponse | null>;
  /** Roda como o Collection Runner, que guarda o resultado. Devolve o erro que parou tudo, se houve. */
  run: (workspaceId: string, routes: Route[], options: RunOptions) => Promise<string | null>;
  readBody: (response: SavedResponse) => Promise<string>;
  bodyBytes: (response: SavedResponse) => Promise<Buffer>;
}
