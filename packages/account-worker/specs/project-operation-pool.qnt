// Formal Quint specification of ProjectAuthorityDO's bounded parallel operation scheduler (Option A).
//
// Models a FIFO queue of project-wide barrier ops (workspaceId == "PROJECT") and per-workspace ops
// (workspace.create, workspace.archive, workspace.restore, workspace.delete) with:
//   - MAX_CONCURRENT = 3
//   - Strict FIFO project-wide barrier (no workspace op runs concurrently with or leapfrogs a project op)
//   - Per-workspace FIFO serialization (never two concurrent ops on the same workspace)
//   - Symmetric stack parent-child exclusion (creating B stacked on A waits for A; any op on A waits for B)
//   - Dynamic arrival while draining (wake signal allows newly queued ops to take free slots immediately)

module project_operation_pool {
  pure val MAX_CONCURRENT: int = 3

  // Mixed 6-op workload covering every interaction:
  //   0: ws="w1", kind="create",  parent=""   (independent PR #1)
  //   1: ws="w2", kind="create",  parent=""   (independent PR #2)
  //   2: ws="w3", kind="archive", parent=""   (independent archive)
  //   3: ws="w4", kind="create",  parent="w1" (stacked on w1!)
  //   4: ws="w1", kind="archive", parent=""   (same ws w1, after op 0!)
  //   5: ws="PROJECT", kind="project", parent="" (project-wide FIFO barrier!)
  //   6: ws="w5", kind="create",  parent=""   (queued after project barrier!)
  type OpMeta = { id: int, ws: str, kind: str, parent: str }

  pure val OPS: int -> OpMeta = Map(
    0 -> { id: 0, ws: "w1",      kind: "create",  parent: ""   },
    1 -> { id: 1, ws: "w2",      kind: "create",  parent: ""   },
    2 -> { id: 2, ws: "w3",      kind: "archive", parent: ""   },
    3 -> { id: 3, ws: "w4",      kind: "create",  parent: "w1" },
    4 -> { id: 4, ws: "w1",      kind: "archive", parent: ""   },
    5 -> { id: 5, ws: "PROJECT", kind: "project", parent: ""   },
    6 -> { id: 6, ws: "w5",      kind: "create",  parent: ""   }
  )

  // States of each op: "not_queued" | "queued" | "running" | "done" | "failed"
  var opState: int -> str
  // Monotonic FIFO enqueue sequence (-1 when not_queued)
  var seq: int -> int
  var nextSeq: int
  // Currently executing ops inside alarm()
  var inFlight: Set[int]
  // Count of times a workspace op leapfrogged an earlier unfinished project op (must stay 0!)
  var barrierViolations: int
  // Peak concurrency observed (used for reachability witness)
  var peakConcurrency: int

  pure def isPending(st: str): bool = st == "queued" or st == "running"
  pure def isTerminal(st: str): bool = st == "done" or st == "failed"

  // Symmetric conflict check between op `i` and any workspace in `blocked`:
  //  - same workspace
  //  - op's stack/source parent is blocked
  //  - any workspace stacked on op's workspace is blocked
  pure def conflictsWithBlocked(i: int, blocked: Set[str]): bool = {
    val m = OPS.get(i)
    val sameWs = blocked.contains(m.ws)
    val parentBlocked = m.parent != "" and blocked.contains(m.parent)
    val childBlocked =
      OPS.keys().exists(c => OPS.get(c).parent == m.ws and blocked.contains(OPS.get(c).ws))
    sameWs or parentBlocked or childBlocked
  }

  // Exact scheduler rule matching our TypeScript implementation:
  pure def canDispatch(candidate: int, sq: int -> int, st: int -> str, flying: Set[int]): bool = {
    val m = OPS.get(candidate)
    val mySeq = sq.get(candidate)
    val notRunningProject = not(flying.exists(i => OPS.get(i).ws == "PROJECT"))
    val earlierPending = OPS.keys().filter(k =>
      k != candidate and isPending(st.get(k)) and sq.get(k) >= 0 and sq.get(k) < mySeq
    )
    val earlierProjectPending = earlierPending.exists(i => OPS.get(i).ws == "PROJECT")
    val allBlocked = earlierPending.map(i => OPS.get(i).ws).union(flying.map(i => OPS.get(i).ws))

    if (st.get(candidate) != "queued") false
    else if (not(notRunningProject)) false
    else if (earlierProjectPending) false
    else if (m.ws == "PROJECT") flying.size() == 0
    else flying.size() < MAX_CONCURRENT and not(conflictsWithBlocked(candidate, allBlocked))
  }

