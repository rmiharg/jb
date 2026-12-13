// logger.js — RMIHARG crash reporter
// captures console output + chain state, on failure:
//   1. Auto-sends to Discord webhook (no login, no interaction)
//   2. POSTs to /api/log (self-hosted via serve.py)
//   3. Shows status bar — tester does nothing, crash data just appears in your Discord
//
// CONFIG: set your Discord webhook URL below
var RMIHARG_WEBHOOK = "https://discord.com/api/webhooks/1581177823756943430/GDr0zYfMoqGYfTVlCTyV9kGS2oBQHZV0rz2MQDDMeIqRCmSxtJwhRwRvtFDQbh7TRiYx";
// ^^^ paste your Discord webhook URL between the quotes
// create one: Discord > Server Settings > Integrations > Webhooks > New Webhook > Copy URL

(function () {
  "use strict";
  var LOG = [];
  var MAX = 300;

  /* ---- capture console ---- */
  var _log = console.log, _warn = console.warn, _err = console.error;
  function ts() { return new Date().toISOString().slice(11, 23); }
  function cap(lvl, args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      try { parts.push(typeof args[i] === "object" ? JSON.stringify(args[i]) : String(args[i])); }
      catch (e) { parts.push("[object]"); }
    }
    var line = "[" + ts() + " " + lvl + "] " + parts.join(" ");
    LOG.push(line);
    if (LOG.length > MAX) LOG.shift();
  }
  console.log   = function () { cap("LOG",  arguments); _log.apply(console, arguments); };
  console.warn  = function () { cap("WARN", arguments); _warn.apply(console, arguments); };
  console.error = function () { cap("ERR",  arguments); _err.apply(console, arguments); };

  /* ---- capture uncaught errors ---- */
  window.addEventListener("error", function (e) {
    LOG.push("[" + ts() + " CRASH] " + (e.message || "unknown") + " @ " + (e.filename || "?") + ":" + (e.lineno || 0));
  });
  window.addEventListener("unhandledrejection", function (e) {
    LOG.push("[" + ts() + " REJECT] " + (e.reason ? (e.reason.message || e.reason) : "promise rejected"));
  });

  /* ---- detect failure ---- */
  var SHOWN = false;

  function isFailed() {
    var bc = (document.body.className || "");
    if (bc.indexOf("fail") >= 0) return true;
    var state = document.getElementById("state");
    if (state && (state.className || "").indexOf("bad") >= 0) return true;
    var act = document.getElementById("act");
    if (act && (act.className || "").indexOf("bad") >= 0) return true;
    return false;
  }

  function check() { if (isFailed() && !SHOWN) showReporter(); }

  function startWatching() {
    var targets = [document.body, document.getElementById("state"), document.getElementById("act")];
    for (var i = 0; i < targets.length; i++) {
      if (!targets[i]) continue;
      try {
        new MutationObserver(check).observe(targets[i], { attributes: true, attributeFilter: ["class"] });
      } catch (e) {}
    }
  }

  /* ---- collect report ---- */
  function collectInfo() {
    var fw = "unknown";
    try {
      var m = /PlayStation\s+4[\/ ](\d+)\.(\d+)/i.exec(navigator.userAgent);
      if (m) { var n = parseInt(m[2], 16).toString(16); fw = m[1] + "." + (n.length < 2 ? "0" + n : n); }
    } catch (e) {}

    return {
      page:  location.pathname.split("/").pop() || "index.html",
      url:   location.href,
      ua:    navigator.userAgent,
      fw:    fw,
      time:  new Date().toISOString(),
      state: (document.getElementById("state") || {}).textContent || "",
      act:   (document.getElementById("act")   || {}).textContent || "",
      log:   LOG.slice()
    };
  }

  /* ---- send to the log pipe (and Discord, best effort) ---- */
  //
  // The old path POSTed application/json straight to Discord. That is not a
  // CORS "simple request", so the browser had to send an OPTIONS preflight
  // first -- and on this WebKit that preflight is what failed, which printed
  // "Report failed to send" over a console that was actually fine. The report
  // now goes through window.RMIHARG_PIPE (text/plain, no preflight); Discord
  // is kept as a second attempt and its result no longer decides the banner.
  function sendReport(info, callback) {
    var body = "=== CRASH REPORT " + info.fw + " ===\n"
      + "page=" + info.page + "\nurl=" + info.url + "\nua=" + info.ua + "\n"
      + "act=" + info.act + "\nstate=" + info.state + "\n"
      + "log:\n" + info.log.join("\n");

    var pipe = (typeof window !== "undefined") ? window.RMIHARG_PIPE : null;
    if (pipe && typeof pipe.send === "function") {
      pipe.send(body, "CRASH", function (ok) { if (callback) callback(!!ok); });
      if (RMIHARG_WEBHOOK) sendToDiscord(info, function () {});
      return;
    }
    if (RMIHARG_WEBHOOK) { sendToDiscord(info, callback); return; }
    if (callback) callback(false);
  }
  function sendToDiscord(info, callback) {
    if (!RMIHARG_WEBHOOK) { if (callback) callback(false); return; }

    // build a compact log block (Discord max message is 2000 chars, so trim)
    var logText = info.log.slice(-40).join("\n");
    if (logText.length > 1400) logText = logText.slice(-1400);

    var msg = {
      username: "RMIHARG Crash Reporter",
      embeds: [{
        title: "Crash Report — " + info.fw,
        color: 0xff6b5e,
        fields: [
          { name: "Page",     value: "`" + info.page + "`", inline: true },
          { name: "Firmware", value: info.fw,                inline: true },
          { name: "Status",   value: info.act || "—",        inline: true },
          { name: "State",    value: info.state || "—",      inline: true },
          { name: "Time",     value: info.time,              inline: false },
          { name: "UA",       value: "`" + info.ua.slice(0, 200) + "`", inline: false },
          { name: "Console (last 40 lines)", value: "```\n" + logText + "\n```", inline: false }
        ],
        footer: { text: "RMIHARG auto-report — no tester action needed" }
      }]
    };

    try {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", RMIHARG_WEBHOOK, true);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.onload = function () { if (callback) callback(xhr.status >= 200 && xhr.status < 300); };
      xhr.onerror = function () { if (callback) callback(false); };
      xhr.send(JSON.stringify(msg));
    } catch (e) { if (callback) callback(false); }
  }

  /* ---- show reporter UI ---- */
  function showReporter() {
    SHOWN = true;
    var info = collectInfo();

    // 1. try POST to self-hosted server
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/log", true);
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.send(JSON.stringify(info));
    } catch (e) {}

    // 2. auto-send to Discord — tester does nothing
    var statusText = RMIHARG_WEBHOOK ? "Sending crash report…" : "Jailbreak failed";

    var ov = document.createElement("div");
    ov.id = "crashreporter";
    ov.innerHTML = '<div id="cr_msg" style="color:#ff6b5e;font-size:15px;font-weight:800">' + statusText + '</div>';

    var s = ov.style;
    s.position = "fixed"; s.bottom = "0"; s.left = "0"; s.right = "0"; s.zIndex = "9999";
    s.background = "rgba(0,0,0,.96)"; s.padding = "18px 14px"; s.textAlign = "center";
    s.borderTop = "2px solid #ff6b5e"; s.fontFamily = "system-ui,sans-serif";
    s.backdropFilter = "blur(10px)"; s.webkitBackdropFilter = "blur(10px)";
    document.body.appendChild(ov);

    if (RMIHARG_WEBHOOK || (window.RMIHARG_PIPE && window.RMIHARG_PIPE.send)) {
      sendReport(info, function (ok) {
        var el = document.getElementById("cr_msg");
        if (el) {
          if (ok) {
            el.textContent = "Crash log uploaded — reboot & retry";
            el.style.color = "#58d68d";
          } else {
            el.textContent = "Upload failed — log still in the textarea";
          }
        }
      });
    }
  }

  /* ---- init ---- */
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startWatching);
  } else {
    startWatching();
  }

  /* ---- public API ---- */
  window.RMIHARG_LOG = {
    getLog:   function () { return LOG.slice(); },
    getInfo:  collectInfo,
    report:   showReporter,
    dump:     function () {
      var info = collectInfo();
      var r = "RMIHARG Crash Report\n====================\n\n";
      r += "Page: " + info.page + "\nFirmware: " + info.fw + "\nTime: " + info.time + "\n";
      r += "Status: " + info.act + "\nState: " + info.state + "\nUA: " + info.ua + "\n\n";
      r += "Console Log\n-----------\n" + info.log.join("\n") + "\n";
      return r;
    }
  };
})();
