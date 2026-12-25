// Project Settings › Contacts (`ProjectContactsPage`) & Account Settings › Mail & Contacts (`AccountMailPage`).
// Uses GitSpace's real `settings/team-kit.ts` primitives (`Section`, `Rows`, `Row`, `Pill`, `FlowDialog`, `Hint`).
import { Button, InputField, InputGroup, Switch } from '@gitspace/ui';
import { Check, Plus, ShieldTick, Trash01, XClose } from '@untitledui/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  isValidContactPattern, matchesContactRule, type MailConfigView, type MailContactRule, type MailDirection,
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
    <Section title="Test an address" description="Check whether an email address matches the merged allowlist before running a test.">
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
              <span>Matched {matches.map((m) => `${m.pattern} (${m.scope})`).join(', ')}</span>
              {canReceive ? <Pill>Receive</Pill> : null}
              {canSend ? <Pill>Send</Pill> : null}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-caption text-amber-800 dark:text-amber-200">
              <XClose width={14} height={14} />
              <span>Blocked by default-deny allowlist (no Contact rule matches {trimmed}).</span>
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
      title={scope === 'account' ? 'Add Account Contact' : 'Add Project Contact'}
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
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
        description="Default-deny email allowlist for workspaces in this project. Inbound mail from unlisted senders is dropped before storing bodies; outbound mail is restricted to listed Send contacts."
        actions={canEdit ? <Button variant="primary" leadingIcon={glyph(Plus)} onClick={() => setAddOpen(true)}>Add contact</Button> : undefined}
      />

      <div className="flex flex-col gap-8">
        {error ? <FlowError>{error}</FlowError> : null}

        <Section title="Project contacts" description="Applies to every workspace in this project. Project Leads, Admins, and Owners may edit.">
          {loading ? <p className="text-caption text-muted-foreground">Loading contacts…</p> : projectRules.length === 0 ? (
            <Hint>No project contacts yet. Workspaces can only exchange mail with Account contacts until you add rules here.</Hint>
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

        <Section title="Inherited from Account" description="Managed by Account Owners and Admins under Settings › Mail & Contacts.">
          {accountRules.length === 0 ? (
            <Hint>No account-wide contacts configured.</Hint>
          ) : (
            <Rows label="Account contacts">
              {accountRules.map((rule) => (
                <Row
                  key={rule.id}
                  title={<span className="flex flex-wrap items-center gap-2"><code className="font-mono text-caption">{rule.pattern}</code><Pill>{directionLabel(rule.direction)}</Pill>{rule.requireAuth ? <Pill>SPF/DKIM</Pill> : null}<Pill>Account</Pill></span>}
                  description={rule.label}
                />
              ))}
            </Rows>
          )}
        </Section>

        <ContactTester rules={[...accountRules, ...projectRules]} />
      </div>

      <ContactRuleDialog open={addOpen} onClose={() => setAddOpen(false)} scope="project" projectId={projectId} onSaved={load} />
    </PageCanvas>
  );
}

/** Account Settings › Mail & Contacts page. */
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
      const [cfgRes, listRes] = await Promise.all([
        rpcClient.mail.config({}),
        rpcClient.mail.contacts.list({}),
      ]);
      if (cfgRes.status === 'ok') setConfig(cfgRes.value);
      if (listRes.status === 'ok') setAccountRules(listRes.value.account);
      else setError(errMsg(listRes.error, 'Could not load account contacts.'));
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

      <Section title="Mail transport" description="Configured at deployment level via INBOUND_MAIL_DOMAIN, inbound bridge/webhook, and send_email binding.">
        {config ? (
          <Rows label="Mail transport">
            <Row title="Inbound domain" description="Workspace addresses are minted under this domain.">
              <code className="font-mono text-caption text-foreground">{config.inboundDomain ?? 'Not configured (set INBOUND_MAIL_DOMAIN)'}</code>
            </Row>
            <Row title="Inbound adapter" description="Bridge or webhook delivering inbound MIME to the Worker.">
              <span className="text-caption text-foreground">{config.inboundAdapter ?? 'Disabled'}</span>
            </Row>
            <Row title="Outbound transport" description="Binding used when sending to allowlisted Send contacts.">
              <span className="text-caption text-foreground">{config.outboundEnabled ? (config.outboundProvider ?? 'Enabled') : 'Disabled (bind EMAIL send_email)'}</span>
            </Row>
            <Row title="Archive lifecycle" description="Addresses close and DO/R2 mail purges immediately when a workspace is archived.">
              <Pill>Immediate GC</Pill>
            </Row>
          </Rows>
        ) : <p className="text-caption text-muted-foreground">Loading mail transport status…</p>}
      </Section>

      <Section
        title="Account contacts"
        description="Default-deny allowlist inherited by every project. Only Account Owners and Admins may edit."
        actions={canEdit ? <Button variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={() => setAddOpen(true)}>Add account contact</Button> : undefined}
      >
        {loading ? <p className="text-caption text-muted-foreground">Loading contacts…</p> : accountRules.length === 0 ? (
          <Hint><ShieldTick width={13} height={13} className="mr-1 inline" />No account-wide contacts yet. Projects remain default-deny until contacts are added at account or project level.</Hint>
        ) : (
          <Rows label="Account contacts">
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
    </div>
  );
}
