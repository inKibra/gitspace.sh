// Formal Quint model of GitSpace's workspace/project-agent "Working" status liveness &
// stop/recovery state machine across:
//   - conversation-lifecycle.ts (stop + stopGraceMs timeout)
//   - runtime-workspace-do/src/runtime.ts (rebuild ops==0 short-circuit + wake heartbeat)
//   - account-worker/src/latest-sender.ts (in-memory retry exhaustion + owed flag)
//   - account-worker/src/space-authority.ts (alarm clearing before getRuntime().wake())
//   - account-worker/src/project-authority.ts (UserProjectIndexDO workspace_statuses row)
//
// Goal: prove every race that can leave a workspace or project agent stuck displaying
// "Working" (green) when nothing is actually running, and verify the fixed design holds
// all safety & recovery invariants across arbitrary fault/eviction interleavings.

module agent_status_common {
  pure val MAX_RETRIES: int = 2
}

// ============================================================================
// 1. BUGGY MODEL (exact current production code)
// ============================================================================
module agent_status_buggy {
  import agent_status_common.*

  // Foreground task in pi-durable: "none" | "running" | "hung"
  var fgTask: str
  // Whether user clicked Stop and stop() already returned
  var stopCompleted: bool
  // DO process state: "alive" | "evicted"
  var doState: str
  // Whether a runtime DO alarm is currently armed
  var alarmArmed: bool
  // Snapshot cursor & color in runtime-workspace-do
  var cursor: int
  var localColor: str       // "blue" | "green"
  // Whether the last rebuild matched previous snapshot (ops.length == 0)
  var lastRebuildHadOps: bool
  // LatestSender state (in-memory in DO)
  var senderOwed: bool
  var senderPendingColor: str // "none" | "blue" | "green"
  var senderPendingCursor: int
  var senderRetries: int
  // UserProjectIndexDO stored sidebar status
  var indexColor: str       // "blue" | "green"
  var indexCursor: int

  action init = all {
    fgTask' = "none",
    stopCompleted' = false,
    doState' = "alive",
    alarmArmed' = false,
    cursor' = 1,
    localColor' = "blue",
    lastRebuildHadOps' = false,
    senderOwed' = false,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    indexColor' = "blue",
    indexCursor' = 1,
  }

  // User/event starts a foreground turn -> localColor becomes green, LatestSender queues green.
  action startTurn = all {
    doState == "alive",
    fgTask == "none",
    fgTask' = "running",
    stopCompleted' = false,
    alarmArmed' = true, // marks.models arms heartbeat
    cursor' = cursor + 1,
    localColor' = "green",
    lastRebuildHadOps' = true,
    senderOwed' = true,
    senderPendingColor' = "green",
    senderPendingCursor' = cursor + 1,
    senderRetries' = 0,
    doState' = doState,
    indexColor' = indexColor,
    indexCursor' = indexCursor,
  }

