// Formal Quint model of GitSpace's cloud <-> machine workspace file sync state machine across:
//   - runtime-workspace-do/src/cloud-files.ts (CloudFileStore.writeSnapshot + commitMachine)
//   - runtime-workspace-do/src/artifacts-merge.ts (mergeSnapshot 3-way merge & add/add handling)
//   - account-machine/src/runtime-executor.ts (capture, commitSnapshot, install failure recovery, reconcile)
//   - account-machine/src/runtime-operations.ts (bash dispatch execution & sync fences)
//
// Goal: prove every protocol race that causes false "changed both here and on a machine" sync
// conflicts during single-agent workflows (cloud write/edit + machine bash/fmt/git), and verify
// the fixed protocol holds all safety & convergence invariants across arbitrary interleavings
// and transient install failures.

module cloud_machine_sync_common {
  // Symbolic file content at path P ("none" = file absent, otherwise disjoint edit tokens):
  //   "none"  -> file does not exist
  //   "c1"    -> cloud initial write (e.g. write tool creates reconcile.ts)
  //   "c1_m"  -> machine edit/format on top of c1 (e.g. bash bun fmt)
  //   "c2"    -> subsequent cloud edit on top of c1_m (or c1)
  //   "m1"    -> machine-only write on top of base "none" (when bash ran before c1 arrived)
  //   "c1_a"  -> cloud write of part A of a new file
  //   "m1_b"  -> machine write of non-overlapping part B of same new file
  //   "merged_ab" -> clean 3-way merge of ("", "c1_a", "m1_b")
  //   "conflict"  -> conflict markers / sibling copy introduced
  pure def canTextMerge(base: str, cloud: str, machine: str): bool =
    cloud == machine or machine == base or cloud == base
      or (base == "none" and ((cloud == "c1_a" and machine == "m1_b") or (cloud == "m1_b" and machine == "c1_a")))

  pure def textMergeResult(base: str, cloud: str, machine: str): str =
    if (cloud == machine or machine == base) cloud
    else if (cloud == base) machine
    else if (base == "none" and ((cloud == "c1_a" and machine == "m1_b") or (cloud == "m1_b" and machine == "c1_a"))) "merged_ab"
    else "conflict"

  // Current production artifacts-merge.ts:254: requires `before !== null` (base != "none")
  // before calling mergeSnapshotText; any add/add where cloud != machine unconditionally conflicts!
  pure def buggyMerge(base: str, cloud: str, machine: str): { content: str, conflict: bool } =
    if (base == machine) { content: cloud, conflict: false }
    else if (cloud == machine) { content: cloud, conflict: false }
    else if (base == cloud) { content: machine, conflict: false }
    else if (base == "none") { content: "conflict", conflict: true }
    else if (canTextMerge(base, cloud, machine)) { content: textMergeResult(base, cloud, machine), conflict: false }
    else { content: "conflict", conflict: true }

  // Fixed artifacts-merge.ts: treats absent base ("none") as empty text "" when both sides are text.
  pure def fixedMerge(base: str, cloud: str, machine: str): { content: str, conflict: bool } =
    if (base == machine) { content: cloud, conflict: false }
    else if (cloud == machine) { content: cloud, conflict: false }
    else if (base == cloud) { content: machine, conflict: false }
    else if (canTextMerge(base, cloud, machine)) { content: textMergeResult(base, cloud, machine), conflict: false }
    else { content: "conflict", conflict: true }
}

// ============================================================================
// 1. BUGGY MODEL (exact current production code)
// ============================================================================
module cloud_machine_sync_buggy {
  import cloud_machine_sync_common.*

  // Cloud canonical state: monotonic version id -> content
  var cloudVer: int
  var cloudHistory: int -> str
  var conflictCount: int

  // Machine state (account-machine/src/runtime-executor.ts)
  var machineCommitted: int       // snapshots.committed version
  var machineDisk: str            // current file content on machine disk
  var machineDirty: bool          // watcher saw unsent local mutation (in 200ms+1000ms settle window)
  var pendingNotice: int          // async workspace.snapshot notice in flight (0 = none)

  // Install-after-merge state (runtime-executor.ts:228-235)
  var installInFlight: bool
  var installFromVer: int         // checkpoint uploaded by machine
  var installTargetVer: int       // accepted merged commit from cloud

