/**
 * The entity kinds in the dataset. Ids start with the kind's prefix: "diam.avp/10415/1400",
 * "svc/Nnrf_NFDiscovery", "gtp.msg/v2c/32", "pfcp.ie/56" (dataset.ts entityKind).
 */
export type EntityKind =
  | "app"
  | "cmd"
  | "avp"
  | "if"
  | "nf"
  | "svc"
  | "proto"
  | "gtpmsg"
  | "gtpie"
  | "gtpcause"
  | "gtpext"
  | "pfcpmsg"
  | "pfcpie"
  | "pfcpcause";

export interface SpecRef {
  /** "TS 29.272" or "RFC 6733". */
  doc: string;
  /** The spec version the data was read from, for 3GPP specs. */
  version?: string;
  clause?: string;
}

export interface AvpFlags {
  must: string[];
  may: string[];
  shouldNot: string[];
  mustNot: string[];
}

/** One AVP line of a command format or grouped AVP definition. */
export interface AvpRef {
  /** null for the generic `*[ AVP ]` extension point or a name no registry lists. */
  avp: string | null;
  name: string;
  /** `< x >` fixed, `{ x }` required, `[ x ]` optional. */
  kind: "fixed" | "required" | "optional";
  min: number;
  /** null: unbounded. */
  max: number | null;
}

export interface AppEntity {
  id: string;
  kind: "app";
  appId: number;
  name: string;
  short: string | null;
  vendor: number;
  description: string | null;
  spec: SpecRef[];
  commands: string[];
  interfaces: string[];
}

export interface CommandFormat {
  app: string;
  direction: "request" | "answer";
  name: string;
  proxiable: boolean;
  avps: AvpRef[];
  spec: SpecRef;
}

export interface CommandEntity {
  id: string;
  kind: "cmd";
  code: number;
  name: string;
  request: { name: string; abbrev: string | null };
  answer: { name: string; abbrev: string | null } | null;
  description: string | null;
  /** Network functions that send and receive the request. */
  flow: { request: { from: string[]; to: string[] } } | null;
  apps: string[];
  formats: CommandFormat[];
  spec: SpecRef[];
  interfaces: string[];
}

export interface AvpEntity {
  id: string;
  kind: "avp";
  code: number;
  vendor: number;
  name: string;
  type: string | null;
  flags: AvpFlags | null;
  mayEncrypt: boolean | null;
  description: string | null;
  spec: SpecRef[];
  children: AvpRef[];
  parents: string[];
  carriedIn: string[];
  apps: string[];
  interfaces: string[];
  /** Carried, directly or inside a grouped AVP, by an application this release describes in full. */
  inScope: boolean;
}

export interface InterfaceEntity {
  id: string;
  kind: "if";
  name: string;
  generations: string[];
  endpoints: string[];
  /** The protocol stack as the spec names it: "GTPv2-C / GTP-U". */
  protocol: string | null;
  /** The protocol entities ("proto/PFCP") the interface carries. */
  protocols: string[];
  apps: string[];
  /** The SBI services ("svc/Nsmf_PDUSession") whose producer and a consumer terminate this reference point. */
  services: string[];
  /** The GTP messages ("gtp.msg/v2c/32") the GTP specs list for this interface, GTPv2-C first, by type value. */
  gtpMessages: string[];
  /** The PFCP messages ("pfcp.msg/50") TS 29.244 Table 7.3-1 marks applicable on this reference point, by type value. */
  pfcpMessages: string[];
  description: string | null;
  aliases: string[];
  spec: SpecRef[];
}

export interface NfEntity {
  id: string;
  kind: "nf";
  name: string;
  fullName: string | null;
  generations: string[];
  description: string | null;
  replaces: string[];
  replacedBy: string[];
  aliases: string[];
  spec: SpecRef[];
  interfaces: string[];
  /** The SBI services it produces. */
  services: string[];
}

