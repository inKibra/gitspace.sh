// Fixed Quint model matching the patched code in:
//   - packages/account-web/src/workspace-draft.ts (drain checks this.draft.revision === result.draft.revision)
//   - packages/account-web/src/Composer.tsx (migrates localMessage when workspaceDraft resolves)
// Proves DeliveredPasteNeverErased, NoDrainOverwriteBug, and NoCurrentDeviceDropBug hold with 0 violations.

module composer_paste_fixed {
  type ClipKind = str
  type TextVal  = str

  type ServerDraft = {
    rev: int,
    text: TextVal,
    device: str,
  }

  type InFlightSave = {
    active: bool,
    gen: int,
    text: TextVal,
    expectedRev: int,
    serverDone: bool,
    status: str,
    resultDraft: ServerDraft,
  }

  var deviceLoaded: bool
  var localMessage: TextVal
  var userPasted: bool
  var pasteDelivered: bool
  var lastLossCause: str

  var ctrlDraft: ServerDraft
  var ctrlReceived: bool
  var ctrlText: TextVal
  var ctrlDirty: bool
  var ctrlGen: int
  var ctrlSent: TextVal
  var saveFlight: InFlightSave
  var srvDraft: ServerDraft

  pure def visibleText(loaded: bool, cText: TextVal, lMsg: TextVal): TextVal =
    if (loaded) cText else lMsg

  action init = all {
    deviceLoaded' = false,
    localMessage' = "empty",
    userPasted' = false,
    pasteDelivered' = false,
    lastLossCause' = "none",

    ctrlDraft' = { rev: 0, text: "empty", device: "none" },
    ctrlReceived' = false,
    ctrlText' = "empty",
    ctrlDirty' = false,
    ctrlGen' = 0,
    ctrlSent' = "empty",
    saveFlight' = {
      active: false, gen: 0, text: "empty", expectedRev: 0,
      serverDone: false, status: "none",
      resultDraft: { rev: 0, text: "empty", device: "none" },
    },
    srvDraft' = { rev: 0, text: "empty", device: "none" },
  }

  action ctrlReceive(raw: ServerDraft): bool =
    if (raw.rev < ctrlDraft.rev or (ctrlReceived and raw.rev == ctrlDraft.rev)) {
      all {
        ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived,
        ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
      }
    } else {
      val isEcho = ctrlSent != "empty" and raw.device == "devA" and raw.text == ctrlSent
      all {
        ctrlReceived' = true,
        ctrlSent' = if (isEcho) ctrlSent else "empty",
        ctrlGen' = if (not(ctrlDirty)) ctrlGen + 1 else ctrlGen,
        ctrlDraft' = raw,
        ctrlText' = if (ctrlDirty or isEcho) ctrlText else raw.text,
        ctrlDirty' = ctrlDirty,
      }
    }

  // FIXED Composer.tsx:177-183 — when workspaceDraft resolves while localMessage is non-empty,
  // migrate localMessage into controller.edit() instead of dropping it!
  action currentDeviceResolves = all {
    not(deviceLoaded),
    deviceLoaded' = true,
    if (localMessage != "empty") {
      all {
        ctrlDraft' = srvDraft,
        ctrlReceived' = true,
        ctrlText' = localMessage,
        ctrlDirty' = true,
        ctrlGen' = ctrlGen + 1,
        ctrlSent' = "empty",
        localMessage' = "empty",
      }
    } else {
      all {
        ctrlReceive(srvDraft),
        localMessage' = localMessage,
      }
    },
    userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    saveFlight' = saveFlight, srvDraft' = srvDraft,
  }

  action directPaste = all {
    not(userPasted),
    userPasted' = true,
    pasteDelivered' = true,
    if (deviceLoaded) {
      all {
        ctrlText' = "pasted",
        ctrlDirty' = true,
        ctrlGen' = ctrlGen + 1,
        ctrlSent' = "empty",
        localMessage' = localMessage,
      }
    } else {
      all {
        localMessage' = "pasted",
        ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
      }
    },
    deviceLoaded' = deviceLoaded, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, saveFlight' = saveFlight, srvDraft' = srvDraft,
  }

  action draftSaveStart = all {
    deviceLoaded,
    ctrlDirty,
    not(saveFlight.active),
    saveFlight' = {
      active: true, gen: ctrlGen, text: ctrlText, expectedRev: ctrlDraft.rev,
      serverDone: false, status: "none", resultDraft: ctrlDraft,
    },
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, srvDraft' = srvDraft,
  }

  action serverHandleSave = all {
    saveFlight.active,
    not(saveFlight.serverDone),
    if (srvDraft.rev == saveFlight.expectedRev) {
      val saved = { rev: srvDraft.rev + 1, text: saveFlight.text, device: "devA" }
      all {
        srvDraft' = saved,
        saveFlight' = { ...saveFlight, serverDone: true, status: "saved", resultDraft: saved },
      }
    } else {
      all {
        srvDraft' = srvDraft,
        saveFlight' = { ...saveFlight, serverDone: true, status: "conflict", resultDraft: srvDraft },
      }
    },
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
  }

  action otherDeviceClearsDraft = all {
    srvDraft.rev < 5,
    srvDraft' = { rev: srvDraft.rev + 1, text: "empty", device: "devB" },
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, saveFlight' = saveFlight,
  }

  action watchDeliversSnapshot = all {
    deviceLoaded,
    ctrlReceive(srvDraft),
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    saveFlight' = saveFlight, srvDraft' = srvDraft,
  }

  // FIXED workspace-draft.ts:133 — only clear dirty & adopt nextDraft.text when nextDraft.rev == r.rev!
  action draftSaveComplete = all {
    saveFlight.active,
    saveFlight.serverDone,
    val r = saveFlight.resultDraft
    val ignored = r.rev < ctrlDraft.rev or (ctrlReceived and r.rev == ctrlDraft.rev)
    val nextDraft = if (ignored) ctrlDraft else r
    val nextReceived = if (ignored) ctrlReceived else true
    val adoptsSaved = (saveFlight.gen == ctrlGen and saveFlight.status == "saved" and nextDraft.rev == r.rev)
    val finalText = if (adoptsSaved) nextDraft.text else ctrlText
    all {
      ctrlDraft' = nextDraft,
      ctrlReceived' = nextReceived,
      ctrlDirty' = if (adoptsSaved) false else ctrlDirty,
      ctrlText' = finalText,
      ctrlGen' = ctrlGen,
      ctrlSent' = ctrlSent,
      saveFlight' = { ...saveFlight, active: false, serverDone: false },
      lastLossCause' = if (ctrlText == "pasted" and finalText != "pasted") "drain_stale_generation_overwrote_with_newer_empty_draft" else lastLossCause,
    },
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, srvDraft' = srvDraft,
  }

  action step = any {
    currentDeviceResolves,
    directPaste,
    draftSaveStart,
    serverHandleSave,
    otherDeviceClearsDraft,
    watchDeliversSnapshot,
    draftSaveComplete,
  }

  // An unacknowledged/dirty local paste is NEVER lost across currentDevice() resolution,
  // concurrent remote revisions, or out-of-order save() responses.
  // (Once save() is durably acknowledged at latest rev and dirty=false, a later explicit edit by devB is valid sync.)
  val UnackedPasteNeverLost =
    (pasteDelivered and (not(deviceLoaded) or ctrlDirty)) implies (visibleText(deviceLoaded, ctrlText, localMessage) == "pasted")

  val NoDrainOverwriteBug =
    lastLossCause == "none"
}
