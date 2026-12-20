import { allEntities, entityKind, GTP_VERSIONS, gtpVersion } from "./dataset";
import { normalize } from "./search";
import type { Entity, EntityKind, GtpIeTable, GtpMessageEntity, PfcpIeTable, RawDataset, ServiceEntity, SpecRef } from "./types";

export interface ValidationIssue {
  id: string;
  field: string;
  message: string;
}

const ID_PATTERNS: Record<EntityKind, RegExp> = {
  app: /^diam\.app\/\d+$/,
  cmd: /^diam\.cmd\/\d+$/,
  avp: /^diam\.avp\/\d+\/\d+$/,
  if: /^if\/[A-Za-z0-9_-]+$/,
  nf: /^nf\/[A-Za-z0-9_-]+$/,
  svc: /^svc\/N[a-z0-9]+(-[a-z]+)?_[A-Za-z0-9_-]+$/,
  proto: /^proto\/[A-Za-z0-9'_-]+$/,
  gtpmsg: /^gtp\.msg\/(v2c|v1c|v1u)\/\d+$/,
  gtpie: /^gtp\.ie\/(v2c|v1c|v1u)\/\d+$/,
  gtpcause: /^gtp\.cause\/(v2c|v1c|v1u)\/\d+$/,
  gtpext: /^gtp\.ext\/(v2c|v1c|v1u)\/\d+$/,
  pfcpmsg: /^pfcp\.msg\/\d+$/,
  pfcpie: /^pfcp\.ie\/\d+$/,
  pfcpcause: /^pfcp\.cause\/\d+$/,
};

const PFCP_PROTOCOL = "proto/PFCP";

/** Every IE id a message's IE tables name, grouped IEs included. */
export function messageIes(message: GtpMessageEntity): Set<string> {
  const ids = new Set<string>();
  const visit = (table: GtpIeTable) => {
    for (const row of table.rows) {
      if (row.ie) ids.add(row.ie);
      if (row.group) visit(row.group);
    }
  };
  message.ieTables.forEach(visit);
  return ids;
}

/** Every IE id a PFCP IE table names, nested grouped IEs included. */
export function pfcpTableIes(tables: readonly PfcpIeTable[]): Set<string> {
  const ids = new Set<string>();
  const visit = (table: PfcpIeTable) => {
    for (const row of table.rows) {
      ids.add(row.ie);
      if (row.group) visit(row.group);
    }
  };
  tables.forEach(visit);
  return ids;
}

/** The IE ids a grouped IE's rows name, wherever a table of it appears: under its own table or nested in a message's. */
function pfcpChildren(raw: RawDataset): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  const visit = (table: PfcpIeTable, parent: string | null) => {
    for (const row of table.rows) {
      if (parent !== null) {
        if (!children.has(parent)) children.set(parent, new Set());
        children.get(parent)?.add(row.ie);
      }
      if (row.group) visit(row.group, row.ie);
    }
  };
  for (const message of raw.pfcpMessages) message.ieTables.forEach((table) => visit(table, null));
  for (const ie of raw.pfcpIes) if (ie.table) visit(ie.table, ie.id);
  return children;
}

const SPEC_DOC = /^(TS \d{2}\.\d{3}|RFC \d{3,5})$/;

/**
 * Every problem that would break a cross-link or a lookup: duplicate or
 * malformed ids, links to missing entities or entities of the wrong kind,
 * reverse links that disagree with their forward links, malformed spec
 * references, a GTP or PFCP entry whose id disagrees with its type value,
 * version, or protocol or that links across GTP versions, and a search index
 * that misses or duplicates an entity.
 */
/**
 * An SBI service's HTTP mappings agree with its APIs: each mapped request is an operation of the API it
 * names (or of the service it is carried by), each callback is one the API declares or lists, and
 * `unmapped` lists exactly the operations with no mapping.
 */
