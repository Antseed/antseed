export { type Identity, type IdentityStore, FileIdentityStore, loadOrCreateIdentity, identityFromPrivateKeyHex, signData, verifySignature, hexToBytes, bytesToHex, signUtf8, verifyUtf8 } from './identity.js';
export { encodeFrame, decodeFrame, FrameDecoder, MessageMux, type MessageHandler } from './message-protocol.js';
export { ConnectionManager, PeerConnection, type PeerEndpoint } from './connection-manager.js';
export {
  buildConnectionAuthEnvelope, buildTcpEncAck, NonceReplayGuard, verifyConnectionAuthEnvelope, verifyTcpEncAck,
  type ConnectionAuthEnvelope, type TcpEncAckMessage,
} from './connection-auth.js';
export { createTransportCrypto, deriveSessionKeys, generateEphemeralKeyPair, type TransportCrypto } from './secure-channel.js';
export { type IceServer, type IceConfig, getDefaultIceConfig, buildIceConfig, needsTurnFallback, extractCandidateType } from './ice-config.js';
export { KeepaliveManager, buildPongPayload, type KeepaliveConfig, type KeepaliveCallbacks, DEFAULT_PING_INTERVAL_MS, DEFAULT_PONG_TIMEOUT_MS, MAX_MISSED_PONGS } from './keepalive.js';
export { NatTraversal, type NatMapping, type NatTraversalResult } from './nat-traversal.js';
export { PaymentMux } from './payment-mux.js';
export type { PaymentMessageHandler } from './payment-mux.js';
export * from './payment-codec.js';
