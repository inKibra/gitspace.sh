// Workspace Mail Inspector surface (`Inspector` › `Mail` tab).
// RPC-backed via `rpcClient.mail.*`:
//   - Address Switcher dropdown (All addresses / individual minted addresses / + New address dialog)
//   - Folder tabs (Inbox, Sent, Blocked) + search + clickable `+tag` filter chips
//   - Clean 3-line hairline list rows; clicking any message opens the full-height Email Document viewer
//   - Email Document viewer: sandboxed HTML (`sandbox=""`), Text, Raw, SPF/DKIM pill, OTP & link copy bar,
//     and Save-to-Drive attachment action
//   - Blocked tab: one-click `Allow sender` / `Allow *@domain` (for Leads/Admins) + `Dismiss`
//   - Send dialog strictly validated against the team's and the project's contacts
// An install without a mail domain shows one line saying so.
import {
  Badge, Button, DropdownContent, DropdownMenu, DropdownSeparator, DropdownTrigger,
  InputField, InputGroup, MenuItem, ScrollArea, Tooltip,
} from '@gitspace/ui';
import {
  AlertTriangle, ArrowLeft, Check, ChevronDown, Copy01, Download01, Eye, Lock01,
  Mail01, Paperclip, Plus, RefreshCw01, SearchSm, Send01, ShieldTick, Trash01, XClose,
} from '@untitledui/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  MAIL_NOT_SET_UP, matchesContactRule, type MailAddress, type MailBlockedEntry,
  type MailContactRule, type MailFolder, type MailMessageDetail, type MailMessageSummary,
} from '@gitspace/protocol/mail-contract';
import { workspaceLiveKey } from '@gitspace/protocol/live-notice';
import { EmptyState } from '../GitSpaceShell.js';
import { glyph } from '../glyph.js';
import { useLiveChanges } from '../live-notices.js';
import { rpcClient } from '../rpc-client.js';
import { Field, FlowDialog, FlowError, Hint, Pill } from '../settings/team-kit.js';

export interface MailSurfaceProps {
  projectId: string;
  workspaceId: string;
  /** True when the viewer can add the project's contacts (`project.settings`, or an Admin or Owner). */
  canEditContacts?: boolean;
  /** Optional callback to open Project Settings › Contacts. */
  onOpenProjectContacts?: () => void;
  /** Optional callback to report inbox count to the Inspector Mail tab badge. */
  onCountChange?: (count: number) => void;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 60_000) return 'just now';
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs < 86_400_000) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function rpcErrText(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return error instanceof Error ? error.message : fallback;
}

function useCopyFlash() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback((text: string, key = text) => {
    void navigator.clipboard?.writeText(text);
    setCopied(key);
    window.setTimeout(() => setCopied((prev) => (prev === key ? null : prev)), 1500);
  }, []);
  return { copied, copy };
}