  action init = all {
    opState' = Map(
      0 -> "not_queued", 1 -> "not_queued", 2 -> "not_queued",
      3 -> "not_queued", 4 -> "not_queued", 5 -> "not_queued", 6 -> "not_queued"
    ),
    seq' = Map(0 -> -1, 1 -> -1, 2 -> -1, 3 -> -1, 4 -> -1, 5 -> -1, 6 -> -1),
    nextSeq' = 0,
    inFlight' = Set(),
    barrierViolations' = 0,
    peakConcurrency' = 0,
  }

  // Enqueue any not-yet-queued op (modeling staggered & burst arrivals, including while draining).
  action enqueueOp = {
    nondet id = OPS.keys().oneOf()
    all {
      opState.get(id) == "not_queued",
      (id == 4) implies (opState.get(0) != "not_queued"),
      (id == 6) implies (opState.get(5) != "not_queued"),
      opState' = opState.set(id, "queued"),
      seq' = seq.set(id, nextSeq),
      nextSeq' = nextSeq + 1,
      inFlight' = inFlight,
      barrierViolations' = barrierViolations,
      peakConcurrency' = peakConcurrency,
    }
  }

  // Scheduler dispatches one runnable op into a free slot (bounded by MAX_CONCURRENT).
  action dispatchOp = {
    nondet id = OPS.keys().oneOf()
    val mySeq = seq.get(id)
    val leapfroggedProject = OPS.keys().exists(k =>
      OPS.get(k).ws == "PROJECT" and isPending(opState.get(k)) and seq.get(k) >= 0 and seq.get(k) < mySeq
    )
    val nextFlight = inFlight.union(Set(id))
    all {
      canDispatch(id, seq, opState, inFlight),
      opState' = opState.set(id, "running"),
      inFlight' = nextFlight,
      barrierViolations' = if (leapfroggedProject) barrierViolations + 1 else barrierViolations,
      peakConcurrency' = if (nextFlight.size() > peakConcurrency) nextFlight.size() else peakConcurrency,
      seq' = seq,
      nextSeq' = nextSeq,
    }
  }

  // Any in-flight op finishes (succeeds or fails cleanly).
  action finishOp = {
    nondet id = inFlight.oneOf()
    nondet outcome = Set("done", "failed").oneOf()
    all {
      inFlight.contains(id),
      opState' = opState.set(id, outcome),
      inFlight' = inFlight.exclude(Set(id)),
      seq' = seq,
      nextSeq' = nextSeq,
      barrierViolations' = barrierViolations,
      peakConcurrency' = peakConcurrency,
    }
  }

  action stutter = all {
    OPS.keys().forall(i => isTerminal(opState.get(i))),
    opState' = opState,
    seq' = seq,
    nextSeq' = nextSeq,
    inFlight' = inFlight,
    barrierViolations' = barrierViolations,
    peakConcurrency' = peakConcurrency,
  }

  action step = any {
    enqueueOp,
    dispatchOp,
    finishOp,
    stutter,
  }

  // ============================================================================
  // SAFETY INVARIANTS (must hold in ALL reachable states!)
  // ============================================================================
  val BoundedConcurrency = inFlight.size() <= MAX_CONCURRENT

  val ProjectBarrierExclusive =
    inFlight.exists(i => OPS.get(i).ws == "PROJECT") implies (inFlight.size() == 1)

  val NoSameWorkspaceOverlap =
    inFlight.forall(a => inFlight.forall(b =>
      (a != b) implies (OPS.get(a).ws != OPS.get(b).ws)
    ))

  val StackedDependencyRespected =
    inFlight.forall(a => inFlight.forall(b =>
      (a != b) implies (OPS.get(a).parent != OPS.get(b).ws)
    ))

  val NoBarrierLeapfrog = barrierViolations == 0

  val StackedWaitsForEarlierParent =
    (opState.get(3) == "running") implies (
      not(isPending(opState.get(0)) and seq.get(0) >= 0 and seq.get(0) < seq.get(3))
    )

  val AllSafe =
    BoundedConcurrency and
    ProjectBarrierExclusive and
    NoSameWorkspaceOverlap and
    StackedDependencyRespected and
    NoBarrierLeapfrog and
    StackedWaitsForEarlierParent

  // ============================================================================
  // REACHABILITY WITNESSES (negated; quint verify violation proves reachability!)
  // ============================================================================
  val WitnessParallelThreeNotReached = not(peakConcurrency == 3)
  val WitnessAllSevenCompleteNotReached = not(OPS.keys().forall(i => opState.get(i) == "done"))
}
