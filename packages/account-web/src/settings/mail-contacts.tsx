// Project Settings › Contacts (`ProjectContactsPage`) & Settings › Mail & Contacts (`AccountMailPage`).
// Uses GitSpace's real `settings/team-kit.ts` primitives (`Section`, `Rows`, `Row`, `Pill`, `FlowDialog`, `Hint`).
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { Check, Plus, ShieldTick, Trash01, XClose } from '@untitledui/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  isValidContactPattern, MAIL_NOT_SET_UP, matchesContactRule, type MailConfigView, type MailContactRule, type MailDirection,
} from '@gitspace/protocol/mail-contract';
import { PageCanvas, PageHeader } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { rpcClient } from '../rpc-client.js';
import { Act, Field, FlowDialog, FlowError, Hint, Pill, Row, Rows, Section } from './team-kit.js';

function directionLabel(direction: MailDirection): string {
  if (direction === 'receive') return 'Receive only';
  if (direction === 'send') return 'Send only';
  return 'Send & Receive';
}

function errMsg(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return error instanceof Error ? error.message : fallback;
}

function ContactTester({ rules }: { rules: readonly MailContactRule[] }) {
  const [sample, setSample] = useState('');
  const trimmed = sample.trim().toLowerCase();
  const matches = useMemo(
    () => (trimmed && trimmed.includes('@')
      ? rules.filter((r) => matchesContactRule(trimmed, r, 'receive') || matchesContactRule(trimmed, r, 'send'))
      : []),
    [rules, trimmed],
  );
  const canReceive = matches.some((r) => r.direction === 'receive' || r.direction === 'both');
  const canSend = matches.some((r) => r.direction === 'send' || r.direction === 'both');

  return (
    <Section title="Test an address" description="Whether a contact matches an email address, before you run a test.">
      <div className="flex flex-col gap-2">
        <InputGroup className="w-full">
          <InputField
            index={0}
            label="Test email address"
            value={sample}
            onChange={setSample}
            placeholder="e.g. noreply@dev.example.com"
          />
        </InputGroup>
        {trimmed.includes('@') ? (
          matches.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 px-3 py-2 text-caption text-emerald-800 dark:text-emerald-200">
              <Check width={14} height={14} />
              <span>Matched {matches.map((m) => `${m.pattern} (${m.scope === 'account' ? 'team' : 'project'})`).join(', ')}</span>
              {canReceive ? <Pill>Receive</Pill> : null}
              {canSend ? <Pill>Send</Pill> : null}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-caption text-amber-800 dark:text-amber-200">
              <XClose width={14} height={14} />
              <span>Refused: no contact matches {trimmed}.</span>
            </div>
          )
        ) : null}
      </div>
    </Section>
  );
}

function ContactRuleDialog({
  open,
  onClose,
  scope,
  projectId,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  scope: 'account' | 'project';
  projectId?: string;
  onSaved: () => Promise<void>;
}) {
  const [pattern, setPattern] = useState('');
  const [label, setLabel] = useState('');
  const [direction, setDirection] = useState<MailDirection>('receive');
  const [requireAuth, setRequireAuth] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;
  const valid = isValidContactPattern(pattern);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await rpcClient.mail.contacts.upsert({
        scope,
        ...(projectId ? { projectId } : {}),
        pattern: pattern.trim(),
        label: label.trim() || pattern.trim(),
        direction,
        requireAuth,
      });
      if (res.status === 'error') {
        setError(errMsg(res.error, 'Could not save contact rule.'));
        return;
      }
      setPattern('');
      setLabel('');
      setDirection('receive');
      setRequireAuth(true);
      onClose();
      await onSaved();
    } finally {
      setBusy(false);
    }
  };

  return (
    <FlowDialog
      id={`add-${scope}-contact`}
      onClose={onClose}
      title={scope === 'account' ? 'Add team contact' : 'Add project contact'}
      description="Exact addresses (noreply@example.com), domain wildcards (*@dev.example.com), or subdomain wildcards (*@*.okta.com). Global wildcards like *@* are refused."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || !valid} onClick={() => void submit()}>
            {busy ? 'Saving…' : 'Add contact'}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-3">
        {error ? <FlowError>{error}</FlowError> : null}
        <Field label="Address or domain pattern" value={pattern} onChange={setPattern} placeholder="*@dev.example.com" />
        <Field label="Label" value={label} onChange={setLabel} placeholder="Dev Auth OTPs" />
        <div className="flex flex-col gap-1">
          <label htmlFor="contact-dir" className="text-caption font-medium text-foreground">Direction</label>
          <select
            id="contact-dir"
            value={direction}
            onChange={(e) => setDirection(e.target.value as MailDirection)}
            className="h-9 w-full rounded-md border border-border bg-background px-2.5 text-caption text-foreground"
          >
            <option value="receive">Receive only (inbound to workspace)</option>
            <option value="send">Send only (outbound from workspace)</option>
            <option value="both">Send &amp; Receive</option>
          </select>
        </div>
        <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-2/60 px-3 py-2">
          <div>
            <div className="text-caption font-medium text-foreground">Require SPF/DKIM authentication</div>
            <div className="text-[11px] text-muted-foreground">Recommended — rejects spoofed From headers for inbound mail.</div>
          </div>
          <Switch label="Require SPF/DKIM" checked={requireAuth} onToggle={() => setRequireAuth((prev) => !prev)} />
        </div>
      </div>
    </FlowDialog>
  );
}