export interface ServiceOperation {
  name: string;
  /** "Request/Response" or "Subscribe/Notify", as the stage-2 service table gives it. */
  semantics: string | null;
  /** Example consumers the stage-2 service table lists. */
  consumers: string[];
  /** The HTTP requests the stage-3 clause maps the operation to; empty when stage 3 gives no mapping this build could confirm. */
  http: OperationHttp[];
  /** The stage-3 clause the mapping comes from. */
  stage3: SpecRef | null;
  /** Request steps in that clause the mapping did not resolve to a resource; the mapping may be incomplete when non-zero. */
  missed: number;
  /** Another service whose operation implements this one, when stage 3 says so ("svc/Nsmf_EventExposure"). */
  via: string | null;
}

/** One HTTP request a stage-2 operation is carried by. */
export interface OperationHttp {
  /** The API's apiName ("nudm-sdm"), or its file name when it has none. */
  api: string;
  method: string;
  /** Relative to the API's base URI ("/{supi}/am-data"), or the callback URI for a notification ("{$request.body#/callbackReference}"). */
  path: string;
  /** Sent by the producer to a URI the consumer gave (a notification or callback). */
  callback: boolean;
}

/** An SBI service's HTTP API, from its OpenAPI file. */
export interface ServiceApi {
  /** apiName: "nudm-sdm". Null for an API whose servers URL gives none. */
  name: string | null;
  /** Major version in the URI: "v2". */
  version: string | null;
  /** The servers URL: "{apiRoot}/nudm-sdm/v2". */
  baseUri: string;
  /** info.title. */
  title: string | null;
  /** info.version: "2.3.7". */
  apiVersion: string | null;
  /** The OpenAPI file: "TS29503_Nudm_SDM.yaml". */
  file: string;
  /** The spec version in which the file last changed, from its externalDocs. */
  fileVersion: string | null;
  /** The stage-3 spec and clause that define the API. */
  spec: SpecRef;
  /** The annex that holds the OpenAPI file. */
  annex: string | null;
  operations: ApiOperation[];
  /** Notifications the spec's notification tables list for the API. */
  notifications: ApiNotification[];
}

/** A query, header, path, or cookie parameter. */
export interface ApiParameter {
  name: string;
  in: string;
  /** The schema as a type label: "Supi", "boolean", "array(NfType)". */
  type: string;
  required?: boolean;
  /** The media type, for a parameter carried as content ("application/json"). */
  media?: string;
  /** Schema keys in components.schemas the type names. */
  refs?: string[];
  values?: string[];
  limits?: SchemaLimits;
  description?: string;
}

/** Constraints a schema states: format, pattern, minimum, maximum, minLength, maxItems, default, ... */
export type SchemaLimits = Record<string, string | number | boolean>;

/** One body of a request or response. */
export interface ApiBody {
  media: string;
  /** "Nssai", "multipart/related (SmContextCreateData + 3 binary parts)", "binary". */
  label: string;
  refs?: string[];
}

export interface ApiHeader {
  name: string;
  type: string;
  required?: boolean;
  description?: string;
}

/** One response status. A shared response is `ref` to components.responses; the rest is then in the pool. */
export interface ApiResponse {
  /** "200", "4XX", or "default". */
  status: string;
  ref?: string;
  description?: string;
  bodies?: ApiBody[];
  headers?: ApiHeader[];
}

export interface ApiOperation {
  method: string;
  /** Relative to the base URI: "/{supi}/am-data". */
  path: string;
  operationId: string | null;
  summary: string | null;
  /** 2xx status codes. */
  success: string[];
  /** Request body schema names; "multipart/related (X)" for multipart bodies. */
  request: string[];
  response: string[];
  /** The custom operation name ("modify") when the path is a custom operation. */
  custom: string | null;
  /** The operation's first tag, which the API docs page groups and anchors it by. */
  tag: string | null;
  callbacks: ApiCallback[];
  /** Path, query, and header parameters, in file order. */
  parameters: ApiParameter[];
  requestBodies: ApiBody[];
  requestRequired: boolean;
  /** Every status the operation declares, in file order. */
  responses: ApiResponse[];
}

export interface ApiCallback {
  name: string;
  method: string;
  /** The callback URI expression: "{$request.body#/callbackReference}". */
  uri: string;
  request: string[];
  requestBodies: ApiBody[];
  responses: ApiResponse[];
}

