#!/bin/bash
# Runs inside the throwaway container generate.mjs starts. `setup` creates a
# software TPM and its identity; `answer CREDENTIAL NONCE` answers a challenge.
set -euo pipefail
export TPM2TOOLS_TCTI="swtpm:host=127.0.0.1,port=2321"
mkdir -p /work/out /work/state
cd /work
pcr() { tpm2_pcrread "sha256:$1" | awk '/0x/ { print tolower(substr($NF, 3)) }'; }
le32() { printf '%08x' "$1" | sed -E 's/(..)(..)(..)(..)/\4\3\2\1/' | xxd -r -p; }

# Appends one ima-ng entry to the log and extends its PCR in the TPM: measure PCR PATH
measure() {
  local digest template
  digest=$(printf 'synthetic content of %s' "$2" | sha256sum | cut -d' ' -f1)
  { printf 'sha256:\0'; printf '%s' "$digest" | xxd -r -p; } > field
  printf '%s\0' "$2" > name
  template=$({ le32 "$(stat -c %s field)"; cat field; le32 "$(stat -c %s name)"; cat name; } | sha256sum | cut -d' ' -f1)
  tpm2_pcrextend "$1:sha256=$template"
  printf '%s %s ima-ng sha256:%s %s\n' "$1" "$template" "$digest" "$2" >> out/ima.log
}

case "$1" in
  setup)
    swtpm_setup --tpm2 --tpmstate /work/state --create-ek-cert --overwrite >/dev/null
    swtpm socket --tpm2 --tpmstate dir=/work/state --server type=tcp,port=2321 --ctrl type=tcp,port=2322 \
      --flags not-need-init,startup-clear --daemon
    sleep 1
    tpm2_createek -G rsa -c ek.ctx -u ek.pub
    tpm2_createak -C ek.ctx -c ak.ctx -G ecc -g sha256 -s ecdsa -u out/ak.pub -n ak.name >/dev/null
    tpm2_flushcontext -t
    tpm2_nvread 0x01c00002 -o out/ek.der
    cp /var/lib/swtpm-localca/swtpm-localca-rootca-cert.pem out/root.pem
    openssl x509 -in /var/lib/swtpm-localca/issuercert.pem -outform der -out out/intermediate.der
    ;;
  answer)
    printf '%s' "$2" | base64 -d > cred
    tpm2_startauthsession --policy-session -S s.ctx
    tpm2_policysecret -S s.ctx -c e >/dev/null
    tpm2_activatecredential -c ak.ctx -C ek.ctx -i cred -o out/secret -P session:s.ctx >/dev/null
    tpm2_flushcontext s.ctx
    tpm2_flushcontext -t

    for i in 0 2 4 7 8 9 14; do
      tpm2_pcrextend "$i:sha256=$(printf 'synthetic boot %s' "$i" | sha256sum | cut -d' ' -f1)"
    done
    # The service's encryption key and its receipt-signing key, measured together.
    for name in service signing; do
      openssl ecparam -name prime256v1 -genkey -noout -out "$name.pem"
      openssl ec -in "$name.pem" -pubout -outform der 2>/dev/null | tail -c 65 > "out/$name.pub"
      rm "$name.pem"
    done
    tpm2_pcrextend "15:sha256=$(cat out/service.pub out/signing.pub | sha256sum | cut -d' ' -f1)"
    measure 10 boot_aggregate
    measure 12 /usr/bin/example-server
    measure 10 /etc/example.conf
    measure 10 /run/sealed-code/server.py
    measure 10 /var/lib/example/state

    tpm2_quote -c ak.ctx -l sha256:0,2,4,7,8,9,10,12,14,15 -q "$3" -m out/quote -s out/signature -f plain -g sha256 >/dev/null
    tpm2_flushcontext -t
    for i in 0 2 4 7 8 9 10 12 14 15; do echo "$i $(pcr "$i")"; done > out/pcrs
    measure 12 /usr/bin/example-later # logged after the quote, so nothing signs it
    ;;
esac
