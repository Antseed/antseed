# Software TPM attestation fixture

`evidence.json` is a sealed-worker attestation produced by tools other than the
verifier, so that `tests/platform-attestation-swtpm.test.ts` does not only check
the verifier against its own idea of the wire formats. Everything in it is
synthetic: no real machine, TPM or key.

| Part | Made by |
| --- | --- |
| Endorsement key, its certificate and the two CA certificates | `swtpm_setup` with its local CA (swtpm 0.7.1) |
| Attestation key, credential activation, PCR extends, quote and signature | that software TPM, driven by tpm2-tools 5.7 |
| IMA log | `tpm.sh`, in shell, following the kernel's `ima-ng` layout. **Not** written by a kernel. |
| Challenge (nonce, secret, credential) | `makeCredential`, at the time of generation |

To regenerate (needs Docker; uses a throwaway `debian:trixie-slim` container):

```bash
pnpm --filter "@antseed/node..." run build
node packages/node/tests/fixtures/swtpm-platform/generate.mjs
```

Still not covered: a hardware TPM and its maker's certificates, and a log from
Linux IMA.
