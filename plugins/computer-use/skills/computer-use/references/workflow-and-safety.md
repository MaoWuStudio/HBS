# Desktop Control Recovery & Coordinate Reference

## Plan across batches

For example, check a preview while an export runs. Use only tools and fields in the current schemas.

1. If changes during the export matter, start `live_watch` with the actual `window_id`, a condition such as “report changes in preview quality and any error banner”, `mode: "observe_clip"`, an appropriate `duration_seconds` and `delivery: "collect"`. Keep the returned `watch_id`. Avoid expanding capture for unclear details.
2. Run the authorized steps in order. On async routes, a longer `run_tool_script` can use `task_handle: "export"`. Check delivery, progress and the expected state inside the script. Throw on failed prerequisites. Returning an error string counts as a normal return.
3. While it runs, prepare a separate script with `after_success: "export"` for a known follow-up such as reading the output directory. It starts after script and child-call success in this turn. A click receipt alone cannot establish that the export finished. Never queue a state-dependent click based on a predicted snapshot.
4. For watch reports call `live_watch` with `action: "read"` and the saved ID. Within a script use `(await tools.hbs.live_watch({action:"read",watch_id})).data.data`. Check `status` and `reports`. A read can return while still watching. `wait: true` waits for completion. Request `include_frame` on read only for a needed check.
5. Keep watch IDs, task handles and result refs separate. An async wait only settles calls. Inspect the actual receipts. On interruption, check the current state before retrying any input.

## Windows perception tiers and visual escalation

| Situation | Recommended call |
| --- | --- |
| Initial window / web document inspection | `observe({"window_id": "..."})` (default detail). Expand `[document]`, `[list]`, or `{folded=+N:use_root_ref}` via `root_ref` + `mode: "full"`. |
| Filtering specific controls | `observe({"window_id": "...", "query": "保存"})` or canonical role (`checkbox`, `radio`, `list_item`, `button`, `link`, `edit`, `combobox`). Never pass a window/page title as `query` (which hides child controls). |
| Unnamed controls (`perception_tier: "partial_unnamed"`) or custom visual selection state | `inspect_visual({"snapshot_id": "...", "target_ref": "@snap_1:12"})` or `region: [x1, y1, x2, y2]`. Works directly on UIA-only snapshots without a separate full image. |
| Blackbox canvas (`perception_tier: "empty_blackbox"` / `"ocr_augmented"`) or zero container bounds | `observe` automatically attaches OCR + screenshot on `empty_blackbox`; pass `inspect: true` only when UIA has no container bounds to anchor `inspect_visual`. |

## Coordinate spaces

- Every `observe` header reports `coordinate_space` (either `normalized_1000` in `[0, 1000]` or sent image pixels matching `sent_image_size_px`).
- Successful `inspect_visual` crops report `crop_id`, `coordinate_space`, and `crop_image_size_px`.
- On Windows, use a supplied `live_frame` with its `window_id` and 0–1000 window coordinates for a clear first action. For the immediate next left click only, a visible crop offering `post_visual.next_click` accepts a direct `act` call with just `point` in normalized crop coordinates.
- For ordinary calls using `point` or `to_point`, follow the current observation.
  - Pass `crop_id` when the point was measured inside an `inspect_visual` or `post_visual` crop.
  - Otherwise pass `snapshot_id` so the Host maps your coordinates back to the exact captured window canvas (`R_canvas`), including any owned popup union bounds.
  - Never mix coordinates from an older `snapshot_id` with a newer window layout.
  - On Wayland, control refs and shared images use separate handles. Use points only with the corresponding authorized share. The shared monitor can include other apps and input can follow the desktop focus.

## Error code recovery matrix

| `error_code` | Meaning | Recommended recovery |
| --- | --- | --- |
| `ERR_STALE_REF` | Observation or target no longer valid. | Use the valid same-turn evidence identified by the receipt, or observe again if missing. Check progress and relocate the target before continuing. |
| `ERR_WINDOW_MINIMIZED` | Target window is iconic and cannot be captured or clicked via pointer fallback. | Call `window_manage` with `{"op": "restore", "window_id": "..."}`, then `observe`. |
| `ERR_OCCLUDED` | Target click point is covered by another window during `SendInput` fallback. | Prefer a UIA `target_ref` if available; otherwise call `window_manage` with `{"op": "focus", "window_id": "..."}`, re-observe, and retry if `retry === "safe"`. |
| `ERR_WINDOW_NOT_FOUND` | Window handle closed or belongs to a terminated dialog. | Call `window_manage` with `{"op": "list"}` to inspect currently open windows. |
| `ERR_SHARE_REQUIRED` | A Wayland accessibility handle does not carry screen or input access. | Use an accessible control if possible. For pixels request an explicit share and let the user choose the source. |
| `ERR_SHARE_CANCELLED`, `ERR_SHARE_DENIED`, `ERR_SHARE_ENDED` | No active grant for this operation. | Stop using the share. Never retry a denied request automatically. |
| `ERR_FOCUS_DENIED` | The desktop denied foreground activation. | Ask the user to bring the intended window to the front. Observe it again before continuing with pointer or keyboard input. |
| `USER_INTERRUPTED` | Physical user mouse/keyboard input or manual Pause/Stop interrupted automation. | Do not immediately re-send input. Inform the user or re-observe only when asked to continue. |
| `ERR_UIPI_ELEVATION_REQUIRED` | Target window runs at a higher integrity level (Administrator) without active elevation bridge authorization. | Ask the user to authorize Administrator window control in Desktop Control, then re-observe the target before acting (manual window focus cannot bypass UIPI). |
| `ERR_UIPI_ELEVATION_CANCELLED` | User declined the Windows UAC elevation prompt for an Administrator target window. | Stop automatic control of that elevated window and respect the user's choice. |
| `ERR_SECURE_DESKTOP_BLOCKED` | Windows is showing UAC, lock screen, or Ctrl+Alt+Del secure desktop. | Ask the user to complete or dismiss the system prompt before continuing. |
| `ERR_APP_UNRESPONSIVE` | Target window did not respond to Win32 message probing. | Wait briefly or inform the user that the target application is not responding. |
