import type CodeMirror from 'codemirror';
import { type RefObject, useEffect, useRef } from 'react';

/** Um pouco mais que o intervalo entre duas letras de quem digita sem pressa. */
export const TYPING_PAUSE_MILLIS = 300;

/**
 * Cometa: salva o texto do editor quando a digitação para. Não espera a pausa ao sair do campo,
 * ao apertar Enter ou um atalho, nem quando o editor some da tela, para nada se perder.
 */
export function useSaveOnPause(editor: RefObject<CodeMirror.Editor | null>, save: (doc: CodeMirror.Editor) => void, delay: number) {
  const latest = useRef(save);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; doc: CodeMirror.Editor } | null>(null);
  const flush = useRef(() => {
    if (pending.current) {
      const { timer, doc } = pending.current;
      clearTimeout(timer);
      pending.current = null;
      latest.current(doc);
    }
  }).current;

  // Roda de novo a cada `save` novo, e assim também se liga ao editor quando ele é recriado.
  useEffect(() => {
    latest.current = save;
    const doc = editor.current;
    if (!doc) {
      return;
    }
    const onChanges = (doc: CodeMirror.Editor) => {
      pending.current && clearTimeout(pending.current.timer);
      pending.current = { doc, timer: setTimeout(flush, delay) };
    };
    // Na captura, para salvar antes de o atalho enviar a requisição.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.ctrlKey || event.metaKey) {
        flush();
      }
    };
    const element = doc.getWrapperElement();
    doc.on('changes', onChanges);
    doc.on('blur', flush);
    element.addEventListener('keydown', onKeyDown, true);
    return () => {
      doc.off('changes', onChanges);
      doc.off('blur', flush);
      element.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editor, save, delay, flush]);

  useEffect(() => flush, [flush]);
}
