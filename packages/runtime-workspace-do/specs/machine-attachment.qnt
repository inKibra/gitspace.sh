// Formal Quint model of GitSpace's machine attachment admission & auto-attach selection across:
//   - runtime-workspace-do/src/attachments.ts (AttachmentStore.attach & requestCache)
//   - account-worker/src/runtime-services.ts (attachMachine / requireMachine)
//
// Models the real Dec 18, 2026 production incident (feat-infra-nightly-on-demand-...-f7d5f1a0):
//   A fresh workspace with 0 attached machines and 3 online team machines (m1, m2, m3) received
//   concurrent tool calls hitting requireMachine() -> attachMachine() -> requestCache() -> attach().
//   Two unserialized TOCTOU races occurred simultaneously:
//     1. `attachMachine` awaited fleet RPCs (`listMachines`, `placementLoad`) without single-flight
//        coalescing, so parallel callers fanned out across m1, m2, and m3 instead of picking one.
//     2. `AttachmentStore.attach` checked `live` BEFORE `await this.services.seal(...)` and then
//        ran `INSERT INTO runtime_attachments` with a fresh UUID and NO re-check after the await
//        (and `requestCache` computed `generation` before the await), producing 5 live `generation: 0`
//        rows across 3 machines (m1 x2, m2 x2, m3 x1).
//
// In `_fixed`, two surgical rules eliminate both races:
//   Rule 1 (Single-flight auto-attach): `attachMachine` coalesces concurrent auto-attach requests
//     (`machine === undefined`) sharing the same capability needs onto one in-flight promise.
//   Rule 2 (Serialized attach + atomic commit): `AttachmentStore.requestCache` / `attach` serializes
//     admissions and re-checks `live` + computes monotonic `generation` atomically right before
//     INSERT after `seal()`, returning the existing live attachment if another call won the race.

module machine_attachment_common {
  type Attachment = {
    attachmentId: int,
    machineId: str,
    generation: int,
    state: str,            // "attaching" | "ready" | "detached"
  }

  type Caller = {
    id: int,
    kind: str,             // "auto" | "explicit"
    requestedMachine: str, // "" for auto, else "m1" | "m2" | "m3"
    phase: str,            // "idle" | "choosing" | "waiting_leader" | "sealing" | "done"
    chosenMachine: str,
    computedGen: int,
    resultAttachmentId: int,
  }

  pure val MACHINES: Set[str] = Set("m1", "m2", "m3")

  pure def liveForMachine(rows: Set[Attachment], m: str): Set[Attachment] =
    rows.filter(r => r.machineId == m and r.state != "detached")
  pure def liveAll(rows: Set[Attachment]): Set[Attachment] =
    rows.filter(r => r.state != "detached")

  pure def attachingAll(rows: Set[Attachment]): Set[Attachment] =
    rows.filter(r => r.state == "attaching")

  pure def maxGen(rows: Set[Attachment]): int =
    rows.fold(-1, (acc, r) => if (r.generation > acc) r.generation else acc)
}

// ============================================================================
// 1. BUGGY MODEL (exact current production attachments.ts + runtime-services.ts)
// ============================================================================
module machine_attachment_buggy {
  import machine_attachment_common.*

  var rows: Set[Attachment]
  var nextAttachmentId: int
  var callers: int -> Caller