/** A property of an object schema. */
export interface SchemaProp {
  name: string;
  type: string;
  required?: boolean;
  nullable?: boolean;
  refs?: string[];
  values?: string[];
  limits?: SchemaLimits;
  description?: string;
}

/** A schema from an OpenAPI file's components, described once. */
export interface SchemaDef {
  kind: "object" | "enum" | "alt" | "scalar" | "array" | "map";
  type: string;
  description?: string;
  limits?: SchemaLimits;
  nullable?: boolean;
  /** Enum values. */
  values?: string[];
  /** An enum that also accepts other strings (anyOf with a free string). */
  open?: boolean;
  /** "oneOf", "anyOf", or "allOf" for an alternative schema. */
  combine?: string;
  of?: string[];
  props?: SchemaProp[];
  /** Required property names the schema lists but does not define. */
  required?: string[];
  refs?: string[];
}

export interface SharedResponse {
  description?: string;
  bodies?: ApiBody[];
  headers?: ApiHeader[];
}

/** The schemas and shared responses the APIs reach, from data/components.json. */
export interface Components {
  /** The spec and version each OpenAPI file is shipped in. */
  files: Record<string, { doc: string; version: string }>;
  /** By "<file>#<Name>"; an inline object is "<owner key>/<property>". */
  schemas: Record<string, SchemaDef>;
  /** By "<file>#<status>". */
  responses: Record<string, SharedResponse>;
}

export interface ApiNotification {
  name: string;
  method: string;
  uri: string;
  custom: string | null;
}

export interface ServiceEntity {
  id: string;
  kind: "svc";
  /** "Nsmf_PDUSession". */
  name: string;
  aliases: string[];
  producer: string;
  consumers: string[];
  operations: ServiceOperation[];
  description: string | null;
  /** Stage-2 clauses first, then the stage-3 spec. */
  spec: SpecRef[];
  /** SBI reference points between the producer and a consumer: N11 for Nsmf_PDUSession. */
  interfaces: string[];
  /** The HTTP APIs that implement the service, from the stage-3 spec's OpenAPI files. */
  apis: ServiceApi[];
  /** Stage-2 operations with no HTTP mapping. */
  unmapped: string[];
  /** Why the service has no API, when it has none. */
  apiNote: string | null;
}

export interface ProtocolEntity {
  id: string;
  kind: "proto";
  name: string;
  fullName: string | null;
  aliases: string[];
  /** The transport it runs on and its port: "UDP port 8805". */
  transport: string | null;
  /** Protocols below it in the stack: S1AP over SCTP. */
  over: string[];
  /** Protocols that run over it. */
  carries: string[];
  description: string | null;
  /** Short explanations, each with the clauses it summarizes. */
  notes: ProtocolNote[];
  spec: SpecRef[];
  interfaces: string[];
  /** Its messages ("gtp.msg/v2c/32", "pfcp.msg/50"), by type value; empty for protocols this release has no message tables for. */
  messages: string[];
  /** The header layout, for the protocols whose header this reference describes. */
  header: ProtocolHeader | null;
}

export interface ProtocolNote {
  title: string;
  text: string;
  spec: SpecRef[];
}

export interface ProtocolHeader {
  spec: SpecRef;
  fields: HeaderField[];
}

/** One header field: "octet 1, bits 4: T (TEID flag)". */
export interface HeaderField {
  /** "1", "5-8", "9-11 (5-7 when T = 0)". */
  octets: string;
  /** "8-6", "4"; null for a whole-octet field. */
  bits: string | null;
  name: string;
  /** A summary written for this reference. */
  description: string;
}

/** The GTP versions the dataset holds, as their id segment: "gtp.msg/v2c/32". */
export type GtpVersion = "v2c" | "v1c" | "v1u";

/** One row of a GTP message's IE table. */
export interface GtpIeRow {
  /** The IE type ("gtp.ie/v2c/87"), or null when the row names a family of IE types ("MM Context"). */
  ie: string | null;
  /** The row's name: "Sender F-TEID for Control Plane". */
  name: string;
  /** The IE type as the table prints it: "F-TEID". */
  type: string;
  /** M, C, CO, or O. GTPv2-C tables give several rows for one IE when it has several conditions. */
  presence: string[];
  /** The instance number GTPv2-C tables give ("0", "VS" for Private Extension); null in GTPv1 tables. */
  instance: string | null;
  /** The table of a grouped IE's contents within this message: "Bearer Context to be created". */
  group: GtpIeTable | null;
}

