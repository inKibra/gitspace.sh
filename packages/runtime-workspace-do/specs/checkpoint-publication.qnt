// Formal Quint model of GitSpace's two-store checkpoint publication protocol across:
//   - runtime-workspace-do/src/cloud-files.ts (CloudFileStore: execute/finish, commitMachine/finishMachine, changeBranch)
//   - runtime-workspace-do/src/artifacts-snapshot.ts (publishSnapshotPack CAS check, lines 185-186)
//   - account-worker/src/space-authority.ts (base-branch split-brain self-heal, lines 669-686)
//
// Models the real Dec 12, 2026 production incident (labs-brad-ccl-dupaco):
//   1. Both DO SQLite (`doRef`) and Artifacts (`artifactsRef`) start at commit 1 (51bd3230).
//   2. A publication advances `artifactsRef` via git-receive-pack CAS (1 -> 2, i.e. ddf2e712).
//   3. Before `storage.transactionSync()` updates `doRef`, the DO throws ("holds a transaction",
//      DO reset, or stall-kill). `doRef` stays at 1 while `artifactsRef` is at 2.
//   4. A subsequent machine commit (or cloud edit / changeBranch) arrives with a NEW commit id
//      (3, i.e. 52fe7159) planned from `doRef` (1).
//   5. In production (`_buggy`), `publishMachine` / `execute` neither drains earlier pending rows
//      nor reconciles an orphaned DO-authored commit on `artifactsRef`. `publishSnapshotPack`
//      rejects `old (2) != previous (1)` and `old (2) != commit (3)` forever -> permanent wedge.
//
// In `_fixed`, two surgical rules eliminate the wedge while preserving strict safety:
//   Rule 1 (Drain pending first): Before planning any new cloud write, machine publication, or
//     branch change inside `CloudFileStore.serialize()`, drain existing `runtime_cloud_files` and
//     `runtime_machine_publications` rows where `pending IS NOT NULL`. Replaying the exact planned
//     commit hits `old == commit` idempotency and advances `doRef` cleanly.
//   Rule 2 (Orphan-ref adoption): If `artifactsRef != doRef` even with no pending row (e.g.
//     `changeBranch` crashed post-CAS, or pending was lost), inspect `artifactsRef`. If it is a
//     GitSpace-authored checkpoint commit whose parent chain reaches `doRef`, adopt it into
//     `doRef` (preserving its edits for 3-way merge) and re-plan. If it is foreign/disjoint,
//     refuse loudly and never clobber it.

module checkpoint_publication_common {
  type Commit = {
    id: int,
    parent: int,
    owner: str,        // "do" | "foreign"
    edits: Set[str],   // cumulative set of edits preserved in this snapshot
  }

  type PendingOp = {
    opId: int,
    kind: str,         // "cloud" | "machine" | "branch"
    prev: int,         // doRef when planned
    target: int,       // deterministic commit id pushed to Artifacts
    edit: str,         // edit token carried by this op
  }

  pure val NONE_OP: PendingOp = { opId: 0, kind: "none", prev: 0, target: 0, edit: "" }

  // Bounded 4-hop parent walk from `tip` back to `ancestor`, requiring every hop to be DO-owned.
  // Models verifying `committer.email == 'checkpoint@gitspace.invalid'` and `parents[0]` chain.
  pure def isDoDescendant(commits: int -> Commit, tip: int, ancestor: int): bool =
    if (tip == ancestor) true
    else if (not(tip.in(commits.keys()))) false
    else {
      val c1 = commits.get(tip)
      if (c1.owner != "do") false
      else if (c1.parent == ancestor) true
      else if (not(c1.parent.in(commits.keys()))) false
      else {
        val c2 = commits.get(c1.parent)
        if (c2.owner != "do") false
        else if (c2.parent == ancestor) true
        else if (not(c2.parent.in(commits.keys()))) false
        else {
          val c3 = commits.get(c2.parent)
          c3.owner == "do" and c3.parent == ancestor
        }
      }
    }
}

