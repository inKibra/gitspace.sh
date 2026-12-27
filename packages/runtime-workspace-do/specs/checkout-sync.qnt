// Checkout sync between the cloud and the machines holding a workspace, for any order of edits, versions, late answers,
// failures and restarts. `cloud-machine-sync.qnt` covers three scripted scenarios of one file and one machine.
//
// Models:
//   - account-machine/src/runtime-executor.ts: reconcile, capture's commit, drainPendingInstall, receive, received,
//     stillRefused, follow (failed, changed, succeeded), keepSyncing, syncBothWays, refreshWorkspace
//   - account-machine/src/git-checkpoint.ts: createGitIntermediateCheckpoint (what of `s` it sends),
//     applyGitCacheCheckpoint, ignoredInTheWay, gitCheckpointIncludes, buildAcceptedVersion
//   - account-machine/src/git-waiting-files.ts: hiddenHere, staysOnDisk, droppedSince (FIX_KEPT), holdExposedFiles,
//     settleWaitingFiles (FIX_IGNORE); not a folder that waits whole, what a version has inside one, nor a rule that
//     names the file (`!name`)
//   - runtime-workspace-do/src/cloud-files.ts: publishMachine, finishMachine, reconcileAdvancedRef (its Rule 1)
//
// A copy is one repository of one machine's checkout: the executor keeps its journal, count and retries per repository.
// A file is the set of edits it holds; merging keeps both sides' edits, so conflict markers are not told apart from a
// clean merge. `f` and `g` are tracked files; `s` is an untracked file: the repository's ignore rule `rule` covers it,
// and so may a setting of one computer, `own`.
//
// The cloud answers a publication with a version of its own, also when it holds exactly the files sent. OWN_VERSION says
// what the machine does about such a version: "fetch" it like any other, "build" its commit from what the machine has
// (the executor), or only "record" it as installed. Installing one version over another reads both commits.
//
// Assumed: applying a patch is atomic; a patch is refused whenever its file differs from what it starts from (Git
// accepts some of those); a notice is delivered in the end; a machine has one live attachment per workspace
// (machine-attachment.qnt).
//
// Each FIX switch turns one behaviour on; the executor has them all, `checkout_sync_without_fixes` none. It has
// ANY_CHANGE_ENDS_WAIT off.

module checkout_sync {
  type Files = { f: Set[int], g: Set[int], s: Set[int], rule: bool }
  // `anc`: the versions Git finds in its history. A base-branch update has none of the workspace's. `dropped`: `s` is
  // missing because a rule ignored it when it left, or because the history does not say how it left.
  type Version = { files: Files, anc: Set[int], dropped: bool }
  type Copy = {
    disk: Files,
    hidden: bool,        // `f` holds an edit Git was told to overlook
    kept: Set[int],      // edits in files moved aside
    withheld: bool,      // `s` waits for the person: a version from elsewhere stopped ignoring it
    own: bool,           // a Git setting of this computer hides `s`
    gone: Set[int],      // edits of `s` an install removed from this disk
    committed: int,      // snapshots.committed
    piFrom: int,         // snapshots.pending_install, 0 for none
    piTo: int,
    pend: int,           // snapshots.pending: a candidate the cloud has not confirmed, 0 for none
    installing: bool,    // the cloud answered a publication; its merge is being installed
    asked: int,          // that publication's place in the order of reads
    unapplied: int,      // the version that failed to install, 0 for none
    stamped: bool,       // it was refused by the checkout, as `stamp`
    stamp: Files,
    newest: int,         // FIX_READ_ORDER: the newest version offered, and the read that offered it
    newestOrd: int,
    failPub: bool,
    failSync: bool,
    failures: int,
    incoming: int,
    retry: bool,
    heldEdits: bool,
    dirty: bool,
    notice: bool,
    queued: bool,        // a pass waits for the one running, to install `queuedVer` (0 for none)
    queuedVer: int,
    slow: int,           // the version a late assignments read will answer with, 0 for none
    slowOrd: int,
    tries: int,          // installs tried since something changed
    back: bool,          // an older version replaced a newer one
    unsent: Set[int],    // this copy's edits its person has not undone
    priv: Set[int],      // edits made to `s` while it was ignored or withheld here
    shared: Set[int],    // those the person chose to send
    here: Set[int],      // the versions and snapshots whose commit this checkout's Git has
    lacked: bool         // an install failed for want of the commit it starts from
  }
  type State = {
    vers: int -> Version,
    count: int,
    cur: str -> int,
    orphan: str -> { cand: int, acc: int },   // the ref moved to `acc`, but the cloud's own record did not
    copies: str -> Copy,
    deleted: Set[int],   // edits of `s` that a person or the cloud deleted
    edits: int, reads: int, restarts: int
  }

