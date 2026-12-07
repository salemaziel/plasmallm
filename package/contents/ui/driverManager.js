/*
    SPDX-FileCopyrightText: 2026 Joshua Roman
    SPDX-License-Identifier: GPL-2.0-or-later
*/

.pragma library

var token = "";
var isSessionActive = false;
var lastDesktopMoveTime = 0;
var lastZoom = "tight";
var dbusBus = null;
var screenshotPathCallback = null;
var activeContextUuid = "";
var openWindowsList = [];
var activeContextGeometry = null;
var activeContextGeneration = 0;
// token_id of the session this widget was granted (StartSessionEx only); used
// to tell "my session is active" from "someone else's session is active".
var myTokenId = "";
// Handshakes in flight. A counter, not a flag: two can overlap and the first
// reply must not make the second look finished.
var pendingHandshakes = 0;

var DBUS_SERVICE = "com.joshuaroman.plasmallm.DesktopDriver";
var DBUS_PATH = "/com/joshuaroman/plasmallm/DesktopDriver";

function unwrapDbusValue(v) {
    if (v !== null && typeof v === "object" && v.value !== undefined) {
        return v.value;
    }
    return v;
}

// A Plasma D-Bus reply object carries error info as reply.error.{name,message}
// (probed against a throwaway service: errorName/errorMessage/message are all
// undefined on the reply itself).
function dbusErrorName(r) {
    if (r && r.error && typeof r.error === "object" && r.error.name) return String(r.error.name);
    if (r && r.errorName) return String(r.errorName);
    return "";
}

function dbusErrorMessage(r) {
    if (r === null || r === undefined) return "";
    if (typeof r === "string") return r;
    if (r.error && typeof r.error === "object" && r.error.message !== undefined) return String(r.error.message);
    if (typeof r.error === "string") return r.error;
    if (r.errorMessage) return String(r.errorMessage);
    if (r.message) return String(r.message);
    return "";
}

function isUnknownMethodError(r) {
    if (dbusErrorName(r) === "org.freedesktop.DBus.Error.UnknownMethod") return true;
    var msg = dbusErrorMessage(r);
    return msg.indexOf("UnknownMethod") !== -1 || msg.indexOf("Unknown method") !== -1 ||
        msg.indexOf("is not a valid method") !== -1;
}

// The Plasma D-Bus binding's DBusMessage has no timeout field, so every call
// uses Qt's default 25 s timeout and the `timeout` keys below are ignored.
// StartSession* replies only after consent and portal setup, which can take
// longer, so a NoReply is re-sent: the daemon attaches a repeat call from the
// same process to the request already in progress.
var START_NO_REPLY_RETRIES = 3;

function isNoReplyError(r) {
    if (dbusErrorName(r) === "org.freedesktop.DBus.Error.NoReply") return true;
    var msg = dbusErrorMessage(r);
    return msg.indexOf("Did not receive a reply") !== -1 || msg.indexOf("NoReply") !== -1;
}

// Flatten every reply shape the binding is known to produce into a plain array.
function replyValues(args) {
    var vals = [];
    if (args.length === 1 && args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0])) {
        var r = args[0];
        if (r.values && r.values.length !== undefined) {
            vals = Array.prototype.slice.call(r.values);
        } else if (r.value !== undefined) {
            vals = [r.value];
        }
    } else if (args.length === 1 && Array.isArray(args[0])) {
        vals = args[0];
    } else {
        vals = args;
    }
    var out = [];
    for (var i = 0; i < vals.length; i++) out.push(unwrapDbusValue(vals[i]));
    return out;
}

function resetSessionCaches() {
    activeContextUuid = "";
    activeContextGeometry = null;
    activeContextGeneration = 0;
    openWindowsList = [];
    myTokenId = "";
}

function getActiveContext() {
    return activeContextUuid;
}

function getOpenWindows() {
    return openWindowsList;
}

function init(bus, pathCallback) {
    dbusBus = bus;
    if (pathCallback) {
        screenshotPathCallback = pathCallback;
    }
}

