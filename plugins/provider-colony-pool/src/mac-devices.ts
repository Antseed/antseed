import {
  APPLE_ATTESTATION_REISSUE_S,
  DEVICE_ATTESTATION_MAX_AGE_S,
  deviceAttestationChallenge,
  deviceAttestationNonce,
  verifyDeviceAttestation,
  type DeviceAttestation,
  type WorkerAttestation,
  type WorkerKeyCertificate,
} from '@antseed/node/worker-e2e';
import type { DeviceAttestor } from './mdm.js';

/** How often to ask again while Apple still returns an attestation older than its reissue interval. */
const DEVICE_ATTESTATION_INTERVAL_MS = 24 * 60 * 60_000;
/** How long to leave an MDM that did not answer before asking again, while an attestation held still stands. */
const FAILED_LOOKUP_RETRY_MS = 10 * 60_000;
/** How long before one held stops standing to ask for the next: several of the pool's proof rounds, so none finds it expired. */
const REFRESH_LEAD_S = 15 * 60;

export interface MacDeviceOptions {
  /** The operator's MDM; without it no Mac can join. */
  attestor?: DeviceAttestor;
  /** Enrolled Mac (UDID, upper case) → the worker address the operator bound it to. */
  bindings?: Map<string, string>;
  /** Trust anchors; Apple's root unless a test overrides it. */
  roots?: string[];
  retryMs?: number;
  log: (line: string) => void;
}

interface HeldDevice {
  udid: string;
  attestation: DeviceAttestation;
  /** Unix seconds when it grows too old or its chain expires. */
  validUntil: number;
  /** Unix seconds from which to ask the MDM for a newer one. */
  askAgainAt: number;
}

/**
 * Apple's attestation of each worker's Mac, from the operator's MDM, for one
 * connection. Apple issues a new one at most every 7 days and returns the
 * cached one in between, so it is kept and asked for again once a newer one can
 * exist.
 */
export class MacDevice {
  private held: HeldDevice | null = null;

  constructor(private readonly options: MacDeviceOptions) {}

  /** The attestation last obtained, while it still stands. */
  get current(): DeviceAttestation | null {
    return this.held && this.held.validUntil > Math.floor(Date.now() / 1000) ? this.held.attestation : null;
  }

  /** Apple's attestation of the Mac `report` names, for this worker and its keys; throws when there is none. */
  async attest(certificate: WorkerKeyCertificate, report: WorkerAttestation): Promise<DeviceAttestation> {
    const { attestor, bindings, roots, log } = this.options;
    const { worker, key, attestationKey } = certificate;
    if (!attestor) throw new Error('this pool has no MDM to ask Apple about a Mac');
    if (!report.udid || !report.serial || !attestationKey) throw new Error('it reports no Mac to attest');
    if (bindings?.get(report.udid.toUpperCase())?.toLowerCase() !== worker.toLowerCase()) {
      throw new Error(`the Mac it reports (${report.udid}) is not bound to it in COLONY_POOL_MDM_DEVICES`);
    }
    const now = Math.floor(Date.now() / 1000);
    const held = this.held?.udid === report.udid && this.held.validUntil > now ? this.held : null;
    if (held && now < held.askAgainAt) return held.attestation;
    const subject = { worker, key, attestationKey };
    const challenge = deviceAttestationChallenge(subject, report.udid);
    let chain: string[];
    try {
      chain = await attestor.attest(report.udid, deviceAttestationNonce(subject, challenge));
    } catch (err) {
      // The MDM or the Mac didn't answer: the one held still counts while it stands, and the MDM is
      // left alone for a while, not asked again at every proof round of an outage.
      if (held) {
        // Close to expiring, every round asks again.
        held.askAgainAt = Math.min(held.validUntil - REFRESH_LEAD_S, now + Math.ceil((this.options.retryMs ?? FAILED_LOOKUP_RETRY_MS) / 1000));
        return held.attestation;
      }
      this.held = null;
      throw new Error(`Apple does not attest this Mac: ${err instanceof Error ? err.message : String(err)}`);
    }
    // An answer is a verdict: one that does not pass also ends what an earlier one allowed.
    const check = verifyDeviceAttestation({ chain, challenge }, {
      ...subject, serialNumber: report.serial, maxAgeS: DEVICE_ATTESTATION_MAX_AGE_S, ...(roots ? { roots } : {}),
    });
    if (!check.valid || !check.report || check.validUntil === undefined) {
      this.held = null;
      throw new Error(`Apple does not attest this Mac: ${check.reason}`);
    }
    const answered = Math.floor(Date.now() / 1000);
    const reissue = check.report.issued + APPLE_ATTESTATION_REISSUE_S;
    this.held = {
      udid: report.udid,
      attestation: { chain, challenge },
      validUntil: check.validUntil,
      askAgainAt: Math.min(
        check.validUntil - REFRESH_LEAD_S,
        reissue > answered ? reissue : answered + Math.ceil((this.options.retryMs ?? DEVICE_ATTESTATION_INTERVAL_MS) / 1000),
      ),
    };
    log(`Apple attests Mac ${report.serial}, which COLONY_POOL_MDM_DEVICES binds to worker ${worker} (SIP on, ${check.report.osVersion ?? 'macOS'}, issued ${new Date(check.report.issued * 1000).toISOString()})`);
    return this.held.attestation;
  }
}