export interface GtpIeTable {
  /** "Information Elements in a Create Session Request". */
  title: string;
  /** The spec's table number: "7.2.1-1". */
  table: string;
  spec: SpecRef;
  rows: GtpIeRow[];
}

export interface GtpMessageEntity {
  id: string;
  kind: "gtpmsg";
  /** "proto/GTPv2-C", "proto/GTPv1-C", or "proto/GTP-U". */
  protocol: string;
  type: number;
  name: string;
  /** GTPv2-C Table 6.1-1 Initial and Triggered columns; null for GTPv1, whose table has none. */
  initial: boolean | null;
  triggered: boolean | null;
  /** The message that answers this one: Create Session Response for Create Session Request. */
  reply: string | null;
  replyTo: string[];
  /** The heading of the message type table group the message sits under, as the spec prints it. */
  group: string | null;
  /** The nodes the message type table names as sender and receiver, end to end. */
  flow: { from: string[]; to: string[] } | null;
  /** IE tables: one per message, or one per variant ("SGSN-Initiated", "GGSN-Initiated") in TS 29.060. */
  ieTables: GtpIeTable[];
  description: string | null;
  spec: SpecRef[];
  interfaces: string[];
}

export interface GtpIeEntity {
  id: string;
  kind: "gtpie";
  protocol: string;
  type: number;
  name: string;
  /** The short name the IE type table gives in parentheses: "F-TEID". */
  abbrev: string | null;
  /** Other names the spec's message tables use for it: "PTI". */
  aliases: string[];
  /** TV or TLV in GTPv1; null in GTPv2-C, whose IEs all carry type, length, and instance. */
  encoding: string | null;
  /** Fixed, Variable, or Extendable, as the IE type table says. */
  length: string | null;
  /** The number of fixed octets the IE type table gives: "9/21/25", '"f+4-4" (See Figure 8.21-1)'. */
  fixedOctets: string | null;
  /** The messages whose IE tables carry it, directly or inside a grouped IE. */
  carriedIn: string[];
  description: string | null;
  spec: SpecRef[];
  interfaces: string[];
}

export interface GtpCauseEntity {
  id: string;
  kind: "gtpcause";
  protocol: string;
  code: number;
  name: string;
  /** Whether the value is sent in a request, or accepts or rejects one in a response. */
  category: "request" | "acceptance" | "rejection";
  description: string | null;
  spec: SpecRef[];
  interfaces: string[];
}

export interface GtpExtensionHeaderEntity {
  id: string;
  kind: "gtpext";
  protocol: string;
  /** The Next Extension Header Type value: 133 (0x85) for PDU Session Container. */
  type: number;
  name: string;
  /** What bits 8 and 7 of the type value tell a receiver that does not know it. */
  comprehension: string;
  description: string | null;
  spec: SpecRef[];
  interfaces: string[];
}

export type GtpEntity = GtpMessageEntity | GtpIeEntity | GtpCauseEntity | GtpExtensionHeaderEntity;

/** One row of a PFCP message's or grouped IE's IE table (TS 29.244 clauses 7.4 and 7.5). */
export interface PfcpIeRow {
  /** The IE type ("pfcp.ie/57"). Every row names one; the build fails on a row it cannot resolve. */
  ie: string;
  /** The row's name: "CP F-SEID". */
  name: string;
  /** The IE type as the table prints it: "F-SEID". */
  type: string;
  /** M, C, or O. */
  presence: string;
  /** The reference points the table's Appl. columns mark the row for: "Sxa", "Sxb", "Sxc", "N4", "N4mb". */
  applicability: string[];
  /** The table of a grouped IE's contents: "Create PDR IE within PFCP Session Establishment Request". */
  group: PfcpIeTable | null;
}

export interface PfcpIeTable {
  /** "Information Elements in a PFCP Session Establishment Request". */
  title: string;
  /** The spec's table number: "7.5.2.1-1". */
  table: string;
  spec: SpecRef;
  rows: PfcpIeRow[];
}