function getNewScreenshotPath() {
    if (screenshotPathCallback) {
        return screenshotPathCallback();
    }
    return "";
}

function isDriverActive(callback) {
    if (!dbusBus) {
        if (callback) callback(false);
        return;
    }
    dbusBus.asyncCall({
        service: "org.freedesktop.DBus",
        path: "/org/freedesktop/DBus",
        iface: "org.freedesktop.DBus",
        member: "NameHasOwner",
        arguments: ["com.joshuaroman.plasmallm.DesktopDriver"]
    }, function(reply) {
        var active = false;
        var replyObj = reply;
        if (replyObj && replyObj.values && replyObj.values.length > 0) {
            active = unwrapDbusValue(replyObj.values[0]);
        } else if (replyObj && replyObj.value !== undefined) {
            active = replyObj.value;
        }
        if (callback) callback(active === true || active === "true");
    }, function(err) {
        if (callback) callback(false);
    });
}

function stopSession(callback) {
    if (!dbusBus) {
        if (callback) callback({error: "DBus not initialized"});
        return;
    }
    // Never send StopSession for a session this widget does not own: the daemon
    // would end another client's session.
    if (token === "" && myTokenId === "" && pendingHandshakes <= 0) {
        isSessionActive = false;
        resetSessionCaches();
        if (callback) callback(null);
        return;
    }
    token = "";
    isSessionActive = false;
    resetSessionCaches();
    dbusBus.asyncCall({
        service: "com.joshuaroman.plasmallm.DesktopDriver",
        path: "/com/joshuaroman/plasmallm/DesktopDriver",
        iface: "com.joshuaroman.plasmallm.DesktopDriver",
        member: "StopSession",
        arguments: []
    }, function() {
        if (callback) callback(null);
    }, function(err) {
        if (callback) callback(err);
    });
}

function reasonMessage(reason, detail) {
    if (reason === "busy") {
        return "Another client (" + (detail.owner_name || "unknown") + ", PID " +
            (detail.owner_pid !== undefined ? detail.owner_pid : "unknown") + ") already holds the desktop session.";
    }
    if (reason === "rate_limited") {
        return "Session requests are rate limited" +
            (detail.retry_after_s !== undefined ? "; try again in " + Math.ceil(detail.retry_after_s) + " s." : ".");
    }
    if (reason === "denied") return "Desktop control was denied.";
    if (reason === "timeout") return "The authorization request timed out.";
    if (reason === "portal_failed") return "The screen-capture portal could not be started.";
    if (reason === "superseded") return "Another client took over the desktop session.";
    if (reason === "stopped") return "The session request was cancelled.";
    return "Session was not granted (" + reason + ").";
}

