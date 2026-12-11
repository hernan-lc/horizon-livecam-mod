# LiveCam Studio

## UI-first demos

Aim for at least **99% of operator actions through the Studio UI**. Show
the same keyboard, pointer, and touch controls a user has, with real game
footage when the demo claims to move the game. Browser automation may drive
visible controls; it must not replace them with hidden state changes.

Local setup (starting the game, preparing a disposable world or fixture,
opening the browser, and capturing/transcoding footage) is separate from
operator actions. Declare that setup and any test doubles. If a feature
has no usable UI, a camera-scoped CLI/IPC or future MCP tool may fill the
gap. Name the exception and explain why it was needed. Never count direct
API calls, injected poses, or prerecorded playback as UI verification.

Test low-level contracts separately. In delivery notes, distinguish what ran
against the real game, what used a bridge, and what used a mock.

For a complete Studio workflow demo, record one uncut walkthrough in one
editor tab. Start with an empty project; create and edit at least two
shots, record the entire sequence, and play its saved take in Studio.
Don't import pre-authored shots, copy project JSON, close/reopen the tab,
manually combine clips, or download anything in the middle. Show the
normal capture consent flow or disclose a disposable browser's test-only
picker selection. A final user-requested download is a separate step.
