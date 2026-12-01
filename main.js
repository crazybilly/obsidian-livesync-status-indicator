"use strict";

const { Plugin } = require("obsidian");

const STATES = {
    OK: "ok",
    SYNCING: "syncing",
    PUSH_PENDING: "push-pending",
    PULL_PENDING: "pull-pending",
    UNREACHABLE: "unreachable",
    ERROR: "error",
    UNKNOWN: "unknown",
};

class LiveSyncIndicatorPlugin extends Plugin {
    state = STATES.UNKNOWN;
    indicatorEl = null;
    pollInterval = null;
    liveSyncPlugin = null;
    hasEverConnected = false;
    lastReplicatedAt = 0;
    // Track file modification to detect local pending changes
    pendingLocalChanges = false;
    lastModifiedFile = 0;
    lastSyncComplete = 0;

    async onload() {
        this.app.workspace.onLayoutReady(() => {
            this.createIndicator();
            this.connectToLiveSync();
        });
    }

    onunload() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval);
            this.pollInterval = null;
        }
        if (this.indicatorEl) {
            this.indicatorEl.remove();
            this.indicatorEl = null;
        }
        document.body.removeAttribute("data-sync-state");
    }

    createIndicator() {
        this.indicatorEl = document.createElement("div");
        this.indicatorEl.className = "sync-indicator";
        this.indicatorEl.setAttribute("aria-label", "Sync status");

        if (this.app.isMobile) {
            document.body.appendChild(this.indicatorEl);
        } else {
            const statusBar = document.querySelector(".status-bar");
            if (statusBar) {
                const wrapper = document.createElement("div");
                wrapper.className = "status-bar-item sync-indicator-wrapper";
                wrapper.style.display = "flex";
                wrapper.style.alignItems = "center";
                wrapper.style.padding = "0 4px";
                wrapper.appendChild(this.indicatorEl);
                statusBar.appendChild(wrapper);
            } else {
                document.body.appendChild(this.indicatorEl);
            }
        }

        this.setState(STATES.UNKNOWN);
    }

    setState(newState) {
        if (this.state === newState) return;
        this.state = newState;
        document.body.setAttribute("data-sync-state", newState);
        if (this.indicatorEl) {
            this.indicatorEl.setAttribute("data-state", newState);

            const labels = {
                [STATES.OK]: "Synced",
                [STATES.SYNCING]: "Currently syncing",
                [STATES.PUSH_PENDING]: "Local changes pending sync",
                [STATES.PULL_PENDING]: "Remote changes available",
                [STATES.UNREACHABLE]: "Cannot reach server",
                [STATES.ERROR]: "Sync error",
                [STATES.UNKNOWN]: "Checking sync status...",
            };
            this.indicatorEl.setAttribute(
                "aria-label",
                labels[newState] || "Sync status"
            );
        }
    }

    connectToLiveSync() {
        // Try to get the LiveSync plugin instance
        this.liveSyncPlugin = this.getLiveSyncPlugin();

        if (!this.liveSyncPlugin) {
            // LiveSync might not be loaded yet, retry
            console.log(
                "LiveSync Indicator: Waiting for LiveSync plugin..."
            );
            setTimeout(() => this.connectToLiveSync(), 2000);
            return;
        }

        console.log(
            "LiveSync Indicator: Connected to LiveSync plugin"
        );

        // Listen for file modifications to detect local pending changes
        this.registerEvent(
            this.app.vault.on("modify", () => {
                this.lastModifiedFile = Date.now();
                this.pendingLocalChanges = true;
            })
        );

        this.registerEvent(
            this.app.vault.on("create", () => {
                this.lastModifiedFile = Date.now();
                this.pendingLocalChanges = true;
            })
        );

        this.registerEvent(
            this.app.vault.on("delete", () => {
                this.lastModifiedFile = Date.now();
                this.pendingLocalChanges = true;
            })
        );

        this.registerEvent(
            this.app.vault.on("rename", () => {
                this.lastModifiedFile = Date.now();
                this.pendingLocalChanges = true;
            })
        );

        // Poll the plugin state
        this.pollInterval = this.registerInterval(
            window.setInterval(() => this.readState(), 1000)
        );

        // Initial read
        this.readState();
    }

    getLiveSyncPlugin() {
        // Direct access via Obsidian's plugin registry
        const ls =
            this.app.plugins?.plugins?.["obsidian-livesync"];
        if (ls && ls._loaded) return ls;

        // Also try the internal ID variants
        const lsAlt =
            this.app.plugins?.plugins?.[
                "obsidian-livesync-plugin"
            ];
        if (lsAlt && lsAlt._loaded) return lsAlt;

        return null;
    }

    readState() {
        const ls = this.liveSyncPlugin;
        if (!ls) {
            this.setState(STATES.UNKNOWN);
            return;
        }

        try {
            // ── 1. Check the replicator directly ──
            const replicator = ls.replicator;
            const localDatabase = ls.localDatabase;

            // ── 2. Read replication status from the plugin's internals ──
            // The plugin tracks status in several ways. Let's read what we can.

            // Method A: Try $$getReplicatorStatus if available
            let replicatorStatus = null;
            if (typeof ls.$$getReplicatorStatus === "function") {
                try {
                    replicatorStatus = ls.$$getReplicatorStatus();
                } catch (e) {
                    // ignore
                }
            }

            // Method B: Read from replicator's internal state
            let isReplicating = false;
            let lastSyncPullCount = 0;
            let lastSyncPushCount = 0;
            let isConnected = false;

            if (replicator) {
                // Check common properties on the replicator
                // These vary by LiveSync version but we try several
                if (replicator.syncStatus !== undefined) {
                    isReplicating =
                        replicator.syncStatus === "CONNECTED" ||
                        replicator.syncStatus === "PAUSED";
                    isConnected =
                        replicator.syncStatus !== "NOT_CONNECTED" &&
                        replicator.syncStatus !== "ERRORED";
                }

                // Try accessing the replication state
                if (replicator.controller) {
                    const ctrl = replicator.controller;
                    if (ctrl.syncStatus) {
                        isReplicating =
                            ctrl.syncStatus === "CONNECTED" ||
                            ctrl.syncStatus === "STARTED";
                    }
                }
            }

            // Method C: Read from the plugin's status tracking
            // LiveSync stores sent/received counts
            let sent = 0;
            let arrived = 0;
            let pushRemaining = 0;
            let pullRemaining = 0;
            let hasError = false;
            let isLiveSync = false;
            let isPaused = false;

            // Read from statusDisplay or similar
            if (ls.statusDisplay) {
                const sd = ls.statusDisplay;
                sent = sd.sent || 0;
                arrived = sd.arrived || 0;
                pushRemaining = sd.pushRemaining || 0;
                pullRemaining = sd.pullRemaining || 0;
            }

            // Method D: Inspect the reactive store values
            // LiveSync uses reactiveSource / eventHub for state
            if (ls.replicationResultCount !== undefined) {
                sent = ls.replicationResultCount?.sent || sent;
                arrived =
                    ls.replicationResultCount?.arrived || arrived;
            }

            // Method E: Read the settings to know what mode we're in
            if (ls.settings) {
                isLiveSync =
                    ls.settings.liveSync === true ||
                    ls.settings.syncMode === "LIVESYNC";
                isPaused = ls.settings.isPaused === true;
            }

            // Method F: Check if the replicator has an active connection
            // by looking for WebSocket/EventSource connections
            if (replicator) {
                if (replicator.replicationStream) {
                    isConnected = true;
                }
                if (replicator.changeHandler) {
                    isConnected = true;
                }
                // Check for the _replication property
                if (replicator._replication) {
                    isConnected = true;
                }
                // Check for active state
                if (
                    replicator.state === "active" ||
                    replicator.state === "online"
                ) {
                    isConnected = true;
                    isReplicating = true;
                }
                // Check for error state
                if (
                    replicator.state === "error" ||
                    replicator.lastError
                ) {
                    hasError = true;
                }
            }

            // Method G: Read the DOM as final fallback
            // but now we know what to look for specifically
            const statusBarEl = document.querySelector(
                ".status-bar-item.plugin-obsidian-livesync"
            );
            if (statusBarEl) {
                const text =
                    statusBarEl.textContent.toLowerCase();

                // Check for active replication indicators
                const sentEl = statusBarEl.querySelector(
                    ".livesync-stat-sent .livesync-stat-value"
                );
                const arrivedEl = statusBarEl.querySelector(
                    ".livesync-stat-arrived .livesync-stat-value"
                );
                const currentSent = sentEl
                    ? parseInt(sentEl.textContent, 10) || 0
                    : 0;
                const currentArrived = arrivedEl
                    ? parseInt(arrivedEl.textContent, 10) || 0
                    : 0;

                if (currentSent > sent) sent = currentSent;
                if (currentArrived > arrived)
                    arrived = currentArrived;

                // Check push/pull remaining from DOM
                const pushEl = statusBarEl.querySelector(
                    ".livesync-stat-push-remaining:not(.livesync-stat-inactive) .livesync-stat-value"
                );
                const pullEl = statusBarEl.querySelector(
                    ".livesync-stat-pull-remaining:not(.livesync-stat-inactive) .livesync-stat-value"
                );
                if (pushEl) {
                    pushRemaining = Math.max(
                        pushRemaining,
                        parseInt(pushEl.textContent, 10) || 0
                    );
                }
                if (pullEl) {
                    pullRemaining = Math.max(
                        pullRemaining,
                        parseInt(pullEl.textContent, 10) || 0
                    );
                }

                // Check the sync anchor status
                const syncEl = statusBarEl.querySelector(
                    ".livesync-stat-sync:not(.livesync-stat-inactive)"
                );
                if (syncEl) {
                    isConnected = true;
                }

                // Check for active items changing
                const activeItems = statusBarEl.querySelectorAll(
                    ".livesync-stat-item:not(.livesync-stat-inactive)"
                );
                if (activeItems.length > 0) {
                    isConnected = true;
                }

                // Error detection from DOM
                const msgArea = statusBarEl
                    .closest(".status-bar")
                    ?.querySelector(
                        ".livesync-status-messagearea"
                    );
                if (
                    msgArea &&
                    msgArea.textContent.trim().length > 0
                ) {
                    hasError = true;
                }
            }

            // Also check the overlay
            const overlay = document.querySelector(
                ".livesync-status"
            );
            if (overlay) {
                const overlayText =
                    overlay.textContent.toLowerCase();
                const logMsg = overlay.querySelector(
                    ".livesync-status-logmessage"
                );
                const logText = logMsg
                    ? logMsg.textContent.toLowerCase()
                    : "";
                const msgArea = overlay.querySelector(
                    ".livesync-status-messagearea"
                );

                if (
                    msgArea &&
                    msgArea.textContent.trim().length > 0
                ) {
                    hasError = true;
                }

                if (
                    overlayText.includes("error") ||
                    overlayText.includes("failed") ||
                    logText.includes("error") ||
                    logText.includes("failed")
                ) {
                    hasError = true;
                }

                if (
                    overlayText.includes("offline") ||
                    overlayText.includes("disconnected") ||
                    overlayText.includes("timed out") ||
                    logText.includes("offline") ||
                    logText.includes("timed out")
                ) {
                    isConnected = false;
                }

                // Detect active replication from log
                if (
                    logText.includes("replicating") ||
                    logText.includes("sending") ||
                    logText.includes("receiving")
                ) {
                    isReplicating = true;
                    isConnected = true;
                }

                // Detect successful operations
                if (
                    logText.includes("sync") ||
                    logText.includes("replicat") ||
                    logText.includes("check") ||
                    sent > 0 ||
                    arrived > 0
                ) {
                    isConnected = true;
                    this.hasEverConnected = true;
                    this.lastReplicatedAt = Date.now();
                }
            }

            // ── Determine state ──

            // ERROR
            if (hasError) {
                this.setState(STATES.ERROR);
                return;
            }

            // UNREACHABLE
            if (this.hasEverConnected && !isConnected) {
                this.setState(STATES.UNREACHABLE);
                return;
            }

            // SYNCING — actively replicating right now
            if (isReplicating && (pushRemaining > 0 || pullRemaining > 0)) {
                this.lastReplicatedAt = Date.now();
                this.hasEverConnected = true;
                this.pendingLocalChanges = false;
                this.setState(STATES.SYNCING);
                return;
            }

            // PUSH PENDING — local changes exist that haven't synced
            if (pushRemaining > 0) {
                this.setState(STATES.PUSH_PENDING);
                return;
            }

            // PULL PENDING — remote changes available
            if (pullRemaining > 0) {
                this.setState(STATES.PULL_PENDING);
                return;
            }

            // If we have local changes since last sync, push pending
            if (
                this.pendingLocalChanges &&
                this.lastModifiedFile > this.lastSyncComplete
            ) {
                // But only if enough time has passed for sync to have happened
                if (
                    Date.now() - this.lastModifiedFile > 3000 &&
                    isConnected
                ) {
                    // Sync should have happened by now in LiveSync mode
                    // If we're still here, changes were probably synced
                    this.pendingLocalChanges = false;
                }
                // In non-LiveSync mode, show as pending
                if (this.pendingLocalChanges && !isLiveSync) {
                    this.setState(STATES.PUSH_PENDING);
                    return;
                }
            }

            // SYNCING — if we see activity but no remaining items
            if (isReplicating) {
                this.lastReplicatedAt = Date.now();
                this.hasEverConnected = true;
                this.pendingLocalChanges = false;
                this.setState(STATES.SYNCING);
                return;
            }

            // OK — connected, nothing pending
            if (isConnected || this.hasEverConnected) {
                if (sent > 0 || arrived > 0) {
                    this.lastReplicatedAt = Date.now();
                    this.lastSyncComplete = Date.now();
                    this.pendingLocalChanges = false;
                }
                this.hasEverConnected = true;
                this.setState(STATES.OK);
                return;
            }

            // PULL PENDING — app just started, never synced
            if (!this.hasEverConnected) {
                this.setState(STATES.PULL_PENDING);
                return;
            }

            this.setState(STATES.UNKNOWN);
        } catch (e) {
            console.error("LiveSync Indicator: Error reading state", e);
            this.setState(STATES.ERROR);
        }
    }
}

module.exports = LiveSyncIndicatorPlugin;