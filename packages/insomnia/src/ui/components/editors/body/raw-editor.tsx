import React, { type FC, Fragment } from 'react';

import { TYPING_PAUSE_MILLIS } from '../../../hooks/use-save-on-pause';
import { CodeEditor } from '../../codemirror/code-editor';

interface Props {
  onChange: (value: string) => void;
  content: string;
  contentType: string;
  uniquenessKey: string;
  className?: string;
}

export const RawEditor: FC<Props> = ({
  className,
  content,
  contentType,
  onChange,
  uniquenessKey,
}) => (
  <Fragment>
    <CodeEditor
      id="raw-editor"
      showPrettifyButton
      uniquenessKey={uniquenessKey}
      defaultValue={content}
      className={className}
      enableNunjucks
      onChange={onChange}
      saveDelay={TYPING_PAUSE_MILLIS}
      mode={contentType}
      placeholder="..."
    />
  </Fragment>
);
