import type { z } from 'zod';
import { gitspaceUiCatalog } from '@gitspace/protocol/gitspace-ui';
import { badgeColors, useShape } from '@gitspace/ui';
import { AlertTriangle, CheckCircle, InfoCircle, Lightbulb02, Zap } from '@untitledui/icons';
import { GitSpaceMarkdown } from '../GitSpaceMarkdown.js';

type CalloutProps = z.output<typeof gitspaceUiCatalog.components.Callout.props>;
type Tone = NonNullable<CalloutProps['tone']>;

const TONES: Record<Tone, { color: string; icon: typeof InfoCircle }> = {
  info: { color: badgeColors.blue, icon: InfoCircle },
  warning: { color: badgeColors.amber, icon: AlertTriangle },
  decision: { color: badgeColors.violet, icon: Zap },
  success: { color: badgeColors.green, icon: CheckCircle },
  insight: { color: badgeColors.cyan, icon: Lightbulb02 },
};

/** Notion-style callout box for transcripts, plans, and Review Guides: tinted border & soft surface fill with tone icon. */
export function CalloutView({ tone, title, body }: CalloutProps) {
  const shape = useShape();
  const meta = TONES[tone ?? 'info'];
  const Icon = meta.icon;
  return (
    <aside
      data-gitspace-callout={tone ?? 'info'}
      className={`${shape.container} flex min-w-0 items-start gap-3 border px-3.5 py-3 text-body`}
      style={{
        borderColor: `color-mix(in oklab, ${meta.color} 34%, var(--border))`,
        background: `color-mix(in oklab, ${meta.color} 9%, var(--surface-1))`,
      }}
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md"
        style={{
          color: meta.color,
          background: `color-mix(in oklab, ${meta.color} 16%, transparent)`,
        }}
      >
        <Icon width={14} height={14} strokeWidth={1.8} />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        {title ? <div className="text-[13px] font-semibold leading-snug text-foreground">{title}</div> : null}
        <div className="min-w-0 text-[12.5px] leading-relaxed text-foreground/90">
          <GitSpaceMarkdown>{body}</GitSpaceMarkdown>
        </div>
      </div>
    </aside>
  );
}
