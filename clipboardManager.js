import St from 'gi://St';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

const CACHE_DIR = GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    'gclip@Geomoon.dev'
]);
// Folder used by earlier versions (placeholder name); moved to CACHE_DIR on first run
const OLD_CACHE_DIR = GLib.build_filenamev([
    GLib.get_user_cache_dir(),
    'gclip@usuario.dev'
]);
const HISTORY_FILE = GLib.build_filenamev([CACHE_DIR, 'clipboard-history.json']);
// Files copied in Files (Nautilus): "copy\nfile:///...\nfile:///..."
export const FILES_MIME = 'x-special/gnome-copied-files';
const EXTENSION_DIR = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);

export class ClipboardManager {
    constructor(settings) {
        this._settings = settings;
        this._clipboard = St.Clipboard.get_default();
        this._history = [];
        this._maxItems = settings.get_int('max-history-items');
        this._lastText = '';
        this._lastImageHash = '';
        
        this._loaded = false;     // history file read; nothing is saved before this (would erase it)
        this._destroyed = false;
        this._ensureDirectories();
        this._loadHistory()
            .then(() => this._clearIfNewSession())
            .catch(e => console.error(`GClip: Could not start history: ${e}`));
        this._startMonitoring();
    }

    _ensureDirectories() {
        this._migrateOldCacheDir();
        // Only the user may read the history (it can hold passwords and tokens)
        GLib.mkdir_with_parents(CACHE_DIR, 0o700);
        try {
            Gio.File.new_for_path(CACHE_DIR).set_attribute_uint32('unix::mode', 0o700,
                Gio.FileQueryInfoFlags.NONE, null);
            // replacing a file keeps its old permissions: fix a history file made by earlier versions
            const history = Gio.File.new_for_path(HISTORY_FILE);
            if (history.query_exists(null))
                history.set_attribute_uint32('unix::mode', 0o600, Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            console.debug(`GClip: Could not restrict the cache folder: ${e}`);
        }
    }

    // True only for files inside the cache folder (a tampered history must not point elsewhere)
    _isCachePath(path) {
        return typeof path === 'string' && path.startsWith(CACHE_DIR + '/') && !path.split('/').includes('..');
    }

    // Keeps history, bookmarks and images from the old folder name (only if the new one does not exist yet)
    _migrateOldCacheDir() {
        const oldDir = Gio.File.new_for_path(OLD_CACHE_DIR);
        const newDir = Gio.File.new_for_path(CACHE_DIR);
        if (!oldDir.query_exists(null) || newDir.query_exists(null))
            return;
        try {
            oldDir.move(newDir, Gio.FileCopyFlags.NONE, null, null);
            console.debug(`GClip: Moved cache folder ${OLD_CACHE_DIR} to ${CACHE_DIR}`);
        } catch (e) {
            console.error(`GClip: Could not move the old cache folder: ${e}`);
        }
    }

    _startMonitoring() {
        // Usar el sistema de eventos de Meta.Display en lugar de polling
        const metaDisplay = Shell.Global.get().get_display();
        const selection = metaDisplay.get_selection();
        
        this._selectionOwnerChangedId = selection.connect('owner-changed', 
            (selection, selectionType, selectionSource) => {
                // Solo procesar eventos del CLIPBOARD (no PRIMARY)
                if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD) {
                    // En modo privado no se lee ni se guarda nada
                    if (this._settings.get_boolean('private-mode'))
                        return;

                   console.debug('GClip: Clipboard owner changed, checking content...');
                    this._checkClipboard();
                }
            }
        );
        
       console.debug('GClip: Started monitoring clipboard with owner-changed event');
    }

    _checkClipboard() {
        // Copied files: keep the list of files (not the text with the path)
        let types = [];
        try {
            types = this._clipboard.get_mimetypes(St.ClipboardType.CLIPBOARD) || [];
        } catch (e) {
            types = [];
        }
        const fileType = types.includes(FILES_MIME) ? FILES_MIME
            : (types.includes('text/uri-list') ? 'text/uri-list' : null);
        if (!fileType) {
            this._checkTextAndImages();
            return;
        }
        this._clipboard.get_content(St.ClipboardType.CLIPBOARD, fileType, (clipboard, bytes) => {
            let lines = [];
            if (bytes && bytes.get_size() > 0) {
                lines = new TextDecoder().decode(bytes.get_data())
                    .split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
                if (fileType === FILES_MIME)
                    lines = lines.slice(1); // drop "copy"/"cut"
            }
            // Only real files; a list with links (https://...) is handled as text
            if (lines.length === 0 || !lines.every(l => l.startsWith('file://'))) {
                this._checkTextAndImages();
                return;
            }
            // always "copy": pasting a cut item again must not move the file again
            const contents = ['copy', ...lines].join('\n');
            if (contents !== this._lastText) {
                this._lastText = contents;
                this._addToHistory({ favorite: false, mimetype: FILES_MIME, contents });
            }
        });
    }