function startSession(clientToken, callback, options) {
    if (!dbusBus) {
        if (callback) callback({error: "DBus not initialized"});
        return;
    }
    pendingHandshakes++;
    var finished = false;
    function done(err, tok, authorized) {
        if (!finished) {
            finished = true;
            pendingHandshakes--;
        }
        if (callback) callback(err, tok, authorized);
    }
    // After a grant, confirm the daemon reports the session active.
    function confirmActive(r_token) {
        token = r_token;
        dbusBus.asyncCall({
            service: DBUS_SERVICE,
            path: DBUS_PATH,
            iface: DBUS_SERVICE,
            member: "IsSessionActive",
            arguments: []
        }, function() {
            var args = Array.prototype.slice.call(arguments);
            if (args[0] && args[0].isError) {
                var err = args[0];
                stopSession(function() { done({error: "IsSessionActive failed: " + dbusErrorMessage(err)}); });
                return;
            }
            var active = replyValues(args)[0];
            active = (active === true || active === "true");
            isSessionActive = active;
            done(null, token, active);
        }, function(err) {
            isSessionActive = false;
            stopSession(function() { done({error: "IsSessionActive failed: " + dbusErrorMessage(err)}); });
        });
    }

    attemptEx(START_NO_REPLY_RETRIES);

    function attemptEx(retriesLeft) {
    dbusBus.asyncCall({
        service: DBUS_SERVICE,
        path: DBUS_PATH,
        iface: DBUS_SERVICE,
        member: "StartSessionEx",
        arguments: [clientToken || "", !!(options && options.force)],
        timeout: 90000
    }, function() {
        var args = Array.prototype.slice.call(arguments);
        if (args.length > 0 && args[0] !== null && typeof args[0] === "object" && args[0].isError) {
            if (isUnknownMethodError(args[0])) {
                startSessionLegacy(clientToken, done);
            } else if (isNoReplyError(args[0]) && retriesLeft > 0) {
                attemptEx(retriesLeft - 1);
            } else {
                done({error: "DBus Error: " + dbusErrorMessage(args[0])});
            }
            return;
        }
        // (accepted, token, reason, detail_json). Index 2 is the reason, not
        // the token, so this must not share the legacy unpacker.
        var vals = replyValues(args);
        if (vals.length < 4) {
            done({error: "Unexpected StartSessionEx reply. Args: " + JSON.stringify(args)});
            return;
        }
        var accepted = (vals[0] === true || vals[0] === "true");
        var r_token = vals[1];
        var reason = typeof vals[2] === "string" ? vals[2] : "";
        var detail = {};
        try {
            var parsed = JSON.parse(vals[3] || "{}");
            if (parsed !== null && typeof parsed === "object") detail = parsed;
        } catch (e) {}

        if (accepted && typeof r_token === "string" && r_token.length > 0) {
            myTokenId = detail.token_id ? String(detail.token_id) : "";
            confirmActive(r_token);
        } else {
            done({error: reasonMessage(reason, detail), reason: reason, detail: detail});
        }
    }, function(err) {
        if (isUnknownMethodError(err)) {
            startSessionLegacy(clientToken, done);
        } else if (isNoReplyError(err) && retriesLeft > 0) {
            attemptEx(retriesLeft - 1);
        } else {
            done({error: "DBus Error: " + dbusErrorMessage(err)});
        }
    });
    }
}

function getSessionInfo(callback) {
    if (!dbusBus) {
        if (callback) callback(null);
        return;
    }
    dbusBus.asyncCall({
        service: DBUS_SERVICE,
        path: DBUS_PATH,
        iface: DBUS_SERVICE,
        member: "GetSessionInfo",
        arguments: []
    }, function() {
        var args = Array.prototype.slice.call(arguments);
        if (args.length > 0 && args[0] !== null && typeof args[0] === "object" && args[0].isError) {
            if (callback) callback(null, isUnknownMethodError(args[0]));
            return;
        }
        var vals = replyValues(args);
        if (vals.length < 5) {
            if (callback) callback(null);
            return;
        }
        if (callback) callback({
            active: (vals[0] === true || vals[0] === "true"),
            ownerName: String(vals[1] || ""),
            ownerPid: Number(vals[2]) || 0,
            started: Number(vals[3]) || 0,
            tokenId: String(vals[4] || "")
        });
    }, function(err) {
        if (callback) callback(null, isUnknownMethodError(err));
    });
}

