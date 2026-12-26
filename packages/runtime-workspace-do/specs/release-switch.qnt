// A switch of the account's release, from the launch to every part running it, for any order of refusals, roll-backs,
// restarts, lost answers, late notices, updates that fail, power cuts and a person's starts and stops.
//
// Models:
//   - account-worker/src/tenant-releases.ts: launch, setWorkerStatus, certifyOwnLaunch, status, machineApplied; and with
//     a release in LATE the launch that selects the machines once its Worker runs (worker_launch, workerRuns)
//   - account-worker/src/application.ts: launchRelease; release-worker.ts: restartObjectsForRelease, onEitherRelease
//   - platform/src/deployer.ts and tenant-deployments.ts: the lease, upload, probe and roll-back of one swap at a time
//   - account-machine/src/release-follower.ts: converge, reportFailure, the repeat of an unanswered pass
//   - account-machine/src/machine-update.ts, machine-bootstrap.ts, host.ts: an update, its way back, its recovery
//   - cli/src/index.ts: gitspace machine start and stop
//
// Every release is its own code on both sides, so a switch between two of them runs the old and the new behaviour as a
// real one does: an update runs in the updater of the release it goes to, and an object answers with its own code.
//   REFUSES  its Worker answers a machine "finishing an update" while the catalog runs an older release
//   WAITS    its machine asks an unanswered account again; its updater repeats the way back and counts unanswered starts
//   LATE     its account selects the machines once the Worker runs, and puts the Worker selection back otherwise
//   BROKEN   its machine code cannot start on these machines
//
// A machine that is busy, idle, asleep or offline only does its next step later: a notice it has not acted on stays due,
// as the relay delivers every topic when it connects again. So any delay of a step stands for all four.
//
// FAULTS bounds what fails by itself: an unanswered request, a lost answer, a refused roll-back, a transfer that ran out
// of retries, a wait that ran out. ACTS bounds what comes from outside: a stop by hand, a power cut, an updater killed.
// Starting by hand is free. `quiet` is a state in which nothing is left to happen without another fault or act; the
// properties about the end are read there.
//
// Left out: launches to machines alone or to the web app alone, computers without a portable build, the page's own
// version (it only sends the launch), what a workspace does during the window (its object is here only as one that
// restarts late), work held or lost by a stop, clocks, disk space, releases older than two back, and hosts older than
// complete-host updates.

module release_switch {
  const MACHINES: Set[str]
  const RELEASES: Set[int]
  const START: int
  const REFUSES: Set[int]
  const WAITS: Set[int]
  const LATE: Set[int]
  const BROKEN: Set[int]
  const LAUNCHES: int
  const FAULTS: int
  const ACTS: int
  const OVERLAP: bool       // two builders: a launch while another runs
  const KILLS: bool         // an updater ends in the middle (memory, a killed session)
  const POWER: bool         // power cuts
  const HARM: bool          // a power cut damages the files of the update, or another process gets the updater's pid
  const AUTHORIZED: bool    // host.ts: a successor starts only while the update names it
  const FIXES: Set[str]     // in the code since rc.131: "wait", "own", "watch"; proposed: "interrupted", "transfer", "nudge",
                            // "recovery", "select", "one-launch"

