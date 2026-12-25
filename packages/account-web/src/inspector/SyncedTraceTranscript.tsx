import { useMemo, type ReactElement } from 'react';
import { useResultQuery } from 'result-rpc/react';
import type { TurnBlock } from '@gitspace/blocks';
import { ArrowLeft, GitCommit, MessageSquare01, ShieldTick } from '@untitledui/icons';
import type { SyncedTraceRecord } from '@gitspace/protocol/trace-sync';
import { Badge, Button, ScrollArea } from '@gitspace/ui';
import { TurnTranscript } from '../chat/TurnTranscript.js';
import { rpcClient } from '../rpc-client.js';
import { rpcErrorMessage } from '../rpc-error-message.js';

/** Converts a scrubbed external SyncedTraceRecord into the real TurnTranscript TurnBlock[] data model. */
export function syncedTraceToTranscriptTurns(trace: SyncedTraceRecord): TurnBlock[] {
  return trace.turns.map((turn, idx) => {
    const items: TurnBlock['items'] = [];
    if (turn.thinking?.trim()) {
      items.push({
        id: `${trace.id}:${turn.id}:thinking`,
        type: 'thinking',
        text: turn.thinking,
      });
    }
    for (const tool of turn.tools) {
      items.push({
        id: `${trace.id}:${turn.id}:${tool.id}`,
        type: 'tool-call',
        toolCallId: `${trace.id}:${turn.id}:${tool.id}`,
        tool: tool.tool,
        target: tool.target || undefined,
        status: tool.status === 'error' ? 'error' : 'done',
        result: tool.output ? [{ id: `${trace.id}:${turn.id}:${tool.id}:out`, type: 'code', text: tool.output }] : undefined,
        startedAt: turn.startedAt,
      });
    }
    if (turn.assistant?.trim()) {
      items.push({
        id: `${trace.id}:${turn.id}:assistant`,
        type: 'message',
        role: 'assistant',
        text: turn.assistant,
        at: turn.startedAt,
      });
    }
    if (turn.compaction?.trim()) {
      items.push({
        id: `${trace.id}:${turn.id}:compaction`,
        type: 'markdown',
        text: `**Compaction summary**\n\n${turn.compaction}`,
      });
    }
    return {
      id: `${trace.id}:turn:${idx + 1}`,
      type: 'turn',
      status: 'done',
      user: turn.prompt.trim()
        ? {
            id: `${trace.id}:${turn.id}:user`,
            type: 'message',
            role: 'user',
            text: turn.prompt,
            at: turn.startedAt,
          }
        : undefined,
      sideAgents: [],
      items,
    };
  });
}

/** Live synced commit/note transcript viewer mounted inside the Inspector Journal tab using TurnTranscript. */
export function SyncedTraceTranscript({ trace, onBack }: { trace: SyncedTraceRecord; onBack(): void }): ReactElement {
  const turns = useMemo(() => syncedTraceToTranscriptTurns(trace), [trace]);
  const anchorText = trace.anchor.kind === 'commit' ? trace.anchor.sha.slice(0, 8) : trace.anchor.label;
  const subtitle = trace.anchor.kind === 'commit' ? trace.anchor.message : trace.authProof;
  const scrub = trace.scrubReceipt;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-synced-trace-viewer={trace.id}>
      <header className="flex flex-col gap-2 border-b border-border bg-surface-1 px-4 py-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="compact" onClick={onBack}>
            <ArrowLeft width={13} height={13} strokeWidth={1.6} className="mr-1" />
            Back to Journal
          </Button>
          <Badge size="compact" color={trace.anchor.kind === 'commit' ? 'blue' : 'purple'}>
            {trace.anchor.kind === 'commit'
              ? <GitCommit width={11} height={11} strokeWidth={1.7} />
              : <MessageSquare01 width={11} height={11} strokeWidth={1.7} />}
            <span className="ml-1 font-mono">{anchorText}</span>
          </Badge>
          <Badge size="compact" color="gray">{trace.sourceCli}</Badge>
          {trace.model ? <Badge size="compact" color="gray">{trace.model}</Badge> : null}
          <span className="ml-auto text-caption text-muted-foreground">{trace.authorLabel}</span>
        </div>
        <p className="text-body font-medium text-foreground">{subtitle}</p>
        <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
          <span className="inline-flex items-center gap-1 text-foreground">
            <ShieldTick width={12} height={12} strokeWidth={1.6} />
            Scrubbed before ingest
          </span>
          <span>·</span>
          <span>{trace.turns.length} {trace.turns.length === 1 ? 'turn' : 'turns'}</span>
          {scrub.scrubbedCount > 0 ? <><span>·</span><span>{scrub.scrubbedCount} secret(s) redacted</span></> : null}
          {scrub.droppedFileReads > 0 ? <><span>·</span><span>{scrub.droppedFileReads} file body(ies) dropped</span></> : null}
          {trace.agentTrace.length > 0 ? <><span>·</span><span>{trace.agentTrace.length} file range(s) linked</span></> : null}
        </div>
      </header>
      <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
        <div className="mx-auto w-full max-w-3xl px-4 py-4">
          <TurnTranscript turns={turns} transport={[]} />
        </div>
      </ScrollArea>
    </div>
  );
}

/** The transcript a Journal entry or a chat row opened: read when opened, with the way back while it loads or fails. */
export function OpenedTrace({ onBack, ...request }: { projectId: string; workspaceId: string; trace: string; onBack(): void }): ReactElement {
  const read = useResultQuery(rpcClient.inspector.traces.get, request);
  if (read.state === 'success') return <SyncedTraceTranscript trace={read.value} onBack={onBack} />;
  return <div className="flex min-h-0 flex-1 flex-col items-start gap-2 px-4 py-3">
    <Button variant="ghost" size="compact" onClick={onBack}><ArrowLeft width={13} height={13} strokeWidth={1.6} className="mr-1" />Back to Journal</Button>
    {read.state === 'pending' ? <p role="status" className="text-caption text-muted-foreground">Loading the transcript…</p>
      : <div role="alert" className="flex flex-wrap items-center gap-2 text-caption text-destructive">{rpcErrorMessage(read.error, 'Open the transcript')}<Button variant="ghost" size="compact" onClick={() => void read.refetch()}>Retry</Button></div>}
  </div>;
}
