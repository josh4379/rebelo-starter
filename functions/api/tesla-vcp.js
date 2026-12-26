// Minimal, zero-dependency Tesla Vehicle Command Protocol (VCP) implementation
// using WebCrypto (ECDH P-256 + SHA-1 + HMAC-SHA256) and hand-rolled protobuf
// encoding/decoding for DOMAIN_INFOTAINMENT software-update controls.
//
// Protobuf field numbers match teslamotors/vehicle-command:
//   - universal_message.proto (RoutableMessage, Destination, MessageStatus, SessionInfoRequest)
//   - signatures.proto (SignatureData, KeyIdentity, HMAC_Personalized_Signature_Data, SessionInfo, Tag, SignatureType)
//   - car_server.proto (Action, VehicleAction, Response, ActionStatus, ResultReason)

export const DOMAIN_VEHICLE_SECURITY = 2;
export const DOMAIN_INFOTAINMENT = 3;

const TAG_SIGNATURE_TYPE = 0;
const TAG_DOMAIN = 1;
const TAG_PERSONALIZATION = 2;
const TAG_EPOCH = 3;
const TAG_EXPIRES_AT = 4;
const TAG_COUNTER = 5;
const TAG_END = 255;

const SIGNATURE_TYPE_HMAC_PERSONALIZED = 8;

const MESSAGE_FAULT_TEXT = {
  1: "Vehicle subsystem is busy. Try again shortly.",
  2: "Vehicle did not respond in time. Try again.",
  3: "Virtual key is not paired with this vehicle. Pair it in the Tesla app first.",
  4: "Virtual key has been disabled on this vehicle.",
  5: "Vehicle rejected the command signature.",
  6: "Vehicle rejected the command counter. Try again.",
  7: "Virtual key does not have sufficient privileges for this command.",
  8: "Vehicle rejected the command domain.",
  9: "Vehicle does not recognize this command.",
  10: "Vehicle could not decode the command.",
  11: "Internal vehicle error. Try again.",
  12: "Command VIN does not match this vehicle.",
  13: "Vehicle rejected a command parameter.",
  15: "Session expired. Try again.",
  17: "Command timestamp expired. Try again.",
  21: "Mobile access is disabled in the vehicle settings.",
  23: "Command requires Tesla account credentials.",
  26: "Command counter was repeated. Try again.",
};

// Byte & base64 helpers ------------------------------------------------------

function concatBytes(...chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function uint32BE(value) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

function uint32LE(value) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, true);
  return buf;
}

function float32LE(value) {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setFloat32(0, Number(value), true);
  return buf;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64UrlToBytes(b64url) {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(b64url.length / 4) * 4, "=");
  return base64ToBytes(padded);
}

