// Crash reports from the browser. server/client_errors.py puts this first in every page it serves,
// only while SENTRY_BROWSER_DSN is set, and cleans what it receives before Sentry gets it.
(function () {
  var seen = {};
  // A failing XR frame throws again on every frame, so each error goes once and a page sends five at most.
  var left = 5;

  function report(error, handled, event) {
    try {
      var body = {
        type: String((error && error.name) || 'Error').slice(0, 60),
        message: String((error && error.message) || (event && event.message) || error).slice(0, 500),
        stack: String((error && error.stack) || '').slice(0, 8000),
        page: location.pathname.slice(0, 200),
        file: String((event && event.filename) || '').slice(0, 500),
        line: (event && event.lineno) || 0,
        column: (event && event.colno) || 0,
        handled: handled,
      };
      var key = body.type + body.message + body.stack;
      if (seen[key] || left < 1) return;
      seen[key] = true;
      left -= 1;
      fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        // SIT's Cloudflare Access turns a request without its cookie away. The server reads no cookie here.
        credentials: 'same-origin',
        keepalive: true,
      }).catch(function () {});
    } catch (e) { /* a failed report must not become a second error */ }
  }

  window.addEventListener('error', function (event) { report(event.error, false, event); });
  window.addEventListener('unhandledrejection', function (event) { report(event.reason, false); });
  // For code that catches an error and still wants it reported (React's ErrorBoundary, enterVR).
  window.__echoReportError = function (error) { report(error, true); };
})();