  const COPIES: Set[str]
  const REPO: str -> str
  const LIMIT: int
  /** Edits, cloud versions, late reads and Sync now, together. */
  const MAX_EDITS: int
  const MAX_RESTARTS: int
  /** A merge the checkout refuses gives its base back, so sending goes on. */
  const FIX_REFUSED_MERGE: bool
  /** The newest version offered is remembered, by the order in which reads and publications started. */
  const FIX_READ_ORDER: bool
  /** A capture that sends a stored snapshot again looks at the files again. */
  const FIX_RESEND: bool
  /** A file a version from elsewhere stops ignoring waits for the person. */
  const FIX_IGNORE: bool
  /** Only a deletion takes a file from anybody: what `rule` ignores leaves the version and no disk, what `own` hides
   * leaves neither. */
  const FIX_KEPT: bool
  /** Any change of the ignore rules in this checkout ends the wait, whatever it is about. */
  const ANY_CHANGE_ENDS_WAIT: bool
  /** `reconcileAdvancedRef`: a ref the cloud did not record is settled before the next publication. */
  const RECONCILE: bool
  /** What becomes of a version holding exactly the files this machine sent: "fetch", "build" or "record". */
  const OWN_VERSION: str

  var st: State

  pure val none: Files = { f: Set(), g: Set(), s: Set(), rule: true }
  pure val newCopy: Copy = {
    disk: none, hidden: false, kept: Set(), withheld: false, own: false, gone: Set(), committed: 1, piFrom: 0, piTo: 0, pend: 0,
    installing: false, asked: 0, unapplied: 0, stamped: false, stamp: none, newest: 1, newestOrd: 0,
    failPub: false, failSync: false, failures: 0, incoming: 0, retry: false, heldEdits: false, dirty: false,
    notice: false, queued: false, queuedVer: 0, slow: 0, slowOrd: 0, tries: 0, back: false, unsent: Set(), priv: Set(), shared: Set(),
    here: Set(1), lacked: false
  }

  pure def files(s: State, v: int): Files = s.vers.get(v).files
  pure def includes(s: State, v: int, older: int): bool = v == older or s.vers.get(v).anc.contains(older)
  pure def withCopy(s: State, c: str, k: Copy): State = { ...s, copies: s.copies.set(c, k) }
  /** A fetch brings a version with its history. */
  pure def fetched(s: State, k: Copy, v: int): Copy = { ...k, here: k.here.union(s.vers.get(v).anc).union(Set(v)) }
  /** Whether the version the cloud made of a snapshot is only that snapshot after the version it was taken against: for
   * the executor, whether the commit built from the two has the version's id. */
  pure def onlyOwn(s: State, k: Copy): bool = and {
    files(s, k.piTo) == files(s, k.piFrom),
    s.vers.get(k.piTo).anc == s.vers.get(k.committed).anc.union(Set(k.committed, k.piFrom)),
  }

  /** What a capture sees: not an overlooked edit, nor `s` while the rule ignores it, nor one never shared that waits or is
   * hidden here. */
  pure def seen(k: Copy, base: Files): Files = {
    f: if (k.hidden) base.f else k.disk.f,
    g: k.disk.g,
    s: if (k.disk.rule or (base.s == Set() and (k.withheld or k.own)) or (k.own and not(FIX_KEPT))) Set() else k.disk.s,
    rule: k.disk.rule
  }
  /** `readGitCheckpointInputStamp`. */
  pure def stampOf(k: Copy, base: Files): Files = seen(k, base)

  pure def merged(base: Set[int], cloud: Set[int], machine: Set[int]): Set[int] =
    cloud.exclude(base.exclude(machine)).union(machine.exclude(base))
  /** As `merged`, for a file that can be deleted: an edit on one side wins over a deletion on the other. */
  pure def mergedOrGone(base: Set[int], cloud: Set[int], machine: Set[int]): Set[int] =
    if (machine == Set() and cloud != base) cloud else if (cloud == Set() and machine != base) machine else merged(base, cloud, machine)
  pure def mergeFiles(base: Files, cloud: Files, machine: Files): Files = {
    f: merged(base.f, cloud.f, machine.f), g: merged(base.g, cloud.g, machine.g), s: mergedOrGone(base.s, cloud.s, machine.s),
    rule: if (machine.rule == base.rule) cloud.rule else machine.rule
  }

  /** Whether what a version made after `before`, from a snapshot whose rule ignored `s` or not, lacks was dropped. */
  pure def dropped(before: Version, now: Files, snapshotRule: bool): bool =
    now.s == Set() and if (before.files.s == Set()) before.dropped else now.rule or snapshotRule