  // Running foreground task becomes wedged/hung (e.g. hung model stream or tool).
  action taskHangs = all {
    doState == "alive",
    fgTask == "running",
    fgTask' = "hung",
    stopCompleted' = stopCompleted, doState' = doState, alarmArmed' = alarmArmed,
    cursor' = cursor, localColor' = localColor, lastRebuildHadOps' = lastRebuildHadOps,
    senderOwed' = senderOwed, senderPendingColor' = senderPendingColor,
    senderPendingCursor' = senderPendingCursor, senderRetries' = senderRetries,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // BUG 1: stop() hits stopGraceMs on a hung foreground task.
  // conversation-lifecycle.ts:391-400 logs grace timeout and only aborts background tasks,
  // leaving the foreground task alive -> localColor remains "green" even after stop() returns!
  action stopHitsGraceTimeout = all {
    doState == "alive",
    fgTask == "hung",
    not(stopCompleted),
    stopCompleted' = true,
    // fgTask stays "hung" and localColor stays "green"!
    fgTask' = fgTask, doState' = doState, alarmArmed' = alarmArmed,
    cursor' = cursor, localColor' = localColor, lastRebuildHadOps' = lastRebuildHadOps,
    senderOwed' = senderOwed, senderPendingColor' = senderPendingColor,
    senderPendingCursor' = senderPendingCursor, senderRetries' = senderRetries,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // Running foreground task finishes normally -> localColor becomes blue, sends blue.
  action finishTurn = all {
    doState == "alive",
    fgTask == "running",
    fgTask' = "none",
    stopCompleted' = false,
    alarmArmed' = false,
    cursor' = cursor + 1,
    localColor' = "blue",
    lastRebuildHadOps' = true,
    senderOwed' = true,
    senderPendingColor' = "blue",
    senderPendingCursor' = cursor + 1,
    senderRetries' = 0,
    doState' = doState,
    indexColor' = indexColor,
    indexCursor' = indexCursor,
  }

  // LatestSender delivers its pending status to UserProjectIndexDO successfully.
  action senderDeliverOk = all {
    doState == "alive",
    senderOwed,
    senderPendingColor != "none",
    senderOwed' = false,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    indexColor' = if (senderPendingCursor >= indexCursor) senderPendingColor else indexColor,
    indexCursor' = if (senderPendingCursor >= indexCursor) senderPendingCursor else indexCursor,
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    alarmArmed' = alarmArmed, cursor' = cursor, localColor' = localColor,
    lastRebuildHadOps' = lastRebuildHadOps,
  }

  // BUG 2: LatestSender delivery fails transiently; after MAX_RETRIES it gives up
  // with NO alarm armed, leaving indexColor stale ("green") while localColor is "blue"!
  action senderDeliverFail = all {
    doState == "alive",
    senderOwed,
    senderPendingColor != "none",
    senderRetries < MAX_RETRIES,
    senderRetries' = senderRetries + 1,
    // When retries hit MAX_RETRIES, pending send stops retrying while senderOwed stays true.
    senderPendingColor' = if (senderRetries + 1 >= MAX_RETRIES) "none" else senderPendingColor,
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    alarmArmed' = alarmArmed, cursor' = cursor, localColor' = localColor,
    lastRebuildHadOps' = lastRebuildHadOps, senderOwed' = senderOwed,
    senderPendingCursor' = senderPendingCursor, indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // BUG 2b: A subsequent rebuild/publish runs when snapshot did not change (ops.length == 0).
  // runtime.ts:591 returns early before options.published(), so senderOwed is never flushed!
  action publishWithNoOps = all {
    doState == "alive",
    lastRebuildHadOps' = false,
    // Nothing sent even if senderOwed is true!
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    alarmArmed' = alarmArmed, cursor' = cursor, localColor' = localColor,
    senderOwed' = senderOwed, senderPendingColor' = senderPendingColor,
    senderPendingCursor' = senderPendingCursor, senderRetries' = senderRetries,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // DO is evicted / killed by deploy or idle reclaim. In-memory LatestSender state is lost!
  action doEvicted = all {
    doState == "alive",
    doState' = "evicted",
    // Running task becomes orphaned in SQLite (no live stream, but still looks running until recovered)
    fgTask' = if (fgTask == "running") "hung" else fgTask,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    senderOwed' = true, // fresh instance starts with owed=true
    stopCompleted' = stopCompleted, alarmArmed' = alarmArmed,
    cursor' = cursor, localColor' = localColor, lastRebuildHadOps' = lastRebuildHadOps,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // BUG 4: space-authority.ts:219 deletes the runtime alarm BEFORE getRuntime().wake() runs.
  // If getRuntime() fails or the DO is evicted mid-wake, the alarm is gone forever!
  action alarmFiresAndCrashesMidWake = all {
    alarmArmed,
    alarmArmed' = false, // cleared BEFORE wake() completes!
    doState' = "evicted",
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    senderOwed' = true,
    fgTask' = fgTask, stopCompleted' = stopCompleted, cursor' = cursor,
    localColor' = localColor, lastRebuildHadOps' = lastRebuildHadOps,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  action step = any {
    startTurn,
    taskHangs,
    stopHitsGraceTimeout,
    finishTurn,
    senderDeliverOk,
    senderDeliverFail,
    publishWithNoOps,
    doEvicted,
    alarmFiresAndCrashesMidWake,
  }

  // INVARIANTS (all 3 are VIOLATED in buggy!):
  // I1: After stop() finishes, workspace is never stuck Working (green).
  val inv_stopClearsWorking: bool =
    not(stopCompleted and localColor == "green")

  // I2: Whenever sidebar shows Working (green) while workspace is actually idle (blue)
  //     and no delivery is actively in flight, an alarm MUST be armed to heal it.
  val inv_staleWorkingHasRecoveryAlarm: bool =
    not(indexColor == "green" and localColor == "blue" and senderPendingColor == "none" and not(alarmArmed))

  // I3: Whenever DO is evicted while sidebar still shows Working (green), an alarm MUST be armed.
  val inv_evictedWorkingHasAlarm: bool =
    not(doState == "evicted" and indexColor == "green" and not(alarmArmed))

  val inv_all: bool = all {
    inv_stopClearsWorking,
    inv_staleWorkingHasRecoveryAlarm,
    inv_evictedWorkingHasAlarm,
  }
}

// ============================================================================
// 2. FIXED MODEL (all 4 fixes applied)
// ============================================================================
module agent_status_fixed {
  import agent_status_common.*

  var fgTask: str           // "none" | "running" | "hung"
  var stopCompleted: bool
  var doState: str          // "alive" | "evicted"
  var alarmArmed: bool
  var cursor: int
  var localColor: str       // "blue" | "green"
  var senderOwed: bool
  var senderPendingColor: str // "none" | "blue" | "green"
  var senderPendingCursor: int
  var senderRetries: int
  var indexColor: str       // "blue" | "green"
  var indexCursor: int

  action init = all {
    fgTask' = "none",
    stopCompleted' = false,
    doState' = "alive",
    alarmArmed' = false,
    cursor' = 1,
    localColor' = "blue",
    senderOwed' = false,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    indexColor' = "blue",
    indexCursor' = 1,
  }

  action startTurn = all {
    doState == "alive",
    fgTask == "none",
    fgTask' = "running",
    stopCompleted' = false,
    alarmArmed' = true,
    cursor' = cursor + 1,
    localColor' = "green",
    senderOwed' = true,
    senderPendingColor' = "green",
    senderPendingCursor' = cursor + 1,
    senderRetries' = 0,
    doState' = doState,
    indexColor' = indexColor,
    indexCursor' = indexCursor,
  }

  action taskHangs = all {
    doState == "alive",
    fgTask == "running",
    fgTask' = "hung",
    stopCompleted' = stopCompleted, doState' = doState, alarmArmed' = alarmArmed,
    cursor' = cursor, localColor' = localColor,
    senderOwed' = senderOwed, senderPendingColor' = senderPendingColor,
    senderPendingCursor' = senderPendingCursor, senderRetries' = senderRetries,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // FIX 1: When stop() hits stopGraceMs, it force-aborts unfinished foreground tasks too
  // via harness.abortTask(record.id), transitioning fgTask -> "none" and localColor -> "blue",
  // and keeps an alarm armed while the new blue status is still owed.
  action stopHitsGraceTimeout = all {
    doState == "alive",
    fgTask == "hung",
    not(stopCompleted),
    fgTask' = "none",
    stopCompleted' = true,
    cursor' = cursor + 1,
    localColor' = "blue",
    senderOwed' = true,
    senderPendingColor' = "blue",
    senderPendingCursor' = cursor + 1,
    senderRetries' = 0,
    alarmArmed' = true, // armed until blue status is confirmed delivered
    doState' = doState,
    indexColor' = indexColor,
    indexCursor' = indexCursor,
  }

  // Finishing a turn keeps the safety alarm armed until blue status is confirmed delivered.
  action finishTurn = all {
    doState == "alive",
    fgTask == "running",
    fgTask' = "none",
    stopCompleted' = false,
    cursor' = cursor + 1,
    localColor' = "blue",
    senderOwed' = true,
    senderPendingColor' = "blue",
    senderPendingCursor' = cursor + 1,
    senderRetries' = 0,
    alarmArmed' = true, // kept armed while senderOwed is true (cleared on wake once delivered)
    doState' = doState,
    indexColor' = indexColor,
    indexCursor' = indexCursor,
  }

  action senderDeliverOk = all {
    doState == "alive",
    senderOwed,
    senderPendingColor != "none",
    senderOwed' = false,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    indexColor' = if (senderPendingCursor >= indexCursor) senderPendingColor else indexColor,
    indexCursor' = if (senderPendingCursor >= indexCursor) senderPendingCursor else indexCursor,
    // Alarm may be disarmed once idle and no status is owed.
    alarmArmed' = if (fgTask == "none") false else alarmArmed,
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    cursor' = cursor, localColor' = localColor,
  }

  // FIX 3: When LatestSender exhausts retries, onExhausted schedules a DO alarm!
  action senderDeliverFail = all {
    doState == "alive",
    senderOwed,
    senderPendingColor != "none",
    senderRetries < MAX_RETRIES,
    senderRetries' = senderRetries + 1,
    senderPendingColor' = if (senderRetries + 1 >= MAX_RETRIES) "none" else senderPendingColor,
    alarmArmed' = if (senderRetries + 1 >= MAX_RETRIES) true else alarmArmed,
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    cursor' = cursor, localColor' = localColor, senderOwed' = senderOwed,
    senderPendingCursor' = senderPendingCursor, indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // FIX 2: rebuild()/publish() flushes owed status even when ops.length == 0!
  action publishWithNoOps = all {
    doState == "alive",
    senderOwed,
    senderPendingColor == "none",
    senderPendingColor' = localColor,
    senderPendingCursor' = cursor,
    senderRetries' = 0,
    fgTask' = fgTask, stopCompleted' = stopCompleted, doState' = doState,
    alarmArmed' = alarmArmed, cursor' = cursor, localColor' = localColor,
    senderOwed' = senderOwed, indexColor' = indexColor, indexCursor' = indexCursor,
  }

  action doEvicted = all {
    doState == "alive",
    doState' = "evicted",
    fgTask' = if (fgTask == "running") "hung" else fgTask,
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    senderOwed' = true,
    stopCompleted' = stopCompleted,
    // Alarm was already armed whenever fgTask != "none" or senderOwed was true!
    alarmArmed' = alarmArmed,
    cursor' = cursor, localColor' = localColor,
    indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // FIX 4: space-authority.ts pushes the runtime alarm forward as a safety net BEFORE calling
  // getRuntime().wake(), and clears it only AFTER wake() finishes with nothing active/owed.
  // So a crash/eviction mid-wake ALWAYS leaves alarmArmed == true!
  action alarmFiresAndCrashesMidWake = all {
    alarmArmed,
    alarmArmed' = true, // safety-net alarm stays armed across mid-wake crash!
    doState' = "evicted",
    senderPendingColor' = "none",
    senderPendingCursor' = 0,
    senderRetries' = 0,
    senderOwed' = true,
    fgTask' = fgTask, stopCompleted' = stopCompleted, cursor' = cursor,
    localColor' = localColor, indexColor' = indexColor, indexCursor' = indexCursor,
  }

  // Alarm wakes DO cleanly: re-opens, flushes owed status, keeps alarm armed if working or owed.
  action alarmWakesCleanly = all {
    alarmArmed,
    doState' = "alive",
    // Recovery marks orphaned hung tasks as failed/idle or resumes them; if none, localColor is blue.
    fgTask' = if (fgTask == "hung") "none" else fgTask,
    localColor' = if (fgTask == "hung") "blue" else localColor,
    cursor' = if (fgTask == "hung") cursor + 1 else cursor,
    senderOwed' = true,
    senderPendingColor' = if (fgTask == "hung") "blue" else localColor,
    senderPendingCursor' = if (fgTask == "hung") cursor + 1 else cursor,
    senderRetries' = 0,
    // Because senderOwed is true (or fgTask != none), runtime.wake() keeps alarm armed until delivery succeeds!
    alarmArmed' = true,
    stopCompleted' = stopCompleted, indexColor' = indexColor, indexCursor' = indexCursor,
  }

  action step = any {
    startTurn,
    taskHangs,
    stopHitsGraceTimeout,
    finishTurn,
    senderDeliverOk,
    senderDeliverFail,
    publishWithNoOps,
    doEvicted,
    alarmFiresAndCrashesMidWake,
    alarmWakesCleanly,
  }

  val inv_stopClearsWorking: bool =
    not(stopCompleted and localColor == "green")

  val inv_staleWorkingHasRecoveryAlarm: bool =
    not(indexColor == "green" and localColor == "blue" and senderPendingColor == "none" and not(alarmArmed))

  val inv_evictedWorkingHasAlarm: bool =
    not(doState == "evicted" and indexColor == "green" and not(alarmArmed))

  val inv_all: bool = all {
    inv_stopClearsWorking,
    inv_staleWorkingHasRecoveryAlarm,
    inv_evictedWorkingHasAlarm,
  }
}
