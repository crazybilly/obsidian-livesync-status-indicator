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
    core = null;

    // Tracking
    hasEverSynced = false;
    lastDocSent = 0;
    lastDocArrived = 0;
    lastModifiedFile = 0;
    lastSyncComplete = 0;
    lastActivityAt = 0;
    pendingLocalChanges = false;

    // We track counters changing over consecutive polls
    // to detect active syncing
    prevDocSent = -1;
    prevDocArrived = -1;
    activitySettleMs = 3000;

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
        const ls = this.app.plugins?.plugins?.["obsidian-livesync"];
        if (!ls || !ls._loaded || !ls.core) {
            setTimeout(() => this.connectToLiveSync(), 2000);
            return;
        }

        this.core = ls.core;
        console.log("LiveSync Indicator: Connected");

        // Watch vault for local changes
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

        // Poll every second
        this.pollInterval = this.registerInterval(
            window.setInterval(() => this.evaluate(), 1000)
        );

        this.evaluate();
    }

    // ── Read error sets from LiveSync's unresolved error managers ──
    hasUnresolvedErrors() {
        try {
            // Remote service errors (502, connection failures, etc.)
            const remoteErrors =
                this.core._services._remote?._unresolvedErrors?._occurredErrors;
            if (remoteErrors && remoteErrors.size > 0) {
                return { hasErrors: true, errors: remoteErrors };
            }
        } catch (e) { /* ignore */ }

        try {
            // Replicator service errors
            const repErrors =
                this.core._services._replicator?._unresolvedErrorManager?._occurredErrors;
            if (repErrors && repErrors.size > 0) {
                return { hasErrors: true, errors: repErrors };
            }
        } catch (e) { /* ignore */ }

        try {
            // Replication service errors
            const replErrors =
                this.core._services._replication?._unresolvedErrorManager?._occurredErrors;
            if (replErrors && replErrors.size > 0) {
                return { hasErrors: true, errors: replErrors };
            }
        } catch (e) { /* ignore */ }

        return { hasErrors: false, errors: null };
    }

    // ── Classify error messages as unreachable vs error ──
    classifyErrors(errorSet) {
        const unreachablePatterns = [
            "failed to fetch",
            "502", "503", "504",
            "bad gateway",
            "service unavailable",
            "gateway timeout",
            "econnrefused",
            "enotfound",
            "timed out",
            "timeout",
            "net::err",
            "networkerror",
            "network error",
            "could not connect",
            "connection refused",
            "dns resolution",
            "offline",
            "unreachable",
        ];

        let isUnreachable = false;
        let isError = false;

        for (const errMsg of errorSet) {
            const lower = (typeof errMsg === "string" ? errMsg : String(errMsg)).toLowerCase();

            const matchesUnreachable = unreachablePatterns.some(
                (pattern) => lower.includes(pattern)
            );

            if (matchesUnreachable) {
                isUnreachable = true;
            } else {
                isError = true;
            }
        }

        // Unreachable takes priority over generic error
        if (isUnreachable) return "unreachable";
        if (isError) return "error";
        return null;
    }

    evaluate() {
        const now = Date.now();
        const rep = this.core?.replicator;

        if (!rep) {
            this.setState(STATES.UNKNOWN);
            return;
        }

        // ── 1. Check network state ──
        try {
            const online =
                this.core._services.context.networkState?.value?.online;
            if (online === false) {
                this.setState(STATES.UNREACHABLE);
                return;
            }
        } catch (e) { /* ignore */ }

        // ── 2. Check unresolved error sets ──
        const { hasErrors, errors } = this.hasUnresolvedErrors();
        if (hasErrors) {
            const classification = this.classifyErrors(errors);
            if (classification === "unreachable") {
                this.setState(STATES.UNREACHABLE);
                return;
            }
            if (classification === "error") {
                this.setState(STATES.ERROR);
                return;
            }
        }

        // ── 3. Check syncStatus ──
        const syncStatus = rep.syncStatus;

        if (syncStatus === "ERRORED") {
            this.setState(STATES.ERROR);
            return;
        }

        if (syncStatus === "NOT_CONNECTED" && this.hasEverSynced) {
            this.setState(STATES.UNREACHABLE);
            return;
        }

        // ── 4. Detect active syncing via counter changes ──
        const docSent = rep.docSent || 0;
        const docArrived = rep.docArrived || 0;

        const sentChanged =
            this.prevDocSent >= 0 && docSent !== this.prevDocSent;
        const arrivedChanged =
            this.prevDocArrived >= 0 && docArrived !== this.prevDocArrived;

        this.prevDocSent = docSent;
        this.prevDocArrived = docArrived;

        if (sentChanged || arrivedChanged) {
            this.hasEverSynced = true;
            this.lastActivityAt = now;
            this.lastSyncComplete = now;
            this.pendingLocalChanges = false;
            this.setState(STATES.SYNCING);
            return;
        }

        // ── 5. Check progress flags ──
        let pullChecking = false;
        let pushChecking = false;
        try {
            pullChecking = rep.couchDBProgress?.pull?.checking === true;
            pushChecking = rep.couchDBProgress?.push?.checking === true;
        } catch (e) { /* ignore */ }

        if (pullChecking || pushChecking) {
            this.hasEverSynced = true;
            this.lastActivityAt = now;
            this.setState(STATES.SYNCING);
            return;
        }

        // Recently active = still settling
        if (
            this.lastActivityAt > 0 &&
            now - this.lastActivityAt < this.activitySettleMs
        ) {
            this.setState(STATES.SYNCING);
            return;
        }

        // ── 6. Activity just settled ──
        if (
            this.lastActivityAt > 0 &&
            this.lastActivityAt > this.lastSyncComplete
        ) {
            this.lastSyncComplete = now;
            this.pendingLocalChanges = false;
        }

        // ── 7. Local changes pending push? ──
        if (
            this.pendingLocalChanges &&
            this.lastModifiedFile > this.lastSyncComplete
        ) {
            this.setState(STATES.PUSH_PENDING);
            return;
        }

        // ── 8. Push seq behind? ──
        const lastPushSeq = rep.lastSyncPushSeq || 0;
        const maxPushSeq = rep.maxPushSeq || 0;
        if (lastPushSeq < maxPushSeq) {
            this.setState(STATES.PUSH_PENDING);
            return;
        }

        // ── 9. Never synced pull? ──
        const lastPullSeq = rep.lastSyncPullSeq || 0;
        const maxPullSeq = rep.maxPullSeq || 0;
        if (lastPullSeq === 0 && maxPullSeq > 0 && !this.hasEverSynced) {
            this.setState(STATES.PULL_PENDING);
            return;
        }

        // ── 10. Connected and clear ──
        if (
            syncStatus === "CONNECTED" ||
            syncStatus === "PAUSED"
        ) {
            this.hasEverSynced = true;
            this.setState(STATES.OK);
            return;
        }

        // ── 11. Fallback ──
        if (this.hasEverSynced) {
            this.setState(STATES.OK);
        } else {
            this.setState(STATES.PULL_PENDING);
        }
    }
}

module.exports = LiveSyncIndicatorPlugin;