  /** `applyGitCacheCheckpoint` from one version's files to another's. */
  pure def apply(k: Copy, from: Files, target: Version): { ok: bool, copy: Copy } = {
    val onto = target.files
    val ignored = k.disk.rule or k.withheld or k.own
    // The version no longer has the file, and its own rule says why, or that of the version that dropped it.
    val stays = FIX_KEPT and from.s != Set() and onto.s == Set() and k.disk.s != Set() and (onto.rule or target.dropped)
    val waits = stays and not(onto.rule) and not(k.own)
    val aside = from.s == Set() and onto.s != Set() and k.disk.s != Set() and k.disk.s != onto.s and ignored
    val refused = or {
      from.f != onto.f and k.disk.f != from.f,
      from.g != onto.g and k.disk.g != from.g,
      from.s != onto.s and k.disk.s != from.s and not(from.s == Set() and ignored) and not(stays),
      from.rule != onto.rule and k.disk.rule != from.rule,
    }
    val already = and {
      from.f == onto.f or k.disk.f == onto.f, from.g == onto.g or k.disk.g == onto.g,
      from.s == onto.s or k.disk.s == onto.s or stays, from.rule == onto.rule or k.disk.rule == onto.rule,
    }
    val exposed = FIX_IGNORE and from.rule and not(onto.rule) and onto.s == Set() and k.disk.s != Set() and not(k.own)
    val s = if (from.s == onto.s or stays) k.disk.s else onto.s
    // Ignored again, a file needs no wait.
    if (already) { ok: true, copy: { ...k, withheld: (k.withheld or waits) and not(k.disk.rule) } }
    else if (refused) { ok: false, copy: k }
    else { ok: true, copy: { ...k,
      disk: {
        f: if (from.f == onto.f) k.disk.f else onto.f, g: if (from.g == onto.g) k.disk.g else onto.g,
        s: s, rule: if (from.rule == onto.rule) k.disk.rule else onto.rule
      },
      kept: if (aside) k.kept.union(k.disk.s) else k.kept,
      gone: if (s == Set()) k.gone.union(k.disk.s) else k.gone,
      withheld: exposed or waits or (k.withheld and onto.s == Set() and not(if (from.rule == onto.rule) k.disk.rule else onto.rule))
    } }
  }

  /** The commit of what a publication was merged into, once it is here or needs no fetch; `down`: nothing is downloaded. */
  pure def obtained(s: State, k: Copy, down: bool): { ok: bool, copy: Copy } =
    if (OWN_VERSION == "record" and onlyOwn(s, k)) { ok: true, copy: k }
    else if (OWN_VERSION == "build" and onlyOwn(s, k) and k.here.contains(k.committed)) { ok: true, copy: { ...k, here: k.here.union(Set(k.piTo)) } }
    else if (down) { ok: false, copy: k }
    else { ok: true, copy: fetched(s, k, k.piTo) }

  pure def received(k: Copy): Copy = { ...k, unapplied: 0, stamped: false, failSync: false }
  pure def recordSync(k: Copy, v: int, refusedAs: Files, refused: bool): Copy =
    { ...k, unapplied: v, stamped: refused, stamp: refusedAs, failSync: true }
  /** `follow`'s `failed`. */
  pure def failed(k: Copy): Copy =
    { ...k, failures: k.failures + 1, retry: k.failures + 1 < LIMIT, heldEdits: if (k.failures + 1 < LIMIT) k.heldEdits else false }
  /** The end of a pass that worked; one that left the copy behind keeps its retries. */
  pure def succeeded(k: Copy): Copy =
    if (k.failSync) k
    else { ...k, failures: 0, incoming: 0, retry: false, heldEdits: false, dirty: k.dirty or k.heldEdits }

  /** `take`: installs a version over the committed one. */
  pure def take(s: State, k0: Copy, v: int, down: bool): Copy =
    if (down) failed(recordSync({ ...k0, tries: k0.tries + 1 }, v, none, false))
    else {
      val k = fetched(s, k0, v)
      if (not(k.here.contains(k.committed))) failed(recordSync({ ...k, tries: k.tries + 1, lacked: true }, v, stampOf(k, files(s, k.committed)), true))
      else if (includes(s, k.committed, v)) succeeded(received(k))
      else {
        val done = apply(k, files(s, k.committed), s.vers.get(v))
        if (done.ok) succeeded(received({ ...done.copy, committed: v, tries: k.tries + 1, back: k.back or v < k.committed }))
        else failed(recordSync({ ...k, tries: k.tries + 1 }, v, stampOf(k, files(s, k.committed)), true))
      }
    }

