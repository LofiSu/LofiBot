# NSH native client

Owner-approved direction: remove the Rune desktop implementation and retain one NSH Rust native desktop client. The dsh plugin remains a Web host of the same resident backend. Configuration, projects, conversations and tasks persist only through that backend.

The three pane workflow includes conversation navigation, the message timeline and composer, and an inspector for activity and project files. The installed Grok Bot desktop application is the visual reference. The window uses its 240 point sidebar and 320 point inspector, neutral surfaces, centered conversation title, and rounded controls. Branding and displayed data come from LofiBot.

NSH components retain only view state. A JSONL adapter connects to the existing desktop bridge; a separate native worker provides confined file/Git/PTY operations to the backend. No Rune dependencies, alternate desktop renderer, migration or backup implementation remains.

Validation: compile the Rust client and worker; run relevant backend regressions; inspect the live native window, search, tab switching, inspector closing/reopening and message input with Computer Use. Capture the result and verify the three panes and their controls. Report any remaining mismatch or unavailable backend capability explicitly.