// ============================================================================
// 1. BUGGY MODEL (exact current production cloud-files.ts + artifacts-snapshot.ts)
// ============================================================================
module checkpoint_publication_buggy {
  import checkpoint_publication_common.*

  var doRef: int                     // runtime_code_snapshot.worktreeCommit
  var artifactsRef: int              // RepoCell refs/gitspace/spaces/<id>/checkpoints
  var commits: int -> Commit         // Artifacts object store (append-only)
  var nextCommitId: int
  var nextOpId: int

  // Durable pending rows (each keyed by its own attemptId/pubId in SQLite)
  var pendingCloud: Set[PendingOp]
  var pendingMachine: Set[PendingOp]

  // Active in-flight operation between Step 1 (Artifacts CAS) and Step 2 (DO transactionSync)
  var inFlight: PendingOp
  var inFlightCasDone: bool          // true once Artifacts git-receive-pack succeeded

  // Observable failure / wedge tracking
  var rejectedAsConflict: bool       // publishSnapshotPack threw "Snapshot conflict: checkpoint ref has advanced"
  var landedDoEdits: Set[str]        // edits from DO commits that actually moved artifactsRef
  var foreignInjected: bool

  action init = all {
    doRef' = 1,
    artifactsRef' = 1,
    commits' = Map(1 -> { id: 1, parent: 0, owner: "do", edits: Set("base") }),
    nextCommitId' = 2,
    nextOpId' = 1,
    pendingCloud' = Set(),
    pendingMachine' = Set(),
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    rejectedAsConflict' = false,
    landedDoEdits' = Set("base"),
    foreignInjected' = false,
  }

  // Start a new cloud write, machine publish, or branch change WITHOUT draining older pending rows.
  // Mirrors CloudFileStore.run / publishMachine / changeBranch planning directly against `doRef`.
  action startNewOp = all {
    inFlight.opId == 0,
    nextCommitId <= 5,
    nondet kind = Set("cloud", "machine", "branch").oneOf()
    nondet edit = Set("e1", "e2", "e3").oneOf()
    val prev = doRef
    val target = nextCommitId
    val baseEdits = commits.get(prev).edits
    val op: PendingOp = { opId: nextOpId, kind: kind, prev: prev, target: target, edit: edit }
    all {
      commits' = commits.put(target, { id: target, parent: prev, owner: "do", edits: baseEdits.union(Set(edit)) }),
      nextCommitId' = nextCommitId + 1,
      nextOpId' = nextOpId + 1,
      // cloud & machine persist pending BEFORE pushing; changeBranch has no pending row.
      pendingCloud' = if (kind == "cloud") pendingCloud.union(Set(op)) else pendingCloud,
      pendingMachine' = if (kind == "machine") pendingMachine.union(Set(op)) else pendingMachine,
      inFlight' = op,
      inFlightCasDone' = false,
      doRef' = doRef,
      artifactsRef' = artifactsRef,
      rejectedAsConflict' = rejectedAsConflict,
      landedDoEdits' = landedDoEdits,
      foreignInjected' = foreignInjected,
    }
  }

  // Step 1: Artifacts publishSnapshotPack CAS check (artifacts-snapshot.ts:185-186).
  // Succeeds if old == target (idempotent replay) or old == prev; otherwise rejects permanently!
  action artifactsCasStep = all {
    inFlight.opId != 0,
    not(inFlightCasDone),
    val old = artifactsRef
    if (old == inFlight.target or old == inFlight.prev) all {
      artifactsRef' = inFlight.target,
      inFlightCasDone' = true,
      landedDoEdits' = landedDoEdits.union(Set(inFlight.edit)),
      doRef' = doRef,
      commits' = commits,
      nextCommitId' = nextCommitId,
      nextOpId' = nextOpId,
      pendingCloud' = pendingCloud,
      pendingMachine' = pendingMachine,
      inFlight' = inFlight,
      rejectedAsConflict' = rejectedAsConflict,
      foreignInjected' = foreignInjected,
    } else all {
      // Snapshot conflict: checkpoint ref has advanced (certainty: 'not-published')
      rejectedAsConflict' = true,
      inFlight' = NONE_OP,
      inFlightCasDone' = false,
      // Cloud write calls this.complete(failed) clearing pending; machine rejects & leaves/deletes pending
      pendingCloud' = pendingCloud.exclude(Set(inFlight)),
      pendingMachine' = pendingMachine.exclude(Set(inFlight)),
      doRef' = doRef,
      artifactsRef' = artifactsRef,
      commits' = commits,
      nextCommitId' = nextCommitId,
      nextOpId' = nextOpId,
      landedDoEdits' = landedDoEdits,
      foreignInjected' = foreignInjected,
    }
  }