  /** The capture and what follows it. `fault`: "none", "down" (nothing is downloaded), "refused" (the publication does
   * not arrive), "lost" (the cloud's ref moves, but the cloud stops before recording it). */
  pure def send(s: State, c: str, k0: Copy, version: int, fault: str): State = {
    val repo = REPO.get(c)
    val base = files(s, k0.committed)
    val now = seen(k0, base)
    val fresh = k0.pend == 0
    val cand = if (fresh) s.count + 1 else k0.pend
    val k = if (fresh and now == base) k0 else { ...k0, here: k0.here.union(Set(cand)) }
    if (fresh and now == base) {
      val clean = { ...k, failPub: false }
      withCopy(s, c, if (version == 0) succeeded(clean) else take(s, clean, version, fault == "down"))
    } else {
      val vers1 = if (fresh) s.vers.put(cand, { files: now, anc: Set(), dropped: false }) else s.vers
      val s1 = { ...s, vers: vers1, count: if (fresh) s.count + 1 else s.count }
      val orphan = s.orphan.get(repo)
      val mine = orphan.acc != 0 and orphan.cand == cand
      val waiting = withCopy(s1, c, failed({ ...k, pend: cand, failPub: true }))
      if (fault == "refused" or (orphan.acc != 0 and not(mine) and not(RECONCILE))) waiting
      else {
        val onto = if (orphan.acc != 0) orphan.acc else s.cur.get(repo)
        val acc = if (mine) orphan.acc else s1.count + 1
        val both = mergeFiles(base, vers1.get(onto).files, vers1.get(cand).files)
        val vers2 = if (mine) vers1 else vers1.put(acc, {
          files: both, anc: vers1.get(onto).anc.union(Set(onto, cand)), dropped: dropped(vers1.get(onto), both, vers1.get(cand).files.rule)
        })
        val rest = k.heldEdits or (FIX_RESEND and not(fresh))
        val s2 = { ...s1, vers: vers2, count: if (mine) s1.count else s1.count + 1 }
        if (fault == "lost" and not(mine)) withCopy({ ...s2,
          orphan: s.orphan.set(repo, { cand: cand, acc: acc }),
          cur: s.cur.set(repo, onto)
        }, c, failed({ ...k, pend: cand, failPub: true }))
        else {
          val told = COPIES.mapBy(other => {
            val o = s.copies.get(other)
            if (other != c and REPO.get(other) == repo) { ...o, notice: true } else o
          })
          withCopy({ ...s2, reads: s.reads + 1, cur: s.cur.set(repo, acc), orphan: s.orphan.set(repo, { cand: 0, acc: 0 }), copies: told }, c,
            { ...k, pend: 0, piFrom: cand, piTo: acc, installing: true, asked: s.reads + 1, failPub: false, heldEdits: rest,
              failures: if (FIX_REFUSED_MERGE) 0 else k.failures })
        }
      }
    }
  }

  /** `reconcile`: an interrupted merge first, then what changed here, then `version` (0 for none). */
  pure def reconcile(s: State, c: str, k0: Copy, version: int, fault: str): State =
    if (k0.piTo == 0) send(s, c, k0, version, fault)
    else {
      val got = obtained(s, k0, fault == "down")
      val k = { ...got.copy, tries: k0.tries + 1 }
      val done = apply(k, files(s, k.piFrom), s.vers.get(k.piTo))
      if (not(got.ok)) withCopy(s, c, failed(recordSync(k, k.piTo, none, false)))
      else if (done.ok) send(s, c, received({ ...done.copy, committed: k.piTo, piFrom: 0, piTo: 0 }), version, fault)
      else {
        val refused = recordSync(k, k.piTo, stampOf(k, files(s, k.piFrom)), true)
        if (FIX_REFUSED_MERGE) send(s, c, { ...refused, committed: k.piFrom, piFrom: 0, piTo: 0, newest: if (k.newest == 0) k.piTo else k.newest }, if (version == 0) k.piTo else version, fault)
        else withCopy(s, c, failed(refused))
      }
    }

  /** The install of what a publication was merged into. */
  pure def finishInstall(s: State, c: str, fault: str): State = {
    val got = obtained(s, s.copies.get(c), fault == "down")
    val k = { ...got.copy, installing: false, tries: got.copy.tries + 1 }
    val done = apply(k, files(s, k.piFrom), s.vers.get(k.piTo))
    if (got.ok and done.ok) {
      val held = received({ ...done.copy, committed: k.piTo, piFrom: 0, piTo: 0 })
      // Every version offered by a read that started before the publication is part of what it was merged into.
      val known = if (FIX_READ_ORDER and held.newestOrd < held.asked) { ...held, newest: k.piTo, newestOrd: held.asked } else held
      withCopy(s, c, succeeded(known))
    } else {
      val refused = recordSync(k, k.piTo, stampOf(k, files(s, k.piFrom)), got.ok)
      val back = if (FIX_REFUSED_MERGE) { ...refused, committed: k.piFrom, piFrom: 0, piTo: 0 } else refused
      val known = if (FIX_READ_ORDER and back.newestOrd < back.asked) { ...back, newest: k.piTo, newestOrd: back.asked } else back
      withCopy(s, c, failed(known))
    }
  }

  /** The version an attempt with no offer installs. */
  pure def wanted(k: Copy): int = if (FIX_READ_ORDER) (if (k.newest == k.committed) 0 else k.newest) else k.unapplied