function serviceApiIssues(entity: ServiceEntity, byId: ReadonlyMap<string, Entity>, issues: ValidationIssue[]): void {
  entity.operations.forEach((operation, index) => {
    const owner = operation.via ? byId.get(operation.via) : entity;
    if (!owner || owner.kind !== "svc") return;
    for (const http of operation.http) {
      const api = owner.apis.find((candidate) => (candidate.name ?? candidate.file) === http.api);
      const field = `operations[${index}].http`;
      if (!api) {
        issues.push({ id: entity.id, field, message: `names API ${http.api}, which ${owner.id} does not have` });
        continue;
      }
      const known = http.callback
        ? api.operations.some((op) => op.callbacks.some((cb) => cb.method === http.method && cb.uri === http.path)) ||
          api.notifications.some((note) => note.method === http.method && note.uri === http.path)
        : api.operations.some((op) => op.method === http.method && op.path === http.path);
      if (!known) issues.push({ id: entity.id, field, message: `${http.method} ${http.path} is not in ${api.file}` });
    }
  });
  const unmapped = entity.operations.filter((operation) => operation.http.length === 0 && operation.via === null).map((operation) => operation.name);
  if (unmapped.join("\n") !== entity.unmapped.join("\n")) {
    issues.push({ id: entity.id, field: "unmapped", message: `lists ${entity.unmapped.join(", ") || "nothing"}, expected ${unmapped.join(", ") || "nothing"}` });
  }
  for (const api of entity.apis) {
    if (!api.baseUri.startsWith("{apiRoot}/") && !api.baseUri.startsWith("{")) {
      issues.push({ id: entity.id, field: "apis", message: `${api.file} base URI ${api.baseUri} has no {apiRoot}` });
    }
    const seen = new Set<string>();
    for (const op of api.operations) {
      const key = `${op.method} ${op.path}`;
      if (seen.has(key)) issues.push({ id: entity.id, field: "apis", message: `${api.file} lists ${key} twice` });
      seen.add(key);
    }
  }
}

/** Every schema or shared response an API, schema, or response names is in components, and each file's source is known. */
function componentIssues(raw: RawDataset, issues: ValidationIssue[]): void {
  const { schemas, responses, files } = raw.components;
  const missing = (id: string, field: string, refs: readonly string[] | undefined, what: string) => {
    for (const ref of refs ?? []) {
      if (!(ref in schemas)) issues.push({ id, field, message: `${what} names schema ${ref}, which components.json lacks` });
    }
  };
  for (const [key, schema] of Object.entries(schemas)) {
    const id = `schema ${key}`;
    if (!(key.slice(0, key.indexOf("#")) in files)) issues.push({ id, field: "key", message: "its file has no spec and version in components.files" });
    missing(id, "refs", schema.refs, "it");
    missing(id, "of", schema.of?.filter((name) => name.includes("#")), "it");
    for (const prop of schema.props ?? []) missing(id, `props.${prop.name}`, prop.refs, `property ${prop.name}`);
  }
  for (const [key, response] of Object.entries(responses)) {
    for (const body of response.bodies ?? []) missing(`response ${key}`, "bodies", body.refs, "a body");
  }
  for (const entity of raw.services) {
    for (const api of entity.apis) {
      for (const operation of api.operations) {
        const id = entity.id;
        const where = `${api.file} ${operation.method} ${operation.path}`;
        for (const parameter of operation.parameters) missing(id, "parameters", parameter.refs, `${where} parameter ${parameter.name}`);
        for (const body of operation.requestBodies) missing(id, "requestBodies", body.refs, where);
        for (const response of [...operation.responses, ...operation.callbacks.flatMap((callback) => callback.responses)]) {
          if (response.ref && !(response.ref in responses)) issues.push({ id, field: "responses", message: `${where} ${response.status} names shared response ${response.ref}, which components.json lacks` });
          for (const body of response.bodies ?? []) missing(id, "responses", body.refs, `${where} ${response.status}`);
        }
        const statuses = operation.responses.map((response) => response.status);
        if (new Set(statuses).size !== statuses.length) issues.push({ id, field: "responses", message: `${where} lists a status twice` });
        for (const code of operation.success) {
          if (!statuses.includes(code)) issues.push({ id, field: "responses", message: `${where} succeeds with ${code}, which responses does not list` });
        }
      }
    }
  }
}

