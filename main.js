"use strict";

const { Plugin } = require("obsidian");

const STATES = {
    OK: "ok",
    PENDING: "pending",
    STALE: "stale",
    UNREACHABLE: "unreachable",
    ERROR: "error",
};

const OK_WINDOW_MS = 10_000;

class LiveSyncIndicatorPlugin extends Plugin {
    state = STATES.STALE;
    indicatorEl = null;
    observer = null;
    pollInterval = null;
    lastSuccessfulSync = 0;
    hasEverSynced = false;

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
            // Mobile: fixed position, append to body
            document.body.appendChild(this.indicatorEl);
        } else {
            // Desktop: insert into the status bar as its own item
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
                // Fallback: just put it on body
                document.body.appendChild(this.indicatorEl);
            }
        }

        this.setState(STATES.STALE);
    }

    setState(newState) {
        if (this.state === newState) return;
        this.state = newState;
        document.body.setAttribute("data-sync-state", newState);
        if (this.indicatorEl) {
            this.indicatorEl.setAttribute("data-state", newState);
        }
    }

    startWatching() {
        this.observeLiveSyncDOM();

        this.pollInterval = this.registerInterval(
            window.setInterval(() => this.inferState(), 2000)
        );

        this.inferState();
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

    inferState() {
        const statusBar = document.querySelector(
            ".status-bar-item.plugin-obsidian-livesync"
        );
        const overlay = document.querySelector(".livesync-status");

        const barText = statusBar ? statusBar.textContent.toLowerCase() : "";
        const overlayText = overlay ? overlay.textContent.toLowerCase() : "";
        const allText = barText + " " + overlayText;

        const logMsg = document.querySelector(".livesync-status-logmessage");
        const logText = logMsg ? logMsg.textContent.toLowerCase() : "";

        const msgArea = document.querySelector(
            ".livesync-status-messagearea"
        );
        const msgText = msgArea ? msgArea.textContent.trim() : "";
        const msgHasContent =
            msgArea &&
            msgText.length > 0 &&
            window.getComputedStyle(msgArea).display !== "none";

        const sentEl = statusBar
            ? statusBar.querySelector(
                  ".livesync-stat-sent .livesync-stat-value"
              )
            : null;
        const arrivedEl = statusBar
            ? statusBar.querySelector(
                  ".livesync-stat-arrived .livesync-stat-value"
              )
            : null;
        const sentVal = sentEl
            ? parseInt(sentEl.textContent, 10) || 0
            : 0;
        const arrivedVal = arrivedEl
            ? parseInt(arrivedEl.textContent, 10) || 0
            : 0;

        // ERROR: message area has visible content
        if (msgHasContent) {
            this.setState(STATES.ERROR);
            return;
        }

        // ERROR: text contains error keywords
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

        // UNREACHABLE: connection keywords
        if (
            allText.includes("offline") ||
            allText.includes("unreachable") ||
            allText.includes("disconnected") ||
            allText.includes("timed out") ||
            allText.includes("timeout") ||
            logText.includes("offline") ||
            logText.includes("timed out") ||
            logText.includes("connect")
        ) {
            this.setState(STATES.UNREACHABLE);
            return;
        }

        // PENDING: unsent changes
        const pushRemaining = statusBar
            ? statusBar.querySelector(
                  ".livesync-stat-push-remaining:not(.livesync-stat-inactive)"
              )
            : null;

        if (pushRemaining) {
            const pushVal =
                parseInt(
                    pushRemaining.querySelector(".livesync-stat-value")
                        ?.textContent,
                    10
                ) || 0;
            if (pushVal > 0) {
                this.setState(STATES.PENDING);
                return;
            }
        }

        if (
            allText.includes("pending") ||
            allText.includes("queue") ||
            allText.includes("waiting")
        ) {
            this.setState(STATES.PENDING);
            return;
        }

        // OK: evidence of sync activity
        if (
            sentVal > 0 ||
            arrivedVal > 0 ||
            allText.includes("replicat") ||
            logText.includes("sync") ||
            logText.includes("replicat") ||
            logText.includes("check")
        ) {
            this.lastSuccessfulSync = Date.now();
            this.hasEverSynced = true;
            this.setState(STATES.OK);
            return;
        }

        // Still within OK window
        if (
            this.hasEverSynced &&
            Date.now() - this.lastSuccessfulSync < OK_WINDOW_MS
        ) {
            this.setState(STATES.OK);
            return;
        }

        // STALE: never synced
        if (!this.hasEverSynced) {
            this.setState(STATES.STALE);
            return;
        }

        // Synced before, LiveSync stays connected
        if (this.hasEverSynced) {
            this.setState(STATES.OK);
            return;
        }

        this.setState(STATES.STALE);
    }
}

module.exports = LiveSyncIndicatorPlugin;