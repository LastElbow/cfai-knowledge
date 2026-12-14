(function () {
  if (window.__cfaiWidgetLoaded) return;
  window.__cfaiWidgetLoaded = true;

  var scriptEl =
    document.currentScript ||
    document.querySelector('script[src*="widget.js"]');

  var apiBase =
    (scriptEl && scriptEl.getAttribute("data-api-base")) ||
    window.location.origin;
  apiBase = apiBase.replace(/\/+$/, "");

  // Ensure widget styles load even when embedded on an external website
  if (!document.querySelector('link[data-cfai-styles="true"]')) {
    var link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = apiBase + "/styles.css";
    link.setAttribute("data-cfai-styles", "true");
    document.head.appendChild(link);
  }

  function getSessionId() {
    var key = "cfai_session_id";
    var existing = sessionStorage.getItem(key);
    if (existing) return existing;

    var id =
      window.crypto && typeof window.crypto.randomUUID === "function"
        ? window.crypto.randomUUID()
        : "sess-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
    sessionStorage.setItem(key, id);
    return id;
  }

  var state = {
    sessionId: getSessionId(),
    companyName: "Real Estate Assistant",
    turnstileEnabled: false,
    turnstileSiteKey: "",
    turnstileWidgetId: null,
    turnstileToken: "",
    isSending: false,
    isOpen: false,
  };

  // Build widget DOM
  var root = document.createElement("div");
  root.className = "cfai-root";
  root.innerHTML = [
    '<div class="cfai-window" id="cfai-window" role="dialog" aria-label="Property Chat Assistant">',
    '  <div class="cfai-header">',
    "    <div>",
    '      <h3 class="cfai-header-title" id="cfai-title">Property Assistant</h3>',
    '      <p class="cfai-header-sub">Ask about house models, TCP & financing</p>',
    "    </div>",
    '    <button type="button" class="cfai-close" id="cfai-close" aria-label="Close chat">&times;</button>',
    "  </div>",
    '  <div class="cfai-messages" id="cfai-messages"></div>',
    '  <div class="cfai-turnstile-wrap" id="cfai-turnstile-wrap" style="display:none"><div id="cfai-turnstile"></div></div>',
    '  <form class="cfai-form" id="cfai-form">',
    '    <input class="cfai-input" id="cfai-input" type="text" maxlength="1000" placeholder="Type your question..." autocomplete="off" required />',
    '    <button class="cfai-send" id="cfai-send" type="submit">Send</button>',
    "  </form>",
    "</div>",
    '<button type="button" class="cfai-launcher" id="cfai-launcher" aria-label="Open property chat">Chat with Us</button>',
  ].join("\n");

  document.body.appendChild(root);

  var windowEl = document.getElementById("cfai-window");
  var launcherEl = document.getElementById("cfai-launcher");
  var closeEl = document.getElementById("cfai-close");
  var titleEl = document.getElementById("cfai-title");
  var messagesEl = document.getElementById("cfai-messages");
  var formEl = document.getElementById("cfai-form");
  var inputEl = document.getElementById("cfai-input");
  var sendEl = document.getElementById("cfai-send");
  var turnstileWrap = document.getElementById("cfai-turnstile-wrap");
  var turnstileContainer = document.getElementById("cfai-turnstile");

  function appendMessage(text, type) {
    var msg = document.createElement("div");
    msg.className = "cfai-msg cfai-msg-" + type;
    msg.textContent = text;
    messagesEl.appendChild(msg);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    return msg;
  }

  function clearOptionButtons() {
    var existing = messagesEl.querySelectorAll(".cfai-quick-menu, .cfai-quick-replies");
    for (var i = 0; i < existing.length; i++) {
      existing[i].remove();
    }
  }

  function renderWelcomeMenu() {
    var options = [
      "Available house models?",
      "Total Contract Price & financing terms?",
      "Subdivision location & amenities?",
      "How to book a site tripping?",
    ];

    var menu = document.createElement("div");
    menu.className = "cfai-quick-menu";
    options.forEach(function (label) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cfai-menu-btn";
      btn.textContent = label;
      btn.addEventListener("click", function () {
        sendMessage(label);
      });
      menu.appendChild(btn);
    });

    messagesEl.appendChild(menu);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderQuickReplies(options) {
    if (!Array.isArray(options) || options.length === 0) return;

    var wrap = document.createElement("div");
    wrap.className = "cfai-quick-replies";
    options.forEach(function (label) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cfai-reply-pill";
      btn.textContent = label;
      btn.addEventListener("click", function () {
        sendMessage(label);
      });
      wrap.appendChild(btn);
    });

    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  appendMessage(
    "Magandang araw! Ask me about our house models, lot & floor areas, sample computations, or how to schedule a site tripping.",
    "bot"
  );
  renderWelcomeMenu();

  function loadTurnstileScript() {
    if (window.turnstile) return Promise.resolve();

    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[data-cfai-turnstile="true"]');
      if (existing) {
        existing.addEventListener("load", resolve);
        existing.addEventListener("error", reject);
        return;
      }

      var s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.defer = true;
      s.setAttribute("data-cfai-turnstile", "true");
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  function renderTurnstileIfReady() {
    if (!state.turnstileEnabled || !state.turnstileSiteKey || state.turnstileWidgetId !== null) return;
    if (!window.turnstile || !turnstileContainer) return;

    state.turnstileWidgetId = window.turnstile.render(turnstileContainer, {
      sitekey: state.turnstileSiteKey,
      theme: "light",
      callback: function (token) {
        state.turnstileToken = token;
      },
      "expired-callback": function () {
        state.turnstileToken = "";
      },
      "error-callback": function () {
        state.turnstileToken = "";
      },
    });
  }

  function initConfig() {
    fetch(apiBase + "/api/config")
      .then(function (res) {
        return res.json();
      })
      .then(function (cfg) {
        if (cfg.companyName) {
          state.companyName = cfg.companyName;
          titleEl.textContent = cfg.companyName;
        }
        state.turnstileEnabled = Boolean(cfg.turnstileEnabled);
        if (state.turnstileEnabled && cfg.turnstileSiteKey) {
          state.turnstileSiteKey = cfg.turnstileSiteKey;
          if (turnstileWrap) {
            turnstileWrap.style.display = "flex";
          }
          return loadTurnstileScript().then(function () {
            if (state.isOpen) {
              renderTurnstileIfReady();
            }
          });
        }
      })
      .catch(function (err) {
        console.error("Failed to load chat config:", err);
      });
  }

  function openWidget() {
    state.isOpen = true;
    windowEl.classList.add("cfai-open");
    renderTurnstileIfReady();
    inputEl.focus();
  }

  function closeWidget() {
    state.isOpen = false;
    windowEl.classList.remove("cfai-open");
  }

  // Expose helper so host page buttons (e.g., hero CTA) can open the chat
  window.CFAIWidget = {
    open: openWidget,
    close: closeWidget,
  };

  launcherEl.addEventListener("click", function () {
    if (state.isOpen) {
      closeWidget();
    } else {
      openWidget();
    }
  });

  closeEl.addEventListener("click", closeWidget);

  function sendMessage(rawText) {
    if (state.isSending) return;

    var text = (rawText || "").trim();
    if (!text) return;

    if (state.turnstileEnabled && !state.turnstileToken) {
      appendMessage(
        "Please wait for the human verification check to complete before sending.",
        "error"
      );
      return;
    }

    clearOptionButtons();
    state.isSending = true;
    sendEl.disabled = true;
    inputEl.value = "";
    appendMessage(text, "user");
    var typingEl = appendMessage("Typing...", "bot");

    fetch(apiBase + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: state.sessionId,
        message: text,
        turnstileToken: state.turnstileToken,
      }),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, data: data };
        });
      })
      .then(function (result) {
        typingEl.remove();
        if (!result.ok) {
          appendMessage(
            (result.data && result.data.error) || "Unable to send message.",
            "error"
          );
        } else {
          appendMessage(result.data.reply, "bot");
          renderQuickReplies(result.data.quickReplies);
        }
      })
      .catch(function () {
        typingEl.remove();
        appendMessage("Network error. Please try again.", "error");
      })
      .finally(function () {
        state.isSending = false;
        sendEl.disabled = false;
        state.turnstileToken = "";
        if (state.turnstileEnabled && window.turnstile && state.turnstileWidgetId !== null) {
          window.turnstile.reset(state.turnstileWidgetId);
        }
      });
  }

  formEl.addEventListener("submit", function (event) {
    event.preventDefault();
    sendMessage(inputEl.value);
  });

  initConfig();
})();
