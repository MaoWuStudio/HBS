# Desktop Control Recovery & Coordinate Reference

## Windows perception tiers and visual escalation

| Situation | Recommended call |
| --- | --- |
| Initial window / web document inspection | `observe({"window_id": "..."})` (no `force_vision`). Expand `[document]`, `[list]`, or `{folded=+N:use_root_ref}` via `root_ref` + `mode: "full"`. |
| Filtering specific controls | `observe({"window_id": "...", "query": "保存"})` or canonical role (`checkbox`, `radio`, `list_item`, `button`, `link`, `edit`, `combobox`). Never pass a window/page title as `query` (which hides child controls). |
| Unnamed controls (`perception_tier: "partial_unnamed"`) or custom visual selection state | `inspect_visual({"snapshot_id": "...", "target_ref": "@snap_1:12"})` or `region: [x1, y1, x2, y2]`. Works directly on UIA-only snapshots without calling `observe(force_vision: true)` first. |
| Blackbox canvas (`perception_tier: "empty_blackbox"` / `"ocr_augmented"`) or zero container bounds | `observe` automatically attaches OCR + screenshot on `empty_blackbox`; pass `force_vision: true` explicitly only when UIA has no container bounds to anchor `inspect_visual`. |

## Coordinate spaces

- Every `observe` header reports `coordinate_space` (either `normalized_1000` in `[0, 1000]` or sent image pixels matching `sent_image_size_px`).
- Every `inspect_visual` header reports `crop_id`, `coordinate_space`, and `crop_image_size_px`.
- When calling `act` with `point` / `to_point`:
  - Pass `crop_id` when the point was measured inside an `inspect_visual` crop.
  - Otherwise pass `snapshot_id` so the Host maps your coordinates back to the exact captured window canvas (`R_canvas`), including any owned popup union bounds.
  - Never mix coordinates from an older `snapshot_id` with a newer window layout.
  - On Wayland, control refs and shared images use separate handles. Use points only with the corresponding authorized share. The shared monitor can include other apps and input can follow the desktop focus.

## Error code recovery matrix

| `error_code` | Meaning | Recommended recovery |
| --- | --- | --- |
| `ERR_STALE_REF` | Target control closed, re-rendered, or moved significantly since `snapshot_id`. | Use the fresh `snapshot_id` and `@<snapshot_id>:<seq>` refs in `post_observation` when attached; otherwise call `observe` on `window_id`. |
| `ERR_WINDOW_MINIMIZED` | Target window is iconic and cannot be captured or clicked via pointer fallback. | Call `window_manage` with `{"op": "restore", "window_id": "..."}`, then `observe`. |
| `ERR_OCCLUDED` | Target click point is covered by another window during `SendInput` fallback. | Prefer a UIA `target_ref` if available; otherwise call `window_manage` with `{"op": "focus", "window_id": "..."}`, re-observe, and retry if `retry === "safe"`. |
| `ERR_WINDOW_NOT_FOUND` | Window handle closed or belongs to a terminated dialog. | Call `window_manage` with `{"op": "list"}` to inspect currently open windows. |
| `ERR_SHARE_REQUIRED` | A Wayland accessibility handle does not carry screen or input access. | Use an accessible control if possible. For pixels request an explicit share and let the user choose the source. |
| `ERR_SHARE_CANCELLED`, `ERR_SHARE_DENIED`, `ERR_SHARE_ENDED` | No active grant for this operation. | Stop using the share. Never retry a denied request automatically. |
| `ERR_FOCUS_DENIED` | The desktop denied foreground activation. | Ask the user to bring the intended window to the front. Observe it again before continuing with pointer or keyboard input. |
| `USER_INTERRUPTED` | Physical user mouse/keyboard input or manual Pause/Stop interrupted automation. | Do not immediately re-send input. Inform the user or re-observe only when asked to continue. |
| `ERR_UIPI_ELEVATION_REQUIRED` | Target window runs at a higher integrity level (Administrator) than HBS. | Explain that Administrator windows require manual user interaction under Windows UIPI. |
| `ERR_SECURE_DESKTOP_BLOCKED` | Windows is showing UAC, lock screen, or Ctrl+Alt+Del secure desktop. | Ask the user to complete or dismiss the system prompt before continuing. |
| `ERR_APP_UNRESPONSIVE` | Target window did not respond to Win32 message probing. | Wait briefly or inform the user that the target application is not responding. |
