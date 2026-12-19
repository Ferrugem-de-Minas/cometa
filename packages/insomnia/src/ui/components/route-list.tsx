/**
 * Cometa: a lista de rotas da coleção, fora da tela principal.
 *
 * Rolar só redesenha a lista, e uma mudança só redesenha as linhas afetadas. Para isso valer,
 * nada aqui dentro usa hooks do roteador, que redesenhariam tudo a cada ação: o que vem de
 * lá chega por props, e as ações por um objeto que nunca muda.
 */
import { useVirtualizer } from '@tanstack/react-virtual';
import React, { forwardRef, memo, type ReactNode, useCallback, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Button, DropIndicator, type DroppableCollectionReorderEvent, type DropTarget, GridList, GridListItem, useDragAndDrop } from 'react-aria-components';

import type { SortOrder } from '../../common/constants';
import type { Environment } from '../../models/environment';
import { type GrpcRequest, isGrpcRequest } from '../../models/grpc-request';
import type { Project } from '../../models/project';
import { isEventStreamRequest, isGraphqlSubscriptionRequest, isRequest, type Request } from '../../models/request';
import { isRequestGroup, type RequestGroup } from '../../models/request-group';
import { isWebSocketRequest, type WebSocketRequest } from '../../models/websocket-request';
import { useExecutionState } from '../hooks/use-execution-state';
import { useReadyState } from '../hooks/use-ready-state';
import type { Child } from '../routes/workspace';
import { RequestActionsDropdown } from './dropdowns/request-actions-dropdown';
import { RequestGroupActionsDropdown } from './dropdowns/request-group-actions-dropdown';
import { EditableInput } from './editable-input';
import { Icon } from './icon';
import { reuseItems } from './route-list-items';
import { getMethodShortHand } from './tags/method-tag';

const ROW_HEIGHT = 32;
/** Linhas prontas além das visíveis, para a rolagem não mostrar buracos. */
const OVERSCAN = 10;

export interface RouteListActions {
  open: (item: Child) => void;
  rename: (item: Child, name: string) => void;
  reorder: (event: DroppableCollectionReorderEvent) => void;
}

export interface RouteListHandle {
  scrollToIndex: (index: number) => void;
}

interface Props {
  items: Child[];
  selectedIds: string;
  /** Nomes que ainda estão sendo salvos, por id. */
  pendingNames: Record<string, string>;
  sortOrder: SortOrder;
  activeEnvironment: Environment;
  activeProject: Project;
  actions: RouteListActions;
}

