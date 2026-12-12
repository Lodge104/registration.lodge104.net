# Wallet mobile-ID credentials (Terraform)

Creates the Secrets Manager entries for verifying a member's name and birthdate
from a wallet mobile ID (issue #2). Terraform only creates empty secrets; you
fill them in, so private keys never live in code or Terraform state (the one
exception is the generated `request-state-key`).

```sh
cd terraform/wallet-id
terraform init
terraform plan
terraform apply
```

Then enter each value:

```sh
aws secretsmanager put-secret-value \
  --secret-id lodge104/registration/wallet-id/apple/reader-certificate \
  --secret-string file://apple-reader.pem
```

> The vendor portals and program names below change often and some are
> invitation-only. Treat the steps as a checklist and confirm against each
> vendor's current documentation. Approval is not guaranteed.

## 0. Generate a reader key and CSR (once per wallet vendor)

Each vendor trusts only reader certificates it knows. Create one key per vendor
locally (never commit it) and submit the CSR where the vendor asks for it.

```sh
openssl ecparam -name prime256v1 -genkey -noout -out apple-reader.key
openssl req -new -key apple-reader.key -out apple-reader.csr \
  -subj "/C=US/O=Lodge 104/CN=registration.lodge104.net"
```

Repeat with `google-reader.*` and `samsung-reader.*`. The private key goes in
the matching `*/reader-private-key` secret. Delete the local copy afterward.

## 1. Apple (Verify with Wallet on the Web)

1. Enroll the organization in Apple Business (needs a D-U-N-S number and an
   organization Apple Account).
2. Apply for **Verify with Wallet** and describe the use case (confirm Scouting
   membership lookup qualifies). This approval is the long-lead item.
3. Create a **Merchant ID**, register the site domain `registration.lodge104.net`,
   and upload `apple-reader.csr` to get the reader certificate.
4. Store:
   - `apple/merchant-config`: JSON `{"merchantId","teamIdentifier","origin"}`
   - `apple/reader-certificate`: the issued certificate as PEM
   - `apple/reader-private-key`: `apple-reader.key`

## 2. Google (Wallet / Credential Manager)

1. Chrome's Digital Credentials API needs no API key for unsigned requests.
   Signed requests are needed for wallets that ask who is verifying.
2. Register as an ID verifier with Google Wallet (the Google Wallet verifier /
   "Identity" program form) with the domain and a reader certificate.
3. Use `google-reader.csr` with a CA your registration accepts, or the
   certificate Google provides after registration.
4. Store `google/verifier-config`, `google/reader-certificate` (full chain),
   and `google/reader-private-key`.

## 3. Samsung Wallet

1. Create a Samsung Wallet Partner account and apply for the mobile ID verifier
   (relying-party) program for your region. Availability is limited, so confirm
   it covers the US.
2. Register the domain and submit `samsung-reader.csr` (or the certificate they
   require).
3. Store `samsung/verifier-config`, `samsung/reader-certificate` and
   `samsung/reader-private-key`.

## 4. Issuer trust store (all wallets)

Download the current IACA root certificates (the AAMVA Digital Trust Service
list is the usual source; enrollment is required), concatenate them as PEM, and
store them in `trust/iaca-roots`. Re-check regularly since issuers rotate roots.

## 5. Grant the Lambda access

Pass `secret_arns` to `amplify/backend.ts` the same way as the other secrets, add
`WALLET_*_SECRET_ARN` environment variables, and set `WALLET_ID_ENABLED=true`
only once `verifyWalletResponse` is implemented (it currently fails closed).

State: `lodge104-terraform-state` at
`registration.lodge104.net/wallet-id/terraform.tfstate`, locked with
`lodge104-terraform-locks`.
