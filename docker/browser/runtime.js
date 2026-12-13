// Fork-owned startup/reconnect UI and mobile viewport adapter. No app bundle patch.
(() => {
  const root = document.documentElement;
  const mobile = matchMedia("(max-width: 768px)");
  function fitViewport() {
    if (!mobile.matches) {
      root.style.removeProperty("--codex-web-viewport-height");
      return;
    }
    const viewport = window.visualViewport;
    // Pinch zoom should still magnify the page, not reflow the application.
    if (viewport && viewport.scale !== 1) return;
    root.style.setProperty(
      "--codex-web-viewport-height",
      `${viewport?.height || innerHeight}px`,
    );
  }
  fitViewport();
  window.addEventListener("resize", fitViewport);
  window.visualViewport?.addEventListener("resize", fitViewport);
  mobile.addEventListener("change", fitViewport);

  const panel = document.createElement("section");
  panel.id = "codex-web-status";
  panel.hidden = true;
  const title = document.createElement("div");
  title.setAttribute("role", "status");
  title.setAttribute("aria-live", "polite");
  const countdown = document.createElement("div");
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const list = document.createElement("ul");
  details.append(summary, list);
  // Use native form navigation so popup blockers see a direct user gesture.
  // The backend redirects only while Desktop has a pending OAuth challenge.
  const login = document.createElement("form");
  login.hidden = true;
  login.method = "post";
  login.enctype = "text/plain";
  login.target = "_blank";
  login.rel = "noopener";
  login.action = new URL("__backend/startup-login", document.baseURI).href;
  const signIn = document.createElement("button");
  signIn.type = "submit";
  login.append(signIn);
  panel.append(title, countdown, login, details);
  document.body.append(panel);

  let state;
  let receivedAt = 0;
  let serverTime = 0;
  let disconnected = false;
  let readySince = 0;
  let wasStarting = true;
  const messages = {
    de: {
      "backend-ready": "Web-Backend bereit",
      "startup-login": "Deine Organisation erfordert eine Anmeldung.",
      signIn: "Am Konfigurationsserver anmelden",
      connecting: "Verbindung zum App-Server wird hergestellt …",
      "retry-wait": "App-Server nicht erreichbar · wir warten weiter",
      connected: "App-Server verbunden",
      resuming: "Threads werden wiederhergestellt …",
      ready: "Bereit",
      degraded:
        "App-Server verbunden · ein Thread konnte nicht wiederhergestellt werden",
      failed: "Verbindung beendet · bitte Serverprotokoll prüfen",
      failureKinds: {
        "restricted-network": "Start gestoppt. Codex Web kann die vorgeschriebene Netzwerkrichtlinie nicht durchsetzen. Wende dich an deine IT-Administration.",
        "startup-policy": "Startkonfiguration konnte nicht geladen werden. Konfiguration prüfen und Web-Backend neu starten.",
        "retry-exhausted": "App-Server nach mehreren Versuchen nicht erreichbar",
        "relay-disconnected": "App-Server-Relay beendet · bitte Serverprotokoll prüfen",
      },
      backend:
        "Verbindung zum Web-Backend unterbrochen · wir verbinden erneut …",
      loading: "App-Server verbunden · Oberfläche wird geladen …",
      "rpc-waiting": "Chat-Anfrage wird bearbeitet …",
      "rpc-error": "Chat-Anfrage fehlgeschlagen · bitte erneut versuchen",
      rpcActions: {
        "thread/start": "Neuer Chat wird angelegt …",
        "thread/read": "Chatverlauf wird geladen …",
        "thread/resume": "Chat wird wiederhergestellt …",
        "turn/start": "Antwort wird gestartet …",
      },
      errorCode: (code) => `Fehlercode ${code}`,
      details: "Verbindungsstatus",
      next: (seconds) => `Nächster Versuch in ${seconds} s`,
      threads: (done, total) =>
        `${done} von ${total} Threads wiederhergestellt`,
    },
    en: {
      "backend-ready": "Web backend ready",
      "startup-login": "Your organization requires sign-in.",
      signIn: "Sign in to configuration server",
      connecting: "Connecting to app-server …",
      "retry-wait": "App-server unavailable · still waiting",
      connected: "App-server connected",
      resuming: "Restoring threads …",
      ready: "Ready",
      degraded: "App-server connected · a thread could not be restored",
      failed: "Connection stopped · please check the server log",
      failureKinds: {
        "restricted-network": "Startup stopped. Codex Web cannot enforce the required network policy. Contact your IT administrator.",
        "startup-policy": "Could not load startup policy. Check configuration and restart the Web backend.",
        "retry-exhausted": "App-server unavailable after repeated attempts",
        "relay-disconnected": "App-server relay stopped · please check the server log",
      },
      backend: "Web backend disconnected · reconnecting …",
      loading: "App-server connected · loading interface …",
      "rpc-waiting": "Chat request is still running …",
      "rpc-error": "Chat request failed · please try again",
      rpcActions: {
        "thread/start": "Creating chat …",
        "thread/read": "Loading chat history …",
        "thread/resume": "Restoring chat …",
        "turn/start": "Starting response …",
      },
      errorCode: (code) => `Error code ${code}`,
      details: "Connection status",
      next: (seconds) => `Next attempt in ${seconds} s`,
      threads: (done, total) => `${done} of ${total} threads restored`,
    },
  };
  function render() {
    if (!state?.enabled) {
      panel.hidden = true;
      return;
    }
    const language = navigator.language || root.lang;
    const text =
      messages[language?.toLowerCase().startsWith("de") ? "de" : "en"];
    login.hidden = disconnected || state.phase !== "startup-login";
    if (signIn.textContent !== text.signIn) signIn.textContent = text.signIn;
    const starting = Boolean(document.querySelector(".startup-loader"));
    panel.dataset.starting = String(starting);
    if (wasStarting !== starting) details.open = starting;
    wasStarting = starting;
    const ready = state.phase === "ready" && !disconnected && !starting;
    if (!ready) readySince = 0;
    else if (!readySince) readySince = performance.now();
    panel.hidden = ready && performance.now() - readySince > 2000;
    const heading = disconnected
      ? text.backend
      : state.phase === "ready" && starting
        ? text.loading
        : state.phase === "failed" && text.failureKinds[state.failureKind]
          ? text.failureKinds[state.failureKind]
        : state.phase === "rpc-waiting"
          ? text.rpcActions[state.rpcMethod] || text["rpc-waiting"]
        : text[state.phase];
    if (title.textContent !== heading) title.textContent = heading;
    const remaining = Math.max(
      0,
      Math.ceil(
        (state.retryAt - (serverTime + performance.now() - receivedAt)) / 1000,
      ),
    );
    countdown.textContent =
      !disconnected && state.phase === "retry-wait"
        ? text.next(remaining)
        : state.phase === "resuming"
          ? text.threads(state.completed || 0, state.total || 0)
          : state.phase === "rpc-error" && Number.isSafeInteger(state.errorCode)
            ? text.errorCode(state.errorCode)
          : "";
    summary.textContent = text.details;
    const steps = [
      "backend-ready",
      ...(state.history || []).map((item) => item.phase),
    ];
    const labels = [...new Set(steps)]
      .map((phase) => text[phase])
      .filter(Boolean);
    if (list.textContent !== labels.join("")) {
      list.replaceChildren(
        ...labels.map((label) => {
          const item = document.createElement("li");
          item.textContent = label;
          return item;
        }),
      );
    }
  }
  details.open = true;
  let events;
  let timer;
  function connectStatus() {
    events = new EventSource(
      new URL("__backend/status/events", document.baseURI),
    );
    events.onmessage = (event) => {
      try {
        state = JSON.parse(event.data);
        serverTime = state.serverTime;
        receivedAt = performance.now();
        disconnected = false;
        render();
      } catch {
        /* A malformed status event must not affect the application. */
      }
    };
    events.onerror = () => {
      disconnected = true;
      render();
    };
    timer = setInterval(render, 250);
  }
  connectStatus();
  // The bundled Desktop pairing flow can stop at the MFA-info check or fail
  // when its Add device button tries to start pairing. Keep the official flow
  // available and offer the existing app-server RPC beside it.
  function attachRemotePairingAction() {
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
    );
    while (walker.nextNode()) {
      const value = walker.currentNode.textContent || "";
      const german =
        /Sicherheitsanforderungen konnten nicht gepr[üu]ft werden/i.test(value);
      const english = /couldn.t check security requirements/i.test(value);
      const germanEmptyState =
        /Ger[äa]t hinzuf[üu]gen, um diesen PC per Fernzugriff zu steuern|Steuere diesen PC [üu]ber dein Smartphone oder ein anderes Ger[äa]t/i.test(
          value,
        );
      const englishEmptyState =
        /add(?: a)? device to control this (?:PC|computer) remotely|control this (?:PC|computer) from your phone or other device/i.test(
          value,
        );
      if (!german && !english && !germanEmptyState && !englishEmptyState)
        continue;
      const anchor = walker.currentNode.parentElement;
      let placement = anchor;
      if (germanEmptyState || englishEmptyState) {
        let container = anchor;
        for (let depth = 0; depth < 4 && container; depth++) {
          const addButton = [...container.querySelectorAll("button")].find(
            (candidate) =>
              /^(Hinzuf[üu]gen|Add|Einrichten|Set up)$/i.test(
                candidate.textContent.trim(),
              ),
          );
          if (addButton) {
            placement = addButton;
            break;
          }
          container = container.parentElement;
        }
        if (placement === anchor) continue;
      }
      if (
        !placement ||
        placement.nextElementSibling?.classList.contains(
          "codex-web-remote-pairing",
        )
      )
        continue;
      const action = document.createElement("div");
      action.className = "codex-web-remote-pairing";
      const button = document.createElement("button");
      button.type = "button";
      const inGerman = german || germanEmptyState;
      button.textContent = inGerman
        ? "Kopplungscode erzeugen"
        : "Generate pairing code";
      const message = document.createElement("div");
      message.setAttribute("role", "status");
      message.setAttribute("aria-live", "polite");
      action.append(button, message);
      placement.insertAdjacentElement("afterend", action);
      button.addEventListener("click", async () => {
        button.disabled = true;
        message.textContent = inGerman
          ? "Code wird angefordert …"
          : "Requesting code …";
        try {
          const response = await fetch(
            new URL("__backend/remote-pairing", document.baseURI),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              body: "{}",
            },
          );
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const { code, expiresAt } = await response.json();
          if (typeof code !== "string" || !code) throw new Error("No code");
          message.replaceChildren();
          const label = document.createElement("span");
          label.textContent = inGerman
            ? "Code für ChatGPT Connect: "
            : "ChatGPT Connect code: ";
          const codeElement = document.createElement("strong");
          codeElement.textContent = code;
          message.append(label, codeElement);
          if (Number.isFinite(expiresAt)) {
            const expiry = document.createElement("div");
            expiry.textContent =
              (inGerman ? "Gültig bis " : "Expires ") +
              new Date(expiresAt * 1000).toLocaleTimeString();
            message.append(expiry);
          }
        } catch {
          message.textContent = inGerman
            ? "Kopplung fehlgeschlagen. Prüfe die Web- und App-Server-Protokolle."
            : "Pairing failed. Check the web and app-server logs.";
        } finally {
          button.disabled = false;
        }
      });
    }
  }
  const pairingObserver = new MutationObserver(attachRemotePairingAction);
  pairingObserver.observe(document.body, { childList: true, subtree: true });
  attachRemotePairingAction();
  window.addEventListener("pagehide", () => {
    clearInterval(timer);
    events.close();
    pairingObserver.disconnect();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) connectStatus();
  });
})();
