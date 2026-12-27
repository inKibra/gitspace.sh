// Project settings › Environment › Command sandbox: what people set for the commands of the project's workspaces, on every
// machine (`project.commands`). A Lead, Owner or Admin changes it with their passkey.
import { Button } from '@gitspace/ui';
import { useEffect, useState } from 'react';
import { rpcClient, stepUpRpcClient } from '../rpc-client.js';
import { PasskeyDialog } from '../settings/passkey-dialog.js';
import { Facts, FlowDialog, FlowError, FlowSuccess, Hint, Pill, Row, Rows, Section, refusalOf } from '../settings/team-kit.js';

/** What a change leaves as it is: a program keeps the rules it was started with. */
const RUNS_ON = {
  allowed: 'What runs now keeps the old rules until it is started again: services, terminals, and processes an agent started. Restart those that need it.',
  forbidden: 'What runs now may go on setting up its own until it ends. To end it, restart the project’s services, close its terminals, and have its agents stop the processes they started.',
};

/** `mayChange`: the viewer is a Lead of the project, or an Owner or Admin. */
export function ProjectCommands({ projectId, projectName, mayChange }: { projectId: string; projectName: string; mayChange: boolean }) {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Whether the open dialog allows it, and whether that is done.
  const [change, setChange] = useState<{ to: boolean; done: boolean } | null>(null);
  const load = async (): Promise<void> => {
    const result = await rpcClient.project.commands.settings({ projectId });
    if (result.status === 'error') { setError(refusalOf(result.error, 'Read the command sandbox settings')); return; }
    setAllowed(result.value.ownSandboxes);
    setError(null);
  };
  useEffect(() => { setAllowed(null); void load(); }, [projectId]);
  const act = async (to: boolean, proof: string | null): Promise<string | null> => {
    const result = await (proof === null ? rpcClient : stepUpRpcClient(proof)).project.commands.setOwnSandboxes({ projectId, allowed: to });
    if (result.status === 'error') return refusalOf(result.error, 'Change the command sandbox');
    setAllowed(result.value.ownSandboxes);
    setChange({ to, done: true });
    return null;
  };
  return <Section title="Command sandbox" scope="Project" readOnly={mayChange ? null : 'A Lead of the project, or an Owner or Admin, changes this.'}
    description="Commands run in a sandbox that keeps other projects, the computer’s logins and GitSpace’s keys out of reach.">
    {error ? <div className="flex flex-col items-start gap-2"><FlowError>{error}</FlowError><Button variant="ghost" size="compact" onClick={() => void load()}>Retry</Button></div>
      : allowed === null ? <Hint>Loading…</Hint>
        : <Rows label="Command sandbox"><Row title={<span className="flex flex-wrap items-center gap-2">Programs here may set up a sandbox of their own <Pill tone={allowed ? 'amber' : undefined}>{allowed ? 'On' : 'Off'}</Pill></span>}
          description={`For tools that need bwrap or unshare --mount. It gives up the second of the sandbox’s two locks: the first still keeps other projects out, but nothing catches a flaw in it any more. It only counts on Linux machines that say Full, not on cloud machines.`}>
          {mayChange ? <Button variant="ghost" size="compact" onClick={() => setChange({ to: !allowed, done: false })}>{allowed ? 'Turn off…' : 'Turn on…'}</Button> : null}
        </Row></Rows>}
    {change === null ? null : change.done
      ? <FlowDialog id="own-sandboxes-done" title="Command sandbox" onClose={() => setChange(null)} footer={<Button variant="primary" onClick={() => setChange(null)}>Done</Button>}>
        <FlowSuccess title={change.to ? 'Programs here may set up a sandbox of their own' : 'Programs here can no longer set up a sandbox of their own'}>{`This counts for new commands, services and terminals. ${change.to ? RUNS_ON.allowed : RUNS_ON.forbidden}`}</FlowSuccess>
      </FlowDialog>
      : <PasskeyDialog id="own-sandboxes" title={change.to ? `Let ${projectName}’s programs set up a sandbox of their own?` : `Stop letting ${projectName}’s programs set up a sandbox of their own?`}
        label={change.to ? 'Turn on with passkey' : 'Turn off with passkey'} procedure="project.commands.setOwnSandboxes" input={{ projectId, allowed: change.to }} act={(proof) => act(change.to, proof)} onClose={() => setChange(null)}>
        <Facts title="What happens" items={[
          change.to ? 'Every command, service and terminal of this project may use it, on each Linux machine that says Full. On other machines and on cloud machines nothing changes.' : 'Tools that need a sandbox of their own, such as bwrap, stop working in this project’s commands.',
          ...(change.to ? ['The sandbox loses the second of its two locks for this project. Other projects, logins and GitSpace’s keys stay out of reach, but nothing catches a flaw in the first lock any more.'] : []),
          change.to ? RUNS_ON.allowed : RUNS_ON.forbidden,
        ]} />
      </PasskeyDialog>}
  </Section>;
}