  type Machine = {
    on: bool,               // its person wants it running: false after a stop or a power cut, until a start by hand
    host: str,              // "off" | "starting" | "waiting" for the account | "up"
    code: int,              // the release of that host
    sel: int,               // host-selection.json
    nudge: bool,            // a pass is due
    again: bool,            // an unanswered pass is repeated
    target: int,            // the release a pass read and now fetches, 0 for none
    upd: str,               // machine-update.json: "none" | "prepared" | "start" | "back"
    from: int, to: int,
    alive: bool,            // the updater runs
    fail: int,              // machine-update-failure.json: the release, 0 for none
    count: int,             // unanswered starts in a row; 3 is a failure
    fresh: bool,            // recorded after the release's latest launch to machines
    temp: Set[int],         // ghost: releases failed here for a reason that passes
    harmed: bool,           // the files of the update or the pid it names do not hold after a power cut
    orphan: bool,           // a successor its updater started and ended before it recorded
    two: bool               // ghost: two hosts served at once
  }
  type Account = {
    script: int,            // the uploaded Worker
    prev: int,              // the Worker some requests still reach, 0 for none
    active: int,            // the last Worker the platform found healthy
    objs: str -> int,       // the release each object runs
    swap: int, stage: str,  // the swap holding the lease: "none" | "upload" | "probe"
    answers: Set[(int, bool)],
    selW: int, selM: int,
    hold: int, holdPrev: int, // worker_launch
    launch: int, launching: str, // latest_launch: "none" | "running" | "done" | "failed"
    st: int -> str,         // record.status.worker
    failed: str -> Set[int],
    ran: str -> int,
    base: int               // default_release: what Back to default launches and a new computer installs
  }
  var a: Account
  var ms: str -> Machine
  var launches: int
  var faults: int
  var acts: int

  val OBJECTS = Set("catalog", "releases", "workspace")

