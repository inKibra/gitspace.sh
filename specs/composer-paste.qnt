// Quint model of pasting into GitSpace's Composer (Hex + InputMessage + Composer + WorkspaceDraftController + Server).
// Faithfully models the exact code in:
//   - packages/ui/src/fluid-vendor/components/ui/input-message.tsx (handlePaste:1150, handleSend:722-736)
//   - packages/account-web/src/Composer.tsx (localMessage vs workspaceDraft:166-168)
//   - packages/account-web/src/useWorkspaceDraft.ts (async currentDevice():24-34)
//   - packages/account-web/src/workspace-draft.ts (WorkspaceDraftController:50-100)
//   - packages/runtime-workspace-do/src/draft.ts (WorkspaceDraftStore:14-36)
//   - Hex macOS clipboard-paste cycle (save oldClip -> write text -> Cmd+V -> restore oldClip)

module composer_paste {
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
    // Set when server already processed the save and returned saved/conflict, awaiting client resume
    serverDone: bool,
    status: str,
    resultDraft: ServerDraft,
  }

  type InFlightQueueSend = {
    active: bool,
    submittedText: TextVal,
    refMatched: bool, // true if currentDraft.current === submitted at resume time
  }

  // --- Global system state ---
  // 1. OS clipboard & Hex paste pipeline
  var clipboard: ClipKind
  var hexOldClip: ClipKind
  var hexPendingCmdV: bool
  var hexRestoredClip: bool
  var chromeBusy: bool

  // 2. React Composer / InputMessage state
  var deviceLoaded: bool        // useWorkspaceDraft currentDevice() resolved
  var localMessage: TextVal     // Composer.tsx:166 localMessage
  var userPasted: bool          // true once user initiated a paste of "pasted"
  var pasteDelivered: bool      // true once textarea actually received "pasted"
  var lastLossCause: str        // tracks which mechanism dropped the paste (for clear diagnostics)

  // 3. WorkspaceDraftController (workspace-draft.ts)
  var ctrlDraft: ServerDraft
  var ctrlReceived: bool
  var ctrlText: TextVal
  var ctrlDirty: bool
  var ctrlGen: int
  var ctrlSent: TextVal         // "empty" means null
  var saveFlight: InFlightSave

  // 4. Streaming queue send (input-message.tsx:722-736)
  var queueFlight: InFlightQueueSend

  // 5. Server WorkspaceDraftStore (draft.ts)
  var srvDraft: ServerDraft
  var pendingClearRev: int      // -1 if no clear in flight from prior submit
  var pendingClearText: TextVal

  // Effective text shown in Composer textarea (Composer.tsx:167)
  pure def visibleText(loaded: bool, cText: TextVal, lMsg: TextVal): TextVal =
    if (loaded) cText else lMsg

  action init = all {
    clipboard' = "empty",
    hexOldClip' = "old_image", // realistic: user previously had a screenshot or old text on clipboard
    hexPendingCmdV' = false,
    hexRestoredClip' = false,
    chromeBusy' = false,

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

    queueFlight' = { active: false, submittedText: "empty", refMatched: false },

    srvDraft' = { rev: 0, text: "empty", device: "none" },
    pendingClearRev' = -1,
    pendingClearText' = "empty",
  }

  // --- Helper: WorkspaceDraftController.receive(raw) (workspace-draft.ts:62-71) ---
  // Note: preserves exact bug on line 68: `if (!this.state.dirty) this.generation++;`
  action ctrlReceive(raw: ServerDraft): bool =
    if (raw.rev < ctrlDraft.rev or (ctrlReceived and raw.rev == ctrlDraft.rev)) {
      all {
        ctrlDraft' = ctrlDraft,
        ctrlReceived' = ctrlReceived,
        ctrlText' = ctrlText,
        ctrlDirty' = ctrlDirty,
        ctrlGen' = ctrlGen,
        ctrlSent' = ctrlSent,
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

  // --- Action 1: Chrome main thread toggles busy (e.g. heavy render / resize / 270ms stall) ---
  action toggleChromeBusy = all {
    chromeBusy' = not(chromeBusy),
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, saveFlight' = saveFlight,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 2: Hex initiates paste (sets clipboard = "pasted", queues synthetic Cmd+V) ---
  action hexStartPaste = all {
    not(userPasted),
    not(hexPendingCmdV),
    nondet prevClip = oneOf(Set("empty", "old_text", "old_image"))
    all {
      hexOldClip' = prevClip,
      clipboard' = "pasted",
      hexPendingCmdV' = true,
      hexRestoredClip' = false,
      userPasted' = true,
    },
    chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, saveFlight' = saveFlight,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 3: Hex restores old clipboard after ~13ms (before Chrome may have processed Cmd+V!) ---
  action hexRestoreClipboard = all {
    hexPendingCmdV,
    not(hexRestoredClip),
    clipboard' = hexOldClip,
    hexRestoredClip' = true,
    hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, saveFlight' = saveFlight,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 4: Chrome processes Cmd+V when main thread is free ---
  // Models input-message.tsx:1150 handlePaste + controlled onChange
  action chromeHandleCmdV = all {
    hexPendingCmdV,
    not(chromeBusy),
    hexPendingCmdV' = false,
    if (clipboard == "pasted") {
      // Paste succeeded into whichever state Composer is currently bound to!
      all {
        pasteDelivered' = true,
        lastLossCause' = lastLossCause,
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
        }
      }
    } else {
      // Hex already restored clipboard before Chrome read NSPasteboard!
      // If old clip was old_image, handlePaste prevents default and attaches an image with 0 text!
      // If old clip was empty, nothing inserts!
      all {
        pasteDelivered' = false,
        lastLossCause' = "hex_clipboard_restored_before_chrome_read",
        localMessage' = localMessage,
        ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
      }
    },
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, userPasted' = userPasted,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, saveFlight' = saveFlight,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 5: useWorkspaceDraft async currentDevice() resolves (useWorkspaceDraft.ts:24-34) ---
  action currentDeviceResolves = all {
    not(deviceLoaded),
    deviceLoaded' = true,
    ctrlReceive(srvDraft),
    lastLossCause' = if (localMessage == "pasted" and srvDraft.text != "pasted") "async_currentDevice_dropped_localMessage" else lastLossCause,
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered,
    saveFlight' = saveFlight, queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 6: Direct paste into Composer (non-Hex Cmd+V) ---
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
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, saveFlight' = saveFlight,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 7: WorkspaceDraftController.drain() starts RPC save (workspace-draft.ts:91-96) ---
  action draftSaveStart = all {
    deviceLoaded,
    ctrlDirty,
    not(saveFlight.active),
    saveFlight' = {
      active: true,
      gen: ctrlGen,
      text: ctrlText,
      expectedRev: ctrlDraft.rev,
      serverDone: false,
      status: "none",
      resultDraft: ctrlDraft,
    },
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 8: Server processes in-flight saveDraft (draft.ts:14-35) ---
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
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent,
    queueFlight' = queueFlight, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 9: Another tab/device (or server clear) writes a newer revision to server draft ---
  action otherDeviceClearsDraft = all {
    srvDraft.rev < 4,
    srvDraft' = { rev: srvDraft.rev + 1, text: "empty", device: "devB" },
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    ctrlDraft' = ctrlDraft, ctrlReceived' = ctrlReceived, ctrlText' = ctrlText, ctrlDirty' = ctrlDirty, ctrlGen' = ctrlGen, ctrlSent' = ctrlSent, saveFlight' = saveFlight,
    queueFlight' = queueFlight, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 10: runtime.watch delivers current server draft snapshot to client ---
  action watchDeliversSnapshot = all {
    deviceLoaded,
    ctrlReceive(srvDraft),
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered, lastLossCause' = lastLossCause,
    saveFlight' = saveFlight, queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  // --- Action 11: Client drain() resumes with save() HTTP response (workspace-draft.ts:97-100) ---
  action draftSaveComplete = all {
    saveFlight.active,
    saveFlight.serverDone,
    // Step 1: this.receive(result.draft)
    val r = saveFlight.resultDraft
    val ignored = r.rev < ctrlDraft.rev or (ctrlReceived and r.rev == ctrlDraft.rev)
    val nextDraft = if (ignored) ctrlDraft else r
    val nextReceived = if (ignored) ctrlReceived else true
    // Step 2: if (generation === this.generation && result.status === 'saved')
    //           this.update({ dirty: false, text: this.draft.text, error: null });
    val overwrites = (saveFlight.gen == ctrlGen and saveFlight.status == "saved")
    val finalText = if (overwrites) nextDraft.text else ctrlText
    all {
      ctrlDraft' = nextDraft,
      ctrlReceived' = nextReceived,
      ctrlDirty' = if (overwrites) false else ctrlDirty,
      ctrlText' = finalText,
      ctrlGen' = ctrlGen,
      ctrlSent' = ctrlSent,
      saveFlight' = { ...saveFlight, active: false, serverDone: false },
      lastLossCause' = if (ctrlText == "pasted" and finalText != "pasted") "drain_stale_generation_overwrote_with_newer_empty_draft" else lastLossCause,
    },
    clipboard' = clipboard, hexOldClip' = hexOldClip, hexPendingCmdV' = hexPendingCmdV, hexRestoredClip' = hexRestoredClip, chromeBusy' = chromeBusy,
    deviceLoaded' = deviceLoaded, localMessage' = localMessage, userPasted' = userPasted, pasteDelivered' = pasteDelivered,
    queueFlight' = queueFlight, srvDraft' = srvDraft, pendingClearRev' = pendingClearRev, pendingClearText' = pendingClearText,
  }

  action step = any {
    toggleChromeBusy,
    hexStartPaste,
    hexRestoreClipboard,
    chromeHandleCmdV,
    currentDeviceResolves,
    directPaste,
    draftSaveStart,
    serverHandleSave,
    otherDeviceClearsDraft,
    watchDeliversSnapshot,
    draftSaveComplete,
  }

  // --- Invariant 1 (All causes): Once the user pastes and Cmd+V settles, visible text MUST be "pasted" ---
  val PasteNeverLost =
    (userPasted and not(hexPendingCmdV)) implies (visibleText(deviceLoaded, ctrlText, localMessage) == "pasted")

  // --- Invariant 2 (Pure GitSpace client bugs, excluding Hex clipboard race) ---
  val DeliveredPasteNeverErased =
    pasteDelivered implies (visibleText(deviceLoaded, ctrlText, localMessage) == "pasted")

  // --- Invariant 3: Specifically isolate the drain() generation race ---
  val NoDrainOverwriteBug =
    lastLossCause != "drain_stale_generation_overwrote_with_newer_empty_draft"

  // --- Invariant 4: Specifically isolate the async currentDevice() race ---
  val NoCurrentDeviceDropBug =
    lastLossCause != "async_currentDevice_dropped_localMessage"

  // --- Invariant 5: Specifically isolate the Hex clipboard-restore race ---
  val NoHexClipboardRace =
    lastLossCause != "hex_clipboard_restored_before_chrome_read"
}