  /** `keepSyncing` with what an assignments read answered. */
  pure def offered(s: State, c: str, k0: Copy, v: int, ord: int, fault: str): State = {
    val late = FIX_READ_ORDER and ord < k0.newestOrd
    val k1 = if (FIX_READ_ORDER and not(late)) { ...k0, newest: v, newestOrd: ord } else k0
    val target = if (FIX_READ_ORDER) k1.newest else v
    val newer = target != k1.committed and target != 0
    val k2 = if (newer and target != k1.incoming) { ...k1, incoming: target, failures: 0 } else k1
    val k = if (not(newer) and target != 0 and k2.piTo == 0) received(k2) else k2
    val asked = if (k.piTo != 0) k.piTo else if (newer) target else 0
    val base = files(s, if (k.piTo != 0) k.piFrom else k.committed)
    val refused = asked != 0 and k.unapplied == asked and k.stamped and k.stamp == stampOf(k, base)
    if (refused and k.piTo != 0 and not(k.installing)) withCopy(s, c, k)
    else {
      val version =
        if (refused or not(newer)) 0
        else if (k.unapplied != 0 and includes(s, k.unapplied, target)) k.unapplied
        else target
      if (k.installing) withCopy(s, c, { ...k, queued: true, queuedVer: version })
      else reconcile(s, c, k, version, fault)
    }
  }

  // ---- What happens -------------------------------------------------------------------------------------------------

