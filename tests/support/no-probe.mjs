// An office that is running on this machine looks at every port a worker's processes listen on, to
// list it under 🌐 Services: one `GET /` as "agent-office" (probe() in src/server/services.ts). When
// the tests are run by a worker in that office, the stand-in servers they start get that request
// too, in the middle of whatever the test is counting, and one test or another failed for it now and
// then. Nothing the tests start should hear it: it's answered here, before any test's own handler.
//
// npm test loads it as #tests/no-probe (package.json "imports"), like #tests/css.
import http from 'node:http';
import './state-home.mjs';

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event === 'request' && req.method === 'GET' && req.url === '/' && req.headers['user-agent'] === 'agent-office' && req.headers.accept === 'text/html,*/*') {
    res.writeHead(404, { connection: 'close' }).end();
    return true;
  }
  return emit.apply(this, arguments);
};