// Pre-StartSessionEx daemons only: StartSession(s) -> (b, s) or (b, s, s).
function startSessionLegacy(clientToken, callback, retriesLeft) {
    if (!dbusBus) {
        if (callback) callback({error: "DBus not initialized"});
        return;
    }
    if (retriesLeft === undefined) retriesLeft = START_NO_REPLY_RETRIES;
    myTokenId = "";
    dbusBus.asyncCall({
        service: "com.joshuaroman.plasmallm.DesktopDriver",
        path: "/com/joshuaroman/plasmallm/DesktopDriver",
        iface: "com.joshuaroman.plasmallm.DesktopDriver",
        member: "StartSession",
        arguments: [clientToken || ""],
        timeout: 90000
    }, function() {
        var args = Array.prototype.slice.call(arguments);
        var success = false;
        var r_token = "";
        
        if (args.length > 0 && args[0] !== null && typeof args[0] === 'object') {
            var replyObj = args[0];
            if (replyObj.isError) {
                if (isNoReplyError(replyObj) && retriesLeft > 0) {
                    startSessionLegacy(clientToken, callback, retriesLeft - 1);
                    return;
                }
                if (callback) callback({error: "DBus Error: " + dbusErrorMessage(replyObj)});
                return;
            }
            if (replyObj.values && replyObj.values.length >= 3) {
                success = replyObj.values[0];
                r_token = replyObj.values[2].value || replyObj.values[2];
            } else if (replyObj.values && replyObj.values.length >= 2) {
                success = replyObj.values[0];
                r_token = replyObj.values[1].value || replyObj.values[1];
            } else if (replyObj.value) {
                success = replyObj.value;
            }
        } else if (args.length === 1 && Array.isArray(args[0])) {
            if (args[0].length >= 3) {
                success = args[0][0];
                r_token = args[0][2];
            } else if (args[0].length >= 2) {
                success = args[0][0];
                r_token = args[0][1];
            }
        } else if (args.length >= 3) {
            success = args[0];
            r_token = args[2];
        } else if (args.length >= 2) {
            success = args[0];
            r_token = args[1];
        }

        if (success === true && typeof r_token === "string" && r_token.length > 0) {
            token = r_token;
            
            // Check if the session is already active (authorized)
            dbusBus.asyncCall({
                service: "com.joshuaroman.plasmallm.DesktopDriver",
                path: "/com/joshuaroman/plasmallm/DesktopDriver",
                iface: "com.joshuaroman.plasmallm.DesktopDriver",
                member: "IsSessionActive",
                arguments: []
            }, function(activeReply) {
                var active = false;
                var replyObj = activeReply;
                if (replyObj && replyObj.values && replyObj.values.length > 0) {
                    active = unwrapDbusValue(replyObj.values[0]);
                } else if (replyObj && replyObj.value !== undefined) {
                    active = replyObj.value;
                }
                active = (active === true || active === "true");
                
                isSessionActive = (active === true);
                if (callback) callback(null, token, active);
            }, function(err) {
                isSessionActive = false;
                stopSession(function() { if (callback) callback({error: "IsSessionActive failed: " + dbusErrorMessage(err)}); });
            });
        } else {
            if (callback) callback({error: "Session denied or invalid token received. Args: " + JSON.stringify(args)});
        }
    }, function(err) {
        if (isNoReplyError(err) && retriesLeft > 0) {
            startSessionLegacy(clientToken, callback, retriesLeft - 1);
            return;
        }
        if (callback) callback({error: "DBus Error: " + dbusErrorMessage(err)});
    });
}

// Every error handed to an executeCommand callback is a plain string; the
// desktop tools display it directly.
function executeCommand(method, params, callback) {
    if (!dbusBus) {
        if (callback) callback("DBus not initialized");
        return;
    }
    if (!isSessionActive || token === "") {
        if (callback) callback("No active desktop automation session. Call plm_StartSession first.");
        return;
    }

    var payload = {
        jsonrpc: "2.0",
        method: method,
        params: params,
        id: 1
    };

    dbusBus.asyncCall({
        service: "com.joshuaroman.plasmallm.DesktopDriver",
        path: "/com/joshuaroman/plasmallm/DesktopDriver",
        iface: "com.joshuaroman.plasmallm.DesktopDriver",
        member: "ExecuteCommand",
        arguments: [token, JSON.stringify(payload)]
    }, function() {
        if (callback) {
            var args = Array.prototype.slice.call(arguments);
            var replyStr = "";
            if (args.length > 0 && args[0] !== null && typeof args[0] === 'object') {
                var replyObj = args[0];
                if (replyObj.isError) {
                    console.error("PlasmaLLM DriverManager: DBus Error in replyObj:", replyObj.error.message);
                    callback("DBus Error: " + replyObj.error.message);
                    return;
                }
                replyStr = replyObj.value || (replyObj.values && replyObj.values[0] ? unwrapDbusValue(replyObj.values[0]) : "");
            } else {
                replyStr = args[0];
            }
            try {
                var json = JSON.parse(replyStr);
                if (json.status === "error" || json.error) {
                    console.error("PlasmaLLM DriverManager: command reported error:", json.message || json.error || "Unknown error");
                    callback(json.message || json.error || "Unknown error");
                } else {
                    if (json.status === "success") {
                        if (json.operating_context_uuid !== undefined) {
                            activeContextUuid = json.operating_context_uuid;
                        }
                        var wins = json.windows_summary || json.windows;
                        if (wins !== undefined) {
                            openWindowsList = wins;
                        }
                        if (json.operating_context_geometry !== undefined) {
                            activeContextGeometry = json.operating_context_geometry;
                        }
                        if (json.operating_context_generation !== undefined) {
                            activeContextGeneration = json.operating_context_generation;
                        }
                    }
                    callback(null, json);
                }
            } catch(e) {
                console.error("PlasmaLLM DriverManager: JSON parse error:", e.message, "raw response args:", JSON.stringify(args));
                callback("Failed to parse driver response: " + e.message + "\nRaw: " + JSON.stringify(args));
            }
        }
    }, function(err) {
        if (callback) callback("DBus Error: " + dbusErrorMessage(err));
    });
}