  action init = all {
    rows' = Set(),
    nextAttachmentId' = 1,
    callers' = Map(
      1 -> { id: 1, kind: "auto", requestedMachine: "", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
      2 -> { id: 2, kind: "auto", requestedMachine: "", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
      3 -> { id: 3, kind: "auto", requestedMachine: "", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
    ),
  }

  // Mirrors pre-fix runtime-services.ts:442: checks only `state === 'attaching'`, NEVER `state === 'ready'`!
  // So both concurrent cold callers AND a later caller after m1 becomes `ready` fall through to placementOrder.
  action beginAutoAttach = {
    nondet cid = callers.keys().oneOf()
    val c = callers.get(cid)
    all {
      c.phase == "idle",
      attachingAll(rows).size() == 0,
      callers' = callers.put(cid, { ...c, phase: "choosing" }),
      rows' = rows,
      nextAttachmentId' = nextAttachmentId,
    }
  }

  action markReady = {
    nondet target = attachingAll(rows).oneOf()
    all {
      attachingAll(rows).size() > 0,
      rows' = rows.exclude(Set(target)).union(Set({ ...target, state: "ready" })),
      nextAttachmentId' = nextAttachmentId,
      callers' = callers,
    }
  }

  action finishChooseAndStartSeal = {
    nondet cid = callers.keys().oneOf()
    val c = callers.get(cid)
    nondet m = MACHINES.oneOf()
    all {
      c.phase == "choosing",
      val live = liveForMachine(rows, m)
      if (live.size() > 0) {
        nondet existing = live.oneOf()
        all {
          callers' = callers.put(cid, { ...c, phase: "done", chosenMachine: m, resultAttachmentId: existing.attachmentId }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
        }
      } else {
        val gen = maxGen(rows) + 1
        all {
          callers' = callers.put(cid, { ...c, phase: "sealing", chosenMachine: m, computedGen: gen }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
        }
      }
    }
  }

  action finishSealAndInsert = {
    nondet cid = callers.keys().oneOf()
    val c = callers.get(cid)
    all {
      c.phase == "sealing",
      val aid = nextAttachmentId
      val row: Attachment = { attachmentId: aid, machineId: c.chosenMachine, generation: c.computedGen, state: "attaching" }
      all {
        rows' = rows.union(Set(row)),
        nextAttachmentId' = nextAttachmentId + 1,
        callers' = callers.put(cid, { ...c, phase: "done", resultAttachmentId: aid }),
      }
    }
  }

  action step = any {
    beginAutoAttach,
    finishChooseAndStartSeal,
    finishSealAndInsert,
    markReady,
  }

  // EXPECTED: VIOLATED (duplicate generation-0 rows for the same machineId).
  val inv_atMostOneLivePerMachine: bool =
    MACHINES.forall(m => liveForMachine(rows, m).size() <= 1)

  // EXPECTED: VIOLATED (fans out across m1, m2, m3).
  val inv_autoAttachSingleMachine: bool =
    liveAll(rows).size() <= 1
}

// ============================================================================
// 2. FIXED MODEL (Rule 1: single-flight auto-attach + Rule 2: atomic re-check)
// ============================================================================
module machine_attachment_fixed {
  import machine_attachment_common.*

  var rows: Set[Attachment]
  var nextAttachmentId: int
  var nextGen: int
  var callers: int -> Caller
  var autoAttachLeader: int
  var explicitUsed: bool

  action init = all {
    rows' = Set(),
    nextAttachmentId' = 1,
    nextGen' = 0,
    autoAttachLeader' = 0,
    explicitUsed' = false,
    // Callers 1 & 2: concurrent auto-attaches; Caller 3: explicit named attach ("m2")
    callers' = Map(
      1 -> { id: 1, kind: "auto", requestedMachine: "", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
      2 -> { id: 2, kind: "auto", requestedMachine: "", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
      3 -> { id: 3, kind: "explicit", requestedMachine: "m2", phase: "idle", chosenMachine: "", computedGen: -1, resultAttachmentId: 0 },
    ),
  }

  // RULE 1: Single-flight auto-attach coalescing.
  action beginAutoAttach = {
    nondet cid = Set(1, 2).oneOf()
    val c = callers.get(cid)
    all {
      c.phase == "idle",
      if (liveAll(rows).size() > 0) {
        nondet existing = liveAll(rows).oneOf()
        all {
          callers' = callers.put(cid, { ...c, phase: "done", chosenMachine: existing.machineId, resultAttachmentId: existing.attachmentId }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          autoAttachLeader' = autoAttachLeader,
          explicitUsed' = explicitUsed,
        }
      } else if (autoAttachLeader == 0) {
        all {
          autoAttachLeader' = cid,
          callers' = callers.put(cid, { ...c, phase: "choosing" }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          explicitUsed' = explicitUsed,
        }
      } else {
        all {
          callers' = callers.put(cid, { ...c, phase: "waiting_leader" }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          autoAttachLeader' = autoAttachLeader,
          explicitUsed' = explicitUsed,
        }
      }
    }
  }

  // Explicit named attach can race with auto-attach leader (even targeting the same machine "m2").
  action beginExplicitAttach = {
    val c = callers.get(3)
    all {
      c.phase == "idle",
      callers' = callers.put(3, { ...c, phase: "choosing" }),
      explicitUsed' = true,
      rows' = rows,
      nextAttachmentId' = nextAttachmentId,
      nextGen' = nextGen,
      autoAttachLeader' = autoAttachLeader,
    }
  }

  action finishChooseAndStartSeal = {
    nondet cid = callers.keys().oneOf()
    val c = callers.get(cid)
    nondet autoM = MACHINES.oneOf()
    val m = if (c.kind == "explicit") c.requestedMachine else autoM
    all {
      c.phase == "choosing",
      val live = liveForMachine(rows, m)
      if (live.size() > 0) {
        nondet existing = live.oneOf()
        val updated = callers.put(cid, { ...c, phase: "done", chosenMachine: m, resultAttachmentId: existing.attachmentId })
        val resolved = if (autoAttachLeader == cid)
          updated.keys().mapBy(k =>
            if (updated.get(k).phase == "waiting_leader")
              { ...updated.get(k), phase: "done", chosenMachine: m, resultAttachmentId: existing.attachmentId }
            else updated.get(k)
          )
        else updated
        all {
          callers' = resolved,
          autoAttachLeader' = if (autoAttachLeader == cid) 0 else autoAttachLeader,
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          explicitUsed' = explicitUsed,
        }
      } else {
        all {
          callers' = callers.put(cid, { ...c, phase: "sealing", chosenMachine: m }),
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          autoAttachLeader' = autoAttachLeader,
          explicitUsed' = explicitUsed,
        }
      }
    }
  }

  // RULE 2: Atomic post-seal re-check + monotonic generation inside transactionSync.
  action finishSealAndCommitAtomic = {
    nondet cid = callers.keys().oneOf()
    val c = callers.get(cid)
    all {
      c.phase == "sealing",
      val live = liveForMachine(rows, c.chosenMachine)
      if (live.size() > 0) {
        nondet winner = live.oneOf()
        val updated = callers.put(cid, { ...c, phase: "done", resultAttachmentId: winner.attachmentId })
        val resolved = if (autoAttachLeader == cid)
          updated.keys().mapBy(k =>
            if (updated.get(k).phase == "waiting_leader")
              { ...updated.get(k), phase: "done", chosenMachine: c.chosenMachine, resultAttachmentId: winner.attachmentId }
            else updated.get(k)
          )
        else updated
        all {
          callers' = resolved,
          autoAttachLeader' = if (autoAttachLeader == cid) 0 else autoAttachLeader,
          rows' = rows,
          nextAttachmentId' = nextAttachmentId,
          nextGen' = nextGen,
          explicitUsed' = explicitUsed,
        }
      } else {
        val aid = nextAttachmentId
        val gen = nextGen
        val row: Attachment = { attachmentId: aid, machineId: c.chosenMachine, generation: gen, state: "attaching" }
        val updated = callers.put(cid, { ...c, phase: "done", computedGen: gen, resultAttachmentId: aid })
        val resolved = if (autoAttachLeader == cid)
          updated.keys().mapBy(k =>
            if (updated.get(k).phase == "waiting_leader")
              { ...updated.get(k), phase: "done", chosenMachine: c.chosenMachine, resultAttachmentId: aid }
            else updated.get(k)
          )
        else updated
        all {
          rows' = rows.union(Set(row)),
          nextAttachmentId' = nextAttachmentId + 1,
          nextGen' = nextGen + 1,
          callers' = resolved,
          autoAttachLeader' = if (autoAttachLeader == cid) 0 else autoAttachLeader,
          explicitUsed' = explicitUsed,
        }
      }
    }
  }

  action markReady = {
    nondet target = attachingAll(rows).oneOf()
    all {
      attachingAll(rows).size() > 0,
      rows' = rows.exclude(Set(target)).union(Set({ ...target, state: "ready" })),
      nextAttachmentId' = nextAttachmentId,
      nextGen' = nextGen,
      callers' = callers,
      autoAttachLeader' = autoAttachLeader,
      explicitUsed' = explicitUsed,
    }
  }

  action detachMachine = {
    nondet target = liveAll(rows).oneOf()
    all {
      liveAll(rows).size() > 0,
      rows' = rows.exclude(Set(target)).union(Set({ ...target, state: "detached" })),
      nextAttachmentId' = nextAttachmentId,
      nextGen' = nextGen,
      callers' = callers,
      autoAttachLeader' = autoAttachLeader,
      explicitUsed' = explicitUsed,
    }
  }

  action step = any {
    beginAutoAttach,
    beginExplicitAttach,
    finishChooseAndStartSeal,
    finishSealAndCommitAtomic,
    markReady,
    detachMachine,
  }

  val inv_atMostOneLivePerMachine: bool =
    MACHINES.forall(m => liveForMachine(rows, m).size() <= 1)

  val inv_uniqueGenerations: bool =
    rows.forall(a => rows.forall(b => a.attachmentId == b.attachmentId or a.generation != b.generation))

  val inv_autoAttachSingleMachine: bool =
    explicitUsed or liveAll(rows).size() <= 1

  val inv_callersHaveValidAttachment: bool =
    callers.keys().forall(k => {
      val c = callers.get(k)
      c.phase != "done" or rows.exists(r => r.attachmentId == c.resultAttachmentId and r.machineId == c.chosenMachine)
    })

  val inv_all: bool = all {
    inv_atMostOneLivePerMachine,
    inv_uniqueGenerations,
    inv_autoAttachSingleMachine,
    inv_callersHaveValidAttachment,
  }
}