  action init = all {
    a' = { script: START, prev: 0, active: START, objs: OBJECTS.mapBy(o => START), swap: 0, stage: "none", answers: Set(),
      selW: START, selM: START, hold: 0, holdPrev: 0, launch: START, launching: "done", st: RELEASES.mapBy(r => if (r == START) "applied" else "skipped"),
      failed: MACHINES.mapBy(m => Set()), ran: MACHINES.mapBy(m => START), base: START },
    ms' = MACHINES.mapBy(m => { on: true, host: "up", code: START, sel: START, nudge: false, again: false, target: 0, upd: "none", from: 0, to: 0,
      alive: false, fail: 0, count: 0, fresh: false, temp: Set(), harmed: false, orphan: false, two: false }),
    launches' = 0, faults' = 0, acts' = 0,
  }

  // ---- the account ----

  type Both = { a: Account, ms: str -> Machine }

  /** A notice: a machine whose update is under way refuses it (its host answers 503) and nothing sends it again. */
  pure def told(machines: str -> Machine): str -> Machine =
    machines.keys().mapBy(m => { val k = machines.get(m) if (k.host == "up" and k.upd == "none") { ...k, nudge: true } else k })
  /** A release selected for every part with its Worker applied becomes the default. */
  pure def promoted(b: Both, r: int): Both =
    if (b.a.st.get(r) == "applied" and b.a.selW == r and b.a.selM == r) { ...b, a: { ...b.a, base: r } } else b
  /** Selects `r` for the machines, asking those that failed it to try again. */
  pure def selected(b: Both, r: int): Both = promoted({
    a: { ...b.a, selM: r, failed: b.a.failed.keys().mapBy(m => b.a.failed.get(m).exclude(Set(r))) },
    ms: told(b.ms.keys().mapBy(m => { val k = b.ms.get(m) { ...k, temp: k.temp.exclude(Set(r)), fresh: k.fresh and k.fail != r } }))
  }, r)
  pure def live(b: Both, r: int): Both = {
    val x = { ...b.a, st: b.a.st.set(r, "applied") }
    if (x.hold != r) promoted({ ...b, a: x }, r) else selected({ ...b, a: { ...x, hold: 0, holdPrev: 0, selW: r } }, r)
  }
  pure def ended(x: Account, r: int, how: str): Account = if (x.launch == r and x.launching == "running") { ...x, launching: how } else x
  /** LATE: what a read of the status, or the new Worker's object, learns from the platform. */
  pure def runs(b: Both): Both = {
    val r = b.a.active
    if (b.a.hold != r and not(b.a.st.get(r) == "pending" and b.a.selW == r)) b
    else { val l = live(b, r) { ...l, a: if (l.a.launch == r) { ...l.a, launching: "done" } else l.a } }
  }
  /** A read of the status, by a page or a machine. */
  pure def looked(b: Both): Both =
    if (LATE.contains(b.a.objs.get("releases"))) runs(b)
    else if (b.a.active == b.a.selW and b.a.st.get(b.a.active) == "pending") promoted({ ...b, a: { ...b.a, st: b.a.st.set(b.a.active, "applied") } }, b.a.active)
    else b

  action become(b: Both): bool = all { a' = b.a, ms' = b.ms }
  action account(x: Account): bool = all { a' = x, ms' = ms }
  action free = all { launches' = launches, faults' = faults, acts' = acts }
  action fault = all { faults < FAULTS, faults' = faults + 1, launches' = launches, acts' = acts }
  action act = all { acts < ACTS, acts' = acts + 1, launches' = launches, faults' = faults }

  /** A person launches `r` to every part: a published release, Back to default, or a build. */
  action launch = {
    nondet r = RELEASES.oneOf()
    val late = LATE.contains(a.objs.get("releases"))
    val busy = a.stage != "none"
    val started = { ...a, launch: r, launching: "running", st: a.st.set(r, "pending"),
      swap: if (busy) a.swap else r, stage: if (busy) a.stage else "upload", answers: if (busy) a.answers.union(Set((r, false))) else a.answers }
    all {
      launches < LAUNCHES,
      a.launching != "running" or (OVERLAP and not(FIXES.contains("one-launch"))),
      if (late) become({ a: { ...started, selW: r, hold: r, holdPrev: if (a.hold != 0 and a.hold == a.selW) a.holdPrev else a.selW }, ms: ms })
      else become(selected({ a: { ...started, selW: r }, ms: ms }, r)),
      launches' = launches + 1, faults' = faults, acts' = acts,
    }
  }
  action refuse = all { a.stage == "upload", account({ ...a, swap: 0, stage: "none", answers: a.answers.union(Set((a.swap, false))) }), free }
  action upload = all { a.stage == "upload", account({ ...a, stage: "probe", prev: if (a.script == a.swap) a.prev else a.script, script: a.swap }), free }
  action healthy = all { a.stage == "probe", account({ ...a, swap: 0, stage: "none", active: a.swap, answers: a.answers.union(Set((a.swap, true))) }), free }
  action rollBack = all { a.stage == "probe",
    account({ ...a, swap: 0, stage: "none", prev: if (a.active == a.script) a.prev else a.script, script: a.active, answers: a.answers.union(Set((a.swap, false))) }), free }
  /** The Worker answers now, and the platform still records the one before. */
  action rollBackRefused = all { a.stage == "probe", a.active != a.swap, account({ ...a, swap: 0, stage: "none", answers: a.answers.union(Set((a.swap, false))) }), fault }
  action settle = all { a.prev != 0, account({ ...a, prev: 0 }), free }

  action answer = {
    nondet got = a.answers.oneOf()
    val r = got._1
    val x = { ...a, answers: a.answers.exclude(Set(got)) }
    val late = LATE.contains(a.objs.get("releases"))
    all {
      a.answers != Set(), free,
      if (got._2) {
        val l = live({ a: x, ms: ms }, r)
        // Proposed "select": the Worker that launched asks for the other targets by the launch every release knows.
        val s = if (FIXES.contains("select") and l.a.selM != r and l.a.selW == r) selected(l, r) else l
        become({ ...s, a: ended(s.a, r, "done") })
      } else {
        val back = if (late and x.hold == r) { ...x, selW: if (x.selW == r) x.holdPrev else x.selW, hold: if (x.holdPrev == r) 0 else r } else x
        account(ended({ ...back, st: back.st.set(r, "failed") }, r, "failed"))
      }
    }
  }
  action answerLost = { nondet got = a.answers.oneOf() all { a.answers != Set(), account({ ...a, answers: a.answers.exclude(Set(got)) }), fault } }
  /** A person ends a launch whose answer never came. */
  action discard = all { a.launching == "running", a.stage == "none", a.answers == Set(), account({ ...a, launching: "failed" }), free }

  /** An object starts again on the Worker's release. The release object then settles the launch of its own release. */
  action objectRestarts = {
    nondet o = OBJECTS.oneOf()
    val x = { ...a, objs: a.objs.set(o, a.script) }
    all {
      a.objs.get(o) != a.script, free,
      if (o != "releases") account(x)
      else if (LATE.contains(a.script)) become({ val b = if (a.active == a.script) runs({ a: x, ms: ms }) else { a: x, ms: ms } { ...b, ms: told(b.ms) } })
      else if (x.launching == "running" and x.launch == a.script) become(promoted({ a: { ...x, launching: "done", st: x.st.set(a.script, "applied") }, ms: told(ms) }, a.script))
      else become({ a: x, ms: told(ms) })
    }
  }
  action look = { val b = looked({ a: a, ms: ms }) all { b != { a: a, ms: ms }, become(b), free } }

  // ---- a machine ----

  /** Whether the Worker `w` refuses a machine for the moment. */
  def refuses(w: int): bool = REFUSES.contains(w) and a.objs.get("catalog") < w
  val workers = Set(a.script, a.prev).exclude(Set(0))
  action machine(m: str, k: Machine): bool = all { a' = a, ms' = ms.set(m, k) }

  pure def failedOn(k: Machine, count: int, passes: bool): Machine =
    { ...k, fail: k.to, count: count, fresh: true, temp: if (passes) k.temp.union(Set(k.to)) else k.temp }
  pure def goesBack(k: Machine): Machine = { ...k, upd: "back", host: "starting", code: k.from, sel: k.from }
  /** The release whose updater runs: up to rc.130 the one the update goes to; with "own" the one that runs. */
  pure def updaterOf(k: Machine): int = if (FIXES.contains("own") and WAITS.contains(k.from)) k.from else k.to
  /** "watch": a host of a release in WAITS while an update is pending whose updater is gone. */
  pure def watches(k: Machine): bool =
    FIXES.contains("watch") and WAITS.contains(k.code) and k.upd != "none" and not(k.alive) and k.host != "off"

  /** The start of a host asks the account: answered, or not, for a moment (`gone`). */
  action start(m: str): bool = {
    val k = ms.get(m)
    nondet w = workers.oneOf()
    nondet gone = Set(true, false).oneOf()
    // By hand, its person is told. "watch": a host that fails while no updater runs has another one go back.
    val dies = if (watches(k)) goesBack({ ...failedOn(k, 3, false), alive: true }) else { ...k, host: "off", on: if (k.upd == "none") false else k.on }
    all {
      Set("starting", "waiting").contains(k.host),
      if (gone) fault else free,
      if (BROKEN.contains(k.code)) machine(m, dies)
      else if (gone or refuses(w)) machine(m, if (WAITS.contains(k.code)) { ...k, host: "waiting" } else { ...dies, temp: if (k.upd == "start") k.temp.union(Set(k.code)) else k.temp })
      else machine(m, { ...k, host: "up", nudge: k.upd == "none" })
    }
  }
  /** One pass of the follower: it reports what runs here and what failed, and reads what to run. */
  action pass(m: str): bool = {
    val k = ms.get(m)
    nondet w = workers.oneOf()
    nondet gone = Set(true, false).oneOf()
    all {
      k.host == "up", k.upd == "none", k.nudge or k.again, k.target == 0,
      if (gone) fault else free,
      if (gone or refuses(w)) machine(m, { ...k, nudge: false, again: WAITS.contains(k.code) })
      else {
        val b = looked({ a: a, ms: ms })
        val j = b.ms.get(m)
        val x = { ...b.a, ran: b.a.ran.set(m, k.code),
          failed: if (j.fail != 0 and j.fresh and (j.count >= 3 or not(WAITS.contains(k.code)))) b.a.failed.set(m, b.a.failed.get(m).union(Set(j.fail))) else b.a.failed }
        become({ a: x, ms: b.ms.set(m, { ...j, nudge: false, again: false, target: if (x.selM != k.code and not(x.failed.get(m).contains(x.selM))) x.selM else 0 }) })
      }
    }
  }
  /** What the pass read is here, and the host hands over to the updater of the release. */
  action begin(m: str): bool = {
    val k = ms.get(m)
    all { k.host == "up", k.upd == "none", k.target != 0,
      machine(m, { ...k, target: 0, upd: "prepared", from: k.code, to: k.target, alive: true, harmed: false }), free }
  }
  /** The files did not come within the transfer's retries, while the account answers. */
  action transferFails(m: str): bool = {
    val k = ms.get(m)
    all { k.host == "up", k.upd == "none", k.target != 0, fault,
      if (FIXES.contains("transfer")) machine(m, { ...k, target: 0, again: true })
      else all { a' = { ...a, failed: a.failed.set(m, a.failed.get(m).union(Set(k.target))) }, ms' = ms.set(m, { ...k, target: 0, temp: k.temp.union(Set(k.target)) }) } }
  }

  action updater(m: str): bool = {
    val k = ms.get(m)
    all { k.upd != "none", k.alive, free,
      if (k.upd == "prepared") machine(m, { ...k, upd: "start", host: "starting", code: k.to, nudge: false, again: false, target: 0 })
      else if (k.upd == "start" and k.host == "up") machine(m, { ...k, upd: "none", alive: false, sel: k.to, nudge: true })
      else if (k.upd == "start" and k.host == "off") machine(m, goesBack(failedOn(k, 3, false)))
      else if (k.upd == "back" and k.host == "up") machine(m, { ...k, upd: "none", alive: false, nudge: true })
      else all { k.upd == "back", k.host == "off",
        if (WAITS.contains(updaterOf(k))) machine(m, { ...k, host: "starting" }) else machine(m, { ...k, alive: false }) }
    }
  }
  /** The running machine did not acknowledge in 30 s: the update ends before it stopped anything. */
  action updateRefused(m: str): bool = {
    val k = ms.get(m)
    all { k.upd == "prepared", k.alive, k.host == "up", fault,
      machine(m, { ...failedOn(k, if (FIXES.contains("transfer")) 1 else 3, true), upd: "none", alive: false, nudge: FIXES.contains("nudge") }) }
  }
  /** A start waited for as long as its updater allows. The way back has no limit in an updater of WAITS. */
  action waitEnds(m: str): bool = {
    val k = ms.get(m)
    val count = if (k.fail == k.to and k.count < 3) k.count + 1 else 1
    all { k.alive, k.host == "waiting", fault,
      if (k.upd == "start") machine(m, goesBack(failedOn(k, if (WAITS.contains(updaterOf(k))) count else 3, true)))
      else all { k.upd == "back", not(WAITS.contains(updaterOf(k))), machine(m, { ...k, alive: false }) } }
  }
  /** Between a host's end and the next start, an updater without "wait" can end without a word. */
  action updaterVanishes(m: str): bool = {
    val k = ms.get(m)
    all { Set("start", "back").contains(k.upd), k.alive, k.host == "off", not(FIXES.contains("wait") and WAITS.contains(updaterOf(k))), fault,
      machine(m, { ...k, alive: false }) }
  }

  action updaterKilled(m: str): bool = {
    val k = ms.get(m)
    nondet unrecorded = Set(true, false).oneOf()
    all { KILLS, k.upd != "none", k.alive, act,
      machine(m, { ...k, alive: false, orphan: unrecorded and k.host == "starting", host: if (unrecorded and k.host == "starting") "off" else k.host }) }
  }
  /** "watch": once the host serves, another updater finishes the update; one that waits for the account goes on waiting.
   * The host an update was to replace drops the update when nothing was stopped, and its machine reports it. */
  action updaterReplaced(m: str): bool = {
    val k = ms.get(m)
    all { watches(k), k.host == "up", free,
      if (k.upd == "prepared") machine(m, { ...failedOn(k, 3, true), upd: "none", nudge: true }) else machine(m, { ...k, alive: true }) }
  }
  /** A successor nobody recorded: it ends, or without the check it serves beside whatever else does. */
  action orphanEnds(m: str): bool = {
    val k = ms.get(m)
    all { k.orphan, free, machine(m, { ...k, orphan: false, two: k.two or (not(AUTHORIZED) and k.host == "up") }) }
  }
  action powerCut(m: str): bool = {
    val k = ms.get(m)
    nondet harm = Set(true, false).oneOf()
    all { POWER, k.host != "off" or k.alive, act,
      machine(m, { ...k, on: false, host: "off", alive: false, nudge: false, again: false, target: 0, orphan: false, harmed: harm and HARM and k.upd != "none" }) }
  }
  action stopByHand(m: str): bool = {
    val k = ms.get(m)
    all { k.on, act, machine(m, { ...k, on: false, host: "off", alive: false, nudge: false, again: false, target: 0 }) }
  }
  action startByHand(m: str): bool = {
    val k = ms.get(m)
    all { k.host == "off", not(k.alive), not(k.on) or k.upd != "none", free,
      if (k.upd == "none") machine(m, { ...k, on: true, host: "starting", code: k.sel })
      else if (k.harmed and not(FIXES.contains("recovery"))) all { not(k.on), machine(m, { ...k, on: true }) }
      else if (k.upd == "prepared" and not(k.harmed)) machine(m, { ...k, on: true, alive: true, upd: "start", host: "starting", code: k.to })
      // bootstrap: an interrupted activation goes back, and its release is recorded as failed.
      else if (k.upd == "back" and k.fail == k.to) machine(m, goesBack({ ...k, on: true, alive: true, harmed: false }))
      else machine(m, goesBack({ ...failedOn(k, if (FIXES.contains("interrupted")) 1 else 3, true), on: true, alive: true, harmed: false })) }
  }

  action step = any {
    launch, refuse, upload, healthy, rollBack, rollBackRefused, settle, answer, answerLost, discard, objectRestarts, look,
    { nondet m = MACHINES.oneOf() any { start(m), pass(m), begin(m), transferFails(m), updater(m), updateRefused(m), waitEnds(m),
      updaterVanishes(m), updaterKilled(m), updaterReplaced(m), orphanEnds(m), powerCut(m), stopByHand(m), startByHand(m) } }
  }

  // ---- what must hold ----

  val accountQuiet = a.stage == "none" and a.answers == Set() and a.prev == 0 and OBJECTS.forall(o => a.objs.get(o) == a.script)
    and looked({ a: a, ms: ms }) == { a: a, ms: ms }
  def machineQuiet(m: str): bool = { val k = ms.get(m)
    not(k.nudge) and not(k.again) and k.target == 0 and not(k.alive) and not(k.orphan) and Set("off", "up").contains(k.host) and not(watches(k)) }
  val quiet = accountQuiet and MACHINES.forall(m => machineQuiet(m))
  def serves(m: str): bool = { val k = ms.get(m) k.host == "up" and k.upd == "none" }

  /** A machine its person wants running serves in the end, also after a start by hand. */
  val machinesRun = quiet implies MACHINES.forall(m => ms.get(m).on implies serves(m))
  /** No release is failed on a machine for a reason that passes, while the account asks the machine to run it. */
  val noTemporaryIsFinal = quiet implies MACHINES.forall(m => not(ms.get(m).temp.contains(a.selM) and a.failed.get(m).contains(a.selM)))
  /** Machines are asked to run the release of the Worker that answers: a refused or rolled-back launch moves none. */
  val machinesFollowTheWorker = quiet implies a.selM == a.script
  /** The account names the Worker that runs, and no launch runs for good. */
  val accountKnowsItsWorker = quiet implies a.selW == a.script
  /** The release of the Worker that answers is not shown as failed, or as still being applied. */
  val workerStatusIsTrue = quiet implies a.st.get(a.script) == "applied"
  /** Back to default, and a new computer, never get a release whose Worker was refused or rolled back. */
  val defaultRuns = quiet implies a.st.get(a.base) != "failed" or a.base == a.script
  val launchesEnd = quiet implies a.launching != "running"
  /** What the account says of a serving machine is so: what it runs, and an update under way is one. */
  val statusIsTrue = quiet implies MACHINES.forall(m => serves(m) implies
    a.ran.get(m) == ms.get(m).code and (a.selM == ms.get(m).code or a.failed.get(m).contains(a.selM)))
  val oneHost = MACHINES.forall(m => not(ms.get(m).two))

  val all_safe = machinesRun and noTemporaryIsFinal and machinesFollowTheWorker and accountKnowsItsWorker and workerStatusIsTrue and defaultRuns
    and launchesEnd and statusIsTrue and oneHost

  // States the runs must reach, or the properties above say little: each is violated by some run.
  val never_quietAfterSwitch = not(quiet and a.script != START and MACHINES.forall(m => ms.get(m).code == a.script))
  val never_wentBack = MACHINES.forall(m => not(serves(m) and ms.get(m).fail != 0))
  val never_waited = MACHINES.forall(m => ms.get(m).host != "waiting")
  val never_rolledBack = not(quiet and launches > 0 and a.st.keys().exists(r => a.st.get(r) == "failed"))
}

// Releases: 1 stands for rc.128 and rc.129, 2 for rc.130, 3 and 4 for the ones after it. Explored completely, with
// `quint verify --backend tlc --main <module> --invariant <property>`; `quint run` also finds the violations.

/** The known failure: machines of 1 follow the launch of 2, and nothing is left running. machinesRun: violated. */
module release_switch_rc130_buggy {
  import release_switch(MACHINES = Set("m"), RELEASES = Set(1, 2), START = 1, REFUSES = Set(2), WAITS = Set(), LATE = Set(), BROKEN = Set(),
    LAUNCHES = 1, FAULTS = 0, ACTS = 0, OVERLAP = false, KILLS = false, POWER = false, HARM = false, AUTHORIZED = true, FIXES = Set()).*
}
/** Up to the release after rc.130, which does not start: its updater can end before it goes back. machinesRun: violated. */
module release_switch_up_buggy {
  import release_switch(MACHINES = Set("m"), RELEASES = Set(1, 3), START = 1, REFUSES = Set(2), WAITS = Set(3, 4), LATE = Set(), BROKEN = Set(3),
    LAUNCHES = 1, FAULTS = 2, ACTS = 0, OVERLAP = false, KILLS = false, POWER = false, HARM = false, AUTHORIZED = true, FIXES = Set()).*
}
/** Back to a former release while the account does not answer: that release's updater gives up while the machine it
 * started again still waits, or ends before it goes back. machinesRun: violated, also with "watch" alone. */
module release_switch_back_buggy {
  import release_switch(MACHINES = Set("m"), RELEASES = Set(1, 3), START = 3, REFUSES = Set(2), WAITS = Set(3, 4), LATE = Set(), BROKEN = Set(),
    LAUNCHES = 1, FAULTS = 3, ACTS = 0, OVERLAP = false, KILLS = false, POWER = false, HARM = false, AUTHORIZED = true, FIXES = Set()).*
}
/** Both with the updater's wait, the running release's updater, and hosts that replace one that is gone. machinesRun and
 * oneHost: hold. */
module release_switch_up_fixed {
  import release_switch(MACHINES = Set("m"), RELEASES = Set(1, 3), START = 1, REFUSES = Set(2), WAITS = Set(3, 4), LATE = Set(), BROKEN = Set(3),
    LAUNCHES = 1, FAULTS = 2, ACTS = 0, OVERLAP = false, KILLS = false, POWER = false, HARM = false, AUTHORIZED = true, FIXES = Set("wait", "own", "watch")).*
}
module release_switch_back_fixed {
  import release_switch(MACHINES = Set("m"), RELEASES = Set(1, 3), START = 3, REFUSES = Set(2), WAITS = Set(3, 4), LATE = Set(), BROKEN = Set(),
    LAUNCHES = 1, FAULTS = 3, ACTS = 0, OVERLAP = false, KILLS = false, POWER = false, HARM = false, AUTHORIZED = true, FIXES = Set("wait", "own", "watch")).*
}
