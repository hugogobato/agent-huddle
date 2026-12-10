import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    clampPosition,
    computeWorkArea,
    defaultPosition,
    isRectOccludedByWindows,
    pickBestWindow,
} from './matcher.js';

const HUD_WIDTH = 310;
const DEFAULT_MARGIN = 18;
const STATE_DEBOUNCE_MS = 80;
const WM_CMD_DEBOUNCE_MS = 40;
const VISIBILITY_DEBOUNCE_MS = 140;
const FALLBACK_POLL_SECONDS = 3;
const CLOSE_ARM_SECONDS = 3;
const WM_CMD_MAX_AGE_SECONDS = 15;

const TEXT_DECODER = new TextDecoder('utf-8');
const TEXT_ENCODER = new TextEncoder();

function ellipsizedLabel(text, styleClass = '', expand = false) {
    const label = new St.Label({
        text: text ?? '',
        style_class: styleClass,
        x_expand: expand,
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    label.clutter_text.line_wrap = false;
    return label;
}

function moodFallbackDetail(mood) {
    switch (mood) {
    case 'needs_you':
        return 'waiting for your input';
    case 'working':
        return 'working…';
    case 'done':
        return 'session ended';
    case 'idle':
    default:
        return 'done · waiting for you';
    }
}

function badgeMeta(agentName) {
    const normalized = String(agentName || '').toLowerCase();
    if (normalized === 'claude')
        return {label: 'CLAUDE', cls: 'ah-badge-claude'};
    if (normalized === 'codex')
        return {label: 'CODEX', cls: 'ah-badge-codex'};
    if (normalized === 'agy')
        return {label: 'AGY', cls: 'ah-badge-agy'};
    return {label: (normalized || 'AGENT').toUpperCase(), cls: 'ah-badge-default'};
}

function actionStateGlyph(state) {
    if (state === 'failed')
        return {glyph: '✕', cls: 'ah-action-state-failed'};
    if (state === 'running')
        return {glyph: '⋯', cls: 'ah-action-state-running'};
    return {glyph: '✓', cls: 'ah-action-state-done'};
}

function windowTypeToString(windowType) {
    switch (windowType) {
    case Meta.WindowType.NORMAL:
        return 'normal';
    case Meta.WindowType.DIALOG:
    case Meta.WindowType.MODAL_DIALOG:
        return 'dialog';
    case Meta.WindowType.DESKTOP:
        return 'desktop';
    case Meta.WindowType.DOCK:
        return 'dock';
    case Meta.WindowType.MENU:
        return 'menu';
    case Meta.WindowType.DROPDOWN_MENU:
        return 'dropdown_menu';
    case Meta.WindowType.POPUP_MENU:
        return 'popup_menu';
    case Meta.WindowType.TOOLTIP:
        return 'tooltip';
    case Meta.WindowType.NOTIFICATION:
        return 'notification';
    case Meta.WindowType.SPLASHSCREEN:
        return 'splash';
    case Meta.WindowType.OVERRIDE_OTHER:
        return 'override_other';
    default:
        return 'normal';
    }
}

export default class AgentHuddleExtension extends Extension {
    enable() {
        this._enabled = true;
        this._signals = [];
        this._cancellable = new Gio.Cancellable();
        this._soupSession = new Soup.Session({timeout: 2});

        this._stateDir = GLib.getenv('AGENT_HUDDLE_HOME') ||
            GLib.build_filenamev([GLib.get_home_dir(), '.agent-huddle']);
        this._stateFilePath = GLib.build_filenamev([this._stateDir, 'state.json']);
        this._serverFilePath = GLib.build_filenamev([this._stateDir, 'server.json']);
        this._prefsFilePath = GLib.build_filenamev([this._stateDir, 'ui-prefs.json']);
        this._wmCommandsDir = GLib.build_filenamev([this._stateDir, 'wm-commands']);

        try {
            GLib.mkdir_with_parents(this._wmCommandsDir, 0o700);
        } catch (_err) {
            // Directory may be read-only in unusual environments; continue gracefully.
        }

        this._prefs = {x: null, y: null, collapsed: false, hidden: false, alwaysOnTop: false};
        this._state = {
            updated_at: null,
            counts: {total: 0, working: 0, needs_you: 0, idle: 0},
            agents: [],
        };
        this._lastStateRaw = null;
        this._serverInfo = null;
        this._expandedIds = new Set();
        this._armedClose = new Map();
        this._processingWmCmds = new Set();
        this._windowSignals = new Map();

        this._pollSource = 0;
        this._stateDebounceSource = 0;
        this._wmDebounceSource = 0;
        this._visibilitySource = 0;
        this._settleSource = 0;
        this._dragStageSignalId = 0;
        this._dragGrab = null;
        this._dragState = null;

        this._stateDirMonitor = null;
        this._wmDirMonitor = null;

        this._buildIndicator();
        this._buildHud();

        for (const win of global.workspace_manager.get_active_workspace().list_windows())
            this._watchWindow(win);
        this._connect(global.display, 'window-created', (_display, win) => {
            this._watchWindow(win);
            this._queueVisibility();
        });
        this._connect(global.display, 'notify::focus-window', () => this._queueVisibility());
        this._connect(global.workspace_manager, 'active-workspace-changed', () => {
            for (const win of global.workspace_manager.get_active_workspace().list_windows())
                this._watchWindow(win);
            this._queueVisibility();
        });

        this._connect(Main.overview, 'showing', () => this._syncVisibility());
        this._connect(Main.overview, 'hidden', () => this._syncVisibility());
        this._connect(Main.sessionMode, 'updated', () => this._syncVisibility());
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._applyPosition(true);
            this._queueVisibility();
        });
        this._connect(global.display, 'workareas-changed', () => {
            this._applyPosition(true);
            this._queueVisibility();
        });
        if (Main.layoutManager.panelBox) {
            this._connect(Main.layoutManager.panelBox, 'notify::height', () => {
                this._applyPosition(true);
                this._queueVisibility();
            });
        }
        this._settleSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._settleSource = 0;
            this._applyPosition(true);
            this._syncVisibility();
            return GLib.SOURCE_REMOVE;
        });

        this._startMonitors();
        this._loadPrefsAsync();
        this._loadServerInfoAsync();
        this._loadStateAsync();
        this._scanWmCommandsAsync();

        this._pollSource = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FALLBACK_POLL_SECONDS, () => {
            if (!this._enabled)
                return GLib.SOURCE_REMOVE;
            this._loadStateAsync();
            this._scanWmCommandsAsync();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        this._enabled = false;
        this._stopDrag();

        for (const sourceName of ['_pollSource', '_stateDebounceSource', '_wmDebounceSource', '_visibilitySource', '_settleSource']) {
            if (this[sourceName])
                GLib.Source.remove(this[sourceName]);
            this[sourceName] = 0;
        }

        for (const [win, ids] of this._windowSignals) {
            for (const id of ids) {
                try {
                    win.disconnect(id);
                } catch (_err) {
                    // Window may already be disposed
                }
            }
        }
        this._windowSignals.clear();

        for (const timeoutId of this._armedClose.values()) {
            if (timeoutId)
                GLib.Source.remove(timeoutId);
        }
        this._armedClose.clear();
        this._expandedIds.clear();
        this._processingWmCmds.clear();

        if (this._stateDirMonitor) {
            this._stateDirMonitor.cancel();
            this._stateDirMonitor = null;
        }
        if (this._wmDirMonitor) {
            this._wmDirMonitor.cancel();
            this._wmDirMonitor = null;
        }

        for (const [obj, id] of this._signals) {
            try {
                obj.disconnect(id);
            } catch (_err) {
                // Object may already be disposed
            }
        }
        this._signals = [];

        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._soupSession) {
            this._soupSession.abort();
            this._soupSession = null;
        }

        if (this._hud) {
            try {
                Main.layoutManager.removeChrome(this._hud);
            } catch (_err) {
                // ignore if already removed
            }
            this._hud.destroy();
            this._hud = null;
        }

        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }

        this._header = null;
        this._headerCount = null;
        this._pinBtn = null;
        this._collapseBtn = null;
        this._hideBtn = null;
        this._scrollView = null;
        this._listBox = null;
        this._panelDot = null;
        this._panelLabel = null;
        this._summaryItem = null;
        this._alwaysOnTopItem = null;
        this._toggleVisItem = null;
        this._toggleCollapseItem = null;
        this._lastStateRaw = null;
        this._serverInfo = null;
    }

    _connect(object, signal, callback) {
        if (!object)
            return;
        const id = object.connect(signal, callback);
        this._signals.push([object, id]);
    }

    _getTopBarHeight() {
        const panelHeight = Math.max(
            Main.panel?.height || 0,
            Main.layoutManager.panelBox?.height || 0,
            36
        );
        return Number.isFinite(panelHeight) && panelHeight > 0 ? panelHeight : 36;
    }

    _getWorkArea() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return {x: 0, y: this._getTopBarHeight(), width: 1920, height: 1044};
        let rawArea = null;
        try {
            rawArea = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        } catch (_err) {
            rawArea = null;
        }
        return computeWorkArea(monitor, rawArea, this._getTopBarHeight());
    }

    _watchWindow(win) {
        if (!win || this._windowSignals.has(win))
            return;
        const ids = ['position-changed', 'size-changed', 'notify::minimized'].map(
            sig => win.connect(sig, () => this._queueVisibility())
        );
        ids.push(win.connect('unmanaged', () => {
            for (const id of this._windowSignals.get(win) ?? []) {
                try {
                    win.disconnect(id);
                } catch (_err) {
                    // ignore
                }
            }
            this._windowSignals.delete(win);
            this._queueVisibility();
        }));
        this._windowSignals.set(win, ids);
    }

    _queueVisibility() {
        if (!this._enabled || this._visibilitySource)
            return;
        this._visibilitySource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, VISIBILITY_DEBOUNCE_MS, () => {
            this._visibilitySource = 0;
            this._syncVisibility();
            return GLib.SOURCE_REMOVE;
        });
    }

    _buildIndicator() {
        this._indicator = new PanelMenu.Button(0.0, 'Agent Huddle', false);

        const box = new St.BoxLayout({
            style_class: 'ah-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panelDot = new St.Label({
            text: '●',
            style_class: 'ah-panel-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._panelLabel = new St.Label({
            text: '0',
            style_class: 'ah-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._panelDot);
        box.add_child(this._panelLabel);
        this._indicator.add_child(box);

        this._summaryItem = new PopupMenu.PopupMenuItem('No active sessions', {reactive: false});
        this._indicator.menu.addMenuItem(this._summaryItem);
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._alwaysOnTopItem = new PopupMenu.PopupSwitchMenuItem('Float Above Windows', Boolean(this._prefs.alwaysOnTop));
        this._connect(this._alwaysOnTopItem, 'toggled', (_item, state) => {
            this._setAlwaysOnTop(Boolean(state), true);
        });
        this._indicator.menu.addMenuItem(this._alwaysOnTopItem);

        this._toggleVisItem = new PopupMenu.PopupMenuItem('Hide HUD');
        this._connect(this._toggleVisItem, 'activate', () => {
            this._prefs.hidden = !this._prefs.hidden;
            this._syncVisibility();
            this._updateIndicator();
            this._savePrefsAsync();
        });
        this._indicator.menu.addMenuItem(this._toggleVisItem);

        this._toggleCollapseItem = new PopupMenu.PopupMenuItem('Collapse HUD');
        this._connect(this._toggleCollapseItem, 'activate', () => {
            this._setCollapsed(!this._prefs.collapsed, true);
        });
        this._indicator.menu.addMenuItem(this._toggleCollapseItem);

        const resetItem = new PopupMenu.PopupMenuItem('Reset Position to Top-Left');
        this._connect(resetItem, 'activate', () => {
            this._prefs.x = null;
            this._prefs.y = null;
            this._prefs.hidden = false;
            this._applyPosition(true);
            this._syncVisibility();
            this._updateIndicator();
            this._savePrefsAsync();
        });
        this._indicator.menu.addMenuItem(resetItem);

        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'right');
    }

    _buildHud() {
        this._hud = new St.BoxLayout({
            vertical: true,
            reactive: true,
            width: HUD_WIDTH,
            style_class: 'ah-hud',
        });

        this._header = new St.BoxLayout({
            x_expand: true,
            reactive: true,
            style_class: 'ah-header',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const grip = new St.Label({
            text: '⋮⋮',
            style_class: 'ah-drag-grip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = ellipsizedLabel('AGENT HUDDLE', 'ah-title', true);
        this._headerCount = new St.Label({
            text: '0',
            style_class: 'ah-header-count',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._pinBtn = new St.Button({
            label: 'Desk',
            can_focus: false,
            style_class: 'ah-pin-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._pinBtn, 'clicked', () => {
            this._setAlwaysOnTop(!this._prefs.alwaysOnTop, true);
        });

        this._collapseBtn = new St.Button({
            label: '−',
            can_focus: false,
            style_class: 'ah-header-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._collapseBtn, 'clicked', () => {
            this._setCollapsed(!this._prefs.collapsed, true);
        });

        this._hideBtn = new St.Button({
            label: '×',
            can_focus: false,
            style_class: 'ah-header-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._connect(this._hideBtn, 'clicked', () => {
            this._prefs.hidden = true;
            this._syncVisibility();
            this._updateIndicator();
            this._savePrefsAsync();
        });

        this._header.add_child(grip);
        this._header.add_child(title);
        this._header.add_child(this._headerCount);
        this._header.add_child(this._pinBtn);
        this._header.add_child(this._collapseBtn);
        this._header.add_child(this._hideBtn);
        this._connect(this._header, 'button-press-event', (_actor, event) => this._onHeaderPress(event));

        this._hud.add_child(this._header);

        this._scrollView = new St.ScrollView({
            x_expand: true,
            style_class: 'ah-scroll',
        });
        this._scrollView.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);

        this._listBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'ah-list',
        });
        this._scrollView.add_child(this._listBox);
        this._hud.add_child(this._scrollView);

        Main.layoutManager.addChrome(this._hud, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._applyPosition(true);
        this._renderSessions();
        this._updateIndicator();
        this._syncVisibility();
    }

    _isHeaderControl(actor) {
        if (!actor)
            return false;
        for (const btn of [this._pinBtn, this._collapseBtn, this._hideBtn]) {
            if (!btn)
                continue;
            if (actor === btn)
                return true;
            try {
                if (btn.contains(actor))
                    return true;
            } catch (_err) {
                // Ignore invalid descendant check
            }
        }
        return false;
    }

    _onHeaderPress(event) {
        if (!this._enabled || !this._hud)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const source = typeof event.get_source === 'function' ? event.get_source() : null;
        if (source && this._isHeaderControl(source))
            return Clutter.EVENT_PROPAGATE;

        const [startX, startY] = event.get_coords();
        const [actorX, actorY] = this._hud.get_position();
        this._stopDrag();
        this._dragState = {startX, startY, actorX, actorY};
        this._updateHudStyle();

        try {
            if (typeof global.stage.grab === 'function')
                this._dragGrab = global.stage.grab(this._hud);
        } catch (_err) {
            this._dragGrab = null;
        }

        this._dragStageSignalId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._enabled || !this._dragState || !this._hud) {
                this._stopDrag();
                return Clutter.EVENT_PROPAGATE;
            }
            const evType = ev.type();
            if (evType === Clutter.EventType.MOTION) {
                const [curX, curY] = ev.get_coords();
                const workArea = this._getWorkArea();
                const [hudW, hudH] = this._hud.get_transformed_size();
                const pos = clampPosition(
                    this._dragState.actorX + (curX - this._dragState.startX),
                    this._dragState.actorY + (curY - this._dragState.startY),
                    hudW || HUD_WIDTH,
                    hudH || 120,
                    workArea,
                    0,
                    DEFAULT_MARGIN
                );
                this._hud.set_position(pos.x, pos.y);
                return Clutter.EVENT_STOP;
            }
            if (evType === Clutter.EventType.BUTTON_RELEASE) {
                const [finalX, finalY] = this._hud.get_position();
                this._prefs.x = Math.round(finalX);
                this._prefs.y = Math.round(finalY);
                this._stopDrag();
                this._savePrefsAsync();
                this._syncVisibility();
                return Clutter.EVENT_STOP;
            }
            if (evType === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._hud.set_position(this._dragState.actorX, this._dragState.actorY);
                this._stopDrag();
                this._syncVisibility();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        return Clutter.EVENT_STOP;
    }

    _stopDrag() {
        if (this._dragStageSignalId) {
            try {
                global.stage.disconnect(this._dragStageSignalId);
            } catch (_err) {
                // ignore
            }
            this._dragStageSignalId = 0;
        }
        if (this._dragGrab) {
            try {
                this._dragGrab.dismiss();
            } catch (_err) {
                // ignore
            }
            this._dragGrab = null;
        }
        this._dragState = null;
        this._updateHudStyle();
    }

    _updateHudStyle() {
        if (!this._hud)
            return;
        const classes = ['ah-hud'];
        if (this._prefs.collapsed)
            classes.push('ah-hud-collapsed');
        if (this._dragState)
            classes.push('ah-hud-dragging');
        this._hud.style_class = classes.join(' ');
    }

    _applyPosition(useDefaultWhenUnset) {
        if (!this._hud)
            return;
        const workArea = this._getWorkArea();
        const [hudW, hudH] = this._hud.get_transformed_size();
        const targetX = useDefaultWhenUnset && !Number.isFinite(this._prefs.x) ? null : this._prefs.x;
        const targetY = useDefaultWhenUnset && !Number.isFinite(this._prefs.y) ? null : this._prefs.y;
        const pos = clampPosition(
            targetX,
            targetY,
            hudW || HUD_WIDTH,
            hudH || 120,
            workArea,
            0,
            DEFAULT_MARGIN
        );
        this._hud.set_position(pos.x, pos.y);

        const maxScrollHeight = Math.max(180, Math.min(520, workArea.height - 120));
        this._scrollView?.set_style(`max-height: ${maxScrollHeight}px;`);
    }

    _setAlwaysOnTop(alwaysOnTop, persist) {
        this._prefs.alwaysOnTop = Boolean(alwaysOnTop);
        if (this._pinBtn) {
            this._pinBtn.label = this._prefs.alwaysOnTop ? 'Top' : 'Desk';
            this._pinBtn.style_class = this._prefs.alwaysOnTop
                ? 'ah-pin-btn ah-pin-btn-active'
                : 'ah-pin-btn';
        }
        if (this._alwaysOnTopItem)
            this._alwaysOnTopItem.setToggleState(this._prefs.alwaysOnTop);
        this._syncVisibility();
        if (persist)
            this._savePrefsAsync();
    }

    _setCollapsed(collapsed, persist) {
        this._prefs.collapsed = Boolean(collapsed);
        if (this._scrollView)
            this._scrollView.visible = !this._prefs.collapsed;
        if (this._collapseBtn)
            this._collapseBtn.label = this._prefs.collapsed ? '+' : '−';
        this._updateHudStyle();
        if (this._header) {
            this._header.style_class = this._prefs.collapsed ? 'ah-header ah-header-collapsed' : 'ah-header';
        }
        this._updateIndicator();
        this._syncVisibility();
        if (persist)
            this._savePrefsAsync();
    }

    _isOccludedByOpenWindows() {
        if (!this._hud)
            return false;
        const [x, y] = this._hud.get_position();
        const [tw, th] = this._hud.get_transformed_size();
        const width = tw > 0 ? tw : HUD_WIDTH;
        const height = th > 0 ? th : (this._prefs.collapsed ? 40 : 120);
        const rawWindows = global.workspace_manager.get_active_workspace().list_windows();
        const candidates = rawWindows.map(w => {
            const frame = w.get_frame_rect();
            return {
                minimized: Boolean(w.minimized),
                showing: typeof w.showing_on_its_workspace === 'function' ? w.showing_on_its_workspace() : true,
                windowType: windowTypeToString(w.get_window_type()),
                gtkApplicationId: typeof w.get_gtk_application_id === 'function' ? (w.get_gtk_application_id() ?? '') : '',
                wmClass: typeof w.get_wm_class === 'function' ? (w.get_wm_class() ?? '') : '',
                rect: {x: frame.x, y: frame.y, width: frame.width, height: frame.height},
            };
        });
        return isRectOccludedByWindows({x, y, width, height}, candidates);
    }

    _syncVisibility() {
        if (!this._hud)
            return;
        const blocked = Main.overview.visible || Main.sessionMode.isLocked || Main.sessionMode.isGreeter;
        let visible = !blocked && !this._prefs.hidden;
        if (visible && !this._prefs.alwaysOnTop && !this._dragState) {
            visible = !this._isOccludedByOpenWindows();
        }
        this._hud.visible = visible;
    }

    _startMonitors() {
        try {
            const stateDirFile = Gio.File.new_for_path(this._stateDir);
            this._stateDirMonitor = stateDirFile.monitor_directory(Gio.FileMonitorFlags.NONE, this._cancellable);
            this._connect(this._stateDirMonitor, 'changed', (_mon, file, otherFile) => {
                const nameA = file?.get_basename?.() ?? '';
                const nameB = otherFile?.get_basename?.() ?? '';
                if (nameA === 'state.json' || nameB === 'state.json')
                    this._scheduleStateReload();
                if (nameA === 'server.json' || nameB === 'server.json')
                    this._loadServerInfoAsync();
            });
        } catch (_err) {
            this._stateDirMonitor = null;
        }

        try {
            const wmDirFile = Gio.File.new_for_path(this._wmCommandsDir);
            this._wmDirMonitor = wmDirFile.monitor_directory(Gio.FileMonitorFlags.NONE, this._cancellable);
            this._connect(this._wmDirMonitor, 'changed', (_mon, file, otherFile, eventType) => {
                if (eventType === Gio.FileMonitorEvent.DELETED)
                    return;
                const nameA = file?.get_basename?.() ?? '';
                const nameB = otherFile?.get_basename?.() ?? '';
                if (nameA.endsWith('.json') || nameB.endsWith('.json'))
                    this._scheduleWmScan();
            });
        } catch (_err) {
            this._wmDirMonitor = null;
        }
    }

    _scheduleStateReload() {
        if (!this._enabled || this._stateDebounceSource)
            return;
        this._stateDebounceSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STATE_DEBOUNCE_MS, () => {
            this._stateDebounceSource = 0;
            this._loadStateAsync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleWmScan() {
        if (!this._enabled || this._wmDebounceSource)
            return;
        this._wmDebounceSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WM_CMD_DEBOUNCE_MS, () => {
            this._wmDebounceSource = 0;
            this._scanWmCommandsAsync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadPrefsAsync() {
        const file = Gio.File.new_for_path(this._prefsFilePath);
        file.load_contents_async(this._cancellable, (src, res) => {
            if (!this._enabled)
                return;
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (!ok)
                    return;
                const parsed = JSON.parse(TEXT_DECODER.decode(bytes));
                if (parsed && typeof parsed === 'object') {
                    if (Number.isFinite(parsed.x))
                        this._prefs.x = parsed.x;
                    if (Number.isFinite(parsed.y))
                        this._prefs.y = parsed.y;
                    if (typeof parsed.collapsed === 'boolean')
                        this._prefs.collapsed = parsed.collapsed;
                    if (typeof parsed.hidden === 'boolean')
                        this._prefs.hidden = parsed.hidden;
                    if (typeof parsed.alwaysOnTop === 'boolean')
                        this._prefs.alwaysOnTop = parsed.alwaysOnTop;
                }
                this._setAlwaysOnTop(this._prefs.alwaysOnTop, false);
                this._setCollapsed(this._prefs.collapsed, false);
                this._applyPosition(true);
                this._syncVisibility();
                this._updateIndicator();
            } catch (_err) {
                // Missing or malformed ui-prefs.json: keep defaults.
            }
        });
    }

    _savePrefsAsync() {
        if (!this._enabled)
            return;
        try {
            GLib.mkdir_with_parents(this._stateDir, 0o700);
        } catch (_err) {
            return;
        }
        const payload = JSON.stringify({
            x: this._prefs.x,
            y: this._prefs.y,
            collapsed: Boolean(this._prefs.collapsed),
            hidden: Boolean(this._prefs.hidden),
            alwaysOnTop: Boolean(this._prefs.alwaysOnTop),
        }, null, 2) + '\n';
        const file = Gio.File.new_for_path(this._prefsFilePath);
        const bytes = new GLib.Bytes(TEXT_ENCODER.encode(payload));
        file.replace_contents_bytes_async(
            bytes,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            this._cancellable,
            (src, res) => {
                try {
                    src.replace_contents_finish(res);
                } catch (_err) {
                    // Best-effort preference persistence.
                }
            }
        );
    }

    _loadServerInfoAsync(onDone = null) {
        const file = Gio.File.new_for_path(this._serverFilePath);
        file.load_contents_async(this._cancellable, (src, res) => {
            if (!this._enabled)
                return;
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (ok) {
                    const parsed = JSON.parse(TEXT_DECODER.decode(bytes));
                    if (parsed && Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && parsed.token) {
                        this._serverInfo = {
                            port: Number(parsed.port),
                            token: String(parsed.token),
                            pid: Number(parsed.pid) || 0,
                        };
                    }
                }
            } catch (_err) {
                // Daemon may not be running yet.
            }
            if (typeof onDone === 'function')
                onDone(this._serverInfo);
        });
    }

    _loadStateAsync() {
        if (!this._enabled)
            return;
        const file = Gio.File.new_for_path(this._stateFilePath);
        file.load_contents_async(this._cancellable, (src, res) => {
            if (!this._enabled)
                return;
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (!ok)
                    return;
                const raw = TEXT_DECODER.decode(bytes);
                if (raw === this._lastStateRaw)
                    return;
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object')
                    return;
                this._lastStateRaw = raw;
                this._state = {
                    updated_at: parsed.updated_at || null,
                    counts: parsed.counts || {total: 0, working: 0, needs_you: 0, idle: 0},
                    agents: Array.isArray(parsed.agents) ? parsed.agents : [],
                };
                this._renderSessions();
                this._updateIndicator();
            } catch (_err) {
                // File missing or mid-write; keep current view.
            }
        });
    }

    _updateIndicator() {
        const counts = this._state?.counts || {};
        const agents = Array.isArray(this._state?.agents) ? this._state.agents : [];
        const total = Number.isFinite(counts.total) ? counts.total : agents.length;
        const needsYou = Number.isFinite(counts.needs_you) ? counts.needs_you : 0;
        const working = Number.isFinite(counts.working) ? counts.working : 0;

        if (this._panelLabel)
            this._panelLabel.set_text(`${total}`);
        if (this._panelDot) {
            let dotClass = 'ah-panel-dot';
            if (needsYou > 0)
                dotClass = 'ah-panel-dot ah-panel-dot-needs_you';
            else if (working > 0)
                dotClass = 'ah-panel-dot ah-panel-dot-working';
            this._panelDot.style_class = dotClass;
        }

        if (this._headerCount) {
            this._headerCount.set_text(`${total}`);
            let countClass = 'ah-header-count';
            if (needsYou > 0)
                countClass = 'ah-header-count ah-header-count-needs_you';
            else if (working > 0)
                countClass = 'ah-header-count ah-header-count-working';
            this._headerCount.style_class = countClass;
        }

        if (this._summaryItem) {
            if (total === 0) {
                this._summaryItem.label.set_text('No active sessions');
            } else {
                const parts = [`${total} session${total === 1 ? '' : 's'}`];
                if (needsYou > 0)
                    parts.push(`${needsYou} needs you`);
                if (working > 0)
                    parts.push(`${working} working`);
                this._summaryItem.label.set_text(parts.join(' · '));
            }
        }

        if (this._toggleVisItem)
            this._toggleVisItem.label.set_text(this._prefs.hidden ? 'Show HUD' : 'Hide HUD');
        if (this._toggleCollapseItem)
            this._toggleCollapseItem.label.set_text(this._prefs.collapsed ? 'Expand HUD' : 'Collapse HUD');
    }

    _renderSessions() {
        if (!this._listBox)
            return;

        this._listBox.destroy_all_children();
        const agents = Array.isArray(this._state?.agents) ? this._state.agents : [];

        // Prune expanded IDs that are no longer present.
        const activeIds = new Set(agents.map(a => a?.id).filter(Boolean));
        for (const id of [...this._expandedIds]) {
            if (!activeIds.has(id))
                this._expandedIds.delete(id);
        }

        if (agents.length === 0) {
            const empty = new St.Label({
                text: 'No active agent sessions',
                style_class: 'ah-empty',
                x_expand: true,
            });
            this._listBox.add_child(empty);
            return;
        }

        for (const agent of agents) {
            this._listBox.add_child(this._buildSessionRow(agent));
        }
    }

    _buildSessionRow(agent) {
        const mood = ['needs_you', 'working', 'idle', 'done'].includes(agent.mood)
            ? agent.mood
            : 'idle';
        const isDone = mood === 'done';
        const agentId = agent.id || `${agent.agent || 'agent'}:${agent.session_id || ''}`;
        const badge = badgeMeta(agent.agent);

        const row = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: `ah-row ah-row-${mood}`,
        });

        // Top line: badge + mood dot + title + helpers + Jump + Close
        const topLine = new St.BoxLayout({
            x_expand: true,
            style_class: 'ah-row-top',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const badgeLabel = new St.Label({
            text: badge.label,
            style_class: `ah-badge ${badge.cls}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const dotLabel = new St.Label({
            text: '●',
            style_class: `ah-dot ah-dot-${mood}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const nameLabel = ellipsizedLabel(
            agent.name || agent.project || 'Untitled session',
            isDone ? 'ah-session-name ah-session-name-done' : 'ah-session-name',
            true
        );

        topLine.add_child(badgeLabel);
        topLine.add_child(dotLabel);
        topLine.add_child(nameLabel);

        const helpers = Number(agent.helpers) || 0;
        if (helpers > 0) {
            topLine.add_child(new St.Label({
                text: `+${helpers}`,
                style_class: 'ah-helpers',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const controls = new St.BoxLayout({
            style_class: 'ah-row-controls',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const jumpBtn = new St.Button({
            label: '↗',
            can_focus: false,
            style_class: 'ah-btn ah-btn-jump',
        });
        jumpBtn.connect('clicked', () => this._handleJump(agent));
        controls.add_child(jumpBtn);

        const isArmed = this._armedClose.has(agentId);
        const closeBtn = new St.Button({
            label: isArmed ? 'Close?' : '×',
            can_focus: false,
            style_class: isArmed ? 'ah-btn ah-btn-close-armed' : 'ah-btn ah-btn-close',
        });
        closeBtn.connect('clicked', () => this._handleCloseClick(agent, agentId));
        controls.add_child(closeBtn);

        topLine.add_child(controls);
        row.add_child(topLine);

        // Clickable body for expanding/collapsing recent actions
        const bodyBtn = new St.Button({
            can_focus: false,
            x_expand: true,
            style_class: 'ah-row-body-btn',
        });
        const bodyBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
        });

        const subtitleParts = [];
        if (agent.project)
            subtitleParts.push(agent.project);
        if (agent.host_label)
            subtitleParts.push(agent.host_label);
        const subtitleText = subtitleParts.join(' · ') || agent.cwd || '';
        if (subtitleText) {
            bodyBox.add_child(ellipsizedLabel(
                subtitleText,
                isDone ? 'ah-subtitle ah-subtitle-done' : 'ah-subtitle',
                true
            ));
        }

        const detailText = (agent.detail && String(agent.detail).trim()) || moodFallbackDetail(mood);
        const detailClass = mood === 'needs_you'
            ? 'ah-detail ah-detail-needs_you'
            : (isDone ? 'ah-detail ah-detail-done' : 'ah-detail');
        bodyBox.add_child(ellipsizedLabel(detailText, detailClass, true));

        bodyBtn.set_child(bodyBox);
        bodyBtn.connect('clicked', () => {
            if (this._expandedIds.has(agentId))
                this._expandedIds.delete(agentId);
            else
                this._expandedIds.add(agentId);
            this._renderSessions();
        });
        row.add_child(bodyBtn);

        if (this._expandedIds.has(agentId)) {
            const recentActions = Array.isArray(agent.actions) ? agent.actions.slice(-5) : [];
            const actionsBox = new St.BoxLayout({
                vertical: true,
                x_expand: true,
                style_class: 'ah-actions',
            });
            if (recentActions.length === 0) {
                actionsBox.add_child(ellipsizedLabel('No recent tool actions', 'ah-subtitle', true));
            } else {
                for (const act of recentActions) {
                    const actRow = new St.BoxLayout({
                        x_expand: true,
                        style_class: 'ah-action-row',
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    const stateInfo = actionStateGlyph(act?.state);
                    actRow.add_child(new St.Label({
                        text: stateInfo.glyph,
                        style_class: `ah-action-state ${stateInfo.cls}`,
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    actRow.add_child(new St.Label({
                        text: act?.tool || 'tool',
                        style_class: 'ah-action-tool',
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                    actRow.add_child(ellipsizedLabel(
                        act?.title || act?.path || '',
                        'ah-action-title',
                        true
                    ));
                    actionsBox.add_child(actRow);
                }
            }
            row.add_child(actionsBox);
        }

        return row;
    }

    _handleJump(agent) {
        // 1. Activate the best matching Wayland/X11 window immediately in Mutter.
        this._activateMatchingWindow(agent);

        // 2. Notify daemon POST /focus so VS Code helper switches to the exact terminal tab
        //    and tmux/kitty/wezterm pane helpers run too.
        this._postDaemonAsync('/focus', {
            id: agent.id,
            session_id: agent.session_id,
        });
    }

    _handleCloseClick(agent, agentId) {
        if (this._armedClose.has(agentId)) {
            const timerId = this._armedClose.get(agentId);
            if (timerId)
                GLib.Source.remove(timerId);
            this._armedClose.delete(agentId);
            this._postDaemonAsync('/close', {
                id: agent.id,
                session_id: agent.session_id,
            });
            this._renderSessions();
            return;
        }

        const timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CLOSE_ARM_SECONDS, () => {
            this._armedClose.delete(agentId);
            if (this._enabled)
                this._renderSessions();
            return GLib.SOURCE_REMOVE;
        });
        this._armedClose.set(agentId, timeoutId);
        this._renderSessions();
    }

    _postDaemonAsync(endpoint, payload) {
        const send = (info) => {
            if (!this._enabled || !this._soupSession || !info?.port || !info?.token)
                return;
            try {
                const url = `http://127.0.0.1:${info.port}${endpoint}`;
                const msg = Soup.Message.new('POST', url);
                if (!msg)
                    return;
                msg.request_headers.append('Authorization', `Bearer ${info.token}`);
                const bodyBytes = new GLib.Bytes(TEXT_ENCODER.encode(JSON.stringify(payload)));
                msg.set_request_body_from_bytes('application/json', bodyBytes);
                this._soupSession.send_and_read_async(
                    msg,
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable,
                    (session, res) => {
                        try {
                            session.send_and_read_finish(res);
                        } catch (_err) {
                            // Refresh server.json in case daemon restarted on a new port.
                            this._serverInfo = null;
                        }
                    }
                );
            } catch (_err) {
                // Non-fatal HTTP error
            }
        };

        if (this._serverInfo) {
            send(this._serverInfo);
        } else {
            this._loadServerInfoAsync(info => send(info));
        }
    }

    _collectWindowCandidates() {
        const candidates = [];
        let actors = [];
        try {
            actors = global.get_window_actors();
        } catch (_err) {
            return candidates;
        }

        for (const actor of actors) {
            const metaWindow = actor?.get_meta_window?.();
            if (!metaWindow)
                continue;
            const winType = metaWindow.get_window_type();
            candidates.push({
                pid: metaWindow.get_pid(),
                wmClass: metaWindow.get_wm_class() || '',
                wmClassInstance: metaWindow.get_wm_class_instance() || '',
                title: metaWindow.get_title() || '',
                workspaceIndex: metaWindow.get_workspace()?.index?.() ?? -1,
                windowType: windowTypeToString(winType),
                isDesktop: winType === Meta.WindowType.DESKTOP,
                isDock: winType === Meta.WindowType.DOCK,
                skipTaskbar: metaWindow.is_skip_taskbar(),
                minimized: metaWindow.minimized,
                metaWindow,
            });
        }
        return candidates;
    }

    _activateMatchingWindow(target) {
        if (!target)
            return false;
        const candidates = this._collectWindowCandidates();
        const best = pickBestWindow(candidates, target);
        if (!best?.metaWindow)
            return false;

        const metaWin = best.metaWindow;
        try {
            const timestamp = global.get_current_time();
            if (metaWin.minimized)
                metaWin.unminimize();
            const ws = metaWin.get_workspace();
            const activeWs = global.workspace_manager.get_active_workspace();
            if (ws && activeWs && ws !== activeWs)
                ws.activate_with_focus(metaWin, timestamp);
            else
                metaWin.activate(timestamp);
            return true;
        } catch (_err) {
            return false;
        }
    }

    _scanWmCommandsAsync() {
        if (!this._enabled)
            return;
        const dirFile = Gio.File.new_for_path(this._wmCommandsDir);
        dirFile.enumerate_children_async(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            this._cancellable,
            (src, res) => {
                if (!this._enabled)
                    return;
                let enumerator;
                try {
                    enumerator = src.enumerate_children_finish(res);
                } catch (_err) {
                    return;
                }
                this._drainWmEnumerator(enumerator);
            }
        );
    }

    _drainWmEnumerator(enumerator) {
        enumerator.next_files_async(16, GLib.PRIORITY_DEFAULT, this._cancellable, (src, res) => {
            if (!this._enabled) {
                try {
                    src.close_async(GLib.PRIORITY_DEFAULT, null, null);
                } catch (_err) {
                    // ignore
                }
                return;
            }
            let files;
            try {
                files = src.next_files_finish(res);
            } catch (_err) {
                return;
            }
            if (!files || files.length === 0) {
                try {
                    src.close_async(GLib.PRIORITY_DEFAULT, null, null);
                } catch (_err) {
                    // ignore
                }
                return;
            }
            for (const info of files) {
                const name = info.get_name();
                if (!name || !name.endsWith('.json'))
                    continue;
                const fullPath = GLib.build_filenamev([this._wmCommandsDir, name]);
                this._consumeWmCommandAsync(fullPath);
            }
            this._drainWmEnumerator(src);
        });
    }

    _consumeWmCommandAsync(filePath) {
        if (this._processingWmCmds.has(filePath))
            return;
        this._processingWmCmds.add(filePath);

        const file = Gio.File.new_for_path(filePath);
        file.load_contents_async(this._cancellable, (src, res) => {
            let cmd = null;
            try {
                const [ok, bytes] = src.load_contents_finish(res);
                if (ok)
                    cmd = JSON.parse(TEXT_DECODER.decode(bytes));
            } catch (_err) {
                cmd = null;
            }

            // Always remove claimed command file asynchronously.
            file.delete_async(GLib.PRIORITY_DEFAULT, this._cancellable, (delSrc, delRes) => {
                try {
                    delSrc.delete_finish(delRes);
                } catch (_err) {
                    // Already removed by another consumer or expired.
                }
                this._processingWmCmds.delete(filePath);
            });

            if (!this._enabled || !cmd || cmd.action !== 'focus')
                return;

            const nowSec = Math.floor(Date.now() / 1000);
            if (Number.isFinite(cmd.at) && nowSec - cmd.at > WM_CMD_MAX_AGE_SECONDS)
                return;

            this._activateMatchingWindow(cmd);
        });
    }
}