  action init = st' = {
    vers: Map(1 -> { files: none, anc: Set(), dropped: false }), count: 1,
    cur: COPIES.map(c => REPO.get(c)).mapBy(_ => 1),
    orphan: COPIES.map(c => REPO.get(c)).mapBy(_ => { cand: 0, acc: 0 }),
    copies: COPIES.mapBy(_ => newCopy), deleted: Set(), edits: 0, reads: 0, restarts: 0
  }

  pure def edited(s: State, c: str, k: Copy): State =
    withCopy({ ...s, edits: s.edits + 1 }, c, { ...k, dirty: true, tries: 0, unsent: k.unsent.union(Set(s.edits + 1)) })

  action editTracked(c: str): bool = all {
    st.edits < MAX_EDITS,
    nondet onF = Set(true, false).oneOf()
    val k = st.copies.get(c)
    val e = Set(st.edits + 1)
    st' = edited(st, c, if (onF) { ...k, disk: { ...k.disk, f: k.disk.f.union(e) } } else { ...k, disk: { ...k.disk, g: k.disk.g.union(e) } })
  }
  /** An edit Git was told to overlook (`update-index --assume-unchanged`). */
  action editOverlooked(c: str): bool = all {
    st.edits < MAX_EDITS, not(st.copies.get(c).hidden),
    st.copies.get(c).disk.f == files(st, st.copies.get(c).committed).f,
    val k = st.copies.get(c)
    st' = edited(st, c, { ...k, hidden: true, disk: { ...k.disk, f: k.disk.f.union(Set(st.edits + 1)) } })
  }
  /** An edit of `s`, private while the file is ignored or waits, unless the cloud has had the file already. */
  action editIgnored(c: str): bool = all {
    st.edits < MAX_EDITS,
    val k = st.copies.get(c)
    val e = Set(st.edits + 1)
    // Shared by the version held, or by a snapshot on its way.
    val shared = Set(k.committed, k.piFrom, k.pend).exists(v => v != 0 and files(st, v).s != Set())
    val known = shared or st.vers.keys().exists(v => files(st, v).s.intersect(k.disk.s) != Set())
    val private = not(known) and (k.disk.rule or k.withheld or k.own)
    st' = edited(st, c, { ...k, disk: { ...k.disk, s: k.disk.s.union(e) }, priv: if (private) k.priv.union(e) else k.priv })
  }
  /** The person deletes `s`, whether it is shared or not. */
  action deleteHere(c: str): bool = all {
    st.edits < MAX_EDITS, st.copies.get(c).disk.s != Set(),
    val k = st.copies.get(c)
    val base = files(st, if (k.piTo != 0) k.piFrom else k.committed)
    st' = withCopy({ ...st, edits: st.edits + 1, deleted: st.deleted.union(k.disk.s).union(base.s) }, c,
      { ...k, dirty: true, tries: 0, withheld: false, disk: { ...k.disk, s: Set() } })
  }
  /** A setting of this computer (`info/exclude`, `core.excludesFile`) starts or stops hiding `s`; stopping sends it. */
  action ownSetting(c: str): bool = all {
    st.edits < MAX_EDITS,
    val k = st.copies.get(c)
    st' = withCopy({ ...st, edits: st.edits + 1 }, c, { ...k, dirty: true, tries: 0, own: not(k.own), withheld: false, shared: if (k.own or k.withheld) k.shared.union(k.priv) else k.shared })
  }
  /** An edit made on this machine stops ignoring the file: that sends it. */
  action dropRuleHere(c: str): bool = all {
    st.edits < MAX_EDITS, st.copies.get(c).disk.rule,
    val k = st.copies.get(c)
    st' = withCopy({ ...st, edits: st.edits + 1 }, c, { ...k, dirty: true, tries: 0, disk: { ...k.disk, rule: false }, shared: k.shared.union(k.priv) })
  }
  /** One that ignores it again ends the wait. */
  action ignoreAgainHere(c: str): bool = all {
    st.edits < MAX_EDITS, not(st.copies.get(c).disk.rule),
    val k = st.copies.get(c)
    st' = withCopy({ ...st, edits: st.edits + 1 }, c, { ...k, dirty: true, tries: 0, disk: { ...k.disk, rule: true }, withheld: false })
  }
  /** The ignore rules change here in a way that has nothing to do with the file: an edit, a `git pull`, a checkout. */
  action otherRuleHere(c: str): bool = all {
    st.copies.get(c).withheld,
    val k = st.copies.get(c)
    st' = withCopy(st, c, { ...k, dirty: true, tries: 0, withheld: not(ANY_CHANGE_ENDS_WAIT) })
  }
  /** The person sends a file that waits, naming it (`git add -f`). */
  action sendWithheld(c: str): bool = all {
    st.copies.get(c).withheld,
    val k = st.copies.get(c)
    st' = withCopy(st, c, { ...k, dirty: true, tries: 0, withheld: false, shared: k.shared.union(k.priv) })
  }
  /** The person takes back their own edits of one tracked file that this copy has not sent. */
  action undo(c: str): bool = all {
    not(st.copies.get(c).installing),
    nondet onF = Set(true, false).oneOf()
    val k = st.copies.get(c)
    val base = files(st, if (k.piTo != 0) k.piFrom else k.committed)
    val gone = if (onF) k.disk.f.exclude(base.f) else k.disk.g.exclude(base.g)
    all {
      gone != Set(), gone.subseteq(k.unsent),
      st' = withCopy(st, c, { ...k, dirty: true, tries: 0, unsent: k.unsent.exclude(gone), hidden: if (onF) false else k.hidden,
        disk: if (onF) { ...k.disk, f: base.f } else { ...k.disk, g: base.g } })
    }
  }

  /** A version from elsewhere: a cloud tool's write or deletion (`gone`), or (`base`) an update of the base branch, whose
   * commit has none of the workspace's snapshots in its history. */
  action cloudWrite: bool = all {
    st.edits < MAX_EDITS,
    nondet repo = COPIES.map(c => REPO.get(c)).oneOf()
    nondet what = Set("f", "g", "s", "gone", "rule", "base").oneOf()
    val on = st.cur.get(repo)
    val was = files(st, on)
    val e = Set(st.edits + 1)
    val number = st.count + 1
    val now =
      if (what == "f") { ...was, f: was.f.union(e) } else if (what == "s") { ...was, s: was.s.union(e) } else if (what == "gone") { ...was, s: Set() }
      else if (what == "rule") { ...was, rule: not(was.rule) } else { ...was, g: was.g.union(e) }
    all {
      st.orphan.get(repo).acc == 0,
      now != was,
      st' = { ...st, edits: st.edits + 1, count: number, cur: st.cur.set(repo, number), deleted: if (what == "gone") st.deleted.union(was.s) else st.deleted,
        vers: st.vers.put(number, if (what == "base") { files: now, anc: Set(), dropped: now.s == Set() }
          else { files: now, anc: st.vers.get(on).anc.union(Set(on)), dropped: dropped(st.vers.get(on), now, false) }),
        copies: COPIES.mapBy(c => if (REPO.get(c) == repo) { ...st.copies.get(c), notice: true, tries: 0 } else st.copies.get(c)) }
    }
  }

  action readNotice(c: str, fault: str): bool = all {
    st.copies.get(c).notice, not(st.copies.get(c).queued),
    val s = { ...st, reads: st.reads + 1 }
    st' = offered(s, c, { ...st.copies.get(c), notice: false, tries: 0 }, st.cur.get(REPO.get(c)), s.reads, fault)
  }
  /** A read of all the machine's assignments, answered later. */
  action startRead(c: str): bool = all {
    st.copies.get(c).slow == 0, st.edits < MAX_EDITS,
    st' = withCopy({ ...st, edits: st.edits + 1, reads: st.reads + 1 }, c, { ...st.copies.get(c), slow: st.cur.get(REPO.get(c)), slowOrd: st.reads + 1, tries: 0 })
  }
  action answerRead(c: str, fault: str): bool = all {
    st.copies.get(c).slow != 0, not(st.copies.get(c).queued),
    val k = st.copies.get(c)
    st' = offered(st, c, { ...k, slow: 0, slowOrd: 0, tries: 0 }, k.slow, k.slowOrd, fault)
  }
  action watcher(c: str, fault: str): bool = all {
    st.copies.get(c).dirty, not(st.copies.get(c).installing),
    val k = { ...st.copies.get(c), dirty: false }
    if (k.retry and (k.failPub or not(k.failSync) or k.piTo != 0)) st' = withCopy(st, c, { ...k, heldEdits: true })
    else st' = reconcile(st, c, { ...k, failures: 0, incoming: 0, heldEdits: k.pend != 0 }, wanted(k), fault)
  }
  action retryNow(c: str, fault: str): bool = all {
    st.copies.get(c).retry, not(st.copies.get(c).installing),
    val k = { ...st.copies.get(c), retry: false }
    st' = reconcile(st, c, k, wanted(k), fault)
  }
  action syncNow(c: str, fault: str): bool = all {
    st.copies.get(c).failSync or st.copies.get(c).failPub, not(st.copies.get(c).installing), st.edits < MAX_EDITS,
    val s = { ...st, edits: st.edits + 1, reads: st.reads + 1 }
    st' = offered(s, c, { ...st.copies.get(c), failures: 0, stamped: false, tries: 0 }, st.cur.get(REPO.get(c)), s.reads, fault)
  }
  action runQueued(c: str, fault: str): bool = all {
    st.copies.get(c).queued, not(st.copies.get(c).installing),
    val k = { ...st.copies.get(c), queued: false, queuedVer: 0 }
    st' = reconcile(st, c, k, if (st.copies.get(c).queuedVer == 0) 0 else if (FIX_READ_ORDER) wanted(k) else st.copies.get(c).queuedVer, fault)
  }
  action install(c: str, fault: str): bool = all {
    st.copies.get(c).installing,
    st' = finishInstall(st, c, fault)
  }
  /** The process stops: before or (`applied`) after a merge's files are written, and before the journal says so. */
  action restart(c: str): bool = all {
    st.restarts < MAX_RESTARTS,
    nondet applied = Set(true, false).oneOf()
    val k = if (st.copies.get(c).installing and applied) obtained(st, st.copies.get(c), false).copy else st.copies.get(c)
    val done = if (k.installing and applied) apply(k, files(st, k.piFrom), st.vers.get(k.piTo)).copy else k
    st' = withCopy({ ...st, restarts: st.restarts + 1 }, c, { ...done,
      installing: false, unapplied: 0, stamped: false, newest: 0, newestOrd: 0, slow: 0, slowOrd: 0, retry: false, queued: false, queuedVer: 0,
      heldEdits: false, failPub: k.failPub and not(k.failSync), dirty: false, notice: true, tries: 0 })
  }

  action work(c: str, fault: str): bool = any {
    readNotice(c, fault), answerRead(c, fault), watcher(c, fault), retryNow(c, fault), syncNow(c, fault), runQueued(c, fault), install(c, fault),
  }

  action step = {
    nondet c = COPIES.oneOf()
    nondet fault = Set("none", "down", "refused", "lost").oneOf()
    any {
      editTracked(c), editOverlooked(c), editIgnored(c), deleteHere(c), ownSetting(c), dropRuleHere(c), ignoreAgainHere(c), otherRuleHere(c), sendWithheld(c), undo(c), cloudWrite, startRead(c),
      restart(c),
      work(c, "none"),
      work(c, fault),
    }
  }

  // ---- What must hold -----------------------------------------------------------------------------------------------

  /** Nothing is left to happen by itself. */
  def quiet(c: str): bool = {
    val k = st.copies.get(c)
    not(k.dirty or k.notice or k.installing or k.retry or k.heldEdits or k.queued or k.slow != 0)
  }
  def shown(c: str): bool = st.copies.get(c).failSync or st.copies.get(c).failPub
  def cloudFiles(c: str): Files = files(st, st.cur.get(REPO.get(c)))

  /** What a copy has is what a version has; one the rule ignores stays in the version until the next capture. */
  pure def agrees(mine: Files, version: Files): bool = mine == { ...version, s: if (version.rule) mine.s else version.s }

  /** Every edit nobody has undone or deleted is on its person's disk, kept beside it, or in the cloud. */
  val noEditLost = COPIES.forall(c => {
    val k = st.copies.get(c)
    val cloud = cloudFiles(c)
    k.unsent.exclude(st.deleted).subseteq(Set(k.disk.f, k.disk.g, k.disk.s, k.kept, cloud.f, cloud.g, cloud.s).flatten())
  })
  /** An install removes a file from a disk only when a step deleted it. */
  val diskKeeps = COPIES.forall(c => st.copies.get(c).gone.subseteq(st.deleted))
  /** A capture takes a file out of the version only when it is gone from this disk or the repository's rule ignores it. */
  val versionKeeps = COPIES.forall(c => {
    val k = st.copies.get(c)
    val base = files(st, k.committed)
    base.s != Set() and k.disk.s != Set() and not(k.disk.rule) implies seen(k, base).s != Set()
  })
  /** A copy that is behind, with nothing about to fix it, says so. */
  val behindIsShown = COPIES.forall(c =>
    quiet(c) and files(st, st.copies.get(c).committed) != cloudFiles(c) implies shown(c))
  /** Both sides are equal once nothing is left to happen and nothing is shown. */
  val equalWhenQuiet = COPIES.forall(c =>
    quiet(c) and not(shown(c)) implies agrees(seen(st.copies.get(c), cloudFiles(c)), cloudFiles(c)))
  /** Edits wait only while sending fails, never because a version is refused. */
  val sendingNotBlocked = COPIES.forall(c => {
    val k = st.copies.get(c)
    val base = files(st, k.committed)
    quiet(c) and not(k.failPub) and k.piTo == 0 implies agrees(seen(k, base), base)
  }) and COPIES.forall(c => quiet(c) implies not(st.copies.get(c).piTo != 0 and st.copies.get(c).stamped))
  /** One event starts at most one round of `LIMIT` tries; an edit can overlap one other event, and a round can begin with
   * an interrupted merge and the merge of a publication. */
  val retriesEnd = COPIES.forall(c => st.copies.get(c).tries <= 2 * LIMIT + 3)
  /** Nothing ignored on a machine reaches the cloud, in a version or in a snapshot sent to it, unless its person sent it. */
  val ignoredStays = COPIES.forall(c => {
    val k = st.copies.get(c)
    st.vers.keys().forall(v => files(st, v).s.intersect(k.priv.exclude(k.shared)) == Set())
  })
  /** A copy never goes back to an older version. Versions are numbered in the order the cloud made them. */
  val neverBack = COPIES.forall(c => not(st.copies.get(c).back))
  /** No version is held back because the checkout lacks the commit it is installed over. */
  val baseIsHere = COPIES.forall(c => not(st.copies.get(c).lacked))
  // States the runs must reach, or the properties above say little: each is violated by some run.
  val never_keptAside = COPIES.forall(c => st.copies.get(c).kept == Set())
  val never_withheld = COPIES.forall(c => not(st.copies.get(c).withheld))
  val never_stopped = COPIES.forall(c => st.copies.get(c).failures < LIMIT)
  val never_orphaned = COPIES.forall(c => st.orphan.get(REPO.get(c)).acc == 0)
  val never_refusedMerge = COPIES.forall(c => { val k = st.copies.get(c) not(k.stamped and k.committed != k.unapplied and st.vers.get(k.unapplied).anc.contains(k.committed)) })
  val never_settled = COPIES.forall(c => { val k = st.copies.get(c) not(quiet(c) and not(shown(c)) and k.unsent != Set() and st.vers.get(k.committed).anc.size() > 5) })
  /** `s` was shared and is only on this disk now. */
  val never_leftHere = COPIES.forall(c => { val k = st.copies.get(c) not(files(st, k.committed).s == Set() and st.vers.keys().exists(v => v <= k.committed and st.vers.get(k.committed).anc.contains(v) and files(st, v).s.intersect(k.disk.s) != Set())) })
  val never_hiddenShared = COPIES.forall(c => { val k = st.copies.get(c) not(k.own and k.disk.s != Set() and files(st, k.committed).s == k.disk.s) })
  /** A base-branch update is in, over a version that held only what this machine sent. */
  val never_baseOverOwn = COPIES.forall(c => {
    val k = st.copies.get(c)
    not(k.committed > 1 and st.vers.get(k.committed).anc == Set() and k.here.exists(v => v < k.committed and st.vers.get(v).anc.size() == 2))
  })
  val all_safe = noEditLost and diskKeeps and versionKeeps and behindIsShown and equalWhenQuiet and sendingNotBlocked and retriesEnd and ignoredStays and neverBack and baseIsHere
}

