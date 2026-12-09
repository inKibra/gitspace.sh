// Formal Quint model of GitSpace's streamed Git transfer (transferCommit + streamBytes +
// packStream + fetchIntoRepository write-token + project-authority-do single-flight alarm queue).
//
// Time unit: 1 tick = 1 minute.
//   ALARM_DEADLINE        = 15  (celld / Cloudflare DO alarm hard ceiling)
//   BUGGY_ATTEMPT_TIMEOUT = 10  (previous per-attempt AbortSignal.timeout(10 * 60_000))
//   FIXED_TOTAL_BUDGET    = 8   (shared wall budget across all depth/5xx retries, < ALARM_DEADLINE)
//   IDLE_TIMEOUT          = 1   (60s idle watchdog per chunk / response phase)

module transfer_common {
  pure val ALARM_DEADLINE: int = 15
  pure val BUGGY_ATTEMPT_TIMEOUT: int = 10
  pure val FIXED_TOTAL_BUDGET: int = 8
  pure val IDLE_TIMEOUT: int = 1
  pure val MAX_CHUNKS_NEEDED: int = 3

  // Depth sequence matches smallerArtifactsPush(64): 64 -> 16 -> 4 -> 1 -> 0 (exhausted)
  pure def nextDepth(d: int): int =
    if (d <= 1) 0 else (d + 3) / 4
}

// ============================================================================
// 1. BUGGY MODEL (exact pre-patch behavior observed in production on PR #3)
// ============================================================================
module transfer_buggy {
  import transfer_common.*

  // Operation queue in project-authority-do: op1 (running transfer) blocks op2 (queued).
  var op1: str        // "running" | "succeeded" | "failed" | "alarm_killed"
  var op2: str        // "queued" | "started"
  var alarmClock: int // total elapsed minutes inside project-authority-do.alarm()

  // fetchIntoRepository write-token lifecycle
  var tokenHeld: bool
  var tokenRevoked: bool

  // transferCommit state machine
  var phase: str      // "opening" | "streaming" | "cancelling" | "exited"
  var depth: int      // 64 -> 16 -> 4 -> 1
  var limited: bool
  var attemptClock: int
  var idleClock: int
  var chunksSent: int

  // Adversarial network/runtime faults
  var sourceStalled: bool
  var readerCancelHangs: bool
  var destStalled: bool

  action init = all {
    op1' = "running",
    op2' = "queued",
    alarmClock' = 0,
    tokenHeld' = true,
    tokenRevoked' = false,
    phase' = "opening",
    depth' = 64,
    limited' = false,
    attemptClock' = 0,
    idleClock' = 0,
    chunksSent' = 0,
    sourceStalled' = false,
    readerCancelHangs' = false,
    destStalled' = false,
  }