function randomBytes(length) {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

// Minimal Protobuf encoder ---------------------------------------------------

function encodeVarint(value) {
  const out = [];
  let v = BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return new Uint8Array(out);
}

function fieldVarint(fieldNumber, value) {
  return concatBytes(encodeVarint((fieldNumber << 3) | 0), encodeVarint(value));
}

function fieldFixed32(fieldNumber, value) {
  return concatBytes(encodeVarint((fieldNumber << 3) | 5), uint32LE(value));
}

function fieldFloat(fieldNumber, value) {
  return concatBytes(encodeVarint((fieldNumber << 3) | 5), float32LE(value));
}

function fieldBytes(fieldNumber, bytes) {
  return concatBytes(encodeVarint((fieldNumber << 3) | 2), encodeVarint(bytes.length), bytes);
}

// Minimal Protobuf decoder ---------------------------------------------------

function decodeFields(bytes) {
  const fields = [];
  let pos = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  function readVarint() {
    let result = 0n;
    let shift = 0n;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return Number(result);
      shift += 7n;
      if (shift > 63n) throw new Error("Protobuf varint overflow");
    }
    throw new Error("Truncated protobuf varint");
  }

  while (pos < bytes.length) {
    const tag = readVarint();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      fields.push({ fieldNumber, wireType, value: readVarint() });
    } else if (wireType === 1) {
      if (pos + 8 > bytes.length) throw new Error("Truncated 64-bit field");
      fields.push({ fieldNumber, wireType, value: bytes.slice(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint();
      if (pos + len > bytes.length) throw new Error("Truncated length-delimited field");
      fields.push({ fieldNumber, wireType, value: bytes.slice(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > bytes.length) throw new Error("Truncated fixed32 field");
      fields.push({ fieldNumber, wireType, value: view.getUint32(pos, true) });
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

// CarServer.Action encoders --------------------------------------------------

// CarServer.Action { vehicleAction (2): { vehicleControlScheduleSoftwareUpdateAction (29): { offset_sec (1) } } }
export function encodeScheduleUpdateAction(offsetSec = 0) {
  const secs = Math.max(0, Math.floor(Number(offsetSec) || 0));
  const inner = secs > 0 ? fieldVarint(1, secs) : new Uint8Array(0);
  const vehicleAction = fieldBytes(29, inner);
  return fieldBytes(2, vehicleAction);
}

// CarServer.Action { vehicleAction (2): { vehicleControlCancelSoftwareUpdateAction (25): {} } }
export function encodeCancelUpdateAction() {
  const vehicleAction = fieldBytes(25, new Uint8Array(0));
  return fieldBytes(2, vehicleAction);
}

// CarServer.Action { vehicleAction (2): { hvacAutoAction (10): { power_on (1) } } }
export function encodeClimatePowerAction(powerOn) {
  const inner = powerOn ? fieldVarint(1, 1) : new Uint8Array(0);
  const vehicleAction = fieldBytes(10, inner);
  return fieldBytes(2, vehicleAction);
}

// CarServer.Action { vehicleAction (2): { hvacTemperatureAdjustmentAction (14): { driver_temp_celsius (6), passenger_temp_celsius (7) } } }
export function encodeClimateTempAction(tempC) {
  const t = Number(tempC);
  const inner = concatBytes(fieldFloat(6, t), fieldFloat(7, t));
  const vehicleAction = fieldBytes(14, inner);
  return fieldBytes(2, vehicleAction);
}

// CarServer.Action { vehicleAction (2): { vehicleControlSetSentryModeAction (30): { on (1) } } }
export function encodeSentryModeAction(on) {
  const inner = on ? fieldVarint(1, 1) : new Uint8Array(0);
  const vehicleAction = fieldBytes(30, inner);
  return fieldBytes(2, vehicleAction);
}

// VCSEC.UnsignedMessage { RKEAction (2): RKE_ACTION_UNLOCK (0) | RKE_ACTION_LOCK (1) }
export function encodeRkeLockAction(lock) {
  return fieldVarint(2, lock ? 1 : 0);
}

// Metadata TLV builder (Signatures.Tag) --------------------------------------

function tlv(tag, valueBytes) {
  if (valueBytes.length > 255) throw new Error(`Metadata TLV field ${tag} exceeds 255 bytes`);
  return concatBytes(new Uint8Array([tag, valueBytes.length]), valueBytes);
}

export function buildMetadataTlv({ vin, epoch, expiresAt, counter, domain = DOMAIN_INFOTAINMENT }) {
  const vinBytes = new TextEncoder().encode(String(vin));
  return concatBytes(
    tlv(TAG_SIGNATURE_TYPE, new Uint8Array([SIGNATURE_TYPE_HMAC_PERSONALIZED])),
    tlv(TAG_DOMAIN, new Uint8Array([domain])),
    tlv(TAG_PERSONALIZATION, vinBytes),
    tlv(TAG_EPOCH, epoch),
    tlv(TAG_EXPIRES_AT, uint32BE(expiresAt)),
    tlv(TAG_COUNTER, uint32BE(counter)),
    new Uint8Array([TAG_END]),
  );
}

// SessionInfo parser (Signatures.SessionInfo) --------------------------------

export function parseSessionInfo(bytes) {
  const info = {
    counter: 0,
    publicKey: null,
    epoch: null,
    clockTime: 0,
    status: 0,
    handle: 0,
  };
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1) info.counter = field.value;
    else if (field.fieldNumber === 2) info.publicKey = field.value;
    else if (field.fieldNumber === 3) info.epoch = field.value;
    else if (field.fieldNumber === 4) info.clockTime = field.value;
    else if (field.fieldNumber === 5) info.status = field.value;
    else if (field.fieldNumber === 6) info.handle = field.value;
  }
  return info;
}

function parseRoutableMessage(bytes) {
  const msg = {
    protobufMessageAsBytes: null,
    sessionInfo: null,
    signedMessageStatus: null,
  };
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 10 && field.wireType === 2) {
      msg.protobufMessageAsBytes = field.value;
    } else if (field.fieldNumber === 15 && field.wireType === 2) {
      msg.sessionInfo = field.value;
    } else if (field.fieldNumber === 12 && field.wireType === 2) {
      const status = { operationStatus: 0, signedMessageFault: 0 };
      for (const sf of decodeFields(field.value)) {
        if (sf.fieldNumber === 1) status.operationStatus = sf.value;
        else if (sf.fieldNumber === 2) status.signedMessageFault = sf.value;
      }
      msg.signedMessageStatus = status;
    }
  }
  return msg;
}

function parseCarServerResponse(bytes) {
  const result = { operationStatus: 0, plainText: "" };
  for (const field of decodeFields(bytes)) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      for (const af of decodeFields(field.value)) {
        if (af.fieldNumber === 1) result.operationStatus = af.value;
        else if (af.fieldNumber === 2 && af.wireType === 2) {
          for (const rf of decodeFields(af.value)) {
            if (rf.fieldNumber === 1 && rf.wireType === 2) {
              result.plainText = new TextDecoder().decode(rf.value);
            }
          }
        }
      }
    }
  }
  return result;
}

// WebCrypto P-256 key import & ECDH/HMAC derivation --------------------------

function pemToDer(pem) {
  const b64 = String(pem || "")
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) throw new Error("TESLA_PRIVATE_KEY is empty or invalid PEM.");
  return base64ToBytes(b64);
}

