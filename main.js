"use strict";

const { Plugin } = require("obsidian");

const STATES = {
    OK: "ok",
    SYNCING: "syncing",
    PUSH_PENDING: "push-pending",
    PULL_PENDING: "pull-pending",
    UNREACHABLE: "unreachable",
    ERROR: "error",
};

const OK_WINDOW_MS = 10_000;

class LiveSyncIndicatorPlugin extends Plugin {
    state = STATES.SYNCING; // start as syncing until we know better
    indicatorEl = null;
    observer = null;
    pollInterval = null;
    lastSuccessfulSync = 0;
    hasEverSynced = false;
    lastSentVal = 0;
    lastArrivedVal = 0;

    async onload() {
        this.app.workspace.onLayoutReady(() => {
            this.createIndicator();
            this.startWatching();
        });
    }

    onunload() {
        if (this.observer) {
            this.observer.disconnect();
            this.observer = null;
        }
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

        this.setState(STATES.SYNCING);
    }

    setState(newState) {
        if (this.state === newState) return;
        this.state = newState;
        document.body.setAttribute("data-sync-state", newState);
        if (this.indicatorEl) {
            this.indicatorEl.setAttribute("data-state", newState);

            // Update aria-label for accessibility
            const labels = {
                [STATES.OK]: "Synced",
                [STATES.SYNCING]: "Currently syncing",
                [STATES.PUSH_PENDING]: "Local changes pending sync",
                [STATES.PULL_PENDING]: "Remote changes available",
                [STATES.UNREACHABLE]: "Cannot reach server",
                [STATES.ERROR]: "Sync error",
            };
            this.indicatorEl.setAttribute(
                "aria-label",
                labels[newState] || "Sync status"
            );
        }
    }

    startWatching() {
        this.observeLiveSyncDOM();

        this.pollInterval = this.registerInterval(
            window.setInterval(() => this.inferState(), 2000)
        );

        // Initial read after a short delay to let LiveSync populate
        setTimeout(() => this.inferState(), 1000);
    }

    observeLiveSyncDOM() {
        const targets = [
            document.querySelector(".status-bar"),
            ...document.querySelectorAll(".livesync-status"),
        ].filter(Boolean);

        if (targets.length === 0) {
            setTimeout(() => this.observeLiveSyncDOM(), 3000);
            return;
        }

        this.observer = new MutationObserver(() => {
            this.inferState();
        });

        for (const target of targets) {
            this.observer.observe(target, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ["class", "style", "hidden"],
            });
        }
    }

    getVal(container, selector) {
        if (!container) return 0;
        const el = container.querySelector(selector);
        if (!el) return 0;
        return parseInt(el.textContent, 10) || 0;
    }

    isActive(container, selector) {
        if (!container) return false;
        const el = container.querySelector(selector);
        return el && !el.classList.contains("livesync-stat-inactive");
    }

    inferState() {
        const statusBar = document.querySelector(
            ".status-bar-item.plugin-obsidian-livesync"
        );
        const overlay = document.querySelector(".livesync-status");

        const barText = statusBar
            ? statusBar.textContent.toLowerCase()
            : "";
        const overlayText = overlay
            ? overlay.textContent.toLowerCase()
            : "";
        const allText = barText + " " + overlayText;

        const logMsg = document.querySelector(
            ".livesync-status-logmessage"
        );
        const logText = logMsg
            ? logMsg.textContent.toLowerCase()
            : "";

        const msgArea = document.querySelector(
            ".livesync-status-messagearea"
        );
        const msgText = msgArea ? msgArea.textContent.trim() : "";
        const msgHasContent =
            msgArea &&
            msgText.length > 0 &&
            window.getComputedStyle(msgArea).display !== "none";

        // ── Read numeric values ──
        const sentVal = this.getVal(
            statusBar,
            ".livesync-stat-sent .livesync-stat-value"
        );
        const arrivedVal = this.getVal(
            statusBar,
            ".livesync-stat-arrived .livesync-stat-value"
        );
        const pushRemainVal = this.getVal(
            statusBar,
            ".livesync-stat-push-remaining .livesync-stat-value"
        );
        const pullRemainVal = this.getVal(
            statusBar,
            ".livesync-stat-pull-remaining .livesync-stat-value"
        );

        // Check if push/pull remaining are active (visible)
        const pushActive = this.isActive(
            statusBar,
            ".livesync-stat-push-remaining"
        );
        const pullActive = this.isActive(
            statusBar,
            ".livesync-stat-pull-remaining"
        );

        // Detect value changes = active syncing
        const sentChanged = sentVal !== this.lastSentVal;
        const arrivedChanged = arrivedVal !== this.lastArrivedVal;
        this.lastSentVal = sentVal;
        this.lastArrivedVal = arrivedVal;

        // ── ERROR ──
        if (msgHasContent) {
            this.setState(STATES.ERROR);
            return;
        }
        if (
            allText.includes("error") ||
            allText.includes("failed") ||
            allText.includes("conflict") ||
            logText.includes("error") ||
            logText.includes("failed")
        ) {
            this.setState(STATES.ERROR);
            return;
        }

        // ── UNREACHABLE ──
        if (
            allText.includes("offline") ||
            allText.includes("unreachable") ||
            allText.includes("disconnected") ||
            allText.includes("timed out") ||
            allText.includes("timeout") ||
            logText.includes("offline") ||
            logText.includes("timed out")
        ) {
            this.setState(STATES.UNREACHABLE);
            return;
        }

        // ── CURRENTLY SYNCING ──
        // Values are changing, or log shows active sync activity
        if (
            sentChanged ||
            arrivedChanged ||
            logText.includes("replicating") ||
            logText.includes("sending") ||
            logText.includes("uploading") ||
            logText.includes("downloading") ||
            allText.includes("synchronizing")
        ) {
            this.lastSuccessfulSync = Date.now();
            this.hasEverSynced = true;
            this.setState(STATES.SYNCING);
            return;
        }

        // ── PUSH PENDING (local changes waiting) ──
        if (pushActive && pushRemainVal > 0) {
            this.setState(STATES.PUSH_PENDING);
            return;
        }
        if (
            allText.includes("pending") ||
            allText.includes("queue") ||
            allText.includes("waiting")
        ) {
            this.setState(STATES.PUSH_PENDING);
            return;
        }

        // ── PULL PENDING (remote changes available) ──
        if (pullActive && pullRemainVal > 0) {
            this.setState(STATES.PULL_PENDING);
            return;
        }

        // ── OK / SYNCING determination ──
        // If we see sync-related log text, we're probably still syncing
        if (
            logText.includes("sync") ||
            logText.includes("replicat") ||
            logText.includes("check")
        ) {
            this.lastSuccessfulSync = Date.now();
            this.hasEverSynced = true;

            // If very recent, still show as syncing
            if (Date.now() - this.lastSuccessfulSync < 3000) {
                this.setState(STATES.SYNCING);
                return;
            }
        }

        // If sent/arrived have values, sync has happened
        if (sentVal > 0 || arrivedVal > 0) {
            this.lastSuccessfulSync = Date.now();
            this.hasEverSynced = true;
        }

        // If we've synced recently, we're OK
        if (
            this.hasEverSynced &&
            Date.now() - this.lastSuccessfulSync < OK_WINDOW_MS
        ) {
            this.setState(STATES.OK);
            return;
        }

        // If we've synced before and nothing is wrong, we're OK
        if (this.hasEverSynced) {
            this.setState(STATES.OK);
            return;
        }

        // Never synced — show as syncing (initial startup)
        this.setState(STATES.SYNCING);
    }
}

module.exports = LiveSyncIndicatorPlugin;