/** Every switch off. */
module checkout_sync_without_fixes {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = false, FIX_READ_ORDER = false, FIX_RESEND = false, FIX_IGNORE = false, FIX_KEPT = false, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = false, OWN_VERSION = "build").*
}
/** Each fix alone left out. */
module checkout_sync_without_refused_merge {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = false, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
module checkout_sync_without_read_order {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = false, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
module checkout_sync_without_resend {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = false, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
module checkout_sync_without_ignore {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = false, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
module checkout_sync_without_kept {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = false, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
module checkout_sync_any_change_ends_wait {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = true, RECONCILE = true, OWN_VERSION = "build").*
}
/** Every fix, one copy. */
module checkout_sync_fixed {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
/** Every version is fetched, one holding only what this machine sent too. */
module checkout_sync_fetching_own {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "fetch").*
}
/** Such a version only recorded: a base-branch update, which has none of the workspace's versions in its history, cannot
 * be installed over it (`baseIsHere`). */
module checkout_sync_recording_own {
  import checkout_sync(COPIES = Set("a"), REPO = Map("a" -> "shop"), LIMIT = 3, MAX_EDITS = 6, MAX_RESTARTS = 1,
    FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "record").*
}
/** Every fix; two machines hold the first repository, and one of them a second. */
module checkout_sync_fixed_two_machines {
  import checkout_sync(COPIES = Set("a", "b", "b2"), REPO = Map("a" -> "shop", "b" -> "shop", "b2" -> "bakery"), LIMIT = 3, MAX_EDITS = 8,
    MAX_RESTARTS = 2, FIX_REFUSED_MERGE = true, FIX_READ_ORDER = true, FIX_RESEND = true, FIX_IGNORE = true, FIX_KEPT = true, ANY_CHANGE_ENDS_WAIT = false, RECONCILE = true, OWN_VERSION = "build").*
}