/** Guarda o valor anterior enquanto `same` disser que o novo é igual. */
export function useSame<T>(value: T, same: (a: T, b: T) => boolean): T {
  const ref = useRef(value);
  if (ref.current !== value && !same(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

export function useStableItems(next: Child[]): Child[] {
  const ref = useRef({ next, items: next });
  if (ref.current.next !== next) {
    ref.current = { next, items: reuseItems(ref.current.items, next) };
  }
  return ref.current.items;
}

export const getRequestNameOrFallback = (doc: Request | RequestGroup | GrpcRequest | WebSocketRequest): string => {
  return !isRequestGroup(doc) ? doc.name || doc.url || 'Untitled request' : doc.name || 'Untitled folder';
};

export const RouteList = memo(forwardRef<RouteListHandle, Props>(({ items, selectedIds, pendingNames, sortOrder, activeEnvironment, activeProject, actions }, ref) => {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer<HTMLDivElement, Element>({
    getScrollElement: () => parentRef.current,
    count: items.length,
    estimateSize: useCallback(() => ROW_HEIGHT, []),
    overscan: OVERSCAN,
    getItemKey: useCallback((index: number) => items[index].doc._id, [items]),
  });
  useImperativeHandle(ref, () => ({ scrollToIndex: index => virtualizer.scrollToIndex(index) }), [virtualizer]);

  const { dragAndDropHooks } = useDragAndDrop(useMemo(() => ({
    getItems: keys => [...keys].map(key => ({ 'text/plain': key.toString() })),
    onReorder: actions.reorder,
    renderDropIndicator: (target: DropTarget) => {
      const item = target.type === 'item' ? virtualizer.getVirtualItems().find(i => i.key === target.key) : undefined;
      return (
        <DropIndicator
          target={target as any}
          className={`absolute outline-[--color-surprise] left-0 top-0 outline-1 outline ${item ? 'w-full z-10' : ''}`}
          style={item && target.type === 'item' ? { transform: `translateY(${target.dropPosition === 'before' ? item.start : item.end}px)` } : undefined}
        />
      );
    },
  }), [actions, virtualizer]));

  const selected = selectedIds.split(',');

  return (
    <div className='flex-1 overflow-y-auto' ref={parentRef}>
      <GridList
        id="sidebar-request-gridlist"
        style={{ height: virtualizer.getTotalSize() }}
        items={virtualizer.getVirtualItems()}
        // As linhas ficam guardadas enquanto isto não mudar.
        dependencies={[items, selectedIds, pendingNames, activeEnvironment, activeProject]}
        className="relative"
        aria-label="Request Collection"
        key={sortOrder}
        dragAndDropHooks={sortOrder === 'type-manual' ? dragAndDropHooks : undefined}
        onAction={key => {
          const item = items.find(i => i.doc._id === key.toString());
          item && actions.open(item);
        }}
      >
        {virtualItem => {
          const item = items[virtualItem.index];
          return (
            <RouteRow
              id={item.doc._id}
              item={item}
              start={virtualItem.start}
              name={pendingNames[item.doc._id] ?? item.doc.name}
              isSelected={selected.includes(item.doc._id)}
              activeEnvironment={activeEnvironment}
              activeProject={activeProject}
              actions={actions}
            />
          );
        }}
      </GridList>
    </div>
  );
}));
RouteList.displayName = 'RouteList';

const WebSocketSpinner = ({ requestId }: { requestId: string }) => {
  const readyState = useReadyState({ requestId, protocol: 'webSocket' });
  return readyState ? <div className='flex-shrink-0 bg-[--color-success] mr-[--padding-sm] w-2.5 h-2.5 rounded-full' data-testid="WebSocketSpinner__Connected" /> : null;
};

const EventStreamSpinner = ({ requestId }: { requestId: string }) => {
  const readyState = useReadyState({ requestId, protocol: 'curl' });
  return readyState ? <div className='flex-shrink-0 bg-[--color-success] mr-[--padding-sm] w-2.5 h-2.5 rounded-full' data-testid="EventStreamSpinner__Connected" /> : null;
};

const RequestTiming = ({ requestId }: { requestId: string }) => {
  const { isExecuting } = useExecutionState({ requestId });
  return isExecuting ? <div className='flex-shrink-0 bg-[--color-success] mr-[--padding-sm] w-2.5 h-2.5 rounded-full' data-testid="WebSocketSpinner__Connected" /> : null;
};

/**
 * O menu de cada linha é pesado e quase nunca é usado: só nasce quando o mouse ou o teclado chega
 * nela. Depois fica, porque as janelas que ele abre vivem dentro dele.
 */
const OnceActive = ({ active, children }: { active: boolean; children: ReactNode }) => {
  const used = useRef(false);
  used.current ||= active;
  return used.current ? children : null;
};

const METHOD_STYLE: Record<string, string> = {
  'GET': 'text-[--color-font-surprise] bg-[rgba(var(--color-surprise-rgb),0.5)]',
  'POST': 'text-[--color-font-success] bg-[rgba(var(--color-success-rgb),0.5)]',
  'HEAD': 'text-[--color-font-info] bg-[rgba(var(--color-info-rgb),0.5)]',
  'OPTIONS': 'text-[--color-font-info] bg-[rgba(var(--color-info-rgb),0.5)]',
  'DELETE': 'text-[--color-font-danger] bg-[rgba(var(--color-danger-rgb),0.5)]',
  'PUT': 'text-[--color-font-warning] bg-[rgba(var(--color-warning-rgb),0.5)]',
  'PATCH': 'text-[--color-font-notice] bg-[rgba(var(--color-notice-rgb),0.5)]',
};

interface RowProps {
  /** A lista usa este id como chave da linha. */
  id: string;
  item: Child;
  start: number;
  name: string;
  isSelected: boolean;
  activeEnvironment: Environment;
  activeProject: Project;
  actions: RouteListActions;
}

// A lista acrescenta a cada linha um `value` que muda em toda recarga; só estas props contam.
const ROW_PROPS = ['item', 'start', 'name', 'isSelected', 'activeEnvironment', 'activeProject', 'actions'] as const satisfies (keyof RowProps)[];

const RouteRow = memo(({ item, start, name, isSelected, activeEnvironment, activeProject, actions }: RowProps) => {
  const [isEditable, setIsEditable] = useState(false);
  const [isContextMenuOpen, setIsContextMenuOpen] = useState(false);
  const { doc } = item;
  const tag = isRequest(doc) ? getMethodShortHand(doc) : isWebSocketRequest(doc) ? 'WS' : isGrpcRequest(doc) ? 'gRPC' : '';
  const tagStyle = isRequest(doc) ? METHOD_STYLE[doc.method] || 'text-[--color-font] bg-[--hl-md]' : METHOD_STYLE[isWebSocketRequest(doc) ? 'PATCH' : 'HEAD'];
  const label = tag ? `${tag} ${doc.name}` : doc.name;

  return (
    <GridListItem
      id={doc._id}
      className={`group outline-none absolute top-0 left-0 select-none w-full ${isRequestGroup(doc) ? 'data-[drop-target]:bg-[--hl-md]' : 'data-[drop-target]:border-b border-solid data-[drop-target]:border-[--color-surprise]'}`}
      textValue={label}
      data-testid={doc.name}
      style={{ transform: `translateY(${start}px)` }}
    >
      {({ isHovered, isFocused }) => (
        <div
          onContextMenu={e => {
            e.preventDefault();
            setIsContextMenuOpen(true);
          }}
          onDoubleClick={() => setIsEditable(true)}
          data-selected={isSelected}
          className="flex select-none outline-none data-[selected=true]:text-[--color-font] relative group-hover:bg-[--hl-xs] group-focus:bg-[--hl-sm] transition-colors gap-2 px-4 items-center h-[--line-height-xs] w-full overflow-hidden text-[--hl]"
          style={{
            paddingLeft: `${item.level + 1}rem`,
          }}
        >
          <span data-selected={isSelected} className="data-[selected=true]:bg-[--color-surprise] transition-colors top-0 left-0 absolute h-full w-[2px] bg-transparent" />
          <Button slot="drag" className="hidden" />
          {tag && (
            <span
              aria-hidden
              role="presentation"
              className={`w-10 flex-shrink-0 flex text-[0.65rem] rounded-sm border border-solid border-[--hl-sm] items-center justify-center ${tagStyle}`}
            >
              {tag}
            </span>
          )}
          {isRequestGroup(doc) && (
            <span>
              <Icon
                className="w-6 flex-shrink-0"
                icon={item.collapsed ? 'folder' : 'folder-open'}
              />
            </span>
          )}
          <EditableInput
            editable={isEditable}
            onEditableChange={setIsEditable}
            value={getRequestNameOrFallback({ ...doc, name })}
            name="request name"
            ariaLabel={label}
            className="px-1 flex-1 hover:!bg-transparent"
            onSubmit={name => actions.rename(item, name)}
          />
          {(isWebSocketRequest(doc) || isGraphqlSubscriptionRequest(doc)) && <WebSocketSpinner requestId={doc._id} />}
          {isRequest(doc) && <RequestTiming requestId={doc._id} />}
          {isEventStreamRequest(doc) && <EventStreamSpinner requestId={doc._id} />}
          {item.pinned && (
            <Icon className='text-[--font-size-sm]' icon="thumb-tack" />
          )}
          <OnceActive active={isHovered || isFocused || isSelected || isContextMenuOpen}>
            {isRequestGroup(doc) ? (
              <RequestGroupActionsDropdown
                requestGroup={doc}
                onRename={() => setIsEditable(true)}
                isOpen={isContextMenuOpen}
                onOpenChange={setIsContextMenuOpen}
              />
            ) : (
              <RequestActionsDropdown
                activeEnvironment={activeEnvironment}
                activeProject={activeProject}
                request={doc}
                onRename={() => setIsEditable(true)}
                isPinned={item.pinned}
                isOpen={isContextMenuOpen}
                onOpenChange={setIsContextMenuOpen}
              />
            )}
          </OnceActive>
        </div>
      )}
    </GridListItem>
  );
}, (a, b) => ROW_PROPS.every(key => a[key] === b[key]));
RouteRow.displayName = 'RouteRow';