export function validateDataset(raw: RawDataset): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  componentIssues(raw, issues);
  const byId = new Map<string, Entity>();
  const all: Entity[] = allEntities(raw);

  for (const entity of all) {
    if (byId.has(entity.id)) issues.push({ id: entity.id, field: "id", message: "duplicate id" });
    byId.set(entity.id, entity);
    if (entityKind(entity.id) !== entity.kind || !ID_PATTERNS[entity.kind].test(entity.id)) {
      issues.push({ id: entity.id, field: "id", message: `malformed id for kind ${entity.kind}` });
    }
  }

  const link = (from: Entity, field: string, target: string | null, kind: EntityKind) => {
    if (target === null) return;
    const found = byId.get(target);
    if (!found) issues.push({ id: from.id, field, message: `dangling link to ${target}` });
    else if (found.kind !== kind) issues.push({ id: from.id, field, message: `${target} is a ${found.kind}, expected ${kind}` });
  };
  const links = (from: Entity, field: string, targets: readonly string[], kind: EntityKind) => {
    for (const target of targets) link(from, field, target, kind);
  };
  const specs = (from: Entity, field: string, refs: readonly SpecRef[]) => {
    for (const ref of refs) {
      if (!SPEC_DOC.test(ref.doc)) issues.push({ id: from.id, field, message: `malformed spec doc "${ref.doc}"` });
    }
  };

  for (const entity of all) {
    specs(entity, "spec", entity.spec);
    switch (entity.kind) {
      case "app":
        links(entity, "commands", entity.commands, "cmd");
        links(entity, "interfaces", entity.interfaces, "if");
        break;
      case "cmd":
        links(entity, "apps", entity.apps, "app");
        links(entity, "interfaces", entity.interfaces, "if");
        if (entity.flow) {
          links(entity, "flow.request.from", entity.flow.request.from, "nf");
          links(entity, "flow.request.to", entity.flow.request.to, "nf");
        }
        entity.formats.forEach((format, index) => {
          link(entity, `formats[${index}].app`, format.app, "app");
          specs(entity, `formats[${index}].spec`, [format.spec]);
          for (const ref of format.avps) link(entity, `formats[${index}].avps`, ref.avp, "avp");
        });
        break;
      case "avp":
        for (const child of entity.children) link(entity, "children", child.avp, "avp");
        links(entity, "parents", entity.parents, "avp");
        links(entity, "carriedIn", entity.carriedIn, "cmd");
        links(entity, "apps", entity.apps, "app");
        links(entity, "interfaces", entity.interfaces, "if");
        break;
      case "if":
        links(entity, "endpoints", entity.endpoints, "nf");
        links(entity, "apps", entity.apps, "app");
        links(entity, "protocols", entity.protocols, "proto");
        links(entity, "services", entity.services, "svc");
        links(entity, "gtpMessages", entity.gtpMessages, "gtpmsg");
        links(entity, "pfcpMessages", entity.pfcpMessages, "pfcpmsg");
        break;
      case "nf":
        links(entity, "replaces", entity.replaces, "nf");
        links(entity, "replacedBy", entity.replacedBy, "nf");
        links(entity, "interfaces", entity.interfaces, "if");
        links(entity, "services", entity.services, "svc");
        break;
      case "svc":
        link(entity, "producer", entity.producer, "nf");
        links(entity, "consumers", entity.consumers, "nf");
        entity.operations.forEach((operation, index) => links(entity, `operations[${index}].consumers`, operation.consumers, "nf"));
        links(entity, "interfaces", entity.interfaces, "if");
        serviceApiIssues(entity, byId, issues);
        entity.apis.forEach((api, index) => specs(entity, `apis[${index}].spec`, [api.spec]));
        entity.operations.forEach((operation, index) => {
          if (operation.stage3) specs(entity, `operations[${index}].stage3`, [operation.stage3]);
          link(entity, `operations[${index}].via`, operation.via, "svc");
        });
        break;
      case "proto":
        links(entity, "over", entity.over, "proto");
        links(entity, "carries", entity.carries, "proto");
        links(entity, "interfaces", entity.interfaces, "if");
        links(entity, "messages", entity.messages, entity.id === PFCP_PROTOCOL ? "pfcpmsg" : "gtpmsg");
        if (entity.header) specs(entity, "header.spec", [entity.header.spec]);
        entity.notes.forEach((note, index) => {
          specs(entity, `notes[${index}].spec`, note.spec);
          if (note.spec.length === 0) issues.push({ id: entity.id, field: `notes[${index}].spec`, message: "a note cites no clause" });
        });
        break;
      case "gtpmsg": {
        link(entity, "reply", entity.reply, "gtpmsg");
        links(entity, "replyTo", entity.replyTo, "gtpmsg");
        if (entity.flow) {
          links(entity, "flow.from", entity.flow.from, "nf");
          links(entity, "flow.to", entity.flow.to, "nf");
        }
        links(entity, "interfaces", entity.interfaces, "if");
        const visit = (table: GtpIeTable, field: string) => {
          specs(entity, `${field}.spec`, [table.spec]);
          table.rows.forEach((row, index) => {
            link(entity, `${field}.rows[${index}].ie`, row.ie, "gtpie");
            if (row.group) visit(row.group, `${field}.rows[${index}].group`);
          });
        };
        entity.ieTables.forEach((table, index) => visit(table, `ieTables[${index}]`));
        break;
      }
      case "gtpie":
        links(entity, "carriedIn", entity.carriedIn, "gtpmsg");
        links(entity, "interfaces", entity.interfaces, "if");
        break;
      case "gtpcause":
      case "gtpext":
        links(entity, "interfaces", entity.interfaces, "if");
        break;
      case "pfcpmsg":
      case "pfcpie": {
        if (entity.kind === "pfcpmsg") {
          link(entity, "reply", entity.reply, "pfcpmsg");
          links(entity, "replyTo", entity.replyTo, "pfcpmsg");
        } else {
          links(entity, "carriedIn", entity.carriedIn, "pfcpmsg");
          links(entity, "parents", entity.parents, "pfcpie");
          if (entity.grouped !== (entity.table !== null)) {
            issues.push({ id: entity.id, field: "table", message: entity.grouped ? "grouped IE without a table" : "table on an IE that is not grouped" });
          }
        }
        links(entity, "interfaces", entity.interfaces, "if");
        const visit = (table: PfcpIeTable, field: string) => {
          specs(entity, `${field}.spec`, [table.spec]);
          table.rows.forEach((row, index) => {
            link(entity, `${field}.rows[${index}].ie`, row.ie, "pfcpie");
            if (row.group) visit(row.group, `${field}.rows[${index}].group`);
          });
        };
        const tables = entity.kind === "pfcpmsg" ? entity.ieTables : entity.table ? [entity.table] : [];
        tables.forEach((table, index) => visit(table, entity.kind === "pfcpmsg" ? `ieTables[${index}]` : "table"));
        break;
      }
      case "pfcpcause":
        links(entity, "interfaces", entity.interfaces, "if");
        break;
    }
    if (entity.kind === "pfcpmsg" || entity.kind === "pfcpie" || entity.kind === "pfcpcause") {
      if (entity.protocol !== PFCP_PROTOCOL) issues.push({ id: entity.id, field: "protocol", message: `${entity.protocol} is not ${PFCP_PROTOCOL}` });
      link(entity, "protocol", entity.protocol, "proto");
      const value = entity.kind === "pfcpcause" ? entity.code : entity.type;
      if (entity.id.split("/")[1] !== String(value)) {
        issues.push({ id: entity.id, field: "id", message: `id does not end in its value ${value}` });
      }
    }
    if (entity.kind === "gtpmsg" || entity.kind === "gtpie" || entity.kind === "gtpcause" || entity.kind === "gtpext") {
      link(entity, "protocol", entity.protocol, "proto");
      const version = gtpVersion(entity.id);
      const value = entity.kind === "gtpcause" ? entity.code : entity.type;
      if (version === null || GTP_VERSIONS[version].protocol !== entity.protocol) {
        issues.push({ id: entity.id, field: "protocol", message: `${entity.protocol} is not the protocol of its id's GTP version` });
      }
      if (entity.id.split("/")[2] !== String(value)) {
        issues.push({ id: entity.id, field: "id", message: `id does not end in its value ${value}` });
      }
    }
  }

  // A GTP message's reply, the messages it replies to, and its IEs belong to its own GTP version.
  const sameVersion = (from: Entity & { protocol: string }, field: string, ids: readonly (string | null)[]) => {
    for (const id of ids) {
      const target = id ? byId.get(id) : undefined;
      if (target && "protocol" in target && target.protocol !== from.protocol) {
        issues.push({ id: from.id, field, message: `${id} is ${target.protocol}, not ${from.protocol}` });
      }
    }
  };
  for (const message of raw.gtpMessages) {
    sameVersion(message, "reply", [message.reply]);
    sameVersion(message, "replyTo", message.replyTo);
    sameVersion(message, "ieTables", [...messageIes(message)]);
    const reply = message.reply ? byId.get(message.reply) : undefined;
    if (reply?.kind === "gtpmsg" && !reply.replyTo.includes(message.id)) {
      issues.push({ id: message.id, field: "reply", message: `${message.reply} does not list it in replyTo` });
    }
    for (const askedId of message.replyTo) {
      const asked = byId.get(askedId);
      if (asked?.kind === "gtpmsg" && asked.reply !== message.id) {
        issues.push({ id: message.id, field: "replyTo", message: `${askedId} names another reply` });
      }
    }
    for (const ieId of messageIes(message)) {
      const ie = byId.get(ieId);
      if (ie?.kind === "gtpie" && !ie.carriedIn.includes(message.id)) {
        issues.push({ id: message.id, field: "ieTables", message: `${ieId} does not list it in carriedIn` });
      }
    }
    for (const interfaceId of message.interfaces) {
      const item = byId.get(interfaceId);
      if (item?.kind === "if" && !item.gtpMessages.includes(message.id)) {
        issues.push({ id: message.id, field: "interfaces", message: `${interfaceId} does not list it` });
      }
    }
    const protocol = byId.get(message.protocol);
    if (protocol?.kind === "proto" && !protocol.messages.includes(message.id)) {
      issues.push({ id: message.id, field: "protocol", message: `${message.protocol} does not list it` });
    }
  }
  // A PFCP message's reply and IEs, an IE's carriers and parents, and the reference points listing it agree both ways.
  for (const message of raw.pfcpMessages) {
    const reply = message.reply ? byId.get(message.reply) : undefined;
    if (reply?.kind === "pfcpmsg" && !reply.replyTo.includes(message.id)) {
      issues.push({ id: message.id, field: "reply", message: `${message.reply} does not list it in replyTo` });
    }
    for (const askedId of message.replyTo) {
      const asked = byId.get(askedId);
      if (asked?.kind === "pfcpmsg" && asked.reply !== message.id) {
        issues.push({ id: message.id, field: "replyTo", message: `${askedId} names another reply` });
      }
    }
    for (const ieId of pfcpTableIes(message.ieTables)) {
      const ie = byId.get(ieId);
      if (ie?.kind === "pfcpie" && !ie.carriedIn.includes(message.id)) {
        issues.push({ id: message.id, field: "ieTables", message: `${ieId} does not list it in carriedIn` });
      }
    }
    for (const interfaceId of message.interfaces) {
      const item = byId.get(interfaceId);
      if (item?.kind === "if" && !item.pfcpMessages.includes(message.id)) {
        issues.push({ id: message.id, field: "interfaces", message: `${interfaceId} does not list it` });
      }
    }
    const protocol = byId.get(message.protocol);
    if (protocol?.kind === "proto" && !protocol.messages.includes(message.id)) {
      issues.push({ id: message.id, field: "protocol", message: `${message.protocol} does not list it` });
    }
  }
  const children = pfcpChildren(raw);
  for (const ie of raw.pfcpIes) {
    for (const messageId of ie.carriedIn) {
      const message = byId.get(messageId);
      if (message?.kind === "pfcpmsg" && !pfcpTableIes(message.ieTables).has(ie.id)) {
        issues.push({ id: ie.id, field: "carriedIn", message: `${messageId} does not carry it` });
      }
    }
    for (const parentId of ie.parents) {
      if (!children.get(parentId)?.has(ie.id)) issues.push({ id: ie.id, field: "parents", message: `${parentId} does not list it` });
    }
    for (const childId of children.get(ie.id) ?? []) {
      const child = byId.get(childId);
      if (child?.kind === "pfcpie" && childId !== ie.id && !child.parents.includes(ie.id)) {
        issues.push({ id: ie.id, field: "table", message: `${childId} does not list it in parents` });
      }
    }
  }
  for (const item of raw.interfaces) {
    for (const messageId of item.pfcpMessages) {
      const message = byId.get(messageId);
      if (message?.kind === "pfcpmsg" && !message.interfaces.includes(item.id)) {
        issues.push({ id: item.id, field: "pfcpMessages", message: `${messageId} does not list it` });
      }
    }
  }
  for (const ie of raw.gtpIes) {
    for (const messageId of ie.carriedIn) {
      const message = byId.get(messageId);
      if (message?.kind === "gtpmsg" && !messageIes(message).has(ie.id)) {
        issues.push({ id: ie.id, field: "carriedIn", message: `${messageId} does not carry it` });
      }
    }
  }
  for (const item of raw.interfaces) {
    for (const messageId of item.gtpMessages) {
      const message = byId.get(messageId);
      if (message?.kind === "gtpmsg" && !message.interfaces.includes(item.id)) {
        issues.push({ id: item.id, field: "gtpMessages", message: `${messageId} does not list it` });
      }
    }
  }
  for (const protocol of raw.protocols) {
    for (const messageId of protocol.messages) {
      const message = byId.get(messageId);
      if ((message?.kind === "gtpmsg" || message?.kind === "pfcpmsg") && message.protocol !== protocol.id) {
        issues.push({ id: protocol.id, field: "messages", message: `${messageId} belongs to ${message.protocol}` });
      }
    }
  }

  // Reverse links must mirror their forward links.
  for (const avp of raw.avps) {
    for (const parentId of avp.parents) {
      const parent = byId.get(parentId);
      if (parent?.kind === "avp" && !parent.children.some((c) => c.avp === avp.id)) {
        issues.push({ id: avp.id, field: "parents", message: `${parentId} does not list it as a child` });
      }
    }
    for (const commandId of avp.carriedIn) {
      const command = byId.get(commandId);
      if (command?.kind === "cmd" && !command.formats.some((f) => f.avps.some((r) => r.avp === avp.id))) {
        issues.push({ id: avp.id, field: "carriedIn", message: `${commandId} does not carry it` });
      }
    }
  }
  for (const nf of raw.nfs) {
    for (const interfaceId of nf.interfaces) {
      const item = byId.get(interfaceId);
      if (item?.kind === "if" && !item.endpoints.includes(nf.id)) {
        issues.push({ id: nf.id, field: "interfaces", message: `${interfaceId} does not end at it` });
      }
    }
  }

  for (const item of raw.interfaces) {
    for (const protocolId of item.protocols) {
      const protocol = byId.get(protocolId);
      if (protocol?.kind === "proto" && !protocol.interfaces.includes(item.id)) {
        issues.push({ id: item.id, field: "protocols", message: `${protocolId} does not list it` });
      }
    }
    for (const serviceId of item.services) {
      const service = byId.get(serviceId);
      if (service?.kind === "svc" && !service.interfaces.includes(item.id)) {
        issues.push({ id: item.id, field: "services", message: `${serviceId} does not list it` });
      }
    }
  }
  for (const protocol of raw.protocols) {
    for (const interfaceId of protocol.interfaces) {
      const item = byId.get(interfaceId);
      if (item?.kind === "if" && !item.protocols.includes(protocol.id)) {
        issues.push({ id: protocol.id, field: "interfaces", message: `${interfaceId} does not list it` });
      }
    }
    for (const lowerId of protocol.over) {
      const lower = byId.get(lowerId);
      if (lower?.kind === "proto" && !lower.carries.includes(protocol.id)) {
        issues.push({ id: protocol.id, field: "over", message: `${lowerId} does not list it as carried` });
      }
    }
  }
  for (const nf of raw.nfs) {
    for (const serviceId of nf.services) {
      const service = byId.get(serviceId);
      if (service?.kind === "svc" && service.producer !== nf.id) {
        issues.push({ id: nf.id, field: "services", message: `${serviceId} has another producer` });
      }
    }
  }
  for (const service of raw.services) {
    const producer = byId.get(service.producer);
    if (producer?.kind === "nf" && !producer.services.includes(service.id)) {
      issues.push({ id: service.id, field: "producer", message: `${service.producer} does not list it` });
    }
    for (const interfaceId of service.interfaces) {
      const item = byId.get(interfaceId);
      if (item?.kind === "if" && !item.services.includes(service.id)) {
        issues.push({ id: service.id, field: "interfaces", message: `${interfaceId} does not list it` });
      }
    }
  }

  // The prebuilt index must hold every entity once, with normalized keys.
  const indexed = new Set<string>();
  for (const [id, keys] of raw.search) {
    if (indexed.has(id)) issues.push({ id, field: "search", message: "indexed twice" });
    indexed.add(id);
    if (!byId.has(id)) issues.push({ id, field: "search", message: "indexes a missing entity" });
    if (keys.length === 0) issues.push({ id, field: "search", message: "has no keys" });
    for (const key of keys) {
      if (normalize(key) !== key) issues.push({ id, field: "search", message: `key "${key}" is not normalized` });
    }
  }
  for (const id of byId.keys()) {
    if (!indexed.has(id)) issues.push({ id, field: "search", message: "missing from the search index" });
  }
  return issues;
}
