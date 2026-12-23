'use client';
// Embedded terminal: xterm.js bound to a daemon PTY over /ws/term/:ptyId.
// xterm touches window/DOM, so this component is client-only and imports xterm
// dynamically inside useEffect (never at module scope — SSR would crash).
//
// Statusbar composes primitives (StatusDot, ProviderBadge, BranchLabel, MeterBar,
// CtxBadge) per mockup .term-statusbar. Live status/ctx feeds arrive in the
// events-ws wave (Tasks 15/16); until then status is driven by the socket
// lifecycle (live → done on exit).

import { useEffect, useRef, useState, type ReactNode } from 'react';
// xterm's stylesheet — a static CSS side-effect import. Next handles CSS at
// build time (not executed as JS), so this is SSR-safe even in a client
// component; the xterm JS itself is still dynamically imported below.
import '@xterm/xterm/css/xterm.css';
import type { ProviderId } from '../../lib/client/types';
import { openTermSocket, type TermSocket } from '../../lib/client/ws-term';
import {
  bridgeHandoff,
  bridgeReview,
  getTermHistory,
  listWorkspaces,
  listWorkspacesShared,
  finishWorkspace,
  getSubagents,
  getGitChanges,
  uploadFile,
  getTasks,
  updateTask,
  type BridgeStart,
  type Task,
  type WorkspaceRecord,
  type WorkspaceFinishMode,
} from '../../lib/client/api';
import { heldByRun } from '../../lib/client/runs';
import { useAppState } from '../../lib/client/store';
import { useDetectedProviders, bridgeTarget } from '../../lib/client/providers';
import { retryRepaintUntilReady } from '../../lib/client/repaint-retry';
import { pasteText, pathsFromDrop } from '../../lib/client/drop-paths';
import { imagesFromClipboard } from '../../lib/client/clipboard-images';
import StatusDot from '../ui/StatusDot/StatusDot';
import ProviderBadge, { PROV } from '../ui/ProviderBadge/ProviderBadge';
import BranchLabel from '../ui/BranchLabel/BranchLabel';
import MeterBar from '../ui/MeterBar/MeterBar';
import CtxBadge from '../ui/CtxBadge/CtxBadge';
import Button from '../ui/Button/Button';
import Notice from '../ui/Notice/Notice';
import BridgeMenu from '../BridgeMenu/BridgeMenu';
import { registerTermSend } from '../../lib/client/term-send';
import { PrChip, useSessionPrs } from '../PrLinks/PrLinks';
import WorkspaceFinishPrompt from '../WorkspaceFinishPrompt/WorkspaceFinishPrompt';
import { osc52Text } from '../../lib/client/osc52';
import styles from './TerminalPane.module.scss';

export type TerminalPaneProps = {
  ptyId: string;
  // Bridge (handoff/review) targets a source session by project+sessionId. Only
  // resumed term tabs carry a sessionId (fresh spawns / bridge tabs don't), so
  // the bridge buttons hide when sessionId is absent.
  projectId?: string;
  sessionId?: string;
  provider?: ProviderId;
  branch?: string | null;
  tmuxName?: string | null;
  ctx?: { tokens: number; window: number } | null;
  // 'grid' = compact tile footer (live · provider · detach-safe); the grid tile
  // header already shows branch/ctx, so the footer stays minimal there.
  // Default (single-pane) keeps the rich statusbar (branch + ctx meter).
  variant?: 'default' | 'grid';
  // Clicking the `◦ N agents` chip opens the subagent viewer beside this terminal
  // (page.tsx owns the split). Absent → no chip (grid tiles, panes with no session).
  onOpenSubagents?: () => void;
  // Bumped by page.tsx when a {event:'subagents'} ping lands for this session, so the
  // chip's lazy poll re-runs live (not only on mount/focus).
  subagentPing?: number;
  // Teams v1.1: tmux teammateMode already tiles teammates INSIDE this terminal, so the
  // TeamPanel split is opt-in via this chip instead of auto-showing (mirrors the
  // subagent chip above, but toggles open/closed rather than open-only).
  isTeamLead?: boolean;
  teamMemberCount?: number;
  onOpenTeam?: () => void;
  // Clicking the +N/-N diff chip opens the changes panel beside this terminal
  // (page.tsx owns the split, same slot as the subagent viewer). Absent (grid
  // tiles) → the stats render as a plain non-clickable span.
  onOpenChanges?: () => void;
  // Clicking the ports chip opens the listening-ports panel for this repo.
  onOpenPorts?: () => void;
  // Clicking the browser chip opens the embedded browser panel, pointed at
  // whatever this session is serving (and offering to start it if nothing is).
  onOpenBrowser?: () => void;
  // Opens the agent-memory panel in the right pane. The panel owns the search, the
  // budget and the load — this pane only knows how to ask for it to be shown.
  onOpenMemory?: () => void;
  // More actions for this session, shown at the end of the single-pane statusbar.
  actions?: ReactNode;
  // Clicking the `>_` chip opens (idempotently spawns) a scratch shell in this
  // session's cwd, in the right-pane tab strip. Absent → no chip (grid tiles,
  // and the scratch pane's own TerminalPane, which passes no owner context).
  onOpenTerminal?: () => void;
  // Right-pane tab strip visibility (scratch-terminal edge G): the keepMounted
  // scratch panel stays in the tree but hidden (display:none) when another tab
  // is active. Flipping this back to true re-fits xterm on the next frame, since
  // a tab switch neither resizes the container (RO stays silent) nor changes
  // state.view (the other reassert trigger). Default true → agent panes unaffected.
  visible?: boolean;
};

// How long a failed drop/paste upload notice stays over the terminal.
const UPLOAD_ERROR_MS = 6000;

// A short, human reason for a failed upload. api.ts's req() falls back to
// "<full request path> -> <status>" when the server sent no {error} body —
// a wall of URL-encoded query string that means nothing in a one-line notice.
function uploadErrorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const status = /^\/api\/\S* -> (\d+)$/.exec(msg);
  if (status) return `server error (HTTP ${status[1]})`;
  return msg || 'unknown error';
}

