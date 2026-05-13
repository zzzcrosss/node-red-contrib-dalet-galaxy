"use strict";

const http     = require("http");
const https    = require("https");
const { XMLParser } = require("fast-xml-parser");

// ─── XML utilities ────────────────────────────────────────────────────────────

const SOAP_NS  = "http://www.w3.org/2003/05/soap-envelope";

function escXml(v) {
  return String(v)
    .replace(/&/g,  "&amp;")
    .replace(/</g,  "&lt;")
    .replace(/>/g,  "&gt;")
    .replace(/"/g,  "&quot;")
    .replace(/'/g,  "&apos;");
}

/** Recursively converts a JS value to inner XML elements. */
function toXml(value, tag) {
  if (value === null || value === undefined) {
    return `<${tag} xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/>`;
  }
  if (Array.isArray(value)) {
    return value.map(item => toXml(item, tag)).join("");
  }
  if (typeof value === "object") {
    const inner = Object.entries(value)
      .map(([k, v]) => Array.isArray(v)
        ? v.map(item => toXml(item, k)).join("")
        : toXml(v, k))
      .join("");
    return tag ? `<${tag}>${inner}</${tag}>` : inner;
  }
  return `<${tag}>${escXml(value)}</${tag}>`;
}

const SOAP11_NS = "http://schemas.xmlsoap.org/soap/envelope/";

/**
 * Builds a SOAP envelope.
 * @param {boolean} v12  true = SOAP 1.2 (default), false = SOAP 1.1
 * Namespace pattern: http://{serviceName.toLowerCase()}.services.dalet.com
 */
function buildEnvelope(service, operation, params, v12 = true) {
  const soapNs = v12 ? SOAP_NS : SOAP11_NS;
  const ns     = `http://${service.toLowerCase()}.services.dalet.com`;
  const body   = params && Object.keys(params).length > 0 ? toXml(params, null) : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="${soapNs}" xmlns:ns="${ns}">` +
      `<soap:Header/>` +
      `<soap:Body>` +
        `<ns:${operation}>${body}</ns:${operation}>` +
      `</soap:Body>` +
    `</soap:Envelope>`
  );
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

function httpPost(url, bodyBuf, headers) {
  return new Promise((resolve, reject) => {
    const parsed    = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const opts = {
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   "POST",
      headers,
    };
    const req = transport.request(opts, res => {
      const chunks = [];
      res.on("data",  c => chunks.push(c));
      res.on("end",   () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.write(bodyBuf);
    req.end();
  });
}

function httpGet(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed    = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const opts = {
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   "GET",
    };
    const req = transport.request(opts, res => {
      const chunks = [];
      res.on("data",  c => chunks.push(c));
      res.on("end",   () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => {
        req.destroy();
        reject(Object.assign(new Error("Request timed out"), { code: "ETIMEDOUT" }));
      });
    }
    req.on("error", reject);
    req.end();
  });
}

// ─── SOAP response parser ─────────────────────────────────────────────────────

const xmlParser = new XMLParser({
  ignoreAttributes:      false,
  attributeNamePrefix:   "@_",
  parseTagValue:         true,
  parseAttributeValue:   false,
  trimValues:            true,
  removeNSPrefix:        true,   // strips namespace prefixes (soap:, ns2:, etc.)
  isArray: (_n, _jp, _isAttr, isLeaf) => false,
});

function parseSOAP(xml) {
  let doc;
  try { doc = xmlParser.parse(xml); }
  catch (e) { throw new Error("SOAP parse error: " + e.message); }

  // Tolerate any namespace prefix on Envelope/Body
  const envelope = doc.Envelope || Object.values(doc).find(v => v && typeof v === "object");
  if (!envelope) throw new Error("No SOAP Envelope found");

  const body = envelope.Body;
  if (!body) throw new Error("No SOAP Body found");

  // SOAP fault?
  const fault = body.Fault;
  if (fault) {
    // soap:Text may be an object { "#text": "...", "@_lang": "en" } in SOAP 1.2
    const asStr = v => {
      if (!v) return "";
      if (typeof v !== "object") return String(v);
      return v["#text"] || v._ || JSON.stringify(v);
    };
    const reason  = fault.Reason || {};
    const detail  = fault.Detail || fault.detail || {};
    const message = asStr(reason.Text)
      || asStr(fault.faultstring)
      || asStr(fault.faultCode)
      || JSON.stringify(fault);
    const detailStr = typeof detail === "object" && Object.keys(detail).length
      ? "  Detail: " + JSON.stringify(detail)
      : "";
    const err = new Error(`SOAP Fault: ${message}${detailStr}`);
    err.soapFault = fault;
    throw err;
  }

  // First element of Body is the operation response
  const keys = Object.keys(body);
  if (keys.length === 0) return null;

  const response = body[keys[0]];
  // Unwrap single "return" element
  if (response && typeof response === "object" && "return" in response) {
    return response.return;
  }
  return response;
}

// ─── WSDL schema utilities ────────────────────────────────────────────────────

const _wsdlCache = {};

const wsdlParser = new XMLParser({
  ignoreAttributes:    false,
  attributeNamePrefix: "@_",
  parseTagValue:       false,
  parseAttributeValue: false,
  trimValues:          true,
  removeNSPrefix:      true,
  isArray: name => [
    "element", "complexType", "simpleType", "enumeration",
    "sequence", "all", "schema",
    "message", "part", "portType", "operation",
  ].includes(name),
});

function stripNs(q) { return q ? String(q).replace(/^[^:]+:/, "") : ""; }

function toArr(v) { return Array.isArray(v) ? v : (v ? [v] : []); }

async function fetchWsdlRegistry(baseUrl, service) {
  const key = `${baseUrl}/${service}`;
  if (_wsdlCache[key]) return _wsdlCache[key];

  // Fetch main WSDL
  const mainUrl = `${key}?wsdl`;
  const mainRes = await httpGet(mainUrl, 10000);
  if (mainRes.status !== 200) throw new Error(`WSDL HTTP ${mainRes.status} from ${mainUrl}`);
  const mainDoc  = wsdlParser.parse(mainRes.body);
  const mainDefs = mainDoc.definitions || mainDoc;

  // CXF splits WSDL into two files: main has binding/service, imported has types/messages/portType.
  // Follow the first <wsdl:import location="..."> to get the real schema.
  let typeDefs = mainDefs;
  for (const imp of toArr(mainDefs.import)) {
    const loc = imp["@_location"];
    if (loc && loc !== mainUrl) {
      const impRes = await httpGet(loc, 10000);
      if (impRes.status === 200) {
        const impDoc = wsdlParser.parse(impRes.body);
        typeDefs = impDoc.definitions || impDoc;
        break;
      }
    }
  }

  const schemas = toArr((typeDefs.types || {}).schema);
  const registry = {
    elements: {}, complexTypes: {}, simpleTypes: {},
    opInputElement: {},
  };

  // ── Schema types ──
  for (const schema of schemas) {
    for (const el of toArr(schema.element))     { const n = el["@_name"]; if (n) registry.elements[n]      = el; }
    for (const ct of toArr(schema.complexType)) { const n = ct["@_name"]; if (n) registry.complexTypes[n]  = ct; }
    for (const st of toArr(schema.simpleType))  { const n = st["@_name"]; if (n) registry.simpleTypes[n]   = st; }
  }

  // ── WSDL message → element mapping ──
  const msgToElement = {};
  for (const msg of toArr(typeDefs.message)) {
    const msgName = msg["@_name"];
    if (!msgName) continue;
    for (const part of toArr(msg.part)) {
      const elRef = stripNs(part["@_element"] || "");
      if (elRef) { msgToElement[msgName] = elRef; break; }
    }
  }

  // ── portType operations → input element ──
  for (const pt of toArr(typeDefs.portType)) {
    for (const op of toArr(pt.operation)) {
      const opName = op["@_name"];
      if (!opName) continue;
      const inputRaw = op.input || {};
      const input    = Array.isArray(inputRaw) ? inputRaw[0] : inputRaw;
      const msgRef   = stripNs(input["@_message"] || "");
      if (msgRef && msgToElement[msgRef]) {
        registry.opInputElement[opName] = msgToElement[msgRef];
      }
    }
  }

  _wsdlCache[key] = registry;
  return registry;
}

const XSD_DEFAULTS = {
  string: '""', long: "0", int: "0", integer: "0", short: "0",
  double: "0.0", float: "0.0", boolean: "false",
  datetime: '"2024-01-01T00:00:00"', date: '"2024-01-01"',
  base64binary: '""', anyuri: '""', decimal: "0", unsignedlong: "0",
  unsignedint: "0", unsignedshort: "0",
};

function xsdDefault(typeName) {
  return XSD_DEFAULTS[(typeName || "").toLowerCase()] || "null";
}

function getEnumVals(st) {
  const restr = Array.isArray(st.restriction) ? st.restriction[0] : (st.restriction || {});
  return toArr(restr.enumeration).map(e => e["@_value"]).filter(Boolean);
}

function extractFields(registry, ctNode, depth) {
  if (depth > 8) return [];

  // Resolve sequence/all — may be in complexContent > extension
  let seqNode = ctNode.sequence || ctNode.all;
  if (!seqNode && ctNode.complexContent) {
    const cc     = Array.isArray(ctNode.complexContent) ? ctNode.complexContent[0] : ctNode.complexContent;
    const extRaw = cc.extension || cc.restriction || {};
    const ext    = Array.isArray(extRaw) ? extRaw[0] : extRaw;
    seqNode      = ext.sequence || ext.all;
  }
  if (!seqNode) return [];

  const seq      = Array.isArray(seqNode) ? seqNode[0] : seqNode;
  const elements = toArr(seq.element);

  return elements.map(el => {
    const name      = el["@_name"] || "?";
    const rawType   = stripNs(el["@_type"] || "");
    const minOccurs = el["@_minOccurs"];
    const nillable  = el["@_nillable"] === "true";
    const required  = !nillable && (minOccurs === undefined || minOccurs === "1" || (minOccurs !== "0"));

    let children  = null;
    let typeLabel = rawType || "object";
    let defVal    = null;

    if (el.complexType) {
      const inlineCT = Array.isArray(el.complexType) ? el.complexType[0] : el.complexType;
      children  = extractFields(registry, inlineCT, depth + 1);
      typeLabel = "object";
    } else if (rawType && registry.complexTypes[rawType]) {
      children  = extractFields(registry, registry.complexTypes[rawType], depth + 1);
      typeLabel = rawType;
    } else if (rawType && registry.simpleTypes[rawType]) {
      const vals = getEnumVals(registry.simpleTypes[rawType]);
      defVal     = vals.length ? `"${vals[0]}"` : '""';
      typeLabel  = vals.length ? `${rawType} (${vals.join("|")})` : rawType;
    } else {
      defVal = xsdDefault(rawType);
    }

    return { name, required, typeLabel, defVal, children };
  });
}

function resolveOperationElement(registry, operation) {
  // 1. Direct match by element name
  if (registry.elements[operation]) return registry.elements[operation];
  // 2. Fallback via portType → message → element mapping
  const mapped = registry.opInputElement && registry.opInputElement[operation];
  if (mapped && registry.elements[mapped]) return registry.elements[mapped];
  return null;
}

function buildOperationFields(registry, operation) {
  const el = resolveOperationElement(registry, operation);
  if (!el) return null;

  if (el.complexType) {
    const ct = Array.isArray(el.complexType) ? el.complexType[0] : el.complexType;
    return extractFields(registry, ct, 0);
  }
  const rawType = stripNs(el["@_type"] || "");
  if (rawType && registry.complexTypes[rawType]) {
    return extractFields(registry, registry.complexTypes[rawType], 0);
  }
  return [];
}

function renderFields(fields, depth) {
  const ind   = "  ".repeat(depth);
  const lines = [];
  fields.forEach((f, i) => {
    const comma   = i < fields.length - 1 ? "," : "";
    const tag     = f.required ? "[R]" : "[O]";
    const comment = `// ${tag} ${f.typeLabel}`;

    if (f.children && f.children.length > 0) {
      lines.push(`${ind}"${f.name}": {  ${comment}`);
      lines.push(renderFields(f.children, depth + 1));
      lines.push(`${ind}}${comma}`);
    } else {
      const val = f.defVal !== null && f.defVal !== undefined ? f.defVal : "null";
      lines.push(`${ind}"${f.name}": ${val}${comma}  ${comment}`);
    }
  });
  return lines.join("\n");
}