export function MailSurface({
  projectId,
  workspaceId,
  canEditContacts = false,
  onOpenProjectContacts,
  onCountChange,
}: MailSurfaceProps) {
  /** Empty once the install is known to have no mail domain. */
  const [domains, setDomains] = useState<readonly string[] | undefined>(undefined);
  const [outboundEnabled, setOutboundEnabled] = useState(false);
  const [addresses, setAddresses] = useState<readonly MailAddress[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState<string>('all');
  const [folder, setFolder] = useState<MailFolder | 'blocked'>('inbox');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [inboxMessages, setInboxMessages] = useState<readonly MailMessageSummary[]>([]);
  const [sentMessages, setSentMessages] = useState<readonly MailMessageSummary[]>([]);
  const [blockedEntries, setBlockedEntries] = useState<readonly MailBlockedEntry[]>([]);
  const [contacts, setContacts] = useState<readonly MailContactRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  // Full-height Email Document view
  const [openMessageId, setOpenMessageId] = useState<string | null>(null);
  const [openMessage, setOpenMessage] = useState<MailMessageDetail | null>(null);
  const [openLoading, setOpenLoading] = useState(false);
  const [viewMode, setViewMode] = useState<'html' | 'text' | 'raw'>('html');
  const [savingAttId, setSavingAttId] = useState<string | null>(null);

  // Dialogs
  const [newAddressOpen, setNewAddressOpen] = useState(false);
  const [newAddressLabel, setNewAddressLabel] = useState('');
  /** Undefined is the first of `domains`. */
  const [newAddressDomain, setNewAddressDomain] = useState<string | undefined>(undefined);
  const [newAddressBusy, setNewAddressBusy] = useState(false);
  const [newAddressError, setNewAddressError] = useState<string | null>(null);

  const [sendOpen, setSendOpen] = useState(false);
  const [sendFrom, setSendFrom] = useState('');
  const [sendTo, setSendTo] = useState('');
  const [sendSubject, setSendSubject] = useState('');
  const [sendText, setSendText] = useState('');
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const { copied, copy } = useCopyFlash();

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const cfgRes = await rpcClient.mail.config({});
      if (cfgRes.status === 'error') {
        setError(rpcErrText(cfgRes.error, 'Could not load workspace mail.'));
        return;
      }
      setDomains(cfgRes.value.inboundDomains);
      setOutboundEnabled(cfgRes.value.outboundEnabled);
      if (!cfgRes.value.inboundDomains.length) return;
      const [addrRes, inboxRes, sentRes, blockedRes, contactsRes] = await Promise.all([
        rpcClient.mail.addresses.list({ projectId, workspaceId }),
        rpcClient.mail.messages.list({ projectId, workspaceId, folder: 'inbox', limit: 100 }),
        rpcClient.mail.messages.list({ projectId, workspaceId, folder: 'sent', limit: 100 }),
        rpcClient.mail.blocked.list({ projectId, workspaceId, limit: 50 }),
        rpcClient.mail.contacts.list({ projectId }),
      ]);
      if (addrRes.status === 'ok') {
        setAddresses(addrRes.value.addresses);
      } else {
        setError(rpcErrText(addrRes.error, 'Could not load workspace mailbox addresses.'));
      }
      if (inboxRes.status === 'ok') setInboxMessages(inboxRes.value.messages);
      if (sentRes.status === 'ok') setSentMessages(sentRes.value.messages);
      if (blockedRes.status === 'ok') setBlockedEntries(blockedRes.value.blocked);
      if (contactsRes.status === 'ok') {
        setContacts([...contactsRes.value.account, ...contactsRes.value.project]);
      }
    } catch (err) {
      setError(rpcErrText(err, 'Could not load workspace mail.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, workspaceId]);

  useEffect(() => {
    setOpenMessageId(null);
    setOpenMessage(null);
    setSelectedAddressId('all');
    setTagFilter('all');
    void loadAll();
  }, [loadAll]);
  const changes = useLiveChanges(workspaceLiveKey(workspaceId, 'mail', projectId));
  useEffect(() => { if (changes !== null) void loadAll(true); }, [changes, loadAll]);

  useEffect(() => {
    onCountChange?.(inboxMessages.length);
  }, [inboxMessages.length, onCountChange]);

  const activeAddresses = useMemo(() => addresses.filter((a) => !a.closedAt), [addresses]);
  const selectedAddr = useMemo(
    () => (selectedAddressId === 'all' ? null : activeAddresses.find((a) => a.id === selectedAddressId) ?? null),
    [activeAddresses, selectedAddressId],
  );
  const copyTarget = selectedAddr?.address ?? activeAddresses[0]?.address ?? null;
  const addressById = useMemo(() => new Map(addresses.map((a) => [a.id, a])), [addresses]);


  const availableTags = useMemo(() => {
    const tags = new Set<string>();
    for (const m of inboxMessages) {
      if (selectedAddressId !== 'all' && m.addressId !== selectedAddressId) continue;
      if (m.tag) tags.add(m.tag);
    }
    return [...tags].sort();
  }, [inboxMessages, selectedAddressId]);

  const visibleMessages = useMemo(() => {
    const base = folder === 'sent' ? sentMessages : inboxMessages;
    const q = query.trim().toLowerCase();
    return base.filter((m) => {
      if (selectedAddressId !== 'all' && m.addressId !== selectedAddressId) return false;
      if (folder === 'inbox' && tagFilter !== 'all' && m.tag !== tagFilter) return false;
      if (q && !`${m.from} ${m.fromName} ${m.to} ${m.subject} ${m.snippet} ${m.tag ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [folder, inboxMessages, sentMessages, selectedAddressId, tagFilter, query]);

  const visibleBlocked = useMemo(() => {
    const q = query.trim().toLowerCase();
    return blockedEntries.filter((b) => {
      if (selectedAddressId !== 'all' && b.addressId !== selectedAddressId) return false;
      if (q && !`${b.from} ${b.to} ${b.reason}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [blockedEntries, selectedAddressId, query]);

  const openMsg = useCallback(async (id: string, includeRaw = false) => {
    setOpenMessageId(id);
    setOpenLoading(true);
    try {
      const res = await rpcClient.mail.messages.read({ projectId, workspaceId, messageId: id, includeRaw });
      if (res.status === 'ok') {
        setOpenMessage(res.value.message);
        if (!includeRaw) setViewMode(res.value.message.html ? 'html' : 'text');
      } else {
        setError(rpcErrText(res.error, 'Could not read message.'));
      }
    } finally {
      setOpenLoading(false);
    }
  }, [projectId, workspaceId]);

  const handleMintAddress = async (label?: string) => {
    setNewAddressBusy(true);
    setNewAddressError(null);
    try {
      const res = await rpcClient.mail.addresses.create({
        projectId,
        workspaceId,
        ...(label?.trim() ? { label: label.trim() } : {}),
        ...(newAddressDomain ? { domain: newAddressDomain } : {}),
      });
      if (res.status === 'error') {
        setNewAddressError(rpcErrText(res.error, 'Could not create address.'));
        return;
      }
      setNewAddressOpen(false);
      setNewAddressLabel('');
      setActionNotice(`Minted ${res.value.address.address}`);
      await loadAll(true);
    } finally {
      setNewAddressBusy(false);
    }
  };
  const openNewAddress = () => { setNewAddressError(null); setNewAddressDomain(undefined); setNewAddressOpen(true); };
  /** The first address is made at once, unless there is a domain to choose. */
  const mintFirst = () => { if (domains && domains.length > 1) openNewAddress(); else void handleMintAddress('primary'); };

  const handleCloseAddress = async (addressId: string) => {
    const res = await rpcClient.mail.addresses.close({ projectId, workspaceId, addressId });
    if (res.status === 'ok') {
      if (selectedAddressId === addressId) setSelectedAddressId('all');
      setActionNotice('Address closed');
      await loadAll(true);
    } else {
      setError(rpcErrText(res.error, 'Could not close address.'));
    }
  };

  const handleAllowBlocked = async (entry: MailBlockedEntry, mode: 'exact' | 'domain') => {
    const domainPart = entry.from.split('@')[1];
    const pattern = mode === 'domain' && domainPart ? `*@${domainPart}` : entry.from;
    const upsert = await rpcClient.mail.contacts.upsert({
      scope: 'project',
      projectId,
      pattern,
      label: mode === 'domain' ? `${domainPart} (allowed)` : `${entry.from} (allowed)`,
      direction: 'receive',
      requireAuth: true,
    });
    if (upsert.status === 'error') {
      setError(rpcErrText(upsert.error, 'Could not add the project contact.'));
      return;
    }
    await rpcClient.mail.blocked.dismiss({ projectId, workspaceId, id: entry.id });
    setActionNotice(`Allowed ${pattern} in the project’s contacts`);
    await loadAll(true);
  };

  const handleDismissBlocked = async (id: string) => {
    await rpcClient.mail.blocked.dismiss({ projectId, workspaceId, id });
    await loadAll(true);
  };

  const handleSaveAttachment = async (messageId: string, attachmentId: string) => {
    setSavingAttId(attachmentId);
    try {
      const res = await rpcClient.mail.messages.saveAttachment({ projectId, workspaceId, messageId, attachmentId });
      if (res.status === 'ok') {
        setActionNotice(`Saved ${res.value.filename} to ${res.value.driveUrl}`);
        await openMsg(messageId, viewMode === 'raw');
      } else {
        setError(rpcErrText(res.error, 'Could not save attachment to Drive.'));
      }
    } finally {
      setSavingAttId(null);
    }
  };

  const sendRecipients = useMemo(
    () => sendTo.split(/[,;\s]+/u).map((s) => s.trim().toLowerCase()).filter(Boolean),
    [sendTo],
  );
  const blockedSendRecipients = useMemo(
    () => sendRecipients.filter((r) => !contacts.some((rule) => matchesContactRule(r, rule, 'send'))),
    [contacts, sendRecipients],
  );

  const handleSend = async () => {
    setSendBusy(true);
    setSendError(null);
    try {
      const res = await rpcClient.mail.messages.send({
        projectId,
        workspaceId,
        ...(sendFrom ? { from: sendFrom } : {}),
        to: sendRecipients,
        subject: sendSubject.trim() || '(no subject)',
        text: sendText,
      });
      if (res.status === 'error') {
        setSendError(rpcErrText(res.error, 'Could not send email.'));
        return;
      }
      setSendOpen(false);
      setSendTo('');
      setSendSubject('');
      setSendText('');
      setFolder('sent');
      setActionNotice('Email sent');
      await loadAll(true);
    } finally {
      setSendBusy(false);
    }
  };

  if (domains?.length === 0) {
    return <div className="p-6"><EmptyState icon={<Mail01 width={22} height={22} />} title="Email is not set up" description={MAIL_NOT_SET_UP} /></div>;
  }

  // --- Full-height Email Document Viewer ---
  if (openMessageId) {
    const firstCode = openMessage?.extractedCodes[0] ?? null;
    const firstLink = openMessage?.extractedLinks[0] ?? null;
    const authPass = / pass$/u.test(openMessage?.authSummary ?? '');
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-2">
          <Button variant="ghost" size="compact" leadingIcon={glyph(ArrowLeft)} onClick={() => { setOpenMessageId(null); setOpenMessage(null); }}>
            Back to {folder === 'sent' ? 'Sent' : 'Inbox'}
          </Button>
          {openMessage ? (
            <div className="inline-flex items-center rounded-md border border-border bg-background p-0.5 text-caption">
              {(['html', 'text', 'raw'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={m === 'html' && !openMessage.html}
                  onClick={() => {
                    setViewMode(m);
                    if (m === 'raw' && openMessage.raw === null) void openMsg(openMessage.id, true);
                  }}
                  className={`rounded px-2 py-0.5 text-caption font-medium transition ${
                    viewMode === m ? 'bg-surface-2 text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground disabled:opacity-40'
                  }`}
                >
                  {m.toUpperCase()}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
          {openLoading && !openMessage ? (
            <p className="p-4 text-caption text-muted-foreground">Loading message…</p>
          ) : !openMessage ? (
            <div className="p-4"><EmptyState icon={<Mail01 width={22} height={22} />} title="Message unavailable" description="This email may have been purged." /></div>
          ) : (
            <div className="flex flex-col gap-3 p-4">
              <div className="flex flex-col gap-1.5 border-b border-border pb-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h3 className="text-body font-semibold text-foreground">{openMessage.subject}</h3>
                  <Tooltip content={openMessage.authDetail ?? openMessage.authSummary} side="left">
                    <span className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      <ShieldTick width={12} height={12} className={authPass ? 'text-emerald-600' : 'text-amber-600'} />
                      {openMessage.authSummary}
                    </span>
                  </Tooltip>
                </div>
                <div className="grid grid-cols-[44px_1fr] gap-x-2 gap-y-0.5 text-caption">
                  <span className="text-muted-foreground">From</span>
                  <span className="truncate font-mono text-foreground">{openMessage.fromName ? `${openMessage.fromName} <${openMessage.from}>` : openMessage.from}</span>
                  <span className="text-muted-foreground">To</span>
                  <span className="flex items-center gap-1.5 truncate font-mono text-foreground">
                    {openMessage.to}
                    {openMessage.tag ? <Pill>+{openMessage.tag}</Pill> : null}
                  </span>
                  <span className="text-muted-foreground">Date</span>
                  <span className="text-muted-foreground">{new Date(openMessage.receivedAt).toLocaleString()}</span>
                </div>
              </div>

              {firstCode || firstLink ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2">
                  {firstCode ? (
                    <div className="flex items-center gap-2">
                      <span className="text-caption text-muted-foreground">Code</span>
                      <code className="rounded border border-border bg-background px-2 py-0.5 font-mono text-body font-semibold tracking-wider text-foreground">{firstCode}</code>
                      <Button variant="secondary" size="compact" leadingIcon={glyph(copied === 'otp' ? Check : Copy01)} onClick={() => copy(firstCode, 'otp')}>
                        {copied === 'otp' ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                  ) : null}
                  {firstLink ? (
                    <Button variant="ghost" size="compact" leadingIcon={glyph(copied === 'link' ? Check : Copy01)} onClick={() => copy(firstLink, 'link')}>
                      {copied === 'link' ? 'Copied link' : 'Copy verification link'}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {openMessage.attachments.length > 0 ? (
                <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface-2 p-2.5">
                  <div className="flex items-center gap-1.5 text-caption font-medium text-muted-foreground">
                    <Paperclip width={13} height={13} /> Attachments ({openMessage.attachments.length})
                  </div>
                  {openMessage.attachments.map((att) => (
                    <div key={att.id} className="flex items-center justify-between gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-caption">
                      <div className="min-w-0 truncate">
                        <span className="font-medium text-foreground">{att.filename}</span>
                        <span className="ml-2 text-muted-foreground">{att.mimeType} · {formatBytes(att.size)}</span>
                      </div>
                      {att.savedDriveUrl ? (
                        <Button variant="ghost" size="compact" leadingIcon={glyph(Copy01)} onClick={() => copy(att.savedDriveUrl!, att.id)}>
                          {copied === att.id ? 'Copied Drive URL' : 'Saved in Drive'}
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={savingAttId === att.id}
                          leadingIcon={glyph(Download01)}
                          onClick={() => void handleSaveAttachment(openMessage.id, att.id)}
                        >
                          {savingAttId === att.id ? 'Saving…' : 'Save to Drive'}
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="flex items-center gap-1.5 rounded-md border border-border bg-surface-2/60 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                <Lock01 width={12} height={12} />
                Sandboxed external email content — scripts, forms, and external images are blocked.
              </div>

              {viewMode === 'html' && openMessage.html ? (
                <iframe
                  title={openMessage.subject}
                  sandbox=""
                  srcDoc={`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><style>body{font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;color:#18181b;margin:14px;word-break:break-word}a{color:#2563eb}</style>${openMessage.html}`}
                  className="min-h-[360px] w-full rounded-lg border border-border bg-white"
                />
              ) : viewMode === 'raw' ? (
                <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-2 p-3 font-mono text-[11px] leading-relaxed text-foreground">
                  {openMessage.raw ?? 'Raw RFC-5322 source unavailable.'}
                </pre>
              ) : (
                <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-surface-2/40 p-3 font-sans text-caption leading-relaxed text-foreground">
                  {openMessage.text ?? '(empty text body)'}
                </pre>
              )}
            </div>
          )}
        </ScrollArea>
      </div>
    );
  }

  // --- Main Mail List Surface ---
  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Compact top address bar with Address Switcher + Copy + Send */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-border bg-surface-2 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {activeAddresses.length > 0 ? (
              <DropdownMenu>
                <DropdownTrigger
                  render={(
                    <Button variant="secondary" size="compact" className="shrink-0 gap-1 text-caption">
                      <span>{selectedAddr ? (selectedAddr.label || selectedAddr.localPart) : `All (${activeAddresses.length})`}</span>
                      <ChevronDown width={12} height={12} className="text-muted-foreground" />
                    </Button>
                  )}
                />
                <DropdownContent align="start" className="min-w-[280px]">
                  <MenuItem index={0} label={`All addresses (${activeAddresses.length})`} onClick={() => setSelectedAddressId('all')} />
                  <DropdownSeparator />
                  {activeAddresses.map((addr, idx) => (
                    <MenuItem
                      key={addr.id}
                      index={idx + 1}
                      label={`${addr.label ? `${addr.label} · ` : ''}${addr.address}`}
                      onClick={() => setSelectedAddressId(addr.id)}
                    />
                  ))}
                  <DropdownSeparator />
                  <MenuItem
                    index={activeAddresses.length + 1}
                    label="New address…"
                    icon={glyph(Plus)}
                    onClick={openNewAddress}
                  />
                </DropdownContent>
              </DropdownMenu>
            ) : (
              <Button
                variant="primary"
                size="compact"
                disabled={!domains?.length || newAddressBusy}
                leadingIcon={glyph(Plus)}
                onClick={mintFirst}
              >
                {domains?.length ? 'Create mailbox address' : 'Mail domain not configured'}
              </Button>
            )}

            {copyTarget ? (
              <Tooltip content={`Copy ${copyTarget} (+tag aliases like ${copyTarget.replace('@', '+otp@')} work automatically)`} side="bottom">
                <button
                  type="button"
                  onClick={() => copy(copyTarget, 'addr')}
                  className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px] text-foreground hover:bg-surface-2"
                >
                  <span className="truncate">{copyTarget}</span>
                  {copied === 'addr' ? <Check width={12} height={12} className="shrink-0 text-emerald-600" /> : <Copy01 width={12} height={12} className="shrink-0 text-muted-foreground" />}
                </button>
              </Tooltip>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {selectedAddr ? (
              <Tooltip content={`Close ${selectedAddr.address}`} side="bottom">
                <Button variant="ghost" size="icon-compact" aria-label="Close address" onClick={() => void handleCloseAddress(selectedAddr.id)}>
                  <Trash01 width={13} height={13} />
                </Button>
              </Tooltip>
            ) : null}
            <Tooltip content="Refresh mailbox" side="bottom">
              <Button variant="ghost" size="icon-compact" aria-label="Refresh mailbox" onClick={() => void loadAll()}>
                <RefreshCw01 width={13} height={13} />
              </Button>
            </Tooltip>
            <Button
              variant="secondary"
              size="compact"
              disabled={activeAddresses.length === 0 || !outboundEnabled}
              leadingIcon={glyph(Send01)}
              onClick={() => {
                setSendFrom(copyTarget ?? '');
                setSendError(null);
                setSendOpen(true);
              }}
            >
              Send
            </Button>
          </div>
        </div>

        {/* Folder tabs + Search */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            {([
              ['inbox', 'Inbox', inboxMessages.length],
              ['sent', 'Sent', sentMessages.length],
              ['blocked', 'Blocked', blockedEntries.length],
            ] as const).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFolder(key)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-caption font-medium transition ${
                  folder === key ? 'border border-border bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {key === 'blocked' && count > 0 ? <span className="h-1.5 w-1.5 rounded-full bg-amber-500" /> : null}
                <span>{label}</span>
                {count > 0 ? <span className="text-[11px] tabular-nums text-muted-foreground">{count}</span> : null}
              </button>
            ))}
          </div>

          <InputGroup className="max-w-[200px]">
            <InputField
              index={0}
              label="Filter mail"
              value={query}
              onChange={setQuery}
              placeholder="Filter mail…"
            />
          </InputGroup>
        </div>

        {/* Clickable +tag filter strip */}
        {folder === 'inbox' && availableTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setTagFilter('all')}
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
                tagFilter === 'all' ? 'bg-foreground text-background' : 'border border-border bg-background text-muted-foreground hover:text-foreground'
              }`}
            >
              All tags
            </button>
            {availableTags.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTagFilter(t)}
                className={`rounded-full px-2 py-0.5 font-mono text-[11px] transition ${
                  tagFilter === t ? 'bg-foreground text-background' : 'border border-border bg-background text-muted-foreground hover:text-foreground'
                }`}
              >
                +{t}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="mx-3 mt-2 flex items-center justify-between rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-caption text-destructive">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Dismiss error"><XClose width={13} height={13} /></button>
        </div>
      ) : null}

      {actionNotice ? (
        <div className="mx-3 mt-2 flex items-center justify-between rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-caption text-foreground">
          <span>{actionNotice}</span>
          <button type="button" onClick={() => setActionNotice(null)} aria-label="Dismiss notice"><XClose width={13} height={13} /></button>
        </div>
      ) : null}

      {/* Inline subtle amber strip in Inbox when blocked senders exist */}
      {folder === 'inbox' && visibleBlocked.length > 0 ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/20 bg-amber-500/5 px-3 py-1.5 text-caption">
          <span className="flex min-w-0 items-center gap-1.5 truncate text-amber-800 dark:text-amber-200">
            <AlertTriangle width={13} height={13} className="shrink-0" />
            <span className="truncate">Blocked {visibleBlocked[0]!.from}{visibleBlocked.length > 1 ? ` and ${visibleBlocked.length - 1} more` : ''} (not in Contacts)</span>
          </span>
          <button type="button" onClick={() => setFolder('blocked')} className="shrink-0 font-medium text-amber-800 underline dark:text-amber-200">
            Review
          </button>
        </div>
      ) : null}

      {/* Full-height clean list */}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="h-full">
        {loading && activeAddresses.length === 0 ? (
          <p className="p-4 text-caption text-muted-foreground">Loading mailbox…</p>
        ) : folder === 'blocked' ? (
          visibleBlocked.length === 0 ? (
            <div className="p-6">
              <EmptyState icon={<ShieldTick width={22} height={22} />} title="No blocked senders" description="Mail from senders outside the team’s and this project’s contacts is dropped before its text is stored, and logged here." />
            </div>
          ) : (
            <div className="divide-y divide-border">
              {visibleBlocked.map((entry) => {
                const domainPart = entry.from.split('@')[1];
                return (
                  <div key={entry.id} className="flex flex-col gap-1.5 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-caption font-medium text-foreground">{entry.from}</span>
                      <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatShortTime(entry.receivedAt)}</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground">To {entry.to} · {entry.authSummary} · {entry.reason}</p>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {canEditContacts ? (
                        <>
                          <Button variant="secondary" size="compact" onClick={() => void handleAllowBlocked(entry, 'exact')}>Allow sender</Button>
                          {domainPart ? (
                            <Button variant="ghost" size="compact" onClick={() => void handleAllowBlocked(entry, 'domain')}>Allow *@{domainPart}</Button>
                          ) : null}
                        </>
                      ) : onOpenProjectContacts ? (
                        <Button variant="ghost" size="compact" onClick={onOpenProjectContacts}>Ask Lead/Admin to allow in Contacts</Button>
                      ) : null}
                      <Button variant="ghost" size="compact" onClick={() => void handleDismissBlocked(entry.id)}>Dismiss</Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : activeAddresses.length === 0 ? (
          <div className="p-6">
            <EmptyState
              icon={<Mail01 width={22} height={22} />}
              title="No mailbox address yet"
              description={`Mint an isolated ${domains?.length ? `${domains.map((entry) => `@${entry}`).join(' or ')} ` : ''}address for this workspace (supports +tag aliases and multiple labelled addresses). Closes automatically when archived.`}
              action={domains?.length ? <Button variant="primary" size="compact" leadingIcon={glyph(Plus)} onClick={mintFirst}>Create primary address</Button> : undefined}
            />
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className="p-6">
            <EmptyState
              icon={<SearchSm width={22} height={22} />}
              title={folder === 'sent' ? 'No sent messages' : 'Inbox is empty'}
              description={folder === 'sent'
                ? 'Emails sent by this workspace to allowlisted Contacts appear here.'
                : `Send test mail to ${copyTarget ?? 'this workspace'} (or ${copyTarget ? copyTarget.replace('@', '+otp@') : '+tag aliases'}). Only allowlisted Contacts are accepted.`}
            />
          </div>
        ) : (
          <div className="divide-y divide-border">
            {visibleMessages.map((m) => {
              const addr = addressById.get(m.addressId);
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => void openMsg(m.id)}
                  className="flex w-full flex-col gap-0.5 px-3 py-2.5 text-left transition hover:bg-surface-2/70"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-caption font-semibold text-foreground">
                        {folder === 'sent' ? `To ${m.to}` : (m.fromName || m.from)}
                      </span>
                      {m.tag ? <Badge variant="solid">+{m.tag}</Badge> : null}
                      {selectedAddressId === 'all' && activeAddresses.length > 1 && addr?.label ? (
                        <Pill>{addr.label}</Pill>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground">
                      {m.attachments.length > 0 ? <Paperclip width={11} height={11} /> : null}
                      <span>{formatShortTime(m.receivedAt)}</span>
                    </div>
                  </div>
                  <div className="truncate text-caption font-medium text-foreground">{m.subject}</div>
                  <div className="truncate text-[11px] text-muted-foreground">{m.snippet || '(no preview)'}</div>
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>

      {/* Mint additional labelled address dialog */}
      {newAddressOpen ? (
        <FlowDialog
          id="new-workspace-address"
          onClose={() => setNewAddressOpen(false)}
          title="New workspace address"
          description="Use +tag aliases (like local+otp@domain) on your primary address for most tests. Mint an extra address when a form rejects + characters or needs separate test accounts."
          footer={(
            <>
              <Button variant="ghost" onClick={() => setNewAddressOpen(false)}>Cancel</Button>
              <Button variant="primary" disabled={newAddressBusy} onClick={() => void handleMintAddress(newAddressLabel)}>
                {newAddressBusy ? 'Minting…' : 'Mint address'}
              </Button>
            </>
          )}
        >
          <div className="flex flex-col gap-3">
            {newAddressError ? <FlowError>{newAddressError}</FlowError> : null}
            <Field
              label="Label (optional)"
              value={newAddressLabel}
              onChange={setNewAddressLabel}
              placeholder="member-2"
              hint="Shown in the address switcher and message list (e.g. member-2, qa-admin)."
            />
            {domains && domains.length > 1 ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="mail-new-domain" className="text-caption font-medium text-foreground">Domain</label>
                <select
                  id="mail-new-domain"
                  value={newAddressDomain ?? domains[0]}
                  onChange={(e) => setNewAddressDomain(e.target.value)}
                  className="h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-caption text-foreground"
                >
                  {domains.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
                </select>
              </div>
            ) : null}
          </div>
        </FlowDialog>
      ) : null}

      {/* Send email dialog (strictly allowlisted) */}
      {sendOpen ? (
        <FlowDialog
          id="send-workspace-email"
          onClose={() => setSendOpen(false)}
          title="Send workspace email"
          description="Mail goes only to the team’s and this project’s contacts for sending."
          footer={(
            <>
              <Button variant="ghost" onClick={() => setSendOpen(false)}>Cancel</Button>
              <Button
                variant="primary"
                disabled={sendBusy || sendRecipients.length === 0 || blockedSendRecipients.length > 0 || !sendText.trim()}
                onClick={() => void handleSend()}
              >
                {sendBusy ? 'Sending…' : 'Send email'}
              </Button>
            </>
          )}
        >
          <div className="flex flex-col gap-3">
            {sendError ? <FlowError>{sendError}</FlowError> : null}
            {activeAddresses.length > 1 ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="mail-send-from" className="text-caption font-medium text-foreground">From</label>
                <select
                  id="mail-send-from"
                  value={sendFrom}
                  onChange={(e) => setSendFrom(e.target.value)}
                  className="h-9 w-full rounded-md border border-border bg-background px-2.5 font-mono text-caption text-foreground"
                >
                  {activeAddresses.map((a) => (
                    <option key={a.id} value={a.address}>{a.label ? `${a.label} — ${a.address}` : a.address}</option>
                  ))}
                </select>
              </div>
            ) : null}
            <Field label="To" value={sendTo} onChange={setSendTo} placeholder="qa@example.com" hint="Comma-separated addresses matching Send Contacts." />
            {blockedSendRecipients.length > 0 ? (
              <FlowError>{`Not in Send Contacts: ${blockedSendRecipients.join(', ')}`}</FlowError>
            ) : null}
            <Field label="Subject" value={sendSubject} onChange={setSendSubject} placeholder="Test subject" />
            <div className="flex flex-col gap-1">
              <label htmlFor="mail-send-body" className="text-caption font-medium text-foreground">Body</label>
              <textarea
                id="mail-send-body"
                rows={5}
                value={sendText}
                onChange={(e) => setSendText(e.target.value)}
                placeholder="Write plain-text message…"
                className="w-full rounded-md border border-border bg-background p-2.5 text-caption text-foreground"
              />
            </div>
            <Hint><Eye width={12} height={12} className="mr-1 inline" />Sent messages are logged in this workspace’s Sent folder and purged on archive.</Hint>
          </div>
        </FlowDialog>
      ) : null}
    </div>
  );
}
