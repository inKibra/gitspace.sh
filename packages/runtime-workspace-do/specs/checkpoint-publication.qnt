// Publishing a workspace's checkpoint, which two stores hold: the ref in Artifacts, moved first, and the workspace
// object's own record, written after. The object can stop between the two, so the ref says one thing and the record
// another, and every later write starts from a commit the ref no longer holds.
//
// Models:
//   - runtime-workspace-do/src/cloud-files.ts: run and finish, publishMachine and finishMachine, settleMachine,
//     changeBranch, notePlanned, published, reconcileAdvancedRef
//   - runtime-workspace-do/src/artifacts-snapshot.ts: publishSnapshotPack's check of what the ref holds
//   - account-worker/src/space-authority.ts: a base-branch update's `prepare` and `publish`
//
// A cloud write and a machine's publication keep a row until they are recorded; a base-branch update keeps none, and the
// commit it moves the ref to is a person's, on the branch, so nothing in it says it is this workspace's.
//
// Assumed: one publication runs at a time (CloudFileStore.serialize); merging keeps both sides' edits; what is stored
// before a push leaves the object is there after a stop.

module checkpoint_publication {
  /** `head`: the branch and HEAD the checkpoint carries, named by the publication that set them. */
  type Commit = { parent: int, by: str, edits: Set[int], head: int }
  /** `target`: the commit this release plans; `planned`: every one an attempt was about to move the ref to. */
  type Op = { id: int, kind: str, prev: int, target: int, planned: Set[int], head: int }
  type State = {
    ref: int, doRef: int, doHead: int,
    commits: int -> Commit, next: int,
    rows: Set[Op],                       // publications not recorded yet
    updates: Set[{ from: int, to: int }], // base-branch updates about to move the ref
    flight: Op, sent: bool,
    landed: Set[int],                    // publications whose commit the ref held
    releases: int, foreign: int,
    refused: bool,                       // a publication was refused though only this workspace moved the ref
    clobbered: bool                      // a commit from elsewhere was replaced
  }

  /** `reconcileAdvancedRef` runs when the ref is not where a publication starts. */
  const RECONCILE: bool
  /** A base-branch update is recorded before it moves the ref. */
  const RECORD_BASE: bool
  /** A row keeps the commits its attempts were about to move the ref to. */
  const RECORD_PLANNED: bool
  /** Rows disappear by themselves. Nothing in the code does this; it shows what the last rule alone is worth. */
  const LOSE_ROWS: bool
  const MAX_COMMITS: int

  var st: State

  pure val idle: Op = { id: 0, kind: "none", prev: 0, target: 0, planned: Set(), head: 0 }
  pure def commitOf(s: State, id: int): Commit = s.commits.get(id)

  /** `op` planned on `onto`: a new commit. A base-branch update's is a person's, with nothing of this workspace's in its
   * history; it is only made while the workspace holds nothing uncommitted, so what was there is in the branch. */
  pure def plan(s: State, op: Op, onto: int): { state: State, op: Op } = {
    val target = s.next
    val base = op.kind == "base"
    val carried = if (op.kind == "cloud") commitOf(s, onto).head else op.id
    {
      state: { ...s, next: s.next + 1, commits: s.commits.put(target, {
        parent: if (base) 0 else onto, by: if (base) "person" else "gitspace",
        edits: commitOf(s, onto).edits.union(Set(op.id)), head: carried
      }) },
      op: { ...op, prev: onto, target: target, head: carried }
    }
  }

  /** The first-parent walk of the last rule: only GitSpace's own commits, back to the recorded one. */
  pure def ours(s: State, tip: int): bool = {
    pure def by(id: int): bool = id.in(s.commits.keys()) and commitOf(s, id).by == "gitspace"
    pure def parent(id: int): int = if (id.in(s.commits.keys())) commitOf(s, id).parent else 0
    or {
      by(tip) and parent(tip) == s.doRef,
      by(tip) and by(parent(tip)) and parent(parent(tip)) == s.doRef,
      by(tip) and by(parent(tip)) and by(parent(parent(tip))) and parent(parent(parent(tip))) == s.doRef,
    }
  }
  pure def madeBy(op: Op, id: int): bool = op.target == id or (RECORD_PLANNED and op.planned.contains(id))