  // Step 2a: DO transactionSync succeeds -> advances doRef and clears pending.
  action doCommitSucceed = all {
    inFlight.opId != 0,
    inFlightCasDone,
    doRef' = inFlight.target,
    pendingCloud' = pendingCloud.exclude(Set(inFlight)),
    pendingMachine' = pendingMachine.exclude(Set(inFlight)),
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    rejectedAsConflict' = rejectedAsConflict,
    landedDoEdits' = landedDoEdits,
    foreignInjected' = foreignInjected,
  }

  // Step 2b: DO transactionSync throws ("holds a transaction", DO reset, stall-kill) AFTER Artifacts CAS!
  // artifactsRef has advanced to inFlight.target, while doRef rolls back to inFlight.prev.
  action doCommitCrash = all {
    inFlight.opId != 0,
    inFlightCasDone,
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    doRef' = doRef,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    pendingCloud' = pendingCloud,
    pendingMachine' = pendingMachine,
    rejectedAsConflict' = rejectedAsConflict,
    landedDoEdits' = landedDoEdits,
    foreignInjected' = foreignInjected,
  }

  action step = any {
    startNewOp,
    artifactsCasStep,
    doCommitSucceed,
    doCommitCrash,
  }

  // Safety / anti-wedge invariant: without any foreign writer, a DO publication should NEVER
  // fail with "Snapshot conflict: checkpoint ref has advanced".
  // EXPECTED: VIOLATED in _buggy (exact Dec 12 labs-brad-ccl-dupaco trace).
  val inv_noSelfInflictedConflict: bool = not(rejectedAsConflict)
}

// ============================================================================
// 2. FIXED MODEL (Rule 1: drain pending first + Rule 2: orphan-ref adoption)
// ============================================================================
module checkpoint_publication_fixed {
  import checkpoint_publication_common.*

  var doRef: int
  var artifactsRef: int
  var commits: int -> Commit
  var nextCommitId: int
  var nextOpId: int

  var pendingCloud: Set[PendingOp]
  var pendingMachine: Set[PendingOp]

  var inFlight: PendingOp
  var inFlightCasDone: bool
  var isDrainOp: bool                // true when replaying an existing pending row

  var selfConflict: bool             // bug if ever true: conflict when no foreign writer touched artifactsRef
  var foreignRefused: bool           // expected refusal when a foreign commit sits on artifactsRef
  var foreignClobbered: bool         // bug if ever true: DO overwrote a foreign commit
  var landedDoEdits: Set[str]        // every edit from a DO commit that landed on artifactsRef
  var foreignCommitId: int           // 0 if none, else commit id pushed by an external/foreign writer

  action init = all {
    doRef' = 1,
    artifactsRef' = 1,
    commits' = Map(1 -> { id: 1, parent: 0, owner: "do", edits: Set("base") }),
    nextCommitId' = 2,
    nextOpId' = 1,
    pendingCloud' = Set(),
    pendingMachine' = Set(),
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    isDrainOp' = false,
    selfConflict' = false,
    foreignRefused' = false,
    foreignClobbered' = false,
    landedDoEdits' = Set("base"),
    foreignCommitId' = 0,
  }

