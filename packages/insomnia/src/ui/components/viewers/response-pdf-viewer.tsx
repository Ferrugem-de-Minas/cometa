import electron from 'electron';
import fs from 'fs';
import path from 'path';
import React, { useState } from 'react';
import { Button } from 'react-aria-components';

import { tr } from '../../../common/i18n';
import { Icon } from '../icon';

interface Props {
  body: Buffer;
}

/**
 * Cometa: upstream used Electron's <webview>. WebKitGTK does not show PDFs inside a page, so the
 * file opens in the PDF reader of the system.
 */
export const ResponsePDFViewer = ({ body }: Props) => {
  const [error, setError] = useState('');

  const open = async () => {
    try {
      setError('');
      // The reader needs the extension, which the saved response does not have. Always the same
      // file, the only one that src-tauri/capabilities/default.json allows to open.
      const file = path.join(window.app.getPath('userData'), 'preview.pdf');
      await fs.promises.writeFile(file, body);
      await electron.shell.openPath(file);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div data-testid="ResponsePDFView" className="flex flex-col items-center justify-center gap-3 h-full p-4 text-center">
      <Icon icon="file-lines" className="text-4xl text-[--hl]" />
      <Button className="px-4 py-2 rounded-sm text-sm border border-solid border-[--hl-md] hover:bg-[--hl-xs] transition-colors" onPress={open}>
        {tr('Abrir no leitor de PDF', 'Open in the PDF reader')}
      </Button>
      {error && <p className="text-sm text-[--color-danger] [overflow-wrap:anywhere]">{error}</p>}
    </div>
  );
};