export interface PfcpMessageEntity {
  id: string;
  kind: "pfcpmsg";
  /** "proto/PFCP". */
  protocol: string;
  type: number;
  name: string;
  /**
   * The Table 7.3-1 group: node related messages have a header without an SEID (S = 0), session related
   * messages one with it (S = 1), TS 29.244 §7.2.2.
   */
  scope: "node" | "session";
  /** The message that answers this one: PFCP Session Establishment Response for the request. */
  reply: string | null;
  replyTo: string[];
  /** The message's IE table, with grouped IEs' tables nested; empty for Version Not Supported Response, which has only a header. */
  ieTables: PfcpIeTable[];
  description: string | null;
  spec: SpecRef[];
  /** The reference points Table 7.3-1 marks it applicable on. */
  interfaces: string[];
}

export interface PfcpIeEntity {
  id: string;
  kind: "pfcpie";
  protocol: string;
  type: number;
  /** As Table 8.1.2-1 prints it, qualifier included: "Usage Report (Session Report Request)". */
  name: string;
  /** Whether Table 8.1.2-1 defines it by an IE table in clause 7 rather than an encoding in clause 8.2. */
  grouped: boolean;
  /** Fixed, Variable, or Extendable, as Table 8.1.2-1 says; null where it says none. */
  length: string | null;
  /** The number of fixed octets Table 8.1.2-1 gives; null where it says Not Applicable. */
  fixedOctets: string | null;
  /** A grouped IE's own IE table, with nested grouped IEs' tables; null for other IEs. */
  table: PfcpIeTable | null;
  /** The messages whose IE tables carry it, directly or inside a grouped IE. */
  carriedIn: string[];
  /** The grouped IEs whose tables list it. */
  parents: string[];
  description: string | null;
  spec: SpecRef[];
  /** The reference points the rows that carry it are marked applicable on. */
  interfaces: string[];
}

export interface PfcpCauseEntity {
  id: string;
  kind: "pfcpcause";
  protocol: string;
  code: number;
  name: string;
  /** Whether the value accepts or rejects a request, the Message Type column of Table 8.2.1-1. */
  category: "acceptance" | "rejection";
  description: string | null;
  spec: SpecRef[];
  interfaces: string[];
}

export type PfcpEntity = PfcpMessageEntity | PfcpIeEntity | PfcpCauseEntity;

export type Entity =
  | AppEntity
  | CommandEntity
  | AvpEntity
  | InterfaceEntity
  | NfEntity
  | ServiceEntity
  | ProtocolEntity
  | GtpMessageEntity
  | GtpIeEntity
  | GtpCauseEntity
  | GtpExtensionHeaderEntity
  | PfcpMessageEntity
  | PfcpIeEntity
  | PfcpCauseEntity;

/** A prebuilt search document: the entity id and its normalized keys, best key first. */
export type SearchDoc = [id: string, keys: string[]];

export interface Meta {
  release: number;
  built: string;
  counts: Record<string, number>;
  specVersions: Record<string, string>;
  sources: Array<{ name: string; url: string }>;
  /** Applications whose commands and carried AVPs all have curated descriptions. */
  inScopeApps: string[];
  notice: string;
  /** The 3GPP forge 5G_APIs release and commit the SBI services' APIs, operations, and schemas are read from. */
  sbi: { repository: string; release: string; commit: string };
}

/** The dataset as the build writes it, one array per data/*.json file. */
export interface RawDataset {
  meta: Meta;
  apps: AppEntity[];
  commands: CommandEntity[];
  avps: AvpEntity[];
  interfaces: InterfaceEntity[];
  nfs: NfEntity[];
  services: ServiceEntity[];
  protocols: ProtocolEntity[];
  gtpMessages: GtpMessageEntity[];
  gtpIes: GtpIeEntity[];
  gtpCauses: GtpCauseEntity[];
  gtpExtensions: GtpExtensionHeaderEntity[];
  pfcpMessages: PfcpMessageEntity[];
  pfcpIes: PfcpIeEntity[];
  pfcpCauses: PfcpCauseEntity[];
  components: Components;
  search: SearchDoc[];
}
