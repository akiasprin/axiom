# Sketch mode

`/sketch` guides a conversation from an idea to a plan someone can implement. Start with the ideal outcomes and rank the ones that could compete. Sketch asks one consequential question at a time. For a concrete choice, the terminal picker shows the practical gain and cost of each option. A full ranking or an open answer can be given in the conversation.

## Review after each answer

Sketch reconciles each new answer with the facts, constraints, priorities, and decisions already recorded. A reply can add a fact, confirm a tentative choice, change the order of ideal outcomes, or reopen an earlier decision. The transcript shows the latest graph changes and highlights decisions that need review. If nothing materially changes, Sketch records that the answer was reviewed. Sketch reviews pending answers from oldest to newest before showing another question or saving a draft. The next question addresses the open point with the most impact on the user's priorities.

The picker presents a single choice question. If a Sketch turn is interrupted while the picker is waiting, sending a new prompt skips that picker. Use `/retry` to resume it while the interrupted turn is still available.

The graph records what the user said, the reasons for choices, and the relationships among them. Each node has a stable ID. Links can connect any two relevant nodes in either direction, so a constraint raised late can affect a decision made early. A link names its relationship and explains the connection. Sketch distinguishes confirmed, tentative, open, needs-review, and superseded nodes. Each node shows its three most recent distinct source excerpts. The journal retains earlier graph revisions. [Graph storage and tools](../packages/harness/src/session/sketch_graph.ts)

For example, a plan can start with an outcome of reviewing every request the same day and a decision to route approval to the owner. A later answer about the owner being unavailable links back to that decision and flags it for review. An audit requirement can also link to the open question about how a delegate receives approval authority.

```mermaid
flowchart LR
  O[Same-day review] -->|affects| A[Owner approves]
  C[Owner may be unavailable] -->|conflicts with| A
  A -->|affects| Q[Who can approve in their absence?]
  T[Every decision is auditable] -->|affects| Q
```

## Use Sketch in Bridge WebUI

Select the **Sketch** icon below the message field to browse the decision graph or turn the mode on or off. The icon is highlighted when Sketch is active. You can also use `/sketch`, `/sketch off`, and `/sketch graph`. The terminal and browser share the mode while the same session is running. You can answer choices in either client, including with a custom answer. Select a node to see its priority, status, evidence, and links to other decisions. The browser can also open the saved graph for a historical session without starting its runtime. If the runtime has exited, enable Sketch again to continue in the mode.

## Browse and save the graph

Use `/sketch graph` or press `F4` to browse the graph. The terminal header shows `F4 Sketch`, shortened to `F4` when space is limited. The overview orders ranked outcomes by priority. Use the arrow keys to select a node and `Enter` to read its detail and source excerpts. `Tab` or `Shift+Tab` selects an incoming or outgoing link, and `Enter` follows it. `Esc` goes back. You can also use `F4` while a Sketch question is waiting for your answer. The graph remains available after `/sketch off` and when the same session is reopened. Rewinding the session also rewinds the graph and refreshes its exported diagram. [Terminal graph view](../packages/tui/src/terminal/sketch_panel.ts)

Sketch saves graph updates in the session journal and writes `decision-graph.md` beside the other documents in `<session-id>.docs/`. The Markdown file includes a Mermaid diagram and a textual record of the nodes, links, and source excerpts. Reopening the session refreshes the diagram from the journal before you continue, including when an interruption left the diagram missing or out of date. The graph and its documents use the session's persistent storage. Each graph supports up to 48 nodes and 120 links to keep the view and model inputs bounded. A plan reviewed with the user can be saved there in a suitable format, such as HTML or Markdown. [Sketch configuration](../packages/tui/src/app/planning.ts)