/** Project Settings › Contacts page. */
export function ProjectContactsPage({
  projectId,
  projectName,
  canEdit,
}: {
  projectId: string;
  projectName: string;
  canEdit: boolean;
}) {
  const [accountRules, setAccountRules] = useState<readonly MailContactRule[]>([]);
  const [projectRules, setProjectRules] = useState<readonly MailContactRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [notSetUp, setNotSetUp] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cfgRes = await rpcClient.mail.config({});
      if (cfgRes.status === 'error') { setError(errMsg(cfgRes.error, 'Could not load contacts.')); return; }
      setNotSetUp(cfgRes.value.inboundDomain === null);
      if (cfgRes.value.inboundDomain === null) return;
      const res = await rpcClient.mail.contacts.list({ projectId });
      if (res.status === 'ok') {
        setAccountRules(res.value.account);
        setProjectRules(res.value.project);
      } else {
        setError(errMsg(res.error, 'Could not load contacts.'));
      }
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load]);

  const removeRule = async (id: string) => {
    const res = await rpcClient.mail.contacts.remove({ scope: 'project', projectId, id });
    if (res.status === 'error') setError(errMsg(res.error, 'Could not remove contact.'));
    else await load();
  };

  return (
    <PageCanvas>
      <PageHeader
        kicker={`${projectName} · Project settings`}
        title="Contacts"
        description="Who workspaces in this project may exchange mail with. Mail from anyone else is dropped before its text is stored, and mail goes only to a contact for sending."
        actions={canEdit && !notSetUp ? <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setAddOpen(true)}>Add contact</Button> : undefined}
      />

      <div className="flex flex-col gap-8">
        {error ? <FlowError>{error}</FlowError> : null}
        {notSetUp ? <Hint>{MAIL_NOT_SET_UP}</Hint> : <>

        <Section title="Project contacts" description="Applies to every workspace in this project. Whoever may change the project’s settings edits it, and so do Admins and Owners.">
          {loading ? <p className="text-caption text-muted-foreground">Loading contacts…</p> : projectRules.length === 0 ? (
            <Hint>No project contacts yet. Workspaces exchange mail only with the team’s contacts until you add rules here.</Hint>
          ) : (
            <Rows label="Project contacts">
              {projectRules.map((rule) => (
                <Row
                  key={rule.id}
                  title={<span className="flex flex-wrap items-center gap-2"><code className="font-mono text-caption">{rule.pattern}</code><Pill>{directionLabel(rule.direction)}</Pill>{rule.requireAuth ? <Pill>SPF/DKIM</Pill> : null}</span>}
                  description={rule.label}
                >
                  {canEdit ? <Act reason={null}><Button variant="ghost" size="compact" leadingIcon={glyph(Trash01)} onClick={() => void removeRule(rule.id)}>Remove</Button></Act> : null}
                </Row>
              ))}
            </Rows>
          )}
        </Section>

        <Section title="Inherited from the team" description="Owners and Admins manage these under Settings › Mail & Contacts.">
          {accountRules.length === 0 ? (
            <Hint>No team contacts.</Hint>
          ) : (
            <Rows label="Team contacts">
              {accountRules.map((rule) => (
                <Row
                  key={rule.id}
                  title={<span className="flex flex-wrap items-center gap-2"><code className="font-mono text-caption">{rule.pattern}</code><Pill>{directionLabel(rule.direction)}</Pill>{rule.requireAuth ? <Pill>SPF/DKIM</Pill> : null}<Pill>Team</Pill></span>}
                  description={rule.label}
                />
              ))}
            </Rows>
          )}
        </Section>

        <ContactTester rules={[...accountRules, ...projectRules]} />
        </>}
      </div>

      <ContactRuleDialog open={addOpen} onClose={() => setAddOpen(false)} scope="project" projectId={projectId} onSaved={load} />
    </PageCanvas>
  );
}