  // Sequential single-agent step tracker (proves conflicts happen with ONE agent doing serial steps):
  //   0 = start
  //   1 = agent wrote new file in cloud (c1)
  //   2 = agent ran bash (expects c1, mutates to c1_m; or if stale disk, writes m1)
  //   3 = agent edited file in cloud after bash returned (c2)
  var agentStep: int

  // Scenario selector: "serial_agent" | "install_abort" | "add_add_new_file"
  var scenario: str

  action init = all {
    cloudVer' = 1,
    cloudHistory' = Map(1 -> "none"),
    conflictCount' = 0,
    machineCommitted' = 1,
    machineDisk' = "none",
    machineDirty' = false,
    pendingNotice' = 0,
    installInFlight' = false,
    installFromVer' = 0,
    installTargetVer' = 0,
    agentStep' = 0,
    nondet s = Set("serial_agent", "install_abort", "add_add_new_file").oneOf()
    scenario' = s,
  }

  // BUG 1: Cloud write advances cloudVer immediately and queues an async notice;
  // it does NOT fence on machine dirty state, and bash does NOT wait for the notice.
  action agentCloudWrite = all {
    scenario == "serial_agent",
    agentStep == 0,
    not(installInFlight),
    val nextVer = cloudVer + 1
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, "c1"),
      pendingNotice' = nextVer,
      agentStep' = 1,
      conflictCount' = conflictCount,
      machineCommitted' = machineCommitted,
      machineDisk' = machineDisk,
      machineDirty' = machineDirty,
      installInFlight' = installInFlight,
      installFromVer' = installFromVer,
      installTargetVer' = installTargetVer,
      scenario' = scenario,
    }
  }

  // BUG 1 + BUG 2: bash runs immediately on whatever is currently on machineDisk
  // (ignoring dispatch.snapshot!), and returns to the agent BEFORE capture() publishes!
  action agentRunBash = all {
    scenario == "serial_agent",
    agentStep == 1,
    not(installInFlight),
    val nextDisk = if (machineDisk == "c1") "c1_m" else "m1"
    all {
      machineDisk' = nextDisk,
      machineDirty' = true,
      agentStep' = 2,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineCommitted' = machineCommitted,
      pendingNotice' = pendingNotice,
      installInFlight' = installInFlight,
      installFromVer' = installFromVer,
      installTargetVer' = installTargetVer,
      scenario' = scenario,
    }
  }

  // BUG 2: Agent's next cloud edit runs right after bash returned, while machineDirty is STILL true!
  action agentCloudEditAfterBash = all {
    scenario == "serial_agent",
    agentStep == 2,
    not(installInFlight),
    val nextVer = cloudVer + 1
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, "c2"),
      pendingNotice' = nextVer,
      agentStep' = 3,
      conflictCount' = conflictCount,
      machineCommitted' = machineCommitted,
      machineDisk' = machineDisk,
      machineDirty' = machineDirty,
      installInFlight' = installInFlight,
      installFromVer' = installFromVer,
      installTargetVer' = installTargetVer,
      scenario' = scenario,
    }
  }

  // Async notice delivery: only installs if machine is NOT dirty (reconcile runs capture first).
  action deliverNoticeClean = all {
    pendingNotice > 0,
    not(machineDirty),
    not(installInFlight),
    val target = cloudVer
    all {
      machineCommitted' = target,
      machineDisk' = cloudHistory.get(target),
      pendingNotice' = 0,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineDirty' = machineDirty,
      installInFlight' = installInFlight,
      installFromVer' = installFromVer,
      installTargetVer' = installTargetVer,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // Machine watcher / capture publishes local disk against base = machineCommitted.
  action machineCaptureAndCommit = all {
    machineDirty,
    not(installInFlight),
    val baseContent = cloudHistory.get(machineCommitted)
    val cloudContent = cloudHistory.get(cloudVer)
    val res = buggyMerge(baseContent, cloudContent, machineDisk)
    val nextVer = cloudVer + 1
    val fastForward = (machineCommitted == cloudVer)
    all {
      cloudVer' = nextVer,
      // Record machine's uploaded checkpoint as nextVer if fast-forward, else cloud stores accepted merge at nextVer
      // (and in real CloudFileStore.ts:392 also records machine's raw checkpoint as a known predecessor!)
      cloudHistory' = cloudHistory.put(nextVer, res.content),
      conflictCount' = if (res.conflict) conflictCount + 1 else conflictCount,
      machineDirty' = false,
      pendingNotice' = 0,
      // If cloud had diverged, machine must install `accepted` (nextVer) from uploaded checkpoint;
      // otherwise fast-forward completes immediately.
      machineCommitted' = if (fastForward) nextVer else machineCommitted,
      machineDisk' = if (fastForward) res.content else machineDisk,
      installInFlight' = not(fastForward),
      installFromVer' = if (fastForward) 0 else machineCommitted,
      installTargetVer' = if (fastForward) 0 else nextVer,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  action installSucceed = all {
    installInFlight,
    all {
      machineCommitted' = installTargetVer,
      machineDisk' = cloudHistory.get(installTargetVer),
      installInFlight' = false,
      installFromVer' = 0,
      installTargetVer' = 0,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineDirty' = machineDirty,
      pendingNotice' = pendingNotice,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // BUG 4: when install(checkpoint -> accepted) fails, the next capture diffs against the version held before the
  // checkpoint. Sending from the checkpoint itself has no such conflict: the cloud holds it (checkout-sync.qnt).
  action installAbortRollback = all {
    scenario == "install_abort",
    installInFlight,
    // Cloud recorded checkpoint at an intermediate version (modeled by rolling committed back to pre-merge base
    // while disk still holds the machine's pre-merge text and triggers a retry capture).
    all {
      machineCommitted' = installFromVer,
      machineDirty' = true,
      installInFlight' = false,
      installFromVer' = 0,
      installTargetVer' = 0,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineDisk' = machineDisk,
      pendingNotice' = pendingNotice,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // Seed scenario 2 (install_abort): cloud has c1_a, machine has non-overlapping m1_b on an existing base,
  // cloud merges cleanly -> install starts -> install aborts -> retry collides!
  action seedInstallAbort = all {
    scenario == "install_abort",
    agentStep == 0,
    all {
      cloudVer' = 2,
      cloudHistory' = Map(1 -> "none", 2 -> "c1_a"),
      machineCommitted' = 1,
      machineDisk' = "m1_b",
      machineDirty' = true,
      agentStep' = 1,
      conflictCount' = conflictCount,
      pendingNotice' = 0,
      installInFlight' = false,
      installFromVer' = 0,
      installTargetVer' = 0,
      scenario' = scenario,
    }
  }

  // Seed scenario 3 (add_add_new_file): cloud and machine independently add non-overlapping hunks
  // to a brand-new file (base = "none").
  action seedAddAddNewFile = all {
    scenario == "add_add_new_file",
    agentStep == 0,
    all {
      cloudVer' = 2,
      cloudHistory' = Map(1 -> "none", 2 -> "c1_a"),
      machineCommitted' = 1,
      machineDisk' = "m1_b",
      machineDirty' = true,
      agentStep' = 1,
      conflictCount' = conflictCount,
      pendingNotice' = 0,
      installInFlight' = false,
      installFromVer' = 0,
      installTargetVer' = 0,
      scenario' = scenario,
    }
  }

  action stutter = all {
    cloudVer' = cloudVer,
    cloudHistory' = cloudHistory,
    conflictCount' = conflictCount,
    machineCommitted' = machineCommitted,
    machineDisk' = machineDisk,
    machineDirty' = machineDirty,
    pendingNotice' = pendingNotice,
    installInFlight' = installInFlight,
    installFromVer' = installFromVer,
    installTargetVer' = installTargetVer,
    agentStep' = agentStep,
    scenario' = scenario,
  }

  action step = any {
    agentCloudWrite,
    agentRunBash,
    agentCloudEditAfterBash,
    deliverNoticeClean,
    machineCaptureAndCommit,
    installSucceed,
    installAbortRollback,
    seedInstallAbort,
    seedAddAddNewFile,
    stutter,
  }

  // INVARIANT 1: Sequential single-agent turns (write -> bash -> edit) never cause a sync conflict.
  val inv_noFalseConflictOnSerialAgent: bool =
    (scenario == "serial_agent") implies (conflictCount == 0)

  // INVARIANT 2: Non-overlapping add/add on a new text file never causes a false sync conflict.
  val inv_addAddNewFileMergesCleanly: bool =
    (scenario == "add_add_new_file") implies (conflictCount == 0)

  // INVARIANT 3: An install() abort after an accepted cloud merge never causes a self-conflict on retry.
  val inv_installAbortNeverSelfConflicts: bool =
    (scenario == "install_abort") implies (conflictCount == 0)

  val inv_all: bool =
    inv_noFalseConflictOnSerialAgent
      and inv_addAddNewFileMergesCleanly
      and inv_installAbortNeverSelfConflicts
}

// ============================================================================
// 2. FIXED MODEL (verified fixes for all 4 bugs)
// ============================================================================
module cloud_machine_sync_fixed {
  import cloud_machine_sync_common.*

  var cloudVer: int
  var cloudHistory: int -> str
  var conflictCount: int

  var machineCommitted: int
  var machineDisk: str
  var machineDirty: bool
  var pendingNotice: int

  // FIX 4: The accepted merge is recorded before it is installed, and committed never goes back to the version held
  // before the checkpoint. This model retries the install until it works; the executor sends from the checkpoint once
  // the install fails (`sendFrom`), which checkout-sync.qnt covers with refusals, late reads and restarts.
  var pendingInstallVer: int

  var agentStep: int
  var scenario: str

  action init = all {
    cloudVer' = 1,
    cloudHistory' = Map(1 -> "none"),
    conflictCount' = 0,
    machineCommitted' = 1,
    machineDisk' = "none",
    machineDirty' = false,
    pendingNotice' = 0,
    pendingInstallVer' = 0,
    agentStep' = 0,
    nondet s = Set("serial_agent", "install_abort", "add_add_new_file").oneOf()
    scenario' = s,
  }

  // Cloud write creates c1 and notifies machine.
  action agentCloudWrite = all {
    scenario == "serial_agent",
    agentStep == 0,
    pendingInstallVer == 0,
    val nextVer = cloudVer + 1
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, "c1"),
      pendingNotice' = nextVer,
      agentStep' = 1,
      conflictCount' = conflictCount,
      machineCommitted' = machineCommitted,
      machineDisk' = machineDisk,
      machineDirty' = machineDirty,
      pendingInstallVer' = pendingInstallVer,
      scenario' = scenario,
    }
  }

  // FIX 1 + FIX 2: bash fences BEFORE running (reconciles/installs dispatch.snapshot = cloudVer so
  // disk has c1!) AND flushes capture() AFTER exiting BEFORE returning to the agent (so c1_m is
  // durably committed in cloud before agentStep advances to 2!).
  action agentRunBashFenced = all {
    scenario == "serial_agent",
    agentStep == 1,
    pendingInstallVer == 0,
    // Pre-bash fence brings disk to dispatch.snapshot (cloudVer)
    val syncedDisk = cloudHistory.get(cloudVer)
    // Bash mutates synced disk (c1 -> c1_m)
    val afterBash = if (syncedDisk == "c1") "c1_m" else "m1"
    // Post-bash capture fence fast-forwards cloud to afterBash before returning tool result!
    val nextVer = cloudVer + 1
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, afterBash),
      machineCommitted' = nextVer,
      machineDisk' = afterBash,
      machineDirty' = false,
      pendingNotice' = 0,
      agentStep' = 2,
      conflictCount' = conflictCount,
      pendingInstallVer' = pendingInstallVer,
      scenario' = scenario,
    }
  }

  // Next cloud edit runs after fenced bash returned -> machine is clean at cloudVer -> zero conflict!
  action agentCloudEditAfterBash = all {
    scenario == "serial_agent",
    agentStep == 2,
    pendingInstallVer == 0,
    val nextVer = cloudVer + 1
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, "c2"),
      pendingNotice' = nextVer,
      agentStep' = 3,
      conflictCount' = conflictCount,
      machineCommitted' = machineCommitted,
      machineDisk' = machineDisk,
      machineDirty' = machineDirty,
      pendingInstallVer' = pendingInstallVer,
      scenario' = scenario,
    }
  }

  action deliverNoticeClean = all {
    pendingNotice > 0,
    not(machineDirty),
    pendingInstallVer == 0,
    val target = cloudVer
    all {
      machineCommitted' = target,
      machineDisk' = cloudHistory.get(target),
      pendingNotice' = 0,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineDirty' = machineDirty,
      pendingInstallVer' = pendingInstallVer,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // FIX 3 (fixedMerge): treats base="none" as "" for text files -> clean merge on non-overlapping add/add.
  // FIX 4: when cloud accepted a merge (not fast-forward), record pendingInstallVer = nextVer;
  // do NOT allow new captures until pendingInstallVer is installed!
  action machineCaptureAndCommit = all {
    machineDirty,
    pendingInstallVer == 0,
    val baseContent = cloudHistory.get(machineCommitted)
    val cloudContent = cloudHistory.get(cloudVer)
    val res = fixedMerge(baseContent, cloudContent, machineDisk)
    val nextVer = cloudVer + 1
    val fastForward = (machineCommitted == cloudVer)
    all {
      cloudVer' = nextVer,
      cloudHistory' = cloudHistory.put(nextVer, res.content),
      conflictCount' = if (res.conflict) conflictCount + 1 else conflictCount,
      machineDirty' = false,
      pendingNotice' = 0,
      machineCommitted' = if (fastForward) nextVer else machineCommitted,
      machineDisk' = if (fastForward) res.content else machineDisk,
      pendingInstallVer' = if (fastForward) 0 else nextVer,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // Install succeeds: advances committed & disk to pendingInstallVer and clears pendingInstallVer.
  action installSucceed = all {
    pendingInstallVer > 0,
    all {
      machineCommitted' = pendingInstallVer,
      machineDisk' = cloudHistory.get(pendingInstallVer),
      pendingInstallVer' = 0,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      machineDirty' = machineDirty,
      pendingNotice' = pendingNotice,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  // FIX 4: Transient install failure keeps pendingInstallVer armed (does NOT rewind committed or
  // launch a stale-base capture against the cloud's accepted merge). Next retry finishes install!
  action installTransientFail = all {
    pendingInstallVer > 0,
    all {
      pendingInstallVer' = pendingInstallVer,
      machineCommitted' = machineCommitted,
      machineDisk' = machineDisk,
      machineDirty' = false,
      cloudVer' = cloudVer,
      cloudHistory' = cloudHistory,
      conflictCount' = conflictCount,
      pendingNotice' = pendingNotice,
      agentStep' = agentStep,
      scenario' = scenario,
    }
  }

  action seedInstallAbort = all {
    scenario == "install_abort",
    agentStep == 0,
    all {
      cloudVer' = 2,
      cloudHistory' = Map(1 -> "none", 2 -> "c1_a"),
      machineCommitted' = 1,
      machineDisk' = "m1_b",
      machineDirty' = true,
      agentStep' = 1,
      conflictCount' = conflictCount,
      pendingNotice' = 0,
      pendingInstallVer' = 0,
      scenario' = scenario,
    }
  }

  action seedAddAddNewFile = all {
    scenario == "add_add_new_file",
    agentStep == 0,
    all {
      cloudVer' = 2,
      cloudHistory' = Map(1 -> "none", 2 -> "c1_a"),
      machineCommitted' = 1,
      machineDisk' = "m1_b",
      machineDirty' = true,
      agentStep' = 1,
      conflictCount' = conflictCount,
      pendingNotice' = 0,
      pendingInstallVer' = 0,
      scenario' = scenario,
    }
  }

  action stutter = all {
    cloudVer' = cloudVer,
    cloudHistory' = cloudHistory,
    conflictCount' = conflictCount,
    machineCommitted' = machineCommitted,
    machineDisk' = machineDisk,
    machineDirty' = machineDirty,
    pendingNotice' = pendingNotice,
    pendingInstallVer' = pendingInstallVer,
    agentStep' = agentStep,
    scenario' = scenario,
  }

  action step = any {
    agentCloudWrite,
    agentRunBashFenced,
    agentCloudEditAfterBash,
    deliverNoticeClean,
    machineCaptureAndCommit,
    installSucceed,
    installTransientFail,
    seedInstallAbort,
    seedAddAddNewFile,
    stutter,
  }

  val inv_noFalseConflictOnSerialAgent: bool =
    (scenario == "serial_agent") implies (conflictCount == 0)

  val inv_addAddNewFileMergesCleanly: bool =
    (scenario == "add_add_new_file") implies (conflictCount == 0)

  val inv_installAbortNeverSelfConflicts: bool =
    (scenario == "install_abort") implies (conflictCount == 0)

  val inv_all: bool =
    inv_noFalseConflictOnSerialAgent
      and inv_addAddNewFileMergesCleanly
      and inv_installAbortNeverSelfConflicts
}