  // Opening pack succeeds and begins streaming into receive-pack.
  action openSucceeds = all {
    op1 == "running",
    phase == "opening",
    not(sourceStalled),
    alarmClock < ALARM_DEADLINE,
    phase' = "streaming",
    idleClock' = 0,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    depth' = depth, limited' = limited, attemptClock' = attemptClock,
    chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Source returns 5xx on unlimited fetch -> retries with limit=true and FRESH 10m attemptClock!
  action source5xxRetry = all {
    op1 == "running",
    phase == "opening",
    not(limited),
    not(sourceStalled),
    alarmClock < ALARM_DEADLINE,
    limited' = true,
    attemptClock' = 0, // BUG: new AbortSignal.timeout(10m) per iteration
    idleClock' = 0,
    phase' = "opening",
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    depth' = depth, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Healthy chunk arrives during streaming.
  action chunkArrives = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    chunksSent < MAX_CHUNKS_NEEDED,
    alarmClock + 1 < ALARM_DEADLINE,
    attemptClock + 1 < BUGGY_ATTEMPT_TIMEOUT,
    chunksSent' = chunksSent + 1,
    alarmClock' = alarmClock + 1,
    attemptClock' = attemptClock + 1,
    idleClock' = 0,
    op1' = op1, op2' = op2, tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // All chunks sent and destination accepts pack.
  action transferSucceeds = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    chunksSent == MAX_CHUNKS_NEEDED,
    alarmClock < ALARM_DEADLINE,
    phase' = "exited",
    op1' = "succeeded",
    tokenHeld' = false,
    tokenRevoked' = true,
    op2' = op2, alarmClock' = alarmClock, depth' = depth, limited' = limited,
    attemptClock' = attemptClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Destination refuses as too-large -> steps down depth with FRESH 10m attemptClock!
  action destTooLargeStepDown = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    limited,
    nextDepth(depth) > 0,
    alarmClock < ALARM_DEADLINE,
    depth' = nextDepth(depth),
    phase' = "opening",
    attemptClock' = 0, // BUG: resets timeout per depth retry!
    idleClock' = 0,
    chunksSent' = 0,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    limited' = limited, sourceStalled' = sourceStalled,
    readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Adversarial fault: upstream TCP/stream stalls (optionally with hung reader.cancel).
  action faultSourceStall = all {
    op1 == "running",
    phase == "streaming" or phase == "opening",
    not(sourceStalled),
    sourceStalled' = true,
    nondet hangs = Set(true, false).oneOf()
    readerCancelHangs' = hangs,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    attemptClock' = attemptClock, idleClock' = idleClock, chunksSent' = chunksSent,
    destStalled' = destStalled,
  }

  // Adversarial fault: destination receive-pack stalls.
  action faultDestStall = all {
    op1 == "running",
    phase == "streaming",
    not(destStalled),
    destStalled' = true,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    attemptClock' = attemptClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs,
  }

  // Time advances 1 minute while stalled.
  // BUG: no idle watchdog; and if readerCancelHangs, even 10m timeout enters "cancelling" and hangs!
  action tickWhileStalled = all {
    op1 == "running",
    (sourceStalled or destStalled or phase == "cancelling"),
    alarmClock < ALARM_DEADLINE,
    alarmClock' = alarmClock + 1,
    attemptClock' = attemptClock + 1,
    idleClock' = idleClock + 1,
    if (alarmClock + 1 >= ALARM_DEADLINE) all {
      // celld kills the alarm at 15m; finally { revokeToken } NEVER runs!
      op1' = "alarm_killed",
      phase' = "exited",
      tokenHeld' = true,
      tokenRevoked' = false,
    } else if (phase == "streaming" and attemptClock + 1 >= BUGGY_ATTEMPT_TIMEOUT) all {
      // 10m AbortSignal fires: enters finally { await opened.pack.cancel() }
      phase' = if (readerCancelHangs) "cancelling" else "exited",
      op1' = if (readerCancelHangs) "running" else "failed",
      tokenHeld' = readerCancelHangs,
      tokenRevoked' = not(readerCancelHangs),
    } else all {
      op1' = op1,
      phase' = phase,
      tokenHeld' = tokenHeld,
      tokenRevoked' = tokenRevoked,
    },
    op2' = op2, depth' = depth, limited' = limited, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Next queued operation starts once op1 cleanly terminates before alarm deadline.
  action startOp2 = all {
    op1 == "succeeded" or op1 == "failed",
    op2 == "queued",
    alarmClock < ALARM_DEADLINE,
    op2' = "started",
    op1' = op1, alarmClock' = alarmClock, tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    attemptClock' = attemptClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  action stutter = all {
    (op1 == "alarm_killed" or op2 == "started"),
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    attemptClock' = attemptClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  action step = any {
    openSucceeds,
    source5xxRetry,
    chunkArrives,
    transferSucceeds,
    destTooLargeStepDown,
    faultSourceStall,
    faultDestStall,
    tickWhileStalled,
    startOp2,
    stutter,
  }

  // Invariants that SHOULD hold (and FAIL on transfer_buggy!):
  val NoAlarmDeadlineWedge = op1 != "alarm_killed" and alarmClock < ALARM_DEADLINE
  val NoStallBeyondIdleBound = idleClock <= IDLE_TIMEOUT
  val TokenAlwaysRevokedOnExit = (phase == "exited") implies (not(tokenHeld) and tokenRevoked)
  val CancelNeverDeadlocks = phase != "cancelling"
}

// ============================================================================
// 2. FIXED MODEL (idle-chunk watchdog + non-blocking abort/cancel + shared budget)
// ============================================================================
module transfer_fixed {
  import transfer_common.*

  var op1: str        // "running" | "succeeded" | "failed" | "alarm_killed"
  var op2: str        // "queued" | "started"
  var alarmClock: int // total elapsed minutes inside project-authority-do.alarm()

  // fetchIntoRepository write-token lifecycle
  var tokenHeld: bool
  var tokenRevoked: bool

  // transferCommit state machine
  var phase: str      // "opening" | "streaming" | "exited"
  var depth: int      // 64 -> 16 -> 4 -> 1
  var limited: bool
  var totalClock: int // FIXED: single wall-clock budget across ALL retries (<= FIXED_TOTAL_BUDGET)
  var idleClock: int  // FIXED: per-phase / per-chunk idle watchdog (<= IDLE_TIMEOUT)
  var chunksSent: int

  // Adversarial network/runtime faults
  var sourceStalled: bool
  var readerCancelHangs: bool
  var destStalled: bool

  action init = all {
    op1' = "running",
    op2' = "queued",
    alarmClock' = 0,
    tokenHeld' = true,
    tokenRevoked' = false,
    phase' = "opening",
    depth' = 64,
    limited' = false,
    totalClock' = 0,
    idleClock' = 0,
    chunksSent' = 0,
    sourceStalled' = false,
    readerCancelHangs' = false,
    destStalled' = false,
  }

  // Opening pack succeeds (within idle budget and total budget) and starts streaming.
  action openSucceeds = all {
    op1 == "running",
    phase == "opening",
    not(sourceStalled),
    totalClock < FIXED_TOTAL_BUDGET,
    phase' = "streaming",
    idleClock' = 0,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    depth' = depth, limited' = limited, totalClock' = totalClock,
    chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Source returns 5xx on unlimited fetch -> retries with limit=true, KEEPING totalClock!
  action source5xxRetry = all {
    op1 == "running",
    phase == "opening",
    not(limited),
    not(sourceStalled),
    totalClock < FIXED_TOTAL_BUDGET,
    limited' = true,
    idleClock' = 0,
    phase' = "opening",
    // totalClock is NOT reset!
    totalClock' = totalClock,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    depth' = depth, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Healthy chunk arrives before IDLE_TIMEOUT and totalClock < FIXED_TOTAL_BUDGET.
  // Resets idleClock to 0 so large flowing transfers succeed even when totalClock > IDLE_TIMEOUT!
  action chunkArrives = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    chunksSent < MAX_CHUNKS_NEEDED,
    totalClock + 1 < FIXED_TOTAL_BUDGET,
    chunksSent' = chunksSent + 1,
    alarmClock' = alarmClock + 1,
    totalClock' = totalClock + 1,
    idleClock' = 0,
    op1' = op1, op2' = op2, tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // All chunks sent and destination accepts pack.
  action transferSucceeds = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    chunksSent == MAX_CHUNKS_NEEDED,
    totalClock < FIXED_TOTAL_BUDGET,
    phase' = "exited",
    op1' = "succeeded",
    tokenHeld' = false,
    tokenRevoked' = true,
    op2' = op2, alarmClock' = alarmClock, depth' = depth, limited' = limited,
    totalClock' = totalClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Destination refuses as too-large -> steps down depth, KEEPING totalClock!
  // Non-blocking cancel of opened.pack means readerCancelHangs cannot block step-down.
  action destTooLargeStepDown = all {
    op1 == "running",
    phase == "streaming",
    not(sourceStalled),
    not(destStalled),
    limited,
    nextDepth(depth) > 0,
    totalClock < FIXED_TOTAL_BUDGET,
    depth' = nextDepth(depth),
    phase' = "opening",
    totalClock' = totalClock, // FIXED: shared wall budget is NEVER reset across retries
    idleClock' = 0,
    chunksSent' = 0,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    limited' = limited, sourceStalled' = sourceStalled,
    readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Adversarial fault: upstream TCP/stream stalls (even if reader.cancel() hangs forever).
  action faultSourceStall = all {
    op1 == "running",
    phase == "streaming" or phase == "opening",
    not(sourceStalled),
    sourceStalled' = true,
    nondet hangs = Set(true, false).oneOf()
    readerCancelHangs' = hangs,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    totalClock' = totalClock, idleClock' = idleClock, chunksSent' = chunksSent,
    destStalled' = destStalled,
  }

  // Adversarial fault: destination receive-pack stalls.
  action faultDestStall = all {
    op1 == "running",
    phase == "streaming",
    not(destStalled),
    destStalled' = true,
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    totalClock' = totalClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs,
  }

  // Time advances 1 minute while stalled or slow:
  // FIXED: idle watchdog (IDLE_TIMEOUT) OR shared total budget (FIXED_TOTAL_BUDGET) fires,
  // aborts the attempt's AbortController, races out of reader.read() without awaiting hung
  // reader.cancel()/chunks.return(), and immediately revokes the write token in finally!
  action tickWhileStalledOrSlow = all {
    op1 == "running",
    (sourceStalled or destStalled),
    alarmClock' = alarmClock + 1,
    totalClock' = totalClock + 1,
    idleClock' = idleClock + 1,
    if (idleClock + 1 >= IDLE_TIMEOUT or totalClock + 1 >= FIXED_TOTAL_BUDGET) all {
      // Non-blocking abort + fire-and-forget cancel: exits immediately regardless of readerCancelHangs!
      phase' = "exited",
      op1' = "failed",
      tokenHeld' = false,
      tokenRevoked' = true,
    } else all {
      phase' = phase,
      op1' = op1,
      tokenHeld' = tokenHeld,
      tokenRevoked' = tokenRevoked,
    },
    op2' = op2, depth' = depth, limited' = limited, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  // Next queued operation in project-authority-do starts promptly in the same alarm slice.
  action startOp2 = all {
    op1 == "succeeded" or op1 == "failed",
    op2 == "queued",
    alarmClock < ALARM_DEADLINE,
    op2' = "started",
    op1' = op1, alarmClock' = alarmClock, tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    totalClock' = totalClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  action stutter = all {
    op2 == "started",
    op1' = op1, op2' = op2, alarmClock' = alarmClock,
    tokenHeld' = tokenHeld, tokenRevoked' = tokenRevoked,
    phase' = phase, depth' = depth, limited' = limited,
    totalClock' = totalClock, idleClock' = idleClock, chunksSent' = chunksSent,
    sourceStalled' = sourceStalled, readerCancelHangs' = readerCancelHangs, destStalled' = destStalled,
  }

  action step = any {
    openSucceeds,
    source5xxRetry,
    chunkArrives,
    transferSucceeds,
    destTooLargeStepDown,
    faultSourceStall,
    faultDestStall,
    tickWhileStalledOrSlow,
    startOp2,
    stutter,
  }

  // Safety invariants verified symbolically across ALL reachable states:
  val NoAlarmDeadlineWedge = op1 != "alarm_killed" and alarmClock <= FIXED_TOTAL_BUDGET and alarmClock < ALARM_DEADLINE
  val NoStallBeyondIdleBound = idleClock <= IDLE_TIMEOUT
  val TokenAlwaysRevokedOnExit = (phase == "exited") implies (not(tokenHeld) and tokenRevoked)
  val TotalBudgetBounded = totalClock <= FIXED_TOTAL_BUDGET
  val AllSafe = NoAlarmDeadlineWedge and NoStallBeyondIdleBound and TokenAlwaysRevokedOnExit and TotalBudgetBounded

  // Reachability witness: a healthy multi-chunk transfer whose totalClock > IDLE_TIMEOUT CAN succeed!
  // (Negated as an invariant so quint verify proves a witness trace exists.)
  val WitnessHealthyMultiChunkNotYetSucceeded = not(op1 == "succeeded" and totalClock > IDLE_TIMEOUT)
  // Reachability witness: after a source stall WITH readerCancelHangs=true, op2 STILL starts before ALARM_DEADLINE!
  val WitnessOp2UnblockedAfterHungCancelNotYetReached = not(op1 == "failed" and readerCancelHangs and op2 == "started" and alarmClock < ALARM_DEADLINE)
}