function checkDriverSession(callback, keepTokenIfInactive) {
    if (!dbusBus) {
        if (callback) callback(null);
        return;
    }
    if (token === "") {
        if (!keepTokenIfInactive) {
            isSessionActive = false;
            resetSessionCaches();
        }
        if (callback) callback(false);
        return;
    }
    if (!isSessionActive && !keepTokenIfInactive) {
        if (callback) callback(false);
        return;
    }
    // Owner-aware check: IsSessionActive is true while *any* client has a
    // session, so with a session id from StartSessionEx compare against it.
    // callback(alive, info) gets the info so callers can name a new owner.
    if (myTokenId !== "") {
        getSessionInfo(function(info, unsupported) {
            if (info === null) {
                if (unsupported) checkDriverSessionLegacy(callback, keepTokenIfInactive);
                else if (callback) callback(null);
                return;
            }
            var alive = info.active && info.tokenId === myTokenId;
            if (alive) {
                isSessionActive = true;
            } else if (!keepTokenIfInactive) {
                isSessionActive = false;
                token = "";
                resetSessionCaches();
            }
            if (callback) callback(alive, info);
        });
        return;
    }
    checkDriverSessionLegacy(callback, keepTokenIfInactive);
}

function checkDriverSessionLegacy(callback, keepTokenIfInactive) {
    dbusBus.asyncCall({
        service: "com.joshuaroman.plasmallm.DesktopDriver",
        path: "/com/joshuaroman/plasmallm/DesktopDriver",
        iface: "com.joshuaroman.plasmallm.DesktopDriver",
        member: "IsSessionActive",
        arguments: []
    }, function() {
        var args = Array.prototype.slice.call(arguments);
        var active = false;
        if (args.length > 0 && args[0] !== null && typeof args[0] === 'object') {
            var replyObj = args[0];
            if (replyObj.isError) {
                if (callback) callback(null);
                return;
            }
            if (replyObj.values && replyObj.values.length > 0) {
                active = unwrapDbusValue(replyObj.values[0]);
            } else if (replyObj.value !== undefined) {
                active = replyObj.value;
            }
        } else if (args.length === 1 && Array.isArray(args[0])) {
            active = args[0][0];
        } else if (args.length > 0) {
            active = args[0];
        }
        
        var isAct = (active === true || active === "true");
        if (isAct) {
            isSessionActive = true;
        } else {
            if (!keepTokenIfInactive) {
                isSessionActive = false;
                token = "";
                resetSessionCaches();
            }
        }
        if (callback) callback(isAct);
    }, function(err) {
        if (callback) callback(null);
    });
}