  /** `reconcileAdvancedRef`: the record goes to what the ref holds when something says what that is. */
  pure def reconciled(s: State, own: Op): State = {
    val rows = s.rows.filter(row => row.id != own.id and row.prev == s.doRef and madeBy(row, s.ref))
    if (s.updates.contains({ from: s.doRef, to: s.ref })) { ...s, doRef: s.ref, doHead: commitOf(s, s.ref).head, updates: Set() }
    else if (rows.size() > 0) { ...s, doRef: s.ref, doHead: commitOf(s, s.ref).head, rows: s.rows.exclude(rows) }
    // The commit does not say its branch or HEAD: the ones recorded stay.
    else if (ours(s, s.ref)) { ...s, doRef: s.ref }
    else s
  }

  action init = st' = {
    ref: 1, doRef: 1, doHead: 0, commits: Map(1 -> { parent: 0, by: "gitspace", edits: Set(), head: 0 }), next: 2,
    rows: Set(), updates: Set(), flight: idle, sent: false, landed: Set(), releases: 0, foreign: 0, refused: false, clobbered: false
  }

  /** A cloud write, a machine's publication or a base-branch update starts from the recorded checkpoint. */
  action start = all {
    st.flight.id == 0, st.next < MAX_COMMITS,
    nondet kind = Set("cloud", "machine", "base").oneOf()
    val made = plan(st, { ...idle, id: st.next, kind: kind }, if (kind == "base" and commitOf(st, st.ref).by == "person") st.ref else st.doRef)
    val s = made.state
    st' = { ...s, flight: made.op, sent: false,
      rows: if (kind == "base") s.rows else s.rows.union(Set(made.op)),
      updates: if (kind == "base" and RECORD_BASE) s.updates.filter(update => update.from == s.doRef).union(Set({ from: s.doRef, to: made.op.target })) else s.updates }
  }
  /** A row left by a stop runs again, planned anew when the record has moved on since. */
  action resume = all {
    st.flight.id == 0, st.next < MAX_COMMITS, st.rows != Set(),
    nondet row = st.rows.oneOf()
    if (row.prev == st.doRef) st' = { ...st, flight: row, sent: false }
    else {
      val made = plan(st, row, st.doRef)
      st' = { ...made.state, flight: made.op, sent: false, rows: st.rows.exclude(Set(row)).union(Set(made.op)) }
    }
  }
  /** Another release plans the same merge as another commit. */
  action release = all {
    st.flight.id == 0, st.releases < 1, st.rows != Set(), st.next < MAX_COMMITS,
    nondet row = st.rows.oneOf()
    val made = plan(st, row, row.prev)
    st' = { ...made.state, releases: 1, rows: st.rows.exclude(Set(row)).union(Set(made.op)) }
  }

  /** The push. The row and the update say what it is about to do before it does. */
  action push = all {
    st.flight.id != 0, not(st.sent),
    val op = st.flight
    val noted = { ...op, planned: op.planned.union(Set(op.target)) }
    val s = { ...st, flight: noted, rows: if (op.kind == "base") st.rows else st.rows.exclude(Set(op)).union(Set(noted)) }
    if (s.ref == op.target or s.ref == op.prev) st' = { ...s, sent: true, ref: op.target, landed: s.landed.union(Set(op.id)),
      clobbered: s.clobbered or (s.foreign != 0 and s.ref == s.foreign) }
    // An earlier attempt of this publication is what the ref holds.
    else if (RECORD_PLANNED and op.planned.contains(s.ref)) st' = { ...s, sent: true, flight: { ...noted, target: s.ref } }
    // A base-branch update does not reconcile: it fails, and the next write does.
    else if (op.kind == "base") st' = { ...s, flight: idle }
    else {
      val healed = if (RECONCILE) reconciled(s, op) else s
      val own = healed.rows.exclude(Set(noted))
      if (healed.doRef != s.doRef) {
        val made = plan(healed, noted, healed.doRef)
        st' = { ...made.state, flight: made.op, rows: own.union(Set(made.op)) }
      }
      else st' = { ...healed, flight: idle, rows: own, refused: s.refused or s.foreign == 0 }
    }
  }
  /** The record follows the ref. */
  action record = all {
    st.flight.id != 0, st.sent,
    val op = st.flight
    st' = { ...st, doRef: op.target, doHead: commitOf(st, op.target).head, flight: idle, sent: false,
      rows: st.rows.filter(row => row.id != op.id), updates: if (op.kind == "base") Set() else st.updates }
  }
  /** The object stops, before the ref moves or after. */
  action stop = all { st.flight.id != 0, st' = { ...st, flight: idle, sent: false } }
  action loseRows = all { LOSE_ROWS, st.flight.id == 0, st.rows != Set(), st' = { ...st, rows: Set() } }
  /** Someone else moves the ref to a commit of their own. */
  action elsewhere = all {
    st.flight.id == 0, st.foreign == 0, st.next < MAX_COMMITS,
    st' = { ...st, ref: st.next, foreign: st.next, next: st.next + 1, commits: st.commits.put(st.next, { parent: 0, by: "foreign", edits: Set(), head: st.next }) }
  }

  action step = any { start, resume, release, push, record, stop, loseRows, elsewhere }

  /** A publication is refused only over a commit someone else put there. */
  val neverRefusedByItself = not(st.refused)
  val neverClobbers = not(st.clobbered)
  /** What the ref held, it keeps. */
  val nothingLandedIsLost = st.foreign == 0 implies st.landed.subseteq(commitOf(st, st.ref).edits)
  /** The record carries the branch and HEAD of the checkpoint it names. */
  val ownHead = st.doHead == commitOf(st, st.doRef).head
  val all_safe = neverRefusedByItself and neverClobbers and nothingLandedIsLost and ownHead

  // States the runs must reach, or the properties above say little: each is violated by some run.
  val never_split = st.flight.id != 0 or st.ref == st.doRef or st.foreign != 0
  val never_baseSplit = not(st.flight.id == 0 and st.foreign == 0 and st.ref != st.doRef and commitOf(st, st.ref).by == "person")
  val never_replanned = not(st.releases == 1 and st.foreign == 0 and st.flight.id == 0 and st.ref != st.doRef and st.rows.exists(row => row.target != st.ref and row.planned.contains(st.ref)))
}

/** Nothing recorded, nothing reconciled. */
module checkpoint_publication_buggy {
  import checkpoint_publication(RECONCILE = false, RECORD_BASE = false, RECORD_PLANNED = false, LOSE_ROWS = false, MAX_COMMITS = 9).*
}
module checkpoint_publication_without_base_record {
  import checkpoint_publication(RECONCILE = true, RECORD_BASE = false, RECORD_PLANNED = true, LOSE_ROWS = false, MAX_COMMITS = 9).*
}
module checkpoint_publication_without_planned {
  import checkpoint_publication(RECONCILE = true, RECORD_BASE = true, RECORD_PLANNED = false, LOSE_ROWS = false, MAX_COMMITS = 9).*
}
/** The code. */
module checkpoint_publication_fixed {
  import checkpoint_publication(RECONCILE = true, RECORD_BASE = true, RECORD_PLANNED = true, LOSE_ROWS = false, MAX_COMMITS = 9).*
}
/** Were a row to disappear, its files would be found again (`nothingLandedIsLost`), its branch and HEAD would not. */
module checkpoint_publication_losing_rows {
  import checkpoint_publication(RECONCILE = true, RECORD_BASE = true, RECORD_PLANNED = true, LOSE_ROWS = true, MAX_COMMITS = 9).*
}