/** Settings › Mail & Contacts page. */
export function AccountMailPage({ canEdit }: { canEdit: boolean }) {
  const [config, setConfig] = useState<MailConfigView | null>(null);
  const [accountRules, setAccountRules] = useState<readonly MailContactRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cfgRes = await rpcClient.mail.config({});
      if (cfgRes.status === 'error') { setError(errMsg(cfgRes.error, 'Could not load the mail settings.')); return; }
      setConfig(cfgRes.value);
      if (cfgRes.value.inboundDomain === null) return;
      const listRes = await rpcClient.mail.contacts.list({});
      if (listRes.status === 'ok') setAccountRules(listRes.value.account);
      else setError(errMsg(listRes.error, 'Could not load the team’s contacts.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const removeRule = async (id: string) => {
    const res = await rpcClient.mail.contacts.remove({ scope: 'account', id });
    if (res.status === 'error') setError(errMsg(res.error, 'Could not remove contact.'));
    else await load();
  };

  return (
    <div className="flex flex-col gap-8">
      {error ? <FlowError>{error}</FlowError> : null}

      <Section title="Mail transport" description="Whoever runs this install sets it up; it is not changed here.">
        {!config ? <p className="text-caption text-muted-foreground">Loading mail transport status…</p> : config.inboundDomain === null ? <Hint>{MAIL_NOT_SET_UP}</Hint> : (
          <Rows label="Mail transport">
            <Row title={config.inboundDomains.length > 1 ? 'Inbound domains' : 'Inbound domain'} description={config.inboundDomains.length > 1 ? 'Workspace addresses are minted under one of these; the first unless another is chosen.' : 'Workspace addresses are minted under this domain.'}>
              <span className="flex flex-col items-end gap-0.5">{config.inboundDomains.map((domain) => <code key={domain} className="font-mono text-caption text-foreground">{domain}</code>)}</span>
            </Row>
            <Row title="Inbound adapter" description="Bridge or webhook delivering inbound MIME to the Worker.">
              <span className="text-caption text-foreground">{config.inboundAdapter ?? 'Disabled'}</span>
            </Row>
            <Row title="Outbound transport" description="Used when sending to a contact for sending.">
              <span className="text-caption text-foreground">{config.outboundEnabled ? (config.outboundProvider ?? 'Enabled') : 'Disabled: workspaces receive mail and send none'}</span>
            </Row>
            <Row title="Archived workspaces" description="Archiving a workspace closes its addresses and deletes its mail at once.">
              <Pill>Deleted at once</Pill>
            </Row>
          </Rows>
        )}
      </Section>
      {config?.inboundDomain ? <>

      <Section
        title="Team contacts"
        description="Who workspaces may exchange mail with, in every project. Everyone else is refused. Only Owners and Admins edit it."
        actions={canEdit ? <Button variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setAddOpen(true)}>Add team contact</Button> : undefined}
      >
        {loading ? <p className="text-caption text-muted-foreground">Loading contacts…</p> : accountRules.length === 0 ? (
          <Hint><ShieldTick width={13} height={13} className="mr-1 inline" />No team contacts yet. Workspaces exchange mail with nobody until a contact is added here or in a project.</Hint>
        ) : (
          <Rows label="Team contacts">
            {accountRules.map((rule) => (
              <Row
                key={rule.id}
                title={<span className="flex flex-wrap items-center gap-2"><code className="font-mono text-caption">{rule.pattern}</code><Pill>{directionLabel(rule.direction)}</Pill>{rule.requireAuth ? <Pill>SPF/DKIM</Pill> : null}</span>}
                description={rule.label}
              >
                {canEdit ? <Act reason={null}><Button variant="ghost" size="compact" leadingIcon={glyph(Trash01)} onClick={() => void removeRule(rule.id)}>Remove</Button></Act> : null}
              </Row>
            ))}
          </Rows>
        )}
      </Section>

      <ContactTester rules={accountRules} />

      <ContactRuleDialog open={addOpen} onClose={() => setAddOpen(false)} scope="account" onSaved={load} />
      </> : null}
    </div>
  );
}