  // RULE 1: Inside CloudFileStore.serialize(), if ANY pending cloud or machine publication exists,
  // drain it FIRST before admitting any new publication.
  action drainPendingOp = all {
    inFlight.opId == 0,
    val allPending = pendingCloud.union(pendingMachine)
    all {
      allPending.size() > 0,
      nondet op = allPending.oneOf()
      all {
        inFlight' = op,
        inFlightCasDone' = false,
        isDrainOp' = true,
        doRef' = doRef,
        artifactsRef' = artifactsRef,
        commits' = commits,
        nextCommitId' = nextCommitId,
        nextOpId' = nextOpId,
        pendingCloud' = pendingCloud,
        pendingMachine' = pendingMachine,
        selfConflict' = selfConflict,
        foreignRefused' = foreignRefused,
        foreignClobbered' = foreignClobbered,
        landedDoEdits' = landedDoEdits,
        foreignCommitId' = foreignCommitId,
      }
    }
  }

  // Admit a new cloud write, machine publish, or branch change ONLY once pending is empty.
  action startNewOp = all {
    inFlight.opId == 0,
    pendingCloud.size() == 0,
    pendingMachine.size() == 0,
    not(foreignRefused),
    nextCommitId <= 6,
    nondet kind = Set("cloud", "machine", "branch").oneOf()
    nondet edit = Set("e1", "e2", "e3").oneOf()
    val prev = doRef
    val target = nextCommitId
    val baseEdits = commits.get(prev).edits
    val op: PendingOp = { opId: nextOpId, kind: kind, prev: prev, target: target, edit: edit }
    all {
      commits' = commits.put(target, { id: target, parent: prev, owner: "do", edits: baseEdits.union(Set(edit)) }),
      nextCommitId' = nextCommitId + 1,
      nextOpId' = nextOpId + 1,
      pendingCloud' = if (kind == "cloud") pendingCloud.union(Set(op)) else pendingCloud,
      pendingMachine' = if (kind == "machine") pendingMachine.union(Set(op)) else pendingMachine,
      inFlight' = op,
      inFlightCasDone' = false,
      isDrainOp' = false,
      doRef' = doRef,
      artifactsRef' = artifactsRef,
      selfConflict' = selfConflict,
      foreignRefused' = foreignRefused,
      foreignClobbered' = foreignClobbered,
      landedDoEdits' = landedDoEdits,
      foreignCommitId' = foreignCommitId,
    }
  }

