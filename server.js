'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const auth = require('basic-auth');
const SonosSystem = require('sonos-discovery');
const logger = require('sonos-discovery/lib/helpers/logger');
const SonosHttpAPI = require('./lib/sonos-http-api.js');
const createMcpServer = require('./lib/mcp.js');
const serveStatic = require('serve-static');
const settings = require('./settings');

const serve = new serveStatic(settings.webroot);
const discovery = new SonosSystem(settings);
const api = new SonosHttpAPI(discovery, settings);
const mcpHandler = createMcpServer(api, discovery);

// Refuse to start with credentials that are missing or still hold an unresolved
// ${ENV_VAR} placeholder: either would make the password empty or guessable.
if (settings.auth) {
  const unusable = (value) => value === undefined || value === null || String(value) === '' || String(value).includes('${');
  if (unusable(settings.auth.username) || unusable(settings.auth.password)) {
    logger.error('settings.auth needs a username and password; check that their environment variables are set');
    process.exit(1);
  }
}

function isAuthorized(req) {
  if (!settings.auth) {
    return true;
  }
  const credentials = auth(req);
  if (!credentials) {
    return false;
  }
  // Evaluate both comparisons so a wrong username takes as long as a wrong password
  const nameOk = safeEqual(credentials.name, settings.auth.username);
  const passOk = safeEqual(credentials.pass, settings.auth.password);
  return nameOk && passOk;
}

function safeEqual(given, expected) {
  if (given === undefined || given === null || expected === undefined || expected === null) {
    return false;
  }
  // Hash both sides so timingSafeEqual gets equal-length buffers and the length is not leaked
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function denyAccess(res) {
  res.statusCode = 401;
  res.setHeader('WWW-Authenticate', 'Basic realm="Access Denied"');
  res.end('Access denied');
}

var requestHandler = function (req, res) {
  // MCP endpoint must be handled before serve-static consumes the request body
  if (req.url === '/mcp') {
    // MCP clients are not browsers, so no CORS by default. Set mcpCorsOrigin
    // (SONOS_MCP_CORS_ORIGIN) to allow one browser origin.
    if (settings.mcpCorsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', settings.mcpCorsOrigin);
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version');
    }
    // Preflights carry no credentials; answer them before the auth check
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (!isAuthorized(req)) {
      denyAccess(res);
      return;
    }
    mcpHandler(req, res);
    return;
  }

  req.addListener('end', function () {
    serve(req, res, function (err) {

      // If error, route it.
      // This bypasses authentication on static files!
      //if (!err) {
      //  return;
      //}

      if (!isAuthorized(req)) {
        denyAccess(res);
        return;
      }

      // Enable CORS requests
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.headers['access-control-request-headers']) {
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers']);
      }

      if (req.method === 'OPTIONS') {
        res.end();
        return;
      }

      if (req.method === 'GET') {
        api.requestHandler(req, res);
      }
    });
  }).resume();
};

let server;

if (settings.https) {
  var options = {};
  if (settings.https.pfx) {
    options.pfx = fs.readFileSync(settings.https.pfx);
    options.passphrase = settings.https.passphrase;
  } else if (settings.https.key && settings.https.cert) {
    options.key = fs.readFileSync(settings.https.key);
    options.cert = fs.readFileSync(settings.https.cert);
  } else {
    logger.error("Insufficient configuration for https");
    return;
  }

  const secureServer = https.createServer(options, requestHandler);
  secureServer.listen(settings.securePort, function () {
    logger.info('https server listening on port', settings.securePort);
  });
}

server = http.createServer(requestHandler);

process.on('unhandledRejection', (err) => {
  logger.error(err);
});

let host = settings.ip;
server.listen(settings.port, host, function () {
  logger.info('http server listening on', host, 'port', settings.port);
});

server.on('error', (err) => {
  if (err.code && err.code === 'EADDRINUSE') {
    logger.error(`Port ${settings.port} seems to be in use already. Make sure the sonos-http-api isn't 
    already running, or that no other server uses that port. You can specify an alternative http port 
    with property "port" in settings.json`);
  } else {
    logger.error(err);
  }

  process.exit(1);
});


