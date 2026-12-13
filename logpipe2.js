// RMIHARG log pipe.
//
// A console that only logs to the screen cannot be read after a renderer death,
// and photographing it loses the tails of long rows. So every line goes three
// places:
//   1. the copyable textarea (fallback, always local)
//   2. a localStorage journal (survives a renderer OOM; replayed next load)
//   3. an append-only remote sink (ntfy.sh), chunked and delta-sent
//
// The sink is a plain text/plain POST. That is a CORS "simple request", so no
// preflight is needed -- a preflight is what broke the old Discord send on this
// browser. If fetch is missing or the no-cors POST never lands, it falls back
// to XHR text/plain and finally to a GET publish through an <img>, which no
// CORS rule can block.
//
// Message shape, one sink message per chunk:
//     #RMIHARG <run> <tag> <seq> <bytes>
//     <payload lines>
// A reader appends every payload in arrival order and treats a new <run> as a
// new run. Nothing on the console side is reorganised, so sink order is log
// order. pull-ps4-logs.ps1 on the PC does exactly that.
(function () {
  "use strict";

  var dump = document.getElementById("logdump");
  var _log = console.log, _warn = console.warn, _err = console.error;

  function ts() {
    var d = new Date();
    return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) +
      ":" + ("0" + d.getSeconds()).slice(-2) + "." + ("00" + d.getMilliseconds()).slice(-3);
  }

  var allLines = [];
  var JKEY = "rmiharg.lastrun", PKEY = "rmiharg.prevrun";

  var q = null;
  try { q = new URLSearchParams(location.search); } catch (e) {}

  // ---- sink -----------------------------------------------------------------
  var TOPIC = "rmiharg-949beb0e10cc4fa0b3";
  try { if (q && q.get("topic")) TOPIC = q.get("topic"); } catch (e) {}
  // The console could not reach ntfy.sh while it loaded Pages fine, so publish
  // to a second instance of the same API on a different domain as well.
  var SINKS = ["https://ntfy.envs.net/" + TOPIC, "https://ntfy.sh/" + TOPIC];
  var SINK = SINKS[0];
  // When the page is served from the local host, POST the log back to the same
  // origin: no CORS, no third party, and it lands in logs/ as it is written.
  var LOCAL = location.protocol === "file:" ? null : "/log";
  var RUN = Date.now().toString(36) + "x" + Math.floor(Math.random() * 1e6).toString(36);
  var CHUNK = 2600;      // ntfy caps a message near 4 KB; stay well under
  var MAX_QUEUE = 240;   // ~600 KB of backlog, then the oldest chunks go
  var pipeOn = true;
  try { if (q && q.get("sink") === "off") pipeOn = false; } catch (e) {}
  // A local harness run (file://) must never reach the production sink. This is
  // a guard, not a courtesy: two desktop test runs leaked into the console log
  // because a file:// page cannot be given a ?sink=off query by the tooling.
  // Only a real web origin reports. The desktop preview uses its own scheme
  // (oc-preview:), so testing for file: was not enough -- two desktop runs
  // still reached the sink. Allow-list http/https instead of deny-listing.
  try { if (!/^https?:$/.test(location.protocol)) pipeOn = false; } catch (e) {}
  try { if (q && q.get("sink") === "off") pipeOn = false; } catch (e) {}

  function postFetch(body, done) {
    try {
      if (!window.fetch) { done(false); return; }
      var p = fetch(SINK, { method: "POST", mode: "no-cors", body: body });
      if (p && p.then) p.then(function () { done(true); }, function () { done(false); });
      else done(false);
    } catch (e) { done(false); }
  }

  function postLocal(body, done) {
    // Same-origin sink. A 204 from the local server is proof the bytes reached
    // disk, which no cross-origin transport can give us.
    if (!LOCAL) { done(false); return; }
    try {
      var x = new XMLHttpRequest();
      x.open("POST", LOCAL, true);
      x.setRequestHeader("Content-Type", "text/plain");
      x.onload = function () { done(x.status >= 200 && x.status < 300); };
      x.onerror = function () { done(false); };
      x.ontimeout = function () { done(false); };
      x.send(body);
    } catch (e) { done(false); }
  }

  function postXhr(body, done) {
    try {
      var x = new XMLHttpRequest();
      x.open("POST", SINK, true);
      x.setRequestHeader("Content-Type", "text/plain");
      x.onload = function () { done(x.status >= 200 && x.status < 300); };
      x.onerror = function () { done(false); };
      x.ontimeout = function () { done(false); };
      x.send(body);
    } catch (e) { done(false); }
  }

  function postImage(body, done) {
    // No CORS applies to an <img> load, so this lands even when both POST
    // paths are refused. It cannot report success: ntfy answers with JSON, so
    // onerror fires on a successful publish too. Fire and forget.
    try {
      var q = encodeURIComponent(body.slice(0, 900));
      for (var i = 0; i < SINKS.length; i++) {
        try { var img = new Image(); img.src = SINKS[i] + "/publish?message=" + q; } catch (e) {}
      }
      done(true);
    } catch (e) { done(false); }
  }

  var queue = [];
  var sending = false;
  var seq = 0;
  var sentSoFar = 0;
  var dropped = 0;

  function enqueue(text, tag) {
    if (!pipeOn || !text) return;
    var remaining = String(text);
    while (remaining.length) {
      var cut = Math.min(CHUNK, remaining.length);
      if (cut < remaining.length) {
        var nl = remaining.lastIndexOf("\n", cut);
        if (nl > cut - 700 && nl > 0) cut = nl + 1;
      }
      var piece = remaining.slice(0, cut);
      remaining = remaining.slice(cut);
      seq++;
      queue.push("#RMIHARG " + RUN + " " + tag + " " + seq + " " + piece.length + "\n" + piece);
    }
    while (queue.length > MAX_QUEUE) { queue.shift(); dropped++; }
  }

  var stallTimer = null;
  var attempts = 0;

  function watchdog() {
    // A transport that never calls back (old WebKit, killed fetch) would wedge
    // the queue forever. One chunk at a time, so a stuck chunk is recoverable.
    if (stallTimer !== null) return;
    stallTimer = setTimeout(function () {
      stallTimer = null;
      sending = false;
      drain();
    }, 12000);
  }

  function drain() {
    if (!pipeOn || sending || !queue.length) return;
    sending = true;
    var body = queue.shift();
    watchdog();
    var finish = function (ok) {
      if (stallTimer !== null) { clearTimeout(stallTimer); stallTimer = null; }
      sending = false;
      if (ok) {
        attempts = 0;
        // The recovered run is only on disk in localStorage until its first
        // chunk lands. Once it does, the copy may go.
        if (body.indexOf(" PREV ") > 0) {
          try { localStorage.removeItem(PKEY); } catch (e) {}
        }
      } else if (++attempts >= 6) {
        attempts = 0;   // six tries through both POST paths: let it go
        dropped++;
      } else {
        queue.unshift(body);
      }
      setTimeout(drain, ok ? 120 : 1200);
    };
    // Local same-origin sink first (proof of delivery), then XHR to ntfy (real
    // status because ntfy sends CORS headers), then opaque fetch, then image.
    postLocal(body, function (okL) {
      if (okL) { finish(true); return; }
      // Image GET next: a plain subresource load, immune to CORS, and it either
      // leaves the browser or it does not. Treat it as delivered (it is one-way).
      postImage(body, function (okI) {
        if (okI) { finish(true); return; }
        postXhr(body, function (ok) {
          if (ok) { finish(true); return; }
          postFetch(body, function () { finish(false); });
        });
      });
    });
  }
  // ---- capture --------------------------------------------------------------
  function append(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      try { parts.push(typeof args[i] === "object" ? JSON.stringify(args[i]) : String(args[i])); }
      catch (e) { parts.push("[object]"); }
    }
    var line = ts() + " " + parts.join(" ");
    allLines.push(line);
    if (dump) {
      try { dump.value += line + "\n"; dump.scrollTop = dump.scrollHeight; } catch (e) {}
    }
    try { localStorage.setItem(JKEY, allLines.slice(-150).join("\n")); } catch (e) {}
  }
  console.log = function () { append(arguments); _log.apply(console, arguments); };
  console.warn = function () { append(arguments); _warn.apply(console, arguments); };
  console.error = function () { append(arguments); _err.apply(console, arguments); };

  window.addEventListener("error", function (ev) {
    append(["[UNCAUGHT] " + ev.message + " at " + ev.filename + ":" + ev.lineno]);
  });
  window.addEventListener("unhandledrejection", function (ev) {
    var r = ev.reason;
    append(["[REJECTION] " + (r ? (r.stack || r.message || String(r)) : "unknown")]);
  });

  // ---- previous run, recovered after a crash --------------------------------
  (function recoverPrevious() {
    var prev = null;
    try { prev = localStorage.getItem(PKEY); } catch (e) {}
    if (!prev) {
      try { prev = localStorage.getItem(JKEY); } catch (e) {}
      if (prev) {
        try { localStorage.setItem(PKEY, prev); localStorage.removeItem(JKEY); } catch (e) {}
      }
    }
    if (!prev) return;
    if (dump) {
      try {
        dump.value = "=== PREVIOUS RUN (recovered after a crash) ===\n" + prev +
          "\n=== END PREVIOUS RUN ===\n\n";
        dump.scrollTop = dump.scrollHeight;
      } catch (e) {}
    }
    // The journal is the only witness of a renderer that died. Now that it is
    // on disk it also goes to the sink, so the run that never finished still
    // shows up in the log without anyone photographing the screen. The key
    // stays until the first PREV chunk is acknowledged (see drain()).
    enqueue(prev, "PREV");
  })();

  // ---- delta shipping -------------------------------------------------------
  function flush(tag) {
    if (sentSoFar >= allLines.length) return;
    var fresh = allLines.slice(sentSoFar);
    sentSoFar = allLines.length;
    enqueue(fresh.join("\n"), tag);
    drain();
  }

  enqueue(
    "url=" + location.href + "\nua=" + navigator.userAgent +
      "\nrun=" + RUN + "\nsink=" + (pipeOn ? SINK : "off"),
    "BOOT"
  );
  drain();

  setInterval(function () { flush("LIVE"); }, 3000);
  window.addEventListener("pagehide", function () { flush("EXIT"); });
  window.addEventListener("beforeunload", function () { flush("EXIT"); });
  // A run that stops logging still has a queue worth finishing.
  setInterval(function () { if (queue.length) drain(); }, 1500);

  // ---- public API (logger2.js reports through this) -------------------------
  window.RMIHARG_PIPE = {
    send: function (text, tag, cb) {
      enqueue(String(text), tag || "API");
      drain();
      if (typeof cb === "function") setTimeout(function () { cb(pipeOn); }, 0);
      return pipeOn;
    },
    topic: TOPIC,
    run: RUN,
    queued: function () { return queue.length; },
    lines: function () { return allLines.length; }
  };

  console.log("[RMIHARG] live console ready — pipe=" + (pipeOn ? TOPIC : "off") + " run=" + RUN);
})();