  // Step 1: Artifacts CAS with RULE 2 (orphan-ref adoption on old != prev and old != target).
  action artifactsCasStep = all {
    inFlight.opId != 0,
    not(inFlightCasDone),
    val old = artifactsRef
    if (old == inFlight.target) all {
      // Idempotent replay: previous attempt already moved artifactsRef to target!
      inFlightCasDone' = true,
      artifactsRef' = artifactsRef,
      doRef' = doRef,
      commits' = commits,
      nextCommitId' = nextCommitId,
      nextOpId' = nextOpId,
      pendingCloud' = pendingCloud,
      pendingMachine' = pendingMachine,
      inFlight' = inFlight,
      isDrainOp' = isDrainOp,
      selfConflict' = selfConflict,
      foreignRefused' = foreignRefused,
      foreignClobbered' = foreignClobbered,
      landedDoEdits' = landedDoEdits,
      foreignCommitId' = foreignCommitId,
    } else if (old == inFlight.prev) all {
      // Normal CAS advance
      artifactsRef' = inFlight.target,
      inFlightCasDone' = true,
      landedDoEdits' = landedDoEdits.union(Set(inFlight.edit)),
      foreignClobbered' = (foreignClobbered or (foreignCommitId != 0 and old == foreignCommitId)),
      doRef' = doRef,
      commits' = commits,
      nextCommitId' = nextCommitId,
      nextOpId' = nextOpId,
      pendingCloud' = pendingCloud,
      pendingMachine' = pendingMachine,
      inFlight' = inFlight,
      isDrainOp' = isDrainOp,
      selfConflict' = selfConflict,
      foreignRefused' = foreignRefused,
      foreignCommitId' = foreignCommitId,
    } else if (isDoDescendant(commits, old, doRef)) all {
      // RULE 2 (Orphan-ref adoption): `old` is a DO-authored checkpoint commit whose parent chain
      // reaches `doRef` (e.g. a crashed `changeBranch` or lost pending row).
      // Adopt `old` into `doRef` and re-plan this op as a 3-way merge on top of `old`
      // (so BOTH `old`'s edits AND `inFlight.edit` are preserved!).
      val adoptedEdits = commits.get(old).edits
      val replannedId = nextCommitId
      val replannedOp: PendingOp = {
        opId: inFlight.opId,
        kind: inFlight.kind,
        prev: old,
        target: replannedId,
        edit: inFlight.edit,
      }
      all {
        doRef' = old,
        commits' = commits.put(replannedId, {
          id: replannedId,
          parent: old,
          owner: "do",
          edits: adoptedEdits.union(Set(inFlight.edit)),
        }),
        nextCommitId' = nextCommitId + 1,
        // Replace pending entry with the re-planned op against adopted `old`
        pendingCloud' = if (inFlight.kind == "cloud") pendingCloud.exclude(Set(inFlight)).union(Set(replannedOp)) else pendingCloud,
        pendingMachine' = if (inFlight.kind == "machine") pendingMachine.exclude(Set(inFlight)).union(Set(replannedOp)) else pendingMachine,
        inFlight' = replannedOp,
        inFlightCasDone' = false,
        artifactsRef' = artifactsRef,
        nextOpId' = nextOpId,
        isDrainOp' = isDrainOp,
        selfConflict' = selfConflict,
        foreignRefused' = foreignRefused,
        foreignClobbered' = foreignClobbered,
        landedDoEdits' = landedDoEdits,
        foreignCommitId' = foreignCommitId,
      }
    } else all {
      // `old` is NOT a DO-authored descendant of `doRef`: refuse loudly, NEVER clobber!
      foreignRefused' = true,
      selfConflict' = (selfConflict or (foreignCommitId == 0)),
      inFlight' = NONE_OP,
      inFlightCasDone' = false,
      isDrainOp' = false,
      pendingCloud' = pendingCloud.exclude(Set(inFlight)),
      pendingMachine' = pendingMachine.exclude(Set(inFlight)),
      doRef' = doRef,
      artifactsRef' = artifactsRef,
      commits' = commits,
      nextCommitId' = nextCommitId,
      nextOpId' = nextOpId,
      foreignClobbered' = foreignClobbered,
      landedDoEdits' = landedDoEdits,
      foreignCommitId' = foreignCommitId,
    }
  }

  // Step 2a: DO transactionSync succeeds -> advances doRef and clears pending.
  action doCommitSucceed = all {
    inFlight.opId != 0,
    inFlightCasDone,
    doRef' = inFlight.target,
    pendingCloud' = pendingCloud.exclude(Set(inFlight)),
    pendingMachine' = pendingMachine.exclude(Set(inFlight)),
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    isDrainOp' = false,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    selfConflict' = selfConflict,
    foreignRefused' = foreignRefused,
    foreignClobbered' = foreignClobbered,
    landedDoEdits' = landedDoEdits,
    foreignCommitId' = foreignCommitId,
  }

  // Step 2b: DO transactionSync throws / DO resets AFTER Artifacts CAS succeeded!
  action doCommitCrash = all {
    inFlight.opId != 0,
    inFlightCasDone,
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    isDrainOp' = false,
    doRef' = doRef,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    pendingCloud' = pendingCloud,
    pendingMachine' = pendingMachine,
    selfConflict' = selfConflict,
    foreignRefused' = foreignRefused,
    foreignClobbered' = foreignClobbered,
    landedDoEdits' = landedDoEdits,
    foreignCommitId' = foreignCommitId,
  }

  // Fault: DO crashes BEFORE Artifacts CAS runs (tests draining an unpublished pending row).
  action crashBeforeCas = all {
    inFlight.opId != 0,
    not(inFlightCasDone),
    inFlight' = NONE_OP,
    inFlightCasDone' = false,
    isDrainOp' = false,
    doRef' = doRef,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    pendingCloud' = pendingCloud,
    pendingMachine' = pendingMachine,
    selfConflict' = selfConflict,
    foreignRefused' = foreignRefused,
    foreignClobbered' = foreignClobbered,
    landedDoEdits' = landedDoEdits,
    foreignCommitId' = foreignCommitId,
  }

  // Fault: pending row is unexpectedly lost/pruned while idle (tests Rule 2 adoption fallback).
  action losePendingRow = all {
    inFlight.opId == 0,
    pendingCloud.union(pendingMachine).size() > 0,
    pendingCloud' = Set(),
    pendingMachine' = Set(),
    doRef' = doRef,
    artifactsRef' = artifactsRef,
    commits' = commits,
    nextCommitId' = nextCommitId,
    nextOpId' = nextOpId,
    inFlight' = inFlight,
    inFlightCasDone' = inFlightCasDone,
    isDrainOp' = isDrainOp,
    selfConflict' = selfConflict,
    foreignRefused' = foreignRefused,
    foreignClobbered' = foreignClobbered,
    landedDoEdits' = landedDoEdits,
    foreignCommitId' = foreignCommitId,
  }

  // Adversarial fault: an external/foreign writer force-pushes a non-GitSpace commit onto artifactsRef.
  action foreignForcePush = all {
    inFlight.opId == 0,
    foreignCommitId == 0,
    nextCommitId <= 6,
    val fid = nextCommitId
    all {
      commits' = commits.put(fid, { id: fid, parent: 0, owner: "foreign", edits: Set("foreign") }),
      artifactsRef' = fid,
      foreignCommitId' = fid,
      nextCommitId' = nextCommitId + 1,
      doRef' = doRef,
      nextOpId' = nextOpId,
      pendingCloud' = pendingCloud,
      pendingMachine' = pendingMachine,
      inFlight' = inFlight,
      inFlightCasDone' = inFlightCasDone,
      isDrainOp' = isDrainOp,
      selfConflict' = selfConflict,
      foreignRefused' = foreignRefused,
      foreignClobbered' = foreignClobbered,
      landedDoEdits' = landedDoEdits,
    }
  }

  action step = any {
    drainPendingOp,
    startNewOp,
    artifactsCasStep,
    doCommitSucceed,
    doCommitCrash,
    crashBeforeCas,
    losePendingRow,
    foreignForcePush,
  }

  // ---- Safety & Anti-Wedge Invariants ----

  // 1. No self-inflicted wedge: absent a foreign writer, a DO publication NEVER fails with
  //    "Snapshot conflict: checkpoint ref has advanced".
  val inv_noSelfInflictedConflict: bool = not(selfConflict)

  // 2. No foreign clobber: an unrelated/foreign commit on artifactsRef is NEVER overwritten.
  val inv_noForeignClobber: bool = not(foreignClobbered)

  // 3. No silent data loss: whenever no foreign writer replaced artifactsRef, the current
  //    artifactsRef commit preserves EVERY edit that ever landed on artifactsRef from this DO.
  val inv_noLostDoEdits: bool =
    foreignCommitId != 0 or landedDoEdits.subseteq(commits.get(artifactsRef).edits)

  // 4. Every accepted doRef (whenever doRef == artifactsRef and no foreign writer interfered)
  //    preserves every landed DO edit.
  val inv_doRefPreservesLandedEdits: bool =
    foreignCommitId != 0 or doRef != artifactsRef or landedDoEdits.subseteq(commits.get(doRef).edits)

  // 5. Combined invariant checked across all traces.
  val inv_all: bool = all {
    inv_noSelfInflictedConflict,
    inv_noForeignClobber,
    inv_noLostDoEdits,
    inv_doRefPreservesLandedEdits,
  }
}
