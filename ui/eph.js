/* eph.js: injected into every dashboard page (the page runs in a sandboxed iframe with origin "null").
   The hub UI sends state over postMessage; a page is a function of state, so the same code renders the
   live view, a closed dashboard, and any moment picked on the timeline.

     eph.onState((state, info) => render(state))   // info = {seq, at, replay}
     eph.onEvent(ev => ...)                         // ev = {at, level, text}
     eph.onMeta(dash => ...)                        // title, status, goals ...
     eph.fmt.bytes(n) / eph.fmt.dur(s) / eph.fmt.ago(ms) / eph.esc(str)
*/
(function () {
  var S = [], E = [], M = [], last = null, lastMeta = null, events = [];
  function on(list, fn, replay) { list.push(fn); if (replay !== undefined && replay !== null) try { fn.apply(null, replay); } catch (e) { console.error(e); } }
  window.eph = {
    onState: function (fn) { on(S, fn, last); },
    onEvent: function (fn) { E.push(fn); events.forEach(function (e) { try { fn(e); } catch (x) { console.error(x); } }); },
    onMeta: function (fn) { on(M, fn, lastMeta); },
    get state() { return last ? last[0] : null; },
    esc: function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); },
    fmt: {
      bytes: function (n) { if (n == null || isNaN(n)) return "–"; var u = ["B", "KB", "MB", "GB", "TB"], i = 0; while (Math.abs(n) >= 1000 && i < u.length - 1) { n /= 1000; i++; } return (i ? n.toFixed(n < 10 ? 2 : 1) : n) + " " + u[i]; },
      dur: function (s) { if (s == null || isNaN(s) || s < 0) return "–"; s = Math.round(s); if (s < 90) return s + "s"; if (s < 5400) return Math.round(s / 60) + "m"; if (s < 172800) return Math.floor(s / 3600) + "h " + Math.round((s % 3600) / 60) + "m"; return Math.round(s / 86400) + "d"; },
      ago: function (ms) { return window.eph.fmt.dur((Date.now() - ms) / 1000) + " ago"; },
      num: function (n, d) { return n == null || isNaN(n) ? "–" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d == null ? 2 : d }); },
      pct: function (x) { return x == null || isNaN(x) ? "–" : (x * 100).toFixed(1) + "%"; }
    }
  };
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data || {};
    if (m.type === "state") {
      last = [m.state, { seq: m.seq, at: m.at, replay: !!m.replay }];
      S.forEach(function (fn) { try { fn.apply(null, last); } catch (x) { console.error(x); } });
    } else if (m.type === "events") {
      events = m.events || [];
      E.forEach(function (fn) { events.forEach(function (ev) { try { fn(ev, true); } catch (x) { console.error(x); } }); });
    } else if (m.type === "event") {
      events.push(m.event);
      E.forEach(function (fn) { try { fn(m.event); } catch (x) { console.error(x); } });
    } else if (m.type === "meta") {
      lastMeta = [m.dash];
      M.forEach(function (fn) { try { fn(m.dash); } catch (x) { console.error(x); } });
    }
  });
  function ready() { window.parent.postMessage({ type: "eph-ready" }, "*"); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready); else ready();
})();