// Aperture terminal theme — values from tokens.scss --term-* / --accent.
// (xterm needs a JS theme object; we mirror the token values here.)
function readVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export default function TerminalPane({
  ptyId,
  projectId,
  sessionId,
  provider,
  branch,
  tmuxName,
  ctx,
  variant = 'default',
  onOpenSubagents,
  subagentPing,
  isTeamLead,
  teamMemberCount,
  onOpenTeam,
  onOpenChanges,
  onOpenPorts,
  onOpenBrowser,
  onOpenMemory,
  actions,
  onOpenTerminal,
  visible = true,
}: TerminalPaneProps) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<'live' | 'done'>('live');
  // True from mount until the first content paints (snapshot backfill or the
  // first live chunk, whichever wins) — drives the connecting overlay.
  const [connecting, setConnecting] = useState(true);
  const { state, dispatch } = useAppState();
  const [bridging, setBridging] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  // Escape hatch for the view-switch effect below: the main effect stores its
  // pushSize closure here so size can be reasserted from outside it.
  const pushSizeRef = useRef<(() => void) | null>(null);
  // Same escape hatch for writing INTO the PTY from outside the effect (the
  // file-drop handler below). Null while unmounted/reconnecting — drops no-op.
  // Returns false when the frame did not go out (socket mid-reconnect/closed).
  const sendRef = useRef<((data: string) => boolean) | null>(null);
  // Cmd/Ctrl-V only reaches the PTY when xterm's hidden textarea holds focus.
  // Nothing focused it on mount/reveal, and a click landing on the wrap's
  // padding (not xterm's screen) never focused it either — so paste silently
  // did nothing "more times than not". Focus explicitly on both paths.
  const focusRef = useRef<(() => void) | null>(null);
  const [dropping, setDropping] = useState(false);
  // Drop/paste feedback over the terminal. `at` makes each failure a distinct
  // state value, so a repeat of the SAME message still restarts the
  // auto-dismiss timer. `sticky` = the user has something to act on (a saved
  // path that could not be typed): it stays, is selectable, and has a ×.
  const [notice, setNotice] = useState<{ msg: string; at: number; sticky: boolean } | null>(null);
  // A sticky notice is never replaced or cleared by a later action — new
  // messages are appended to it — so its saved path can't be lost.
  const showNotice = (msg: string, sticky = false) =>
    setNotice((prev) =>
      prev?.sticky ? { msg: `${prev.msg} · ${msg}`, at: Date.now(), sticky: true } : { msg, at: Date.now(), sticky },
    );
  const clearTransientNotice = () => setNotice((prev) => (prev?.sticky ? prev : null));

  // Drop a file on the terminal → its path is typed at the cursor.
  //   - our own Folder-panel rows and Finder drags in browsers that expose
  //     file:// URLs give the real path straight from the DataTransfer;
  //   - Chrome withholds local paths for File drops, so the file is copied
  //     into the repo's .seshmux/dropped/ and THAT path is pasted. It is the
  //     only way to hand Chrome-dropped Finder files to an agent at all.
  async function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDropping(false);
    const paths = pathsFromDrop(e.dataTransfer);
    if (paths.length) {
      if (!sendRef.current?.(pasteText(paths))) showNotice(`terminal is not connected — could not type ${paths.join(', ')}`, true);
      return;
    }
    await uploadAndType(Array.from(e.dataTransfer.files));
  }

  // Upload real Files to the repo's .seshmux/dropped/ and type their paths at
  // the cursor. Shared by the drop handler and the image-paste handler below.
  // Every failure is shown over the terminal (notice): a drop or paste that
  // quietly types nothing reads as "seshmux ignored me".
  async function uploadAndType(files: File[]) {
    if (!files.length) return;
    if (!projectId) {
      showNotice('upload failed: this terminal has no project to save into');
      return;
    }
    // One at a time (each upload buffers the whole file, client- and
    // server-side), and type whatever DID save even if some failed.
    const saved: { path: string; relPath: string }[] = [];
    const failed: string[] = [];
    for (const file of files) {
      try {
        saved.push(await uploadFile(projectId, branch, '.seshmux/dropped', file));
      } catch (e) {
        failed.push(uploadErrorText(e));
      }
    }
    // One combined message: upload failures AND a saved-but-untyped result
    // can both happen in one drop.
    const parts: string[] = [];
    if (failed.length) {
      const which = files.length > 1 ? `${failed.length} of ${files.length} files: ` : '';
      parts.push(`upload failed: ${which}${failed[0]}`);
    }
    let sticky = false;
    if (saved.length && !sendRef.current?.(pasteText(saved.map((s) => s.path)))) {
      // Saved but could not be typed — say where it went so it isn't lost,
      // and keep it up until dismissed so the path can be copied.
      parts.push(`terminal is not connected — saved as ${saved.map((s) => s.relPath).join(', ')}`);
      sticky = true;
    }
    if (parts.length) showNotice(parts.join(' · '), sticky);
    else clearTransientNotice();
  }

  // Auto-dismiss: a plain notice is feedback on one action, not a state.
  useEffect(() => {
    if (!notice || notice.sticky) return;
    const t = setTimeout(() => setNotice(null), UPLOAD_ERROR_MS);
    return () => clearTimeout(t);
  }, [notice]);

  // Pasting a screenshot (an image on the clipboard) carries no text, so
  // xterm has nothing to write and the paste silently did nothing. Reached by
  // a browser paste event only — right-click/Edit-menu paste, Cmd-V on macOS,
  // Ctrl+Shift+V where the browser maps it. Plain Ctrl+V on Windows/Linux is
  // turned into ^V by xterm and never fires a paste event (see
  // clipboard-images.ts).
  // Same trick as a Chrome file drop: upload the bytes, type the path — which
  // is what an agent needs to read the image anyway. Text pastes fall through
  // to xterm untouched. imagesFromClipboard also reads clipboardData.items: a
  // screenshot is often there only, with .files empty.
  //
  // Wired as a CAPTURE listener on purpose: xterm's own paste handler on its
  // hidden textarea calls stopPropagation(), so a bubble-phase React onPaste
  // (delegated at the root) never sees a paste aimed at the terminal. Capture
  // runs first; for an image we also stop the event so xterm doesn't write an
  // empty (bracketed) paste into the PTY.
  function handlePaste(e: React.ClipboardEvent) {
    const images = imagesFromClipboard(e.clipboardData);
    if (!images.length) return;
    e.preventDefault();
    e.stopPropagation();
    void uploadAndType(images);
  }

  // Reassert PTY size on EVERY tabs⇄grid⇄(future views) switch — panes that
  // survive a switch (or whose container math lands on the same px width)
  // won't fire the ResizeObserver, and a PTY shrunk by another client stays
  // narrow until poked. rAF lets the new layout settle before fitting.
  useEffect(() => {
    requestAnimationFrame(() => pushSizeRef.current?.());
  }, [state.view]);

  // Fit-on-reveal (scratch-terminal edge G): a right-pane tab switch un-hides
  // this pane without resizing its container (RO silent) or touching state.view,
  // so xterm keeps its stale geometry — MIN_FIT_COLS froze it while display:none.
  // Reassert size on the next frame once the reveal has laid out. No-op for
  // always-visible agent panes (visible defaults true and never flips).
  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => {
      pushSizeRef.current?.();
      // Grid mounts many panes at once — they'd fight over focus, so only the
      // single-pane view claims it (mount = a tab switch to this terminal).
      if (variant !== 'grid') focusRef.current?.();
    });
  }, [visible, variant]);

  useEffect(() => {
    let disposed = false;
    let term: import('@xterm/xterm').Terminal | null = null;
    let fit: import('@xterm/addon-fit').FitAddon | null = null;
    let socket: TermSocket | null = null;
    let ro: ResizeObserver | null = null;
    let roTimer: ReturnType<typeof setTimeout> | null = null;
    let onFocus: (() => void) | null = null;
    let themeObserver: MutationObserver | null = null;
    let unregisterSend: (() => void) | null = null;

    (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }, { WebglAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
        import('@xterm/addon-web-links'),
        import('@xterm/addon-webgl'),
      ]);
      if (disposed || !mountRef.current) return;

      term = new Terminal({
        fontFamily: readVar('--mono', 'monospace'),
        fontSize: 12,
        theme: {
          background: readVar('--term-bg', '#0a0d11'),
          foreground: readVar('--term-text', '#c9d3dc'),
          cursor: readVar('--accent', '#2dd4bf'),
        },
        cursorBlink: true,
        scrollback: 5000,
        // Without tmux (Windows) the TUI repaints with ESC[2J; keep the erased
        // screen in scrollback instead of discarding it.
        scrollOnEraseInDisplay: true,
      });
      fit = new FitAddon();
      term.loadAddon(fit);
      // Cmd/Ctrl-click opens URLs; a plain click stays a click, so selecting text
      // over a link (or clicking through to focus the pane) still works.
      term.loadAddon(
        new WebLinksAddon((ev, uri) => {
          if (!(ev as MouseEvent).metaKey && !(ev as MouseEvent).ctrlKey) return;
          window.open(uri, '_blank', 'noopener,noreferrer');
        }),
      );
      term.open(mountRef.current);
      // The agent's TUI or tmux copies by OSC 52 when it draws the selection itself: without this, text
      // that shows as selected was never copied. Text merely printed in a terminal must not fill the
      // clipboard, so one write is taken, and only just after the user selected with the mouse (a drag, or
      // a double click), or pressed Ctrl+C on that selection, while the program has the mouse.
      let armedAt = 0;
      let selected = false; // the user selected with the mouse and pressed no other key since
      let downAt: [number, number] | null = null;
      // Only while the program has the mouse: otherwise xterm holds the selection and copies it itself.
      const theirs = () => term?.modes.mouseTrackingMode !== 'none';
      const arm = () => void (armedAt = Date.now());
      mountRef.current.addEventListener('mousedown', (e) => void (downAt = [e.clientX, e.clientY]), true);
      mountRef.current.addEventListener(
        'mouseup',
        (e) => {
          const dragged = downAt && Math.abs(e.clientX - downAt[0]) + Math.abs(e.clientY - downAt[1]) > 3;
          selected = theirs() && (!!dragged || e.detail >= 2);
          if (selected) arm();
        },
        true,
      );
      mountRef.current.addEventListener(
        'keydown',
        (e) => {
          if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
          // Ctrl+C copies such a selection. Without one it is an interrupt, and arms nothing.
          if (selected && theirs() && e.ctrlKey && e.key.toLowerCase() === 'c') arm();
          selected = false;
        },
        true,
      );
      term.parser.registerOscHandler(52, (data) => {
        const text = Date.now() - armedAt < 1500 ? osc52Text(data) : null;
        armedAt = 0;
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
        return true;
      });
      // GPU drawing. Without WebGL, or once the browser drops the context, xterm uses the DOM.
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      } catch {}
      focusRef.current = () => term?.focus();
      // The reveal effect above already fired (its rAF beats these dynamic
      // imports), so claim focus here too — otherwise a freshly opened tab
      // can't paste until it's clicked.
      if (visible && variant !== 'grid') term.focus();

      // ATTACH FLOW (no raw replay — see ws-term.ts replay=0): raw ring bytes
      // are recorded at whatever widths the pane historically had, and painting
      // them into a differently-sized pane is what garbled every reattach. The
      // socket attaches SILENT; we resize tmux to OUR width first, then paint
      // ONE atomic width-correct capture-pane snapshot (the daemon's history
      // RPC), then WINCH tmux into repainting the live screen below it. Live
      // output streams on top from there — one width, no reset races.
      let ptyCols = 0;
      let backfillTimer: ReturnType<typeof setTimeout> | null = null;
      // True once the pane has provably painted (data frame, backfill success,
      // or the degrade path settled). Until then, any resize that lands must
      // also request a backfill: onSize's one-shot trigger can lose the race
      // against a 0×0 grid mount, and without this the pane sits on
      // "connecting…" with a healthy socket until something else repaints it.
      let backfillDone = false;

      // Fit the LOCAL xterm only when the container proposes sane dimensions.
      // A bare fit.fit() on a 0×0/hidden mount (grid panels render hidden
      // until GridView measures its workspace) shrinks the local xterm to
      // ~2 cols — the PTY guard below stops that reaching tmux, but any LIVE
      // output streaming in during that window hard-wraps at 2 cols into the
      // local scrollback and never reflows (the "shredded" scrollback bug).
      // Keeping the previous geometry while degenerate means incoming bytes
      // keep wrapping at the last real width.
      //
      // The floor is 24×3, not 10×3: fits that pass this gate get pushed to
      // the SHARED PTY (one tmux session feeds every view of this session),
      // and a momentarily ~100px pane at 12 cols is enough to shred every
      // other view's history one word per line (observed: tmux history with
      // the banner wrapped 1 char/row). Below 24 cols nothing is readable
      // anyway — freezing at the last real width is strictly better than
      // propagating it.
      const MIN_FIT_COLS = 24;
      const safeFit = (): boolean => {
        if (disposed || !fit || !term) return false;
        try {
          const dims = fit.proposeDimensions();
          if (!dims || !Number.isFinite(dims.cols) || dims.cols < MIN_FIT_COLS || dims.rows < 3) return false;
          fit.fit();
          return true;
        } catch {
          return false; // transient fit errors during teardown
        }
      };

      // Sanity-gated resize: never propagate teardown/zero-size fits (a
      // disposing grid pane firing its ResizeObserver once more must not
      // shrink the shared PTY under the pane that replaced it).
      const pushSize = () => {
        if (disposed || !fit || !term || !socket) return;
        if (!safeFit()) return;
        if (term.cols >= 10 && term.rows >= 3) {
          socket.resize(term.cols, term.rows);
          if (!backfillDone) scheduleBackfill();
        }
      };

      // Force tmux to repaint the current screen even if it's already at our
      // size (rows-1 → rows WINCH dance).
      const forceRepaint = () => {
        if (disposed || !term || !socket) return;
        if (term.cols < 10) return;
        socket.resize(term.cols, Math.max(2, term.rows - 1));
        socket.resize(term.cols, term.rows);
        ptyCols = term.cols;
      };

      // Paint history + live screen. RIS ('\x1bc') goes through the WRITE
      // QUEUE (never term.reset()) so bytes already queued can't paint after
      // the wipe. History failure (older daemon, tmux gone) degrades to just
      // the repaint — live screen only, still clean.
      // The wipe also clears what the agent's TUI switched on once at its start, and nothing sends that again: a
      // page opened later never saw it at all. Without bracketed paste, xterm sends a pasted block line by line,
      // and each line is sent to the agent as a message. Agents only: an old shell would print the markers.
      const afterWipe = provider ? '\x1b[?2004h' : '';
      const backfill = async () => {
        if (disposed || !term || !socket) return;
        // DEGRADE path (daemon predating the history RPC → 200 supported:false,
        // or a real failure): we just wiped the pane with NO data. If the initial
        // fit hasn't settled (cols<10) forceRepaint no-ops — retry until it's
        // paintable (or give up bounded) instead of clearing the overlay over a
        // permanently blank pane.
        const degrade = () => {
          if (disposed || !term) return;
          term.write('\x1bc' + afterWipe);
          retryRepaintUntilReady(
            () => (disposed || !term ? 0 : term.cols),
            forceRepaint,
            () => {
              backfillDone = true;
              if (!disposed) setConnecting(false);
            },
            (cb) => requestAnimationFrame(cb),
          );
        };
        try {
          const { supported, data } = await getTermHistory(ptyId);
          if (disposed || !term || !socket) return;
          if (!supported) return degrade(); // expected on an old daemon — silent, no error
          term.write('\x1bc' + (data ? data + '\r\n' : '') + afterWipe);
          // SUCCESS path — unchanged: history painted data regardless of
          // repaint outcome, so forceRepaint's cols<10 no-op was never
          // observable here.
          forceRepaint();
          backfillDone = true;
          if (!disposed) setConnecting(false);
        } catch {
          degrade();
        }
      };

      // Debounced trigger: resize must land in tmux (and tmux rewrap) before
      // the capture, or the snapshot comes back at the OLD width.
      const scheduleBackfill = () => {
        if (backfillTimer) clearTimeout(backfillTimer);
        backfillTimer = setTimeout(() => {
          backfillTimer = null;
          if (!disposed) void backfill();
        }, 200);
      };

      // Defer the first fit to the next frame: run synchronously here the mount
      // may not have its final flex size yet, so cols/rows come out wrong and the
      // agent TUI paints squished. rAF lets layout settle first. The PTY resize
      // itself waits for the server's size frame (onSize) — see below.
      requestAnimationFrame(() => {
        safeFit(); // no-op if the mount isn't laid out yet
      });

      // Fallback for a server that never sends the size frame: just push our
      // size once the socket has been open a beat.
      let sizeFallback: ReturnType<typeof setTimeout> | null = null;

      socket = openTermSocket(ptyId, {
        onData: (data) => {
          term?.write(data);
          backfillDone = true;
          if (!disposed) setConnecting(false); // content on screen — overlay off
        },
        onSize: (cols) => {
          ptyCols = cols;
          if (sizeFallback) clearTimeout(sizeFallback);
          if (disposed || !fit || !term || !socket) return;
          if (!safeFit()) {
            // Mount not laid out yet (grid mounts N panes at once — this pane
            // can still measure 0 wide when the size frame lands). This is the
            // ONLY trigger for the initial backfill, so a bare return leaves
            // the pane stuck on "connecting…" forever (BUG B's unpatched
            // success-path twin). Poll until fit yields a paintable width,
            // then run the same resize+backfill; bounded so a genuinely
            // hidden pane gives up without wedging the overlay.
            retryRepaintUntilReady(
              () => (safeFit() && term ? term.cols : 0),
              () => {
                if (disposed || !term || !socket) return;
                socket.resize(term.cols, term.rows);
                scheduleBackfill();
              },
              () => {
                if (!disposed) setConnecting(false);
              },
              (cb) => requestAnimationFrame(cb),
            );
            return;
          }
          // Resize tmux to OUR width immediately — all live output from here
          // on is correct-width — then paint the atomic snapshot once tmux
          // has rewrapped (scheduleBackfill's small delay).
          socket.resize(term.cols, term.rows);
          scheduleBackfill();
        },
        onExit: () => {
          // Withdraw the writer HERE, not at unmount. The tab lives on after the PTY
          // dies (tab.status never becomes done for a term tab — the events hub maps
          // idle to live), so leaving the entry registered let the memory panel report
          // a successful load into a terminal that had already exited.
          unregisterSend?.();
          unregisterSend = null;
          if (!disposed) {
            setStatus('done');
            setConnecting(false);
          }
        },
        onOpen: () => {
          if (sizeFallback) clearTimeout(sizeFallback);
          sizeFallback = setTimeout(() => {
            if (!ptyCols) {
              // No size frame (older server) — assert our size and backfill anyway.
              pushSize();
              scheduleBackfill();
            }
          }, 500);
        },
        onReconnect: () => {
          // Server restarted (Task 18) — PTY still alive, attach was silent
          // (replay=0). Re-run the same resize→snapshot flow.
          if (!disposed) setStatus('live');
          pushSize();
          scheduleBackfill();
        },
      });

      term.onData((data) => socket?.send(data));
      // Shift+Enter → newline. xterm sends a bare \r for it (same as Enter), which
      // submits. \n (Ctrl+J) is the newline key both Claude Code and Codex accept,
      // and a plain shell treats it as Enter, so nothing else breaks.
      // Windows convention: Ctrl+C copies when text is selected (else it stays ^C /
      // interrupt) and Ctrl+V pastes. Left alone xterm sends both as raw control
      // bytes, so neither copy nor paste ever worked. Returning false for Ctrl+V
      // lets the browser fire a paste event, which xterm (text) and handlePaste
      // (images) both consume.
      const isWin = /Win/i.test(navigator.platform);
      term.attachCustomKeyEventHandler((ev) => {
        if (isWin && !ev.altKey && !ev.metaKey && ev.type === 'keydown') {
          const k = ev.key.toLowerCase();
          // Ctrl+Shift+C and Ctrl+Insert are copy in Windows terminals, with or without a selection: sent on
          // as ^C they would interrupt the agent. Chrome opens its inspector on Ctrl+Shift+C, hence preventDefault.
          const copyOnly = ev.ctrlKey && ((k === 'c' && ev.shiftKey) || k === 'insert');
          if (copyOnly || (ev.ctrlKey && k === 'c' && term?.hasSelection())) {
            if (copyOnly) ev.preventDefault();
            if (term?.hasSelection()) {
              // navigator.clipboard is missing when seshmux is opened by a LAN address. The old command then
              // fires a copy event, which xterm fills with its selection.
              if (navigator.clipboard) void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
              else document.execCommand('copy');
            }
            return false;
          }
          // Left to the browser, these fire a paste event.
          if ((ev.ctrlKey && k === 'v') || (ev.shiftKey && !ev.ctrlKey && k === 'insert')) return false;
        }
        if (ev.key !== 'Enter' || !ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey) return true;
        if (ev.type === 'keydown') socket?.send('\n');
        return false;
      });
      sendRef.current = (data: string) => socket?.send(data) ?? false;
      // Publish the writer so the right pane can load memory into this session. Scoped
      // to the socket lifetime, so "a sender exists" means "this terminal is writable".
      unregisterSend = registerTermSend(ptyId, (data: string) => socket?.send(data) ?? false);

      // Resize xterm to its container and tell the PTY.
      // RO fires per animation frame during a seam drag (grid workspace) — debounce
      // the PTY resize RPC so the daemon isn't resized 60×/s; trailing call lands
      // the final size. One-shot reassert paths (focus/reconnect) stay immediate.
      ro = new ResizeObserver(() => {
        if (roTimer) clearTimeout(roTimer);
        roTimer = setTimeout(() => pushSize(), 120);
      });
      ro.observe(mountRef.current);

      // Reassert our size on window focus: another client (second browser
      // window, grid pane) may have resized the shared PTY smaller while this
      // pane sat unchanged — the container never resizes, so the ResizeObserver
      // stays silent and the terminal paints narrow until the user pokes it.
      // Live theme/accent toggle (BUG-5): xterm's theme is read once at
      // creation and never told about data-theme/data-accent flipping on
      // <html> afterward — re-read the same CSS vars and reassign on change.
      themeObserver = new MutationObserver(() => {
        if (disposed || !term) return;
        term.options.theme = {
          background: readVar('--term-bg', '#0a0d11'),
          foreground: readVar('--term-text', '#c9d3dc'),
          cursor: readVar('--accent', '#2dd4bf'),
        };
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-accent'],
      });

      onFocus = () => pushSize();
      window.addEventListener('focus', onFocus);
      // …and on clicking INTO the terminal (focusin bubbles from xterm's
      // textarea): window-focus alone misses the departed-client case where
      // the window never blurred — the PTY stays narrow until a remount.
      mountRef.current.addEventListener('focusin', onFocus);
      pushSizeRef.current = pushSize;
    })();

    return () => {
      disposed = true;
      pushSizeRef.current = null;
      sendRef.current = null;
      unregisterSend?.();
      unregisterSend = null;
      focusRef.current = null;
      if (roTimer) clearTimeout(roTimer);
      ro?.disconnect();
      themeObserver?.disconnect();
      if (onFocus) {
        window.removeEventListener('focus', onFocus);
        mountRef.current?.removeEventListener('focusin', onFocus);
      }
      socket?.close();
      term?.dispose();
    };
    // (backfill/fallback timers guard on `disposed`, so firing post-unmount is harmless)
  }, [ptyId]);

  const pct = ctx && ctx.window ? Math.round((ctx.tokens / ctx.window) * 100) : null;

  // Bridge needs a source session. Tabs that don't know their own sessionId
  // (fresh spawns, rehydrated PTYs) send the 'latest' sentinel — the server
  // resolves it to the project's newest session, which is this live one in
  // the common case. Require a REAL matched project (rehydrated PTYs can carry
  // a raw-cwd fallback projectId that no session store knows → guaranteed 404).
  const project = state.projects.find((p) => p.id === projectId);
  const bridgeSessionId = sessionId ?? 'latest';
  // Bridge targets the opposite DETECTED provider (mirrors Transcript). Label flips
  // by source provider — from a codex session the buttons say ✳ claude. No other
  // provider on this machine → no bridge actions at all.
  const sourceProvider: ProviderId = provider ?? project?.provider ?? 'claude';
  const otherProvider = bridgeTarget(sourceProvider, useDetectedProviders());
  const other = otherProvider ? PROV[otherProvider] : null;
  const canBridge = !!project && !!other;

  // Workspace chip + finish flow (Spec 1). Record lookup (dir + dirty count) is
  // by branch match against the project's worktree list; polled lazily (mount +
  // window focus), not on every keystroke.
  //
  // The gate used to be `branch.startsWith('agent/')` — seshmux's own naming
  // convention. That made every worktree created outside seshmux (an agent
  // running `git worktree add`, or the user by hand) invisible here. The list
  // now comes from git itself, so ask for any branch and let the match decide;
  // a plain main-repo session simply finds nothing and shows no chip.
  const isWorkspace = !!branch;
  const [wsRecord, setWsRecord] = useState<WorkspaceRecord | null>(null);
  const [finishOpen, setFinishOpen] = useState(false);
  const [finishBusy, setFinishBusy] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);

  // Shared fetch: dirty count MUST be current at the moment the user commits to
  // an action (not just on a lazy mount/focus poll), or the finish prompt's
  // typed-confirm gate can key off a stale (too-low) count and let a discard
  // through unconfirmed. Returns the fresh record so callers can act on it
  // immediately instead of racing React state.
  async function refreshWsRecord(): Promise<WorkspaceRecord | null> {
    if (!isWorkspace || !projectId) return null;
    try {
      const records = await listWorkspaces(projectId);
      const rec = records.find((r) => r.branch === branch) ?? null;
      setWsRecord(rec);
      return rec;
    } catch {
      return null; // best-effort chip data; terminal stays usable without it
    }
  }

  useEffect(() => {
    if (!isWorkspace || !projectId) return;
    let cancelled = false;
    const refresh = () => {
      listWorkspacesShared(projectId)
        .then((records) => {
          if (cancelled) return;
          setWsRecord(records.find((r) => r.branch === branch) ?? null);
        })
        .catch(() => {
          /* best-effort chip data; terminal stays usable without it */
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
    // isWorkspace is derived from branch every render — including it as a dep
    // alongside branch would be redundant, not stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isWorkspace, projectId, branch]);

  // Subagent chip: `◦ N agents` when this session spawned any subagents. N = running
  // count while a run is live, else the total. Polled lazily (mount + window focus, like
  // the workspace chip) plus on each {event:'subagents'} ping (subagentPing). Absent for
  // sessions with an empty tree — zero noise. Only a session-bearing default pane can open
  // the viewer, so gate the whole thing on a resolvable session + the open callback.
  const canShowSubagents = variant !== 'grid' && !!onOpenSubagents && !!projectId && !!sessionId;
  const [subagentCount, setSubagentCount] = useState<{ running: number; total: number }>({
    running: 0,
    total: 0,
  });
  useEffect(() => {
    if (!canShowSubagents || !projectId || !sessionId) return;
    let cancelled = false;
    const refresh = () => {
      getSubagents(projectId, sessionId)
        .then(({ nodes }) => {
          if (cancelled) return;
          setSubagentCount({
            running: nodes.filter((n) => n.status === 'running').length,
            total: nodes.length,
          });
        })
        .catch(() => {
          /* best-effort chip; terminal stays usable without it */
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, [canShowSubagents, projectId, sessionId, subagentPing]);
  const subagentChipCount = subagentCount.running || subagentCount.total;
  // Diff chip: +N/-N vs the repo's default branch (committed + dirty + untracked).
  // Polled while mounted — mounted == visible here (tabs view renders only the
  // active pane, grid renders every tile), so a tab switch remounts and fetches
  // fresh numbers immediately. Errors keep the last value; the bar never breaks.
  const [gitStats, setGitStats] = useState<{ added: number; removed: number; approx: boolean } | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    const refresh = () => {
      getGitChanges(projectId, branch)
        .then((res) => {
          // degraded = git failed server-side (index.lock contention etc) —
          // keep the last good numbers instead of blanking the chip.
          if (cancelled || res.degraded) return;
          setGitStats({
            added: res.added,
            removed: res.removed,
            approx: res.files.some((f) => f.approx),
          });
        })
        .catch(() => {
          /* best-effort chip; terminal stays usable without it */
        });
    };
    refresh();
    const timer = setInterval(refresh, 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, branch]);
  // PRs created in this session (chip in the single-pane statusbar; grid tiles
  // stay minimal). Only session-bearing panes can resolve PRs.
  const prs = useSessionPrs(variant !== 'grid' ? projectId : undefined, sessionId);
  // Team chip: shown as soon as this tab is a team lead (isTeamLead resolves
  // synchronously on spawn — see store.ts), no fetch of its own. The member
  // count is best-effort — it only appears once the panel has been opened at
  // least once and its roster resolved (page.tsx lifts just the count, not
  // the fetch).
  const canShowTeam = variant !== 'grid' && !!isTeamLead && !!onOpenTeam;
  // Scratch-terminal chip: a generic `>_` glyph (rule 5 — no logo assets, but a
  // shell isn't provider-specific anyway). Only in the single-pane statusbar of
  // a session-bearing terminal (page.tsx gates onOpenTerminal on activeTab.ptyId).
  const canShowTerminal = variant !== 'grid' && !!onOpenTerminal;

  // The saved task this workspace belongs to, so its review is in view when you merge.
  const [finishTask, setFinishTask] = useState<Task>();
  const [finishBlocked, setFinishBlocked] = useState<string>(); // a run is using it

  // Everything the choice depends on is read again first: the dirty count (the lazy mount/focus
  // poll above is not enough to gate a destructive discard safely), the task and the run.
  async function openFinish() {
    const [rec, board] = await Promise.all([refreshWsRecord(), getTasks().catch(() => null)]); // the server checks again
    const dir = (rec ?? wsRecord)?.dir;
    setFinishTask(board?.tasks.find((t) => t.dir === dir));
    setFinishBlocked(board && dir ? heldByRun(dir, board) : undefined);
    setFinishOpen(true);
  }

  // What to read about a finished one. Its tab stays until that is closed.
  const [finishResult, setFinishResult] = useState<string>();

  async function handleFinish(mode: WorkspaceFinishMode, force: boolean) {
    if (!wsRecord || finishBusy) return;
    setFinishBusy(true);
    setFinishError(null);
    try {
      const { hooksNote } = await finishWorkspace(wsRecord.dir, mode, force);
      // You merged it, so it is done. Its worktree is gone, so it has no other way forward.
      if (mode === 'merge' && finishTask) await updateTask(finishTask.id, { state: 'done' }).catch(() => {});
      if (hooksNote) setFinishResult(hooksNote);
      else closeFinished();
    } catch (e) {
      // merge conflict etc — surfaced in the prompt, worktree/branch/record survive.
      setFinishError((e as Error).message || 'finish failed');
    } finally {
      setFinishBusy(false);
    }
  }

  function closeFinished() {
    setFinishOpen(false);
    setFinishResult(undefined);
    dispatch({ type: 'closeTab', id: 'term-' + ptyId });
  }

  async function runBridge(start: (p: string, s: string) => Promise<BridgeStart>) {
    if (!canBridge || bridging) return;
    setBridging(true);
    setBridgeError(null);
    try {
      const { ptyId: newPtyId, tabMeta, provider: target } = await start(projectId!, bridgeSessionId);
      // The server resolved 'latest' to a real session id (tabMeta.linkSrc).
      // Backfill it onto OUR tab so buildBlocks can pair source↔linked and
      // the tabs-view 50/50 split renders.
      const resolvedSrc = tabMeta.linkSrc ?? sessionId;
      if (!sessionId && resolvedSrc) {
        const ownTab = state.tabs.find((t) => t.kind === 'term' && t.ptyId === ptyId);
        if (ownTab) dispatch({ type: 'setTabSession', tabId: ownTab.id, sessionId: resolvedSrc });
      }
      dispatch({
        type: 'openTerm',
        ptyId: newPtyId,
        projectId: projectId!,
        label: project?.name ?? tabMeta.projectPath.split('/').filter(Boolean).pop() ?? 'session',
        provider: target,
        linked: tabMeta.linked ?? true,
        linkedKind: tabMeta.linkedKind,
        // Server resolved 'latest' to a real id — tabMeta.linkSrc carries it.
        linkSrc: resolvedSrc,
      });
    } catch (e) {
      // No dedicated error area in the statusbar — surface via the buttons' title
      // attr (console.error alone isn't enough per the task).
      setBridgeError((e as Error).message || 'bridge failed');
      console.error('bridge failed', e);
    } finally {
      setBridging(false);
    }
  }

  // Once this session already has a handoff pair, hide "Continue in …" (the
  // pair IS the continuation — the split shows it); Review stays available.
  const hasHandoff = state.tabs.some(
    (t) => t.linked && t.linkedKind === 'handoff' && !!sessionId && t.linkSrc === sessionId,
  );

  // Bridge actions collapsed into one dropdown shared by both statusbar
  // variants. Glyphs ⇄/⊙ match LinkChip handoff/review; label flips to the
  // opposite provider.
  const bridgeActions = canBridge ? (
    <span className={styles.bridge}>
      <BridgeMenu
        other={other}
        otherProvider={otherProvider!}
        hasHandoff={hasHandoff}
        disabled={bridging}
        title={bridgeError ?? undefined}
        variant="chip"
        className={styles.bridgeBtn}
        up
        onHandoff={() => runBridge(bridgeHandoff)}
        onReview={() => runBridge(bridgeReview)}
      />
    </span>
  ) : null;

  return (
    <div className={styles.pane}>
      <div
        className={`${styles.termWrap} ${dropping ? styles.dropTarget : ''}`}
        onMouseDown={() => focusRef.current?.()}
        onPasteCapture={handlePaste}
        onDragOver={(e) => {
          // Only intercept FILE/URI drags. text/plain is deliberately excluded:
          // a text selection dragged inside xterm carries only that, and
          // intercepting it swallowed the drop (a path never came back, so
          // nothing was typed). Our own tree rows publish uri-list too.
          const t = e.dataTransfer.types;
          if (!t.includes('Files') && !t.includes('text/uri-list')) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(e) => void handleDrop(e)}
      >
        <div ref={mountRef} className={styles.term} />
        {connecting ? (
          <div className={styles.loading} aria-live="polite">
            <StatusDot status="live" size={7} pulse />
            <span>connecting…</span>
          </div>
        ) : null}
        {notice ? (
          // mousedown must not bubble to termWrap's focus-xterm handler, or
          // selecting the path in a sticky notice would be yanked away.
          <div
            className={`${styles.uploadError} ${notice.sticky ? styles.sticky : ''}`}
            onMouseDown={notice.sticky ? (e) => e.stopPropagation() : undefined}
          >
            <Notice
              tone="error"
              onDismiss={
                notice.sticky
                  ? () => {
                      setNotice(null);
                      // The × held focus and is about to unmount — hand it
                      // back to xterm so the next keystroke/paste lands.
                      focusRef.current?.();
                    }
                  : undefined
              }
            >
              {notice.msg}
            </Notice>
          </div>
        ) : null}
      </div>
      <div className={`${styles.statusbar} ${variant === 'grid' ? styles.grid : ''}`}>
        {/* Grid footer stays minimal: the tile HEADER already carries the provider
            icon + status dot, so repeat neither — only a dead PTY ("exited") is
            worth a footer flag there. Single-pane keeps the full state + badge. */}
        {variant !== 'grid' || status !== 'live' ? (
          <span className={styles.state}>
            {/* Single-pane statusbar dot pulses (design L160); the compact grid
                footer dot is static (design L205). */}
            <StatusDot status={status === 'live' ? 'live' : 'done'} size={7} pulse={variant !== 'grid'} />
            <span className={status === 'live' ? styles.live : styles.done}>
              {status === 'live' ? 'live' : 'exited'}
            </span>
          </span>
        ) : null}
        {provider && variant !== 'grid' ? <ProviderBadge provider={provider} withName /> : null}
        {/* Grid tiles show branch + ctx in the tile HEADER, so the footer stays
            minimal there. Single-pane keeps the rich statusbar. */}
        {variant !== 'grid' ? (
          <>
            {tmuxName ? <span className={styles.tmux}>tmux: {tmuxName}</span> : null}
            {/* mock's segment list omits branch (its data is model/cost/mode we
                don't have); branch IS real, so kept behind a divider. */}
            {branch ? (
              <>
                <span className={styles.divider} aria-hidden="true" />
                <BranchLabel branch={branch} />
              </>
            ) : null}
            {ctx && pct != null ? (
              <span className={styles.ctx}>
                <span className={styles.ctxLabel}>ctx</span>
                <span className={styles.meterSlot}>
                  <MeterBar pct={pct} tone="ctx" />
                </span>
                <CtxBadge tokens={ctx.tokens} window={ctx.window} />
              </span>
            ) : null}
          </>
        ) : null}
        {/* Subagent chip: only when this session spawned agents. Opens the viewer
            split beside the terminal. Count = running while live, else total. */}
        {canShowSubagents && subagentChipCount > 0 ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button variant="chip" title="View subagents" onClick={() => onOpenSubagents?.()}>
              ◦ {subagentChipCount} agent{subagentChipCount === 1 ? '' : 's'}
            </Button>
          </>
        ) : null}
        {/* Team chip: opt-in TeamPanel split (tmux teammateMode already tiles
            teammates inside this terminal — see components/TerminalPane.tsx docstring). */}
        {canShowTeam ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button variant="chip" title="View team roster" onClick={() => onOpenTeam?.()}>
              ⚑ {teamMemberCount != null ? `${teamMemberCount} ` : ''}team
            </Button>
          </>
        ) : null}
        {/* Diff stats: +N/-N vs the default branch. Clickable chip (opens the
            changes panel) in the single-pane statusbar; plain span in grid.
            Rendered even at +0/−0 — the chip is also the ONLY way into the file
            browser/search, which is just as useful on a clean branch. */}
        {gitStats ? (
          <>
            {variant !== 'grid' ? <span className={styles.divider} aria-hidden="true" /> : null}
            {(() => {
              // approx: an untracked file's count was size-capped — the total
              // is a lower bound, say so with a trailing +.
              const stats = (
                <>
                  <span className={styles.diffAdded}>
                    +{gitStats.added}
                    {gitStats.approx ? '+' : ''}
                  </span>
                  <span className={styles.diffRemoved}>−{gitStats.removed}</span>
                </>
              );
              return variant !== 'grid' && onOpenChanges ? (
                <Button
                  variant="chip"
                  className={styles.diffChip}
                  title="Browse and search files"
                  onClick={onOpenChanges}
                >
                  {/* Generic file glyph (hard rule 5) — signals the chip opens something. */}
                  <span className={styles.diffChipGlyph} aria-hidden="true">
                    ▤
                  </span>
                  {stats}
                </Button>
              ) : (
                <span className={styles.diffChip}>{stats}</span>
              );
            })()}
          </>
        ) : null}
        {/* Ports chip: listening ports whose owning process runs inside this
            repo (or a subdir — monorepo apps each report their own). */}
        {variant !== 'grid' && onOpenPorts ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button variant="chip" title="Listening ports" onClick={onOpenPorts}>
              ⇅ ports
            </Button>
          </>
        ) : null}
        {/* Browser chip: opens the embedded browser on this session's dev
            server. One port -> straight there; several -> the panel's chooser;
            none -> the panel offers the repo's own dev script. Generic glyph
            (hard rule 5) — a window, not any vendor's browser mark. */}
        {variant !== 'grid' && onOpenBrowser ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button variant="chip" title="Open this session's dev server in a browser" onClick={onOpenBrowser}>
              ⧉ browser
            </Button>
          </>
        ) : null}
        {/* Scratch terminal chip: opens a plain shell in this session's cwd in
            the right-pane tab strip (page.tsx owns spawn + panel). Generic glyph. */}
        {canShowTerminal ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button variant="chip" title="Open scratch terminal" onClick={() => onOpenTerminal?.()}>
              {'>_'}
            </Button>
          </>
        ) : null}
        {/* PRs created in this session: 1 = direct-open chip, >1 = dropdown. */}
        {variant !== 'grid' && prs.length > 0 ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <PrChip prs={prs} />
          </>
        ) : null}
        {/* Opens the memory panel in the right pane — browsing, curating and loading
            all live there, so this is a plain toggle rather than a second surface.
            Single-pane only: a grid tile has no room for the right pane. */}
        {variant !== 'grid' && projectId && onOpenMemory ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <Button
              variant="chip"
              title="Browse what earlier sessions learned, and load it into this one"
              onClick={onOpenMemory}
            >
              ◆ memory
            </Button>
          </>
        ) : null}
        {/* Bridge actions cluster on the right, before the tail. In grid the
            two buttons collapse to glyph + provider via CSS. */}
        {variant !== 'grid' ? actions : null}
        {bridgeActions}
        {/* Gated on the RECORD, not on `isWorkspace`: that's now true for any
            branch (see above), so an ordinary main-repo session would otherwise
            label itself "workspace · master". A match means git really does
            report this branch as a worktree of the project. */}
        {wsRecord ? (
          <span className={styles.tail}>
            <span className={styles.workspaceTail}>
              {wsRecord.external ? 'worktree' : 'workspace'} · {branch}
              {wsRecord.external ? '' : ` · ${wsRecord.filesChanged} file${wsRecord.filesChanged === 1 ? '' : 's'} changed`}
            </span>
            <Button
              variant="chip"
              className={styles.finishBtn}
              aria-label="Finish workspace" // its text is only a sign
              disabled={wsRecord.external}
              title={
                wsRecord.external
                  ? 'Created outside seshmux — finish it with git, or from the session that made it'
                  : 'Finish workspace'
              }
              onClick={() => void openFinish()}
            >
              ⌫
            </Button>
          </span>
        ) : null}
      </div>
      {finishResult || (wsRecord && !wsRecord.external) ? (
        <WorkspaceFinishPrompt
          open={finishOpen}
          branch={branch ?? ''}
          filesChanged={wsRecord?.filesChanged ?? 0}
          busy={finishBusy}
          error={finishError}
          result={finishResult}
          task={finishTask}
          blocked={finishBlocked}
          note={
            !finishTask?.base
              ? undefined
              : finishTask.merged
                ? `This work is already in ${finishTask.base}, so you can keep the branch or discard it. Merging here would also bring everything else it started from into the repo.`
                : `This work belongs in ${finishTask.base}. Merge it from its card on the Agents board. Merging here would also bring everything else it started from into the repo.`
          }
          onFinish={handleFinish}
          onClose={() => {
            if (finishResult) return closeFinished();
            setFinishOpen(false);
            setFinishError(null);
          }}
        />
      ) : null}
    </div>
  );
}