function buildAnnotatedJson(fields) {
  if (!fields || fields.length === 0) return "{ }";
  return "{\n" + renderFields(fields, 1) + "\n}";
}

// ─── Node-RED module ──────────────────────────────────────────────────────────

module.exports = function (RED) {

  // ┌─ Config node ──────────────────────────────────────────────────────────┐

  function DaletConfigNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.name    = config.name;
    node.baseUrl = (config.baseUrl || "").replace(/\/+$/, "");

    node._cookie       = null;   // current JSESSIONID value
    node._loginPromise = null;   // deduplication guard

    /** Makes a single raw SOAP call; tries SOAP 1.2, falls back to 1.1 on HTTP 415. */
    node._soapPost = async function (service, envelope12, envelope11) {
      const url     = `${node.baseUrl}/${service}`;
      const headers = node._cookie ? { "Cookie": `JSESSIONID=${node._cookie}` } : {};

      // ── Attempt SOAP 1.2 ──
      const buf12 = Buffer.from(envelope12, "utf8");
      let res = await httpPost(url, buf12, {
        "Content-Type":   "application/soap+xml;charset=UTF-8",
        "Content-Length": buf12.length,
        ...headers,
      });

      // If server rejects SOAP 1.2 (415 Unsupported or CXF dispatch error) → retry 1.1
      if (res.status === 415 || (res.status === 500 && /No binding operation/i.test(res.body))) {
        node._useSoap11 = true;
        const buf11 = Buffer.from(envelope11, "utf8");
        res = await httpPost(url, buf11, {
          "Content-Type":   "text/xml;charset=UTF-8",
          "SOAPAction":     '""',
          "Content-Length": buf11.length,
          ...headers,
        });
      }

      return res;
    };

    /** True when credentials are configured. */
    node._hasCredentials = function () {
      const u = (node.credentials && node.credentials.username) || "";
      const p = (node.credentials && node.credentials.password) || "";
      return u.length > 0 || p.length > 0;
    };

    /** Performs login; auto-detects SOAP 1.1 vs 1.2 and stores session cookie. */
    node.login = function () {
      if (node._loginPromise) return node._loginPromise;

      node._loginPromise = (async () => {
        const creds = {
          username: (node.credentials && node.credentials.username) || "",
          password: (node.credentials && node.credentials.password) || "",
        };
        const res = await node._soapPost(
          "AuthenticationService",
          buildEnvelope("AuthenticationService", "login", creds, true),
          buildEnvelope("AuthenticationService", "login", creds, false),
        );

        // 1. Try JSESSIONID from Set-Cookie header
        let cookie = null;
        const setCookie = res.headers["set-cookie"];
        if (setCookie) {
          const raw = Array.isArray(setCookie) ? setCookie.join("; ") : setCookie;
          const m   = raw.match(/JSESSIONID=([^;,\s]+)/i);
          if (m) cookie = m[1];
        }

        // 2. Try <return> in response body — propagate real SOAP faults, don't swallow
        if (!cookie) {
          let parsed;
          try   { parsed = parseSOAP(res.body); }
          catch (soapErr) {
            // SOAP fault or parse error: throw with full diagnostic info
            throw new Error(
              `${soapErr.message}  [HTTP ${res.status}]` +
              `\nServer response:\n${res.body.substring(0, 800)}`
            );
          }
          if (parsed) cookie = String(parsed);
        }

        if (!cookie) {
          throw new Error(
            `Dalet login: no session token received.` +
            `\nHTTP status: ${res.status}` +
            `\nServer response:\n${res.body.substring(0, 800)}`
          );
        }

        node._cookie = cookie;
        return cookie;
      })().finally(() => { node._loginPromise = null; });

      return node._loginPromise;
    };

    /** Executes a SOAP call; logs in first only if credentials are configured. */
    node.call = async function (service, operation, params) {
      if (!node._cookie && service !== "AuthenticationService" && node._hasCredentials()) {
        await node.login();
      }
      const p   = params || {};
      const v12 = buildEnvelope(service, operation, p, true);
      const v11 = buildEnvelope(service, operation, p, false);
      return node._soapPost(service, v12, v11);
    };

    node.invalidateSession = function () { node._cookie = null; };

    node.on("close", function () {
      node._cookie       = null;
      node._loginPromise = null;
    });
  }

  RED.nodes.registerType("dalet-config", DaletConfigNode, {
    credentials: {
      username: { type: "text"     },
      password: { type: "password" },
    },
  });

  // ┌─ Admin endpoint: WSDL schema ──────────────────────────────────────────┐

  RED.httpAdmin.get("/dalet/schema", async function (req, res) {
    const { configId, service, operation } = req.query;
    if (!configId || !service || !operation) {
      return res.status(400).json({ error: "Missing parameters: configId, service, operation" });
    }
    const configNode = RED.nodes.getNode(configId);
    if (!configNode) {
      return res.status(404).json({ error: "Config node not found (ID: " + configId + ")" });
    }
    try {
      const registry = await fetchWsdlRegistry(configNode.baseUrl, service);
      const fields   = buildOperationFields(registry, operation);
      if (fields === null) {
        return res.status(404).json({ error: `Operation '${operation}' not found in WSDL for ${service}` });
      }
      res.json({ ok: true, annotated: buildAnnotatedJson(fields) });
    } catch (e) {
      const isNet = ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET"].includes(e.code)
                    || /timeout|timed out/i.test(e.message);
      res.status(isNet ? 503 : 500).json({
        error: isNet
          ? `Cannot reach server: ${configNode.baseUrl}`
          : e.message,
      });
    }
  });

  // ┌─ Admin endpoint: lista config node ───────────────────────────────────┐

  RED.httpAdmin.get("/dalet/configs", function (req, res) {
    const configs = [];
    RED.nodes.eachNode(function (n) {
      if (n.type === "dalet-config") {
        configs.push({ id: n.id, name: n.name, baseUrl: n.baseUrl });
      }
    });
    res.json(configs);
  });

  // ┌─ Admin endpoint: WSDL raw dump ────────────────────────────────────────┐

  RED.httpAdmin.get("/dalet/wsdl-raw", async function (req, res) {
    const { configId, service } = req.query;
    const configNode = RED.nodes.getNode(configId);
    if (!configNode) return res.status(404).json({ error: "Config node not found" });
    try {
      const url = `${configNode.baseUrl}/${service}?wsdl`;
      const result = await httpGet(url, 10000);
      res.set("Content-Type", "text/xml").send(result.body);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ┌─ Admin endpoint: WSDL parsed structure ────────────────────────────────┐

  RED.httpAdmin.get("/dalet/wsdl-parsed", async function (req, res) {
    const { configId, service } = req.query;
    const configNode = RED.nodes.getNode(configId);
    if (!configNode) return res.status(404).json({ error: "Config node not found" });
    try {
      const url = `${configNode.baseUrl}/${service}?wsdl`;
      const result = await httpGet(url, 10000);
      const doc = wsdlParser.parse(result.body);
      res.json(doc);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // ┌─ Admin endpoint: WSDL diagnostics ────────────────────────────────────┐

  RED.httpAdmin.get("/dalet/schema-debug", async function (req, res) {
    const { configId, service } = req.query;
    if (!configId || !service) {
      return res.status(400).json({ error: "Missing parameters: configId, service" });
    }
    const configNode = RED.nodes.getNode(configId);
    if (!configNode) {
      return res.status(404).json({ error: "Config node not found" });
    }
    // Clear cache so we always get a fresh parse
    const key = `${configNode.baseUrl}/${service}`;
    delete _wsdlCache[key];
    try {
      const registry = await fetchWsdlRegistry(configNode.baseUrl, service);
      res.json({
        elementNames:      Object.keys(registry.elements),
        complexTypeNames:  Object.keys(registry.complexTypes),
        simpleTypeNames:   Object.keys(registry.simpleTypes),
        opInputElement:    registry.opInputElement,
      });
    } catch (e) {
      res.status(500).json({ error: e.message, code: e.code });
    }
  });

  // ┌─ Request node ─────────────────────────────────────────────────────────┐

  function DaletRequestNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.server    = RED.nodes.getNode(config.server);
    node.service   = config.service;
    node.operation = config.operation;

    node.on("input", async function (msg, send, done) {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (e)  { if (e) node.error(e, msg); };

      const service   = msg.service   || node.service;
      const operation = msg.operation || node.operation;
      const params    = (msg.payload && typeof msg.payload === "object")
                        ? msg.payload : {};

      if (!node.server) {
        node.status({ fill: "red", shape: "dot", text: "no server configured" });
        return done(new Error("No Dalet server configured"));
      }
      if (!service || !operation) {
        node.status({ fill: "red", shape: "dot", text: "service/operation required" });
        return done(new Error("service and operation are required"));
      }

      node.status({ fill: "blue", shape: "ring", text: `${service} › ${operation}…` });

      const isSessionErr = body =>
        /SecurityError|not logged|Unauthorized|InvalidSession|session/i.test(body || "");

      const attempt = async () => {
        const res = await node.server.call(service, operation, params);
        if (res.status >= 400 && isSessionErr(res.body)) {
          const e = new Error("Session expired");
          e.sessionExpired = true;
          throw e;
        }
        // Log raw XML in debug so faults are always visible
        node.debug("SOAP response body: " + res.body);
        return parseSOAP(res.body);
      };

      try {
        msg.payload = await attempt();
        node.status({ fill: "green", shape: "dot", text: `${operation} ✓` });
        send(msg);
        done();
      } catch (err) {
        // Surface the full SOAP fault so it's visible in the Node-RED debug panel
        if (err.soapFault) {
          node.warn("SOAP Fault detail: " + JSON.stringify(err.soapFault, null, 2));
        }
        if ((err.sessionExpired || isSessionErr(err.message)) &&
            service !== "AuthenticationService") {
          try {
            node.server.invalidateSession();
            await node.server.login();
            msg.payload = await attempt();
            node.status({ fill: "green", shape: "dot", text: `${operation} ✓ (re-auth)` });
            send(msg);
            return done();
          } catch (e2) {
            node.status({ fill: "red", shape: "dot", text: e2.message });
            return done(e2);
          }
        }
        node.status({ fill: "red", shape: "dot", text: err.message });
        done(err);
      }
    });

    node.on("close", () => node.status({}));
  }

  RED.nodes.registerType("dalet-request", DaletRequestNode);
};