    _checkTextAndImages() {
        // Intentar obtener contenido del clipboard con múltiples mimetypes
        const mimetypes = [
            "text/plain;charset=utf-8",
            "text/plain",
            'image/png',
            'image/jpeg',
            'image/jpg',
        ];

        for (let mimetype of mimetypes) {
            this._clipboard.get_content(St.ClipboardType.CLIPBOARD, mimetype, (clipboard, bytes) => {
                if (bytes && bytes.get_size && bytes.get_size() > 0) {
                    const data = bytes.get_data();

                    if (mimetype.startsWith('text/')) {
                        // Es texto
                        const text = new TextDecoder().decode(data);
                        if (text && text.trim() && text !== this._lastText) {
                            this._lastText = text;
                            this._addToHistory({
                                favorite: false,
                                mimetype: 'text/plain;charset=utf-8',
                                contents: text
                            });
                        }
                    } else if (mimetype.startsWith('image/')) {
                        // Es imagen
                        const hash = this._hashBytes(data);
                        if (hash !== this._lastImageHash) {
                            this._lastImageHash = hash;
                            this._saveImage(data, mimetype, hash);
                        }
                    }
                }
            });
        }
    }

    _hashBytes(bytes) {
        // SHA-256 of the whole image: detects duplicates and is the file name (only 0-9 and a-f)
        return GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, bytes);
    }

    _saveImage(data, mimetype, hash) {
        const filepath = GLib.build_filenamev([CACHE_DIR, hash]);

        let file = Gio.File.new_for_path(filepath);
        file.replace_contents(
            data,
            null,
            false,
            Gio.FileCreateFlags.PRIVATE,
            null
        );

        this._addToHistory({
            favorite: false,
            mimetype: mimetype,
            contents: filepath
        });
    }

    _addToHistory(item) {
        // Solo buscar duplicados entre items no marcados (los marcadores son permanentes)
        const existingIndex = this._history.findIndex(h => !h.favorite && h.contents === item.contents);

        if (existingIndex !== -1) {
            this._history.splice(existingIndex, 1);
        }

        // Agregar al inicio
        this._history.unshift(item);

        // El límite solo aplica a items no marcados
        while (this._history.filter(i => !i.favorite).length > this._maxItems) {
            const idx = [...this._history].reverse().findIndex(i => !i.favorite);
            const realIdx = this._history.length - 1 - idx;
            const removed = this._history.splice(realIdx, 1)[0];
            if (removed.mimetype && removed.mimetype.startsWith('image/')) {
                this._deleteImageFile(removed.contents);
            }
        }

        this._saveHistory();
    }

    addBookmark(index) {
        if (index >= 0 && index < this._history.length) {
            this._history[index].favorite = true;
            this._saveHistory();
        }
    }

    removeBookmark(index) {
        if (index >= 0 && index < this._history.length) {
            this._history[index].favorite = false;
            this._saveHistory();
        }
    }

    _deleteImageFile(path) {
        if (!this._isCachePath(path))
            return;
        let file = Gio.File.new_for_path(path);
        if (file.query_exists(null)) {
            file.delete(null);
        }
    }

    _saveHistory() {
        // Before the history file is read, saving would replace it with only the new items
        if (!this._loaded)
            return;
        let file = Gio.File.new_for_path(HISTORY_FILE);
        file.replace_contents(
            JSON.stringify(this._history, null, 2),
            null,
            false,
            Gio.FileCreateFlags.PRIVATE,
            null
        );
    }

    async _loadHistory() {
        let loaded = [];
        try {
            let file = Gio.File.new_for_path(HISTORY_FILE);
            if (file.query_exists(null)) {
                let [contents] = await new Promise((resolve, reject) => {
                    file.load_contents_async(null, (file, res) => {
                        try {
                            let [success, contents] = file.load_contents_finish(res);
                            if (success) {
                                resolve([contents]);
                            } else {
                                reject(new Error('Failed to load contents'));
                            }
                        } catch (e) {
                            reject(e);
                        }
                    });
                });

                let data;
                try {
                    data = JSON.parse(new TextDecoder().decode(contents));
                    if (!Array.isArray(data))
                        throw new Error('the history is not a list');
                } catch (e) {
                    // Keep a copy: the next save would replace the damaged file (and the bookmarks in it)
                    console.error(`GClip: Damaged history file, copy kept in ${HISTORY_FILE}.damaged: ${e}`);
                    try {
                        file.copy(Gio.File.new_for_path(`${HISTORY_FILE}.damaged`),
                            Gio.FileCopyFlags.OVERWRITE, null, null);
                    } catch (copyError) {
                        console.error(`GClip: Could not keep a copy of the damaged history: ${copyError}`);
                    }
                    data = [];
                }

                // Images saved before the folder was renamed point to the old folder
                data.forEach(item => {
                    if (item && item.mimetype?.startsWith('image/') && item.contents?.startsWith(OLD_CACHE_DIR + '/'))
                        item.contents = CACHE_DIR + item.contents.slice(OLD_CACHE_DIR.length);
                });
                // Only well-formed items; images only if the file is in the cache folder and still exists
                loaded = data.filter(item => {
                    if (!item || typeof item.mimetype !== 'string' || typeof item.contents !== 'string')
                        return false;
                    if (item.mimetype.startsWith('image/'))
                        return this._isCachePath(item.contents) &&
                            Gio.File.new_for_path(item.contents).query_exists(null);
                    return true;
                });
            }
        } catch (e) {
            console.error(`GClip: Error loading history: ${e}`);
        }
        // Items copied while the file was being read are newer: keep them first
        this._history = [...this._history, ...loaded];
        this._loaded = true;
        this._saveHistory();
    }

    getHistory() {
        return this._history;
    }

    async copyToClipboard(item) {
        if (item.mimetype === 'text/plain;charset=utf-8') {
            this._clipboard.set_text(St.ClipboardType.CLIPBOARD, item.contents);
        } else if (item.mimetype === FILES_MIME) {
            this._lastText = item.contents;
            // The helper offers several formats (Files, Firefox, editors); if it fails, only the Files format
            if (!(await this._copyFilesWithHelper(item.contents)) && !this._destroyed) {
                this._clipboard.set_content(St.ClipboardType.CLIPBOARD, FILES_MIME,
                    new GLib.Bytes(new TextEncoder().encode(item.contents)));
            }
        } else if (item.mimetype && item.mimetype.startsWith('image/') && this._isCachePath(item.contents)) {
            let file = Gio.File.new_for_path(item.contents);
            try {
                let bytes = await new Promise((resolve, reject) => {
                    file.load_contents_async(null, (file, res) => {
                        try {
                            let [success, contents] = file.load_contents_finish(res);
                            if (success) {
                                resolve(contents);
                            } else {
                                reject(new Error('Failed to load image'));
                            }
                        } catch (e) {
                            reject(e);
                        }
                    });
                });
                this._clipboard.set_content(St.ClipboardType.CLIPBOARD, item.mimetype, bytes);
            } catch (e) {
                console.debug(`GClip: Error loading image: ${e}`);
            }
        }
    }

    clearHistory() {
        // Eliminar todas las imágenes
        this._history.forEach(item => {
            if (item.mimetype && item.mimetype.startsWith('image/')) {
                this._deleteImageFile(item.contents);
            }
        });
        
        this._history = [];
        this._saveHistory();
    }

    deleteItem(index) {
        if (index >= 0 && index < this._history.length) {
            const item = this._history[index];
            if (item.mimetype && item.mimetype.startsWith('image/')) {
                this._deleteImageFile(item.contents);
            }
            this._history.splice(index, 1);
            this._saveHistory();
        }
    }

    // Clear the history (except bookmarks) when a new session starts
    _clearIfNewSession() {
        // INVOCATION_ID changes at every login (gnome-shell is a systemd service)
        const sessionId = GLib.getenv('INVOCATION_ID') || GLib.getenv('XDG_SESSION_ID') || '';
        if (!sessionId || sessionId === this._settings.get_string('last-session-id'))
            return;
        this._settings.set_string('last-session-id', sessionId);
        if (!this._settings.get_boolean('clear-on-login'))
            return;
        this._history.forEach(item => {
            if (!item.favorite && item.mimetype && item.mimetype.startsWith('image/'))
                this._deleteImageFile(item.contents);
        });
        this._history = this._history.filter(item => item.favorite);
        this._saveHistory();
    }

    // Run files-clipboard.py and wait until it owns the clipboard
    _copyFilesWithHelper(contents) {
        return new Promise(resolve => {
            if (this._cancelHelperWait)
                this._cancelHelperWait();
            try {
                // the previous helper exits by itself when this one takes the clipboard
                const helper = GLib.build_filenamev([EXTENSION_DIR, 'files-clipboard.py']);
                const uris = contents.split('\n').slice(1);
                Gio.Subprocess.new(['python3', helper, ...uris],
                    Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            } catch (e) {
                console.debug(`GClip: files helper failed: ${e}`);
                resolve(false);
                return;
            }
            const selection = global.display.get_selection();
            let signalId = 0;
            let timeoutId = 0;
            const done = ok => {
                if (signalId) {
                    selection.disconnect(signalId);
                    signalId = 0;
                }
                if (timeoutId) {
                    GLib.source_remove(timeoutId);
                    timeoutId = 0;
                }
                this._cancelHelperWait = null;
                resolve(ok);
            };
            this._cancelHelperWait = () => done(false);
            signalId = selection.connect('owner-changed', (sel, type) => {
                if (type !== Meta.SelectionType.SELECTION_CLIPBOARD)
                    return;
                // another copy may have happened: only the helper offers the files format
                const types = this._clipboard.get_mimetypes(St.ClipboardType.CLIPBOARD) || [];
                if (types.includes(FILES_MIME))
                    done(true);
            });
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
                timeoutId = 0;
                done(false);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // Paste into the window that had the focus when the popup opened: Ctrl+V (Ctrl+Shift+V in terminals).
    // Waits (up to ~0.7 s) until that window has the focus again and the user released the modifier keys.
    pasteSoon(item, targetWindow) {
        if (this._pasteTimeoutId)
            GLib.source_remove(this._pasteTimeoutId);
        const MODIFIERS = Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK |
            Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK;
        let tries = 0;
        const attempt = () => {
            this._pasteTimeoutId = 0;
            const win = global.display.focus_window;
            const ready = (!targetWindow || win === targetWindow) &&
                (global.get_pointer()[2] & MODIFIERS) === 0;
            if (!ready) {
                if (++tries > 10)
                    return GLib.SOURCE_REMOVE; // do not paste into another window
                this._pasteTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 70, attempt);
                return GLib.SOURCE_REMOVE;
            }
            const wmClass = (win && win.get_wm_class()) || '';
            const terminal = /terminal|console|kgx|ptyxis|tilix|alacritty|kitty|wezterm|konsole/i.test(wmClass);
            // Several lines pasted by themselves into a terminal could run commands: the user pastes those
            if (terminal && item && item.mimetype === 'text/plain;charset=utf-8' &&
                item.contents.trim().includes('\n'))
                return GLib.SOURCE_REMOVE;
            if (!this._virtualKeyboard) {
                this._virtualKeyboard = Clutter.get_default_backend().get_default_seat()
                    .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            }
            const vk = this._virtualKeyboard;
            const t = GLib.get_monotonic_time();
            const keys = terminal ? [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_v]
                : [Clutter.KEY_Control_L, Clutter.KEY_v];
            keys.forEach(k => vk.notify_keyval(t, k, Clutter.KeyState.PRESSED));
            [...keys].reverse().forEach(k => vk.notify_keyval(t, k, Clutter.KeyState.RELEASED));
            return GLib.SOURCE_REMOVE;
        };
        this._pasteTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, attempt);
    }

    destroy() {
        this._destroyed = true;
        if (this._cancelHelperWait)
            this._cancelHelperWait();
        if (this._pasteTimeoutId) {
            GLib.source_remove(this._pasteTimeoutId);
            this._pasteTimeoutId = 0;
        }
        this._virtualKeyboard = null;
        if (this._selectionOwnerChangedId) {
            const metaDisplay = Shell.Global.get().get_display();
            const selection = metaDisplay.get_selection();
            selection.disconnect(this._selectionOwnerChangedId);
            this._selectionOwnerChangedId = null;
           console.debug('GClip: Stopped monitoring clipboard');
        }
    }
}