// NOTE: The string below uses template literals (backticks). Any internal markdown backticks MUST be escaped as \` to avoid syntax errors in the QML JS engine.
// Default desktop-driving text; Settings > System Prompt can override it
// (promptOverrides key "driving_instructions"). It has no runtime values.
function getDefaultDrivingInstructions() {
    return `
## Desktop Automation
Interact with the user's desktop (0-1000 coordinate scale).

### COORDINATES
1. **Coordinate Scale**: All coordinates are normalized on a scale from 0 to 1000.
   - \`(0, 0)\` is the Top-Left corner.
   - \`(1000, 1000)\` is the Bottom-Right corner.
   - \`(500, 500)\` is the Exact Center.
2. **Operating Context**: After calling \`plm_DesktopSetOperatingContext\`, coordinates (0-1000) shift entirely relative to the target window:
   - \`nx=0\` is Left edge, \`nx=500\` is Center, \`nx=1000\` is Right edge.
   - \`ny=0\` is Top edge, \`ny=500\` is Center, \`ny=1000\` is Bottom edge.
3. **Requirement**: You MUST always specify both \`nx\` and \`ny\` coordinates for mouse actions. Do not omit them, and do not use any other coordinate keys.

### WORKSPACE OBSERVATION & CONTEXT
- **Get Desktop State**: Call \`plm_DesktopGetState\` to retrieve a visual screenshot and the simplified textual accessibility tree of interactive elements (buttons, inputs, links, tabs).
- **Set Operating Context**: If you are focused on a single application window (e.g. driving a web browser or text editor), you MUST call \`plm_DesktopSetOperatingContext(uuid=...)\`. This:
  1. Filters subsequent accessibility tree nodes to just that window.
  2. Crops visual screenshot feedback to just that window.
  3. Maps all coordinates relative to the window's geometry. Clicks and movements will automatically adapt if the window is resized or relocated by the user.
- **Global Context**: Call \`plm_DesktopResetContext\` to clear the window focus boundaries and return to the global full-screen mode.

### WINDOWS & SCROLLING CONTROL
- **Window Management**: Call \`plm_DesktopWindowControl(uuid=..., action=...)\` to activate (raise and focus), restore, minimize, maximize, close, or resize/reposition windows. Setting an operating context does not bring a window to the front: call \`action="activate"\` first when the target window may be covered by another one.
- **Scrolling**: Call \`plm_DesktopScroll(direction=...)\` to scroll pages or scrollable areas. Provide coordinates \`nx\` and \`ny\` to hover over the target scroll container first.

### RETRIEVING TEXT SELECTION
- **Read selection**: To inspect highlighted text on the screen, call \`plm_DesktopReadSelection\` which executes a copy keystroke sequence and reads the clipboard buffer back in a single turn.

### VISUAL REASONING & OBSERVE MANDATE
In your response/thoughts before calling any tool, explicitly write:
1. **High-Level Plan**: Overall sequence of steps to achieve the goal.
2. **Screen Analysis**: Active windows, applications, visible menus, buttons, fields, labels, and their coordinates.
3. **Intent**: The exact next objective.
4. **Path Verification**: Why you chose the coordinates/tool. Check math against edge rulers.
5. **Comparison**: The changes between previous and current screen state.

### INPUT SAFETY
- **No key appending**: Use 'fill_text' / 'type' for literal text only. Do not add '\\n' or '<enter>'.
- **Submission**: Type text first, then call \`plm_DesktopInput\` with \`action="press", key="enter"\`.
- **Keyboard shortcuts**: \`plm_DesktopInput(action="press", key="...")\` does not require moving the mouse first.

### ESCAPE HATCH (CANCEL ACTION)
If you realize while generating your arguments that you chose the wrong coordinates, include the exact string \`__CANCEL__\` anywhere in your text to safely abort the action.

### REQUIRED THINKING PARAMETERS
When calling any tool, you must include these parameters:
- \`observation\`: What you see on the screen.
- \`pending_tasks\`: What remains to be done.
- \`planned_actions\`: Specific next actions.
`;
}

function getDrivingInstructions(override) {
    if (!isSessionActive) return "";
    if (typeof override === "string" && override.trim().length > 0) return "\n" + override.trim() + "\n";
    return getDefaultDrivingInstructions();
}
