# Host Tools Bridge Contract (`set_host_tools`)

- **Status:** Frozen v1.0 (Stage 5 / Slice 5B)
- **OMP Runtime Baseline:** Pinned OMP `v19.4.4` RPC Protocol v2 (`set_host_tools`, `host_tool_call`, `host_tool_result`, `host_tool_cancel`)
- **Security Dependencies:**
  - [`docs/contracts/file-reference-and-preview.md`](file-reference-and-preview.md) (`resolveMessageFileLink`)
  - [`docs/contracts/omp-adapter.md`](omp-adapter.md) (RPC v2 framing & per-chat session isolation)
  - [`docs/decisions/browser-host.md`](../decisions/browser-host.md) (isolated `WebContentsView` boundaries)

## 1. Design Principles & Opt-In Gate

1. **Opt-in per chat (default `false`):**
   - Native desktop host tools are **disabled by default** for every chat thread.
   - Users explicitly toggle `Host Tools: Off` / `Host Tools: On` in the session controls bar (`#session-host-tools-btn`), which calls `omp-desktop:set-host-tools-enabled`.
   - When toggled **On**, Main registers the allowlisted tools on the chat's running OMP adapter via `set_host_tools` (and automatically re-registers on adapter start/restart if the chat remains opted in).
   - When toggled **Off**, Main calls `set_host_tools` with `tools: []` on any running adapter and fails closed on any stray inbound `host_tool_call` with `isError: true` and `HOST_TOOLS_DISABLED`.
2. **Strict 2-Tool Allowlist:**
   - Only two desktop-UI tools may ever be registered or executed through this bridge:
     1. `desktop_open_preview`
     2. `desktop_list_open_tabs`
   - Any other tool name received in `host_tool_call` is immediately rejected with `isError: true` (`UNKNOWN_HOST_TOOL`).
   - Host tools never execute shell commands, write files, alter approval mode, or expose desktop IPC to guest `WebContentsView` pages.
3. **Mandatory Main-Process Path Containment (`resolveMessageFileLink`):**
   - `desktop_open_preview` **MUST** delegate 100% of path validation and viewer selection to `resolveMessageFileLink()` in `src/main/path-resolver.ts`, using the calling chat's `owningBinding`.
   - Traversal (`../`), UNC (`\\server\share\...`), device paths (`\\?\...`), NTFS ADS, escaping symlinks/junctions, out-of-workspace absolute paths, and unattached standalone paths are rejected identically to user-clicked links and return `isError: true` with the exact `PathResolutionErrorCode`.
4. **Per-Chat Isolation (`ACC-12` + `ACC-15`):**
   - `desktop_list_open_tabs` returns only the open-tab snapshot belonging to the calling `chatId` (never another chat's tabs).
   - `desktop_open_preview` carries the calling `chatId` and owning workspace binding; the renderer only focuses the right-hand preview pane for the matching chat.

## 2. Wire Contract (OMP `v19.4.4` RPC v2)

### 2.1 Tool Registration (`Desktop -> OMP`)

```json
{
  "id": "omp-4",
  "type": "set_host_tools",
  "tools": [
    {
      "name": "desktop_open_preview",
      "label": "Open Desktop Preview",
      "description": "Open or focus a workspace-contained file or folder in the OMP Desktop right-hand preview pane.",
      "parameters": {
        "type": "object",
        "properties": {
          "target": { "type": "string", "description": "Workspace-relative or workspace-contained path to open." },
          "startLine": { "type": "integer", "minimum": 1 },
          "endLine": { "type": "integer", "minimum": 1 },
          "preferSourceView": { "type": "boolean" }
        },
        "required": ["target"],
        "additionalProperties": false
      }
    },
    {
      "name": "desktop_list_open_tabs",
      "label": "List Desktop Open Tabs",
      "description": "List the preview tabs currently open in the active chat's right-hand pane.",
      "parameters": {
        "type": "object",
        "properties": {},
        "additionalProperties": false
      }
    }
  ]
}
```

Response (`OMP -> Desktop`):

```json
{
  "id": "omp-4",
  "type": "response",
  "command": "set_host_tools",
  "success": true,
  "data": { "toolNames": ["desktop_open_preview", "desktop_list_open_tabs"] }
}
```

### 2.2 Inbound Call & Cancellation (`OMP -> Desktop`)

```json
{
  "type": "host_tool_call",
  "id": "htc-1",
  "toolCallId": "call_001",
  "toolName": "desktop_open_preview",
  "arguments": { "target": "src/hello.ts", "startLine": 2, "endLine": 3 }
}
```

Optional cancellation frame:

```json
{
  "type": "host_tool_cancel",
  "id": "htc-cancel-1",
  "targetId": "htc-1"
}
```

### 2.3 Tool Result (`Desktop -> OMP`)

Every `host_tool_result` frame MUST return a valid OMP `AgentToolResult` payload (`result.content` array containing `{ "type": "text", "text": "..." }`):

```json
{
  "type": "host_tool_result",
  "id": "htc-1",
  "result": {
    "content": [{ "type": "text", "text": "Opened source preview for src/hello.ts (L2-L3)." }],
    "details": {
      "ok": true,
      "viewerKind": "source",
      "displayPath": "src/hello.ts",
      "tabKey": "source:..."
    }
  },
  "isError": false
}
```

Failure / security rejection example:

```json
{
  "type": "host_tool_result",
  "id": "htc-2",
  "result": {
    "content": [{ "type": "text", "text": "OUT_OF_WORKSPACE: Path escapes the bound project workspace." }],
    "details": { "ok": false, "code": "OUT_OF_WORKSPACE" }
  },
  "isError": true
}
```

## 3. Acceptance Criteria (`ACC-15`)

- `ACC-15`:
  1. Host tools default to **Off** (`HOST_TOOLS_DISABLED` if invoked before opt-in).
  2. Toggling **Host Tools: On** sends `set_host_tools` registering exactly `desktop_open_preview` and `desktop_list_open_tabs`.
  3. `desktop_open_preview` rejects `../` traversal, UNC paths (`\\server\share\...`), and escaping symlinks with `isError: true` and never opens a tab.
  4. `desktop_open_preview` on a valid workspace file with optional `startLine`/`endLine` returns `isError: false`, opens/focuses the expected right-hand tab, and highlights the requested lines.
  5. `desktop_list_open_tabs` returns only the calling chat's open tabs (including the newly opened preview tab).