async function importClientPrivateKey(pem) {
  const der = pemToDer(pem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const x = base64UrlToBytes(jwk.x);
  const y = base64UrlToBytes(jwk.y);
  if (x.length !== 32 || y.length !== 32) {
    throw new Error("Invalid P-256 private key coordinates.");
  }
  const publicKeyBytes = concatBytes(new Uint8Array([0x04]), x, y);
  return { privateKey, publicKeyBytes };
}

async function deriveCommandHmacKey(privateKey, vehiclePublicKeyBytes) {
  if (!vehiclePublicKeyBytes || vehiclePublicKeyBytes.length !== 65 || vehiclePublicKeyBytes[0] !== 0x04) {
    throw new Error("Invalid vehicle P-256 public key in SessionInfo.");
  }
  const vehicleKey = await crypto.subtle.importKey(
    "raw",
    vehiclePublicKeyBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  // Shared secret X coordinate (32 bytes) -> SHA-1 -> first 16 bytes = K
  const sharedBits = await crypto.subtle.deriveBits({ name: "ECDH", public: vehicleKey }, privateKey, 256);
  const sha1 = new Uint8Array(await crypto.subtle.digest("SHA-1", sharedBits));
  const sessionKeyBytes = sha1.slice(0, 16);

  // Command HMAC key: K' = HMAC-SHA256(K, "authenticated command")
  const kHmac = await crypto.subtle.importKey(
    "raw",
    sessionKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const cmdKeyBytes = await crypto.subtle.sign("HMAC", kHmac, new TextEncoder().encode("authenticated command"));
  return crypto.subtle.importKey(
    "raw",
    cmdKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

// RoutableMessage builders ---------------------------------------------------

function buildSessionInfoRequestMessage(clientPublicKeyBytes, routingAddress, domain = DOMAIN_INFOTAINMENT) {
  const toDestination = fieldVarint(1, domain);
  const fromDestination = fieldBytes(2, routingAddress);
  const sessionInfoRequest = fieldBytes(1, clientPublicKeyBytes);
  return concatBytes(
    fieldBytes(6, toDestination),
    fieldBytes(7, fromDestination),
    fieldBytes(14, sessionInfoRequest),
    fieldBytes(51, randomBytes(16)),
  );
}

function buildSignedCommandMessage({
  clientPublicKeyBytes,
  routingAddress,
  actionBytes,
  epoch,
  counter,
  expiresAt,
  tag,
  domain = DOMAIN_INFOTAINMENT,
}) {
  const toDestination = fieldVarint(1, domain);
  const fromDestination = fieldBytes(2, routingAddress);
  const signerIdentity = fieldBytes(1, clientPublicKeyBytes);
  const hmacData = concatBytes(
    fieldBytes(1, epoch),
    fieldVarint(2, counter),
    fieldFixed32(3, expiresAt),
    fieldBytes(4, tag),
  );
  const signatureData = concatBytes(
    fieldBytes(1, signerIdentity),
    fieldBytes(8, hmacData),
  );
  return concatBytes(
    fieldBytes(6, toDestination),
    fieldBytes(7, fromDestination),
    fieldBytes(10, actionBytes),
    fieldBytes(13, signatureData),
    fieldBytes(51, randomBytes(16)),
  );
}

function checkSignedStatus(parsed) {
  const st = parsed.signedMessageStatus;
  if (!st) return;
  if (st.signedMessageFault) {
    const text = MESSAGE_FAULT_TEXT[st.signedMessageFault] || `Vehicle command fault (${st.signedMessageFault}).`;
    const err = new Error(text);
    err.fault = st.signedMessageFault;
    throw err;
  }
  if (st.operationStatus === 2) {
    throw new Error("Vehicle rejected the signed command.");
  }
}

// Main entry point -----------------------------------------------------------

export async function sendSignedInfotainmentCommand({ env, vin, token, baseUrl, actionBytes, fleetRequest, domain = DOMAIN_INFOTAINMENT }) {
  if (!env?.TESLA_PRIVATE_KEY) {
    const err = new Error("Virtual key (TESLA_PRIVATE_KEY) is not configured.");
    err.status = 503;
    throw err;
  }
  if (!vin) {
    const err = new Error("No vehicle VIN is selected.");
    err.status = 400;
    throw err;
  }

  const { privateKey, publicKeyBytes } = await importClientPrivateKey(env.TESLA_PRIVATE_KEY);
  const routingAddress = randomBytes(16);
  const path = `/api/1/vehicles/${encodeURIComponent(vin)}/signed_command`;

  // Step 1: Request SessionInfo from target domain
  const sessionReqBytes = buildSessionInfoRequestMessage(publicKeyBytes, routingAddress, domain);
  const sessionRes = await fleetRequest({
    method: "POST",
    path,
    body: { routable_message: bytesToBase64(sessionReqBytes) },
    token,
    baseUrl,
  });

  if (!sessionRes?.response || typeof sessionRes.response !== "string") {
    throw new Error("Vehicle did not return a session handshake response.");
  }
  const sessionMsg = parseRoutableMessage(base64ToBytes(sessionRes.response));
  checkSignedStatus(sessionMsg);
  if (!sessionMsg.sessionInfo) {
    throw new Error("Vehicle handshake response did not include SessionInfo.");
  }
  const sessionInfo = parseSessionInfo(sessionMsg.sessionInfo);
  if (sessionInfo.status === 1) {
    throw new Error("Virtual key is not paired with this vehicle. Pair it in the Tesla app first.");
  }
  if (!sessionInfo.publicKey || !sessionInfo.epoch) {
    throw new Error("Incomplete SessionInfo returned by vehicle.");
  }

  // Step 2: Derive command HMAC key, build metadata TLV, and sign actionBytes
  const commandHmacKey = await deriveCommandHmacKey(privateKey, sessionInfo.publicKey);
  const counter = (sessionInfo.counter >>> 0) + 1;
  const expiresAt = (sessionInfo.clockTime >>> 0) + 30;
  const metadata = buildMetadataTlv({
    vin,
    epoch: sessionInfo.epoch,
    expiresAt,
    counter,
    domain,
  });
  const tag = new Uint8Array(
    await crypto.subtle.sign("HMAC", commandHmacKey, concatBytes(metadata, actionBytes)),
  );

  // Step 3: Send signed RoutableMessage and inspect vehicle status
  const cmdBytes = buildSignedCommandMessage({
    clientPublicKeyBytes: publicKeyBytes,
    routingAddress,
    actionBytes,
    epoch: sessionInfo.epoch,
    counter,
    expiresAt,
    tag,
    domain,
  });
  const cmdRes = await fleetRequest({
    method: "POST",
    path,
    body: { routable_message: bytesToBase64(cmdBytes) },
    token,
    baseUrl,
  });

  if (!cmdRes?.response || typeof cmdRes.response !== "string") {
    throw new Error("Vehicle did not return a command response.");
  }
  const replyMsg = parseRoutableMessage(base64ToBytes(cmdRes.response));
  checkSignedStatus(replyMsg);

  if (domain === DOMAIN_INFOTAINMENT && replyMsg.protobufMessageAsBytes && replyMsg.protobufMessageAsBytes.length > 0) {
    const carResp = parseCarServerResponse(replyMsg.protobufMessageAsBytes);
    if (carResp.operationStatus === 1) {
      throw new Error(carResp.plainText ? `Tesla rejected command: ${carResp.plainText}` : "Tesla rejected the software update command.");
    }
  }

  return { ok: true };
}
