// Whether the viewer's square (`square/Square.tsx`) shows, in You › Profile: the way back to one they closed.
import { Switch } from '@gitspace/ui';
import { useState } from 'react';
import { changeSquare, useSquareView } from '../square/Square.js';
import { Row } from './team-kit.js';

export function SquareRow() {
  const { value: view, refetch } = useSquareView();
  const [saving, setSaving] = useState(false);
  if (view == null) return null;
  const turn = async () => {
    setSaving(true);
    try { await changeSquare({ kind: view.hidden ? 'show' : 'hide' }); await refetch(); }
    finally { setSaving(false); }
  };
  return <Row title="Get started, news and tips" description="The square at the bottom left. Closed, it comes back when there is something new.">
    <Switch label="" aria-label="Show the square" checked={!view.hidden} disabled={saving} onToggle={() => void turn()} />
  </Row>;
}
