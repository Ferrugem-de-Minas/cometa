import { Differ, Viewer } from 'json-diff-kit';
import React, { type FC, useMemo } from 'react';

const differ = new Differ({
  detectCircular: true,
  maxDepth: Infinity,
  showModifications: true,
  arrayDiffMethod: 'lcs',
});

interface Props {
  before: any;
  after: any;
  highlightInlineDiff?: boolean;
}

/** Loaded on demand (`lazy`): the library is only needed when comparing versions. */
const DiffView: FC<Props> = ({ before, after, highlightInlineDiff }) => {
  const diff = useMemo(() => differ.diff(before, after), [before, after]);
  return <Viewer diff={diff} hideUnchangedLines highlightInlineDiff={highlightInlineDiff} className="diff-viewer" />;
};

export default DiffView;
