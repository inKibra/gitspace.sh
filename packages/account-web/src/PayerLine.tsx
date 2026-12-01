// Who paid the viewed conversation's latest model request (TEAMS-DESIGN §7): a holder's own provider account while
// they hold the workspace, else the team's. The runtime reports it on the session controls (`SessionControlView.payer`).
import type { SessionControlView } from '@gitspace/protocol-runtime/session-controls';
import { Users01, User01 } from '@untitledui/icons';
import type { ProviderAuthView } from './GitSpaceShell.js';
import { useHandle } from './handle.js';

export type Payer = NonNullable<SessionControlView['payer']>;

/** One line naming whose account pays: "Using Maya’s own Anthropic account", "Using your own …", "Using the team’s …".
 * The provider is named as the profile's providers name it (`providers.list`), else by its id until they load. */
export function PayerLine({ payer, providers }: { payer: Payer; providers: readonly ProviderAuthView[] | undefined }) {
  const handle = useHandle();
  const whose = payer.principalId === null ? 'the team’s' : payer.principalId === handle?.principalId ? 'your own' : `${handle?.nameOf(payer.principalId) ?? 'Someone'}’s own`;
  const provider = providers?.find((entry) => entry.id === payer.provider)?.name ?? payer.provider;
  const Icon = payer.principalId === null ? Users01 : User01;
  return <p data-payer={payer.principalId ?? 'team'} className="flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
    <Icon className="shrink-0" width={13} height={13} strokeWidth={1.75} />
    <span className="truncate">Using {whose} {provider} account</span>
  </p>;
}
