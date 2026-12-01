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

// Seq gaps smaller than this are considered "close enough"
// LiveSync processes in batches, small gaps are normal
const SEQ_GAP_TOLERANCE = 50;

class LiveSyncIndicatorPlugin extends Plugin {
    state = STATES.UNKNOWN;
    indicatorEl = null;
    pollInterval = null;
    core = null;

    // Tracking
    hasEverSynced = false;
    lastModifiedFile = 0;
    lastSyncComplete = 0;
    lastActivityAt = 0;
    pendingLocalChanges = false;

    // Counter tracking across polls
    prevDocSent = -1;
    prevDocArrived = -1;
    activitySettleMs = 3000;

    // After a sync completes, give seqs time to settle
    lastSyncStatusCompleted = 0;
    completedSettleMs = 5000;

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

        this.pollInterval = this.registerInterval(
            window.setInterval(() => this.evaluate(), 1000)
        );

        this.evaluate();
    }

    hasUnresolvedErrors() {
        const errorSets = [];

        try {
            const s = this.core._services._remote?._unresolvedErrors?._occurredErrors;
            if (s && s.size > 0) errorSets.push(s);
        } catch (e) { /* ignore */ }

        try {
            const s = this.core._services._replicator?._unresolvedErrorManager?._occurredErrors;
            if (s && s.size > 0) errorSets.push(s);
        } catch (e) { /* ignore */ }

        try {
            const s = this.core._services._replication?._unresolvedErrorManager?._occurredErrors;
            if (s && s.size > 0) errorSets.push(s);
        } catch (e) { /* ignore */ }

        if (errorSets.length === 0) {
            return { hasErrors: false, type: null };
        }

        const allErrors = new Set();
        for (const s of errorSets) {
            for (const e of s) allErrors.add(e);
        }

        return {
            hasErrors: true,
            type: this.classifyErrors(allErrors),
        };
    }

    classifyErrors(errorSet) {
        const unreachablePatterns = [
            "failed to fetch", "502", "503", "504",
            "bad gateway", "service unavailable", "gateway timeout",
            "econnrefused", "enotfound", "timed out", "timeout",
            "net::err", "networkerror", "network error",
            "could not connect", "connection refused",
            "dns resolution", "offline", "unreachable",
        ];

        for (const errMsg of errorSet) {
            const lower = String(errMsg).toLowerCase();
            if (unreachablePatterns.some((p) => lower.includes(p))) {
                return "unreachable";
            }
        }

        return "error";
    }

    evaluate() {
        const now = Date.now();
        const rep = this.core?.replicator;

        if (!rep) {
            this.setState(STATES.UNKNOWN);
            return;
        }

        // ── 1. Network offline? ──
        try {
            const online = this.core._services.context.networkState?.value?.online;
            if (online === false) {
                this.setState(STATES.UNREACHABLE);
                return;
            }
        } catch (e) { /* ignore */ }

        // ── 2. Unresolved errors? ──
        const { hasErrors, type: errorType } = this.hasUnresolvedErrors();
        if (hasErrors) {
            if (errorType === "unreachable") {
                this.setState(STATES.UNREACHABLE);
            } else {
                this.setState(STATES.ERROR);
            }
            return;
        }

        // ── 3. SyncStatus ──
        const syncStatus = rep.syncStatus;

        if (syncStatus === "ERRORED") {
            this.setState(STATES.ERROR);
            return;
        }

        if (syncStatus === "NOT_CONNECTED") {
            if (this.hasEverSynced) {
                this.setState(STATES.UNREACHABLE);
            } else {
                this.setState(STATES.PULL_PENDING);
            }
            return;
        }

        // Track when we see COMPLETED
        if (syncStatus === "COMPLETED") {
            this.lastSyncStatusCompleted = now;
            this.hasEverSynced = true;
            this.lastSyncComplete = now;
            this.pendingLocalChanges = false;
        }

        // ── 4. Detect active syncing via counter changes ──
        const docSent = rep.docSent || 0;
        const docArrived = rep.docArrived || 0;

        const sentChanged = this.prevDocSent >= 0 && docSent !== this.prevDocSent;
        const arrivedChanged = this.prevDocArrived >= 0 && docArrived !== this.prevDocArrived;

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

        // ── 5. Progress flags ──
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
        if (this.lastActivityAt > 0 && now - this.lastActivityAt < this.activitySettleMs) {
            this.setState(STATES.SYNCING);
            return;
        }

        // ── 6. Activity settled ──
        if (this.lastActivityAt > 0 && this.lastActivityAt > this.lastSyncComplete) {
            this.lastSyncComplete = now;
            this.pendingLocalChanges = false;
        }

        // ── 7. Derive hasEverSynced from seqs/counters ──
        const lastPushSeq = rep.lastSyncPushSeq || 0;
        const maxPushSeq = rep.maxPushSeq || 0;
        const lastPullSeq = rep.lastSyncPullSeq || 0;
        const maxPullSeq = rep.maxPullSeq || 0;

        const pushHasRun = lastPushSeq > 0;
        const pullHasRun = lastPullSeq > 0;

        if (pushHasRun || pullHasRun || docSent > 0 || docArrived > 0) {
            this.hasEverSynced = true;
        }

        // ── 8. Never synced ──
        if (!this.hasEverSynced) {
            this.setState(STATES.PULL_PENDING);
            return;
        }

        // ── 9. Recently completed — give seqs time to settle ──
        // After COMPLETED, small seq gaps are normal batch lag.
        // Don't report pending during the settle window.
        const recentlyCompleted =
            this.lastSyncStatusCompleted > 0 &&
            now - this.lastSyncStatusCompleted < this.completedSettleMs;

        // ── 10. Local file changes pending? ──
        if (
            this.pendingLocalChanges &&
            this.lastModifiedFile > this.lastSyncComplete &&
            !recentlyCompleted
        ) {
            this.setState(STATES.PUSH_PENDING);
            return;
        }

        // ── 11. Seq-based pending (only with significant gaps, after settling) ──
        if (!recentlyCompleted) {
            const pushGap = maxPushSeq - lastPushSeq;
            const pullGap = maxPullSeq - lastPullSeq;

            if (pushHasRun && pushGap > SEQ_GAP_TOLERANCE) {
                this.setState(STATES.PUSH_PENDING);
                return;
            }

            if (pullHasRun && pullGap > SEQ_GAP_TOLERANCE) {
                this.setState(STATES.PULL_PENDING);
                return;
            }
        }

        // ── 12. All good ──
        this.setState(STATES.OK);
    }
}

module.exports = LiveSyncIndicatorPlugin;